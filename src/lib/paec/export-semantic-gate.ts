/**
 * export-semantic-gate.ts — Fuente única de verdad (SSoT) para preparación y validación
 * semántica previa a exportación PAEC (DOCX y PDF).
 *
 * Unifica la construcción del catálogo con `component` real, normaliza nomenclatura
 * MCCEMS y balancea huecos semanales residuales de planes completos (>= 16 filas y >= 12 semanas)
 * sin mutar cadenas transversales (`chainId`) ni actividades de cierre en Semana 16.
 */

import { SCHOOL_YEAR } from '@/lib/config';
import {
  distillPaecProgression,
  normalizePaecStrategyLabel,
  rebalanceOperationalPlanWeeks,
  sanitizePaecMccemsText,
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  paecUacMatchesStrict,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import {
  auditPaecPlan,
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

export interface PaecExportGateResult {
  ok: boolean;
  hardFails: string[];
  warns: string[];
  projectForExport: PaecProject;
}

function normalizeRowsForExport(
  rows: PlanOperativoRow[],
  mapeoCatalog: PaecUacCatalogMeta[],
  parity: 1 | 0,
  cicloEscolar: string
): PlanOperativoRow[] {
  if (rows.length === 0) return rows;

  const distilled = rows.map((row) => {
    const cleanedStrategy = normalizePaecStrategyLabel(row.strategy);
    const rawProg = String(row.progression ?? '');
    if (!rawProg) {
      return cleanedStrategy !== row.strategy ? { ...row, strategy: cleanedStrategy } : row;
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
      return cleanedStrategy !== row.strategy ? { ...row, strategy: cleanedStrategy } : row;
    }

    const component = meta?.component ?? (isLaboralComponent('', String(row.uac ?? '')) ? 'competencias_laborales' : '');
    const normalizedProg = distillPaecProgression(rawProg, {
      semester: resolvedSem,
      component,
      cicloEscolar,
    });
    const progChanged = normalizedProg && normalizedProg !== rawProg;
    const stratChanged = cleanedStrategy && cleanedStrategy !== row.strategy;
    if (!progChanged && !stratChanged) return row;
    return {
      ...row,
      ...(progChanged ? { progression: normalizedProg } : {}),
      ...(stratChanged ? { strategy: cleanedStrategy } : {}),
    };
  });

  if (distilled.length < 16) return distilled;

  const distinctWeeks = new Set(
    distilled
      .map((r) => parsePaecWeekNumber(r.week))
      .filter((w) => w >= 1 && w <= 16)
  );
  if (distinctWeeks.size < 12) {
    return distilled;
  }

  return rebalanceOperationalPlanWeeks(distilled, parity).rows;
}

/**
 * Normaliza en memoria el Plan Operativo A/B para exportación coherente y ejecuta
 * `auditPaecPlan` unificando el criterio de bloqueo HTTP 422 para DOCX y PDF.
 */
export function prepareAndAuditPaecExport(
  project: PaecProject,
  cicloEscolar = SCHOOL_YEAR
): PaecExportGateResult {
  const uniqueUacs = project.schoolContext?.uniqueUacsList ?? [];
  const resolveComponentForRow = (uacName: string, semester: number, existingComponent?: string): string => {
    if (existingComponent && existingComponent.trim()) return existingComponent.trim();
    const ctxMatch = uniqueUacs.find(
      (u) => Number(u.semester) === semester && paecUacMatchesStrict(u.uacName, uacName)
    );
    if (ctxMatch?.component) return ctxMatch.component;
    return isLaboralComponent('', uacName) ? 'competencias_laborales' : 'fundamental';
  };

  const mapeoCatalog: PaecUacCatalogMeta[] = (project.fase2Mapeo ?? []).map((m) => ({
    uacName: m.uacName,
    semester: Number(m.semester),
    component: resolveComponentForRow(m.uacName, Number(m.semester), m.component),
  }));

  const normalizedMapeo: MapeoRow[] | null = project.fase2Mapeo
    ? project.fase2Mapeo.map((m) => {
        const sem = Number(m.semester);
        const component = resolveComponentForRow(m.uacName, sem, m.component);
        const cleanedLinking = sanitizePaecMccemsText(m.linking, {
          semester: sem,
          component,
          cicloEscolar,
          ensurePrefix: false,
        });
        const cleanTopic =
          m.topic && m.topic.trim().toLowerCase() !== 'contenido formativo'
            ? m.topic
            : `Saberes contextualizados de ${m.uacName}`;
        return {
          ...m,
          component,
          topic: cleanTopic,
          linking: cleanedLinking || m.linking,
        };
      })
    : project.fase2Mapeo;

  const normalizedDetalle: DetalleCurricularRow[] | null = project.fase2DetalleCurricular
    ? project.fase2DetalleCurricular.map((d) => {
        const sem = Number(d.semester);
        const mapped = mapeoCatalog.find(
          (m) => m.semester === sem && paecUacMatchesStrict(m.uacName, d.uacName)
        );
        const component = resolveComponentForRow(d.uacName, sem, mapped?.component);
        const cleanedProg = distillPaecProgression(d.progressionsOrPurposes, {
          semester: sem,
          component,
          cicloEscolar,
          maxChars: 340,
        });
        return {
          ...d,
          progressionsOrPurposes: cleanedProg || d.progressionsOrPurposes,
        };
      })
    : project.fase2DetalleCurricular;

  const rawRowsA = project.fase3PlanOperativoA ?? project.fase2PlanOperativo?.semestreA ?? [];
  const rawRowsB = project.fase3PlanOperativoB ?? project.fase2PlanOperativo?.semestreB ?? [];

  const rowsA = normalizeRowsForExport(rawRowsA, mapeoCatalog, 1, cicloEscolar);
  const rowsB = normalizeRowsForExport(rawRowsB, mapeoCatalog, 0, cicloEscolar);

  const hardFails: string[] = [];
  const warns: string[] = [];

  if (rowsA.length > 0) {
    const qaA = auditPaecPlan(rowsA, mapeoCatalog, { parity: 1, cicloEscolar, strict: false });
    hardFails.push(...qaA.fails.map((f) => `[Sem A] ${f}`));
    warns.push(...qaA.warns.map((w) => `[Sem A] ${w}`));
  }
  if (rowsB.length > 0) {
    const qaB = auditPaecPlan(rowsB, mapeoCatalog, { parity: 0, cicloEscolar, strict: false });
    hardFails.push(...qaB.fails.map((f) => `[Sem B] ${f}`));
    warns.push(...qaB.warns.map((w) => `[Sem B] ${w}`));
  }

  const projectForExport: PaecProject = {
    ...project,
    ...(normalizedMapeo ? { fase2Mapeo: normalizedMapeo } : {}),
    ...(normalizedDetalle ? { fase2DetalleCurricular: normalizedDetalle } : {}),
    ...(project.fase3PlanOperativoA ? { fase3PlanOperativoA: rowsA } : {}),
    ...(project.fase3PlanOperativoB ? { fase3PlanOperativoB: rowsB } : {}),
    ...(project.fase2PlanOperativo
      ? {
          fase2PlanOperativo: {
            ...project.fase2PlanOperativo,
            ...(project.fase2PlanOperativo.semestreA ? { semestreA: rowsA } : {}),
            ...(project.fase2PlanOperativo.semestreB ? { semestreB: rowsB } : {}),
          },
        }
      : {}),
  };

  return {
    ok: hardFails.length === 0,
    hardFails,
    warns,
    projectForExport,
  };
}
