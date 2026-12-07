/**
 * planning-extras-for-block.ts — Selección determinista de extras por bloque curricular.
 * SIGPDA-EMS · Base de la descarga unificada "N en 1" por bloque.
 *
 * Funciones puras (sin BD) para poder probarlas de forma aislada.
 *
 * Esquemas de `key_index` soportados (resolución por extra sin contaminar pools mixtos):
 *  - CANÓNICO (`key_index ∈ {0, 1, 2}`): coincidencia exacta con `blockIndex` (a menos que TODO el pool
 *    represente un esquema denso 0..N-1 heredado por actividad con todas las actividades presentes).
 *  - HEREDADO (`key_index > 2`): se asigna al bloque cuyo `activityIndices` lo contiene,
 *    con fallback defensivo a `resolveBlockNumber` si `contentJson` no define actividades.
 */

import { resolveCurricularBlocks, resolveBlockNumber, type CurricularBlock } from '@/lib/curricular-blocks';
import { isEvaluationExtraType } from '@/lib/planning-extras-types';
import { isStructuredVisualPayload } from '@/lib/materials/material-tokens';
import type { GeneratedPlanningContent } from '@/types/planning';

export interface BlockExtraLike {
  id: string;
  type: string;
  title: string;
  key_index: number | null;
  content_text: string;
  created_at?: Date | string | null;
  rawTypeQuarantined?: string;
}

/** Excluye extras puestos en cuarentena al normalizar tipos históricos/desconocidos. */
export function isNotQuarantinedExtra(extra: Pick<BlockExtraLike, 'rawTypeQuarantined'>): boolean {
  return !extra.rawTypeQuarantined;
}

/** Extrae el número de sesión ("Sesión 12") del título o del inicio del contenido. */
export function extractSessionNumber(extra: Pick<BlockExtraLike, 'title' | 'content_text'>): number | null {
  const re = /Sesi[oó]n\s+(\d+)/i;
  const fromTitle = re.exec(extra.title || '');
  if (fromTitle) return parseInt(fromTitle[1], 10);
  const fromBody = re.exec((extra.content_text || '').slice(0, 600));
  return fromBody ? parseInt(fromBody[1], 10) : null;
}

function createdAtMs(extra: BlockExtraLike): number {
  const t = extra.created_at ? new Date(extra.created_at).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function isDenseLegacyActivityPool(
  extras: readonly Pick<BlockExtraLike, 'key_index'>[],
  blocks: readonly CurricularBlock[]
): boolean {
  if (blocks.length === 0) return false;
  const totalActivityIndices = blocks.reduce((acc, b) => acc + b.activityIndices.length, 0);
  if (totalActivityIndices <= 3) return false;
  const presentKeys = new Set<number>();
  for (const e of extras) {
    if (e.key_index !== null && e.key_index !== undefined) {
      presentKeys.add(e.key_index);
    }
  }
  return blocks.every(
    (b) =>
      b.activityIndices.length > 0 &&
      b.activityIndices.every((idx) => presentKeys.has(idx))
  );
}

function matchesBlockExtraKey(
  extra: Pick<BlockExtraLike, 'key_index'>,
  targetBlockIndex: number,
  block: { activityIndices: number[] } | undefined,
  options: { denseLegacyActivityMode?: boolean; allowResolveBlockNumberFallback?: boolean } = {}
): boolean {
  const key = extra.key_index;
  if (key === null || key === undefined) return false;

  if (options.denseLegacyActivityMode && block && block.activityIndices.length > 0) {
    return block.activityIndices.includes(key);
  }

  // Canónico {0, 1, 2}: match exacto contra blockIndex incluso en pools mixtos con > 2.
  if (key >= 0 && key <= 2) {
    return key === targetBlockIndex;
  }

  // Heredado (> 2): resolver vía activityIndices del bloque si están definidos.
  if (block && block.activityIndices.length > 0) {
    return block.activityIndices.includes(key);
  }

  // Fallback defensivo cuando contentJson no provee actividades mapeadas.
  if (options.allowResolveBlockNumberFallback) {
    const resolved = resolveBlockNumber(key);
    return resolved !== null && resolved - 1 === targetBlockIndex;
  }
  return false;
}

function selectRawExtrasForBlock<T extends BlockExtraLike>(
  ofType: T[],
  blocks: readonly CurricularBlock[],
  blockIndex: number
): T[] {
  const block = blocks.find((b) => b.blockIndex === blockIndex);
  const denseLegacyActivityMode = isDenseLegacyActivityPool(ofType, blocks);
  return ofType.filter((e) =>
    matchesBlockExtraKey(e, blockIndex, block, {
      denseLegacyActivityMode,
      allowResolveBlockNumberFallback: true,
    })
  );
}

/**
 * Devuelve los extras que pertenecen al bloque indicado, sin duplicados.
 * Para `lesson_plan`: una sola entrada por número de sesión (la más reciente)
 * y orden estrictamente numérico (Sesión 1 → N); sin número, al final por fecha/id.
 */
export function selectExtrasForBlock<T extends BlockExtraLike>(
  allExtras: T[],
  contentJson: GeneratedPlanningContent | null | undefined,
  blockIndex: number,
  type: string
): T[] {
  const ofType = allExtras.filter((e) => isNotQuarantinedExtra(e) && e.type === type);
  const blocks = resolveCurricularBlocks(contentJson);
  const belonging = selectRawExtrasForBlock(ofType, blocks, blockIndex);

  // Deduplicar por id
  const byId = new Map<string, T>();
  for (const e of belonging) if (!byId.has(e.id)) byId.set(e.id, e);
  let unique = Array.from(byId.values());

  if (type !== 'lesson_plan') {
    return unique.sort((a, b) => createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id));
  }

  // lesson_plan: una por sesión (la más reciente), orden numérico
  const bySession = new Map<number, T>();
  const unnumbered: T[] = [];
  for (const e of unique) {
    const n = extractSessionNumber(e);
    if (n === null) {
      unnumbered.push(e);
      continue;
    }
    const prev = bySession.get(n);
    if (!prev || createdAtMs(e) >= createdAtMs(prev)) bySession.set(n, e);
  }
  const numbered = Array.from(bySession.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, e]) => e);
  unnumbered.sort((a, b) => createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id));
  unique = [...numbered, ...unnumbered];
  return unique;
}

