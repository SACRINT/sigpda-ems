import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getTeacherByEmail } from '@/lib/db';
import { isAdmin } from '@/lib/admin-unified';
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
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Usuario no encontrado' }, { status: 404 });
    }

    const isUserAdmin = await isAdmin(session.user.email, teacher.role);
    const { searchParams } = new URL(req.url);
    const cctAuth = await resolveAuthorizedCctForUser({
      teacher: teacher as Record<string, unknown>,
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
    logger.error('[API-PAEC-ZonaContext] Error consultando contexto de zona para PAEC:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar contexto de zona';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
