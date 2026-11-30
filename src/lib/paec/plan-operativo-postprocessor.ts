/**
 * plan-operativo-postprocessor.ts — Post-procesador Determinista para PAEC (Pasos 5, 6 y 7)
 * SIGPDA-EMS · MCCEMS / COSFAC / NEM
 *
 * Garantiza en nueva generación (y tests unitarios):
 *  1. Destilación de `progression` (<= 280 chars, sin volcados crudos `[Contenidos: ...]`).
 *  2. Nomenclatura MCCEMS data-driven por ciclo escolar + semestre + componente.
 *  3. Guard de paridad de semestre (A = impares 1/3/5, B = pares 2/4/6) derivado del mapeo.
 *  4. Deduplicación de duplicados exactos y near-duplicados (>= 0.80 6-gramas) EXCLUYENDO Semana 16.
 */

import type { PlanOperativoRow } from '@/types/paec';
import {
  buildStableUacId,
  normalizeChainIdToken,
  paecUacMatchesStrict,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import {
  findPaecUacCatalogMeta,
  isLaboralComponent,
  normalizeQaText,
  resolveExpectedMccemsLabel,
  sixGramOverlap,
  PAEC_QA_THRESHOLDS,
  type PaecUacCatalogMeta,
} from '@/lib/qa/paec-pmc-semantic-qa';

export interface DistillProgressionOptions {
  semester?: number | null;
  component?: string;
  cicloEscolar?: string;
  maxChars?: number;
}

const RAW_CONTENIDOS_SPLIT_RE = /\s*(?:\[?\bContenidos(?:\s+(?:formativos|clave|tem[aá]ticos))?\s*:|\bSaberes\s+asociados\s*:)/i;

/**
 * Detecta UACs de Formación Laboral delegando en la SSoT `isLaboralComponent`.
 */
export function isLikelyLaboralUac(uacName: string, component = ''): boolean {
  return isLaboralComponent(component, uacName);
}

/**
 * Normaliza etiquetas de estrategias didácticas activas para corregir erratas comunes del LLM.
 */
export function normalizePaecStrategyLabel(raw: string | null | undefined): string {
  const clean = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return clean;
  return clean
    .replace(/\bSTCAM\b/gi, 'STEAM')
    .replace(/\bABCP\b/gi, 'ABPC');
}

export interface SanitizeMccemsTextOptions {
  semester?: number | null;
  component?: string;
  cicloEscolar?: string;
  ensurePrefix?: boolean;
}

const CURRICULUM_LABEL_HEAD_SRC =
  '(?:Prop[oó]sito(?:s)?(?:\\s+Formativo(?:s)?|\\s+de\\s+Aprendizaje)?|Progresi[oó]n(?:es)?(?:\\s+de\\s+Aprendizaje)?|Actividad(?:es)?\\s+Clave|Contenido(?:s)?(?:\\s+Formativo(?:s)?)?|Tema(?:s)?|Meta(?:s)?|Saber(?:es)?|Fase(?:s)?|Objetivo(?:s)?)';
const CURRICULUM_INDEX_SEQ_SRC =
  '(?:\\[\\d{1,2}\\]|\\d{1,2})(?:\\s*:\\s*(?=[,]|\\b[ye]\\b|\\bal\\b))?(?:\\s*(?:,|\\b[ye]\\b|\\bal\\b|[-–])\\s*(?:\\[\\d{1,2}\\]|\\d{1,2}))*';
const CURRICULUM_BRACKET_SEQ_RE = new RegExp(
  `\\b(${CURRICULUM_LABEL_HEAD_SRC})\\s+(${CURRICULUM_INDEX_SEQ_SRC})`,
  'gi'
);
const LEADING_OR_DELIM_BRACKET_SEQ_RE =
  /(^|[:;•*–-]\s*)(\[\d{1,2}\](?:\s*(?:,|\b[ye]\b|\bal\b|[-–])\s*(?:\[\d{1,2}\]|\d{1,2}))*)/gi;
const COMPOUND_LIST_ORPHAN_BRACKET_RE =
  /(\d{1,2}\s*:?\s*(?:,\s*|\b[ye]\b\s*|\bal\b\s*|[-–]\s*))\[(\d{1,2})\](?=(?:\s*(?:,|\b[ye]\b|\bal\b|[-–]|[:.;]|$)))/gi;
/** Etiquetas que anteceden a una cita bibliográfica legítima (`Fuente: [3]`) y NO a un índice de plantilla. */
const CITATION_LABEL_BEFORE_DELIM_RE =
  /(?:fuentes?|referencias?|cita|citas|ver|cfr|v[eé]ase|nota|norma|normativa|art[ií]culos?|anexo|tabla|figura|bibliograf[ií]a)\s*$/i;

/**
 * Elimina corchetes de índice de plantilla (`[1]`, `[1], [2] y [3]`, `1: , [2] y [3]`)
 * ligados a etiquetas curriculares, separadores o listas numéricas, preservando citas
 * bibliográficas y años (`INEGI [2020]`, `NOM-MCCEMS [3]`, `Lineamiento SEMS [12]`).
 */
export function stripCurriculumTemplateBrackets(raw: string | null | undefined): string {
  let text = String(raw ?? '');
  if (!/\[\d{1,2}\]/.test(text)) return text;

  text = text.replace(CURRICULUM_BRACKET_SEQ_RE, (_, head: string, seq: string) => {
    const cleanedSeq = seq
      .replace(/(\d+)\s*:\s*(?=[,])/g, '$1')
      .replace(/\[(\d{1,2})\]/g, '$1')
      .replace(/\s+/g, ' ')
      .replace(/\s+,/g, ',')
      .trim();
    return `${head} ${cleanedSeq}`;
  });

  text = text.replace(
    LEADING_OR_DELIM_BRACKET_SEQ_RE,
    (match: string, delim: string, seq: string, offset: number, whole: string) => {
      // Preservar citas: "Fuente: [3]", "Referencia: [12]", "Ver: [2]", "Art. 5: [1]"...
      if (delim && CITATION_LABEL_BEFORE_DELIM_RE.test(whole.slice(0, offset))) return match;
      const cleanedSeq = seq.replace(/\[(\d{1,2})\]/g, '$1').replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
      return `${delim}${cleanedSeq}`;
    }
  );

  // Limpiar cualquier remanente encadenado de lista numérica (`1: , [2] y [3]` -> `1, 2 y 3`)
  let prev: string;
  do {
    prev = text;
    text = text
      .replace(/(\b\d{1,2})\s*:\s*(?=,)/g, '$1')
      .replace(COMPOUND_LIST_ORPHAN_BRACKET_RE, '$1$2');
  } while (text !== prev && /\[\d{1,2}\]/.test(text));

  return text;
}

/**
 * Fuente única de verdad (SSoT) para detectar si un texto conserva corchetes de
 * plantilla curricular `[N]` aún no sanitizados (garantiza 0 falsos "limpios").
 */
export function hasCurriculumTemplateBracket(raw: string | null | undefined): boolean {
  const text = String(raw ?? '');
  if (!/\[\d{1,2}\]/.test(text)) return false;
  return stripCurriculumTemplateBrackets(text) !== text;
}

/**
 * Normaliza referencias curriculares MCCEMS:
 *  - Corrige erratas como "Progresiórc" y prefijos duplicados ("Progresión / Progresión:").
 *  - Elimina corchetes de plantilla ("[1]", "[1], [2] y [3]") manteniendo la numeración real.
 *  - Suprime índices nulos "0" ("Propósito Formativo 0:" -> "Propósito Formativo:").
 *  - Alinea el prefijo normativo según semestre/componente y ciclo escolar.
 */
export function sanitizePaecMccemsText(
  raw: string | null | undefined,
  options: SanitizeMccemsTextOptions = {}
): string {
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // 1. Corregir erratas comunes y eliminar corchetes de plantilla [1]..[99] en etiquetas/listas curriculares
  text = text
    .replace(/\bProgresi[oó][rc]c?\b/gi, 'Progresión')
    .replace(/((?:Prop[oó]sito\s+Formativo|Progresi[oó]n(?:\s+de\s+Aprendizaje)?|Actividad\s+Clave))(?:\s*\/\s*\1)+\s*(:?)/gi, '$1$2');
  text = stripCurriculumTemplateBrackets(text);

  // 2. Eliminar índice nulo "0" tras Propósito / Progresión / Actividad Clave
  text = text
    .replace(/\b(Prop[oó]sito(?:\s+Formativo)?)\s+0\b\s*(:?)/gi, '$1$2')
    .replace(/\b(Progresi[oó]n(?:\s+de\s+Aprendizaje)?)\s+0\b\s*(:?)/gi, '$1$2')
    .replace(/\b(Actividad\s+Clave)\s+0\b\s*(:?)/gi, '$1$2');

  // 3. Alinear nomenclatura MCCEMS data-driven cuando conocemos el semestre
  if (typeof options.semester === 'number' && options.semester >= 1 && options.semester <= 6) {
    const expected = resolveExpectedMccemsLabel(
      options.semester,
      options.component ?? '',
      options.cicloEscolar ?? '2026-2027'
    );
    const replaceLeadingMccemsPrefix = (label: string, pattern: RegExp) =>
      text.replace(pattern, (_, rawNum?: string) => {
        const cleanedNum = rawNum?.trim();
        return cleanedNum && !/^0+$/.test(cleanedNum) ? `${label} ${cleanedNum}: ` : `${label}: `;
      });

    if (expected === 'Propósito Formativo') {
      text = replaceLeadingMccemsPrefix(
        'Propósito Formativo',
        /^(?:Progresi[oó]n(?:es)?(?:\s+de\s+Aprendizaje)?|Prop[oó]sito(?:s)?(?:\s+Formativo|\s+de\s+Aprendizaje)?)\s*(\d+(?:\s*(?:,|\b[ye]\b|\bal\b|\ba\b|[-–])\s*\d+)*)?\s*[:.\-–]?\s*/i
      );
      text = text.replace(/\bProgresiones?\s+de\s+Aprendizaje\b/gi, 'Propósitos Formativos');
      text = text.replace(/\bProgresi[oó]n\s+([1-9]\d*)\b/gi, 'Propósito Formativo $1');
      if (options.ensurePrefix && !/^Prop[oó]sito\s+Formativo\b/i.test(text)) {
        text = `Propósito Formativo: ${text}`;
      }
    } else if (expected === 'Progresión') {
      text = replaceLeadingMccemsPrefix(
        'Progresión',
        /^(?:Prop[oó]sito(?:s)?\s+Formativo(?:s)?|Progresi[oó]n(?:es)?(?:\s+de\s+Aprendizaje)?)\s*(\d+(?:\s*(?:,|\b[ye]\b|\bal\b|\ba\b|[-–])\s*\d+)*)?\s*[:.\-–]?\s*/i
      );
      text = text.replace(/\bProp[oó]sitos\s+Formativos\b/gi, 'Progresiones de Aprendizaje');
      text = text.replace(/\bProp[oó]sito\s+Formativo\s+([1-9]\d*)\b/gi, 'Progresión $1');
      if (options.ensurePrefix && !/^Progresi[oó]n\b/i.test(text)) {
        text = `Progresión: ${text}`;
      }
    } else if (expected === 'Actividad Clave') {
      text = replaceLeadingMccemsPrefix(
        'Actividad Clave',
        /^(?:Prop[oó]sito(?:\s+Formativo)?|Progresi[oó]n(?:\s+de\s+Aprendizaje)?|Actividad(?:es)?\s+Clave)\s*(\d+(?:\s*(?:,|\b[ye]\b|\bal\b|\ba\b|[-–])\s*\d+)*)?\s*[:.\-–]?\s*/i
      );
      if (options.ensurePrefix && !/(?:^Actividad\s+Clave\b|\bSaberes?\b)/i.test(text)) {
        text = `Actividad Clave: ${text}`;
      }
    }
  }

  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Destila el campo `progression` para el Plan Operativo y Detalle Curricular:
 *  - Elimina volcados crudos `[Contenidos: ...]`
 *  - Saneamiento de `[N]`, índices `0`, erratas y alineación MCCEMS (ciclo + semestre + componente)
 *  - Compacta limpiamente a <= maxChars (default 280) sin truncar palabras ni dejar conectores colgados.
 */
export function distillPaecProgression(
  raw: string | null | undefined,
  options: DistillProgressionOptions = {}
): string {
  const maxChars = options.maxChars ?? PAEC_QA_THRESHOLDS.progStrictMaxChars;
  let text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // 1. Remover volcado crudo de "Contenidos: ..." / "[Contenidos formativos: ...]"
  const splitIdx = text.search(RAW_CONTENIDOS_SPLIT_RE);
  if (splitIdx > 24) {
    text = text.slice(0, splitIdx).replace(/[\s,;:\-–—]+$/, '').trim();
    if (text && !/[.!?]$/.test(text)) text += '.';
  }

  // 2. Sanear y alinear nomenclatura MCCEMS data-driven
  text = sanitizePaecMccemsText(text, {
    semester: options.semester,
    component: options.component,
    cicloEscolar: options.cicloEscolar,
    ensurePrefix: true,
  });

  // 3. Compactar a <= maxChars respetando límites de oración o palabra limpia
  if (text.length <= maxChars) return text;

  const sentences = text.match(/[^.!?]+[.!?]+/g) ?? [];
  let acc = '';
  for (const s of sentences) {
    const next = acc ? `${acc} ${s.trim()}` : s.trim();
    if (next.length <= maxChars) {
      acc = next;
    } else {
      break;
    }
  }
  if (acc.length >= 60) return acc;

  const cut = text.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = (lastSpace > 40 ? cut.slice(0, lastSpace) : cut)
    .replace(/[\s,;:\-–—]+$/, '')
    .replace(/\b(?:de|del|la|el|los|las|y|o|e|en|con|para|por|que|como|su|sus|un|una|al|a)$/i, '')
    .trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function isWeek16(week: string | undefined): boolean {
  const s = String(week ?? '');
  return /\bsemana\s*16\b/i.test(s) || /^\s*16\s*$/.test(s);
}

function resolvePhaseForParityAndWeek(parity: 1 | 0, weekNum: number): string {
  if (parity === 1) {
    if (weekNum <= 6) return 'Fase 1';
    if (weekNum <= 12) return 'Fase 2';
    return 'Fase 3';
  }
  if (weekNum <= 6) return 'Fase 4';
  if (weekNum <= 12) return 'Fase 5';
  return 'Fase 6';
}

/**
 * Garantiza cobertura continua de las semanas 1..15 en planes completos (>= 16 filas)
 * redistribuyendo únicamente filas excedentes NO encadenadas ni de Semana 16 desde
 * semanas sobrecargadas (>= 2 actividades) hacia semanas vacías del calendario.
 */
export function rebalanceOperationalPlanWeeks(
  rows: PlanOperativoRow[],
  parity: 1 | 0
): { rows: PlanOperativoRow[]; rebalancedCount: number } {
  if (rows.length < 16) {
    return { rows, rebalancedCount: 0 };
  }

  const weekCounts = new Map<number, number>();
  for (const row of rows) {
    const w = parsePaecWeekNumber(row.week);
    if (w >= 1 && w <= 16) {
      weekCounts.set(w, (weekCounts.get(w) ?? 0) + 1);
    }
  }

  const missingWeeks: number[] = [];
  for (let w = 1; w <= 15; w++) {
    if ((weekCounts.get(w) ?? 0) === 0) {
      missingWeeks.push(w);
    }
  }
  if (missingWeeks.length === 0) {
    return { rows, rebalancedCount: 0 };
  }

  const result = rows.map((r) => ({ ...r }));
  let rebalancedCount = 0;

  for (const targetWeek of missingWeeks) {
    let bestIdx = -1;
    let bestCrowd = 1;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let idx = 0; idx < result.length; idx++) {
      const candidate = result[idx]!;
      if (isWeek16(candidate.week) || normalizeChainIdToken(candidate.chainId)) continue;
      const curWeek = parsePaecWeekNumber(candidate.week);
      if (curWeek < 1 || curWeek > 15) continue;
      const crowd = weekCounts.get(curWeek) ?? 0;
      if (crowd < 2) continue;

      const dist = Math.abs(curWeek - targetWeek);
      if (crowd > bestCrowd || (crowd === bestCrowd && dist < bestDist)) {
        bestIdx = idx;
        bestCrowd = crowd;
        bestDist = dist;
      }
    }

    if (bestIdx === -1) {
      // Respaldo seguro: mover eslabón de semana sobrecargada solo si preserva estrictamente [predWeek, succWeek] en su cadena
      for (let idx = 0; idx < result.length; idx++) {
        const candidate = result[idx]!;
        const cid = normalizeChainIdToken(candidate.chainId);
        if (!cid || isWeek16(candidate.week)) continue;
        const curWeek = parsePaecWeekNumber(candidate.week);
        if (curWeek < 1 || curWeek > 15) continue;
        const crowd = weekCounts.get(curWeek) ?? 0;
        if (crowd < 2) continue;

        let minBound = 1;
        let maxBound = 15;
        for (let j = 0; j < result.length; j++) {
          if (j === idx) continue;
          const other = result[j]!;
          if (normalizeChainIdToken(other.chainId) !== cid) continue;
          const otherW = parsePaecWeekNumber(other.week);
          if (otherW < 1 || otherW > 16) continue;
          const isPred =
            (candidate.fromUac && paecUacMatchesStrict(other.uac, candidate.fromUac)) ||
            (other.toUac && paecUacMatchesStrict(candidate.uac, other.toUac));
          const isSucc =
            (candidate.toUac && paecUacMatchesStrict(other.uac, candidate.toUac)) ||
            (other.fromUac && paecUacMatchesStrict(candidate.uac, other.fromUac));
          if (isPred) minBound = Math.max(minBound, otherW);
          if (isSucc) maxBound = Math.min(maxBound, Math.min(15, otherW));
        }
        if (targetWeek < minBound || targetWeek > maxBound) continue;

        const dist = Math.abs(curWeek - targetWeek);
        if (crowd > bestCrowd || (crowd === bestCrowd && dist < bestDist)) {
          bestIdx = idx;
          bestCrowd = crowd;
          bestDist = dist;
        }
      }
    }

    if (bestIdx === -1) continue;
    const chosen = result[bestIdx]!;
    const prevWeek = parsePaecWeekNumber(chosen.week);
    weekCounts.set(prevWeek, (weekCounts.get(prevWeek) ?? 1) - 1);
    weekCounts.set(targetWeek, (weekCounts.get(targetWeek) ?? 0) + 1);

    result[bestIdx] = {
      ...chosen,
      week: `Semana ${targetWeek}`,
      phase: resolvePhaseForParityAndWeek(parity, targetWeek),
    };
    rebalancedCount++;
  }

  return { rows: result, rebalancedCount };
}

export interface SanitizePaecPlanResult {
  rows: PlanOperativoRow[];
  droppedParityCount: number;
  droppedDuplicateCount: number;
  distilledProgressionCount: number;
  rebalancedWeeksCount: number;
}

/**
 * Post-procesa el Plan Operativo de un semestre (A o B):
 *  - Filtra fugas de paridad derivadas del catálogo/mapeo
 *  - PAEC P0.3: Deduplica estrictamente por `(uac, semana)` (NUNCA de forma global entre UACs)
 *    y JAMÁS elimina la única actividad restante de una UAC.
 *  - Destila `progression` (<= 280 chars, nomenclatura MCCEMS por ciclo) y preserva/ancla `uacId` + cadena.
 */
export function sanitizePaecOperationalPlan(
  rows: PlanOperativoRow[],
  uacCatalog: PaecUacCatalogMeta[],
  options: {
    parity: 1 | 0;
    cicloEscolar?: string;
    maxProgressionChars?: number;
  }
): SanitizePaecPlanResult {
  const { parity, cicloEscolar = '2026-2027', maxProgressionChars = PAEC_QA_THRESHOLDS.progStrictMaxChars } = options;

  let droppedParityCount = 0;
  let droppedDuplicateCount = 0;
  let distilledProgressionCount = 0;

  // Paso 1: Filtrado por paridad + resolución estable de UAC y conteo por UAC
  const parityValidRows: Array<{
    row: PlanOperativoRow;
    uacKey: string;
    resolvedSem: number | null;
    component: string;
  }> = [];

  for (const row of rows) {
    const uacName = String(row.uac ?? '').trim();
    const explicitSem =
      typeof row.semester === 'number' && row.semester >= 1 && row.semester <= 6 ? row.semester : null;
    const meta = findPaecUacCatalogMeta(uacCatalog, uacName, {
      expectedParity: parity,
      explicitSemester: explicitSem,
    });
    const resolvedSem =
      explicitSem ?? (meta?.semester && meta.semester >= 1 && meta.semester <= 6 ? meta.semester : null);

    // 1. Guard de paridad (solo si conocemos el semestre en el catálogo/mapeo)
    if (resolvedSem !== null && resolvedSem % 2 !== parity) {
      droppedParityCount++;
      continue;
    }

    const component = isLikelyLaboralUac(uacName, meta?.component ?? '')
      ? 'competencias_laborales'
      : meta?.component ?? 'fundamental';
    const canonicalName = meta?.uacName || uacName;
    const uacKey = resolvedSem !== null
      ? buildStableUacId(resolvedSem, canonicalName, component)
      : normalizeQaText(canonicalName);

    parityValidRows.push({ row, uacKey, resolvedSem, component });
  }

  // Contar cuántas filas totales tiene cada UAC antes de deduplicar (garantía anti-borrado de UAC única)
  const remainingByUac = new Map<string, number>();
  for (const item of parityValidRows) {
    remainingByUac.set(item.uacKey, (remainingByUac.get(item.uacKey) ?? 0) + 1);
  }

  // Paso 2: Deduplicación estrictamente acotada a (uacKey, semana) — NUNCA global entre UACs
  // y NUNCA borra la última actividad restante de una UAC.
  const output: PlanOperativoRow[] = [];
  const seenByUacWeek = new Map<string, Set<string>>();
  const keptByUacWeek = new Map<string, string[]>();

  for (const { row, uacKey, resolvedSem, component } of parityValidRows) {
    const activity = String(row.activity ?? '').trim();
    const weekNum = parsePaecWeekNumber(row.week);
    const scopeKey = `${uacKey}::w${weekNum || normalizeQaText(String(row.week ?? ''))}`;
    const uacRemaining = remainingByUac.get(uacKey) ?? 1;

    if (!isWeek16(row.week) && activity && uacRemaining > 1) {
      const normAct = normalizeQaText(activity);
      const seenSet = seenByUacWeek.get(scopeKey) ?? new Set<string>();
      const keptList = keptByUacWeek.get(scopeKey) ?? [];

      const isExactDup = seenSet.has(normAct);
      const isNearDup =
        !isExactDup &&
        keptList.some((prev) => sixGramOverlap(activity, prev) >= PAEC_QA_THRESHOLDS.nearDupOverlap);

      if (isExactDup || isNearDup) {
        droppedDuplicateCount++;
        remainingByUac.set(uacKey, uacRemaining - 1);
        continue;
      }

      seenSet.add(normAct);
      keptList.push(activity);
      seenByUacWeek.set(scopeKey, seenSet);
      keptByUacWeek.set(scopeKey, keptList);
    } else if (!isWeek16(row.week) && activity) {
      // Registrar como vista sin eliminar nunca la única actividad de la UAC
      const seenSet = seenByUacWeek.get(scopeKey) ?? new Set<string>();
      seenSet.add(normalizeQaText(activity));
      seenByUacWeek.set(scopeKey, seenSet);
      const keptList = keptByUacWeek.get(scopeKey) ?? [];
      keptList.push(activity);
      keptByUacWeek.set(scopeKey, keptList);
    }

    // 3. Destilación de progression + nomenclatura MCCEMS + anclaje de uacId/semester
    const rawProg = String(row.progression ?? '');
    const distilled = distillPaecProgression(rawProg, {
      semester: resolvedSem,
      component,
      cicloEscolar,
      maxChars: maxProgressionChars,
    });
    if (distilled !== rawProg) distilledProgressionCount++;

    const validChainId = normalizeChainIdToken(row.chainId);
    const cleanedStrategy = normalizePaecStrategyLabel(row.strategy);
    const cleanedRow: PlanOperativoRow = {
      ...row,
      ...(resolvedSem !== null && !row.semester ? { semester: resolvedSem } : {}),
      ...(resolvedSem !== null && !row.uacId ? { uacId: uacKey } : {}),
      ...(cleanedStrategy ? { strategy: cleanedStrategy } : {}),
      progression: distilled || rawProg,
    };
    if (!validChainId && 'chainId' in cleanedRow) {
      delete cleanedRow.chainId;
    } else if (validChainId) {
      cleanedRow.chainId = validChainId;
    }

    output.push(cleanedRow);
  }

  const rebalanced = rebalanceOperationalPlanWeeks(output, parity);

  return {
    rows: rebalanced.rows,
    droppedParityCount,
    droppedDuplicateCount,
    distilledProgressionCount,
    rebalancedWeeksCount: rebalanced.rebalancedCount,
  };
}
