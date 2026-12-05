/**
 * orchestrator.ts — Orquestador Central del PMC CREAA (Nivel 1)
 * SIGPDA-EMS · MCCEMS Ciclo Escolar 2026-2027
 * 
 * Implementa el contrato IProgramSystem de Plataforma Nivel 2 y centraliza la
 * ingesta documental (F11, Estadística 911, PMC anterior), generación de diagnósticos
 * y exportación DOCX/PDF bajo el patrón Strangler Fig (controlado por la feature flag
 * PMC_ORCHESTRATOR_V2).
 */

import type { IProgramSystem, HealthCheckResult, ProgramId } from '@/lib/platform/interfaces';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { ingestDocument } from '@/lib/document-ingestion';
import { generateWithRotation, resolveUserIsPremium } from '@/lib/ai-provider';
import { parseAIResponse } from '@/lib/ai-response-parser';
import { logger } from '@/lib/logger';
import {
  F11_EXTRACTION_SYSTEM_PROMPT,
  buildF11ExtractionPrompt,
  F11ExtractSchema,
  F11ExtractDTO,
} from '@/lib/prompts/f11-extraction';
import { parseF11Layout } from '@/lib/f11-layout-calculator';
import {
  ESTADISTICA_911_EXTRACTION_SYSTEM_PROMPT,
  buildEstadistica911ExtractionPrompt,
  Estadistica911ExtractSchema,
  Estadistica911ExtractDTO,
} from '@/lib/prompts/estadistica-911-extraction';
import { parseConcentrado911Layout } from '@/lib/concentrado-911-calculator';
import { type PmcExtractionCoverage } from '@/lib/pmc/plan-element-normalizer';
import {
  reconcilePreviousExtractionWithInvariants,
  type EnterpriseReconcileSummary,
} from '@/lib/pmc/previous-extraction-reconciler';
import { extractPmcPreviousWithPartitioning } from './pmc-partitioner';

export type PmcDocumentType = 'f11' | '911' | 'previous';

export interface PmcIngestOptions {
  filename: string;
  mimeType?: string;
  teacherId: string;
  requestedMomento?: string;
  isPremium?: boolean;
}

export type { PmcExtractionCoverage };

export interface PmcExtractionSuccess<T = unknown> {
  success: true;
  filename: string;
  data: T;
  warnings?: string[];
  coverage?: PmcExtractionCoverage;
  reconciliacionEnterprise?: EnterpriseReconcileSummary;
}

export class PmcOrchestratorError extends Error {
  public status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PmcOrchestratorError';
    this.status = status;
  }
}

import {
  withTimeoutBudget,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
  correctiveRetry,
} from '@/lib/ai-resilience';

export {
  withTimeoutBudget,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
  correctiveRetry,
};

export interface IPmcOrchestrator extends IProgramSystem {
  ingestDocument(
    type: PmcDocumentType,
    buffer: Buffer,
    options: PmcIngestOptions
  ): Promise<PmcExtractionSuccess>;

  generate(projectId: string, step?: number): Promise<{ success: boolean; projectId: string }>;
  importPaec(paecId: string): Promise<Record<string, unknown>>;
  renderDOCX(projectId: string): Promise<Buffer>;
}

export class PmcOrchestrator implements IPmcOrchestrator {
  public readonly programId: ProgramId = 'pmc';
  public readonly version: string = '2.0.0';

  /**
   * Ingesta y extrae datos estructurados de documentos del PMC (F11, 911, PMC anterior).
   */
  public async ingestDocument(
    type: PmcDocumentType,
    buffer: Buffer,
    options: PmcIngestOptions
  ): Promise<PmcExtractionSuccess> {
    return withTimeoutBudget(
      this.executeIngestDocument(type, buffer, options),
      90000
    );
  }

