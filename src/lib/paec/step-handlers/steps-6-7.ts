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
  buildStableUacId,
  findIntraBlockChainDefects,
  paecUacMatchesStrict,
  partitionBalancedPaecChunks,
  scopeChunkChainsForBlock,
} from '@/lib/paec/transversality-and-coverage';
import { evaluateCriterio24Transversality } from '@/lib/paec-quality-gate';
import { SCHOOL_YEAR } from '@/lib/config';
import {
  anchorChunkRowsToItems,
  runSurgicalChunkCoverageRepair,
} from './chunk-runner';
import {
  sleep,
  type LegacyPlanOperativo,
  type PaecStepHandlerContext,
  type PaecStepHandlerResult,
} from './types';

function anchorRowsToChunk(
  rows: PlanOperativoRow[],
  chunkUacs: Array<{ uacName: string; semester: number; component?: string }>,
  parity: 1 | 0
): PlanOperativoRow[] {
  return anchorChunkRowsToItems(rows, chunkUacs, {
    getRowUac: (r) => String(r.uac || ''),
    getRowSemester: (r) => (typeof r.semester === 'number' ? r.semester : undefined),
    respectExplicitOppositeParity: parity,
    applyAnchor: (r, target) => {
      const component =
        target.component || (isLikelyLaboralUac(target.uacName) ? 'competencias_laborales' : 'fundamental');
      return {
        ...r,
        semester: target.semester,
        uacId: buildStableUacId(target.semester, target.uacName, component),
      };
    },
  });
}

function pickReusableChunkCheckpointRows(
  existingRows: PlanOperativoRow[],
  chunkUacs: { uacName: string; semester: number }[],
  parity: 1 | 0,
  chainPrefix: 'CAD-A' | 'CAD-B',
  blockNum: number
): PlanOperativoRow[] | null {
  if (existingRows.length === 0 || chunkUacs.length === 0) return null;
  const matchedRows = existingRows.filter((r) =>
    chunkUacs.some((u) => {
      if (r.uacId) {
        const idSemMatch = String(r.uacId).match(/^s(\d+):/i);
        if (idSemMatch && Number(idSemMatch[1]) !== u.semester) return false;
      }
      return (
        (typeof r.semester !== 'number' || r.semester === u.semester) &&
        paecUacMatchesStrict(String(r.uac || ''), u.uacName)
      );
    })
  );
  const allCovered = chunkUacs.every((u) =>
    matchedRows.some((r) => paecUacMatchesStrict(String(r.uac || ''), u.uacName))
  );
  if (!allCovered) return null;

  // Limpiar valores centinela ("aislado", "independiente") heredados de checkpoints anteriores
  const cleanedMatched = scopeChunkChainsForBlock(
    matchedRows,
    chunkUacs.map((u) => u.uacName),
    new Set<string>(),
    chainPrefix,
    blockNum
  );

  const chainAudit = analyzePaecTransversalChains(
    parity === 1 ? { planA: cleanedMatched } : { planB: cleanedMatched }
  );
  if (chainAudit.brokenChainsCount > 0) return null;
  if (chunkUacs.length >= 3 && chainAudit.validChains3PlusCount === 0) {
    return null;
  }
  return cleanedMatched;
}

