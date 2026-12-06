import { sql } from '@/lib/db/client';
import { getTeacherSchoolZone } from '@/lib/db/teachers';
import { ensureWelcomeSubscription } from '@/lib/db/subscriptions';
import { NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import {
  guardActivePrincipal,
  normalizeCct,
  validateOfficialCctInCatalog,
} from '@/lib/security/tenant-authz';

function isUndefinedColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const message = (error as { message?: unknown }).message;
  return (
    code === '42703' ||
    (typeof message === 'string' && /column\s+"?cct_verified"?\s+does not exist/i.test(message))
  );
}

export async function POST(req: Request) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const body = await req.json();
    const { schoolName, municipality, city, cct, subsystem, name, schoolZone } = body ?? {};

    // Validaciones básicas (el campo `role` del cliente se ignora por diseño: C-1)
    if (!schoolName?.trim() || !municipality?.trim() || !city?.trim() || !cct?.trim() || !subsystem?.trim()) {
      return NextResponse.json(
        { error: 'Todos los campos son requeridos' },
        { status: 400 }
      );
    }

    const db = sql();
    const requestedCct = normalizeCct(cct);

    // M-1 / C-1: Separar formato oficial SEP (`valid`) de verificación contra catálogo (`verified`)
    const cctValidation = await validateOfficialCctInCatalog(requestedCct, db);
    if (!cctValidation.valid) {
      return NextResponse.json(
        { error: cctValidation.reason || 'Formato de CCT oficial SEP inválido', code: 'INVALID_CCT' },
        { status: 400 }
      );
    }

    // M-1 / C-1: Bloqueo de plantel verificado. Solo un administrador puede reasignar el CCT
    // una vez que el usuario ya tiene un CCT verificado o `school_locked = true`.
    // Si el usuario estaba en estado pendiente (`cct_verified = false`, `school_locked = false`),
    // puede corregir un error de captura hasta que su CCT quede verificado.
    const currentCct = principal.cct;
    const hasLockedOrVerifiedSchool =
      Boolean(principal.teacher.school_locked) || (Boolean(currentCct) && principal.cctVerified);
    const isChangingSchool = Boolean(currentCct) && currentCct !== requestedCct;

    if (!principal.isAdmin && hasLockedOrVerifiedSchool && isChangingSchool) {
      return NextResponse.json(
        {
          error:
            'Tu CCT/plantel ya se encuentra verificado y bloqueado. Para cambiar de plantel solicita aprobación a un administrador.',
          code: 'SCHOOL_CHANGE_REQUIRES_ADMIN',
        },
        { status: 403 }
      );
    }

    const resolvedName =
      typeof name === 'string' && name.trim()
        ? name.trim()
        : (principal.teacher.name as string) || principal.email;

    // Preservar verificación administrativa previa si el usuario conserva el mismo CCT ya verificado
    const isSameAlreadyVerified =
      Boolean(currentCct) && currentCct === requestedCct && hasLockedOrVerifiedSchool;
    const nextCctVerified = Boolean(cctValidation.verified || isSameAlreadyVerified);
    const nextSchoolLocked = Boolean(nextCctVerified || principal.teacher.school_locked);

    // C-1: `role` NO forma parte de este UPDATE; solo un administrador en `/api/admin/users` puede cambiar roles.
    // M-1: `school_locked` y `cct_verified` se fijan server-side según catálogo oficial (nunca desde cliente).
    try {
      await db`
        UPDATE teachers SET
          name = ${resolvedName},
          school_name = ${schoolName.trim()},
          municipality = ${municipality.trim()},
          city = ${city.trim()},
          cct = ${requestedCct},
          subsystem = ${subsystem.trim()},
          profile_completed = true,
          cct_verified = ${nextCctVerified},
          school_locked = ${nextSchoolLocked},
          updated_at = now()
        WHERE id = ${principal.id}::uuid
      `;
    } catch (updateError: unknown) {
      if (!isUndefinedColumnError(updateError)) throw updateError;
      // Compatibilidad temporal pre-migración SQL `2026-12-security-p1-cct-registry.sql`
      await db`
        UPDATE teachers SET
          name = ${resolvedName},
          school_name = ${schoolName.trim()},
          municipality = ${municipality.trim()},
          city = ${city.trim()},
          cct = ${requestedCct},
          subsystem = ${subsystem.trim()},
          profile_completed = true,
          school_locked = ${nextSchoolLocked},
          updated_at = now()
        WHERE id = ${principal.id}::uuid
      `;
    }

    // Zona escolar (opcional): se guarda como precarga por defecto de los wizards
    // (custom_preferences.zona/zonaEscolar). La captura por documento siempre prevalece.
    if (typeof schoolZone === 'string' && schoolZone.trim()) {
      const z = schoolZone.trim();
      await db`
        UPDATE teachers
        SET custom_preferences = COALESCE(custom_preferences, '{}'::jsonb) || jsonb_build_object('zona', ${z}, 'zonaEscolar', ${z}),
            updated_at = now()
        WHERE id = ${principal.id}::uuid
      `;
    }

    try {
      await ensureWelcomeSubscription(principal.id);
    } catch (welcomeError) {
      logger.warn('[teacher-profile] No se pudo activar la cortesía de bienvenida:', welcomeError);
    }

    return NextResponse.json({
      success: true,
      cct: requestedCct,
      cct_verified: nextCctVerified,
      school_locked: nextSchoolLocked,
      verification_status: nextCctVerified ? 'verified' : 'pending',
    });
  } catch (error: unknown) {
    logger.error('[teacher-profile] Error:', error);
    return NextResponse.json(
      { error: 'Error interno del servidor' },
      { status: 500 }
    );
  }
}

// GET: obtener datos actuales del perfil
export async function GET() {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const db = sql();
    const rows = await db`
      SELECT id, name, school_name, municipality, city, cct, subsystem,
             profile_completed, school_locked, role,
             COALESCE((to_jsonb(teachers)->>'cct_verified')::boolean, COALESCE(school_locked, false)) AS cct_verified
      FROM teachers
      WHERE id = ${principal.id}::uuid
      LIMIT 1
    `;

    if (!rows.length) {
      return NextResponse.json({ error: 'No encontrado' }, { status: 404 });
    }

    const schoolZone = await getTeacherSchoolZone(rows[0].id);

    return NextResponse.json({ ...rows[0], schoolZone });
  } catch (error: unknown) {
    logger.error('[teacher-profile] GET Error:', error);
    return NextResponse.json({ error: 'Error interno' }, { status: 500 });
  }
}
