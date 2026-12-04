/**
 * src/lib/pmc-zone-bridge.ts
 * Helper para interconexión y consultas rápidas de estado de PMC por CCT escolar.
 * Análogo a `paec-context.ts`, centraliza la extracción de datos de `pmc_projects`.
 */

import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  getZoneContextForSchool,
  type SchoolZoneContextResponse,
} from '@/lib/zone-sync-service';

export interface PmcSummaryContext {
  found: boolean;
  projectId?: string;
  schoolName?: string;
  schoolCct?: string;
  schoolZone?: string;
  status?: 'draft' | 'completed' | 'none';
  currentStep?: number;
  cicloEscolar?: string;
  directorName?: string;
  indicadoresAcademicos?: {
    matricula?: number;
    abandono_ant?: number;
    et_ant?: number;
    reprobacion_ant?: number;
    aprobacion_ant?: number;
  };
  categoriasPriorizadasCount?: number;
  updatedAt?: string;
}

/**
 * Convierte métricas numéricas opcionales conservando 0 como valor válido.
 */
function parseOptionalNonNegativeMetric(val: unknown): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string' && val.trim() === '') return undefined;
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/**
 * Mapea una fila cruda de `pmc_projects` a `PmcSummaryContext`.
 */
function mapPmcSummaryRow(row: Record<string, unknown>, fallbackCct?: string): PmcSummaryContext {
  const rawIndicadores = (row.indicadores_academicos as Record<string, unknown>) || {};
  const categorias = Array.isArray(row.categorias_priorizadas) ? row.categorias_priorizadas : [];

  return {
    found: true,
    projectId: row.id as string,
    schoolName: (row.school_name as string) || undefined,
    schoolCct: ((row.school_cct as string) || fallbackCct || '').trim().toUpperCase() || undefined,
    schoolZone: (row.school_zone as string) || undefined,
    status: (row.status === 'completed' ? 'completed' : 'draft') as 'draft' | 'completed',
    currentStep: Number(row.current_step) || 1,
    cicloEscolar: (row.ciclo_escolar as string) || undefined,
    directorName: (row.director_name as string) || undefined,
    indicadoresAcademicos: {
      matricula: parseOptionalNonNegativeMetric(rawIndicadores.matricula),
      abandono_ant: parseOptionalNonNegativeMetric(rawIndicadores.abandono_ant),
      et_ant: parseOptionalNonNegativeMetric(rawIndicadores.et_ant),
      reprobacion_ant: parseOptionalNonNegativeMetric(rawIndicadores.reprobacion_ant),
      aprobacion_ant: parseOptionalNonNegativeMetric(rawIndicadores.aprobacion_ant),
    },
    categoriasPriorizadasCount: categorias.length,
    updatedAt: row.updated_at
      ? new Date(row.updated_at as string | number | Date).toISOString()
      : undefined,
  };
}

/**
 * Consulta el proyecto de PMC más reciente para un CCT escolar.
 */
export async function loadPmcSummary(cct: string): Promise<PmcSummaryContext> {
  const cleanCct = (cct || '').trim().toUpperCase();
  if (!cleanCct) {
    return { found: false };
  }

  try {
    const db = sql();
    const rows = await db`
      SELECT id, school_name, school_cct, school_zone, status, current_step,
             ciclo_escolar, director_name, indicadores_academicos,
             categorias_priorizadas, updated_at
      FROM pmc_projects
      WHERE UPPER(school_cct) = ${cleanCct}
      ORDER BY updated_at DESC
      LIMIT 1
    `;

    if (rows.length === 0) {
      return { found: false };
    }

    return mapPmcSummaryRow(rows[0] as Record<string, unknown>, cleanCct);
  } catch (error) {
    logger.error(`[PmcZoneBridge] Error consultando PMC para CCT ${cleanCct}:`, error);
    return { found: false };
  }
}

/**
 * Consulta en lote los resúmenes de PMC más recientes para múltiples CCTs de zona.
 * Evita consultas N+1 desde endpoints de supervisión y tableros agregados.
 */
export async function loadPmcSummariesByCcts(
  ccts: string[]
): Promise<Record<string, PmcSummaryContext>> {
  const cleanCcts = Array.from(
    new Set(ccts.map((cct) => (cct || '').trim().toUpperCase()).filter(Boolean))
  );

  if (cleanCcts.length === 0) {
    return {};
  }

  const summaries: Record<string, PmcSummaryContext> = {};
  for (const cct of cleanCcts) {
    summaries[cct] = { found: false, schoolCct: cct };
  }

  try {
    const db = sql();
    const rows = await db`
      SELECT DISTINCT ON (UPPER(school_cct))
        id, school_name, school_cct, school_zone, status, current_step,
        ciclo_escolar, director_name, indicadores_academicos,
        categorias_priorizadas, updated_at
      FROM pmc_projects
      WHERE UPPER(school_cct) = ANY(${cleanCcts})
      ORDER BY UPPER(school_cct), updated_at DESC
    `;

    for (const rawRow of rows) {
      const row = rawRow as Record<string, unknown>;
      const cctKey = String(row.school_cct || '').trim().toUpperCase();
      if (cctKey) {
        summaries[cctKey] = mapPmcSummaryRow(row, cctKey);
      }
    }

    return summaries;
  } catch (error) {
    logger.error('[PmcZoneBridge] Error consultando lote de PMC para zona:', error);
    return summaries;
  }
}

/**
 * Resuelve el CCT efectivo normalizado a partir de un valor explícito (query/contexto)
 * o del registro del docente (`teachers.cct` o campo legado `school_cct`).
 */
export function resolveEffectiveCct(
  explicitCct?: string | null,
  teacher?: Record<string, unknown> | null
): string {
  const fromExplicit = typeof explicitCct === 'string' ? explicitCct.trim().toUpperCase() : '';
  if (fromExplicit) return fromExplicit;

  if (!teacher) return '';
  const fromCct = typeof teacher.cct === 'string' ? teacher.cct.trim().toUpperCase() : '';
  if (fromCct) return fromCct;

  const fromLegacySchoolCct =
    typeof teacher.school_cct === 'string' ? teacher.school_cct.trim().toUpperCase() : '';
  return fromLegacySchoolCct;
}

/**
 * Carga en paralelo el contexto de Cartografía de Zona y el resumen PMC por CCT,
 * devolviendo degradación segura `{ found: false }` ante fallos individuales.
 */
export async function loadZoneAndPmcContext(cct: string): Promise<{
  zoneContext: SchoolZoneContextResponse;
  pmcSummary: PmcSummaryContext;
}> {
  const cleanCct = (cct || '').trim().toUpperCase();
  if (!cleanCct) {
    return {
      zoneContext: { found: false },
      pmcSummary: { found: false },
    };
  }

  const [zoneContext, pmcSummary] = await Promise.all([
    getZoneContextForSchool(cleanCct).catch((): SchoolZoneContextResponse => ({ found: false })),
    loadPmcSummary(cleanCct).catch((): PmcSummaryContext => ({ found: false })),
  ]);

  return { zoneContext, pmcSummary };
}

/**
 * Construye el payload HTTP unificado de contexto de zona + resumen PMC para rutas API.
 */
export function buildZonaContextPayload(
  cct: string,
  zoneContext: SchoolZoneContextResponse,
  pmcSummary: PmcSummaryContext
): SchoolZoneContextResponse & { message?: string } {
  if (!zoneContext.found) {
    return {
      found: false,
      message: `No se encontró Cartografía de Zona activa para el CCT ${cct}.`,
      pmcSummary,
    };
  }

  return {
    ...zoneContext,
    pmcSummary,
  };
}