/**
 * Devuelve todos los extras de un tipo para todos los bloques curriculares combinados,
 * organizados en orden canónico estricto:
 * 1. Bloque a bloque (Bloque 0, Bloque 1, Bloque 2...).
 * 2. Dentro de cada bloque:
 *    - Para `lesson_plan`: una sola entrada por número de sesión (la más reciente)
 *      y orden numérico estrictamente ascendente (Sesión 1 -> N).
 *    - Para otros tipos: orden determinista por fecha de creación e id.
 * 3. Cualquier extra adicional no capturado por los bloques curriculares se anexa al final
 *    (sin duplicar sesiones ya existentes en el caso de planes de clase).
 */
export function selectAllExtrasCombined<T extends BlockExtraLike>(
  allExtras: T[],
  contentJson: GeneratedPlanningContent | null | undefined,
  type: string
): T[] {
  const ofType = allExtras.filter((e) => isNotQuarantinedExtra(e) && e.type === type);
  if (ofType.length === 0) return [];

  const blocks = resolveCurricularBlocks(contentJson);
  const result: T[] = [];
  const seenIds = new Set<string>();
  const processedBlockExtraIds = new Set<string>();

  if (blocks && blocks.length > 0) {
    for (const block of blocks) {
      const belonging = selectRawExtrasForBlock(ofType, blocks, block.blockIndex);
      for (const b of belonging) {
        processedBlockExtraIds.add(b.id);
      }

      const blockExtras = selectExtrasForBlock(ofType, contentJson, block.blockIndex, type);
      for (const extra of blockExtras) {
        if (!seenIds.has(extra.id)) {
          seenIds.add(extra.id);
          result.push(extra);
        }
      }
    }
  }

  // Si no hay bloques curriculares o quedaron extras sin asignar a ningún bloque (huérfanos)
  const remaining = ofType.filter((e) => !processedBlockExtraIds.has(e.id) && !seenIds.has(e.id));
  if (remaining.length > 0) {
    if (type === 'lesson_plan') {
      // Para planes de clase huérfanos/residuales: deduplicar por número de sesión evitando
      // reincorporar versiones viejas de sesiones ya cubiertas
      const existingSessions = new Set<number>();
      for (const item of result) {
        const sNum = extractSessionNumber(item);
        if (sNum !== null) existingSessions.add(sNum);
      }

      // Agrupar por key_index (si existe) y luego ordenar por sesión
      const byKeyIndex = new Map<number | null, T[]>();
      for (const e of remaining) {
        const k = e.key_index ?? null;
        const list = byKeyIndex.get(k) || [];
        list.push(e);
        byKeyIndex.set(k, list);
      }

      const sortedKeys = Array.from(byKeyIndex.keys()).sort((a, b) => {
        if (a === null) return 1;
        if (b === null) return -1;
        return a - b;
      });

      for (const k of sortedKeys) {
        const group = byKeyIndex.get(k) || [];
        const bySession = new Map<number, T>();
        const unnumbered: T[] = [];
        for (const e of group) {
          const n = extractSessionNumber(e);
          if (n === null) {
            unnumbered.push(e);
            continue;
          }
          if (existingSessions.has(n) && k === null) continue;
          const prev = bySession.get(n);
          if (!prev || createdAtMs(e) >= createdAtMs(prev)) {
            bySession.set(n, e);
          }
        }
        const numbered = Array.from(bySession.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, e]) => e);
        unnumbered.sort((a, b) => createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id));

        for (const extra of [...numbered, ...unnumbered]) {
          if (!seenIds.has(extra.id)) {
            seenIds.add(extra.id);
            result.push(extra);
            const n = extractSessionNumber(extra);
            if (n !== null) existingSessions.add(n);
          }
        }
      }
    } else {
      // Para otros recursos: ordenar por key_index (0..2..null) y luego por fecha
      remaining.sort((a, b) => {
        const ka = a.key_index ?? 999;
        const kb = b.key_index ?? 999;
        if (ka !== kb) return ka - kb;
        return createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id);
      });
      for (const extra of remaining) {
        if (!seenIds.has(extra.id)) {
          seenIds.add(extra.id);
          result.push(extra);
        }
      }
    }
  }

  return result;
}

