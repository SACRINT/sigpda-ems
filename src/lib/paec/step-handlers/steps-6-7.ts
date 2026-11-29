import {
  getProgramsCatalogForPaec,
  markPaecProjectIncomplete,
  updatePaecProjectStep,
} from '@/lib/db';
import {
  buildPrompt6PlanOperativoSemestreA,
  buildPrompt7PlanOperativoSemestreB,
} from '@/lib/prompts/paec-prompts';
import { formatCurricularCatalogForPrompt, matchCurricularContent } from '@/lib/paec-curricular-helper';
import { generateWithRotation } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { parseAIResponse } from '@/lib/ai-response-parser';
import { PaecPaso6BlockSchema } from '@/lib/ai-schemas';
import type { MapeoRow, PaecFailedChunkDetail, PlanOperativoRow } from '@/types/paec';
import {
  isLikelyLaboralUac,
  sanitizePaecOperationalPlan,
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  analyzePaecTransversalChains,
  buildPaecUacCoverageLedger,
} from '@/lib/paec/transversality-and-coverage';
import { evaluateCriterio24Transversality } from '@/lib/paec-quality-gate';
import { SCHOOL_YEAR } from '@/lib/config';
import { sleep, type LegacyPlanOperativo, type PaecStepHandlerContext, type PaecStepHandlerResult } from './types';

