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

    // M-1 / C-1: Validar CCT contra formato oficial SEP y fuentes autoritativas del catálogo
    const cctValidation = await validateOfficialCctInCatalog(requestedCct, db);
    if (!cctValidation.valid) {
      return NextResponse.json(
        { error: cctValidation.reason || 'CCT no válido en el catálogo oficial', code: 'INVALID_CCT' },
        { status: 400 }
      );
    }

    // M-1 / C-1: Bloqueo de plantel verificado. Solo un administrador puede reasignar el CCT
    // una vez que el usuario ya tiene un CCT verificado o `school_locked = true`.
    const currentCct = principal.cct;
    const hasLockedSchool = Boolean(principal.teacher.school_locked) || Boolean(currentCct);
    const isChangingSchool = Boolean(currentCct) && currentCct !== requestedCct;

    if (!principal.isAdmin && hasLockedSchool && isChangingSchool) {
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

    // C-1: `role` NO forma parte de este UPDATE; solo un administrador en `/api/admin/users` puede cambiar roles.
    // M-1: `school_locked` queda siempre TRUE tras registrar un CCT verificado (nunca se desbloquea desde cliente).
    await db`
      UPDATE teachers SET
        name = ${resolvedName},
        school_name = ${schoolName.trim()},
        municipality = ${municipality.trim()},
        city = ${city.trim()},
        cct = ${requestedCct},
        subsystem = ${subsystem.trim()},
        profile_completed = true,
        school_locked = true,
        updated_at = now()
      WHERE id = ${principal.id}::uuid
    `;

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

    return NextResponse.json({ success: true, cct: requestedCct, school_locked: true });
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
             profile_completed, school_locked, role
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
