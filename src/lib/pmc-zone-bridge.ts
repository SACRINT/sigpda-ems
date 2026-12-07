/**
 * src/lib/pmc-zone-bridge.ts
 * Helper para interconexión y consultas rápidas de estado de PMC por CCT escolar.
 * Análogo a `paec-context.ts`, centraliza la extracción de datos de `pmc_projects`.
 */

import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  getSupervisorZoneCcts,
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
 * Convierte marcas temporales opcionales a ISO string sin lanzar ante valores inválidos.
 */
function formatOptionalIsoDate(val: unknown): string | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const parsed = val instanceof Date ? val : new Date(val as string | number);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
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
    updatedAt: formatOptionalIsoDate(row.updated_at),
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

export interface AuthorizedCctOptions {
  teacher: Record<string, unknown> | null | undefined;
  isUserAdmin?: boolean;
  requestedCct?: string | null;
  unauthorizedMode?: 'reject' | 'fallback_own';
}

export interface AuthorizedCctResult {
  authorized: boolean;
  cct: string;
  reason?: 'forbidden_cct' | 'missing_cct' | 'unverified_teacher';
  rejectedRequestedCct?: boolean;
  scope: 'admin' | 'supervisor' | 'school' | 'none';
}

function normalizeCct(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/**
 * Extrae el CCT canónico registrado en el perfil `teachers.cct` del usuario autenticado.
 */
export function resolveAuthenticatedTeacherCct(
  teacher?: Record<string, unknown> | null
): string {
  if (!teacher) return '';
  return normalizeCct(teacher.cct);
}

/**
 * Resuelve y autoriza el CCT efectivo según el alcance del usuario autenticado:
 * - Admin: cualquier CCT solicitado o su `teachers.cct`.
 * - Supervisor: únicamente CCTs pertenecientes a su zona (`supervisor_escuelas` / `pips_projects`).
 * - Director / Docente: únicamente su propio `teachers.cct`.
 *
 * Nunca prioriza un CCT arbitrario del cliente sobre el control de acceso del usuario.
 */
export async function resolveAuthorizedCctForUser(
  options: AuthorizedCctOptions
): Promise<AuthorizedCctResult> {
  const {
    teacher,
    isUserAdmin = false,
    requestedCct,
    unauthorizedMode = 'reject',
  } = options;

  if (!teacher) {
    return {
      authorized: false,
      cct: '',
      reason: 'unverified_teacher',
      rejectedRequestedCct: Boolean(normalizeCct(requestedCct)),
      scope: 'none',
    };
  }

  const cleanRequested = normalizeCct(requestedCct);
  const teacherCct = resolveAuthenticatedTeacherCct(teacher);
  const role = typeof teacher.role === 'string' && teacher.role.trim()
    ? teacher.role.trim().toLowerCase()
    : 'docente';
  const adminAccess = isUserAdmin || role === 'administrador' || role === 'admin';

  if (adminAccess) {
    const resolved = cleanRequested || teacherCct;
    if (!resolved) {
      return {
        authorized: false,
        cct: '',
        reason: 'missing_cct',
        scope: 'admin',
      };
    }
    return {
      authorized: true,
      cct: resolved,
      scope: 'admin',
    };
  }

  if (role === 'supervisor') {
    const teacherId = typeof teacher.id === 'string' ? teacher.id.trim() : '';
    const zoneCcts = await getSupervisorZoneCcts(teacherId);
    const ownCctInZone = Boolean(teacherCct && zoneCcts.has(teacherCct));

    if (cleanRequested) {
      if (zoneCcts.has(cleanRequested)) {
        return {
          authorized: true,
          cct: cleanRequested,
          scope: 'supervisor',
        };
      }
      if (unauthorizedMode === 'fallback_own' && ownCctInZone) {
        return {
          authorized: true,
          cct: teacherCct,
          rejectedRequestedCct: true,
          scope: 'supervisor',
        };
      }
      return {
        authorized: false,
        cct: '',
        reason: 'forbidden_cct',
        rejectedRequestedCct: true,
        scope: 'supervisor',
      };
    }

    if (ownCctInZone) {
      return {
        authorized: true,
        cct: teacherCct,
        scope: 'supervisor',
      };
    }

    return {
      authorized: false,
      cct: '',
      reason: 'missing_cct',
      scope: 'supervisor',
    };
  }

  if (!teacherCct) {
    return {
      authorized: false,
      cct: '',
      reason: cleanRequested ? 'forbidden_cct' : 'missing_cct',
      rejectedRequestedCct: Boolean(cleanRequested),
      scope: 'school',
    };
  }

  if (cleanRequested && cleanRequested !== teacherCct) {
    if (unauthorizedMode === 'fallback_own') {
      return {
        authorized: true,
        cct: teacherCct,
        rejectedRequestedCct: true,
        scope: 'school',
      };
    }
    return {
      authorized: false,
      cct: '',
      reason: 'forbidden_cct',
      rejectedRequestedCct: true,
      scope: 'school',
    };
  }

  return {
    authorized: true,
    cct: teacherCct,
    scope: 'school',
  };
}

/**
 * Traduce un rechazo de `resolveAuthorizedCctForUser` a código HTTP y mensaje uniforme.
 */
export function buildUnauthorizedCctError(authResult: AuthorizedCctResult): {
  status: 400 | 403;
  error: string;
} {
  if (authResult.reason === 'missing_cct') {
    return {
      status: 400,
      error: 'CCT escolar no proporcionado ni registrado en el perfil docente.',
    };
  }
  return {
    status: 403,
    error: 'No tienes autorización para consultar información de este CCT escolar.',
  };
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
