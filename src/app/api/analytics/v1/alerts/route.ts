/**
 * src/app/api/analytics/v1/alerts/route.ts
 * Endpoint REST v1 para gestión y consulta de Alertas Pedagógicas Zonal (Fase 5)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  getActiveSupervisoryAlerts,
  triggerSupervisoryAlert,
  resolveSupervisoryAlert,
  type SupervisoryAlertInput,
} from '@/lib/analytics/alert-engine';
import { logger } from '@/lib/logger';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    if (!principal.isAdmin && principal.role !== 'supervisor' && principal.role !== 'director') {
      return NextResponse.json({ error: 'Acceso denegado: Rol de supervisión requerido' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const limit = Math.min(Number(searchParams.get('limit')) || 20, 100);

    const alerts = await getActiveSupervisoryAlerts(principal.id, { limit });
    return NextResponse.json({ alerts, count: alerts.length });
  } catch (error) {
    logger.error('[API-Analytics-Alerts] Error consultando alertas:', error);
    const message = error instanceof Error ? error.message : 'Error interno en alertas';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    if (!principal.isAdmin) {
      return NextResponse.json({ error: 'Acceso denegado: Administrador requerido' }, { status: 403 });
    }

    const body = await request.json();
    const { action, alertId, alertInput } = body as {
      action?: 'resolve' | 'trigger';
      alertId?: string;
      alertInput?: Partial<SupervisoryAlertInput>;
    };

    if (action === 'resolve' && alertId) {
      const ok = await resolveSupervisoryAlert(alertId, principal.id);
      return NextResponse.json({ success: ok, resolvedId: alertId });
    }

    if (action === 'trigger' && alertInput && alertInput.alertType) {
      const newAlert = await triggerSupervisoryAlert({
        alertType: alertInput.alertType,
        supervisorId: principal.id,
        teacherId: alertInput.teacherId,
        teacherName: alertInput.teacherName,
        schoolCct: alertInput.schoolCct,
        schoolName: alertInput.schoolName,
        planningId: alertInput.planningId,
        score: alertInput.score,
        details: alertInput.details,
      });
      return NextResponse.json({ success: Boolean(newAlert), alert: newAlert });
    }

    return NextResponse.json({ error: 'Acción no válida o alertType ausente' }, { status: 400 });
  } catch (error) {
    logger.error('[API-Analytics-Alerts] Error procesando acción de alerta:', error);
    const message = error instanceof Error ? error.message : 'Error interno en alerta';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
