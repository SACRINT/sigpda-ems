/**
 * src/lib/paec/step-executor.ts — Motor compartido de ejecución de pasos PAEC (Pasos 1 a 9)
 * SIGPDA-EMS · MCCEMS Ciclo Escolar 2026-2027
 *
 * Única fuente de verdad para la generación de los 9 pasos del PAEC/PEC,
 * consumida por `PaecOrchestrator.generateProject()` (Nivel 1) y por
 * `/api/paec/[id]/generate-step` bajo Strangler Fig (`PAEC_ORCHESTRATOR_V2`).
 */

import {
  getPaecProjectById,
  getProgramsCatalogForPaec,
  markPaecProjectIncomplete,
  updatePaecProjectStep,
  updatePaecQualityAudit,
} from '@/lib/db';
import {
  extractCleanTopicFromCatalog,
  formatCurricularCatalogForPrompt,
  matchCurricularContent,
  resolveAuthoritativeUacComponent,
} from '@/lib/paec-curricular-helper';
import {
  validatePaecStepResult,
  calculateGlobalPaecScore,
} from '@/lib/paec-quality-gate';
import {
  PAEC_SYSTEM_PROMPT,
  buildPrompt3Mapeo,
  buildPrompt5DetalleCurricular,
} from '@/lib/prompts/paec-prompts';
import { getPaecRegulatoryContext } from '@/lib/paec-regulatory-context';
import { validatePaecStepInputs } from '@/lib/paec-input-guard';
import { logActivity, generateWithRotation } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { getUserLibraryContext } from '@/lib/context-extractor';
import { getInstitutionalContext } from '@/lib/institutional-context';
import { parseAIResponse } from '@/lib/ai-response-parser';
import {
  PaecPaso1Schema,
  PaecPaso2Schema,
  PaecPaso3Schema,
  PaecPaso4Schema,
  PaecPaso5Schema,
  PaecPaso8ImplementacionSchema,
  PaecPaso9GobernanzaSchema,
} from '@/lib/ai-schemas';
import { z } from 'zod';
import type { DetalleCurricularRow, MapeoRow } from '@/types/paec';
import {
  distillPaecProgression,
  isLikelyLaboralUac,
  sanitizePaecMccemsText,
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  buildPaecUacCoverageLedger,
  buildStableUacId,
  extractActiveUacsFromSchoolContext,
  paecUacMatchesStrict,
} from '@/lib/paec/transversality-and-coverage';
import { SCHOOL_YEAR } from '@/lib/config';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import { handlePaecSteps6To7 } from '@/lib/paec/step-handlers/steps-6-7';
import { handlePaecSteps8To9 } from '@/lib/paec/step-handlers/steps-8-9';
import {
  anchorChunkRowsToItems,
  dedupeByKey,
  retryWithBackoff,
  runSurgicalChunkCoverageRepair,
} from '@/lib/paec/step-handlers/chunk-runner';

export interface PaecStepExecutionInput {
  projectId: string;
  teacherId: string;
  teacherEmail?: string;
  step: number;
  allowPartialGeneration?: boolean;
  /** Proyecto ya cargado opcionalmente para evitar doble lectura en rutas API */
  project?: Record<string, unknown>;
}

export type PaecStepExecutionResult =
  | {
      ok: true;
      status: 200;
      payload: Record<string, unknown>;
      needsInput?: boolean;
    }
  | {
      ok: false;
      status: number;
      body: Record<string, unknown>;
    };

/**
 * Ejecuta la generación de un paso PAEC (1..9), aplicando needsInput guard,
 * contexto regulatorio + institucional, chunking/reparación quirúrgica en Pasos 3–7,
 * persistencia en Neon y Quality Gate por paso + auditoría global.
 */
