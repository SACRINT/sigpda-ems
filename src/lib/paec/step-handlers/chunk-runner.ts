/**
 * chunk-runner.ts — Motor compartido de resiliencia, reintentos con backoff,
 * anclaje determinista por chunk y reparación quirúrgica de cobertura PAEC (Pasos 1–9).
 */

import { generateWithRotation } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { paecUacMatchesStrict } from '@/lib/paec/transversality-and-coverage';
import { sleep } from './types';

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  onRetry?: (attempt: number, errorMessage: string) => void;
}

/**
 * Ejecuta una operación asíncrona con reintentos y backoff exponencial.
 */
export async function retryWithBackoff<T>(
  operation: (attemptIndex: number, lastErrorMessage: string | null) => Promise<T>,
  options?: RetryOptions
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 2;
  let delay = options?.baseDelayMs ?? 1500;
  let lastErrorMessage: string | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation(attempt, lastErrorMessage);
    } catch (err: unknown) {
      lastErrorMessage = err instanceof Error ? err.message : String(err);
      options?.onRetry?.(attempt + 1, lastErrorMessage);
      if (attempt >= maxRetries) {
        throw err instanceof Error ? err : new Error(lastErrorMessage);
      }
      await sleep(delay);
      delay *= 2;
    }
  }

  throw new Error(lastErrorMessage ?? 'Error desconocido en reintento');
}

export interface ChunkAnchorConfig<Item extends { uacName: string; semester: number }, Row> {
  getRowUac: (row: Row) => string;
  getRowSemester: (row: Row) => number | undefined;
  applyAnchor: (row: Row, item: Item) => Row;
  /** Cuando se especifica (0=par, 1=impar), respeta fugas explícitas de paridad contraria para que el postprocesador las descarte. */
  respectExplicitOppositeParity?: 1 | 0;
}

/**
 * Ancla filas devueltas por el LLM contra los ítems autoritativos del chunk,
 * asignando primero coincidencias exactas de `(semester, uacName)` y luego
 * emparejamiento codicioso por nombre estricto para distinguir UACs repetidas en distinto semestre.
 */
export function anchorChunkRowsToItems<Item extends { uacName: string; semester: number }, Row>(
  rows: Row[],
  chunkItems: Item[],
  config: ChunkAnchorConfig<Item, Row>
): Row[] {
  const assignedKeys = new Set<string>();
  const itemKey = (u: Item) => `${u.semester}::${u.uacName.toLowerCase().trim()}`;

  // Paso 1: identificar asignaciones exactas `(semester, uacName)` presentes
  const provisional = rows.map((row) => {
    const rawUac = config.getRowUac(row).trim();
    if (!rawUac) return { row, exactTarget: null as Item | null };

    const explicitSem = config.getRowSemester(row);
    const validSem =
      typeof explicitSem === 'number' && Number.isFinite(explicitSem) && explicitSem >= 1 && explicitSem <= 6
        ? Math.trunc(explicitSem)
        : undefined;

    if (validSem !== undefined && config.respectExplicitOppositeParity !== undefined) {
      if (validSem % 2 !== config.respectExplicitOppositeParity) {
        return { row, exactTarget: null as Item | null, skipAnchor: true };
      }
    }

    if (validSem !== undefined) {
      const exactMatches = chunkItems.filter(
        (u) => u.semester === validSem && paecUacMatchesStrict(rawUac, u.uacName)
      );
      if (exactMatches.length > 0) {
        const picked =
          exactMatches.find((u) => u.uacName.toLowerCase().trim() === rawUac.toLowerCase()) ||
          exactMatches[0]!;
        assignedKeys.add(itemKey(picked));
        return { row, exactTarget: picked };
      }
    }
    return { row, exactTarget: null as Item | null };
  });

  // Paso 2: resolver filas sin semestre exacto (o con semestre omitido/colapsado) contra ítems restantes
  return provisional.map((entry) => {
    if ('skipAnchor' in entry && entry.skipAnchor) return entry.row;
    if (entry.exactTarget) return config.applyAnchor(entry.row, entry.exactTarget);

    const rawUac = config.getRowUac(entry.row).trim();
    if (!rawUac) return entry.row;
    const candidates = chunkItems.filter((u) => paecUacMatchesStrict(rawUac, u.uacName));
    if (candidates.length === 0) return entry.row;

    const unassigned = candidates.find((u) => !assignedKeys.has(itemKey(u)));
    const target =
      unassigned ||
      candidates.find((u) => u.uacName.toLowerCase().trim() === rawUac.toLowerCase()) ||
      candidates[0]!;
    assignedKeys.add(itemKey(target));
    return config.applyAnchor(entry.row, target);
  });
}

