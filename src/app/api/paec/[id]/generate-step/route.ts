import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import {
  getTeacherByEmail,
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
import { extractIdempotencyKey, checkIdempotencyKey, createIdempotencyKey } from '@/lib/idempotency';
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

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Docente no encontrado' }, { status: 404 });
    }

    const { id } = await params;
    const project = await getPaecProjectById(id, teacher.id);
    if (!project) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    const body = await request.json();
    const { step, allowPartialGeneration } = body as {
      step: number;
      allowPartialGeneration?: boolean;
    };

    if (!step || step < 1 || step > 9) {
      return NextResponse.json(
        { error: 'Número de paso no válido (debe ser de 1 a 9)' },
        { status: 400 }
      );
    }

    // H-314: Validación de Insumos Mínimos Reales (needsInput Guard)
    const inputGuard = validatePaecStepInputs(step, project as unknown as Record<string, unknown>, {
      allowPartialGeneration,
    });
    if (inputGuard.needsInput) {
      return NextResponse.json({
        success: true,
        needsInput: true,
        step,
        missingFields: inputGuard.missingFields,
        message: inputGuard.message,
      });
    }

    // Mejora #24: Verificación de Idempotencia y Deduplicación
    const idempotencyKey = extractIdempotencyKey(request);
    const cachedResult = await checkIdempotencyKey(
      idempotencyKey,
      teacher.id,
      `/api/paec/${id}/generate-step?step=${step}`
    );
    if (cachedResult) {
      return NextResponse.json(cachedResult, {
        headers: { 'X-Idempotency-Hit': 'true' },
      });
    }

    // Inyectar contexto de la biblioteca documental si existe
    const libraryContext = await getUserLibraryContext(session.user.email);

    // Inyectar contexto regulatorio oficial (H-311) evaluado una sola vez por llamada POST
    const regulatoryContext = getPaecRegulatoryContext(step);
    const knowledgeContext = await getInstitutionalContext('paec', { contextId: `paec:${id}` });
    const stepSystemPrompt = [PAEC_SYSTEM_PROMPT, regulatoryContext, knowledgeContext.block]
      .filter(Boolean)
      .join('\n\n');

    let userPrompt = '';
    let fieldName = '';
    let stepResultData: object | null = null;


    const handlerCtx = {
      id,
      step,
      project,
      teacherId: teacher.id,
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
      return NextResponse.json(
        {
          error: errRes.error,
          ...(errRes.incomplete ? { incomplete: true } : {}),
          ...(errRes.retryRequired ? { retryRequired: true } : {}),
          ...(errRes.failedChunks ? { failedChunks: errRes.failedChunks } : {}),
          ...(errRes.missingUacs ? { missingUacs: errRes.missingUacs } : {}),
          ...(errRes.transversalityErrors ? { transversalityErrors: errRes.transversalityErrors } : {}),
        },
        { status: errRes.status }
      );
    }

    userPrompt = dispatchResult.userPrompt;
    fieldName = dispatchResult.fieldName;
    stepResultData = dispatchResult.stepResultData;

    let parsedJson: object;

    // Si el paso fue procesado mediante chunking (Paso 6, 7, o 3 y 5 con múltiples UACs)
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
            const text = await generateWithRotation(stepSystemPrompt, promptForAttempt, teacher.id);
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
          return NextResponse.json(
            { error: `Error al estructurar el Paso ${step}: ${cleanError}` },
            { status: 500 }
          );
        }
        throw singleShotError;
      }
    }

    // Fase C + P0.1: Enriquecer component + uacId estable y reparar cobertura exacta en Paso 3 (no-chunked)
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
        const justificacionSummary = project.fase2_justificacion || project.fase2Justificacion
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
          teacherId: teacher.id,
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
          await markPaecProjectIncomplete(id, teacher.id, 3, 'fase2_mapeo', mapeoRows);
          const missingUacs = ledgerStep3.missingFromMapeo.map((m) => `${m.uacName} (${m.semester}°)`);
          return NextResponse.json(
            {
              error: `El Mapeo Curricular quedó incompleto: faltan ${missingUacs.length} UAC(s) activa(s) (${missingUacs.slice(0, 6).join(', ')}${missingUacs.length > 6 ? '…' : ''}). Reintenta el Paso 3.`,
              incomplete: true,
              retryRequired: true,
              missingUacs,
            },
            { status: 422 }
          );
        }
      }

      parsedJson = mapeoRows;
    }

    if (step === 5 && Array.isArray(parsedJson) && !stepResultData) {
      const mapeoRows = (project.fase2_mapeo || project.fase2Mapeo || []) as MapeoRow[];
      const cycleTypeStep5 = (project.cycle_type || project.cycleType || 'annual') as 'A' | 'B' | 'annual';

      const enrichDetalleSingleShot = (rows: DetalleCurricularRow[], targetMapeo: MapeoRow[]): DetalleCurricularRow[] => {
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

      // P0.4: Reparación quirúrgica + cobertura exacta del 100% de UACs mapeadas en la ruta no-chunked de Paso 5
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
          teacherId: teacher.id,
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
          await markPaecProjectIncomplete(id, teacher.id, 5, 'fase2_detalle_curricular', distilledDetalle);
          const missingUacs = ledgerStep5.missingFromDetalle.map((m) => `${m.uacName} (${m.semester}°)`);
          return NextResponse.json(
            {
              error: `El Detalle Curricular quedó incompleto: faltan ${missingUacs.length} UAC(s) del mapeo (${missingUacs.slice(0, 6).join(', ')}${missingUacs.length > 6 ? '…' : ''}). Reintenta el Paso 5.`,
              incomplete: true,
              retryRequired: true,
              missingUacs,
            },
            { status: 422 }
          );
        }
      }
      parsedJson = distilledDetalle;
    }

    // Persistir el resultado definitivo en la BD Neon
    const updatedProject = await updatePaecProjectStep(
      id,
      teacher.id,
      step,
      fieldName,
      parsedJson
    );

    // FASE C + PAEC P0/P1: Quality Gate Oficial — Evaluación normativa por paso con lista activa exacta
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

    // Si score < 60 en algún criterio (score <= 2 de 4): registrar warning pero NO bloquear
    for (const crit of stepAudit.criterios) {
      if (crit.score <= 2) {
        logger.warn(
          `[PAEC Quality Gate Warning] Paso ${step} - Criterio ${crit.id} (${crit.name}): Puntaje ${crit.score}/4 (<60%). Observación: ${crit.feedback}`
        );
      }
    }

    // Al completar el paso final o regenerar cualquier paso en un proyecto ya completado: recalcular auditoría global
    let globalAudit = null;
    const terminalStep = projectCycle === 'A' ? 8 : 9;
    if (
      updatedProject &&
      (step === 9 ||
        updatedProject.status === 'completed' ||
        (updatedProject.currentStep ?? 1) >= terminalStep)
    ) {
      globalAudit = calculateGlobalPaecScore(updatedProject);
      await updatePaecQualityAudit(id, teacher.id, globalAudit);
      updatedProject.qualityAudit = globalAudit;
      logger.info(
        `[PAEC Quality Gate] Auditoría Global actualizada tras Paso ${step} (Proyecto ${id}): Score ${globalAudit.score}/100 (${globalAudit.estatus})`
      );
    }

    // Registrar actividad en bitácora
    await logActivity({
      teacherEmail: session.user.email,
      action: `generate_paec_step_${step}`,
      entityType: 'paec',
      entityId: id,
      success: true,
    });

    const responsePayload = {
      success: true,
      step,
      data: parsedJson,
      project: updatedProject,
      stepAudit,
      globalAudit,
    };

    if (idempotencyKey) {
      await createIdempotencyKey(
        idempotencyKey,
        teacher.id,
        `/api/paec/${id}/generate-step?step=${step}`,
        responsePayload
      );
    }

    return NextResponse.json(responsePayload);
  } catch (error) {
    logger.error('PAEC Generation step error:', error);
    const message = error instanceof Error ? error.message : 'Error desconocido';
    return NextResponse.json({ error: message || 'Error al generar el paso' }, { status: 500 });
  }
}

