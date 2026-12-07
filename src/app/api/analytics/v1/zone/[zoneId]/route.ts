/**
 * src/app/api/analytics/v1/zone/[zoneId]/route.ts
 * Endpoint REST v1 para métricas agregadas de Zona Escolar (Fase 5)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 */

import { NextRequest, NextResponse } from 'next/server';
import { getZoneAnalytics, getZoneTrendData } from '@/lib/analytics/aggregations';
import { logger } from '@/lib/logger';
import {
  assertZoneScopeAccess,
  guardActivePrincipal,
} from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ zoneId: string }> }
) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const { zoneId } = await params;

    // C-3: Un supervisor solo puede consultar su propia zona ('current' o su propio ID).
    // Cualquier otro `zoneId` retorna 403 salvo para administradores.
    const zoneScope = assertZoneScopeAccess(principal, zoneId);
    if (!zoneScope.authorized) {
      return NextResponse.json({ error: zoneScope.error }, { status: zoneScope.status });
    }

    const { searchParams } = new URL(request.url);
    const days = Math.min(365, Math.max(1, parseInt(searchParams.get('days') || '30', 10) || 30));

    const [zoneData, trends] = await Promise.all([
      getZoneAnalytics(zoneScope.targetSupervisorId),
      getZoneTrendData(zoneScope.targetSupervisorId, days),
    ]);

    return NextResponse.json(
      {
        zone: zoneData,
        trends,
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
        },
      }
    );
  } catch (error) {
    logger.error('[API-Analytics-Zone] Error obteniendo analítica de zona:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar analítica de zona';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
