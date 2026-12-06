import { NextRequest, NextResponse } from 'next/server';
import { getTeacherByEmail, sql } from '@/lib/db';
import { adminForbidden, adminUnauthorized, requireAdmin } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import {
  guardActivePrincipal,
  isOfficialCctFormat,
  normalizeCct,
} from '@/lib/security/tenant-authz';
import {
  recordSecurityAuditEvent,
  type SecurityAuditChange,
} from '@/lib/security/audit-log';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── GET: listar escuelas asignadas a la zona del supervisor (o de un supervisorId si es admin) ──
export async function GET(req?: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    if (!principal.isAdmin && principal.role !== 'supervisor') {
      return NextResponse.json(
        { error: 'Solo los supervisores y administradores pueden consultar escuelas de zona.' },
        { status: 403 }
      );
    }

    const requestedSupervisorId = req ? new URL(req.url).searchParams.get('supervisorId')?.trim() : null;
    let targetSupervisorId = principal.id;

    if (requestedSupervisorId && requestedSupervisorId !== principal.id) {
      if (!principal.isAdmin) {
        return NextResponse.json(
          { error: 'No puedes consultar las escuelas asignadas a otra supervisión.' },
          { status: 403 }
        );
      }
      if (!UUID_REGEX.test(requestedSupervisorId)) {
        return NextResponse.json({ error: 'supervisorId inválido' }, { status: 400 });
      }
      targetSupervisorId = requestedSupervisorId;
    }

    const escuelas = await sql()`
      SELECT id, nombre, cct, municipio, subsistema,
             director_nombre, director_email,
             pmc_data, paec_data, activa, created_at
      FROM supervisor_escuelas
      WHERE supervisor_id = ${targetSupervisorId}::uuid
      ORDER BY nombre
    `;

    return NextResponse.json({ escuelas });
  } catch (err: unknown) {
    logger.error('[supervisor-escuelas GET]', err);
    return NextResponse.json({ error: 'Error interno' }, { status: 500 });
  }
}

// ── POST: asignar nueva escuela/CCT a una zona (EXCLUSIVO ADMINISTRADOR — evita auto-expansión) ──
export async function POST(req: Request) {
  try {
    const adminEmail = await requireAdmin();
    const body = await req.json();
    const {
      supervisorId: rawSupervisorId,
      nombre,
      cct,
      municipio,
      subsistema,
      directorNombre,
      directorEmail,
    } = body ?? {};

    if (!nombre?.trim() || !cct?.trim()) {
      return NextResponse.json({ error: 'Nombre y CCT son requeridos' }, { status: 400 });
    }

    const cleanCct = normalizeCct(cct);
    if (!isOfficialCctFormat(cleanCct)) {
      return NextResponse.json(
        { error: 'CCT inválido. Debe tener 10 caracteres oficiales SEP (ej. 21EBH0200X).', code: 'INVALID_CCT' },
        { status: 400 }
      );
    }

    let targetSupervisorId: string | null = null;
    if (typeof rawSupervisorId === 'string' && rawSupervisorId.trim()) {
      if (!UUID_REGEX.test(rawSupervisorId.trim())) {
        return NextResponse.json({ error: 'supervisorId UUID inválido' }, { status: 400 });
      }
      targetSupervisorId = rawSupervisorId.trim();
    } else {
      const adminTeacher = await getTeacherByEmail(adminEmail);
      targetSupervisorId = adminTeacher?.id ? String(adminTeacher.id) : null;
    }

    if (!targetSupervisorId) {
      return NextResponse.json(
        { error: 'Debe especificarse un supervisorId válido para asignar el plantel.' },
        { status: 400 }
      );
    }

    const db = sql();
    const result = await db`
      INSERT INTO supervisor_escuelas
        (supervisor_id, nombre, cct, municipio, subsistema, director_nombre, director_email)
      VALUES
        (${targetSupervisorId}::uuid, ${nombre.trim()}, ${cleanCct},
         ${(municipio || '').trim() || null},
         ${(subsistema || 'BGE').trim()},
         ${(directorNombre || '').trim() || null},
         ${(directorEmail || '').trim() || null})
      ON CONFLICT (supervisor_id, cct) DO NOTHING
      RETURNING id
    `;

    if (!Array.isArray(result) || result.length === 0) {
      return NextResponse.json({ error: 'Ya existe una escuela con ese CCT en esta zona' }, { status: 409 });
    }

    await recordSecurityAuditEvent(
      {
        actorEmail: adminEmail,
        action: 'ADMIN_ZONE_SCHOOL_ASSIGN',
        targetTeacherId: targetSupervisorId,
        targetEmail: null,
        changes: [{ field: 'supervisor_escuelas.cct', previous: null, next: cleanCct }],
      },
      db
    );

    return NextResponse.json({ success: true, id: result[0].id, cct: cleanCct });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('[supervisor-escuelas POST]', err);
    return NextResponse.json({ error: 'Error interno' }, { status: 500 });
  }
}