export async function executePaecStepGeneration(
  input: PaecStepExecutionInput
): Promise<PaecStepExecutionResult> {
  const { projectId: id, teacherId, teacherEmail, step, allowPartialGeneration } = input;

  if (!Number.isInteger(step) || step < 1 || step > 9) {
    return {
      ok: false,
      status: 400,
      body: { error: 'Número de paso no válido (debe ser de 1 a 9)' },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const project: any = input.project ?? (await getPaecProjectById(id, teacherId));
  if (!project) {
    return {
      ok: false,
      status: 404,
      body: { error: 'Proyecto no encontrado' },
    };
  }

  // H-314: Validación de Insumos Mínimos Reales (needsInput Guard)
  const inputGuard = validatePaecStepInputs(step, project as Record<string, unknown>, {
    allowPartialGeneration,
  });
  if (inputGuard.needsInput) {
    return {
      ok: true,
      status: 200,
      needsInput: true,
      payload: {
        success: true,
        needsInput: true,
        step,
        missingFields: inputGuard.missingFields,
        message: inputGuard.message,
      },
    };
  }

  const libraryContext = teacherEmail ? await getUserLibraryContext(teacherEmail) : '';
  const regulatoryContext = getPaecRegulatoryContext(step);
  const knowledgeContext = await getInstitutionalContext('paec', { contextId: `paec:${id}` });
  const stepSystemPrompt = [PAEC_SYSTEM_PROMPT, regulatoryContext, knowledgeContext.block]
    .filter(Boolean)
    .join('\n\n');

  const handlerCtx = {
    id,
    step,
    project,
    teacherId,
    stepSystemPrompt,
    libraryContext,
  };

  const dispatchResult =
    step <= 5
      ? await handlePaecSteps1To5(handlerCtx)
      : step <= 7
      ? await handlePaecSteps6To7(handlerCtx)
      : await handlePaecSteps8To9(handlerCtx);

  if (dispatchResult.errorResponse) {
    const errRes = dispatchResult.errorResponse;
    return {
      ok: false,
      status: errRes.status,
      body: {
        error: errRes.error,
        ...(errRes.incomplete ? { incomplete: true } : {}),
        ...(errRes.retryRequired ? { retryRequired: true } : {}),
        ...(errRes.failedChunks ? { failedChunks: errRes.failedChunks } : {}),
        ...(errRes.missingUacs ? { missingUacs: errRes.missingUacs } : {}),
        ...(errRes.transversalityErrors ? { transversalityErrors: errRes.transversalityErrors } : {}),
      },
    };
  }

  const userPrompt = dispatchResult.userPrompt;
  const fieldName = dispatchResult.fieldName;
  const stepResultData = dispatchResult.stepResultData;

  let parsedJson: object;

  if (stepResultData) {
    parsedJson = stepResultData;
  } else {
    let stepSchema: z.ZodTypeAny;
    switch (step) {
      case 1: stepSchema = PaecPaso1Schema; break;
      case 2: stepSchema = PaecPaso2Schema; break;
      case 3: stepSchema = PaecPaso3Schema; break;
      case 4: stepSchema = PaecPaso4Schema; break;
      case 5: stepSchema = PaecPaso5Schema; break;
      case 8: stepSchema = PaecPaso8ImplementacionSchema; break;
      case 9: stepSchema = PaecPaso9GobernanzaSchema; break;
      default: throw new Error(`Paso ${step} no soportado`);
    }

    let fullUserPrompt = userPrompt;
    if (libraryContext) {
      fullUserPrompt = `${fullUserPrompt}\n\n${libraryContext}`;
    }

    logger.info(`[PAEC] Generando Paso ${step} mediante generateWithRotation (con retry exponencial)...`);
    try {
      parsedJson = await retryWithBackoff(
        async (_attemptIndex, lastErrorMessage) => {
          const promptForAttempt = lastErrorMessage
            ? `${fullUserPrompt}\n\n[CORRECCIÓN OBLIGATORIA DE FORMATO JSON]: El intento anterior falló con el error "${lastErrorMessage}". Devuelve EXCLUSIVAMENTE JSON válido que cumpla estrictamente con el esquema solicitado.`
            : fullUserPrompt;
          const text = await generateWithRotation(stepSystemPrompt, promptForAttempt, teacherId);
          if (!text) {
            throw new Error('Respuesta vacía del proveedor de IA');
          }
          const parseResult = parseAIResponse(text, stepSchema, { contextName: `paec_step_${step}` });
          if (!parseResult.success) {
            throw new Error(`SCHEMA_PARSE_ERROR: ${parseResult.error}`);
          }
          return parseResult.data as object;
        },
        {
          maxRetries: 1,
          baseDelayMs: 1200,
          onRetry: (attempt, errorMessage) => {
            logger.warn(`[PAEC] Reintento ${attempt} para Paso ${step} single-shot: ${errorMessage}`);
          },
        }
      );
    } catch (singleShotError: unknown) {
      const msg = singleShotError instanceof Error ? singleShotError.message : String(singleShotError);
      if (msg.startsWith('SCHEMA_PARSE_ERROR:')) {
        const cleanError = msg.replace(/^SCHEMA_PARSE_ERROR:\s*/, '');
        logger.error(`Failed to parse AI response for Step ${step}:`, cleanError);
        return {
          ok: false,
          status: 500,
          body: { error: `Error al estructurar el Paso ${step}: ${cleanError}` },
        };
      }
      throw singleShotError;
    }
  }

  // Paso 3 single-shot: enriquecimiento de componente + uacId estable + reparación quirúrgica
  if (step === 3 && Array.isArray(parsedJson) && !stepResultData) {
    const cycleTypeStep3 = (project.cycle_type || project.cycleType || 'annual') as 'A' | 'B' | 'annual';
    const step3Semesters = cycleTypeStep3 === 'A' ? [1, 3, 5] : cycleTypeStep3 === 'B' ? [2, 4, 6] : [1, 2, 3, 4, 5, 6];
    const allUacsStep3 = await getProgramsCatalogForPaec(step3Semesters);
    const schoolContextStep3 = project.school_context || project.schoolContext;
    const activeUacsStep3 = extractActiveUacsFromSchoolContext(schoolContextStep3, cycleTypeStep3);

    const enrichMapeoSingleShot = (
      rows: MapeoRow[],
      targetItems: Array<{ uacName: string; semester: number; component?: string }>
    ): MapeoRow[] => {
      const anchored =
        targetItems.length > 0
          ? anchorChunkRowsToItems(rows, targetItems, {
              getRowUac: (r) => r.uacName,
              getRowSemester: (r) => (Number.isFinite(Number(r.semester)) ? Number(r.semester) : undefined),
              applyAnchor: (r, item) => ({
                ...r,
                semester: item.semester,
                uacName: item.uacName,
                component: resolveAuthoritativeUacComponent(
                  matchCurricularContent(item.uacName, item.semester, allUacsStep3)?.component,
                  r.component,
                  item.component
                ),
              }),
            })
          : rows;

      return anchored.map((row) => {
        const activeMatch = activeUacsStep3.find(
          (u) => u.semester === Number(row.semester) && paecUacMatchesStrict(row.uacName, u.uacName)
        );
        const catMatch = matchCurricularContent(row.uacName, Number(row.semester), allUacsStep3);
        const component = resolveAuthoritativeUacComponent(catMatch?.component, row.component, activeMatch?.component);
        const cleanTopic =
          row.topic && row.topic.trim() && row.topic.trim().toLowerCase() !== 'contenido formativo'
            ? row.topic.trim()
            : extractCleanTopicFromCatalog(catMatch, row.uacName);
        const cleanLinking = sanitizePaecMccemsText(row.linking, {
          semester: Number(row.semester),
          component,
          cicloEscolar: SCHOOL_YEAR,
          ensurePrefix: false,
        });
        return {
          ...row,
          topic: cleanTopic,
          linking: cleanLinking || row.linking,
          component,
          uacId: row.uacId || buildStableUacId(Number(row.semester), row.uacName, component),
        };
      });
    };

    let mapeoRows = enrichMapeoSingleShot(parsedJson as MapeoRow[], activeUacsStep3);

    if (activeUacsStep3.length > 0) {
      const justificacionSummary =
        project.fase2_justificacion || project.fase2Justificacion
          ? JSON.stringify(project.fase2_justificacion || project.fase2Justificacion).slice(0, 1200)
          : String(project.problem_statement || project.problemStatement || '');

      mapeoRows = await runSurgicalChunkCoverageRepair({
        chunkItems: activeUacsStep3,
        currentRows: mapeoRows,
        isItemCovered: (item, rows) =>
          rows.some((r) => Number(r.semester) === item.semester && paecUacMatchesStrict(r.uacName, item.uacName)),
        buildSurgicalPrompt: (missingItems) => {
          const matchedCatalog = allUacsStep3.filter((c) =>
            missingItems.some((m) => c.semester === m.semester && paecUacMatchesStrict(c.uac_name, m.uacName))
          );
          const catalogSection = matchedCatalog.length > 0 ? `${formatCurricularCatalogForPrompt(matchedCatalog)}\n\n` : '';
          const basePrompt = buildPrompt3Mapeo(
            justificacionSummary,
            missingItems.map((m) => ({ uac_name: m.uacName, semester: m.semester }))
          );
          return `${catalogSection}${basePrompt}`;
        },
        parseRows: (rawText) => {
          const parsed = parseAIResponse(rawText, PaecPaso3Schema, { contextName: 'paec_step_3_repair' });
          return parsed.success ? (parsed.data as MapeoRow[]) : null;
        },
        anchorRows: (rows, targetItems) => enrichMapeoSingleShot(rows, targetItems),
        isRowForItem: (row, item) =>
          Number(row.semester) === item.semester && paecUacMatchesStrict(row.uacName, item.uacName),
        stepSystemPrompt,
        teacherId,
        logTag: 'PAEC Step 3 Single-Shot',
        blockNum: 1,
      });

      mapeoRows = dedupeByKey(mapeoRows, (r) => buildStableUacId(Number(r.semester), r.uacName));

      const ledgerStep3 = buildPaecUacCoverageLedger({
        activeUacs: activeUacsStep3,
        mapeo: mapeoRows,
        cycleType: cycleTypeStep3,
      });
      if (ledgerStep3.missingFromMapeo.length > 0) {
        await markPaecProjectIncomplete(id, teacherId, 3, 'fase2_mapeo', mapeoRows);
        const missingUacs = ledgerStep3.missingFromMapeo.map((m) => `${m.uacName} (${m.semester}°)`);
        return {
          ok: false,
          status: 422,
          body: {
            error: `El Mapeo Curricular quedó incompleto: faltan ${missingUacs.length} UAC(s) activa(s) (${missingUacs.slice(0, 6).join(', ')}${missingUacs.length > 6 ? '…' : ''}). Reintenta el Paso 3.`,
            incomplete: true,
            retryRequired: true,
            missingUacs,
          },
        };
      }
    }

    parsedJson = mapeoRows;
  }

  // Paso 5 single-shot: cobertura exacta del 100% de UACs mapeadas + destilación
  if (step === 5 && Array.isArray(parsedJson) && !stepResultData) {
    const mapeoRows = (project.fase2_mapeo || project.fase2Mapeo || []) as MapeoRow[];
    const cycleTypeStep5 = (project.cycle_type || project.cycleType || 'annual') as 'A' | 'B' | 'annual';

    const enrichDetalleSingleShot = (
      rows: DetalleCurricularRow[],
      targetMapeo: MapeoRow[]
    ): DetalleCurricularRow[] => {
      const anchored =
        targetMapeo.length > 0
          ? anchorChunkRowsToItems(rows, targetMapeo, {
              getRowUac: (r) => r.uacName,
              getRowSemester: (r) => (Number.isFinite(Number(r.semester)) ? Number(r.semester) : undefined),
              applyAnchor: (r, item) => ({
                ...r,
                semester: Number(item.semester),
                uacName: item.uacName,
                uacId: r.uacId || item.uacId || buildStableUacId(Number(item.semester), item.uacName, item.component),
              }),
            })
          : rows;

      return anchored.map((row) => {
        const mapped = mapeoRows.find(
          (m) => paecUacMatchesStrict(m.uacName, row.uacName) && Number(m.semester) === Number(row.semester)
        );
        return {
          ...row,
          uacId: row.uacId || mapped?.uacId || buildStableUacId(Number(row.semester), row.uacName, mapped?.component),
          progressionsOrPurposes: distillPaecProgression(row.progressionsOrPurposes, {
            semester: Number(row.semester),
            component: mapped?.component || (isLikelyLaboralUac(row.uacName) ? 'competencias_laborales' : 'fundamental'),
            cicloEscolar: SCHOOL_YEAR,
            maxChars: 340,
          }),
        };
      });
    };

    let distilledDetalle = enrichDetalleSingleShot(parsedJson as DetalleCurricularRow[], mapeoRows);

    if (mapeoRows.length > 0) {
      const step5Semesters = cycleTypeStep5 === 'A' ? [1, 3, 5] : cycleTypeStep5 === 'B' ? [2, 4, 6] : [1, 2, 3, 4, 5, 6];
      const allUacsStep5 = await getProgramsCatalogForPaec(step5Semesters);
      const cronogramaSummary = JSON.stringify(project.fase2_cronograma || project.fase2Cronograma || []).slice(0, 1200);

      distilledDetalle = await runSurgicalChunkCoverageRepair({
        chunkItems: mapeoRows.map((m) => ({
          ...m,
          semester: Number(m.semester),
        })),
        currentRows: distilledDetalle,
        isItemCovered: (item, rows) =>
          rows.some((d) => Number(d.semester) === Number(item.semester) && paecUacMatchesStrict(d.uacName, item.uacName)),
        buildSurgicalPrompt: (missingItems) => {
          const matchedCatalog = allUacsStep5.filter((c) =>
            missingItems.some((m) => c.semester === Number(m.semester) && paecUacMatchesStrict(c.uac_name, m.uacName))
          );
          const catalogSection = matchedCatalog.length > 0 ? `${formatCurricularCatalogForPrompt(matchedCatalog)}\n\n` : '';
          const missingSummary = JSON.stringify(
            missingItems.map((m) => ({
              semester: Number(m.semester),
              uacName: m.uacName,
              component: m.component,
              topic: m.topic,
              linking: m.linking,
            }))
          );
          return `${catalogSection}${buildPrompt5DetalleCurricular(missingSummary, cronogramaSummary, cycleTypeStep5)}`;
        },
        parseRows: (rawText) => {
          const parsed = parseAIResponse(rawText, PaecPaso5Schema, { contextName: 'paec_step_5_repair' });
          return parsed.success ? (parsed.data as DetalleCurricularRow[]) : null;
        },
        anchorRows: (rows, targetItems) => enrichDetalleSingleShot(rows, targetItems),
        isRowForItem: (row, item) =>
          Number(row.semester) === Number(item.semester) && paecUacMatchesStrict(row.uacName, item.uacName),
        stepSystemPrompt,
        teacherId,
        logTag: 'PAEC Step 5 Single-Shot',
        blockNum: 1,
      });

      distilledDetalle = dedupeByKey(distilledDetalle, (r) => buildStableUacId(Number(r.semester), r.uacName));

      const ledgerStep5 = buildPaecUacCoverageLedger({
        activeUacs: mapeoRows.map((m) => ({
          uacName: m.uacName,
          semester: Number(m.semester),
          component: m.component,
        })),
        mapeo: mapeoRows,
        detalleCurricular: distilledDetalle,
        cycleType: cycleTypeStep5,
      });
      if (ledgerStep5.missingFromDetalle.length > 0) {
        await markPaecProjectIncomplete(id, teacherId, 5, 'fase2_detalle_curricular', distilledDetalle);
        const missingUacs = ledgerStep5.missingFromDetalle.map((m) => `${m.uacName} (${m.semester}°)`);
        return {
          ok: false,
          status: 422,
          body: {
            error: `El Detalle Curricular quedó incompleto: faltan ${missingUacs.length} UAC(s) del mapeo (${missingUacs.slice(0, 6).join(', ')}${missingUacs.length > 6 ? '…' : ''}). Reintenta el Paso 5.`,
            incomplete: true,
            retryRequired: true,
            missingUacs,
          },
        };
      }
    }
    parsedJson = distilledDetalle;
  }

  const updatedProject = await updatePaecProjectStep(
    id,
    teacherId,
    step,
    fieldName,
    parsedJson
  );

  const projectCycle = (updatedProject?.cycleType || project?.cycle_type || 'annual') as 'A' | 'B' | 'annual';
  const activeUacs = extractActiveUacsFromSchoolContext(
    updatedProject?.schoolContext || project?.schoolContext,
    projectCycle
  );
  const stepAudit = validatePaecStepResult(step, parsedJson, {
    mapeo: (updatedProject?.fase2_mapeo || project?.fase2_mapeo) as MapeoRow[] | null | undefined,
    cicloEscolar: SCHOOL_YEAR,
    activeUacs,
    cycleType: projectCycle,
  });
  logger.info(`[PAEC Quality Gate] Paso ${step} evaluado: Score ${stepAudit.score}/100 (${stepAudit.estatus})`);

  for (const crit of stepAudit.criterios) {
    if (crit.score <= 2) {
      logger.warn(
        `[PAEC Quality Gate Warning] Paso ${step} - Criterio ${crit.id} (${crit.name}): Puntaje ${crit.score}/4 (<60%). Observación: ${crit.feedback}`
      );
    }
  }

  let globalAudit = null;
  const terminalStep = projectCycle === 'A' ? 8 : 9;
  if (
    updatedProject &&
    (step === 9 ||
      updatedProject.status === 'completed' ||
      (updatedProject.currentStep ?? 1) >= terminalStep)
  ) {
    globalAudit = calculateGlobalPaecScore(updatedProject);
    await updatePaecQualityAudit(id, teacherId, globalAudit);
    updatedProject.qualityAudit = globalAudit;
    logger.info(
      `[PAEC Quality Gate] Auditoría Global actualizada tras Paso ${step} (Proyecto ${id}): Score ${globalAudit.score}/100 (${globalAudit.estatus})`
    );
  }

  if (teacherEmail) {
    await logActivity({
      teacherEmail,
      action: `generate_paec_step_${step}`,
      entityType: 'paec',
      entityId: id,
      success: true,
    });
  }

  return {
    ok: true,
    status: 200,
    payload: {
      success: true,
      step,
      data: parsedJson,
      project: updatedProject,
      stepAudit,
      globalAudit,
    },
  };
}
