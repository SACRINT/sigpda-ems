import { NextRequest, NextResponse } from 'next/server';
import { guardActiveScheduleTeacher } from '@/lib/horarios/route-auth';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  horariosOrchestrator,
  HorariosOrchestratorError,
  type GenerateFullScheduleInput,
} from '@/lib/horarios/orchestrator';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * POST /api/schedules/generate
 * Genera una plantilla integral de horarios escolares mediante el solver CSP híbrido
 * del HorariosOrchestrator (Nivel 1). Controlado por HORARIOS_ORCHESTRATOR_V2 (default false).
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
            'Generación server-side de horarios no habilitada en modo legacy (active HORARIOS_ORCHESTRATOR_V2).',
        },
        { status: 501 }
      );
    }

    const body = (await request.json().catch(() => null)) as Partial<GenerateFullScheduleInput> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Cuerpo JSON inválido' }, { status: 400 });
    }

    const result = await horariosOrchestrator.generateFullSchedule({
      ...(body as GenerateFullScheduleInput),
      teacherId: teacher.id,
      schoolName: body.schoolName || teacher.school_name || 'Plantel Oficial',
      cct: body.cct || teacher.cct || 'SIN CCT',
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof HorariosOrchestratorError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logger.error('[API-Schedules-Generate] Error generando horario:', err);
    const message = err instanceof Error ? err.message : 'Error interno al generar el horario';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
