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
  rebalanceOperationalPlanWeeks,
} from '@/lib/paec/plan-operativo-postprocessor';
import { parsePaecWeekNumber } from '@/lib/paec/transversality-and-coverage';
import {
  auditPaecPlan,
  findPaecUacCatalogMeta,
  isLaboralComponent,
  type PaecUacCatalogMeta,
} from '@/lib/qa/paec-pmc-semantic-qa';
import type { PaecProject, PlanOperativoRow } from '@/types/paec';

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
    const rawProg = String(row.progression ?? '');
    if (!rawProg) return row;

    const explicitSem =
      typeof row.semester === 'number' && row.semester >= 1 && row.semester <= 6 ? row.semester : null;
    const meta = findPaecUacCatalogMeta(mapeoCatalog, String(row.uac ?? ''), {
      expectedParity: parity,
      explicitSemester: explicitSem,
    });
    const resolvedSem =
      explicitSem ?? (meta?.semester && meta.semester >= 1 && meta.semester <= 6 ? meta.semester : null);
    if (resolvedSem === null) return row;

    const component = meta?.component ?? (isLaboralComponent('', String(row.uac ?? '')) ? 'competencias_laborales' : '');
    const normalizedProg = distillPaecProgression(rawProg, {
      semester: resolvedSem,
      component,
      cicloEscolar,
    });
    return normalizedProg && normalizedProg !== rawProg
      ? { ...row, progression: normalizedProg }
      : row;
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
  const mapeoCatalog: PaecUacCatalogMeta[] = (project.fase2Mapeo ?? []).map((m) => ({
    uacName: m.uacName,
    semester: Number(m.semester),
    component:
      m.component || (isLaboralComponent('', m.uacName) ? 'competencias_laborales' : 'fundamental'),
  }));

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
