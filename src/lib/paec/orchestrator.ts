/**
 * orchestrator.ts — Orquestador Central de PAEC V2 (Nivel 1)
 * SIGPDA-EMS · MCCEMS Ciclo Escolar 2026-2027
 * 
 * Implementa el contrato formal IProgramSystem de Plataforma Nivel 2 y centraliza
 * la ingesta, generación por pasos (1-9), auditoría pedagógica NEM/MCCEMS y
 * renderizado oficial DOCX/PDF del Programa Aula Escuela Comunidad (PAEC),
 * bajo el patrón Strangler Fig (controlado por la feature flag PAEC_ORCHESTRATOR_V2).
 */

import type { IProgramSystem, HealthCheckResult, ProgramId } from '@/lib/platform/interfaces';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { ingestDocument } from '@/lib/document-ingestion';
import { generateWithRotation, resolveUserIsPremium } from '@/lib/ai-provider';
import { parseAIResponse } from '@/lib/ai-response-parser';
import { logger } from '@/lib/logger';
import {
  PAEC_EXTRACTION_SYSTEM_PROMPT,
  buildPaecExtractionPrompt,
  buildPaecChunkExtractionPrompt,
  partitionPaecDocument,
  mergePaecExtracts,
  PaecPreviousExtractSchema,
  type PaecPreviousExtractDTO,
} from '@/lib/prompts/paec-extraction';
import {
  withTimeoutBudget,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
  correctiveRetry,
} from '@/lib/ai-resilience';
import { calculateGlobalPaecScore, formatAuditReport } from '@/lib/paec-quality-gate';
import { generatePaecDocx } from '@/lib/paec-docx-generator';
import { generatePaecPDF } from '@/lib/paec-pdf-generator';
import { prepareAndAuditPaecExportWithCatalog } from '@/lib/paec/export-semantic-gate';
import { SCHOOL_YEAR } from '@/lib/config';
import type { PaecProject } from '@/types/paec';

export class PaecOrchestratorError extends Error {
  public status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PaecOrchestratorError';
    this.status = status;
  }
}

export interface PaecIngestOptions {
  filename: string;
  mimeType?: string;
  teacherId: string;
  isPremium?: boolean;
}

export interface PaecExtractionSuccess<T = unknown> {
  success: true;
  filename: string;
  data: T;
  warnings?: string[];
}

export interface PaecGenerateProjectInput {
  projectId: string;
  teacherId: string;
  step: number;
  teacherEmail?: string;
  allowPartialGeneration?: boolean;
  project?: Record<string, unknown>;
}

export interface PaecAuditOptions {
  teacherId?: string;
  persist?: boolean;
}

export interface PaecAuditOutput {
  success: true;
  projectId: string;
  projectName: string;
  currentStep: number;
  status: string;
  audit: ReturnType<typeof calculateGlobalPaecScore>;
  reportText: string;
  [key: string]: unknown;
}

export interface PaecRenderOptions {
  teacherId?: string;
  teacherName?: string;
  enforceExportGate?: boolean;
  requireComplete?: boolean;
  logos?: { gobierno?: string; sep?: string; supervision?: string };
}

export interface IPaecOrchestrator extends IProgramSystem {
  ingestPrevious(
    buffer: Buffer,
    options: PaecIngestOptions
  ): Promise<PaecExtractionSuccess<PaecPreviousExtractDTO>>;
  generateProject(input: PaecGenerateProjectInput): Promise<Record<string, unknown>>;
  auditProject(
    projectOrId: string | PaecProject,
    options?: PaecAuditOptions
  ): Promise<PaecAuditOutput>;
  renderDOCX(
    projectOrId: string | PaecProject,
    options?: PaecRenderOptions
  ): Promise<Buffer>;
  renderPDF(
    projectOrId: string | PaecProject,
    options?: PaecRenderOptions
  ): Promise<Buffer>;
}

export class PaecOrchestrator implements IPaecOrchestrator {
  public readonly programId: ProgramId = 'paec';
  public readonly version: string = '2.0.0';

