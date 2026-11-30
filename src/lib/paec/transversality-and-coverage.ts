/**
 * transversality-and-coverage.ts — Motor SSoT de Cobertura Exacta por UAC y Transversalidad Operativa PAEC (P0 + P1)
 * SIGPDA-EMS · MCCEMS / NEM / COSFAC
 *
 * Responsabilidades deterministas ($0.00 USD, 0 llamadas externas):
 * 1. P0 · Ledger estable por UAC (`uacId = "${semester}:${normalize(uacName)}"`) comparando la lista
 *    activa exacta del plantel (`activeUacs`) contra Paso 3 (`mapeo`), Paso 5 (`detalleCurricular`)
 *    y Pasos 6/7 (`planA` impares / `planB` pares) — sin umbrales falsos como "≥24 UACs = 100%".
 * 2. P1 · Analizador de Cadenas de Valor Transversales (`chainId`, `fromUac`, `input`, `deliverable`,
 *    `toUac`, `isolationJustification`): valida cadenas operativas reales de ≥ 3 UACs distintas,
 *    detecta cadenas rotas (UAC inexistente, insumo/entregable faltante o inversión cronológica)
 *    y exige justificación explícita en actividades aisladas (excluyendo Semana 16).
 * 3. Extractor tabular `extractPaecValueChainRows` compartido por los renderers DOCX y PDF.
 */

import type {
  CycleType,
  DetalleCurricularRow,
  MapeoRow,
  PlanOperativoRow,
  SchoolContext,
  UniqueUacItem,
} from '@/types/paec';
import { uacLevelsConflict, uacMatches } from '@/lib/paec-context';

function normalizeUacText(s = ''): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface PaecUacLedgerEntry {
  uacId: string;
  uacName: string;
  semester: number;
  component: string;
  expectedParity: 'A' | 'B';
  inMapeo: boolean;
  inDetalle: boolean;
  inPlanOperativo: boolean;
  activityCount: number;
}

export interface PaecUacCoverageLedger {
  cycleType: CycleType;
  totalActiveUacs: number;
  coveredInMapeo: number;
  coveredInDetalle: number;
  coveredInPlanA: number;
  coveredInPlanB: number;
  expectedInPlanA: number;
  expectedInPlanB: number;
  coveragePctMapeo: number;
  coveragePctDetalle: number;
  coveragePctPlan: number;
  semestersExpected: number[];
  semestersCovered: number[];
  missingSemesters: number[];
  missingFromMapeo: PaecUacLedgerEntry[];
  missingFromDetalle: PaecUacLedgerEntry[];
  missingFromPlanA: PaecUacLedgerEntry[];
  missingFromPlanB: PaecUacLedgerEntry[];
  unmatchedInPlanA: string[];
  unmatchedInPlanB: string[];
  isCompleteCoverage: boolean;
  entries: PaecUacLedgerEntry[];
}

export interface PaecValueChainLinkRow {
  chainId: string;
  semesterScope: 'Semestre A' | 'Semestre B';
  week: string;
  weekNum: number;
  phase: string;
  fromUac: string;
  input: string;
  uac: string;
  deliverable: string;
  toUac: string;
  activity: string;
}

export interface PaecValueChainSummary {
  chainId: string;
  semesterScope: 'Semestre A' | 'Semestre B';
  distinctUacs: string[];
  linkCount: number;
  longestConnectedPathUacs: number;
  valid3PlusUacs: boolean;
  isBroken: boolean;
  brokenReasons: string[];
  links: PaecValueChainLinkRow[];
}

export interface PaecTransversalityAudit {
  hasStructuredFields: boolean;
  totalActivities: number;
  nonWeek16Activities: number;
  chainedActivitiesCount: number;
  chainedActivitiesPct: number;
  chains: PaecValueChainSummary[];
  validChains3PlusCount: number;
  brokenChainsCount: number;
  brokenChainDetails: string[];
  justifiedIsolatedCount: number;
  unjustifiedIsolatedCount: number;
}

const ORIGIN_TERMINAL_RE =
  /^(?:inicio(?:\s+de\s+cadena)?|diagn[oó]stico(?:\s+(?:inicial|comunitario|de\s+campo))?|comunidad|entorno(?:\s+comunitario)?|plantel|ninguno|n\/a|origen)$/i;

const DESTINATION_TERMINAL_RE =
  /^(?:cierre(?:\s+de\s+cadena)?|feria(?:\s+comunitaria)?|comunidad|autoridades(?:\s+locales)?|manual(?:\s+t[eé]cnico)?|semestre\s*b|producto\s+final|ninguno|n\/a|destino\s+final)$/i;

/**
 * Tokens que los modelos LLM suelen emitir en `chainId` para marcar actividades independientes.
 * Se normalizan a `undefined` para no tratarse como una cadena transversal rota.
 */
