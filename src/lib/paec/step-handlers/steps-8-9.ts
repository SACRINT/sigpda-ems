import { updatePaecProjectStep } from '@/lib/db';
import {
  buildPrompt8Bloque1,
  buildPrompt8Bloque2,
  buildPrompt8Bloque3,
  buildPrompt9Bloque1,
  buildPrompt9Bloque2,
} from '@/lib/prompts/paec-prompts';
import { generateWithRotation } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { parseAIResponse } from '@/lib/ai-response-parser';
import {
  PaecPaso8Block1Schema,
  PaecPaso8Block2Schema,
  PaecPaso8Block3Schema,
  PaecPaso9Block1Schema,
  PaecPaso9Block2Schema,
} from '@/lib/ai-schemas';
import {
  evaluateCriterio21,
  evaluateCriterio22,
  evaluateCriterio23,
} from '@/lib/paec-quality-gate';
import {
  analyzePaecTransversalChains,
  extractActiveUacsFromSchoolContext,
} from '@/lib/paec/transversality-and-coverage';
import type { CycleType, PaecGobernanza, PaecInformeSupervision } from '@/types/paec';
import { runValidatedBlockWithRepair } from './chunk-runner';
import { sleep, type LegacyPlanOperativo, type PaecStepHandlerContext, type PaecStepHandlerResult } from './types';