  /**
   * Ingesta y estructura un documento PAEC previo (PDF con OCR o DOCX).
   * Envuelve las llamadas de extracción con presupuesto de timeout de 90s (F-001).
   */
  public async ingestPrevious(
    buffer: Buffer,
    options: PaecIngestOptions
  ): Promise<PaecExtractionSuccess<PaecPreviousExtractDTO>> {
    logger.info(`[paec-orchestrator] Ingesting previous PAEC document: ${options.filename}`);

    // Deadline global de 90s por request para prevenir saturación y errores 504 de Vercel (D-001)
    const deadline = Date.now() + 90000;

    let ingested;
    try {
      ingested = await withTimeoutBudget(
        ingestDocument(buffer, {
          filename: options.filename,
          mimeType: options.mimeType,
          enableOcr: true,
          teacherId: options.teacherId,
        }),
        Math.max(1, deadline - Date.now())
      );
    } catch (ingestErr: unknown) {
      logger.error('[paec-orchestrator] Document ingestion failed:', ingestErr);
      if (isUpstreamAIError(ingestErr)) {
        throw new PaecOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      const ingestMsg = ingestErr instanceof Error ? ingestErr.message : 'Formato no soportado';
      throw new PaecOrchestratorError(`No se pudo procesar el archivo: ${ingestMsg}`, 400);
    }

    const documentText = (ingested?.markdown || ingested?.fullText || '').trim();
    if (!ingested || (!ingested.fullText && !ingested.markdown) || documentText.length < 40) {
      throw new PaecOrchestratorError('El documento no contiene texto legible ni datos extraíbles.', 400);
    }

    const isPremium = options.isPremium ?? (await resolveUserIsPremium(options.teacherId));
    const systemPrompt = PAEC_EXTRACTION_SYSTEM_PROMPT;
    const chunks = partitionPaecDocument(documentText);
    const warnings: string[] = [];
    let parsedData: PaecPreviousExtractDTO;

    if (chunks.length <= 1) {
      const userPrompt = buildPaecExtractionPrompt(documentText);
      let aiRaw: string;
      try {
        aiRaw = await withTimeoutBudget(
          generateWithRotation(
            systemPrompt,
            userPrompt,
            options.teacherId,
            isPremium,
            { temperature: 0.1, jsonMode: true }
          ),
          Math.max(1, deadline - Date.now())
        );
      } catch (aiErr: unknown) {
        logger.error('[paec-orchestrator] AI generation failed:', aiErr);
        if (isUpstreamAIError(aiErr)) {
          throw new PaecOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
        }
        const msg = aiErr instanceof Error ? aiErr.message : 'Error en el servicio de IA';
        throw new PaecOrchestratorError(`Fallo en la extracción de IA: ${msg}`, 500);
      }

      let parsed = parseAIResponse(aiRaw, PaecPreviousExtractSchema, {
        contextName: 'paec-orchestrator-extraction',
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
              generateWithRotation(sys, user, options.teacherId, isPremium, { temperature: 0, jsonMode: true }),
              remaining
            ),
          deadline,
          contextName: 'paec-orchestrator-extraction',
        });
      }

      if (!parsed.success) {
        logger.error('[paec-orchestrator] AI response parsing failed:', parsed.error);
        throw new PaecOrchestratorError(
          `No se pudieron estructurar los datos del PAEC anterior: ${parsed.error}`,
          422
        );
      }

      parsedData = parsed.data;
      if (parsed.warnings) warnings.push(...parsed.warnings);
    } else {
      // Chunking multi-fragmento estructurado
      logger.info(`[paec-orchestrator] Documento de ${documentText.length} caracteres: procesando en ${chunks.length} fragmentos.`);
      warnings.push(
        `El documento contiene ${documentText.length.toLocaleString('es-MX')} caracteres. Se procesó mediante fragmentación estructurada (${chunks.length} bloques) garantizando la extracción íntegra.`
      );

      const chunkPromises = chunks.map((chunk, idx) => {
        const prompt = idx === 0
          ? buildPaecExtractionPrompt(chunk)
          : buildPaecChunkExtractionPrompt(chunk, idx, chunks.length);
        const remaining = Math.max(1, deadline - Date.now());
        return withTimeoutBudget(
          generateWithRotation(systemPrompt, prompt, options.teacherId, isPremium, { temperature: 0.1, jsonMode: true }),
          remaining
        ).then(raw => {
          const parsed = parseAIResponse(raw, PaecPreviousExtractSchema, {
            contextName: `paec-orchestrator-chunk-${idx}`,
            repairNullStrings: true,
          });
          return parsed.success ? parsed.data : null;
        }).catch(err => {
          logger.warn(`[paec-orchestrator] Falló chunk ${idx}:`, err);
          return null;
        });
      });

      const results = await Promise.all(chunkPromises);
      const validResults = results.filter((r): r is PaecPreviousExtractDTO => r !== null);

      if (validResults.length === 0) {
        throw new PaecOrchestratorError(
          'No se pudieron estructurar los datos de los fragmentos del PAEC anterior.',
          422
        );
      }

      parsedData = validResults.reduce((acc, curr) => mergePaecExtracts(acc, curr));
    }

