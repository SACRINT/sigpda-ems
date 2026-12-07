import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { DIRECTIVO_ROLES, guardRole } from '@/lib/rbac';
import { logger } from '@/lib/logger';
import { getSubscriptionStatus } from '@/lib/subscription-gate';
import { extractIdempotencyKey, checkIdempotencyKey, createIdempotencyKey } from '@/lib/idempotency';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { pmcOrchestrator, PmcOrchestratorError } from '@/lib/pmc/orchestrator';
import { executePmcStepGeneration, type PmcStepType } from '@/lib/pmc/step-generator';
import { enforceRateLimit } from '@/lib/security/rate-limiter';

export const runtime = 'nodejs';
export const maxDuration = 120;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    const guard = await guardRole(DIRECTIVO_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher } = guard.context;

    const rateLimited = await enforceRateLimit(request, 'ai_generation', {
      userIdentifier: teacher.id,
    });
    if (rateLimited) return rateLimited;

    // PASO 1 — Gate de suscripción institucional en PMC
    const subStatus = await getSubscriptionStatus(teacher.id, teacher.email);
    if (!subStatus.hasActiveSubscription && !subStatus.isAdmin) {
      return NextResponse.json(
        {
          error:
            'Se requiere una suscripción activa o institucional para generar componentes del Plan de Mejora Continua (PMC) con IA.',
        },
        { status: 403 }
      );
    }

    const { id } = await params;
    const db = sql();

    const [project] = await db`
      SELECT *
      FROM pmc_projects
      WHERE id = ${id}
        AND teacher_id = ${teacher.id}
    `;

    if (!project) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    const body = (await request.json()) as { step?: string };
    const step = body.step as PmcStepType | undefined;

    if (!step || !['normativa', 'diagnostico', 'plan_accion'].includes(step)) {
      return NextResponse.json(
        { error: "El paso debe ser 'normativa', 'diagnostico' o 'plan_accion'" },
        { status: 400 }
      );
    }

    // Mejora #24: Verificación de Idempotencia y Deduplicación
    const idempotencyKey = extractIdempotencyKey(request);
    const cachedResult = await checkIdempotencyKey(
      idempotencyKey,
      teacher.id,
      `/api/pmc/${id}/generate-step?step=${step}`
    );
    if (cachedResult) {
      return NextResponse.json(cachedResult, {
        headers: { 'X-Idempotency-Hit': 'true' },
      });
    }

    // Strangler Fig: delegación a PmcOrchestrator V2 cuando la bandera está activa
    if (isFeatureEnabled('PMC_ORCHESTRATOR_V2')) {
      try {
        const orchResult = await pmcOrchestrator.generate(id, step, {
          teacherId: teacher.id,
          teacherEmail: teacher.email,
          isAdmin: subStatus.isAdmin,
          project: project as Record<string, unknown>,
        });

        const responsePayload: Record<string, unknown> = {
          success: true,
          step,
          ...(orchResult.data !== undefined ? { data: orchResult.data } : {}),
          ...(orchResult.diagnostico_generado !== undefined
            ? { diagnostico_generado: orchResult.diagnostico_generado }
            : {}),
          ...(orchResult.plan_accion !== undefined ? { plan_accion: orchResult.plan_accion } : {}),
          ...(orchResult.quality_audit !== undefined ? { quality_audit: orchResult.quality_audit } : {}),
          ...(orchResult.warning !== undefined ? { warning: orchResult.warning } : {}),
          project: orchResult.project,
        };

        if (idempotencyKey) {
          await createIdempotencyKey(
            idempotencyKey,
            teacher.id,
            `/api/pmc/${id}/generate-step?step=${step}`,
            responsePayload
          );
        }
        return NextResponse.json(responsePayload);
      } catch (orchErr) {
        if (orchErr instanceof PmcOrchestratorError) {
          const details = (orchErr as PmcOrchestratorError & { details?: Record<string, unknown> }).details;
          return NextResponse.json(details ?? { error: orchErr.message }, { status: orchErr.status });
        }
        throw orchErr;
      }
    }

    // Camino legacy por defecto (comparte el motor único executePmcStepGeneration)
    const result = await executePmcStepGeneration({
      projectId: id,
      step,
      teacherId: teacher.id,
      teacherEmail: teacher.email,
      isAdmin: subStatus.isAdmin,
      project: project as Record<string, unknown>,
    });

    if (!result.ok) {
      return NextResponse.json(result.body, { status: result.status });
    }

    if (idempotencyKey) {
      await createIdempotencyKey(
        idempotencyKey,
        teacher.id,
        `/api/pmc/${id}/generate-step?step=${step}`,
        result.payload
      );
    }
    return NextResponse.json(result.payload);
  } catch (error) {
    logger.error('PMC generate-step error:', { error });
    const message = error instanceof Error ? error.message : 'Error desconocido';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
