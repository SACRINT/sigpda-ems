import { NextRequest, NextResponse } from 'next/server';
import { DIRECTIVO_ROLES, guardRole } from '@/lib/rbac';
import { resolveUserIsPremium } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { ingestDocument } from '@/lib/document-ingestion';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  pmcOrchestrator,
  PmcOrchestratorError,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
  withTimeoutBudget,
} from '@/lib/pmc/orchestrator';
import { reconcilePreviousExtractionWithInvariants } from '@/lib/pmc/previous-extraction-reconciler';
import { synthesizeSituatedFoda } from '@/lib/pmc/pmc-foda-synthesizer';
import { extractPmcPreviousWithPartitioning } from '@/lib/pmc/pmc-partitioner';
import type { PmcIndicadoresAcademicos } from '@/types/pmc';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  try {
    const guard = await guardRole(DIRECTIVO_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher, email } = guard.context;

    const formData = await request.formData();
    const file = (formData.get('file') as File) || (formData.get('pdf') as File);
    const bypassCache = formData.get('bypassCache') === 'true' || formData.get('refresh') === 'true';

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

    // Strangler Fig: Delegación al Orquestador Central si la bandera está activa
    if (isFeatureEnabled('PMC_ORCHESTRATOR_V2')) {
      try {
        const isPremium = await resolveUserIsPremium(teacher.id);
        const result = await pmcOrchestrator.ingestDocument('previous', buffer, {
          filename: file.name,
          mimeType: file.type,
          teacherId: teacher.id,
          isPremium,
        });
        return NextResponse.json(result);
      } catch (err: unknown) {
        if (err instanceof PmcOrchestratorError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        throw err;
      }
    }

    // Deadline global de 110s por request para prevenir saturación y errores 504 de Vercel (maxDuration 120)
    const deadline = Date.now() + 110000;

    // 1. Ingesta documental (PDF con OCR o DOCX con Mammoth)
    let ingested;
    try {
      ingested = await withTimeoutBudget(
        ingestDocument(buffer, {
          filename: file.name,
          mimeType: file.type,
          enableOcr: true,
          teacherId: teacher.id,
          teacherEmail: email,
          bypassCache,
        }),
        Math.max(1, deadline - Date.now())
      );
    } catch (ingestErr: unknown) {
      logger.error('[pmc-parse-previous] Document ingestion failed:', ingestErr);
      if (isUpstreamAIError(ingestErr)) {
        return NextResponse.json({ error: AI_OUTAGE_USER_MESSAGE }, { status: 503 });
      }
      const ingestMsg = ingestErr instanceof Error ? ingestErr.message : 'Formato no soportado';
      return NextResponse.json(
        { error: `No se pudo procesar el archivo: ${ingestMsg}` },
        { status: 400 }
      );
    }

    const documentText = (ingested?.markdown || ingested?.fullText || '').trim();
    if (!ingested || (!ingested.fullText && !ingested.markdown) || documentText.length < 40) {
      return NextResponse.json(
        { error: 'El documento no contiene texto legible ni datos extraíbles.' },
        { status: 400 }
      );
    }

    // 2. Extracción asistida por IA con clave rotativa, particionado estructural y cobertura determinista (H-216)
    const isPremium = await resolveUserIsPremium(teacher.id);
    const extractionResult = await extractPmcPreviousWithPartitioning({
      documentText,
      teacherId: teacher.id,
      isPremium,
      deadline,
      contextName: 'pmc-parse-previous',
    });

    const parsed = {
      data: extractionResult.data,
      warnings: extractionResult.warnings,
    };

    if (!parsed.warnings) {
      parsed.warnings = [];
    }

    // B3 - Invariante numérico bidireccional + Pre-Scan enterprise + reconciliación compartida v6.4
    const reconciled = reconcilePreviousExtractionWithInvariants({
      data: parsed.data,
      warnings: parsed.warnings,
      expectedActivities: extractionResult.expectedActivities,
      allowEmptyPadding: false, // Al extraer de PMC previo, solo conservar trabajadores humanos reales identificados
      foldStaffIndividualMetas: true,
      ingestedGrid: ingested.grid,
      documentMarkdown: documentText,
    });

    const synthesizedFoda = synthesizeSituatedFoda({
      schoolName: parsed.data.schoolName,
      schoolCct: parsed.data.schoolCct,
      municipality: parsed.data.municipality,
      locality: parsed.data.locality,
      totalStaff: reconciled.totalStaff,
      rawFoda: parsed.data.foda,
      indicadores: (parsed.data.indicadores as unknown as PmcIndicadoresAcademicos) ?? undefined,
      diagnosticoComunidad: parsed.data.diagnosticoComunidad,
    });

    const finalData = {
      ...parsed.data,
      totalStaff: reconciled.totalStaff,
      staffData: reconciled.staffData,
      participantes: reconciled.participantes,
      elementos_plan: reconciled.elementos_plan,
      metas_institucionales_previas: reconciled.metas_institucionales_previas,
      categorias_priorizadas: reconciled.categorias_priorizadas,
      totales_detectados: reconciled.totales_detectados ?? parsed.data.totales_detectados,
      foda: synthesizedFoda,
    };

    const coverage = reconciled.coverage;

    return NextResponse.json({
      success: true,
      filename: file.name,
      data: {
        ...finalData,
        cobertura_incompleta: coverage.parcial,
      },
      warnings: parsed.warnings,
      coverage: {
        ...coverage,
        truncado: extractionResult.truncado,
      },
      ...(reconciled.enterpriseReconcile
        ? { reconciliacionEnterprise: reconciled.enterpriseReconcile }
        : {}),
    });
  } catch (err: unknown) {
    logger.error('[pmc-parse-previous] Unhandled error:', err);
    if (isUpstreamAIError(err)) {
      return NextResponse.json({ error: AI_OUTAGE_USER_MESSAGE }, { status: 503 });
    }
    const errMsg = err instanceof Error ? err.message : 'Error interno del servidor al procesar el PMC anterior.';
    return NextResponse.json(
      { error: errMsg },
      { status: 500 }
    );
  }
}
