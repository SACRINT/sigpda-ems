import { NextRequest, NextResponse } from 'next/server';
import { DIRECTIVO_ROLES, guardRole } from '@/lib/rbac';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { pmcOrchestrator, PmcOrchestratorError } from '@/lib/pmc/orchestrator';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/pmc/[id]/import-paec
 * Importa y fusiona el diagnóstico territorial de un proyecto PAEC hacia el PMC destino.
 * Controlado por la feature flag PMC_ORCHESTRATOR_V2 (default false — Strangler Fig).
 */
export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    const guard = await guardRole(DIRECTIVO_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher } = guard.context;

    if (!isFeatureEnabled('PMC_ORCHESTRATOR_V2')) {
      return NextResponse.json(
        {
          error:
            'Importación directa PAEC → PMC en servidor no habilitada en modo legacy (active PMC_ORCHESTRATOR_V2).',
        },
        { status: 501 }
      );
    }

    const { id: pmcProjectId } = await params;
    const body = (await request.json().catch(() => ({}))) as {
      paecId?: string;
      existingDiagnostic?: string;
    };

    if (!body.paecId || typeof body.paecId !== 'string' || !body.paecId.trim()) {
      return NextResponse.json({ error: 'El campo paecId es obligatorio.' }, { status: 400 });
    }

    const result = await pmcOrchestrator.importPaec(body.paecId.trim(), {
      teacherId: teacher.id,
      pmcProjectId,
      existingDiagnostic: body.existingDiagnostic,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof PmcOrchestratorError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logger.error('[API-PMC-ImportPaec] Error importando contexto PAEC:', err);
    const message = err instanceof Error ? err.message : 'Error interno al importar PAEC';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