  private async executeIngestDocument(
    type: PmcDocumentType,
    buffer: Buffer,
    options: PmcIngestOptions
  ): Promise<PmcExtractionSuccess> {
    const isPremium = options.isPremium !== undefined
      ? options.isPremium
      : await resolveUserIsPremium(options.teacherId);

    // 0. Si es F11, el parser determinista por coordenadas corre ANTES que cualquier IA (H-219 / B-001)
    if (type === 'f11') {
      try {
        const layoutResult = await parseF11Layout(buffer);
        if (layoutResult && layoutResult.totalAlumnos >= 1) {
          const data: F11ExtractDTO = {
            cicloEscolar: layoutResult.cicloEscolar || '',
            schoolName: layoutResult.schoolName || '',
            schoolCct: layoutResult.schoolCct || '',
            directorName: layoutResult.directorName || '',
            totalAlumnos: layoutResult.totalAlumnos,
            totalDocentes: null,
            totalGrupos: Object.keys(layoutResult.grupos).length,
            promedioGeneral: layoutResult.promedioGeneral,
            aprobadosPorcentaje: layoutResult.porcentajes.aprobados,
            reprobadosPorcentaje: layoutResult.porcentajes.reprobados,
            regulares: layoutResult.regulares,
            irregulares: layoutResult.irregulares,
            aprobados: layoutResult.aprobados,
            reprobados: layoutResult.reprobados,
            bajas: layoutResult.bajas,
            sinCalificacion: layoutResult.bajas,
            porcentajes: layoutResult.porcentajes,
            listaAlumnos: layoutResult.alumnos.map(a => ({
              curp: a.curp,
              nombre: a.nombre,
              nia: a.nia,
              grupo: a.grupo,
              promedio: a.promedioGeneral,
              situacion: a.situacion,
              clase: a.clase,
              materiasCinco: a.materiasCinco,
            })),
            reprobacionPorMateria: layoutResult.materias.map(m => ({
              materia: m.materia,
              n: m.n,
              reprobados: m.reprobados,
              porcentaje: m.reprobacion_actual,
              porcentajeAprobacion: m.aprobacion_actual,
              metaSugerida: m.reprobacion_meta_sugerida,
              metaConfirmada: false,
              detallePorGrupo: m.detallePorGrupo,
            })),
            promediosPorAsignatura: layoutResult.promediosPorAsignatura,
            cobertura: {
              alumnosDetectados: layoutResult.totalAlumnos,
              alumnosConCalificacion: layoutResult.totalConCalificacion,
              gruposDetectados: Object.keys(layoutResult.grupos).length,
            },
            docentes: [],
            docentesPorAsignatura: [],
            observaciones: '',
          };
          return {
            success: true,
            filename: options.filename,
            data,
            warnings: layoutResult.warnings,
          };
        }
      } catch (err) {
        logger.warn('[pmc-orchestrator:f11] Falló parser determinista de coordenadas, procediendo a OCR/IA:', err);
      }
    }

    // 0.1 Si es 911, el parser determinista por coordenadas corre ANTES que cualquier IA (H-220 / B-001) solo si es PDF
    if (type === '911') {
      const isPdf = options.filename.toLowerCase().endsWith('.pdf') || (options.mimeType || '').includes('pdf');
      if (isPdf) {
        try {
          const layoutResult = await parseConcentrado911Layout(buffer, {
            filename: options.filename,
            momento: options.requestedMomento,
          });

          if (!layoutResult.isScanned && (layoutResult.existencia || layoutResult.matriculaInicio || layoutResult.matriculaInicioFinDoc)) {
            const warnings = [...layoutResult.warnings];
            if (layoutResult.tipoReporte === 'fin') {
              if (!layoutResult.existencia) warnings.push('Falta existencia en la fila GENERAL del concentrado de fin.');
              if (layoutResult.bajas === null) warnings.push('Falta total de bajas en el concentrado de fin.');
            } else if (layoutResult.tipoReporte === 'inicio') {
              if (!layoutResult.matriculaInicio) warnings.push('Falta matrícula de inicio en el concentrado.');
            }

            const data: Estadistica911ExtractDTO = {
              cicloEscolar: layoutResult.cicloEscolar || '',
              schoolName: layoutResult.schoolName || '',
              schoolCct: layoutResult.schoolCct || '',
              directorName: '',
              supervisorName: '',
              tipoReporte: layoutResult.tipoReporte,
              momento: (options.requestedMomento || (layoutResult.tipoReporte === 'fin' ? 'fin_anterior' : 'inicio_actual')) as Estadistica911ExtractDTO['momento'],
              matriculaInicio: layoutResult.matriculaInicio ?? layoutResult.matriculaInicioFinDoc,
              altas: layoutResult.altas,
              bajas: layoutResult.bajas,
              existencia: layoutResult.existencia,
              regulares: layoutResult.regulares,
              irregulares: layoutResult.irregulares,
              totalDocentes: layoutResult.totalDocentes,
              docentesHombres: null,
              docentesMujeres: null,
              totalGrupos: layoutResult.totalGrupos,
              gruposPorGrado: {},
              observaciones: '',
            };

            return {
              success: true,
              filename: options.filename,
              data,
              warnings,
            };
          }
        } catch (err) {
          logger.warn('[pmc-orchestrator:911] Falló parser determinista de coordenadas, procediendo a OCR/IA:', err);
        }
      }
    }

    // 1. Ingesta y normalización del documento a texto plano / markdown
    let ingested;
    try {
      ingested = await ingestDocument(buffer, {
        filename: options.filename,
        mimeType: options.mimeType,
        enableOcr: true,
        teacherId: options.teacherId,
      });
    } catch (ingestErr: unknown) {
      logger.error(`[pmc-orchestrator:${type}] Document ingestion failed:`, ingestErr);
      if (isUpstreamAIError(ingestErr)) {
        throw new PmcOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      const ingestMsg = ingestErr instanceof Error ? ingestErr.message : 'Formato no soportado';
      throw new PmcOrchestratorError(`No se pudo procesar el archivo: ${ingestMsg}`, 400);
    }

    if (!ingested || (!ingested.fullText && !ingested.markdown)) {
      throw new PmcOrchestratorError('El documento no contiene texto legible ni datos extraíbles.', 400);
    }

    const documentText = (ingested.markdown || ingested.fullText || '').trim();
    if (documentText.length < 40) {
      throw new PmcOrchestratorError('El documento no contiene texto legible ni datos extraíbles.', 400);
    }

    // 2. Extracción y estructuración asistida por IA según el tipo de documento
    const deadline = Date.now() + 90000;
    try {
      switch (type) {
      case 'f11': {
        const systemPrompt = F11_EXTRACTION_SYSTEM_PROMPT;
        const userPrompt = buildF11ExtractionPrompt(documentText);

        const aiRaw = await withTimeoutBudget(
          generateWithRotation(
            systemPrompt,
            userPrompt,
            options.teacherId,
            isPremium,
            { temperature: 0.1, jsonMode: true }
          ),
          Math.max(1, deadline - Date.now())
        );

        let parsed = parseAIResponse(aiRaw, F11ExtractSchema, {
          contextName: 'pmc-f11-orchestrator',
          repairNullStrings: true,
        });

        if (!parsed.success) {
          parsed = await correctiveRetry({
            systemPrompt,
            previousRaw: aiRaw,
            zodIssues: parsed.error || '',
            schema: F11ExtractSchema,
            callAI: (sys, user, remaining) =>
              withTimeoutBudget(
                generateWithRotation(sys, user, options.teacherId, isPremium, { temperature: 0, jsonMode: true }),
                remaining
              ),
            deadline,
            contextName: 'pmc-f11-orchestrator',
          });
        }

        if (!parsed.success) {
          logger.error('[pmc-orchestrator:f11] AI response parsing failed:', parsed.error);
          throw new PmcOrchestratorError(
            `No se pudieron estructurar los datos del F11: ${parsed.error}`,
            422
          );
        }

        return {
          success: true,
          filename: options.filename,
          data: parsed.data,
          warnings: parsed.warnings,
        };
      }

      case '911': {
        const systemPrompt = ESTADISTICA_911_EXTRACTION_SYSTEM_PROMPT;
        const userPrompt = buildEstadistica911ExtractionPrompt(documentText, options.requestedMomento);

        const aiRaw = await withTimeoutBudget(
          generateWithRotation(
            systemPrompt,
            userPrompt,
            options.teacherId,
            isPremium,
            { temperature: 0.1, jsonMode: true }
          ),
          Math.max(1, deadline - Date.now())
        );

        let parsed = parseAIResponse(aiRaw, Estadistica911ExtractSchema, {
          contextName: 'pmc-911-orchestrator',
          repairNullStrings: true,
        });

        if (!parsed.success) {
          parsed = await correctiveRetry({
            systemPrompt,
            previousRaw: aiRaw,
            zodIssues: parsed.error || '',
            schema: Estadistica911ExtractSchema,
            callAI: (sys, user, remaining) =>
              withTimeoutBudget(
                generateWithRotation(sys, user, options.teacherId, isPremium, { temperature: 0, jsonMode: true }),
                remaining
              ),
            deadline,
            contextName: 'pmc-911-orchestrator',
          });
        }

        if (!parsed.success) {
          logger.error('[pmc-orchestrator:911] AI response parsing failed:', parsed.error);
          throw new PmcOrchestratorError(
            `No se pudieron estructurar los datos de Estadística 911: ${parsed.error}`,
            422
          );
        }

        // H-911-OCR-001: Recalculo y derivación determinista de campos de Estadística 911 (SSOT)
        const momento = options.requestedMomento || parsed.data.momento || 'desconocido';
        const isFin = momento === 'fin_anterior' || parsed.data.tipoReporte === 'fin';

        if (isFin) {
          parsed.data.tipoReporte = 'fin';
          if (options.requestedMomento) {
            parsed.data.momento = options.requestedMomento as Estadistica911ExtractDTO['momento'];
          }

          // 1. Derivación multi-nivel de existencia
          if (parsed.data.existencia == null || parsed.data.existencia === 0) {
            if (parsed.data.existenciaFin != null && parsed.data.existenciaFin > 0) {
              parsed.data.existencia = parsed.data.existenciaFin;
            } else if (parsed.data.matriculaFinal != null && parsed.data.matriculaFinal > 0) {
              parsed.data.existencia = parsed.data.matriculaFinal;
            } else if (parsed.data.matricula != null && parsed.data.matricula > 0) {
              parsed.data.existencia = parsed.data.matricula;
            } else if (
              parsed.data.regulares != null &&
              parsed.data.irregulares != null &&
              parsed.data.regulares + parsed.data.irregulares > 0
            ) {
              parsed.data.existencia = parsed.data.regulares + parsed.data.irregulares;
            } else if (
              parsed.data.matriculaInicio != null &&
              parsed.data.bajas != null &&
              parsed.data.matriculaInicio > 0
            ) {
              parsed.data.existencia = parsed.data.matriculaInicio + (parsed.data.altas ?? 0) - parsed.data.bajas;
            } else if (parsed.data.matriculaInicio != null && parsed.data.matriculaInicio > 0) {
              parsed.data.existencia = parsed.data.matriculaInicio;
            }
          }

          // 2. Derivación de bajas
          if (parsed.data.bajas == null) {
            if (parsed.data.bajasDefinitivas != null) {
              parsed.data.bajas = parsed.data.bajasDefinitivas;
            } else if (
              parsed.data.matriculaInicio != null &&
              parsed.data.existencia != null &&
              parsed.data.matriculaInicio > parsed.data.existencia
            ) {
              parsed.data.bajas = parsed.data.matriculaInicio + (parsed.data.altas ?? 0) - parsed.data.existencia;
            } else {
              parsed.data.bajas = 0;
            }
          }

          // 3. Derivación de matriculaInicio en fin
          if (parsed.data.matriculaInicio == null || parsed.data.matriculaInicio === 0) {
            if (parsed.data.matriculaInicioFinDoc != null && parsed.data.matriculaInicioFinDoc > 0) {
              parsed.data.matriculaInicio = parsed.data.matriculaInicioFinDoc;
            } else if (parsed.data.existencia != null && parsed.data.existencia > 0) {
              parsed.data.matriculaInicio = parsed.data.existencia + (parsed.data.bajas ?? 0) - (parsed.data.altas ?? 0);
            }
          }
          parsed.data.matriculaInicioFinDoc = parsed.data.matriculaInicioFinDoc ?? parsed.data.matriculaInicio;
        } else {
          // Reporte de inicio
          if (parsed.data.matriculaInicio == null || parsed.data.matriculaInicio === 0) {
            if (parsed.data.matricula != null && parsed.data.matricula > 0) {
              parsed.data.matriculaInicio = parsed.data.matricula;
            } else if (parsed.data.existencia != null && parsed.data.existencia > 0) {
              parsed.data.matriculaInicio = parsed.data.existencia;
            }
          }
        }

        if (parsed.data.matricula == null) {
          parsed.data.matricula = parsed.data.matriculaInicio ?? parsed.data.existencia ?? null;
        }

        const finalData = {
          ...parsed.data,
          ...(options.requestedMomento ? { momento: options.requestedMomento } : {}),
        };

        return {
          success: true,
          filename: options.filename,
          data: finalData,
          warnings: parsed.warnings,
        };
      }

      case 'previous': {
        const isPremium = options.isPremium ?? false;
        const extractionResult = await extractPmcPreviousWithPartitioning({
          documentText,
          teacherId: options.teacherId,
          isPremium,
          deadline,
          contextName: 'pmc-previous-orchestrator',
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
          allowEmptyPadding: false,
          foldStaffIndividualMetas: true,
          ingestedGrid: ingested.grid,
          documentMarkdown: documentText,
        });

        return {
          success: true,
          filename: options.filename,
          data: {
            ...parsed.data,
            totalStaff: reconciled.totalStaff,
            staffData: reconciled.staffData,
            participantes: reconciled.participantes,
            elementos_plan: reconciled.elementos_plan,
            metas_institucionales_previas: reconciled.metas_institucionales_previas,
            categorias_priorizadas: reconciled.categorias_priorizadas,
            totales_detectados:
              reconciled.totales_detectados ?? parsed.data.totales_detectados,
            cobertura_incompleta: reconciled.coverage.parcial,
          },
          warnings: parsed.warnings,
          coverage: {
            ...reconciled.coverage,
            truncado: extractionResult.truncado,
          },
          ...(reconciled.enterpriseReconcile
            ? { reconciliacionEnterprise: reconciled.enterpriseReconcile }
            : {}),
        };
      }

      default:
        throw new PmcOrchestratorError(`Tipo de documento desconocido: ${type}`, 400);
      }
    } catch (err: unknown) {
      if (err instanceof PmcOrchestratorError) throw err;
      if (isUpstreamAIError(err)) {
        throw new PmcOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      throw err;
    }
  }

  /**
   * Generación de fases o pasos del PMC (Contrato N1).
   */
  public async generate(): Promise<{ success: boolean; projectId: string }> {
    throw new PmcOrchestratorError('Método generate() no implementado en la fase actual del orquestador PMC.', 501);
  }

  /**
   * Importación de contexto territorial y proyectos PAEC hacia PMC (Contrato N1).
   */
  public async importPaec(): Promise<Record<string, unknown>> {
    throw new PmcOrchestratorError('Método importPaec() no implementado en la fase actual del orquestador PMC.', 501);
  }

  /**
   * Genera el archivo DOCX institucional del PMC (Contrato N1).
   */
  public async renderDOCX(): Promise<Buffer> {
    throw new PmcOrchestratorError('Método renderDOCX() no implementado en la fase actual del orquestador PMC.', 501);
  }

  /**
   * Comprueba la salud del subsistema PMC (Contrato Nivel 2).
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
   * Retorna métricas del subsistema PMC para agregación de plataforma (Contrato Nivel 2).
   */
  public async getMetrics(tenantId: string): Promise<Record<string, unknown>> {
    return {
      programId: this.programId,
      version: this.version,
      tenantId,
      flags: {
        PMC_ORCHESTRATOR_V2: isFeatureEnabled('PMC_ORCHESTRATOR_V2'),
      },
    };
  }
}

// Instancia singleton para el Sistema Central PMC
export const pmcOrchestrator = new PmcOrchestrator();
