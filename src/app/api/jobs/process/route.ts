import { NextRequest, NextResponse } from 'next/server';
import { claimNextPendingJob, claimGenerationJob, JOB_LEASE_SECONDS, type GenerationJob } from '@/lib/db';
import { processGenerationJob } from '@/lib/job-worker';
import { logger } from '@/lib/logger';
import { verifyCronBearerToken } from '@/lib/security/cron-auth';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';
// El pipeline editorial completo puede tardar 60-90 s; 60 s truncaba el worker.
// Vercel permite hasta 300 s por defecto en Hobby/Pro (fluid compute).
export const maxDuration = 300;

/**
 * Worker Trigger Endpoint (POST /api/jobs/process)
 *
 * Seguridad S1 (A9):
 * - Solo método POST (GET eliminado).
 * - Verificación fail-closed timing-safe mediante `verifyCronBearerToken` o sesión activa de administrador no bloqueado.
 * - Sin bypass por `NODE_ENV === 'test'`.
 */
export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    let isAuthorized = verifyCronBearerToken(authHeader);

    if (!isAuthorized) {
      const authGuard = await guardActivePrincipal();
      if (authGuard.ok && authGuard.principal.isAdmin) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return NextResponse.json({ error: 'No autorizado para ejecutar el worker' }, { status: 401 });
    }

    const url = new URL(request.url);
    let targetJobId = url.searchParams.get('jobId');

    if (!targetJobId) {
      try {
        const body = await request.json();
        targetJobId = body?.jobId || null;
      } catch {
        // Body vacío o no JSON, continúa a búsqueda automática
      }
    }

    let jobToProcess: GenerationJob | null = null;
    let claimedLeaseId: string | undefined = undefined;

    if (targetJobId) {
      // Reclamar atómicamente con lease antes de procesar para evitar ejecuciones concurrentes duplicadas
      const claimed = await claimGenerationJob(targetJobId, JOB_LEASE_SECONDS);
      if (!claimed || !claimed.lease_id) {
        return NextResponse.json({
          success: false,
          processed: false,
          message: 'El trabajo ya está siendo procesado por otro worker con lease activo o no se encuentra disponible.',
        }, { status: 409 });
      }
      jobToProcess = claimed;
      claimedLeaseId = claimed.lease_id;
    } else {
      jobToProcess = await claimNextPendingJob(JOB_LEASE_SECONDS);
      if (jobToProcess?.lease_id) {
        claimedLeaseId = jobToProcess.lease_id;
      }
    }

    if (!jobToProcess) {
      return NextResponse.json({
        success: true,
        processed: false,
        message: 'No hay trabajos pendientes en la cola.',
      });
    }

    logger.info(`[api/jobs/process] Iniciando procesamiento de job ${jobToProcess.id} con lease ${claimedLeaseId}...`);

    // Procesar el trabajo propagando el leaseId
    const completedJob = await processGenerationJob(jobToProcess.id, claimedLeaseId);

    return NextResponse.json({
      success: true,
      processed: true,
      jobId: jobToProcess.id,
      status: completedJob?.status || 'completed',
      wordCount: completedJob?.result?.totalWords || 0,
    });
  } catch (error: unknown) {
    logger.error('[api/jobs/process] Error al procesar trabajo:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Error procesando trabajo',
      },
      { status: 500 }
    );
  }
}