export const NON_CHAIN_SENTINEL_RE =
  /^(?:aislad[oa]s?|independientes?|aut[oó]nom[oa]s?|ningun[oa]s?|sin[\s_-]*cadena|no[\s_-]*aplica|n\/?a|na|none|null|undefined|no|false|individual(?:es)?|cierre(?:\s+de\s+fase)?|semana\s*16|-+|0)$/i;

/** Normaliza el identificador de cadena transversal devolviendo `undefined` ante valores centinela. */
export function normalizeChainIdToken(raw: unknown): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s || NON_CHAIN_SENTINEL_RE.test(s)) return undefined;
  return s;
}

/** Coincidencia segura de UAC respetando numerales romanos/ordinales (incluye II..VI vs nombre base sin numeral). */
export function paecUacMatchesStrict(a: string, b: string): boolean {
  if (uacLevelsConflict(a, b)) return false;
  return uacMatches(a, b);
}

/** Genera un identificador estable por semestre + nombre normalizado de UAC. */
export function buildStableUacId(semester: number, uacName: string, component?: string): string {
  const norm = normalizeUacText(uacName).replace(/\s+/g, '_');
  const comp = component ? normalizeUacText(component).replace(/\s+/g, '_') : '';
  return comp ? `s${semester}:${comp}:${norm}` : `s${semester}:${norm}`;
}

export function parsePaecWeekNumber(week: unknown): number {
  if (typeof week === 'number' && Number.isFinite(week)) return Math.trunc(week);
  const m = String(week ?? '').match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}

function isWeek16Label(week: unknown): boolean {
  const s = String(week ?? '');
  return /\bsemana\s*16\b/i.test(s) || /^\s*16\s*$/.test(s);
}

/**
 * Extrae la lista activa autoritativa de UACs desde `schoolContext.uniqueUacsList`
 * (filtrada por paridad cuando `cycleType` es 'A' o 'B').
 */
export function extractActiveUacsFromSchoolContext(
  schoolContext?: SchoolContext | null,
  cycleType: CycleType = 'annual'
): UniqueUacItem[] {
  const raw = schoolContext?.uniqueUacsList;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const result: UniqueUacItem[] = [];

  for (const item of raw) {
    if (!item || typeof item.uacName !== 'string' || !item.uacName.trim()) continue;
    const sem = Number(item.semester);
    if (!Number.isFinite(sem) || sem < 1 || sem > 6) continue;
    if (cycleType === 'A' && sem % 2 !== 1) continue;
    if (cycleType === 'B' && sem % 2 !== 0) continue;

    const key = buildStableUacId(sem, item.uacName);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      uacName: item.uacName.trim(),
      semester: sem,
      component: item.component || 'fundamental',
      ...(item.originTrack ? { originTrack: item.originTrack } : {}),
    });
  }
  return result;
}

/**
 * Construye el Ledger estable de cobertura exacta por UAC (P0.1), contrastando la lista activa
 * del plantel contra Mapeo (Paso 3), Detalle Curricular (Paso 5) y Plan Operativo A/B (Pasos 6/7).
 */
