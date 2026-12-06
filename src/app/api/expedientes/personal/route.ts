import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  assertSchoolScopeAccess,
  getSupervisorAuthorizedCcts,
  guardActivePrincipal,
  normalizeCct,
} from '@/lib/security/tenant-authz';

const CARGO_MAP: Record<string, string> = {
  director: 'DIRECTOR',
  administrador: 'ADMINISTRATIVO',
  admin: 'ADMINISTRATIVO',
  supervisor: 'SUPERVISOR',
  docente: 'DOCENTE',
};

export async function GET(req: NextRequest) {
  try {
    // C-4 / A-1: Exige sesión activa en DB (rechaza cuentas bloqueadas) y rol directivo/supervisión/admin
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const isInstitutionalRole =
      principal.isAdmin ||
      principal.role === 'director' ||
      principal.role === 'supervisor';

    if (!isInstitutionalRole) {
      return NextResponse.json(
        { error: 'Acceso denegado: solo directivos, supervisores y administradores pueden consultar el directorio.' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const requestedEscuelaId = normalizeCct(searchParams.get('escuelaId'));
    const db = sql();

    let rows: Array<Record<string, unknown>> = [];

    if (requestedEscuelaId) {
      // C-4: Validar siempre `?escuelaId` contra el alcance real del usuario
      const scope = await assertSchoolScopeAccess(principal, requestedEscuelaId, { dbClient: db });
      if (!scope.authorized) {
        return NextResponse.json(
          { error: scope.error, ...(scope.code ? { code: scope.code } : {}) },
          { status: scope.status }
        );
      }

      // Nunca seleccionar ni exponer `email` innecesariamente (minimización de PII)
      rows = await db`
        SELECT id::text, name AS nombre, role AS cargo
        FROM teachers
        WHERE UPPER(TRIM(COALESCE(cct, ''))) = ${scope.cct}
        ORDER BY name ASC
      `;
    } else if (principal.isAdmin) {
      rows = await db`
        SELECT id::text, name AS nombre, role AS cargo
        FROM teachers
        ORDER BY name ASC
      `;
    } else if (principal.role === 'director') {
      if (!principal.cct) {
        return NextResponse.json(
          { error: 'Tu perfil de director no tiene un CCT verificado asignado.' },
          { status: 403 }
        );
      }
      if (!principal.cctVerified) {
        return NextResponse.json(
          {
            error:
              'Tu CCT está pendiente de verificación administrativa. Un administrador debe validar tu plantel antes de consultar el directorio.',
            code: 'CCT_PENDING_VERIFICATION',
          },
          { status: 403 }
        );
      }

      rows = await db`
        SELECT id::text, name AS nombre, role AS cargo
        FROM teachers
        WHERE UPPER(TRIM(COALESCE(cct, ''))) = ${principal.cct}
        ORDER BY name ASC
      `;
    } else if (principal.role === 'supervisor') {
      const authorizedCcts = Array.from(await getSupervisorAuthorizedCcts(principal.id, db));
      if (authorizedCcts.length === 0) {
        return NextResponse.json({ personal: [] });
      }

      rows = await db`
        SELECT id::text, name AS nombre, role AS cargo
        FROM teachers
        WHERE UPPER(TRIM(COALESCE(cct, ''))) = ANY(${authorizedCcts}::text[])
        ORDER BY name ASC
      `;
    }

    const personal = rows.map((t) => {
      const parts = String(t.nombre || '').trim().split(/\s+/).filter(Boolean);
      const nombre = parts[0] || '';
      const apellidoPaterno = parts.slice(1).join(' ') || '';

      return {
        id: String(t.id),
        nombre,
        apellidoPaterno,
        apellidoMaterno: '',
        cargo: CARGO_MAP[String(t.cargo || '').toLowerCase()] || 'DOCENTE',
        horasOficiales: 20,
        horasAsignadas: 20,
      };
    });

    return NextResponse.json({ personal });
  } catch (error: unknown) {
    logger.error('[api/expedientes/personal] Error:', error);
    return NextResponse.json({ error: 'Error interno al consultar personal.' }, { status: 500 });
  }
}