export async function handlePaecSteps8To9(ctx: PaecStepHandlerContext): Promise<PaecStepHandlerResult> {
  const { id, step, project, teacherId, stepSystemPrompt, libraryContext } = ctx;
  const userPrompt = '';
  let fieldName = '';
  let stepResultData: object | null = null;

  switch (step) {
      case 8: {
        fieldName = 'fase3_implementacion';
        const hasPlan = project.fase3_plan_operativo_a || project.fase3_plan_operativo_b || project.fase2_plan_operativo;
        if (!hasPlan) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'Debes completar al menos un Plan Operativo (Paso 6 o 7) primero' }).error, status: 400 } };
        }

        const projectSummary = JSON.stringify({
          projectName: project.project_name,
          problemStatement: project.problem_statement,
          cycleType: project.cycle_type,
          cronograma: project.fase2_cronograma,
          justificacion: project.fase2_justificacion,
        });
        const planASummary = JSON.stringify(project.fase3_plan_operativo_a || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreA || []);
        const planBSummary = JSON.stringify(project.fase3_plan_operativo_b || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreB || []);

        const existingImpl = (project.fase3_implementacion as Record<string, unknown> | undefined) || {};
        const accumulatedPaso8: Record<string, unknown> = {
          ...existingImpl,
          anexos: {
            ...((existingImpl.anexos as Record<string, unknown>) || {}),
          },
        };

        const maxRetries = 2;

        // Bloque 1: Minutas, oficios, carta de invitación y sesión de lanzamiento
        const hasBlock1 = Boolean(accumulatedPaso8.cartaInvitacion && (accumulatedPaso8.oficiosAliados as unknown[])?.length);
        if (!hasBlock1) {
          const b1Prompt = buildPrompt8Bloque1(projectSummary, planASummary, planBSummary);
          const fullB1Prompt = libraryContext ? `${b1Prompt}\n\n${libraryContext}` : b1Prompt;
          let attempt = 0;
          let delay = 1500;
          let b1Success = false;

          while (attempt <= maxRetries && !b1Success) {
            try {
              logger.info(`[PAEC-Step8] Generando Bloque 1/3 (Minutas, Oficios, Lanzamiento) - intento ${attempt + 1}/${maxRetries + 1}...`);
              const text1 = await generateWithRotation(stepSystemPrompt, fullB1Prompt, teacherId);
              if (!text1) throw new Error('Respuesta vacía del proveedor en Bloque 1');
              const parsed = parseAIResponse(text1, PaecPaso8Block1Schema, { contextName: 'paec_step_8_block_1' });
              if (!parsed.success) throw new Error(`Error de validación en Bloque 1: ${parsed.error}`);

              Object.assign(accumulatedPaso8, parsed.data);
              b1Success = true;
              await updatePaecProjectStep(id, teacherId, 8, 'fase3_implementacion', accumulatedPaso8);
              logger.info('[PAEC-Step8] Checkpoint Bloque 1/3 guardado exitosamente.');
            } catch (err: unknown) {
              attempt++;
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(`[PAEC-Step8] Falla en Bloque 1 (intento ${attempt}/${maxRetries + 1}): ${msg}`);
              if (attempt <= maxRetries) {
                await sleep(delay);
                delay *= 2;
              } else {
                throw new Error(`Fallo definitivo en Bloque 1 (Paso 8): ${msg}`);
              }
            }
          }
        } else {
          logger.info('[PAEC-Step8] Bloque 1/3 ya existente en BD, omitiendo regeneración.');
        }

        // Bloque 2: Anexos 1 a 3 (Minuta, Seguimiento 16 semanas, Reporte Mensual)
        const anexosObj = accumulatedPaso8.anexos as Record<string, unknown>;
        const hasBlock2 = Boolean((anexosObj.anexo2Seguimiento as unknown[])?.length && (anexosObj.anexo3ReporteMensual as Record<string, unknown>)?.resumenEjecutivo);
        if (!hasBlock2) {
          const b2Prompt = buildPrompt8Bloque2(projectSummary, planASummary, planBSummary);
          const fullB2Prompt = libraryContext ? `${b2Prompt}\n\n${libraryContext}` : b2Prompt;
          let attempt = 0;
          let delay = 1500;
          let b2Success = false;

          while (attempt <= maxRetries && !b2Success) {
            try {
              logger.info(`[PAEC-Step8] Generando Bloque 2/3 (Anexos 1-3) - intento ${attempt + 1}/${maxRetries + 1}...`);
              const text2 = await generateWithRotation(stepSystemPrompt, fullB2Prompt, teacherId);
              if (!text2) throw new Error('Respuesta vacía del proveedor en Bloque 2');
              const parsed = parseAIResponse(text2, PaecPaso8Block2Schema, { contextName: 'paec_step_8_block_2' });
              if (!parsed.success) throw new Error(`Error de validación en Bloque 2: ${parsed.error}`);

              const b2Data = parsed.data as Record<string, unknown>;
              accumulatedPaso8.anexos = {
                ...(accumulatedPaso8.anexos as Record<string, unknown>),
                ...b2Data,
              };
              b2Success = true;
              await updatePaecProjectStep(id, teacherId, 8, 'fase3_implementacion', accumulatedPaso8);
              logger.info('[PAEC-Step8] Checkpoint Bloque 2/3 guardado exitosamente.');
            } catch (err: unknown) {
              attempt++;
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(`[PAEC-Step8] Falla en Bloque 2 (intento ${attempt}/${maxRetries + 1}): ${msg}`);
              if (attempt <= maxRetries) {
                await sleep(delay);
                delay *= 2;
              } else {
                throw new Error(`Fallo definitivo en Bloque 2 (Paso 8): ${msg}`);
              }
            }
          }
        } else {
          logger.info('[PAEC-Step8] Bloque 2/3 ya existente en BD, omitiendo regeneración.');
        }

        // Bloque 3: Anexos 4 a 6 (Impacto, Autoevaluación, Colegiado)
        const anexosObjAfterB2 = accumulatedPaso8.anexos as Record<string, unknown>;
        const hasBlock3 = Boolean((anexosObjAfterB2.anexo4ImpactoComunidad as Record<string, unknown>)?.reactivos && (anexosObjAfterB2.anexo5AutoevaluacionEstudiantes as Record<string, unknown>)?.reactivos);
        if (!hasBlock3) {
          const b3Prompt = buildPrompt8Bloque3(projectSummary, planASummary, planBSummary);
          const fullB3Prompt = libraryContext ? `${b3Prompt}\n\n${libraryContext}` : b3Prompt;
          let attempt = 0;
          let delay = 1500;
          let b3Success = false;

          while (attempt <= maxRetries && !b3Success) {
            try {
              logger.info(`[PAEC-Step8] Generando Bloque 3/3 (Anexos 4-6) - intento ${attempt + 1}/${maxRetries + 1}...`);
              const text3 = await generateWithRotation(stepSystemPrompt, fullB3Prompt, teacherId);
              if (!text3) throw new Error('Respuesta vacía del proveedor en Bloque 3');
              const parsed = parseAIResponse(text3, PaecPaso8Block3Schema, { contextName: 'paec_step_8_block_3' });
              if (!parsed.success) throw new Error(`Error de validación en Bloque 3: ${parsed.error}`);

              const b3Data = parsed.data as Record<string, unknown>;
              accumulatedPaso8.anexos = {
                ...(accumulatedPaso8.anexos as Record<string, unknown>),
                ...b3Data,
              };
              b3Success = true;
              await updatePaecProjectStep(id, teacherId, 8, 'fase3_implementacion', accumulatedPaso8);
              logger.info('[PAEC-Step8] Checkpoint Bloque 3/3 guardado exitosamente.');
            } catch (err: unknown) {
              attempt++;
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(`[PAEC-Step8] Falla en Bloque 3 (intento ${attempt}/${maxRetries + 1}): ${msg}`);
              if (attempt <= maxRetries) {
                await sleep(delay);
                delay *= 2;
              } else {
                throw new Error(`Fallo definitivo en Bloque 3 (Paso 8): ${msg}`);
              }
            }
          }
        } else {
          logger.info('[PAEC-Step8] Bloque 3/3 ya existente en BD, omitiendo regeneración.');
        }

        stepResultData = accumulatedPaso8;
        break;
      }

      // ----------------------------------------------------------------------
      // PASO 9: Gobernanza Escolar e Informe de Rendición de Cuentas (Chunking 2 Bloques)
      // ----------------------------------------------------------------------
      case 9: {
        fieldName = 'fase4_gobernanza_e_informe';
        const hasImpl = project.fase3_implementacion || project.fase2_anexos;
        if (!hasImpl) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'Debes completar el Paso 8 (Implementación y Anexos) primero' }).error, status: 400 } };
        }

        const planAArray = project.fase3_plan_operativo_a || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreA || [];
        const planBArray = project.fase3_plan_operativo_b || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreB || [];
        const activeUacsStep9 = extractActiveUacsFromSchoolContext(
          project.school_context,
          (project.cycle_type || 'annual') as CycleType
        );
        const totalActiveUacsCount = activeUacsStep9.length || project.fase2_mapeo?.length || 0;
        const chainsSummaryStep9 = analyzePaecTransversalChains({
          planA: planAArray,
          planB: planBArray,
        });

        const projectSummary = JSON.stringify({
          projectName: project.project_name,
          problemStatement: project.problem_statement,
          cycleType: project.cycle_type,
          metricasVerificadasPlantel: {
            totalUacsActivas: totalActiveUacsCount,
            actividadesSemestreA: planAArray.length,
            actividadesSemestreB: planBArray.length,
            cadenasTransversalesValidas3Plus: chainsSummaryStep9.validChains3PlusCount,
            porcentajeActividadesEncadenadas: chainsSummaryStep9.chainedActivitiesPct,
          },
          cronograma: project.fase2_cronograma,
          justificacion: project.fase2_justificacion,
        });
        const planASummary = JSON.stringify(planAArray);
        const planBSummary = JSON.stringify(planBArray);
        const implSummary = JSON.stringify(project.fase3_implementacion || project.fase2_anexos || {});

        const existingLegacyGob = (project.fase4_gobernanza_e_informe as Record<string, unknown> | undefined) || {};
        const accumulatedPaso9: Record<string, unknown> = {
          ...(project.fase4_gobernanza ? { gobernanza: project.fase4_gobernanza } : {}),
          ...(project.fase4_informe_supervision ? { informeSupervision: project.fase4_informe_supervision } : {}),
          ...existingLegacyGob,
        };

        // Bloque 1: Gobernanza Colegiada (calendario en 4 niveles y metodología) vía chunk-runner compartido
        const gobObj = (accumulatedPaso9.gobernanza as PaecGobernanza | undefined) || undefined;
        const c21Existing = evaluateCriterio21(gobObj);
        const hasBlock1 = Boolean(
          gobObj &&
            (gobObj.calendario?.length ?? 0) >= 4 &&
            c21Existing.score === 4 &&
            gobObj.metodologiaEvaluacion
        );
        if (!hasBlock1) {
          const b1Prompt = buildPrompt9Bloque1(projectSummary, planASummary, planBSummary, implSummary);
          const baseB1Prompt = libraryContext ? `${b1Prompt}\n\n${libraryContext}` : b1Prompt;
          await runValidatedBlockWithRepair<{ gobernanza?: PaecGobernanza }>({
            logTag: 'PAEC-Step9',
            blockLabel: 'Gobernanza Colegiada',
            blockNum: 1,
            totalBlocks: 2,
            basePrompt: baseB1Prompt,
            systemPrompt: stepSystemPrompt,
            teacherId,
            maxRetries: 2,
            parse: (rawText) =>
              parseAIResponse(rawText, PaecPaso9Block1Schema, { contextName: 'paec_step_9_block_1' }) as
                | { success: true; data: { gobernanza?: PaecGobernanza } }
                | { success: false; error: string },
            evaluate: (data) => {
              const parsedGob = data.gobernanza;
              const c21Check = evaluateCriterio21(parsedGob);
              const passed = (parsedGob?.calendario?.length ?? 0) >= 4 && c21Check.score === 4;
              return {
                passed,
                score: c21Check.score,
                feedback: `Gobernanza incompleta (${parsedGob?.calendario?.length ?? 0} sesiones, C21=${c21Check.score}/4): ${c21Check.feedback}`,
              };
            },
            buildRetryCorrection: (data, evalRes) => {
              const parsedGob = data.gobernanza;
              return (
                `\n\nCORRECCIÓN OBLIGATORIA RESPECTO AL INTENTO ANTERIOR (Criterio 21 = ${evalRes.score}/4):\n` +
                `Tu arreglo "gobernanza.calendario" tuvo ${parsedGob?.calendario?.length ?? 0} sesiones (${evalRes.feedback}). ` +
                `Debes entregar OBLIGATORIAMENTE al menos 4 sesiones distintas cubriendo los 4 niveles operativos: ` +
                `1) Coordinación Directiva / Supervisión, 2) Colegiado Docente (CTE / Academias), ` +
                `3) Brigadas Estudiantiles y Trabajo en Aula, y 4) Asamblea / Red Comunitaria con Padres y Aliados.`
              );
            },
            buildSurgicalRepairPrompt: (data) => {
              const existingCal = data.gobernanza?.calendario || [];
              const calText = existingCal.map((c) => `${c.tipo} ${c.participantes} ${c.objetivo}`).join(' ');
              const missingLevels: string[] = [];
              if (!/direct|comit[eé]\s*central|liderazgo|responsable\s+de\s+plantel|supervisi[oó]n/i.test(calText)) {
                missingLevels.push('Nivel 1: Coordinación Directiva y Supervisión Escolar');
              }
              if (!/colegiado|academia|docente|cte|consejo\s*t[eé]cnico/i.test(calText)) {
                missingLevels.push('Nivel 2: Colegiado Docente / CTE y Academias');
              }
              if (!/aula|estudiant(?:e|il)|alumno|brigad(?:a|ista)/i.test(calText)) {
                missingLevels.push('Nivel 3: Aula y Brigadas Estudiantiles');
              }
              if (!/comuni(?:dad|tario)|padres|familias|aliad|externo|vecin|autoridad(?:es)?\s*(?:auxiliar|local|municipal)/i.test(calText)) {
                missingLevels.push('Nivel 4: Asamblea Comunitaria con Padres de Familia y Aliados');
              }
              if (missingLevels.length === 0 && existingCal.length >= 4) return null;
              return (
                `${baseB1Prompt}\n\nREPARACIÓN QUIRÚRGICA DE CALENDARIO DE GOBERNANZA:\n` +
                `El calendario actual tiene ${existingCal.length} sesiones (${existingCal.map((c) => c.tipo).join(', ')}).\n` +
                `Faltan sesiones explícitas para alcanzar 4/4 en Criterio 21 (${missingLevels.join('; ') || 'completar a mínimo 4 sesiones distintas'}).\n` +
                `Devuelve el objeto JSON completo de gobernanza conservando las sesiones válidas e incorporando las sesiones faltantes de los 4 niveles institucionales.`
              );
            },
            parseRepair: (rawText) =>
              parseAIResponse(rawText, PaecPaso9Block1Schema, { contextName: 'paec_step_9_block_1_repair' }) as
                | { success: true; data: { gobernanza?: PaecGobernanza } }
                | { success: false; error: string },
            onSuboptimalFinal: (_data, evalRes) => {
              logger.warn(`[PAEC-Step9] Bloque 1/2 persistido con C21 < 4 tras reintentos y reparación (${evalRes.feedback}).`);
            },
            onSuccess: async (data, wasRepaired) => {
              Object.assign(accumulatedPaso9, data);
              await updatePaecProjectStep(id, teacherId, 9, 'fase4_gobernanza_e_informe', accumulatedPaso9);
              logger.info(
                wasRepaired
                  ? '[PAEC-Step9] Checkpoint Bloque 1/2 reparado quirúrgicamente (4 niveles).'
                  : '[PAEC-Step9] Checkpoint Bloque 1/2 guardado exitosamente.'
              );
            },
          });
        } else {
          logger.info('[PAEC-Step9] Bloque 1/2 ya existente en BD, omitiendo regeneración.');
        }

        // Bloque 2: Informe de Rendición de Cuentas para la Supervisión de Zona vía chunk-runner compartido
        const infObj = (accumulatedPaso9.informeSupervision as Record<string, unknown> | undefined) || {};
        const hasBlock2 = Boolean(infObj.resumenEjecutivo && (infObj.metasVsLogros as unknown[])?.length);
        if (!hasBlock2) {
          const schoolCtxRaw = (project.school_context ?? {}) as Record<string, unknown>;
          const schoolZoneRaw = typeof schoolCtxRaw.schoolZone === 'string' ? schoolCtxRaw.schoolZone : undefined;
          const b2Prompt = buildPrompt9Bloque2(projectSummary, planASummary, planBSummary, implSummary, schoolZoneRaw);
          const fullB2Prompt = libraryContext ? `${b2Prompt}\n\n${libraryContext}` : b2Prompt;

          await runValidatedBlockWithRepair<{ informeSupervision?: PaecInformeSupervision }>({
            logTag: 'PAEC-Step9',
            blockLabel: 'Informe de Supervisión',
            blockNum: 2,
            totalBlocks: 2,
            basePrompt: fullB2Prompt,
            systemPrompt: stepSystemPrompt,
            teacherId,
            maxRetries: 2,
            parse: (rawText) =>
              parseAIResponse(rawText, PaecPaso9Block2Schema, { contextName: 'paec_step_9_block_2' }) as
                | { success: true; data: { informeSupervision?: PaecInformeSupervision } }
                | { success: false; error: string },
            evaluate: (data) => {
              const c22 = evaluateCriterio22(data.informeSupervision);
              const c23 = evaluateCriterio23(data.informeSupervision);
              return {
                passed: c22.score === 4 && c23.score === 4,
                score: c22.score + c23.score,
                feedback: `Informe incompleto (C22=${c22.score}/4: ${c22.feedback} | C23=${c23.score}/4: ${c23.feedback})`,
              };
            },
            buildRetryCorrection: (data) => {
              const c22 = evaluateCriterio22(data.informeSupervision);
              const c23 = evaluateCriterio23(data.informeSupervision);
              return (
                `\n\nCORRECCIÓN OBLIGATORIA RESPECTO AL INTENTO ANTERIOR:\n` +
                `- Criterio 22 (${c22.score}/4): ${c22.feedback} Asegura mínimo 3 metas cuantitativas con indicador y los 4 campos de analisisPrePost.\n` +
                `- Criterio 23 (${c23.score}/4): ${c23.feedback} Asegura mínimo 3 estrategias sustantivas de sostenibilidad (>= 30 caracteres cada una).`
              );
            },
            onSuboptimalFinal: (data) => {
              const c22 = evaluateCriterio22(data.informeSupervision);
              const c23 = evaluateCriterio23(data.informeSupervision);
              logger.warn(
                `[PAEC-Step9] Bloque 2/2 persistido con criterios subóptimos tras agotar reintentos: C22=${c22.score}/4 (${c22.feedback}), C23=${c23.score}/4 (${c23.feedback}).`
              );
            },
            onSuccess: async (data) => {
              Object.assign(accumulatedPaso9, data);
              await updatePaecProjectStep(id, teacherId, 9, 'fase4_gobernanza_e_informe', accumulatedPaso9);
              logger.info('[PAEC-Step9] Checkpoint Bloque 2/2 guardado exitosamente.');
            },
          });
        } else {
          logger.info('[PAEC-Step9] Bloque 2/2 ya existente en BD, omitiendo regeneración.');
        }

        stepResultData = accumulatedPaso9;
        break;
      }
  }

  return { fieldName, userPrompt, stepResultData };
}