export function buildPaecUacCoverageLedger(params: {
  activeUacs: Array<{ uacName: string; semester: number; component?: string }>;
  mapeo?: MapeoRow[] | null;
  detalleCurricular?: DetalleCurricularRow[] | null;
  planA?: PlanOperativoRow[] | null;
  planB?: PlanOperativoRow[] | null;
  cycleType?: CycleType;
}): PaecUacCoverageLedger {
  const cycleType: CycleType = params.cycleType || 'annual';
  const mapeo = params.mapeo || [];
  const detalle = params.detalleCurricular || [];
  const planA = params.planA || [];
  const planB = params.planB || [];

  const dedupedActive: Array<{ uacName: string; semester: number; component: string }> = [];
  const seenKeys = new Set<string>();
  for (const u of params.activeUacs) {
    const name = String(u.uacName || '').trim();
    const sem = Number(u.semester);
    if (!name || !Number.isFinite(sem) || sem < 1 || sem > 6) continue;
    if (cycleType === 'A' && sem % 2 !== 1) continue;
    if (cycleType === 'B' && sem % 2 !== 0) continue;
    const key = buildStableUacId(sem, name);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    dedupedActive.push({ uacName: name, semester: sem, component: u.component || 'fundamental' });
  }

  const entries: PaecUacLedgerEntry[] = dedupedActive.map((u) => {
    const expectedParity: 'A' | 'B' = u.semester % 2 === 1 ? 'A' : 'B';
    const inMapeo = mapeo.some(
      (m) => Number(m.semester) === u.semester && paecUacMatchesStrict(m.uacName, u.uacName)
    );
    const inDetalle = detalle.some(
      (d) => Number(d.semester) === u.semester && paecUacMatchesStrict(d.uacName, u.uacName)
    );
    const targetPlan = expectedParity === 'A' ? planA : planB;
    const expectedUacId = buildStableUacId(u.semester, u.uacName, u.component);
    const matchingRows = targetPlan.filter((r) => {
      if (r.uacId) {
        if (r.uacId === expectedUacId) return true;
        const idSemMatch = String(r.uacId).match(/^s(\d+):/i);
        if (idSemMatch && Number(idSemMatch[1]) !== u.semester) return false;
      }
      if (typeof r.semester === 'number' && r.semester !== u.semester) return false;
      return paecUacMatchesStrict(String(r.uac || ''), u.uacName);
    });

    return {
      uacId: buildStableUacId(u.semester, u.uacName, u.component),
      uacName: u.uacName,
      semester: u.semester,
      component: u.component,
      expectedParity,
      inMapeo,
      inDetalle,
      inPlanOperativo: matchingRows.length > 0,
      activityCount: matchingRows.length,
    };
  });

  const missingFromMapeo = entries.filter((e) => !e.inMapeo);
  const missingFromDetalle = entries.filter((e) => !e.inDetalle);
  const expectedAEntries = entries.filter((e) => e.expectedParity === 'A');
  const expectedBEntries = entries.filter((e) => e.expectedParity === 'B');
  const missingFromPlanA = expectedAEntries.filter((e) => !e.inPlanOperativo);
  const missingFromPlanB = expectedBEntries.filter((e) => !e.inPlanOperativo);

  // Detectar UACs "fantasma" o desempates por nombre en Plan A / Plan B
  const unmatchedInPlanA = Array.from(
    new Set(
      planA
        .map((r) => String(r.uac || '').trim())
        .filter((name) => name && !expectedAEntries.some((e) => paecUacMatchesStrict(name, e.uacName)))
    )
  );
  const unmatchedInPlanB = Array.from(
    new Set(
      planB
        .map((r) => String(r.uac || '').trim())
        .filter((name) => name && !expectedBEntries.some((e) => paecUacMatchesStrict(name, e.uacName)))
    )
  );

  const semestersExpected = Array.from(new Set(entries.map((e) => e.semester))).sort((a, b) => a - b);
  const semestersCovered = semestersExpected.filter((sem) =>
    entries.filter((e) => e.semester === sem).every((e) => e.inMapeo && e.inDetalle && e.inPlanOperativo)
  );
  const missingSemesters = semestersExpected.filter((sem) => !semestersCovered.includes(sem));

  const total = entries.length;
  const coveredInMapeo = entries.filter((e) => e.inMapeo).length;
  const coveredInDetalle = entries.filter((e) => e.inDetalle).length;
  const coveredInPlanA = expectedAEntries.filter((e) => e.inPlanOperativo).length;
  const coveredInPlanB = expectedBEntries.filter((e) => e.inPlanOperativo).length;
  const coveredInPlanTotal = coveredInPlanA + coveredInPlanB;

  return {
    cycleType,
    totalActiveUacs: total,
    coveredInMapeo,
    coveredInDetalle,
    coveredInPlanA,
    coveredInPlanB,
    expectedInPlanA: expectedAEntries.length,
    expectedInPlanB: expectedBEntries.length,
    coveragePctMapeo: total > 0 ? Math.round((coveredInMapeo / total) * 100) : 0,
    coveragePctDetalle: total > 0 ? Math.round((coveredInDetalle / total) * 100) : 0,
    coveragePctPlan: total > 0 ? Math.round((coveredInPlanTotal / total) * 100) : 0,
    semestersExpected,
    semestersCovered,
    missingSemesters,
    missingFromMapeo,
    missingFromDetalle,
    missingFromPlanA,
    missingFromPlanB,
    unmatchedInPlanA,
    unmatchedInPlanB,
    isCompleteCoverage:
      total > 0 &&
      missingFromMapeo.length === 0 &&
      missingFromDetalle.length === 0 &&
      missingFromPlanA.length === 0 &&
      missingFromPlanB.length === 0,
    entries,
  };
}

const ARTIFACT_STOPWORDS = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'en', 'con', 'para', 'por',
  'al', 'sobre', 'sus', 'su', 'como', 'que', 'se', 'lo', 'le', 'les', 'desde', 'hacia', 'mediante',
  'entre', 'sin', 'mas', 'muy', 'cada', 'todo', 'toda', 'todos', 'todas', 'este', 'esta', 'estos',
  'estas', 'ese', 'esa', 'esos', 'esas', 'proyecto', 'comunitario', 'escolar', 'paec', 'pec',
]);

