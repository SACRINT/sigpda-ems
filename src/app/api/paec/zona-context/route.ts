import { NextRequest, NextResponse } from 'next/server';
import { getZoneContextForSchool } from '@/lib/zone-sync-service';
import { logger } from '@/lib/logger';
import {
  assertSchoolScopeAccess,
  guardActivePrincipal,
  normalizeCct,
} from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const { searchParams } = new URL(req.url);
    const requestedCct = normalizeCct(searchParams.get('cct'));
    // M-3: Usar `principal.cct` (`teacher.cct` real, corrigiendo el inexistente `teacher.school_cct`)
    const cct = requestedCct || principal.cct;

    if (!cct) {
      return NextResponse.json(
        { error: 'CCT escolar no proporcionado ni registrado en el perfil docente.' },
        { status: 400 }
      );
    }

    // M-3: Validar que el CCT pertenezca al alcance autorizado del usuario
    const scope = await assertSchoolScopeAccess(principal, cct, {
      allowDocenteOwnCct: true,
    });
    if (!scope.authorized) {
      return NextResponse.json(
        { error: scope.error, ...(scope.code ? { code: scope.code } : {}) },
        { status: scope.status }
      );
    }

    const zoneContext = await getZoneContextForSchool(scope.cct);

    if (!zoneContext.found) {
      return NextResponse.json({
        found: false,
        message: `No se encontró Cartografía de Zona activa para el CCT ${scope.cct}.`,
      });
    }

    return NextResponse.json(zoneContext, { status: 200 });
  } catch (error) {
    logger.error('[API-PAEC-ZonaContext] Error consultando contexto de zona para PAEC:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar contexto de zona';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