export interface SurgicalRepairParams<Item, Row> {
  chunkItems: Item[];
  currentRows: Row[];
  isItemCovered: (item: Item, rows: Row[]) => boolean;
  buildSurgicalPrompt: (missingItems: Item[], currentRows: Row[]) => string;
  parseRows: (rawText: string) => Row[] | null;
  anchorRows: (rows: Row[], targetItems: Item[]) => Row[];
  isRowForItem: (row: Row, item: Item) => boolean;
  stepSystemPrompt: string;
  teacherId: string;
  logTag: string;
  blockNum: number;
  maxAttempts?: number;
}

/**
 * Repara de forma no destructiva únicamente las UACs omitidas dentro de un chunk:
 * conserva intactas las filas válidas ya generadas y solicita a la IA solo el subconjunto faltante.
 * Si la reparación falla o devuelve vacío (p. ej. mock de cobertura incompleta), preserva `currentRows`.
 */
export async function runSurgicalChunkCoverageRepair<Item, Row>(
  params: SurgicalRepairParams<Item, Row>
): Promise<Row[]> {
  const {
    chunkItems,
    currentRows,
    isItemCovered,
    buildSurgicalPrompt,
    parseRows,
    anchorRows,
    isRowForItem,
    stepSystemPrompt,
    teacherId,
    logTag,
    blockNum,
    maxAttempts = 2,
  } = params;

  const workingRows = [...currentRows];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const missing = chunkItems.filter((item) => !isItemCovered(item, workingRows));
    if (missing.length === 0) break;

    logger.warn(
      `[${logTag}] Bloque ${blockNum} omitió ${missing.length} UAC(s); ejecutando reparación quirúrgica (${attempt}/${maxAttempts})...`
    );

    try {
      const prompt = buildSurgicalPrompt(missing, workingRows);
      const rawText = await generateWithRotation(stepSystemPrompt, prompt, teacherId);
      if (!rawText) break;

      const parsed = parseRows(rawText);
      if (!parsed || parsed.length === 0) break;

      const anchored = anchorRows(parsed, missing);
      let addedCount = 0;
      for (const candidateRow of anchored) {
        const coversNeededItem = missing.some((m) => isRowForItem(candidateRow, m));
        if (coversNeededItem) {
          workingRows.push(candidateRow);
          addedCount++;
        }
      }
      if (addedCount === 0) break;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[${logTag}] Reparación quirúrgica bloque ${blockNum} (${attempt}/${maxAttempts}) no aplicada: ${msg}`);
      break;
    }
  }

  return workingRows;
}

export interface ValidatedBlockEvalResult {
  passed: boolean;
  score: number;
  feedback?: string;
}

export interface RunValidatedBlockParams<T> {
  logTag: string;
  blockLabel: string;
  blockNum: number;
  totalBlocks: number;
  basePrompt: string;
  systemPrompt: string;
  teacherId: string;
  maxRetries?: number;
  parse: (rawText: string) => { success: true; data: T } | { success: false; error: string };
  evaluate: (data: T) => ValidatedBlockEvalResult;
  buildRetryCorrection: (data: T, evalRes: ValidatedBlockEvalResult) => string;
  buildSurgicalRepairPrompt?: (data: T, evalRes: ValidatedBlockEvalResult) => string | null;
  parseRepair?: (rawText: string) => { success: true; data: T } | { success: false; error: string };
  onSuboptimalFinal?: (data: T, evalRes: ValidatedBlockEvalResult) => void;
  onSuccess: (data: T, wasRepaired: boolean) => Promise<void>;
}

/**
 * Ejecuta un bloque estructurado (p. ej. Gobernanza C21 o Informe C22/C23 en Paso 9)
 * con reintentos exponenciales ante fallos o calidad subóptima, reparación quirúrgica
 * opcional tras agotar reintentos y bitácora explícita si el resultado final persiste < 4/4.
 */
export async function runValidatedBlockWithRepair<T>(
  params: RunValidatedBlockParams<T>
): Promise<T> {
  const {
    logTag,
    blockLabel,
    blockNum,
    totalBlocks,
    basePrompt,
    systemPrompt,
    teacherId,
    maxRetries = 2,
    parse,
    evaluate,
    buildRetryCorrection,
    buildSurgicalRepairPrompt,
    parseRepair,
    onSuboptimalFinal,
    onSuccess,
  } = params;

  let correctiveFeedback = '';
  let delay = 1500;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`[${logTag}] Generando Bloque ${blockNum}/${totalBlocks} (${blockLabel}) - intento ${attempt + 1}/${maxRetries + 1}...`);
      const prompt = correctiveFeedback ? `${basePrompt}${correctiveFeedback}` : basePrompt;
      const rawText = await generateWithRotation(systemPrompt, prompt, teacherId);
      if (!rawText) {
        throw new Error(`Respuesta vacía del proveedor en Bloque ${blockNum}`);
      }

      const parsed = parse(rawText);
      if (!parsed.success) {
        throw new Error(`Error de validación en Bloque ${blockNum}: ${parsed.error}`);
      }

      let finalData = parsed.data;
      let evalRes = evaluate(finalData);
      let wasRepaired = false;

      if (!evalRes.passed) {
        if (attempt < maxRetries) {
          correctiveFeedback = buildRetryCorrection(finalData, evalRes);
          throw new Error(evalRes.feedback || `Calidad subóptima en Bloque ${blockNum} (score=${evalRes.score})`);
        }

        if (buildSurgicalRepairPrompt) {
          const repairPrompt = buildSurgicalRepairPrompt(finalData, evalRes);
          if (repairPrompt) {
            try {
              const repairedText = await generateWithRotation(systemPrompt, repairPrompt, teacherId);
              if (repairedText) {
                const repairedParsed = (parseRepair ?? parse)(repairedText);
                if (repairedParsed.success) {
                  const repairedEval = evaluate(repairedParsed.data);
                  if (repairedEval.score >= evalRes.score) {
                    finalData = repairedParsed.data;
                    evalRes = repairedEval;
                    wasRepaired = true;
                  }
                }
              }
            } catch {
              // Preservar resultado base si falla la llamada de reparación adicional
            }
          }
        }

        if (!evalRes.passed) {
          onSuboptimalFinal?.(finalData, evalRes);
        }
      }

      await onSuccess(finalData, wasRepaired);
      return finalData;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[${logTag}] Falla en Bloque ${blockNum} (intento ${attempt + 1}/${maxRetries + 1}): ${msg}`);
      if (attempt < maxRetries) {
        await sleep(delay);
        delay *= 2;
      } else {
        throw new Error(`Fallo definitivo en Bloque ${blockNum} (${logTag.replace(/^PAEC-Step/, 'Paso ')}): ${msg}`);
      }
    }
  }

  throw new Error(`Fallo inesperado en Bloque ${blockNum}`);
}

/**
 * Elimina duplicados conservando la última o primera ocurrencia estable por clave.
 */
export function dedupeByKey<T>(items: T[], getKey: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = getKey(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}