const INVARIABLE_ES_TOKENS = new Set([
  'analisis',
  'dosis',
  'crisis',
  'tesis',
  'sintesis',
  'hipotesis',
  'atlas',
  'campus',
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
]);

/**
 * Normalizador morfológico determinista para tokens en español usados en artefactos
 * pedagógicos (entregables e insumos): unifica plurales `-ces -> -z`, `-ciones -> -cion`,
 * `-siones -> -sion`, `-dades/-idades -> -dad`, `-ajes -> -aje`, `-mientos -> -miento`,
 * `-grafias -> -grafia` y sufijos `-es/-s`, preservando invariables (`analisis`, `tesis`).
 */
export function stemSpanishArtifactToken(rawToken: string): string {
  const t = normalizeUacText(rawToken).replace(/[^a-z0-9]/g, '');
  if (t.length < 3 || INVARIABLE_ES_TOKENS.has(t)) return t;
  if (t.length >= 6 && t.endsWith('ces')) return `${t.slice(0, -3)}z`;
  if (t.length >= 7 && t.endsWith('ciones')) return `${t.slice(0, -2)}`;
  if (t.length >= 7 && t.endsWith('siones')) return `${t.slice(0, -2)}`;
  if (t.length >= 7 && t.endsWith('dades')) return `${t.slice(0, -2)}`;
  if (t.length >= 6 && t.endsWith('ajes')) return `${t.slice(0, -1)}`;
  if (t.length >= 8 && t.endsWith('mientos')) return `${t.slice(0, -1)}`;
  if (t.length >= 7 && t.endsWith('grafias')) return `${t.slice(0, -1)}`;
  if (t.length >= 6 && t.endsWith('es') && !/(?:ses|is)$/i.test(t)) return t.slice(0, -2);
  if (t.length >= 5 && t.endsWith('s') && !/(?:sis|tis|us)$/i.test(t)) return t.slice(0, -1);
  return t;
}

function extractArtifactTokens(text: string): Set<string> {
  const norm = normalizeUacText(text);
  const tokens = norm
    .split(' ')
    .filter((t) => t.length >= 3 && !ARTIFACT_STOPWORDS.has(t))
    .map((t) => stemSpanishArtifactToken(t))
    .filter((t) => t.length >= 3);
  return new Set(tokens);
}

/**
 * Verifica continuidad real de artefacto entre el `deliverable` producido por la UAC proveedora
 * y el `input` declarado por la UAC receptora. Acepta coincidencia exacta, inclusión directa o
 * superposición léxica sustantiva (>= 35% de tokens significativos) y rechaza artefactos inconexos.
 */
export function deliverableMatchesInput(deliverable: string, input: string): boolean {
  const normDel = normalizeUacText(deliverable);
  const normIn = normalizeUacText(input);
  if (!normDel || !normIn) return false;
  if (normDel === normIn || normIn.includes(normDel) || normDel.includes(normIn)) return true;

  const delTokens = extractArtifactTokens(deliverable);
  const inTokens = extractArtifactTokens(input);
  if (delTokens.size === 0 || inTokens.size === 0) return false;

  let shared = 0;
  for (const t of delTokens) {
    if (inTokens.has(t)) shared++;
  }
  const minSize = Math.min(delTokens.size, inTokens.size);
  if (minSize <= 2) return shared >= 1;
  return shared >= 2 && shared / minSize >= 0.35;
}

