import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getTeacherByEmail, getPaecProjectById } from '@/lib/db';
import { logger } from '@/lib/logger';
import { extractIdempotencyKey, checkIdempotencyKey, createIdempotencyKey } from '@/lib/idempotency';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { paecOrchestrator, PaecOrchestratorError } from '@/lib/paec/orchestrator';
import { executePaecStepGeneration } from '@/lib/paec/step-executor';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Docente no encontrado' }, { status: 404 });
    }

    const { id } = await params;
    const project = await getPaecProjectById(id, teacher.id);
    if (!project) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    const body = await request.json();
    const { step, allowPartialGeneration } = body as {
      step: number;
      allowPartialGeneration?: boolean;
    };

    if (!step || step < 1 || step > 9) {
      return NextResponse.json(
        { error: 'Número de paso no válido (debe ser de 1 a 9)' },
        { status: 400 }
      );
    }

    // Mejora #24: Verificación de Idempotencia y Deduplicación
    const idempotencyKey = extractIdempotencyKey(request);
    const cachedResult = await checkIdempotencyKey(
      idempotencyKey,
      teacher.id,
      `/api/paec/${id}/generate-step?step=${step}`
    );
    if (cachedResult) {
      return NextResponse.json(cachedResult, {
        headers: { 'X-Idempotency-Hit': 'true' },
      });
    }

    // Strangler Fig: delegación a PaecOrchestrator V2 cuando la bandera está activa
    if (isFeatureEnabled('PAEC_ORCHESTRATOR_V2')) {
      try {
        const payload = await paecOrchestrator.generateProject({
          projectId: id,
          teacherId: teacher.id,
          teacherEmail: session.user.email,
          step,
          allowPartialGeneration,
          project: project as unknown as Record<string, unknown>,
        });

        if (idempotencyKey && !payload.needsInput) {
          await createIdempotencyKey(
            idempotencyKey,
            teacher.id,
            `/api/paec/${id}/generate-step?step=${step}`,
            payload
          );
        }
        return NextResponse.json(payload);
      } catch (orchErr) {
        if (orchErr instanceof PaecOrchestratorError) {
          const details = (orchErr as PaecOrchestratorError & { details?: Record<string, unknown> }).details;
          return NextResponse.json(details ?? { error: orchErr.message }, { status: orchErr.status });
        }
        throw orchErr;
      }
    }

    // Camino legacy por defecto (comparte el motor único executePaecStepGeneration)
    const result = await executePaecStepGeneration({
      projectId: id,
      teacherId: teacher.id,
      teacherEmail: session.user.email,
      step,
      allowPartialGeneration,
      project: project as unknown as Record<string, unknown>,
    });

    if (!result.ok) {
      return NextResponse.json(result.body, { status: result.status });
    }

    if (idempotencyKey && !result.needsInput) {
      await createIdempotencyKey(
        idempotencyKey,
        teacher.id,
        `/api/paec/${id}/generate-step?step=${step}`,
        result.payload
      );
    }

    return NextResponse.json(result.payload);
  } catch (error) {
    logger.error('PAEC Generation step error:', error);
    const message = error instanceof Error ? error.message : 'Error desconocido';
    return NextResponse.json({ error: message || 'Error al generar el paso' }, { status: 500 });
  }
}
