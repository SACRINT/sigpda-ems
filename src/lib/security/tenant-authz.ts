/**
 * tenant-authz.ts — Capa Unificada de Identidad Activa, RBAC y Aislamiento Multi-Tenant
 * SIGPDA-EMS · Seguridad P0/P1 (C-1, C-3, C-4, A-1, M-1, M-3, B-1, B-2, B-4)
 *
 * Única fuente de verdad server-side para:
 * 1. Resolver identidad activa contra DB (descartando roles/IDs obsoletos del JWT y bloqueando `is_blocked`).
 * 2. Validar roles canónicos asignables por administración.
 * 3. Verificar CCTs oficiales contra fuentes autoritativas del catálogo institucional.
 * 4. Aplicar scoping multi-tenant por plantel (director) y por zona escolar (supervisor vía `supervisor_escuelas`).
 */

import { NextResponse } from 'next/server';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { auth } from '@/lib/auth';
import { getTeacherByEmail, sql } from '@/lib/db';
import { isAdmin } from '@/lib/admin-unified';
import { AuthzError } from '@/lib/rbac';
import { buscarPlantelPorCct } from '@/lib/catalogo-escuelas';

export type DbClient = NeonQueryFunction<false, false>;

export const ASSIGNABLE_USER_ROLES = [
  'docente',
  'director',
  'supervisor',
  'administrador',
  'admin',
] as const;

export type AssignableUserRole = (typeof ASSIGNABLE_USER_ROLES)[number];

const ASSIGNABLE_ROLE_SET = new Set<string>(ASSIGNABLE_USER_ROLES);

/** Patrón oficial SEP para Clave de Centro de Trabajo (10 caracteres alfanuméricos, ej. 21EBH0200X). */
export const OFFICIAL_CCT_REGEX = /^[0-9]{2}[A-Z]{3}[0-9]{4}[A-Z]$/;

export function normalizeCct(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

export function isOfficialCctFormat(raw: unknown): boolean {
  return OFFICIAL_CCT_REGEX.test(normalizeCct(raw));
}

export function isAssignableUserRole(raw: unknown): raw is AssignableUserRole {
  if (typeof raw !== 'string') return false;
  return ASSIGNABLE_ROLE_SET.has(raw.trim().toLowerCase());
}

export function normalizeUserRole(raw: unknown): AssignableUserRole {
  if (typeof raw !== 'string') return 'docente';
  const normalized = raw.trim().toLowerCase();
  return ASSIGNABLE_ROLE_SET.has(normalized)
    ? (normalized as AssignableUserRole)
    : 'docente';
}

export interface OfficialCctValidationResult {
  valid: boolean;
  cct: string;
  source?: 'catalogo_fijo' | 'supervisor_escuelas' | 'pmc_projects';
  reason?: string;
}

/**
 * Valida que un CCT cumpla el formato oficial SEP (10 caracteres) y exista en una
 * fuente institucional autoritativa (`CATALOGO_PUEBLA_FIJO`, `supervisor_escuelas` activas
 * o `pmc_projects`). No confía en CCTs auto-declarados en `teachers`.
 */
export async function validateOfficialCctInCatalog(
  rawCct: unknown,
  dbClient?: DbClient
): Promise<OfficialCctValidationResult> {
  const cct = normalizeCct(rawCct);
  if (!OFFICIAL_CCT_REGEX.test(cct)) {
    return {
      valid: false,
      cct,
      reason: 'Formato de CCT inválido. Debe tener 10 caracteres oficiales SEP (ej. 21EBH0200X).',
    };
  }

  if (buscarPlantelPorCct(cct)) {
    return { valid: true, cct, source: 'catalogo_fijo' };
  }

  const db = dbClient ?? sql();

  const supervisorRows = await db`
    SELECT 1 AS found
    FROM supervisor_escuelas
    WHERE UPPER(TRIM(cct)) = ${cct}
      AND COALESCE(activa, true) = true
    LIMIT 1
  `;
  if (Array.isArray(supervisorRows) && supervisorRows.length > 0) {
    return { valid: true, cct, source: 'supervisor_escuelas' };
  }

  const pmcRows = await db`
    SELECT 1 AS found
    FROM pmc_projects
    WHERE UPPER(TRIM(school_cct)) = ${cct}
    LIMIT 1
  `;
  if (Array.isArray(pmcRows) && pmcRows.length > 0) {
    return { valid: true, cct, source: 'pmc_projects' };
  }

  return {
    valid: false,
    cct,
    reason: 'El CCT proporcionado no existe en el catálogo oficial de planteles registrados.',
  };
}

export interface ActivePrincipal {
  id: string;
  email: string;
  role: AssignableUserRole;
  isAdmin: boolean;
  cct: string;
  teacher: NonNullable<Awaited<ReturnType<typeof getTeacherByEmail>>>;
}

/**
 * Resuelve la identidad activa desde DB (SSoT) rechazando sesiones ausentes,
 * cuentas inexistentes o bloqueadas (`is_blocked = true`).
 */
export async function requireActivePrincipal(): Promise<ActivePrincipal> {
  const session = await auth();
  if (!session?.user?.email) {
    throw new AuthzError('UNAUTHORIZED', 'No autorizado');
  }

  if (session.user.is_blocked) {
    throw new AuthzError('FORBIDDEN', 'Cuenta bloqueada');
  }

  const teacher = await getTeacherByEmail(session.user.email);
  if (!teacher) {
    throw new AuthzError('NOT_FOUND', 'Docente no encontrado');
  }

  if (teacher.is_blocked) {
    throw new AuthzError('FORBIDDEN', 'Cuenta bloqueada');
  }

  const dbRole = normalizeUserRole(teacher.role);
  const adminOk = await isAdmin(session.user.email, dbRole);
  const effectiveRole: AssignableUserRole = adminOk ? 'administrador' : dbRole;

  return {
    id: String(teacher.id),
    email: session.user.email,
    role: effectiveRole,
    isAdmin: adminOk,
    cct: normalizeCct(teacher.cct),
    teacher,
  };
}

export async function guardActivePrincipal(): Promise<
  | { ok: true; principal: ActivePrincipal }
  | { ok: false; response: NextResponse }
> {
  try {
    return { ok: true, principal: await requireActivePrincipal() };
  } catch (error) {
    if (error instanceof AuthzError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: error.message, code: error.code },
          { status: error.status }
        ),
      };
    }
    throw error;
  }
}