function resolveEvaluationOrderRank(extra: Pick<BlockExtraLike, 'type' | 'title'>): number {
  const title = (extra.title || '').trim();
  const leadingMissionMatch = /^Misi[oó]n\s+(\d+)\b/i.exec(title) || /^Misi[oó]n\s+(\d+)/i.exec(title);
  if (leadingMissionMatch) {
    return 10 + Number.parseInt(leadingMissionMatch[1], 10);
  }
  if (/^Evaluaci[oó]n\s+Sumativa\b/i.test(title)) {
    return 0;
  }
  const missionMatch = /Misi[oó]n\s+(\d+)/i.exec(title);
  if (missionMatch) {
    return 10 + Number.parseInt(missionMatch[1], 10);
  }
  if (extra.type === 'exit_ticket' || /^Micro-Instrumentos\b|Micro-Instrumentos/i.test(title)) {
    return 900;
  }
  if (/Evaluaci[oó]n\s+Sumativa|Sumativo|Integrador[a]?/i.test(title)) {
    return 0;
  }
  if (extra.type === 'rubric') return 1;
  if (extra.type === 'checklist') return 2;
  return 500;
}

function belongsToBlock(
  extra: BlockExtraLike,
  targetBlockIndex: number,
  block: { activityIndices: number[] } | undefined
): boolean {
  return matchesBlockExtraKey(extra, targetBlockIndex, block, {
    allowResolveBlockNumberFallback: true,
  });
}

/**
 * Selecciona y ordena todos los instrumentos de evaluación (legacy + diversificados PR 5.1)
 * para `07_Instrumentos` (bloque específico o compilado semestral), excluyendo payloads visuales JSON
 * y registros puestos en cuarentena por tipo desconocido, y conservando el orden canónico:
 * Sumativo de bloque -> Misión 1..N -> Micro-instrumentos.
 * Nota: cada extra se resuelve individualmente (`0..2` exacto por bloque, `> 2` por `activityIndices`
 * con fallback a `resolveBlockNumber`), permitiendo convivir en pools mixtos sin descartar canónicos.
 */
export function selectEvaluationExtrasOrdered<T extends BlockExtraLike>(
  allExtras: T[],
  contentJson: GeneratedPlanningContent | null | undefined,
  blockIndex?: number | null
): T[] {
  const evalPool = allExtras.filter(
    (ex) =>
      !(ex as { rawTypeQuarantined?: unknown }).rawTypeQuarantined &&
      !isStructuredVisualPayload(ex.content_text) &&
      isEvaluationExtraType(ex.type)
  );
  if (evalPool.length === 0) return [];

  const blocks = resolveCurricularBlocks(contentJson);
  const blockList =
    blocks && blocks.length > 0
      ? blocks.map((b) => b.blockIndex)
      : [0, 1, 2];

  const sortBlockSlice = (items: T[]): T[] => {
    // Deduplicar legacy rubric/checklist por más reciente cuando NO coexisten con otros tipos del plan diversificado,
    // preservando todos los instrumentos del bloque diversificado.
    return [...items].sort((a, b) => {
      const rankDiff = resolveEvaluationOrderRank(a) - resolveEvaluationOrderRank(b);
      if (rankDiff !== 0) return rankDiff;
      const timeDiff = createdAtMs(a) - createdAtMs(b);
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
  };

  if (blockIndex !== null && blockIndex !== undefined) {
    const legacyRubrics = selectExtrasForBlock(
      evalPool.filter((e) => e.type === 'rubric'),
      contentJson,
      blockIndex,
      'rubric'
    );
    const legacyChecklists = selectExtrasForBlock(
      evalPool.filter((e) => e.type === 'checklist'),
      contentJson,
      blockIndex,
      'checklist'
    );
    const targetBlock = blocks.find((b) => b.blockIndex === blockIndex);
    const blockDiversified = evalPool.filter(
      (e) =>
        e.type !== 'rubric' &&
        e.type !== 'checklist' &&
        belongsToBlock(e, blockIndex, targetBlock)
    );
    const merged = [...legacyRubrics, ...legacyChecklists, ...blockDiversified];
    const deduped = new Map<string, T>();
    for (const item of merged) deduped.set(item.id, item);
    return sortBlockSlice(Array.from(deduped.values()));
  }

  const combined: T[] = [];
  const seen = new Set<string>();
  for (const bIdx of blockList) {
    const blockItems = selectEvaluationExtrasOrdered(evalPool, contentJson, bIdx);
    for (const item of blockItems) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
  }
  const leftovers = evalPool
    .filter((item) => !seen.has(item.id))
    .sort((a, b) => (a.key_index ?? 999) - (b.key_index ?? 999) || createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id));
  for (const item of leftovers) {
    seen.add(item.id);
    combined.push(item);
  }
  return combined;
}