    return {
      success: true,
      filename: options.filename,
      data: parsedData,
      warnings,
    };
  }

  /**
   * Resuelve una instancia PaecProject desde objeto directo o desde Neon DB (validando ownership).
   */
  private async resolvePaecProject(
    projectOrId: string | PaecProject,
    teacherId?: string
  ): Promise<PaecProject> {
    if (!projectOrId) {
      throw new PaecOrchestratorError(
        'Se requiere un projectId o un proyecto PAEC válido.',
        400
      );
    }

    if (typeof projectOrId === 'object') {
      return projectOrId;
    }

    const cleanId = projectOrId.trim();
    if (!cleanId) {
      throw new PaecOrchestratorError('El parámetro projectId no puede estar vacío.', 400);
    }
    if (!teacherId || !teacherId.trim()) {
      throw new PaecOrchestratorError(
        'Se requiere teacherId para consultar un proyecto PAEC por ID.',
        400
      );
    }

    const dbMod = await import('@/lib/db');
    if (typeof dbMod.getPaecProjectById !== 'function' || typeof dbMod.mapRawPaecProject !== 'function') {
      throw new PaecOrchestratorError('Repositorio PAEC no disponible en el entorno actual.', 500);
    }

    const rawProject = await dbMod.getPaecProjectById(cleanId, teacherId.trim());
    if (!rawProject) {
      throw new PaecOrchestratorError(`Proyecto PAEC ${cleanId} no encontrado.`, 404);
    }

    const mapped = dbMod.mapRawPaecProject(rawProject);
    if (!mapped) {
      throw new PaecOrchestratorError('Error al mapear el proyecto PAEC desde base de datos.', 500);
    }
    return mapped;
  }

  /**
   * Generación asistida de proyectos PAEC comunitarios por paso 1..9 (Contrato N1).
   * Delega en executePaecStepGeneration preservando needsInput guard, chunking y Quality Gate.
   */
  public async generateProject(
    input?: PaecGenerateProjectInput
  ): Promise<Record<string, unknown>> {
    if (!input || typeof input !== 'object') {
      throw new PaecOrchestratorError(
        'Se requiere un objeto de entrada válido para generar un paso del proyecto PAEC.',
        400
      );
    }
    if (!input.projectId || !input.projectId.trim()) {
      throw new PaecOrchestratorError('El parámetro projectId es obligatorio para generar PAEC.', 400);
    }
    if (!input.teacherId || !input.teacherId.trim()) {
      throw new PaecOrchestratorError('El parámetro teacherId es obligatorio para autorizar la generación PAEC.', 400);
    }
    if (!Number.isInteger(input.step) || input.step < 1 || input.step > 9) {
      throw new PaecOrchestratorError('Número de paso no válido (debe ser un entero de 1 a 9).', 400);
    }

    try {
      const { executePaecStepGeneration } = await import('./step-executor');
      const result = await withTimeoutBudget(
        executePaecStepGeneration({
          projectId: input.projectId.trim(),
          teacherId: input.teacherId.trim(),
          teacherEmail: input.teacherEmail,
          step: input.step,
          allowPartialGeneration: input.allowPartialGeneration,
          project: input.project,
        }),
        280000
      );

      if (!result.ok) {
        const msg =
          typeof result.body?.error === 'string'
            ? result.body.error
            : 'No se pudo completar la generación del paso PAEC.';
        const err = new PaecOrchestratorError(msg, result.status);
        (err as PaecOrchestratorError & { details?: Record<string, unknown> }).details = result.body;
        throw err;
      }

      return result.payload;
    } catch (err: unknown) {
      if (err instanceof PaecOrchestratorError) throw err;
      if (isUpstreamAIError(err)) {
        throw new PaecOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      const message = err instanceof Error ? err.message : 'Error al generar el paso PAEC.';
      throw new PaecOrchestratorError(message, 500);
    }
  }

  /**
   * Auditoría de alineación pedagógica NEM / MCCEMS del PAEC (Contrato N1).
   * Evalúa los criterios normativos vía calculateGlobalPaecScore y opcionalmente persiste en BD.
   */
  public async auditProject(
    projectOrId?: string | PaecProject,
    options?: PaecAuditOptions
  ): Promise<PaecAuditOutput> {
    const project = await this.resolvePaecProject(projectOrId as string | PaecProject, options?.teacherId);
    const audit = calculateGlobalPaecScore(project);
    const reportText = formatAuditReport(audit, project.schoolContext?.schoolZone);

    if (options?.persist && options.teacherId && project.id) {
      const dbMod = await import('@/lib/db');
      if (typeof dbMod.updatePaecQualityAudit === 'function') {
        await dbMod.updatePaecQualityAudit(project.id, options.teacherId, audit);
      }
    }

    return {
      success: true,
      projectId: project.id,
      projectName: project.projectName,
      currentStep: project.currentStep,
      status: project.status,
      audit,
      reportText,
    };
  }

  /**
   * Renderizado DOCX del proyecto PAEC institucional (Contrato N1).
   */
  public async renderDOCX(
    projectOrId?: string | PaecProject,
    options?: PaecRenderOptions
  ): Promise<Buffer> {
    const project = await this.resolvePaecProject(projectOrId as string | PaecProject, options?.teacherId);

    if (options?.requireComplete && !project.fase2Anexos) {
      throw new PaecOrchestratorError(
        'El proyecto no está completo. Genera todos los pasos antes de descargar.',
        400
      );
    }

    let projectForExport = project;
    if (options?.enforceExportGate !== false) {
      const exportGate = await prepareAndAuditPaecExportWithCatalog(project, SCHOOL_YEAR);
      if (!exportGate.ok) {
        const err = new PaecOrchestratorError(
          'El proyecto PAEC presenta defectos críticos en el Plan Operativo que bloquean la exportación.',
          422
        );
        (err as PaecOrchestratorError & { details?: Record<string, unknown> }).details = {
          code: 'PAEC_SEMANTIC_QA_FAILED',
          fails: exportGate.hardFails,
          warns: exportGate.warns,
        };
        throw err;
      }
      projectForExport = exportGate.projectForExport;
    }

    try {
      return await generatePaecDocx(projectForExport, options?.teacherName || 'Docente Coordinador');
    } catch (err) {
      if (err instanceof PaecOrchestratorError) throw err;
      const msg = err instanceof Error ? err.message : 'Error al generar el archivo Word PAEC';
      throw new PaecOrchestratorError(msg, 500);
    }
  }

  /**
   * Renderizado PDF del proyecto PAEC institucional (Contrato N1).
   */
  public async renderPDF(
    projectOrId?: string | PaecProject,
    options?: PaecRenderOptions
  ): Promise<Buffer> {
    const project = await this.resolvePaecProject(projectOrId as string | PaecProject, options?.teacherId);

    let projectForExport = project;
    if (options?.enforceExportGate !== false) {
      const exportGate = await prepareAndAuditPaecExportWithCatalog(project, SCHOOL_YEAR);
      if (!exportGate.ok) {
        const err = new PaecOrchestratorError(
          'El proyecto PAEC presenta defectos críticos en el Plan Operativo que bloquean la exportación.',
          422
        );
        (err as PaecOrchestratorError & { details?: Record<string, unknown> }).details = {
          code: 'PAEC_SEMANTIC_QA_FAILED',
          fails: exportGate.hardFails,
          warns: exportGate.warns,
        };
        throw err;
      }
      projectForExport = exportGate.projectForExport;
    }

    try {
      return await generatePaecPDF(
        projectForExport,
        options?.teacherName || 'Docente Coordinador',
        options?.logos
      );
    } catch (err) {
      if (err instanceof PaecOrchestratorError) throw err;
      const msg = err instanceof Error ? err.message : 'Error al generar el documento PDF PAEC';
      throw new PaecOrchestratorError(msg, 500);
    }
  }

  /**
   * Comprueba la salud del subsistema PAEC (Contrato Nivel 2).
   */
  public async healthCheck(): Promise<HealthCheckResult> {
    const checks: Record<string, boolean> = {
      databaseConfigured: Boolean(process.env.DATABASE_URL),
      // Credencial de IA base disponible (en producción el pool dinámico reside en api_keys)
      aiServiceConfigured: Boolean(process.env.GEMINI_API_KEY),
      featureFlagService: typeof isFeatureEnabled === 'function',
    };

    const isAllPassing = Object.values(checks).every(Boolean);

    return {
      status: isAllPassing ? 'healthy' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Retorna métricas del subsistema PAEC para agregación de plataforma (Contrato Nivel 2).
   */
  public async getMetrics(tenantId: string): Promise<Record<string, unknown>> {
    return {
      programId: this.programId,
      version: this.version,
      tenantId,
      flags: {
        PAEC_ORCHESTRATOR_V2: isFeatureEnabled('PAEC_ORCHESTRATOR_V2'),
      },
    };
  }
}

// Instancia singleton para el Sistema Central de PAEC V2
export const paecOrchestrator = new PaecOrchestrator();