/**
 * Devuelve el conjunto de CCTs activos asignados al supervisor en `supervisor_escuelas`.
 * Falla cerrado (propaga error de DB en lugar de conceder acceso).
 */
export async function getSupervisorAuthorizedCcts(
  supervisorId: string,
  dbClient?: DbClient
): Promise<Set<string>> {
  const db = dbClient ?? sql();
  const rows = await db`
    SELECT DISTINCT UPPER(TRIM(cct)) AS cct
    FROM supervisor_escuelas
    WHERE supervisor_id = ${supervisorId}::uuid
      AND COALESCE(activa, true) = true
      AND cct IS NOT NULL
      AND TRIM(cct) <> ''
  `;

  const authorized = new Set<string>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const normalized = normalizeCct(row?.cct);
      if (normalized) authorized.add(normalized);
    }
  }
  return authorized;
}

export type SchoolScopeResult =
  | { authorized: true; cct: string }
  | { authorized: false; status: 400 | 403; error: string };

/**
 * Valida acceso multi-tenant a un plantel (`cct`):
 * - `admin` → cualquier CCT válido no vacío.
 * - `director` → exclusivamente su propio `principal.cct`.
 * - `supervisor` → exclusivamente CCTs activos en su tabla `supervisor_escuelas`.
 * - `docente` → 403 salvo que el endpoint habilite `allowDocenteOwnCct` para su propio CCT.
 */
