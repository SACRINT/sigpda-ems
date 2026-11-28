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
import { uacMatches } from '@/lib/paec-context';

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

function extractRomanToken(name: string): string | null {
  const m = String(name || '').match(/\b(VI|IV|V|III|II|I)\b(?:\s*[:.\-–].*)?$/i);
  return m ? m[1].toUpperCase() : null;
}

/** Coincidencia segura de UAC respetando numerales romanos (impide que I empate con II o III). */
export function paecUacMatchesStrict(a: string, b: string): boolean {
  const rA = extractRomanToken(a);
  const rB = extractRomanToken(b);
  if (rA && rB && rA !== rB) return false;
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
    const matchingRows = targetPlan.filter((r) => {
      if (r.uacId && r.uacId === buildStableUacId(u.semester, u.uacName, u.component)) return true;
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
    entries.filter((e) => e.semester === sem).every((e) => e.inMapeo && e.inPlanOperativo)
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
      missingFromPlanA.length === 0 &&
      missingFromPlanB.length === 0,
    entries,
  };
}

function hasAnyStructuredChainMetadata(row: PlanOperativoRow): boolean {
  return Boolean(
    row.chainId?.trim() ||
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
      const cid = String(row.chainId || '').trim();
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

      // 2. Validar eslabones (insumos, entregables, existencia de proveedores/receptores y orden temporal)
      for (let idx = 0; idx < links.length; idx++) {
        const link = links[idx]!;
        const isFirst = idx === 0;
        const isLast = idx === links.length - 1;
        const fromIsOrigin = !link.fromUac || ORIGIN_TERMINAL_RE.test(link.fromUac);
        const toIsTerminal = !link.toUac || DESTINATION_TERMINAL_RE.test(link.toUac);

        if (!isFirst && fromIsOrigin) {
          brokenReasons.push(
            `Cadena ${chainId} (${link.uac}, ${link.week}): eslabón intermedio sin fromUac válida.`
          );
        }
        if (!isFirst && link.input.length < 6) {
          brokenReasons.push(
            `Cadena ${chainId} (${link.uac}, ${link.week}): falta especificar el insumo concreto recibido (input).`
          );
        }
        if (!isLast && link.deliverable.length < 6) {
          brokenReasons.push(
            `Cadena ${chainId} (${link.uac}, ${link.week}): falta especificar el entregable concreto producido (deliverable).`
          );
        }

        // Verificar que fromUac (no origen) exista en el mismo plan y no sea posterior en semanas
        if (link.fromUac && !fromIsOrigin) {
          const providerInChain = links.find((other) => paecUacMatchesStrict(other.uac, link.fromUac));
          const providerInPlan = planUacsInScope.some((u) => paecUacMatchesStrict(u, link.fromUac));
          if (!providerInPlan) {
            brokenReasons.push(
              `Cadena ${chainId} (${link.uac}): UAC proveedora "${link.fromUac}" no existe en ${scope}.`
            );
          } else if (providerInChain && providerInChain.weekNum > 0 && link.weekNum > 0 && providerInChain.weekNum > link.weekNum) {
            brokenReasons.push(
              `Cadena ${chainId}: inversión cronológica — "${providerInChain.uac}" (Sem. ${providerInChain.weekNum}) entrega a "${link.uac}" (Sem. ${link.weekNum}).`
            );
          }
        }

        // Verificar que toUac (no cierre) exista en el mismo plan y no sea anterior en semanas
        if (link.toUac && !toIsTerminal) {
          const consumerInChain = links.find((other) => paecUacMatchesStrict(other.uac, link.toUac));
          const consumerInPlan = planUacsInScope.some((u) => paecUacMatchesStrict(u, link.toUac));
          if (!consumerInPlan) {
            brokenReasons.push(
              `Cadena ${chainId} (${link.uac}): UAC receptora "${link.toUac}" no existe en ${scope}.`
            );
          } else if (consumerInChain && consumerInChain.weekNum > 0 && link.weekNum > 0 && consumerInChain.weekNum < link.weekNum) {
            brokenReasons.push(
              `Cadena ${chainId}: inversión cronológica — "${link.uac}" (Sem. ${link.weekNum}) intenta entregar a "${consumerInChain.uac}" (Sem. ${consumerInChain.weekNum}).`
            );
          }
        }
      }

      const isBroken = brokenReasons.length > 0;
      const valid3PlusUacs = distinctUacs.length >= 3 && !isBroken;
      if (isBroken) {
        brokenChainDetails.push(...brokenReasons);
      }

      chains.push({
        chainId,
        semesterScope: scope,
        distinctUacs,
        linkCount: links.length,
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
