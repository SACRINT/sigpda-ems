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
import { matchCurricularContent, resolveAuthoritativeUacComponent } from '@/lib/paec-curricular-helper';
import {
  validatePaecStepResult,
  calculateGlobalPaecScore,
} from '@/lib/paec-quality-gate';
import { PAEC_SYSTEM_PROMPT } from '@/lib/prompts/paec-prompts';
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
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  buildPaecUacCoverageLedger,
  buildStableUacId,
  extractActiveUacsFromSchoolContext,
} from '@/lib/paec/transversality-and-coverage';
import { SCHOOL_YEAR } from '@/lib/config';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import { handlePaecSteps6To7 } from '@/lib/paec/step-handlers/steps-6-7';
import { handlePaecSteps8To9 } from '@/lib/paec/step-handlers/steps-8-9';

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
      let fullUserPrompt = userPrompt;
      if (libraryContext) {
        fullUserPrompt = `${fullUserPrompt}\n\n${libraryContext}`;
      }

      logger.info(`[PAEC] Generando Paso ${step} mediante generateWithRotation...`);
      const text = await generateWithRotation(stepSystemPrompt, fullUserPrompt, teacher.id);

      if (!text) {
        throw new Error('Respuesta vacía del proveedor de IA');
      }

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

      const parseResult = parseAIResponse(text, stepSchema, { contextName: `paec_step_${step}` });
      if (!parseResult.success) {
        logger.error(`Failed to parse AI response for Step ${step}:`, parseResult.error);
        return NextResponse.json(
          { error: `Error al estructurar el Paso ${step}: ${parseResult.error}` },
          { status: 500 }
        );
      }

      parsedJson = parseResult.data as object;
    }

    // Fase C + P0.1: Enriquecer component + uacId estable en Paso 3 (no-chunked) y destilar progressionsOrPurposes en Paso 5
    if (step === 3 && Array.isArray(parsedJson)) {
      const step3Semesters = project.cycle_type === 'A' ? [1, 3, 5] : project.cycle_type === 'B' ? [2, 4, 6] : [1, 2, 3, 4, 5, 6];
      const allUacsStep3 = await getProgramsCatalogForPaec(step3Semesters);
      parsedJson = (parsedJson as MapeoRow[]).map((row) => {
        const catMatch = matchCurricularContent(row.uacName, Number(row.semester), allUacsStep3);
        const component = resolveAuthoritativeUacComponent(catMatch?.component, row.component);
        return {
          ...row,
          component,
          uacId: row.uacId || buildStableUacId(Number(row.semester), row.uacName, component),
        };
      });
    }

    if (step === 5 && Array.isArray(parsedJson)) {
      const mapeoRows = (project.fase2_mapeo || []) as MapeoRow[];
      const distilledDetalle = (parsedJson as DetalleCurricularRow[]).map((row) => {
        const mapped = mapeoRows.find(
          (m) => m.uacName.toLowerCase().trim() === row.uacName.toLowerCase().trim() && Number(m.semester) === Number(row.semester)
        );
        return {
          ...row,
          progressionsOrPurposes: distillPaecProgression(row.progressionsOrPurposes, {
            semester: Number(row.semester),
            component: mapped?.component || (isLikelyLaboralUac(row.uacName) ? 'competencias_laborales' : 'fundamental'),
            cicloEscolar: SCHOOL_YEAR,
            maxChars: 340,
          }),
        };
      });
      // P0.4: Verificar cobertura exacta del 100% de UACs mapeadas también en la ruta no-chunked de Paso 5
      if (!stepResultData && mapeoRows.length > 0) {
        const cycleTypeStep5 = (project.cycle_type || project.cycleType || 'annual') as 'A' | 'B' | 'annual';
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

    // Al completar el paso 9: calcular auditoría global de los criterios y persistir en BD Neon
    let globalAudit = null;
    if (step === 9 && updatedProject) {
      globalAudit = calculateGlobalPaecScore(updatedProject);
      await updatePaecQualityAudit(id, teacher.id, globalAudit);
      updatedProject.qualityAudit = globalAudit;
      logger.info(
        `[PAEC Quality Gate] Auditoría Global completada para Proyecto ${id}: Score ${globalAudit.score}/100 (${globalAudit.estatus})`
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

