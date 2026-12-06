import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getTeacherByEmail } from '@/lib/db';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  horariosOrchestrator,
  HorariosOrchestratorError,
} from '@/lib/horarios/orchestrator';
import type { DatosExportacionHorario } from '@/lib/horarios/exportador';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

/**
 * GET /api/schedules/[id]/export?format=excel|pdf&vista=GRUPO|DOCENTE
 * Exportación server-side de horarios institucionales vía HorariosOrchestrator (N1).
 * Controlado por HORARIOS_ORCHESTRATOR_V2 (default false — Strangler Fig).
 */
export async function GET(request: NextRequest, { params }: RouteContext) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Docente no encontrado' }, { status: 404 });
    }

    if (!isFeatureEnabled('HORARIOS_ORCHESTRATOR_V2')) {
      return NextResponse.json(
        {
          error:
            'Exportación server-side de horarios no habilitada en modo legacy (active HORARIOS_ORCHESTRATOR_V2).',
        },
        { status: 501 }
      );
    }

    const { id } = await params;
    const format = (request.nextUrl.searchParams.get('format') || 'pdf').toLowerCase();
    const rawVista = (request.nextUrl.searchParams.get('vista') || 'GRUPO').toUpperCase();
    const tipoVista: DatosExportacionHorario['tipoVista'] =
      rawVista === 'DOCENTE' ? 'DOCENTE' : 'GRUPO';

    if (format !== 'pdf' && format !== 'excel' && format !== 'xlsx') {
      return NextResponse.json(
        { error: 'Formato inválido. Valores permitidos: pdf, excel.' },
        { status: 400 }
      );
    }

    if (format === 'excel' || format === 'xlsx') {
      const buffer = await horariosOrchestrator.exportScheduleExcel(id, {
        teacherId: teacher.id,
        tipoVista,
      });
      const filename = `Horario_${id}_${tipoVista}.xlsx`;
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
          'Content-Length': String(buffer.byteLength),
        },
      });
    }

    const buffer = await horariosOrchestrator.exportSchedulePdf(id, {
      teacherId: teacher.id,
      tipoVista,
    });
    const filename = `Horario_Oficial_${id}_${tipoVista}.pdf`;
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'Content-Length': String(buffer.byteLength),
      },
    });
  } catch (err: unknown) {
    if (err instanceof HorariosOrchestratorError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logger.error('[API-Schedules-Export] Error exportando horario:', err);
    const message = err instanceof Error ? err.message : 'Error interno al exportar el horario';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
