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
import {
  normalizePmcCategoria,
  normalizePmcTema,
} from '@/lib/constants/pmc-categorias';
import { reconcilePmcStaff } from '@/lib/pmc/staff-reconciler';
import {
  validateNormalizedText,
  deriveMetasPreviasFromElementos,
  deriveElementosFromMetasPrevias,
  calculatePmcCoverage,
  cleanPmcPlaceholders,
  type PmcExtractionCoverage,
} from '@/lib/pmc/plan-element-normalizer';
import { sql } from '@/lib/db';
import { extractPmcPreviousWithPartitioning } from './pmc-partitioner';
import {
  executePmcStepGeneration,
  resolvePmcStepType,
  type PmcStepType,
} from './step-generator';
import {
  buildPaecDiagnosticParts,
  countPlantelFields,
  getPaecIngestionSummary,
  mergePaecIntoDiagnostic,
  type PaecIngestionSummary,
} from './paec-diagnostic-fusion';
import { generatePmcDocx, type PmcProject as PmcDocxProject } from '@/lib/pmc-docx-generator';
import {
  generatePmcDocxMaestro,
  resolveMaestroRejection,
  resolvePersonalForMaestro,
  type PmcProjectMasterData,
  type PmcCatalogoMetaItem,
} from '@/lib/pmc-docx-maestro-builder';
import { auditPmcProject, type PmcProjectLike } from '@/lib/qa/paec-pmc-semantic-qa';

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

export interface PmcGenerateOptions {
  teacherId: string;
  teacherEmail?: string;
  isAdmin?: boolean;
  isPremium?: boolean;
  project?: Record<string, unknown>;
}

export interface PmcGenerateResult {
  success: boolean;
  projectId: string;
  step: PmcStepType;
  data?: unknown;
  diagnostico_generado?: unknown;
  plan_accion?: unknown;
  quality_audit?: unknown;
  warning?: string;
  project?: unknown;
}

export interface PmcImportPaecOptions {
  teacherId?: string;
  pmcProjectId?: string;
  existingDiagnostic?: string;
}

export interface PmcImportPaecResult {
  success: true;
  paecId: string;
  projectName: string;
  school: Record<string, unknown>;
  community: Record<string, unknown>;
  diagnosticParts: string[];
  mergedDiagnostic: string;
  summary: PaecIngestionSummary;
  persistedToPmcId?: string;
  [key: string]: unknown;
}

export interface PmcRenderDocxOptions {
  teacherId?: string;
  teacher?: { id?: string; email?: string | null; school_cct?: string | null; [key: string]: unknown };
  maestro?: boolean;
  enforceSemanticQa?: boolean;
}

export interface IPmcOrchestrator extends IProgramSystem {
  ingestDocument(
    type: PmcDocumentType,
    buffer: Buffer,
    options: PmcIngestOptions
  ): Promise<PmcExtractionSuccess>;

  generate(
    projectId: string,
    step?: PmcStepType | number,
    options?: PmcGenerateOptions
  ): Promise<PmcGenerateResult>;
  importPaec(
    paecId: string,
    options?: PmcImportPaecOptions
  ): Promise<PmcImportPaecResult>;
  renderDOCX(
    projectIdOrProject: string | PmcDocxProject,
    options?: PmcRenderDocxOptions
  ): Promise<Buffer>;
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

        // B3 - Invariante numérico del lado servidor (Cero fabricación B-001) y limpieza de placeholders
        const validatedElementos = (parsed.data.elementos_plan || []).map((elem) => {
          const cleanedNorm = cleanPmcPlaceholders(elem.texto_normalizado);
          const val = validateNormalizedText(elem.texto_original, cleanedNorm || elem.texto_normalizado);
          if (!val.ok) {
            parsed.warnings.push(
              `Normalización rechazada por invariantes de datos: faltan cifras [${val.faltantes.join(', ')}] en ${elem.tipo}. Se conserva texto original.`
            );
            return {
              ...elem,
              texto_normalizado: cleanPmcPlaceholders(elem.texto_original),
              requiere_revision: true,
            };
          }
          return {
            ...elem,
            texto_normalizado: cleanedNorm || cleanPmcPlaceholders(elem.texto_original),
          };
        });

        const finalElementos = validatedElementos.length > 0
          ? validatedElementos
          : deriveElementosFromMetasPrevias(parsed.data.metas_institucionales_previas);

        // Reconciliación arquitectónica de plantilla: consolida staffData, participantes, directorName y elementosPlan
        const reconciled = reconcilePmcStaff({
          extractedStaff: parsed.data.staffData,
          participantes: parsed.data.participantes,
          directorName: parsed.data.directorName,
          targetTotalStaff: parsed.data.totalStaff,
          cicloEscolar: parsed.data.cicloEscolar,
          elementosPlan: finalElementos,
        });