// ── PUT: editar escuela (supervisor solo metadata no-privilegiada; CCT y activa exclusivos de admin) ──
export async function PUT(req: Request) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    if (!principal.isAdmin && principal.role !== 'supervisor') {
      return NextResponse.json({ error: 'No autorizado' }, { status: 403 });
    }

    const body = await req.json();
    const { id, nombre, cct, municipio, subsistema, directorNombre, directorEmail, activa } = body ?? {};
    if (typeof id !== 'string' || !UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'ID UUID requerido' }, { status: 400 });
    }

    const db = sql();

    if (principal.isAdmin) {
      const existingRows = await db`
        SELECT id, supervisor_id, cct, COALESCE(activa, true) AS activa
        FROM supervisor_escuelas
        WHERE id = ${id}::uuid
        LIMIT 1
      `;
      if (!Array.isArray(existingRows) || existingRows.length === 0) {
        return NextResponse.json({ error: 'Escuela no encontrada' }, { status: 404 });
      }
      const existing = existingRows[0];
      const nextCct = cct !== undefined ? normalizeCct(cct) : normalizeCct(existing.cct);
      if (!isOfficialCctFormat(nextCct)) {
        return NextResponse.json(
          { error: 'CCT inválido. Debe tener 10 caracteres oficiales SEP.', code: 'INVALID_CCT' },
          { status: 400 }
        );
      }
      const nextActiva = activa !== undefined ? Boolean(activa) : Boolean(existing.activa);

      await db`
        UPDATE supervisor_escuelas SET
          nombre          = COALESCE(${nombre?.trim() || null}, nombre),
          cct             = ${nextCct},
          municipio       = ${(municipio || '').trim() || null},
          subsistema      = ${(subsistema || 'BGE').trim()},
          director_nombre = ${(directorNombre || '').trim() || null},
          director_email  = ${(directorEmail || '').trim() || null},
          activa          = ${nextActiva},
          updated_at      = now()
        WHERE id = ${id}::uuid
      `;

      const changes: SecurityAuditChange[] = [];
      if (nextCct !== normalizeCct(existing.cct)) {
        changes.push({ field: 'supervisor_escuelas.cct', previous: String(existing.cct || ''), next: nextCct });
      }
      if (nextActiva !== Boolean(existing.activa)) {
        changes.push({ field: 'supervisor_escuelas.activa', previous: Boolean(existing.activa), next: nextActiva });
      }
      if (changes.length > 0) {
        await recordSecurityAuditEvent(
          {
            actorEmail: principal.email,
            action: 'ADMIN_ZONE_SCHOOL_UPDATE',
            targetTeacherId: String(existing.supervisor_id),
            targetEmail: null,
            changes,
          },
          db
        );
      }

      return NextResponse.json({ success: true });
    }

    // Supervisor no-admin: prohibido cambiar CCT o reactivar/desactivar escuelas de zona
    const existingRows = await db`
      SELECT id, cct, COALESCE(activa, true) AS activa
      FROM supervisor_escuelas
      WHERE id = ${id}::uuid
        AND supervisor_id = ${principal.id}::uuid
      LIMIT 1
    `;
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      return NextResponse.json({ error: 'Escuela no encontrada en tu zona asignada' }, { status: 404 });
    }

    const existing = existingRows[0];
    const existingCct = normalizeCct(existing.cct);

    if (cct !== undefined && normalizeCct(cct) !== existingCct) {
      return NextResponse.json(
        {
          error: 'Solo un administrador puede asignar o modificar el CCT de un plantel en tu zona.',
          code: 'ADMIN_REQUIRED_FOR_CCT_CHANGE',
        },
        { status: 403 }
      );
    }

    if (activa !== undefined && Boolean(activa) !== Boolean(existing.activa)) {
      return NextResponse.json(
        {
          error: 'Solo un administrador puede activar o dar de baja planteles de tu zona.',
          code: 'ADMIN_REQUIRED_FOR_STATUS_CHANGE',
        },
        { status: 403 }
      );
    }

    // Actualización restringida únicamente a metadatos operativos no-privilegiados
    await db`
      UPDATE supervisor_escuelas SET
        nombre          = COALESCE(${nombre?.trim() || null}, nombre),
        municipio       = ${(municipio || '').trim() || null},
        subsistema      = ${(subsistema || 'BGE').trim()},
        director_nombre = ${(directorNombre || '').trim() || null},
        director_email  = ${(directorEmail || '').trim() || null},
        updated_at      = now()
      WHERE id = ${id}::uuid
        AND supervisor_id = ${principal.id}::uuid
        AND COALESCE(activa, true) = true
    `;

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    logger.error('[supervisor-escuelas PUT]', err);
    return NextResponse.json({ error: 'Error interno' }, { status: 500 });
  }
}

// ── DELETE: quitar escuela de una zona (EXCLUSIVO ADMINISTRADOR) ─────────────
export async function DELETE(req: Request) {
  try {
    const adminEmail = await requireAdmin();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id')?.trim();
    if (!id || !UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'ID UUID requerido' }, { status: 400 });
    }

    const db = sql();
    const removed = await db`
      DELETE FROM supervisor_escuelas
      WHERE id = ${id}::uuid
      RETURNING id, supervisor_id, cct
    `;

    if (!Array.isArray(removed) || removed.length === 0) {
      return NextResponse.json({ error: 'Escuela no encontrada' }, { status: 404 });
    }

    await recordSecurityAuditEvent(
      {
        actorEmail: adminEmail,
        action: 'ADMIN_ZONE_SCHOOL_REMOVE',
        targetTeacherId: String(removed[0].supervisor_id),
        targetEmail: null,
        changes: [{ field: 'supervisor_escuelas.cct', previous: String(removed[0].cct || ''), next: null }],
      },
      db
    );

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('[supervisor-escuelas DELETE]', err);
    return NextResponse.json({ error: 'Error interno' }, { status: 500 });
  }
}