export async function handlePaecSteps6To7(ctx: PaecStepHandlerContext): Promise<PaecStepHandlerResult> {
  const { id, step, project, teacherId, stepSystemPrompt, libraryContext } = ctx;
  const userPrompt = '';
  let fieldName = '';
  let stepResultData: object | null = null;

  switch (step) {
      case 6: {
        fieldName = 'fase3_plan_operativo_a';
        if (!project.fase2_cronograma || !project.fase2_detalle_curricular) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'Debes completar el Paso 4 (Cronograma) y el Paso 5 (Detalle Curricular) primero' }).error, status: 400 } };
        }

        const mapeo = (project.fase2_mapeo || []) as MapeoRow[];
        if (mapeo.length === 0) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'No hay asignaturas en el Mapeo Curricular para generar el Plan Operativo' }).error, status: 400 } };
        }

        // Asignaturas de semestres impares (1°, 3°, 5°)
        let uacListA = mapeo
          .filter((m) => Number(m.semester) % 2 === 1)
          .map((m) => ({ uacName: m.uacName, semester: Number(m.semester) }));

        // Si el proyecto es estrictamente Ciclo B pero ejecutan paso 6, usar todas
        if (uacListA.length === 0) {
          uacListA = mapeo.map((m) => ({ uacName: m.uacName, semester: Number(m.semester) }));
        }

        const cronStr = JSON.stringify(project.fase2_cronograma);
        const detStr = JSON.stringify(project.fase2_detalle_curricular);
        const allUacsStep6 = await getProgramsCatalogForPaec([1, 3, 5]);

        // Chunking anti-timeout: Bloques de máximo 6 UACs si supera 8 UACs
        const CHUNK_SIZE = uacListA.length > 8 ? 6 : uacListA.length;
        const chunks: { uacName: string; semester: number }[][] = [];
        for (let i = 0; i < uacListA.length; i += CHUNK_SIZE) {
          chunks.push(uacListA.slice(i, i + CHUNK_SIZE));
        }

        const allRowsSemA: PlanOperativoRow[] = [];
        const failedChunks: PaecFailedChunkDetail[] = [];

        for (let i = 0; i < chunks.length; i++) {
          const blockNum = i + 1;
          const blockPrompt = buildPrompt6PlanOperativoSemestreA(
            cronStr,
            detStr,
            chunks[i],
            blockNum,
            chunks.length
          );

          const matchedCatalog = chunks[i].map((u) =>
            matchCurricularContent(u.uacName, u.semester, allUacsStep6) || {
              uac_name: u.uacName,
              semester: u.semester,
              component: 'fundamental',
              contenidos_formativos: null,
            }
          );
          const curricularBlock = formatCurricularCatalogForPrompt(matchedCatalog);
          let chunkPrompt = `${blockPrompt}\n\n${curricularBlock}`;
          if (libraryContext) {
            chunkPrompt = `${chunkPrompt}\n\n${libraryContext}`;
          }

          let chunkSuccess = false;
          let attempt = 0;
          const maxRetries = 2;
          let delay = 1500;

          while (attempt <= maxRetries && !chunkSuccess) {
            try {
              logger.info(`[PAEC-Step6] Generando bloque ${blockNum}/${chunks.length} Semestre A (intento ${attempt + 1}/${maxRetries + 1})...`);
              const blockText = await generateWithRotation(stepSystemPrompt, chunkPrompt, teacherId);
              if (!blockText) {
                throw new Error(`Respuesta vacía del proveedor en bloque ${blockNum}`);
              }

              const parseResult = parseAIResponse(blockText, PaecPaso6BlockSchema, {
                contextName: `paec_step_6_block_${blockNum}`,
              });

              if (!parseResult.success) {
                throw new Error(`Error de formato en bloque ${blockNum}: ${parseResult.error}`);
              }

              const blockRows = parseResult.data as PlanOperativoRow[];
              allRowsSemA.push(...blockRows);
              chunkSuccess = true;

              // Checkpoint parcial en BD sin marcar como completo hasta terminar todos los chunks
              await markPaecProjectIncomplete(id, teacherId, 6, 'fase3_plan_operativo_a', allRowsSemA);
              logger.info(`[PAEC-Step6] Checkpoint parcial guardado tras bloque ${blockNum}/${chunks.length} (${allRowsSemA.length} filas acumuladas).`);
            } catch (err: unknown) {
              attempt++;
              const errMsg = err instanceof Error ? err.message : String(err);
              logger.warn(`[PAEC-Step6] Falla en bloque ${blockNum} (intento ${attempt}/${maxRetries + 1}): ${errMsg}`);
              if (attempt <= maxRetries) {
                await sleep(delay);
                delay *= 2;
              } else {
                failedChunks.push({
                  block: blockNum,
                  uacs: chunks[i].map((u) => u.uacName),
                  error: errMsg,
                });
              }
            }
          }
        }

        // PAEC P0.2: Cualquier fallo parcial de chunk es FATAL para completitud -> guardar estado `incomplete` y exigir reintento
        if (failedChunks.length > 0) {
          await markPaecProjectIncomplete(id, teacherId, 6, 'fase3_plan_operativo_a', allRowsSemA);
          const missingFromChunks = failedChunks.flatMap((f) => f.uacs);
          logger.error(
            `[PAEC-Step6] Generación incompleta Semestre A: ${failedChunks.length}/${chunks.length} bloque(s) fallaron. Proyecto marcado como incomplete.`
          );
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre A quedó incompleto: fallaron ${failedChunks.length} de ${chunks.length} bloque(s) (${failedChunks.map((f) => `Bloque ${f.block}`).join(', ')}). Reintenta el Paso 6 para completar el 100% de las UACs.`,
              status: 502,
              incomplete: true,
              retryRequired: true,
              failedChunks,
              missingUacs: missingFromChunks,
            },
          };
        }

        // Fase C + P0.3: Post-procesado determinista (paridad impar, dedupe acotado por UAC/semana, destilación progression y MCCEMS)
        const catalogMetaA = mapeo.map((m) => {
          const catMatch = matchCurricularContent(m.uacName, Number(m.semester), allUacsStep6);
          return {
            uacName: m.uacName,
            semester: Number(m.semester),
            component:
              catMatch?.component ||
              m.component ||
              (isLikelyLaboralUac(m.uacName) ? 'competencias_laborales' : 'fundamental'),
          };
        });
        const sanitizedA = sanitizePaecOperationalPlan(allRowsSemA, catalogMetaA, {
          parity: 1,
          cicloEscolar: SCHOOL_YEAR,
        });
        logger.info(
          `[PAEC-Step6] Post-procesado Semestre A: ${sanitizedA.rows.length} filas (paridad descartada=${sanitizedA.droppedParityCount}, dedupe=${sanitizedA.droppedDuplicateCount}, progression destiladas=${sanitizedA.distilledProgressionCount}).`
        );

        // PAEC P0.1: Verificar cobertura 100% exacta de las UACs esperadas de Semestre A antes de aceptar el paso
        const ledgerA = buildPaecUacCoverageLedger({
          activeUacs: uacListA.map((u) => ({ uacName: u.uacName, semester: u.semester })),
          mapeo,
          planA: sanitizedA.rows,
          cycleType: 'A',
        });
        if (ledgerA.missingFromPlanA.length > 0) {
          await markPaecProjectIncomplete(id, teacherId, 6, 'fase3_plan_operativo_a', sanitizedA.rows);
          const missingNames = ledgerA.missingFromPlanA.map((m) => `${m.uacName} (${m.semester}°)`);
          logger.error(`[PAEC-Step6] Cobertura incompleta Semestre A: faltan ${missingNames.length} UAC(s): ${missingNames.join(', ')}`);
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre A quedó incompleto: faltan actividades para ${missingNames.length} UAC(s) activa(s): ${missingNames.join(', ')}. Reintenta el Paso 6.`,
              status: 422,
              incomplete: true,
              retryRequired: true,
              missingUacs: missingNames,
            },
          };
        }

        // PAEC P1.5: Criterio 24 bloqueante en generación — exige al menos 1 cadena continua válida >= 3 UACs y 0 cadenas rotas
        const chainAuditA = analyzePaecTransversalChains({ planA: sanitizedA.rows });
        const c24A = evaluateCriterio24Transversality(sanitizedA.rows, null, null, 'A');
        if (c24A.status === 'fail' || chainAuditA.brokenChainsCount > 0) {
          await markPaecProjectIncomplete(id, teacherId, 6, 'fase3_plan_operativo_a', sanitizedA.rows);
          const transversalityErrors =
            chainAuditA.brokenChainDetails.length > 0
              ? chainAuditA.brokenChainDetails
              : [c24A.feedback];
          logger.error(
            `[PAEC-Step6] Bloqueado por C24 (transversalidad Semestre A): validChains=${chainAuditA.validChains3PlusCount}, broken=${chainAuditA.brokenChainsCount}.`
          );
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre A quedó incompleto por transversalidad operativa (Criterio 24): ${transversalityErrors[0]} Reintenta el Paso 6.`,
              status: 422,
              incomplete: true,
              retryRequired: true,
              transversalityErrors,
            },
          };
        }

        // Sincronizar también con la estructura legacy fase2_plan_operativo
        const existingSemB = project.fase3_plan_operativo_b || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreB || [];
        await updatePaecProjectStep(id, teacherId, 6, 'fase2_plan_operativo', {
          semestreA: sanitizedA.rows,
          semestreB: existingSemB,
        });

        stepResultData = sanitizedA.rows;
        break;
      }

      // ----------------------------------------------------------------------
      // PASO 7: Plan Operativo Semestre B (Fases 4, 5 y 6: Semanas 1 a 16)
      // ----------------------------------------------------------------------
      case 7: {
        fieldName = 'fase3_plan_operativo_b';
        if (!project.fase2_cronograma || !project.fase2_detalle_curricular) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'Debes completar el Paso 4 (Cronograma) y el Paso 5 (Detalle Curricular) primero' }).error, status: 400 } };
        }

        const mapeo = (project.fase2_mapeo || []) as MapeoRow[];
        if (mapeo.length === 0) {
          return { fieldName, userPrompt, stepResultData, errorResponse: { error: ({ error: 'No hay asignaturas en el Mapeo Curricular para generar el Plan Operativo' }).error, status: 400 } };
        }

        // Asignaturas de semestres pares (2°, 4°, 6°)
        let uacListB = mapeo
          .filter((m) => Number(m.semester) % 2 === 0)
          .map((m) => ({ uacName: m.uacName, semester: Number(m.semester) }));

        // Si el proyecto es estrictamente Ciclo A pero ejecutan paso 7, usar todas
        if (uacListB.length === 0) {
          uacListB = mapeo.map((m) => ({ uacName: m.uacName, semester: Number(m.semester) }));
        }

        const cronStr = JSON.stringify(project.fase2_cronograma);
        const detStr = JSON.stringify(project.fase2_detalle_curricular);
        const allUacsStep7 = await getProgramsCatalogForPaec([2, 4, 6]);

        // Chunking anti-timeout: Bloques de máximo 6 UACs si supera 8 UACs
        const CHUNK_SIZE = uacListB.length > 8 ? 6 : uacListB.length;
        const chunks: { uacName: string; semester: number }[][] = [];
        for (let i = 0; i < uacListB.length; i += CHUNK_SIZE) {
          chunks.push(uacListB.slice(i, i + CHUNK_SIZE));
        }

        const allRowsSemB: PlanOperativoRow[] = [];
        const failedChunks: PaecFailedChunkDetail[] = [];

        for (let i = 0; i < chunks.length; i++) {
          const blockNum = i + 1;
          const blockPrompt = buildPrompt7PlanOperativoSemestreB(
            cronStr,
            detStr,
            chunks[i],
            blockNum,
            chunks.length
          );

          const matchedCatalog = chunks[i].map((u) =>
            matchCurricularContent(u.uacName, u.semester, allUacsStep7) || {
              uac_name: u.uacName,
              semester: u.semester,
              component: 'fundamental',
              contenidos_formativos: null,
            }
          );
          const curricularBlock = formatCurricularCatalogForPrompt(matchedCatalog);
          let chunkPrompt = `${blockPrompt}\n\n${curricularBlock}`;
          if (libraryContext) {
            chunkPrompt = `${chunkPrompt}\n\n${libraryContext}`;
          }

          let chunkSuccess = false;
          let attempt = 0;
          const maxRetries = 2;
          let delay = 1500;

          while (attempt <= maxRetries && !chunkSuccess) {
            try {
              logger.info(`[PAEC-Step7] Generando bloque ${blockNum}/${chunks.length} Semestre B (intento ${attempt + 1}/${maxRetries + 1})...`);
              const blockText = await generateWithRotation(stepSystemPrompt, chunkPrompt, teacherId);
              if (!blockText) {
                throw new Error(`Respuesta vacía del proveedor en bloque ${blockNum}`);
              }

              const parseResult = parseAIResponse(blockText, PaecPaso6BlockSchema, {
                contextName: `paec_step_7_block_${blockNum}`,
              });

              if (!parseResult.success) {
                throw new Error(`Error de formato en bloque ${blockNum}: ${parseResult.error}`);
              }

              const blockRows = parseResult.data as PlanOperativoRow[];
              allRowsSemB.push(...blockRows);
              chunkSuccess = true;

              // Checkpoint parcial en BD sin marcar como completo hasta terminar todos los chunks
              await markPaecProjectIncomplete(id, teacherId, 7, 'fase3_plan_operativo_b', allRowsSemB);
              logger.info(`[PAEC-Step7] Checkpoint parcial guardado tras bloque ${blockNum}/${chunks.length} (${allRowsSemB.length} filas acumuladas).`);
            } catch (err: unknown) {
              attempt++;
              const errMsg = err instanceof Error ? err.message : String(err);
              logger.warn(`[PAEC-Step7] Falla en bloque ${blockNum} (intento ${attempt}/${maxRetries + 1}): ${errMsg}`);
              if (attempt <= maxRetries) {
                await sleep(delay);
                delay *= 2;
              } else {
                failedChunks.push({
                  block: blockNum,
                  uacs: chunks[i].map((u) => u.uacName),
                  error: errMsg,
                });
              }
            }
          }
        }

        // PAEC P0.2: Cualquier fallo parcial de chunk es FATAL para completitud -> guardar estado `incomplete` y exigir reintento
        if (failedChunks.length > 0) {
          await markPaecProjectIncomplete(id, teacherId, 7, 'fase3_plan_operativo_b', allRowsSemB);
          const missingFromChunks = failedChunks.flatMap((f) => f.uacs);
          logger.error(
            `[PAEC-Step7] Generación incompleta Semestre B: ${failedChunks.length}/${chunks.length} bloque(s) fallaron. Proyecto marcado como incomplete.`
          );
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre B quedó incompleto: fallaron ${failedChunks.length} de ${chunks.length} bloque(s) (${failedChunks.map((f) => `Bloque ${f.block}`).join(', ')}). Reintenta el Paso 7 para completar el 100% de las UACs.`,
              status: 502,
              incomplete: true,
              retryRequired: true,
              failedChunks,
              missingUacs: missingFromChunks,
            },
          };
        }

        // Fase C + P0.3: Post-procesado determinista (paridad par, dedupe acotado por UAC/semana, destilación progression y MCCEMS)
        const catalogMetaB = mapeo.map((m) => {
          const catMatch = matchCurricularContent(m.uacName, Number(m.semester), allUacsStep7);
          return {
            uacName: m.uacName,
            semester: Number(m.semester),
            component:
              catMatch?.component ||
              m.component ||
              (isLikelyLaboralUac(m.uacName) ? 'competencias_laborales' : 'fundamental'),
          };
        });
        const sanitizedB = sanitizePaecOperationalPlan(allRowsSemB, catalogMetaB, {
          parity: 0,
          cicloEscolar: SCHOOL_YEAR,
        });
        logger.info(
          `[PAEC-Step7] Post-procesado Semestre B: ${sanitizedB.rows.length} filas (paridad descartada=${sanitizedB.droppedParityCount}, dedupe=${sanitizedB.droppedDuplicateCount}, progression destiladas=${sanitizedB.distilledProgressionCount}).`
        );

        // PAEC P0.1: Verificar cobertura 100% exacta de las UACs esperadas de Semestre B antes de aceptar el paso
        const ledgerB = buildPaecUacCoverageLedger({
          activeUacs: uacListB.map((u) => ({ uacName: u.uacName, semester: u.semester })),
          mapeo,
          planB: sanitizedB.rows,
          cycleType: 'B',
        });
        if (ledgerB.missingFromPlanB.length > 0) {
          await markPaecProjectIncomplete(id, teacherId, 7, 'fase3_plan_operativo_b', sanitizedB.rows);
          const missingNames = ledgerB.missingFromPlanB.map((m) => `${m.uacName} (${m.semester}°)`);
          logger.error(`[PAEC-Step7] Cobertura incompleta Semestre B: faltan ${missingNames.length} UAC(s): ${missingNames.join(', ')}`);
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre B quedó incompleto: faltan actividades para ${missingNames.length} UAC(s) activa(s): ${missingNames.join(', ')}. Reintenta el Paso 7.`,
              status: 422,
              incomplete: true,
              retryRequired: true,
              missingUacs: missingNames,
            },
          };
        }

        // PAEC P1.5: Criterio 24 bloqueante en generación — exige al menos 1 cadena continua válida >= 3 UACs y 0 cadenas rotas
        const chainAuditB = analyzePaecTransversalChains({ planB: sanitizedB.rows });
        const c24B = evaluateCriterio24Transversality(null, sanitizedB.rows, null, 'B');
        if (c24B.status === 'fail' || chainAuditB.brokenChainsCount > 0) {
          await markPaecProjectIncomplete(id, teacherId, 7, 'fase3_plan_operativo_b', sanitizedB.rows);
          const transversalityErrors =
            chainAuditB.brokenChainDetails.length > 0
              ? chainAuditB.brokenChainDetails
              : [c24B.feedback];
          logger.error(
            `[PAEC-Step7] Bloqueado por C24 (transversalidad Semestre B): validChains=${chainAuditB.validChains3PlusCount}, broken=${chainAuditB.brokenChainsCount}.`
          );
          return {
            fieldName,
            userPrompt,
            stepResultData: null,
            errorResponse: {
              error: `El Plan Operativo Semestre B quedó incompleto por transversalidad operativa (Criterio 24): ${transversalityErrors[0]} Reintenta el Paso 7.`,
              status: 422,
              incomplete: true,
              retryRequired: true,
              transversalityErrors,
            },
          };
        }

        // Sincronizar también con la estructura legacy fase2_plan_operativo
        const existingSemA = project.fase3_plan_operativo_a || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreA || [];
        await updatePaecProjectStep(id, teacherId, 7, 'fase2_plan_operativo', {
          semestreA: existingSemA,
          semestreB: sanitizedB.rows,
        });

        stepResultData = sanitizedB.rows;
        break;
      }

      // ----------------------------------------------------------------------
      // PASO 8: Implementación Territorial, Minutas, Oficios y 6 Anexos (Chunking 3 Bloques)
      // ----------------------------------------------------------------------
  }

  return { fieldName, userPrompt, stepResultData };
}