        // B1 - Derivar metas_institucionales_previas a partir de elementos_plan
        const derivedMetas = deriveMetasPreviasFromElementos(
          finalElementos,
          parsed.data.metas_institucionales_previas
        );

        const normalizedMetasPrevias = derivedMetas.map((m) => {
          const catNorm = normalizePmcCategoria(m.categoria);
          const temaNorm = normalizePmcTema(m.tema, catNorm);
          return {
            ...m,
            meta: cleanPmcPlaceholders(m.meta),
            estrategia: cleanPmcPlaceholders(m.estrategia),
            categoria: catNorm,
            tema: temaNorm,
          };
        });

        const normalizedElementosPlan = finalElementos.map((elem) => {
          const catNorm = normalizePmcCategoria(elem.categoria);
          const temaNorm = normalizePmcTema(elem.tema, catNorm);
          return {
            ...elem,
            texto_normalizado: cleanPmcPlaceholders(elem.texto_normalizado),
            categoria: catNorm,
            tema: temaNorm,
          };
        });

        const categoriasMap = new Map<string, Set<string>>();
        for (const cp of parsed.data.categorias_priorizadas || []) {
          if (cp && cp.categoria) {
            const catNorm = normalizePmcCategoria(cp.categoria);
            if (!categoriasMap.has(catNorm)) {
              categoriasMap.set(catNorm, new Set());
            }
            for (const t of cp.temas || []) {
              const tNorm = normalizePmcTema(t, catNorm);
              if (tNorm) categoriasMap.get(catNorm)!.add(tNorm);
            }
          }
        }
        for (const m of normalizedMetasPrevias) {
          if (m.categoria) {
            if (!categoriasMap.has(m.categoria)) {
              categoriasMap.set(m.categoria, new Set());
            }
            if (m.tema) {
              categoriasMap.get(m.categoria)!.add(m.tema);
            }
          }
        }

        const reconciledCategoriasPriorizadas = Array.from(categoriasMap.entries()).map(
          ([categoria, temasSet]) => ({
            categoria,
            temas: Array.from(temasSet),
          })
        );

        const totalExtraidos = normalizedElementosPlan.length;
        const coverage = calculatePmcCoverage(
          parsed.data.totales_detectados,
          normalizedMetasPrevias.length,
          totalExtraidos,
          extractionResult.expectedActivities
        );

        if (coverage.parcial) {
          parsed.warnings.push(
            `Cobertura ${totalExtraidos}/${extractionResult.expectedActivities} (${Math.round((coverage.ratio || 0) * 100)}%): faltan metas por estructurar. Revise antes de generar.`
          );
        }