async function executeOperationalPlanStep(
  ctx: PaecStepHandlerContext,
  parity: 1 | 0
): Promise<PaecStepHandlerResult> {
  const { id, step, project, teacherId, stepSystemPrompt, libraryContext } = ctx;
  const fieldName = parity === 1 ? 'fase3_plan_operativo_a' : 'fase3_plan_operativo_b';
  const semLabel = parity === 1 ? 'Semestre A' : 'Semestre B';
  const logTag = parity === 1 ? 'PAEC-Step6' : 'PAEC-Step7';
  const chainPrefix: 'CAD-A' | 'CAD-B' = parity === 1 ? 'CAD-A' : 'CAD-B';

  if (!project.fase2_cronograma || !project.fase2_detalle_curricular) {
    return {
      fieldName,
      userPrompt: '',
      stepResultData: null,
      errorResponse: {
        error: 'Debes completar el Paso 4 (Cronograma) y el Paso 5 (Detalle Curricular) primero',
        status: 400,
      },
    };
  }

  const mapeo = (project.fase2_mapeo || []) as MapeoRow[];
  if (mapeo.length === 0) {
    return {
      fieldName,
      userPrompt: '',
      stepResultData: null,
      errorResponse: {
        error: 'No hay asignaturas en el Mapeo Curricular para generar el Plan Operativo',
        status: 400,
      },
    };
  }

  const catalogSemesters = parity === 1 ? [1, 3, 5] : [2, 4, 6];
  const catalogPrograms = await getProgramsCatalogForPaec(catalogSemesters);

  const resolveCatalogComponent = (
    uacName: string,
    semester: number,
    fallbackComponent?: string
  ): string => {
    const catMatch =
      semester % 2 === parity ? matchCurricularContent(uacName, semester, catalogPrograms) : undefined;
    return (
      catMatch?.component ||
      fallbackComponent ||
      (isLikelyLaboralUac(uacName) ? 'competencias_laborales' : 'fundamental')
    );
  };

  let uacList = mapeo
    .filter((m) => Number(m.semester) % 2 === parity)
    .map((m) => ({
      uacName: m.uacName,
      semester: Number(m.semester),
      component: resolveCatalogComponent(m.uacName, Number(m.semester), m.component),
    }));

  if (uacList.length === 0) {
    uacList = mapeo.map((m) => ({
      uacName: m.uacName,
      semester: Number(m.semester),
      component: resolveCatalogComponent(m.uacName, Number(m.semester), m.component),
    }));
  }

  const cronStr = JSON.stringify(project.fase2_cronograma);
  const detStr = JSON.stringify(project.fase2_detalle_curricular);

  // Bloques balanceados (evita colas de 1-2 UACs que impidan formar cadena transversal >= 3)
  const chunks = partitionBalancedPaecChunks(uacList, 8, 6);

  // Checkpoint Resume: si el proyecto quedó `incomplete` en un intento previo, reutilizar bloques sanos
  const existingSavedRows =
    project.status === 'incomplete'
      ? ((parity === 1
          ? project.fase3_plan_operativo_a || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreA
          : project.fase3_plan_operativo_b || (project.fase2_plan_operativo as LegacyPlanOperativo | undefined)?.semestreB) || [])
      : [];

  const allRows: PlanOperativoRow[] = [];
  const usedChainIds = new Set<string>();
  const failedChunks: PaecFailedChunkDetail[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const blockNum = i + 1;
    const chunkUacNames = chunks[i]!.map((u) => u.uacName);

    const reusableRows = pickReusableChunkCheckpointRows(
      existingSavedRows,
      chunks[i]!,
      parity,
      chainPrefix,
      blockNum
    );
    if (reusableRows) {
      const scopedSaved = scopeChunkChainsForBlock(
        reusableRows,
        chunkUacNames,
        usedChainIds,
        chainPrefix,
        blockNum
      );
      allRows.push(...scopedSaved);
      logger.info(
        `[${logTag}] Bloque ${blockNum}/${chunks.length} (${semLabel}) recuperado desde checkpoint válido (${scopedSaved.length} filas).`
      );
      continue;
    }

    const blockPrompt =
      parity === 1
        ? buildPrompt6PlanOperativoSemestreA(cronStr, detStr, chunks[i]!, blockNum, chunks.length)
        : buildPrompt7PlanOperativoSemestreB(cronStr, detStr, chunks[i]!, blockNum, chunks.length);

    const matchedCatalog = chunks[i]!.map((u) =>
      matchCurricularContent(u.uacName, u.semester, catalogPrograms) || {
        uac_name: u.uacName,
        semester: u.semester,
        component: 'fundamental',
        contenidos_formativos: null,
      }
    );
    const curricularBlock = formatCurricularCatalogForPrompt(matchedCatalog);
    const baseChunkPrompt = libraryContext
      ? `${blockPrompt}\n\n${curricularBlock}\n\n${libraryContext}`
      : `${blockPrompt}\n\n${curricularBlock}`;

    let correctiveFeedback = '';
    let chunkSuccess = false;
    let attempt = 0;
    const maxRetries = 2;
    let delay = 1500;

    while (attempt <= maxRetries && !chunkSuccess) {
      try {
        logger.info(
          `[${logTag}] Generando bloque ${blockNum}/${chunks.length} ${semLabel} (intento ${attempt + 1}/${maxRetries + 1})...`
        );
        const promptForAttempt = correctiveFeedback
          ? `${baseChunkPrompt}${correctiveFeedback}`
          : baseChunkPrompt;
        const blockText = await generateWithRotation(stepSystemPrompt, promptForAttempt, teacherId);
        if (!blockText) {
          throw new Error(`Respuesta vacía del proveedor en bloque ${blockNum}`);
        }

        const parseResult = parseAIResponse(blockText, PaecPaso6BlockSchema, {
          contextName: `paec_step_${step}_block_${blockNum}`,
        });

        if (!parseResult.success) {
          throw new Error(`Error de formato en bloque ${blockNum}: ${parseResult.error}`);
        }

        const parsedRows = parseResult.data as PlanOperativoRow[];
        const scopedRows = anchorRowsToChunk(
          scopeChunkChainsForBlock(
            parsedRows,
            chunkUacNames,
            new Set(usedChainIds),
            chainPrefix,
            blockNum
          ),
          chunks[i]!,
          parity
        );

        // Validar integridad local del grafo en este bloque antes de aceptarlo (sin bloquear enlaces deliberados cross-chunk);
        // si hay ruptura intra-bloque o hacia UAC inexistente, auto-reparar con feedback puntual
        const intraBlockDefects = findIntraBlockChainDefects(
          scopedRows,
          chunkUacNames,
          uacList.map((u) => u.uacName),
          parity
        );
        if (intraBlockDefects.length > 0) {
          const reasonSummary = intraBlockDefects.slice(0, 3).join(' | ');
          correctiveFeedback =
            `\n\nCORRECCIÓN OBLIGATORIA RESPECTO A TU INTENTO ANTERIOR:\n` +
            `Se detectó una ruptura en la cadena transversal de este bloque (${reasonSummary}).\n` +
            `Verifica estrictamente:\n` +
            `1) En actividades independientes NO pongas "chainId" (déjalo ausente; PROHIBIDO escribir "aislado", "independiente" o "N/A").\n` +
            `2) En "${chainPrefix}${blockNum}", forma una línea exacta A → B → C de 3 UACs (no 4 ni saltos): A.toUac === B.uac, B.fromUac === A.uac, B.toUac === C.uac, C.fromUac === B.uac, y repite exactamente la misma frase clave del deliverable al input del siguiente eslabón.`;
          throw new Error(`Cadena rota detectada en bloque ${blockNum}: ${reasonSummary}`);
        }

        // Registrar chainIds válidos ya consumidos por bloques confirmados y anclar semestre/uacId exactos del chunk
        const committedRows = anchorRowsToChunk(
          scopeChunkChainsForBlock(
            parsedRows,
            chunkUacNames,
            usedChainIds,
            chainPrefix,
            blockNum
          ),
          chunks[i]!,
          parity
        );
        allRows.push(...committedRows);
        chunkSuccess = true;

        // Guardar checkpoint parcial con `status = 'incomplete'` SIN avanzar `current_step`
        await markPaecProjectIncomplete(id, teacherId, step, fieldName, allRows);
        logger.info(
          `[${logTag}] Checkpoint parcial guardado tras bloque ${blockNum}/${chunks.length} (${allRows.length} filas acumuladas).`
        );
      } catch (err: unknown) {
        attempt++;
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.warn(`[${logTag}] Falla en bloque ${blockNum} (intento ${attempt}/${maxRetries + 1}): ${errMsg}`);
        if (attempt <= maxRetries) {
          await sleep(delay);
          delay *= 2;
        } else {
          failedChunks.push({
            block: blockNum,
            uacs: chunkUacNames,
            error: errMsg,
          });
        }
      }
    }
  }

  // P0.2: Cualquier fallo parcial de chunk es FATAL para completitud
  if (failedChunks.length > 0) {
    await markPaecProjectIncomplete(id, teacherId, step, fieldName, allRows);
    const missingFromChunks = failedChunks.flatMap((f) => f.uacs);
    logger.error(
      `[${logTag}] Generación incompleta ${semLabel}: ${failedChunks.length}/${chunks.length} bloque(s) fallaron. Proyecto marcado como incomplete.`
    );
    return {
      fieldName,
      userPrompt: '',
      stepResultData: null,
      errorResponse: {
        error: `El Plan Operativo ${semLabel} quedó incompleto: fallaron ${failedChunks.length} de ${chunks.length} bloque(s) (${failedChunks.map((f) => `Bloque ${f.block}`).join(', ')}). Reintenta el Paso ${step} para completar el 100% de las UACs.`,
        status: 502,
        incomplete: true,
        retryRequired: true,
        failedChunks,
        missingUacs: missingFromChunks,
      },
    };
  }

  // Post-procesado determinista (paridad, dedupe por UAC/semana, destilación progression y MCCEMS)
  const catalogMeta = mapeo.map((m) => {
    const sem = Number(m.semester);
    return {
      uacName: m.uacName,
      semester: sem,
      component: resolveCatalogComponent(m.uacName, sem, m.component),
    };
  });
  let sanitized = sanitizePaecOperationalPlan(allRows, catalogMeta, {
    parity,
    cicloEscolar: SCHOOL_YEAR,
  });
  logger.info(
    `[${logTag}] Post-procesado ${semLabel}: ${sanitized.rows.length} filas (paridad descartada=${sanitized.droppedParityCount}, dedupe=${sanitized.droppedDuplicateCount}, progression destiladas=${sanitized.distilledProgressionCount}, semanas balanceadas=${sanitized.rebalancedWeeksCount}).`
  );

  // P0.1 + Reparación quirúrgica no destructiva si faltó alguna UAC puntual tras completar bloques
  let ledger = buildPaecUacCoverageLedger({
    activeUacs: uacList,
    mapeo,
    ...(parity === 1 ? { planA: sanitized.rows } : { planB: sanitized.rows }),
    cycleType: parity === 1 ? 'A' : 'B',
  });
  let missingEntries = parity === 1 ? ledger.missingFromPlanA : ledger.missingFromPlanB;

  if (missingEntries.length > 0) {
    const missingTargets = uacList.filter((u) =>
      missingEntries.some((m) => m.semester === u.semester && paecUacMatchesStrict(m.uacName, u.uacName))
    );
    const hasExistingValidChain =
      analyzePaecTransversalChains(parity === 1 ? { planA: sanitized.rows } : { planB: sanitized.rows })
        .validChains3PlusCount >= 1;

    const repairedRows = await runSurgicalChunkCoverageRepair({
      chunkItems: missingTargets,
      currentRows: sanitized.rows,
      isItemCovered: (item, rows) =>
        rows.some(
          (r) =>
            (typeof r.semester !== 'number' || r.semester === item.semester) &&
            paecUacMatchesStrict(String(r.uac || ''), item.uacName)
        ),
      buildSurgicalPrompt: (missing) => {
        const base =
          parity === 1
            ? buildPrompt6PlanOperativoSemestreA(cronStr, detStr, missing, chunks.length, chunks.length)
            : buildPrompt7PlanOperativoSemestreB(cronStr, detStr, missing, chunks.length, chunks.length);
        const cat = formatCurricularCatalogForPrompt(
          missing.map((u) =>
            matchCurricularContent(u.uacName, u.semester, catalogPrograms) || {
              uac_name: u.uacName,
              semester: u.semester,
              component: u.component || 'fundamental',
              contenidos_formativos: null,
            }
          )
        );
        const missingList = missing.map((m) => `${m.uacName} (${m.semester}°)`).join(', ');
        const chainHint = hasExistingValidChain
          ? `Las cadenas transversales principales ya están consolidadas; genera estas ${missing.length} UAC(s) como actividades independientes válidas (OMITE chainId, fromUac, input, deliverable, toUac e incluye isolationJustification >= 15 caracteres), o en Semana 16 si corresponde.`
          : '';
        return `${base}\n\n${cat}${libraryContext ? `\n\n${libraryContext}` : ''}\n\nREPARACIÓN PUNTUAL DE COBERTURA: Genera EXCLUSIVAMENTE el arreglo JSON para las ${missing.length} UAC(s) faltante(s): ${missingList}. ${chainHint}`;
      },
      parseRows: (rawText) => {
        const parsed = parseAIResponse(rawText, PaecPaso6BlockSchema, {
          contextName: `paec_step_${step}_surgical_repair`,
        });
        return parsed.success ? (parsed.data as PlanOperativoRow[]) : null;
      },
      anchorRows: (rows, missing) =>
        anchorRowsToChunk(
          scopeChunkChainsForBlock(
            rows,
            missing.map((m) => m.uacName),
            usedChainIds,
            chainPrefix,
            chunks.length + 1
          ),
          missing,
          parity
        ),
      isRowForItem: (row, item) =>
        (typeof row.semester !== 'number' || row.semester === item.semester) &&
        paecUacMatchesStrict(String(row.uac || ''), item.uacName),
      stepSystemPrompt,
      teacherId,
      logTag,
      blockNum: 0,
      maxAttempts: 2,
    });

    if (repairedRows.length > sanitized.rows.length) {
      sanitized = sanitizePaecOperationalPlan(repairedRows, catalogMeta, {
        parity,
        cicloEscolar: SCHOOL_YEAR,
      });
      ledger = buildPaecUacCoverageLedger({
        activeUacs: uacList,
        mapeo,
        ...(parity === 1 ? { planA: sanitized.rows } : { planB: sanitized.rows }),
        cycleType: parity === 1 ? 'A' : 'B',
      });
      missingEntries = parity === 1 ? ledger.missingFromPlanA : ledger.missingFromPlanB;
    }
  }
  if (missingEntries.length > 0) {
    await markPaecProjectIncomplete(id, teacherId, step, fieldName, sanitized.rows);
    const missingNames = missingEntries.map((m) => `${m.uacName} (${m.semester}°)`);
    logger.error(
      `[${logTag}] Cobertura incompleta ${semLabel}: faltan ${missingNames.length} UAC(s): ${missingNames.join(', ')}`
    );
    return {
      fieldName,
      userPrompt: '',
      stepResultData: null,
      errorResponse: {
        error: `El Plan Operativo ${semLabel} quedó incompleto: faltan actividades para ${missingNames.length} UAC(s) activa(s): ${missingNames.join(', ')}. Reintenta el Paso ${step}.`,
        status: 422,
        incomplete: true,
        retryRequired: true,
        missingUacs: missingNames,
      },
    };
  }

  // P1.5: Criterio 24 bloqueante en generación — exige cadena continua >= 3 UACs y 0 cadenas rotas
  const chainAudit = analyzePaecTransversalChains(
    parity === 1 ? { planA: sanitized.rows } : { planB: sanitized.rows }
  );
  const c24 =
    parity === 1
      ? evaluateCriterio24Transversality(sanitized.rows, null, null, 'A')
      : evaluateCriterio24Transversality(null, sanitized.rows, null, 'B');
  if (c24.status === 'fail' || chainAudit.brokenChainsCount > 0) {
    await markPaecProjectIncomplete(id, teacherId, step, fieldName, sanitized.rows);
    const transversalityErrors =
      chainAudit.brokenChainDetails.length > 0 ? chainAudit.brokenChainDetails : [c24.feedback];
    logger.error(
      `[${logTag}] Bloqueado por C24 (transversalidad ${semLabel}): validChains=${chainAudit.validChains3PlusCount}, broken=${chainAudit.brokenChainsCount}.`
    );
    return {
      fieldName,
      userPrompt: '',
      stepResultData: null,
      errorResponse: {
        error: `El Plan Operativo ${semLabel} quedó incompleto por transversalidad operativa (Criterio 24): ${transversalityErrors[0]} Reintenta el Paso ${step}.`,
        status: 422,
        incomplete: true,
        retryRequired: true,
        transversalityErrors,
      },
    };
  }

  // Sincronizar estructura legacy `fase2_plan_operativo`
  const existingLegacy = project.fase2_plan_operativo as LegacyPlanOperativo | undefined;
  const legacyPayload =
    parity === 1
      ? {
          semestreA: sanitized.rows,
          semestreB: project.fase3_plan_operativo_b || existingLegacy?.semestreB || [],
        }
      : {
          semestreA: project.fase3_plan_operativo_a || existingLegacy?.semestreA || [],
          semestreB: sanitized.rows,
        };
  await updatePaecProjectStep(id, teacherId, step, 'fase2_plan_operativo', legacyPayload);

  return {
    fieldName,
    userPrompt: '',
    stepResultData: sanitized.rows,
  };
}

export async function handlePaecSteps6To7(ctx: PaecStepHandlerContext): Promise<PaecStepHandlerResult> {
  if (ctx.step === 6) {
    return executeOperationalPlanStep(ctx, 1);
  }
  if (ctx.step === 7) {
    return executeOperationalPlanStep(ctx, 0);
  }
  return { fieldName: '', userPrompt: '', stepResultData: null };
}
