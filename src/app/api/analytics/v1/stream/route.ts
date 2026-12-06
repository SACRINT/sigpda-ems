/**
 * src/app/api/analytics/v1/stream/route.ts
 * Streaming Server-Sent Events (SSE) nativo para actualización en tiempo real (Fase 5)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 */

import { NextRequest } from 'next/server';
import { getZoneAnalytics } from '@/lib/analytics/aggregations';
import { getActiveSupervisoryAlerts } from '@/lib/analytics/alert-engine';
import { logger } from '@/lib/logger';
import {
  assertZoneScopeAccess,
  guardActivePrincipal,
} from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALERTS_CACHE_TTL_MS = 60_000;
const alertsCache = new Map<string, { data: unknown; expires: number }>();

async function getCachedAlerts(supervisorId: string) {
  const now = Date.now();
  const cached = alertsCache.get(supervisorId);
  if (cached && cached.expires > now) {
    return cached.data;
  }
  const alerts = await getActiveSupervisoryAlerts(supervisorId, { limit: 10 });
  alertsCache.set(supervisorId, { data: alerts, expires: now + ALERTS_CACHE_TTL_MS });
  return alerts;
}

export async function GET(request: NextRequest) {
  let heartbeatTimer: NodeJS.Timeout | null = null;

  const clearTimers = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  try {
    // B-2 / A-1: Identidad, rol y estado de bloqueo resueltos desde DB (no desde claims obsoletos del JWT)
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const { searchParams } = new URL(request.url);
    const requestedZoneId = searchParams.get('zoneId');
    const zoneScope = assertZoneScopeAccess(principal, requestedZoneId || 'current');
    if (!zoneScope.authorized) {
      return new Response(JSON.stringify({ error: zoneScope.error }), {
        status: zoneScope.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const supervisorId = zoneScope.targetSupervisorId;
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        const initialData = JSON.stringify({
          type: 'connected',
          timestamp: new Date().toISOString(),
          supervisorId,
        });
        controller.enqueue(encoder.encode(`event: connected\ndata: ${initialData}\n\n`));

        try {
          const [zoneMetric, alerts] = await Promise.all([
            getZoneAnalytics(supervisorId),
            getCachedAlerts(supervisorId),
          ]);

          const payload = JSON.stringify({
            zone: zoneMetric,
            alerts,
            timestamp: new Date().toISOString(),
          });
          controller.enqueue(encoder.encode(`event: metrics_update\ndata: ${payload}\n\n`));
        } catch (initErr) {
          logger.warn('[SSE-Stream] Advertencia al emitir métricas iniciales:', initErr);
        }

        heartbeatTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));
          } catch {
            clearTimers();
          }
        }, 15000);
      },

      cancel() {
        clearTimers();
      },
    });

    request.signal.addEventListener('abort', () => {
      clearTimers();
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      },
    });
  } catch (error) {
    clearTimers();
    logger.error('[API-Analytics-Stream] Error iniciando stream SSE:', error);
    return new Response(JSON.stringify({ error: 'Error interno en stream analítico' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