/** Cuenta cuántas filas del plan operativo conservan progresiones crudas pre-Fase C (>280 chars o con "Contenidos:"). */
export function countRawPaecProgressions(rows: PlanOperativoRow[] = []): number {
  let count = 0;
  for (const r of rows) {
    const prog = String(r.progression || '').trim();
    if (!prog) continue;
    if (prog.length > 280 || /\[?\bContenidos(?:\s+formativos)?\s*:/i.test(prog)) {
      count++;
    }
  }
  return count;
}

function hasAnyStructuredChainMetadata(row: PlanOperativoRow): boolean {
  return Boolean(
    normalizeChainIdToken(row.chainId) ||
    row.fromUac?.trim() ||
    row.toUac?.trim() ||
    row.input?.trim() ||
    row.deliverable?.trim() ||
    row.isolationJustification?.trim()
  );
}

/**
 * Audita las cadenas transversales operativas (insumo -> proceso -> entregable -> UAC receptora)
 * en Semestre A y/o Semestre B. Valida cadenas de >= 3 UACs distintas, integridad de referencias,
 * orden cronológico y justificación explícita de actividades aisladas.
 */
export function analyzePaecTransversalChains(params: {
  planA?: PlanOperativoRow[] | null;
  planB?: PlanOperativoRow[] | null;
}): PaecTransversalityAudit {
  const scopedSets: Array<{ scope: 'Semestre A' | 'Semestre B'; rows: PlanOperativoRow[] }> = [
    { scope: 'Semestre A', rows: params.planA || [] },
    { scope: 'Semestre B', rows: params.planB || [] },
  ];

  const allRows = [...(params.planA || []), ...(params.planB || [])];
  const hasStructuredFields = allRows.some(hasAnyStructuredChainMetadata);
  const nonWeek16Rows = allRows.filter((r) => !isWeek16Label(r.week));

  let chainedActivitiesCount = 0;
  let justifiedIsolatedCount = 0;
  let unjustifiedIsolatedCount = 0;

  const chains: PaecValueChainSummary[] = [];
  const brokenChainDetails: string[] = [];

  for (const { scope, rows } of scopedSets) {
    if (rows.length === 0) continue;
    const planUacsInScope = rows.map((r) => String(r.uac || '').trim()).filter(Boolean);
    const byChain = new Map<string, PlanOperativoRow[]>();

    for (const row of rows) {
      const cid = normalizeChainIdToken(row.chainId);
      if (cid) {
        const list = byChain.get(cid) ?? [];
        list.push(row);
        byChain.set(cid, list);
        chainedActivitiesCount++;
      } else if (!isWeek16Label(row.week)) {
        const justif = String(row.isolationJustification || '').trim();
        if (justif.length >= 12) justifiedIsolatedCount++;
        else unjustifiedIsolatedCount++;
      }
    }

    for (const [chainId, chainRows] of byChain.entries()) {
      const links: PaecValueChainLinkRow[] = chainRows
        .map((r) => ({
          chainId,
          semesterScope: scope,
          week: String(r.week || '').trim(),
          weekNum: parsePaecWeekNumber(r.week),
          phase: String(r.phase || '').trim(),
          fromUac: String(r.fromUac || '').trim(),
          input: String(r.input || '').trim(),
          uac: String(r.uac || '').trim(),
          deliverable: String(r.deliverable || '').trim(),
          toUac: String(r.toUac || '').trim(),
          activity: String(r.activity || '').trim(),
        }))
        .sort((a, b) => a.weekNum - b.weekNum);

      const distinctUacs: string[] = [];
      for (const l of links) {
        if (l.uac && !distinctUacs.some((u) => paecUacMatchesStrict(u, l.uac))) {
          distinctUacs.push(l.uac);
        }
      }

      const brokenReasons: string[] = [];

      // 1. Mínimo 3 UACs distintas en la cadena operativa
      if (distinctUacs.length < 3) {
        brokenReasons.push(
          `Cadena ${chainId} (${scope}) solo involucra ${distinctUacs.length} UAC(s) distintas (mínimo normativo: 3).`
        );
      }

      // 2. Validar eslabones individuales, existencia, cronología y continuidad real del grafo A -> B -> C
      const adjacency = new Map<number, Set<number>>();
      const inDegree = new Array<number>(links.length).fill(0);
      const outDegree = new Array<number>(links.length).fill(0);
      const reportedEdgeIssues = new Set<string>();
      const pushUniqueReason = (key: string, msg: string) => {
        if (!reportedEdgeIssues.has(key)) {
          reportedEdgeIssues.add(key);
          brokenReasons.push(msg);
        }
      };

      for (let idx = 0; idx < links.length; idx++) {
        adjacency.set(idx, new Set<number>());
      }

      for (let idx = 0; idx < links.length; idx++) {
        const link = links[idx]!;
        const isFirst = idx === 0;
        const isLast = idx === links.length - 1;
        const fromIsOrigin = !link.fromUac || ORIGIN_TERMINAL_RE.test(link.fromUac);
        const toIsTerminal = !link.toUac || DESTINATION_TERMINAL_RE.test(link.toUac);

        if (!isFirst && fromIsOrigin) {
          pushUniqueReason(
            `mid-origin:${idx}`,
            `Cadena ${chainId} (${link.uac}, ${link.week}): eslabón intermedio sin fromUac válida.`
          );
        }
        if (!isFirst && link.input.length < 6) {
          pushUniqueReason(
            `no-input:${idx}`,
            `Cadena ${chainId} (${link.uac}, ${link.week}): falta especificar el insumo concreto recibido (input).`
          );
        }
        if (!isLast && link.deliverable.length < 6) {
          pushUniqueReason(
            `no-deliv:${idx}`,
            `Cadena ${chainId} (${link.uac}, ${link.week}): falta especificar el entregable concreto producido (deliverable).`
          );
        }

        // Validar enlace saliente (u -> v): toUac debe existir en esta cadena, coincidir con v.fromUac,
        // respetar cronología y transferir un artefacto consistente (deliverable -> input).
        if (link.toUac && !toIsTerminal) {
          const consumerInPlan = planUacsInScope.some((u) => paecUacMatchesStrict(u, link.toUac));
          const consumerIdx = links.findIndex(
            (other, j) => j !== idx && paecUacMatchesStrict(other.uac, link.toUac)
          );
          if (!consumerInPlan) {
            pushUniqueReason(
              `to-missing-plan:${idx}`,
              `Cadena ${chainId} (${link.uac}): UAC receptora "${link.toUac}" no existe en ${scope}.`
            );
          } else if (consumerIdx === -1) {
            pushUniqueReason(
              `to-outside-chain:${idx}`,
              `Cadena ${chainId} (${link.uac}): UAC receptora "${link.toUac}" no participa dentro de la cadena ${chainId} (eslabón desconectado).`
            );
          } else {
            const consumer = links[consumerIdx]!;
            const sameUac = paecUacMatchesStrict(link.uac, consumer.uac);
            const chronoOk =
              link.weekNum === 0 || consumer.weekNum === 0 || consumer.weekNum >= link.weekNum;
            if (!chronoOk) {
              pushUniqueReason(
                `chrono:${idx}->${consumerIdx}`,
                `Cadena ${chainId}: inversión cronológica — "${link.uac}" (Sem. ${link.weekNum}) intenta entregar a "${consumer.uac}" (Sem. ${consumer.weekNum}).`
              );
            }
            const reciprocalFromOk =
              Boolean(consumer.fromUac) &&
              !ORIGIN_TERMINAL_RE.test(consumer.fromUac) &&
              paecUacMatchesStrict(consumer.fromUac, link.uac);
            if (!reciprocalFromOk) {
              pushUniqueReason(
                `handoff-uac:${idx}->${consumerIdx}`,
                `Cadena ${chainId}: ruptura de continuidad — "${link.uac}" declara toUac="${link.toUac}", pero "${consumer.uac}" declara fromUac="${consumer.fromUac || 'vacío'}".`
              );
            }
            const artifactOk =
              link.deliverable.length >= 6 &&
              consumer.input.length >= 6 &&
              deliverableMatchesInput(link.deliverable, consumer.input);
            if (!artifactOk && link.deliverable.length >= 6 && consumer.input.length >= 6) {
              pushUniqueReason(
                `handoff-artifact:${idx}->${consumerIdx}`,
                `Cadena ${chainId}: discontinuidad de artefacto — "${link.uac}" entrega "${link.deliverable.slice(0, 60)}" pero "${consumer.uac}" declara recibir "${consumer.input.slice(0, 60)}".`
              );
            }
            if (!sameUac && chronoOk && reciprocalFromOk && artifactOk) {
              if (!adjacency.get(idx)!.has(consumerIdx)) {
                adjacency.get(idx)!.add(consumerIdx);
                outDegree[idx]++;
                inDegree[consumerIdx]++;
              }
            }
          }
        }

        // Validar enlace entrante (u -> v): fromUac debe existir en esta cadena y apuntar hacia link.uac
        if (link.fromUac && !fromIsOrigin) {
          const providerInPlan = planUacsInScope.some((u) => paecUacMatchesStrict(u, link.fromUac));
          const providerIdx = links.findIndex(
            (other, j) => j !== idx && paecUacMatchesStrict(other.uac, link.fromUac)
          );
          if (!providerInPlan) {
            pushUniqueReason(
              `from-missing-plan:${idx}`,
              `Cadena ${chainId} (${link.uac}): UAC proveedora "${link.fromUac}" no existe en ${scope}.`
            );
          } else if (providerIdx === -1) {
            pushUniqueReason(
              `from-outside-chain:${idx}`,
              `Cadena ${chainId} (${link.uac}): eslabón huérfano — UAC proveedora "${link.fromUac}" no forma parte de la cadena ${chainId}.`
            );
          } else {
            const provider = links[providerIdx]!;
            if (provider.weekNum > 0 && link.weekNum > 0 && provider.weekNum > link.weekNum) {
              pushUniqueReason(
                `chrono:${providerIdx}->${idx}`,
                `Cadena ${chainId}: inversión cronológica — "${provider.uac}" (Sem. ${provider.weekNum}) entrega a "${link.uac}" (Sem. ${link.weekNum}).`
              );
            }
            const reciprocalToOk =
              Boolean(provider.toUac) &&
              !DESTINATION_TERMINAL_RE.test(provider.toUac) &&
              paecUacMatchesStrict(provider.toUac, link.uac);
            if (!reciprocalToOk) {
              pushUniqueReason(
                `handoff-uac:${providerIdx}->${idx}`,
                `Cadena ${chainId}: ruptura de continuidad — "${link.uac}" declara fromUac="${link.fromUac}", pero "${provider.uac}" declara toUac="${provider.toUac || 'vacío'}".`
              );
            }
          }
        }
      }

      // 3. Verificar camino dirigido continuo de >= 3 UACs distintas (evita 3 filas sueltas con mismo chainId)
      const computeLongestPathFrom = (nodeIdx: number, visitedNodes: Set<number>, visitedUacs: string[]): number => {
        let best = visitedUacs.length;
        for (const nextIdx of adjacency.get(nodeIdx) || []) {
          if (visitedNodes.has(nextIdx)) continue;
          const nextUac = links[nextIdx]!.uac;
          if (visitedUacs.some((u) => paecUacMatchesStrict(u, nextUac))) continue;
          visitedNodes.add(nextIdx);
          visitedUacs.push(nextUac);
          const len = computeLongestPathFrom(nextIdx, visitedNodes, visitedUacs);
          if (len > best) best = len;
          visitedUacs.pop();
          visitedNodes.delete(nextIdx);
        }
        return best;
      };

      let longestConnectedPathUacs = 0;
      for (let idx = 0; idx < links.length; idx++) {
        if (!links[idx]!.uac) continue;
        const len = computeLongestPathFrom(idx, new Set([idx]), [links[idx]!.uac]);
        if (len > longestConnectedPathUacs) longestConnectedPathUacs = len;
      }

      // Detectar nodos sueltos sin ningún enlace verificado dentro de la cadena
      for (let idx = 0; idx < links.length; idx++) {
        if (inDegree[idx] === 0 && outDegree[idx] === 0) {
          pushUniqueReason(
            `isolated-node:${idx}`,
            `Cadena ${chainId} (${links[idx]!.uac}): fila desconectada sin enlace real verificado (fromUac/toUac + insumo/entregable) con el resto de la cadena.`
          );
        }
      }

      if (distinctUacs.length >= 3 && longestConnectedPathUacs < 3) {
        pushUniqueReason(
          `short-path:${chainId}`,
          `Cadena ${chainId} (${scope}): los eslabones no forman un camino continuo A → B → C de ≥ 3 UACs distintas (camino conectado máximo: ${longestConnectedPathUacs} UAC(s)).`
        );
      }

      const isBroken = brokenReasons.length > 0;
      const valid3PlusUacs = distinctUacs.length >= 3 && longestConnectedPathUacs >= 3 && !isBroken;
      if (isBroken) {
        brokenChainDetails.push(...brokenReasons);
      }

      chains.push({
        chainId,
        semesterScope: scope,
        distinctUacs,
        linkCount: links.length,
        longestConnectedPathUacs,
        valid3PlusUacs,
        isBroken,
        brokenReasons,
        links,
      });
    }
  }

  const validChains3PlusCount = chains.filter((c) => c.valid3PlusUacs).length;
  const brokenChainsCount = chains.filter((c) => c.isBroken).length;
  const denom = nonWeek16Rows.length || allRows.length;

  return {
    hasStructuredFields,
    totalActivities: allRows.length,
    nonWeek16Activities: nonWeek16Rows.length,
    chainedActivitiesCount,
    chainedActivitiesPct: denom > 0 ? Math.round((chainedActivitiesCount / denom) * 100) : 0,
    chains,
    validChains3PlusCount,
    brokenChainsCount,
    brokenChainDetails,
    justifiedIsolatedCount,
    unjustifiedIsolatedCount,
  };
}

/**
 * Extrae las filas tabulares ordenadas para la sección «Tabla de Cadena de Valor Transversal»
 * en los exportadores DOCX y PDF. Devuelve `[]` en proyectos legados sin `chainId`.
 */
export function extractPaecValueChainRows(
  planA?: PlanOperativoRow[] | null,
  planB?: PlanOperativoRow[] | null
): PaecValueChainLinkRow[] {
  const audit = analyzePaecTransversalChains({ planA, planB });
  return audit.chains.flatMap((c) => c.links);
}

/**
 * Divide una lista grande de UACs en bloques balanceados de tamaño `<= maxChunkSize`
 * evitando bloques residuales menores a 3 UACs (para que cada bloque pueda construir una
 * cadena transversal completa de >= 3 UACs sin colas huérfanas de 1–2 UACs).
 */
export function partitionBalancedPaecChunks<T>(
  items: T[],
  triggerAbove = 8,
  maxChunkSize = 6
): T[][] {
  if (items.length === 0) return [];
  if (items.length <= triggerAbove || items.length <= maxChunkSize) {
    return [items];
  }
  const chunkCount = Math.ceil(items.length / maxChunkSize);
  const baseSize = Math.floor(items.length / chunkCount);
  const remainder = items.length % chunkCount;
  const chunks: T[][] = [];
  let cursor = 0;
  for (let i = 0; i < chunkCount; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    chunks.push(items.slice(cursor, cursor + size));
    cursor += size;
  }
  return chunks;
}

/**
 * Desambigua `chainId` de un bloque recién generado contra `usedChainIds` previos cuando
 * el LLM repite identificadores genéricos (p. ej. `"CAD-A1"` en el Bloque 2, 3, ...),
 * evitando que dos subcadenas independientes colisionen bajo el mismo `chainId` al fusionar bloques.
 */
export function scopeChunkChainsForBlock(
  blockRows: PlanOperativoRow[],
  blockUacNames: string[],
  usedChainIds: Set<string>,
  chainPrefix: 'CAD-A' | 'CAD-B',
  blockNum: number
): PlanOperativoRow[] {
  // Primero limpiar valores centinela ("aislado", "independiente", "N/A") heredados o emitidos por el LLM
  const cleanedRows = blockRows.map((row) => {
    const rawCid = String(row.chainId || '').trim();
    if (!rawCid) return row;
    const validCid = normalizeChainIdToken(rawCid);
    if (validCid) return row;
    const copy = { ...row };
    delete copy.chainId;
    return copy;
  });

  const blockChainIds = Array.from(
    new Set(cleanedRows.map((r) => normalizeChainIdToken(r.chainId)).filter((x): x is string => Boolean(x)))
  );
  if (blockChainIds.length === 0) return cleanedRows;

  const renameMap = new Map<string, string>();
  const allocatedHere = new Set<string>(usedChainIds);

  const allocUniqueId = (hintIndex: number): string => {
    let candidate = hintIndex === 0 ? `${chainPrefix}${blockNum}` : `${chainPrefix}${blockNum}-${hintIndex + 1}`;
    let suffix = hintIndex + 2;
    while (allocatedHere.has(candidate)) {
      candidate = `${chainPrefix}${blockNum}-${suffix}`;
      suffix++;
    }
    allocatedHere.add(candidate);
    return candidate;
  };

  blockChainIds.forEach((rawId, idx) => {
    if (!usedChainIds.has(rawId)) {
      allocatedHere.add(rawId);
      return;
    }
    // Si las filas de este chunk referencian UACs externas a este bloque bajo el mismo ID, respetar vínculo explícito;
    // en caso contrario es una subcadena autocontenida del bloque que solo repitió el ejemplo `"CAD-A1"`.
    const rowsOfChain = cleanedRows.filter((r) => normalizeChainIdToken(r.chainId) === rawId);
    const referencesExternalUac = rowsOfChain.some((r) => {
      const refs = [String(r.fromUac || '').trim(), String(r.toUac || '').trim()].filter(
        (u) => u && !ORIGIN_TERMINAL_RE.test(u) && !DESTINATION_TERMINAL_RE.test(u)
      );
      return refs.some((ref) => !blockUacNames.some((bu) => paecUacMatchesStrict(bu, ref)));
    });
    if (!referencesExternalUac) {
      renameMap.set(rawId, allocUniqueId(idx));
    }
  });

  for (const cid of allocatedHere) usedChainIds.add(cid);

  if (renameMap.size === 0) return cleanedRows;
  return cleanedRows.map((row) => {
    const cid = normalizeChainIdToken(row.chainId);
    const mapped = cid ? renameMap.get(cid) : undefined;
    return mapped ? { ...row, chainId: mapped } : row;
  });
}

/**
 * Audita las cadenas transversales de un bloque recién generado y devuelve únicamente
 * los defectos imputables al propio bloque, ignorando enlaces deliberados cross-chunk hacia
 * UACs válidas de otros bloques del mismo semestre (que se validarán en el grafo global).
 */
export function findIntraBlockChainDefects(
  blockRows: PlanOperativoRow[],
  blockUacNames: string[],
  allSemesterUacNames: string[],
  parity: 1 | 0
): string[] {
  const localAudit = analyzePaecTransversalChains(
    parity === 1 ? { planA: blockRows } : { planB: blockRows }
  );
  const defects: string[] = [];

  for (const chain of localAudit.chains) {
    if (!chain.isBroken) continue;
    const refs = chain.links
      .flatMap((link) => [link.fromUac, link.toUac])
      .map((u) => String(u || '').trim())
      .filter((u) => Boolean(u) && !ORIGIN_TERMINAL_RE.test(u) && !DESTINATION_TERMINAL_RE.test(u));

    const referencesPeerInOtherChunk = refs.some(
      (ref) =>
        !blockUacNames.some((bu) => paecUacMatchesStrict(bu, ref)) &&
        allSemesterUacNames.some((su) => paecUacMatchesStrict(su, ref))
    );

    if (!referencesPeerInOtherChunk) {
      defects.push(...chain.brokenReasons);
    }
  }

  return defects;
}
