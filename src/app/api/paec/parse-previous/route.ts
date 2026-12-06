import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getTeacherByEmail } from '@/lib/db';
import { generateWithRotation, resolveUserIsPremium } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { ingestDocument } from '@/lib/document-ingestion';
import { parseAIResponse } from '@/lib/ai-response-parser';
import {
  PAEC_EXTRACTION_SYSTEM_PROMPT,
  buildPaecExtractionPrompt,
  buildPaecChunkExtractionPrompt,
  partitionPaecDocument,
  mergePaecExtracts,
  PAEC_CHUNK_OVERLAP,
  PaecPreviousExtractSchema,
  type PaecPreviousExtractDTO,
} from '@/lib/prompts/paec-extraction';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  paecOrchestrator,
  PaecOrchestratorError,
} from '@/lib/paec/orchestrator';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import {
  withTimeoutBudget,
  correctiveRetry,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
} from '@/lib/ai-resilience';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Docente no encontrado' }, { status: 404 });
    }
    if (teacher.is_blocked || session.user.is_blocked) {
      return NextResponse.json({ error: 'Cuenta bloqueada' }, { status: 403 });
    }

    const rateLimited = await enforceRateLimit(request, 'parse_heavy', {
      userIdentifier: String(teacher.id),
    });
    if (rateLimited) return rateLimited;

    const formData = await request.formData();
    const file = (formData.get('file') as File) || (formData.get('pdf') as File);

    if (!file) {
      return NextResponse.json({ error: 'No se ha subido ningún archivo' }, { status: 400 });
    }

    // Validación de tamaño máximo (10MB)
    const MAX_SIZE = 10 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: 'El archivo excede el tamaño máximo permitido de 10 MB.' }, { status: 400 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // ── Strangler Fig: Delegación al Orquestador PAEC V2 (Nivel 1) ───────────
    if (isFeatureEnabled('PAEC_ORCHESTRATOR_V2')) {
      try {
        const result = await paecOrchestrator.ingestPrevious(buffer, {
          filename: file.name,
          mimeType: file.type,
          teacherId: teacher.id,
        });
        return NextResponse.json(result);
      } catch (err: unknown) {
        if (err instanceof PaecOrchestratorError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        throw err;
      }
    }

    // ── Flujo Legacy (cuando PAEC_ORCHESTRATOR_V2 = false) ────────────────────
    // Deadline global de 90s por request para prevenir saturación y errores 504 de Vercel (D-001)
    const deadline = Date.now() + 90000;

    // 1. Ingesta documental (PDF con OCR o DOCX con Mammoth)
    let ingested;
    try {
      ingested = await withTimeoutBudget(
        ingestDocument(buffer, {
          filename: file.name,
          mimeType: file.type,
          enableOcr: true,
          teacherId: teacher.id,
        }),
        Math.max(1, deadline - Date.now())
      );
    } catch (ingestErr: unknown) {
      logger.error('[paec-parse-previous] Document ingestion failed:', ingestErr);
      if (isUpstreamAIError(ingestErr)) {
        return NextResponse.json({ error: AI_OUTAGE_USER_MESSAGE }, { status: 503 });
      }
      const ingestMsg = ingestErr instanceof Error ? ingestErr.message : 'Formato no soportado';
      return NextResponse.json(
        { error: `No se pudo procesar el archivo: ${ingestMsg}` },
        { status: 400 }
      );
    }

    const documentText = ingested?.markdown || ingested?.fullText;
    if (!documentText || documentText.trim().length < 40) {
      return NextResponse.json(
        { error: 'El documento no contiene texto legible ni datos extraíbles.' },
        { status: 400 }
      );
    }

    // 2. Extracción asistida por IA con clave rotativa y soporte de chunking (H-13 / F-A03)
    const isPremium = await resolveUserIsPremium(teacher.id);
    const systemPrompt = PAEC_EXTRACTION_SYSTEM_PROMPT;
    const chunks = partitionPaecDocument(documentText);
    const warnings: string[] = [];
    let parsedData: PaecPreviousExtractDTO;

    if (chunks.length <= 1) {
      const userPrompt = buildPaecExtractionPrompt(documentText);
      const aiRaw = await withTimeoutBudget(
        generateWithRotation(
          systemPrompt,
          userPrompt,
          teacher.id,
          isPremium,
          { temperature: 0.1, jsonMode: true }
        ),
        Math.max(1, deadline - Date.now())
      );

      let parsed = parseAIResponse(aiRaw, PaecPreviousExtractSchema, {
        contextName: 'paec-parse-previous',
        repairNullStrings: true,
      });

      if (!parsed.success) {
        parsed = await correctiveRetry({
          systemPrompt,
          previousRaw: aiRaw,
          zodIssues: parsed.error || '',
          schema: PaecPreviousExtractSchema,
          callAI: (sys, user, remaining) =>
            withTimeoutBudget(
              generateWithRotation(sys, user, teacher.id, isPremium, { temperature: 0, jsonMode: true }),
              remaining
            ),
          deadline,
          contextName: 'paec-parse-previous',
        });
      }

      if (!parsed.success) {
        logger.error('[paec-parse-previous] AI response parsing failed:', parsed.error);
        return NextResponse.json(
          { error: `No se pudieron estructurar los datos del PAEC anterior: ${parsed.error}` },
          { status: 422 }
        );
      }

      parsedData = parsed.data;
      if (parsed.warnings) warnings.push(...parsed.warnings);
    } else {
      // Chunking multi-fragmento estructurado con concurrencia acotada (F-R3-04 / F-R4-01 / F-R5-02 / F-R6-01)
      const rawAnalyzed = chunks.reduce((acc, c) => acc + Math.min(c.length, 75000), 0);
      const overlapDeduction = Math.max(0, (chunks.length - 1) * PAEC_CHUNK_OVERLAP);
      const analyzedChars = Math.min(documentText.length, Math.max(0, rawAnalyzed - overlapDeduction));
      logger.info(`[paec-parse-previous] Documento de ${documentText.length} caracteres: procesando en ${chunks.length} fragmentos (${analyzedChars} caracteres analizados netos).`);

      if (chunks.length >= 8) {
        warnings.push(
          `El documento contiene ${documentText.length.toLocaleString('es-MX')} caracteres y alcanzó el límite de 8 fragmentos. Se analizaron ${analyzedChars.toLocaleString('es-MX')} caracteres prioritarios estructurados en 8 bloques.`
        );
      } else {
        warnings.push(
          `El documento contiene ${documentText.length.toLocaleString('es-MX')} caracteres. Se procesó mediante fragmentación estructurada (${chunks.length} bloques) garantizando la extracción íntegra.`
        );
      }

      const results: (PaecPreviousExtractDTO | null)[] = [];
      const CONCURRENCY_LIMIT = 3;
      for (let i = 0; i < chunks.length; i += CONCURRENCY_LIMIT) {
        const batch = chunks.slice(i, i + CONCURRENCY_LIMIT);
        const batchPromises = batch.map((chunk, batchIdx) => {
          const idx = i + batchIdx;
          const prompt = idx === 0
            ? buildPaecExtractionPrompt(chunk)
            : buildPaecChunkExtractionPrompt(chunk, idx, chunks.length);
          const remaining = Math.max(1, deadline - Date.now());
          return withTimeoutBudget(
            generateWithRotation(systemPrompt, prompt, teacher.id, isPremium, { temperature: 0.1, jsonMode: true }),
            remaining
          ).then(raw => {
            const parsed = parseAIResponse(raw, PaecPreviousExtractSchema, {
              contextName: `paec-parse-previous-chunk-${idx}`,
              repairNullStrings: true,
            });
            return parsed.success ? parsed.data : null;
          }).catch(err => {
            logger.warn(`[paec-parse-previous] Falló chunk ${idx}:`, err);
            return null;
          });
        });
        const batchResults = await Promise.all(batchPromises);
        results.push(...batchResults);
      }

      const validResults = results.filter((r): r is PaecPreviousExtractDTO => r !== null);

      if (validResults.length === 0) {
        return NextResponse.json(
          { error: 'No se pudieron estructurar los datos de los fragmentos del PAEC anterior.' },
          { status: 422 }
        );
      }

      parsedData = validResults.reduce((acc, curr) => mergePaecExtracts(acc, curr));
    }

    return NextResponse.json({
      success: true,
      filename: file.name,
      data: parsedData,
      warnings,
    });
  } catch (err: unknown) {
    logger.error('[paec-parse-previous] Unhandled error:', err);
    if (isUpstreamAIError(err)) {
      return NextResponse.json({ error: AI_OUTAGE_USER_MESSAGE }, { status: 503 });
    }
    const errMsg = err instanceof Error ? err.message : 'Error interno del servidor al procesar el PAEC anterior.';
    return NextResponse.json(
      { error: errMsg },
      { status: 500 }
    );
  }
}