        return {
          success: true,
          filename: options.filename,
          data: {
            ...parsed.data,
            totalStaff: reconciled.totalStaff,
            staffData: reconciled.staff,
            participantes: parsed.data.participantes || [],
            elementos_plan: normalizedElementosPlan,
            metas_institucionales_previas: normalizedMetasPrevias,
            categorias_priorizadas: reconciledCategoriasPriorizadas,
            cobertura_incompleta: coverage.parcial,
          },
          warnings: parsed.warnings,
          coverage: {
            ...coverage,
            truncado: extractionResult.truncado,
          },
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
   * Delega en executePmcStepGeneration preservando guardas normativas, áreas obligatorias 5.1 y BD.
   */
  public async generate(
    projectId: string,
    step?: PmcStepType | number,
    options?: PmcGenerateOptions
  ): Promise<PmcGenerateResult> {
    if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
      throw new PmcOrchestratorError('El parámetro projectId es obligatorio para generar una fase del PMC.', 400);
    }

    const resolvedStep = resolvePmcStepType(step);
    if (!resolvedStep) {
      throw new PmcOrchestratorError(
        "El paso debe ser 'normativa' (1), 'diagnostico' (2) o 'plan_accion' (3).",
        400
      );
    }

    if (!options?.teacherId || !options.teacherId.trim()) {
      throw new PmcOrchestratorError(
        'Se requiere teacherId para autorizar y ejecutar la generación del PMC.',
        400
      );
    }

    try {
      const result = await withTimeoutBudget(
        executePmcStepGeneration({
          projectId: projectId.trim(),
          step: resolvedStep,
          teacherId: options.teacherId.trim(),
          teacherEmail: options.teacherEmail,
          isAdmin: options.isAdmin,
          isPremium: options.isPremium,
          project: options.project,
        }),
        115000
      );

      if (!result.ok) {
        const msg = typeof result.body?.error === 'string'
          ? result.body.error
          : 'No se pudo completar la generación del paso PMC.';
        const err = new PmcOrchestratorError(msg, result.status);
        (err as PmcOrchestratorError & { details?: Record<string, unknown> }).details = result.body;
        throw err;
      }

      return {
        ...(result.payload as Omit<PmcGenerateResult, 'projectId' | 'step' | 'success'>),
        success: true,
        projectId: projectId.trim(),
        step: resolvedStep,
      };
    } catch (err: unknown) {
      if (err instanceof PmcOrchestratorError) throw err;
      if (isUpstreamAIError(err)) {
        throw new PmcOrchestratorError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      const message = err instanceof Error ? err.message : 'Error al generar fase del PMC';
      throw new PmcOrchestratorError(message, 500);
    }
  }

  /**
   * Importación de contexto territorial y proyectos PAEC hacia PMC (Contrato N1).
   * Fusiona campos comunitarios y del plantel vía paec-diagnostic-fusion.ts y opcionalmente persiste en PMC.
   */
  public async importPaec(
    paecId: string,
    options?: PmcImportPaecOptions
  ): Promise<PmcImportPaecResult> {
    if (!paecId || typeof paecId !== 'string' || !paecId.trim()) {
      throw new PmcOrchestratorError('El parámetro paecId es obligatorio para importar contexto PAEC.', 400);
    }

    const cleanPaecId = paecId.trim();
    const db = sql();
    const rows = options?.teacherId
      ? await db`
          SELECT id, teacher_id, project_name, problem_statement, school_context, community_context
          FROM paec_projects
          WHERE id = ${cleanPaecId}
            AND teacher_id = ${options.teacherId}
          LIMIT 1
        `
      : await db`
          SELECT id, teacher_id, project_name, problem_statement, school_context, community_context
          FROM paec_projects
          WHERE id = ${cleanPaecId}
          LIMIT 1
        `;

    const paecRow = rows?.[0] as Record<string, unknown> | undefined;
    if (!paecRow) {
      throw new PmcOrchestratorError(`Proyecto PAEC ${cleanPaecId} no encontrado.`, 404);
    }

    const parseObj = (val: unknown): Record<string, unknown> => {
      if (!val) return {};
      if (typeof val === 'object') return val as Record<string, unknown>;
      try {
        return JSON.parse(String(val)) as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    const school = parseObj(paecRow.school_context);
    const community = parseObj(paecRow.community_context);
    const projectName = String(paecRow.project_name || 'PAEC');
    const problemStatement =
      typeof paecRow.problem_statement === 'string' ? paecRow.problem_statement : null;

    const diagnosticParts = buildPaecDiagnosticParts(
      {
        context: typeof community.context === 'string' ? community.context : null,
        location: typeof community.location === 'string' ? community.location : null,
        problematics: typeof community.problematics === 'string' ? community.problematics : null,
        economicActivities:
          typeof community.economicActivities === 'string' ? community.economicActivities : null,
      },
      { projectName, problemStatement }
    );

    const plantelCount = countPlantelFields({
      schoolName: typeof school.schoolName === 'string' ? school.schoolName : null,
      cct: typeof school.cct === 'string' ? school.cct : null,
      directorName: typeof school.directorName === 'string' ? school.directorName : null,
      supervisorName: typeof school.supervisorName === 'string' ? school.supervisorName : null,
      schoolZone: typeof school.schoolZone === 'string' ? school.schoolZone : null,
      municipality: typeof school.municipality === 'string' ? school.municipality : null,
      locality: typeof school.locality === 'string' ? school.locality : null,
    });

    const summary = getPaecIngestionSummary(diagnosticParts.length, plantelCount);
    const paecCombinedText = diagnosticParts.join('\n');

    let baseDiagnostic = options?.existingDiagnostic ?? '';
    let persistedToPmcId: string | undefined;

    if (options?.pmcProjectId && options?.teacherId) {
      const pmcRows = await db`
        SELECT id, diagnostico_comunidad
        FROM pmc_projects
        WHERE id = ${options.pmcProjectId}
          AND teacher_id = ${options.teacherId}
        LIMIT 1
      `;
      const pmcRow = pmcRows?.[0] as { id: string; diagnostico_comunidad?: string | null } | undefined;
      if (!pmcRow) {
        throw new PmcOrchestratorError(
          `Proyecto PMC destino ${options.pmcProjectId} no encontrado.`,
          404
        );
      }
      if (!baseDiagnostic && typeof pmcRow.diagnostico_comunidad === 'string') {
        baseDiagnostic = pmcRow.diagnostico_comunidad;
      }
      const merged = paecCombinedText
        ? mergePaecIntoDiagnostic(baseDiagnostic, paecCombinedText)
        : baseDiagnostic;

      if (paecCombinedText) {
        await db`
          UPDATE pmc_projects
          SET diagnostico_comunidad = ${merged},
              updated_at = NOW()
          WHERE id = ${options.pmcProjectId}
            AND teacher_id = ${options.teacherId}
        `;
      }
      persistedToPmcId = pmcRow.id;

      return {
        success: true,
        paecId: cleanPaecId,
        projectName,
        school,
        community,
        diagnosticParts,
        mergedDiagnostic: merged,
        summary,
        persistedToPmcId,
      };
    }

    const mergedDiagnostic = paecCombinedText
      ? mergePaecIntoDiagnostic(baseDiagnostic, paecCombinedText)
      : baseDiagnostic;

    return {
      success: true,
      paecId: cleanPaecId,
      projectName,
      school,
      community,
      diagnosticParts,
      mergedDiagnostic,
      summary,
    };
  }

  /**
   * Genera el archivo DOCX institucional del PMC (Contrato N1).
   * Soporta ID en BD (con aislamiento por teacherId) o instancia directa PmcProject,
   * tanto en formato oficial estándar como Documento Maestro 5.2.
   */
  public async renderDOCX(
    projectIdOrProject: string | PmcDocxProject,
    options?: PmcRenderDocxOptions
  ): Promise<Buffer> {
    if (!projectIdOrProject) {
      throw new PmcOrchestratorError(
        'Se requiere un projectId o un proyecto PMC válido para renderizar el DOCX.',
        400
      );
    }

    let project: Record<string, unknown> | undefined;
    if (typeof projectIdOrProject === 'string') {
      const cleanId = projectIdOrProject.trim();
      if (!cleanId) {
        throw new PmcOrchestratorError('El parámetro projectId no puede estar vacío.', 400);
      }
      const db = sql();
      const rows = options?.teacherId
        ? await db`
            SELECT *
            FROM pmc_projects
            WHERE id = ${cleanId}
              AND teacher_id = ${options.teacherId}
            LIMIT 1
          `
        : await db`
            SELECT *
            FROM pmc_projects
            WHERE id = ${cleanId}
            LIMIT 1
          `;
      project = rows?.[0] as Record<string, unknown> | undefined;
      if (!project) {
        throw new PmcOrchestratorError(`Proyecto PMC ${cleanId} no encontrado.`, 404);
      }
    } else if (typeof projectIdOrProject === 'object') {
      project = projectIdOrProject as unknown as Record<string, unknown>;
    }

    if (!project) {
      throw new PmcOrchestratorError('Estructura de proyecto PMC inválida.', 400);
    }

    if (options?.enforceSemanticQa !== false) {
      const semanticQa = auditPmcProject(project as unknown as PmcProjectLike, { strict: false });
      if (!semanticQa.passed) {
        const err = new PmcOrchestratorError(
          'El PMC presenta errores críticos que bloquean la descarga oficial.',
          422
        );
        (err as PmcOrchestratorError & { details?: Record<string, unknown> }).details = {
          code: 'PMC_SEMANTIC_QA_FAILED',
          fails: semanticQa.fails,
          warns: semanticQa.warns,
        };
        throw err;
      }
    }

    if (options?.maestro) {
      const rejection = resolveMaestroRejection(project);
      if (rejection.rejected) {
        const err = new PmcOrchestratorError(
          String((rejection.body as { error?: string }).error || 'Proyecto PMC incompleto para versión Maestro.'),
          rejection.status
        );
        (err as PmcOrchestratorError & { details?: Record<string, unknown> }).details =
          rejection.body as unknown as Record<string, unknown>;
        throw err;
      }

      const db = sql();
      let catalogoMetasRows: PmcCatalogoMetaItem[] = [];
      try {
        const rows = await db`
          SELECT id, nombre, categoria, subcategoria, articulos, vigencia, aplicabilidad_nivel, aplicabilidad_justificacion, evidencia, orden_display
          FROM pmc_catalogo_metas
          WHERE vigencia = TRUE
          ORDER BY orden_display ASC
        `;
        catalogoMetasRows = rows as unknown as PmcCatalogoMetaItem[];
      } catch (error) {
        logger.warn('[pmc-orchestrator:renderDOCX] Error consultando catálogo de metas:', error);
        catalogoMetasRows = [];
      }

      const teacherForMaestro = options.teacher ?? {
        id: options.teacherId || String(project.teacher_id || ''),
      };
      const personalRows = await resolvePersonalForMaestro(db, project, teacherForMaestro);
      return generatePmcDocxMaestro(project as unknown as PmcProjectMasterData, {
        catalogoMetas: catalogoMetasRows,
        personal: personalRows,
      });
    }

    try {
      return await generatePmcDocx(project as unknown as PmcDocxProject);
    } catch (err) {
      if (err instanceof PmcOrchestratorError) throw err;
      const msg = err instanceof Error ? err.message : 'Error al renderizar DOCX del PMC';
      throw new PmcOrchestratorError(msg, 500);
    }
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
