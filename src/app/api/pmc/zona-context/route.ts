import { NextRequest, NextResponse } from 'next/server';
import { HORARIOS_READ_ROLES, guardRole } from '@/lib/rbac';
import {
  buildUnauthorizedCctError,
  buildZonaContextPayload,
  loadZoneAndPmcContext,
  resolveAuthorizedCctForUser,
} from '@/lib/pmc-zone-bridge';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const guard = await guardRole(HORARIOS_READ_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher, role, isAdmin: isUserAdmin } = guard.context;

    const { searchParams } = new URL(req.url);
    const cctAuth = await resolveAuthorizedCctForUser({
      teacher: { ...(teacher as Record<string, unknown>), role },
      isUserAdmin,
      requestedCct: searchParams.get('cct'),
      unauthorizedMode: 'reject',
    });

    if (!cctAuth.authorized) {
      const err = buildUnauthorizedCctError(cctAuth);
      return NextResponse.json({ error: err.error }, { status: err.status });
    }

    const { zoneContext, pmcSummary } = await loadZoneAndPmcContext(cctAuth.cct);
    return NextResponse.json(buildZonaContextPayload(cctAuth.cct, zoneContext, pmcSummary), {
      status: 200,
    });
  } catch (error) {
    logger.error('[API-PMC-ZonaContext] Error consultando contexto de zona:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar contexto de zona';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