export async function assertSchoolScopeAccess(
  principal: ActivePrincipal,
  rawCct: string,
  options?: {
    allowDocenteOwnCct?: boolean;
    dbClient?: DbClient;
  }
): Promise<SchoolScopeResult> {
  const cleanCct = normalizeCct(rawCct);
  if (!cleanCct) {
    return {
      authorized: false,
      status: 400,
      error: 'CCT escolar requerido.',
    };
  }

  if (principal.isAdmin) {
    return { authorized: true, cct: cleanCct };
  }

  if (principal.role === 'director') {
    if (!principal.cct || cleanCct !== principal.cct) {
      return {
        authorized: false,
        status: 403,
        error: 'Acceso denegado: solo puedes consultar información de tu propio plantel.',
      };
    }
    return { authorized: true, cct: cleanCct };
  }

  if (principal.role === 'supervisor') {
    const allowedCcts = await getSupervisorAuthorizedCcts(principal.id, options?.dbClient);
    if (!allowedCcts.has(cleanCct)) {
      return {
        authorized: false,
        status: 403,
        error: 'Acceso denegado: el plantel solicitado no pertenece a tu zona escolar.',
      };
    }
    return { authorized: true, cct: cleanCct };
  }

  if (options?.allowDocenteOwnCct && principal.role === 'docente') {
    if (!principal.cct || cleanCct !== principal.cct) {
      return {
        authorized: false,
        status: 403,
        error: 'Acceso denegado: solo puedes consultar el contexto de tu propio plantel.',
      };
    }
    return { authorized: true, cct: cleanCct };
  }

  return {
    authorized: false,
    status: 403,
    error: 'Acceso no autorizado al detalle institucional.',
  };
}

export type ZoneScopeResult =
  | { authorized: true; targetSupervisorId: string }
  | { authorized: false; status: 403; error: string };

/**
 * Valida acceso multi-tenant a métricas/streams de Zona Escolar:
 * - `admin` → puede consultar cualquier `zoneId` (o `'current'` → su propio ID).
 * - `supervisor` → solo `'current'` o su propio `principal.id`; cualquier otro `zoneId` retorna 403.
 * - `director` / `docente` → 403.
 */
export function assertZoneScopeAccess(
  principal: ActivePrincipal,
  rawZoneId?: string | null
): ZoneScopeResult {
  const zoneId = (rawZoneId ?? '').trim();

  if (principal.isAdmin) {
    return {
      authorized: true,
      targetSupervisorId: !zoneId || zoneId === 'current' ? principal.id : zoneId,
    };
  }

  if (principal.role !== 'supervisor') {
    return {
      authorized: false,
      status: 403,
      error: 'Acceso reservado a Supervisores Escolares y Administradores',
    };
  }

  if (!zoneId || zoneId === 'current' || zoneId === principal.id) {
    return { authorized: true, targetSupervisorId: principal.id };
  }

  return {
    authorized: false,
    status: 403,
    error: 'Acceso denegado: no puedes consultar métricas de otra zona escolar.',
  };
}

export type TargetTeacherScopeResult =
  | { authorized: true; targetTeacherId: string }
  | { authorized: false; status: 403 | 404; error: string };

/**
 * Valida si `principal` puede operar sobre la configuración de otro `targetTeacherId`:
 * - `admin` → cualquier docente/plantel.
 * - Mismo usuario (`targetTeacherId === principal.id`) → permitido.
 * - `supervisor` → permitido únicamente si el CCT del objetivo está activo en su zona.
 * - Otros roles → 403.
 */
export async function assertTargetTeacherScopeAccess(
  principal: ActivePrincipal,
  targetTeacherId: string,
  dbClient?: DbClient
): Promise<TargetTeacherScopeResult> {
  if (principal.isAdmin || targetTeacherId === principal.id) {
    return { authorized: true, targetTeacherId };
  }

  if (principal.role === 'supervisor') {
    const db = dbClient ?? sql();
    const targetRows = await db`
      SELECT cct
      FROM teachers
      WHERE id = ${targetTeacherId}::uuid
      LIMIT 1
    `;
    if (!Array.isArray(targetRows) || targetRows.length === 0) {
      return {
        authorized: false,
        status: 404,
        error: 'Plantel objetivo no encontrado.',
      };
    }

    const targetCct = normalizeCct(targetRows[0]?.cct);
    if (!targetCct) {
      return {
        authorized: false,
        status: 403,
        error: 'El plantel objetivo no cuenta con CCT asignado dentro de tu zona escolar.',
      };
    }

    const allowedCcts = await getSupervisorAuthorizedCcts(principal.id, db);
    if (!allowedCcts.has(targetCct)) {
      return {
        authorized: false,
        status: 403,
        error: 'Acceso denegado: el plantel objetivo no pertenece a tu zona escolar.',
      };
    }

    return { authorized: true, targetTeacherId };
  }

  return {
    authorized: false,
    status: 403,
    error: 'Acceso denegado: solo puedes modificar la configuración de tu propio plantel.',
  };
}
