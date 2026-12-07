import { NextRequest, NextResponse } from 'next/server';
import { getZoneSupervisorDashboard } from '@/lib/zone-sync-service';
import { loadPmcSummariesByCcts } from '@/lib/pmc-zone-bridge';
import { logger } from '@/lib/logger';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req?: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    if (!principal.isAdmin && principal.role !== 'supervisor') {
      return NextResponse.json(
        { error: 'Acceso reservado a Supervisores Escolares y Administradores' },
        { status: 403 }
      );
    }

    const requestedSupervisorId = req
      ? new URL(req.url).searchParams.get('supervisorId')?.trim()
      : null;

    let targetSupervisorId = principal.id;
    if (requestedSupervisorId && requestedSupervisorId !== principal.id) {
      if (!principal.isAdmin) {
        return NextResponse.json(
          { error: 'No puedes consultar el tablero de otra supervisión escolar.' },
          { status: 403 }
        );
      }
      if (!UUID_REGEX.test(requestedSupervisorId)) {
        return NextResponse.json({ error: 'supervisorId UUID inválido' }, { status: 400 });
      }
      targetSupervisorId = requestedSupervisorId;
    }

    const dashboard = await getZoneSupervisorDashboard(targetSupervisorId);
    const ccts = (dashboard.planteles || []).map((p) => p.cct).filter(Boolean);
    const pmcSummaries = await loadPmcSummariesByCcts(ccts);

    return NextResponse.json(
      {
        ...dashboard,
        pmcSummaries,
      },
      { status: 200 }
    );
  } catch (error) {
    logger.error('[API-Supervisor-Dashboard] Error generando dashboard de zona:', error);
    return NextResponse.json(
      { error: 'Error interno al generar dashboard de zona' },
      { status: 500 }
    );
  }
}
