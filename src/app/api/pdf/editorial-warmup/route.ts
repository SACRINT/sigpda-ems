/**
 * route.ts — Precalentamiento ligero del Worker Editorial en Render
 * SIGPDA-EMS · Fase 4 (PR 4.1) y DocumentRenderPort
 *
 * Ruta: GET /api/pdf/editorial-warmup
 *
 * En el plan gratuito de Render el contenedor se duerme tras 15 min de inactividad
 * (~50 s de cold-start). Llamar este endpoint ligero en segundo plano cuando el docente
 * abre la vista de exportación (Planeaciones, PAEC, PMC o PIPS) despierta el contenedor
 * antes de presionar "Descargar PDF", evitando timeouts en Vercel.
 */

import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { resolveRequestedDocumentEngine } from '@/lib/document-render/rollout';
import { featureFlags } from '@/lib/platform/feature-flags';
import {
  fetchEditorialWorkerTemplateVersion,
  isRemoteEditorialWorkerConfigured,
} from '@/lib/editorial/worker-client';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.email) {
    return NextResponse.json({ ok: false, error: 'No autorizado' }, { status: 401 });
  }

  const workerConfigured = isRemoteEditorialWorkerConfigured();
  const v2Enabled = featureFlags.isEnabled('PUBLISHING_ENGINE_V2');
  const unifiedEnabled = resolveRequestedDocumentEngine(request) !== 'legacy';
  const forceWarmup = request.nextUrl.searchParams.get('force') === '1';

  if (!workerConfigured || (!v2Enabled && !unifiedEnabled && !forceWarmup)) {
    return NextResponse.json({
      ok: true,
      warmed: false,
      reason: !workerConfigured ? 'worker_not_configured' : 'engines_disabled',
    });
  }

  const templateVersion = await fetchEditorialWorkerTemplateVersion(55_000);
  return NextResponse.json({
    ok: true,
    warmed: Boolean(templateVersion),
    templateVersion: templateVersion ?? null,
  });
}
