/**
 * normalize-project.ts — Fuente única de verdad (SSoT) para la normalización
 * determinista de proyectos PAEC en tres modos:
 *  - `'display'`: sanea lectura para UI sin mutar semanas ni persistir en BD.
 *  - `'persist'`: sanea escritura / backfill determinista (sin mutar semanas).
 *  - `'export'`: sanea para DOCX/PDF y balancea huecos semanales residuales (>= 12 sem).
 */

import { SCHOOL_YEAR } from '@/lib/config';
import type { PaecCatalogItem } from '@/lib/db/programs-catalog';
import {
  extractCleanTopicFromCatalog,
  isGenericPaecTopic,
  matchCurricularContent,
  resolveAuthoritativeUacComponent,
} from '@/lib/paec-curricular-helper';
import {
  distillPaecProgression,
  hasCurriculumTemplateBracket,
  isLikelyLaboralUac,
  normalizePaecStrategyLabel,
  rebalanceOperationalPlanWeeks,
  sanitizePaecMccemsText,
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  buildStableUacId,
  paecUacMatchesStrict,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import {
  findPaecUacCatalogMeta,
  isLaboralComponent,
  type PaecUacCatalogMeta,
} from '@/lib/qa/paec-pmc-semantic-qa';
import type {
  DetalleCurricularRow,
  MapeoRow,
  PaecProject,
  PlanOperativoRow,
} from '@/types/paec';

export type PaecNormalizationMode = 'display' | 'export' | 'persist';

export interface NormalizePaecProjectOptions {
  mode: PaecNormalizationMode;
  catalog?: PaecCatalogItem[];
  cicloEscolar?: string;
}

export interface PaecNormalizationChange {
  section: 'mapeo' | 'detalle' | 'planA' | 'planB';
  rowIndex: number;
  semester: number;
  uac: string;
  field: 'topic' | 'linking' | 'progressionsOrPurposes' | 'progression' | 'strategy' | 'week' | 'component';
  before: string;
  after: string;
}

export type PaecCleanlinessIssueType =
  | 'prop_zero'
  | 'template_bracket'
  | 'generic_topic'
  | 'typo_progresiorc'
  | 'typo_strategy'
  | 'raw_contenidos';

export interface PaecCleanlinessIssue {
  section: 'mapeo' | 'detalle' | 'planA' | 'planB';
  rowIndex: number;
  semester: number;
  uac: string;
  field: string;
  type: PaecCleanlinessIssueType;
  sample: string;
}

export interface NormalizePaecProjectResult {
  project: PaecProject;
  changedFields: string[];
  changes: PaecNormalizationChange[];
  catalogMeta: PaecUacCatalogMeta[];
}

const ZERO_INDEX_RE = /\b(?:Prop[oó]sito(?:\s+Formativo)?|Progresi[oó]n(?:\s+de\s+Aprendizaje)?|Actividad\s+Clave)\s+0\b/i;
const PROGRESIORC_RE = /\bProgresi[oó][rc]c?\b/i;
const STRATEGY_TYPO_RE = /\b(?:STCAM|ABCP)\b/i;
const RAW_CONTENIDOS_RE = /\[?\bContenidos(?:\s+formativos)?\s*:/i;

function resolveProjectSchoolYear(project: PaecProject, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const ctx = (project.schoolContext || project.school_context || {}) as Record<string, unknown>;
  const fromCtx = String(ctx.cicloEscolar ?? ctx.ciclo_escolar ?? ctx.schoolCycle ?? '').trim();
  return fromCtx || SCHOOL_YEAR;
}

/**
 * Clasifica un texto contra los defectos de contaminación conocidos (SSoT compartida por el
 * inspector de proyectos, el backfill y las guardias de contenido de DocumentRenderPort).
 */
export function detectPaecTextContamination(value: string): PaecCleanlinessIssueType[] {
  return detectTextCleanlinessTypes(value);
}

function detectTextCleanlinessTypes(value: string): PaecCleanlinessIssueType[] {
  const issues: PaecCleanlinessIssueType[] = [];
  if (!value) return issues;
  if (ZERO_INDEX_RE.test(value)) issues.push('prop_zero');
  if (hasCurriculumTemplateBracket(value)) issues.push('template_bracket');
  if (PROGRESIORC_RE.test(value)) issues.push('typo_progresiorc');
  if (RAW_CONTENIDOS_RE.test(value)) issues.push('raw_contenidos');
  return issues;
}

/**
 * Inspecciona un proyecto PAEC sin mutarlo para detectar contaminación textual residual
 * (`Propósito 0`, `[N]`, `Contenido formativo`, `Progresiórc`, `STCAM`, `[Contenidos: ...]`).
 */
export function inspectPaecProjectCleanliness(project: PaecProject): PaecCleanlinessIssue[] {
  const issues: PaecCleanlinessIssue[] = [];
  const mapeo = (project.fase2Mapeo ?? project.fase2_mapeo ?? []) as MapeoRow[];
  mapeo.forEach((m, idx) => {
    const sem = Number(m.semester ?? 0);
    if (isGenericPaecTopic(m.topic)) {
      issues.push({
        section: 'mapeo',
        rowIndex: idx,
        semester: sem,
        uac: m.uacName,
        field: 'topic',
        type: 'generic_topic',
        sample: String(m.topic ?? '').slice(0, 120),
      });
    }
    for (const field of ['topic', 'linking'] as const) {
      const val = String(m[field] ?? '');
      for (const type of detectTextCleanlinessTypes(val)) {
        issues.push({
          section: 'mapeo',
          rowIndex: idx,
          semester: sem,
          uac: m.uacName,
          field,
          type,
          sample: val.slice(0, 140),
        });
      }
    }
  });

  const detalle = (project.fase2DetalleCurricular ?? project.fase2_detalle_curricular ?? []) as DetalleCurricularRow[];
  detalle.forEach((d, idx) => {
    const val = String(d.progressionsOrPurposes ?? '');
    for (const type of detectTextCleanlinessTypes(val)) {
      issues.push({
        section: 'detalle',
        rowIndex: idx,
        semester: Number(d.semester ?? 0),
        uac: d.uacName,
        field: 'progressionsOrPurposes',
        type,
        sample: val.slice(0, 140),
      });
    }
  });

  const checkPlan = (rows: PlanOperativoRow[], section: 'planA' | 'planB') => {
    rows.forEach((r, idx) => {
      const prog = String(r.progression ?? '');
      for (const type of detectTextCleanlinessTypes(prog)) {
        issues.push({
          section,
          rowIndex: idx,
          semester: Number(r.semester ?? 0),
          uac: String(r.uac ?? ''),
          field: 'progression',
          type,
          sample: prog.slice(0, 140),
        });
      }
      const strat = String(r.strategy ?? '');
      if (STRATEGY_TYPO_RE.test(strat)) {
        issues.push({
          section,
          rowIndex: idx,
          semester: Number(r.semester ?? 0),
          uac: String(r.uac ?? ''),
          field: 'strategy',
          type: 'typo_strategy',
          sample: strat.slice(0, 120),
        });
      }
    });
  };

  const legacyPlan = (project.fase2PlanOperativo ?? project.fase2_plan_operativo) as
    | { semestreA?: PlanOperativoRow[]; semestreB?: PlanOperativoRow[] }
    | null
    | undefined;
  const planA = (project.fase3PlanOperativoA ?? project.fase3_plan_operativo_a ?? legacyPlan?.semestreA ?? []) as PlanOperativoRow[];
  const planB = (project.fase3PlanOperativoB ?? project.fase3_plan_operativo_b ?? legacyPlan?.semestreB ?? []) as PlanOperativoRow[];
  checkPlan(planA, 'planA');
  checkPlan(planB, 'planB');

  return issues;
}

function normalizePlanRows(
  rows: PlanOperativoRow[],
  section: 'planA' | 'planB',
  mapeoCatalog: PaecUacCatalogMeta[],
  parity: 1 | 0,
  cicloEscolar: string,
  mode: PaecNormalizationMode,
  changes: PaecNormalizationChange[]
): PlanOperativoRow[] {
  if (rows.length === 0) return rows;

  const distilled = rows.map((row, idx) => {
    const rawStrat = String(row.strategy ?? '');
    const cleanedStrategy = normalizePaecStrategyLabel(rawStrat);
    const stratChanged = cleanedStrategy !== rawStrat;
    if (stratChanged) {
      changes.push({
        section,
        rowIndex: idx,
        semester: Number(row.semester ?? 0),
        uac: String(row.uac ?? ''),
        field: 'strategy',
        before: rawStrat,
        after: cleanedStrategy,
      });
    }

    const rawProg = String(row.progression ?? '');
    if (!rawProg) {
      return stratChanged ? { ...row, strategy: cleanedStrategy } : row;
    }

    const explicitSem =
      typeof row.semester === 'number' && row.semester >= 1 && row.semester <= 6 ? row.semester : null;
    const meta = findPaecUacCatalogMeta(mapeoCatalog, String(row.uac ?? ''), {
      expectedParity: parity,
      explicitSemester: explicitSem,
    });
    const resolvedSem =
      explicitSem ?? (meta?.semester && meta.semester >= 1 && meta.semester <= 6 ? meta.semester : null);
    if (resolvedSem === null) {
      return stratChanged ? { ...row, strategy: cleanedStrategy } : row;
    }

    const component = meta?.component ?? (isLaboralComponent('', String(row.uac ?? '')) ? 'competencias_laborales' : '');
    const normalizedProg = distillPaecProgression(rawProg, {
      semester: resolvedSem,
      component,
      cicloEscolar,
    });
    const progChanged = Boolean(normalizedProg && normalizedProg !== rawProg);
    if (progChanged) {
      changes.push({
        section,
        rowIndex: idx,
        semester: resolvedSem,
        uac: String(row.uac ?? ''),
        field: 'progression',
        before: rawProg,
        after: normalizedProg,
      });
    }

    if (!progChanged && !stratChanged) return row;
    return {
      ...row,
      ...(progChanged ? { progression: normalizedProg } : {}),
      ...(stratChanged ? { strategy: cleanedStrategy } : {}),
    };
  });

  if (mode !== 'export' || distilled.length < 16) {
    return distilled;
  }

  const distinctWeeks = new Set(
    distilled
      .map((r) => parsePaecWeekNumber(r.week))
      .filter((w) => w >= 1 && w <= 16)
  );
  if (distinctWeeks.size < 12) {
    return distilled;
  }

  const rebalanced = rebalanceOperationalPlanWeeks(distilled, parity);
  if (rebalanced.rebalancedCount > 0) {
    rebalanced.rows.forEach((r, idx) => {
      const beforeWeek = String(distilled[idx]?.week ?? '');
      const afterWeek = String(r.week ?? '');
      if (beforeWeek !== afterWeek) {
        changes.push({
          section,
          rowIndex: idx,
          semester: Number(r.semester ?? 0),
          uac: String(r.uac ?? ''),
          field: 'week',
          before: beforeWeek,
          after: afterWeek,
        });
      }
    });
  }
  return rebalanced.rows;
}

/**
 * Normaliza determinísticamente un proyecto PAEC sin alterar la huella estructural de
 * golden fixtures sanos ni mutar BD automáticamente.
 */
export function normalizePaecProject(
  project: PaecProject,
  options: NormalizePaecProjectOptions
): NormalizePaecProjectResult {
  const { mode, catalog = [] } = options;
  const cicloEscolar = resolveProjectSchoolYear(project, options.cicloEscolar);
  const changes: PaecNormalizationChange[] = [];
  const changedFields: string[] = [];

  const schoolCtx = (project.schoolContext ?? project.school_context ?? {}) as {
    uniqueUacsList?: Array<{ uacName: string; semester: number; component?: string }>;
  };
  const uniqueUacs = schoolCtx.uniqueUacsList ?? [];

  const resolveComponentAndCatalog = (
    uacName: string,
    semester: number,
    existingComponent?: string
  ): { component: string; catMatch: PaecCatalogItem | undefined } => {
    const catMatch = catalog.length > 0 ? matchCurricularContent(uacName, semester, catalog) : undefined;
    const ctxMatch = uniqueUacs.find(
      (u) => Number(u.semester) === semester && paecUacMatchesStrict(u.uacName, uacName)
    );
    const fallbackComp =
      ctxMatch?.component ||
      (isLaboralComponent('', uacName) || isLikelyLaboralUac(uacName) ? 'competencias_laborales' : 'fundamental');
    const component =
      resolveAuthoritativeUacComponent(catMatch?.component, existingComponent, fallbackComp) || fallbackComp;
    return { component, catMatch };
  };

  const rawMapeo = (project.fase2Mapeo ?? project.fase2_mapeo ?? null) as MapeoRow[] | null;
  let mapeoChanged = false;
  const normalizedMapeo: MapeoRow[] | null = rawMapeo
    ? rawMapeo.map((m, idx) => {
        const sem = Number(m.semester);
        const { component, catMatch } = resolveComponentAndCatalog(m.uacName, sem, m.component);
        const componentChanged = Boolean(component && component !== (m.component ?? ''));
        if (componentChanged && m.component) {
          changes.push({
            section: 'mapeo',
            rowIndex: idx,
            semester: sem,
            uac: m.uacName,
            field: 'component',
            before: String(m.component ?? ''),
            after: component,
          });
        }

        const sanitizedTopic = sanitizePaecMccemsText(m.topic, { ensurePrefix: false });
        let cleanTopic = m.topic;
        if (isGenericPaecTopic(m.topic)) {
          cleanTopic = extractCleanTopicFromCatalog(catMatch, m.uacName);
        } else if (sanitizedTopic && sanitizedTopic !== m.topic) {
          cleanTopic = sanitizedTopic;
        }
        if (cleanTopic !== m.topic) {
          mapeoChanged = true;
          changes.push({
            section: 'mapeo',
            rowIndex: idx,
            semester: sem,
            uac: m.uacName,
            field: 'topic',
            before: String(m.topic ?? ''),
            after: cleanTopic,
          });
        }

        const cleanedLinking =
          sanitizePaecMccemsText(m.linking, {
            semester: sem,
            component,
            cicloEscolar,
            ensurePrefix: false,
          }) || m.linking;
        if (cleanedLinking !== m.linking) {
          mapeoChanged = true;
          changes.push({
            section: 'mapeo',
            rowIndex: idx,
            semester: sem,
            uac: m.uacName,
            field: 'linking',
            before: String(m.linking ?? ''),
            after: cleanedLinking,
          });
        }

        const nextUacId = m.uacId || buildStableUacId(sem, m.uacName, component);
        if (componentChanged || nextUacId !== m.uacId) {
          mapeoChanged = true;
        }

        return {
          ...m,
          component,
          uacId: nextUacId,
          topic: cleanTopic,
          linking: cleanedLinking,
        };
      })
    : rawMapeo;

  if (mapeoChanged) changedFields.push('fase2_mapeo');

  const catalogMeta: PaecUacCatalogMeta[] = (normalizedMapeo ?? []).map((m) => ({
    uacName: m.uacName,
    semester: Number(m.semester),
    component: m.component || resolveComponentAndCatalog(m.uacName, Number(m.semester)).component,
  }));

  const rawDetalle = (project.fase2DetalleCurricular ?? project.fase2_detalle_curricular ?? null) as
    | DetalleCurricularRow[]
    | null;
  let detalleChanged = false;
  const normalizedDetalle: DetalleCurricularRow[] | null = rawDetalle
    ? rawDetalle.map((d, idx) => {
        const sem = Number(d.semester);
        const mapped = catalogMeta.find((m) => m.semester === sem && paecUacMatchesStrict(m.uacName, d.uacName));
        const { component } = resolveComponentAndCatalog(d.uacName, sem, mapped?.component);
        const cleanedProg =
          distillPaecProgression(d.progressionsOrPurposes, {
            semester: sem,
            component,
            cicloEscolar,
            maxChars: 340,
          }) || d.progressionsOrPurposes;
        if (cleanedProg !== d.progressionsOrPurposes) {
          detalleChanged = true;
          changes.push({
            section: 'detalle',
            rowIndex: idx,
            semester: sem,
            uac: d.uacName,
            field: 'progressionsOrPurposes',
            before: String(d.progressionsOrPurposes ?? ''),
            after: cleanedProg,
          });
        }
        const nextUacId = d.uacId || buildStableUacId(sem, d.uacName, component);
        if (nextUacId !== d.uacId) detalleChanged = true;
        return {
          ...d,
          uacId: nextUacId,
          progressionsOrPurposes: cleanedProg,
        };
      })
    : rawDetalle;

  if (detalleChanged) changedFields.push('fase2_detalle_curricular');

  const legacyPlan = (project.fase2PlanOperativo ?? project.fase2_plan_operativo) as
    | { semestreA?: PlanOperativoRow[]; semestreB?: PlanOperativoRow[] }
    | null
    | undefined;
  const rawRowsA = (project.fase3PlanOperativoA ?? project.fase3_plan_operativo_a ?? legacyPlan?.semestreA ?? []) as PlanOperativoRow[];
  const rawRowsB = (project.fase3PlanOperativoB ?? project.fase3_plan_operativo_b ?? legacyPlan?.semestreB ?? []) as PlanOperativoRow[];

  const prevChangesCount = changes.length;
  const rowsA = normalizePlanRows(rawRowsA, 'planA', catalogMeta, 1, cicloEscolar, mode, changes);
  const planAChanged = changes.slice(prevChangesCount).some((c) => c.section === 'planA');
  const rowsB = normalizePlanRows(rawRowsB, 'planB', catalogMeta, 0, cicloEscolar, mode, changes);
  const planBChanged = changes.slice(prevChangesCount).some((c) => c.section === 'planB');

  if (planAChanged && project.fase3PlanOperativoA) changedFields.push('fase3_plan_operativo_a');
  if (planBChanged && project.fase3PlanOperativoB) changedFields.push('fase3_plan_operativo_b');
  if ((planAChanged || planBChanged) && legacyPlan) changedFields.push('fase2_plan_operativo');

  const nextPlanA = project.fase3PlanOperativoA ? rowsA : project.fase3PlanOperativoA;
  const nextPlanB = project.fase3PlanOperativoB ? rowsB : project.fase3PlanOperativoB;
  const nextLegacyPlan = legacyPlan
    ? {
        ...legacyPlan,
        semestreA: rowsA,
        semestreB: rowsB,
      }
    : legacyPlan;

  const normalizedProject: PaecProject = {
    ...project,
    fase2Mapeo: normalizedMapeo,
    fase2DetalleCurricular: normalizedDetalle,
    fase3PlanOperativoA: nextPlanA,
    fase3PlanOperativoB: nextPlanB,
    ...(legacyPlan !== undefined ? { fase2PlanOperativo: nextLegacyPlan } : {}),
    // Mantener aliases snake_case sincronizados para lectores mixtos
    ...(project.fase2_mapeo !== undefined ? { fase2_mapeo: normalizedMapeo } : {}),
    ...(project.fase2_detalle_curricular !== undefined ? { fase2_detalle_curricular: normalizedDetalle } : {}),
    ...(project.fase3_plan_operativo_a !== undefined ? { fase3_plan_operativo_a: nextPlanA } : {}),
    ...(project.fase3_plan_operativo_b !== undefined ? { fase3_plan_operativo_b: nextPlanB } : {}),
    ...(project.fase2_plan_operativo !== undefined ? { fase2_plan_operativo: nextLegacyPlan } : {}),
  };

  return {
    project: normalizedProject,
    changedFields,
    changes,
    catalogMeta,
  };
}
