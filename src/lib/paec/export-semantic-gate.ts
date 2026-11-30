/**
 * export-semantic-gate.ts — Fuente única de verdad (SSoT) para preparación y validación
 * semántica previa a exportación PAEC (DOCX y PDF).
 *
 * Delega la normalización en `normalizePaecProject(..., { mode: 'export', catalog })`
 * garantizando cero `Propósito 0`, cero placeholders `"Contenido formativo"` (usa catálogo real)
 * y rebalanceo de huecos semanales residuales sin mutar cadenas transversales (`chainId`) ni Semana 16.
 */

import { SCHOOL_YEAR } from '@/lib/config';
import {
  getProgramsCatalogCached,
  getProgramsCatalogForPaec,
  type PaecCatalogItem,
} from '@/lib/db/programs-catalog';
import { normalizePaecProject } from '@/lib/paec/normalize-project';
import { auditPaecPlan } from '@/lib/qa/paec-pmc-semantic-qa';
import type { PaecProject, PlanOperativoRow } from '@/types/paec';

export interface PaecExportGateResult {
  ok: boolean;
  hardFails: string[];
  warns: string[];
  projectForExport: PaecProject;
}

/**
 * Normaliza en memoria el proyecto PAEC completo para exportación coherente y ejecuta
 * `auditPaecPlan` unificando el criterio de bloqueo HTTP 422 para DOCX y PDF.
 */
export function prepareAndAuditPaecExport(
  project: PaecProject,
  cicloEscolar = SCHOOL_YEAR,
  catalog: PaecCatalogItem[] = []
): PaecExportGateResult {
  const { project: projectForExport, catalogMeta } = normalizePaecProject(project, {
    mode: 'export',
    catalog,
    cicloEscolar,
  });

  const rowsA = (projectForExport.fase3PlanOperativoA ??
    projectForExport.fase2PlanOperativo?.semestreA ??
    []) as PlanOperativoRow[];
  const rowsB = (projectForExport.fase3PlanOperativoB ??
    projectForExport.fase2PlanOperativo?.semestreB ??
    []) as PlanOperativoRow[];

  const hardFails: string[] = [];
  const warns: string[] = [];

  if (rowsA.length > 0) {
    const qaA = auditPaecPlan(rowsA, catalogMeta, { parity: 1, cicloEscolar, strict: false });
    hardFails.push(...qaA.fails.map((f) => `[Sem A] ${f}`));
    warns.push(...qaA.warns.map((w) => `[Sem A] ${w}`));
  }
  if (rowsB.length > 0) {
    const qaB = auditPaecPlan(rowsB, catalogMeta, { parity: 0, cicloEscolar, strict: false });
    hardFails.push(...qaB.fails.map((f) => `[Sem B] ${f}`));
    warns.push(...qaB.warns.map((w) => `[Sem B] ${w}`));
  }

  return {
    ok: hardFails.length === 0,
    hardFails,
    warns,
    projectForExport,
  };
}

/**
 * Carga de manera fail-open el catálogo oficial `programs_catalog` desde BD y ejecuta
 * `prepareAndAuditPaecExport` evitando placeholders genéricos en DOCX/PDF.
 */
export async function prepareAndAuditPaecExportWithCatalog(
  project: PaecProject,
  cicloEscolar = SCHOOL_YEAR
): Promise<PaecExportGateResult> {
  let catalog: PaecCatalogItem[] = [];
  try {
    if (typeof getProgramsCatalogCached === 'function') {
      catalog = await getProgramsCatalogCached([1, 2, 3, 4, 5, 6]);
    } else if (typeof getProgramsCatalogForPaec === 'function') {
      catalog = await getProgramsCatalogForPaec([1, 2, 3, 4, 5, 6]);
    }
  } catch {
    catalog = [];
  }
  return prepareAndAuditPaecExport(project, cicloEscolar, catalog);
}
