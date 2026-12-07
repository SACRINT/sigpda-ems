import { NextRequest, NextResponse } from 'next/server';
import { guardActiveScheduleTeacher } from '@/lib/horarios/route-auth';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  horariosOrchestrator,
  HorariosOrchestratorError,
  type ValidateTeacherAvailabilityInput,
} from '@/lib/horarios/orchestrator';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

/**
 * POST /api/schedules/validate
 * Valida disponibilidad docente, empalmes y capacidad horaria mediante HorariosOrchestrator (N1).
 * Controlado por HORARIOS_ORCHESTRATOR_V2 (default false).
 */
export async function POST(request: NextRequest) {
  try {
    const guard = await guardActiveScheduleTeacher();
    if (!guard.ok) return guard.response;
    const { teacher } = guard;

    if (!isFeatureEnabled('HORARIOS_ORCHESTRATOR_V2')) {
      return NextResponse.json(
        {
          error:
            'Validación server-side de disponibilidad horaria no habilitada en modo legacy (active HORARIOS_ORCHESTRATOR_V2).',
        },
        { status: 501 }
      );
    }

    const body = (await request.json().catch(() => null)) as ValidateTeacherAvailabilityInput | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Cuerpo JSON inválido' }, { status: 400 });
    }

    const result = await horariosOrchestrator.validateTeacherAvailability({
      ...body,
      teacherId: teacher.id,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof HorariosOrchestratorError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logger.error('[API-Schedules-Validate] Error validando disponibilidad:', err);
    const message = err instanceof Error ? err.message : 'Error interno al validar disponibilidad';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
