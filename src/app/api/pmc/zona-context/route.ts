import { NextRequest, NextResponse } from 'next/server';
import { DIRECTIVO_ROLES, guardRole } from '@/lib/rbac';
import {
  buildZonaContextPayload,
  loadZoneAndPmcContext,
  resolveEffectiveCct,
} from '@/lib/pmc-zone-bridge';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const guard = await guardRole(DIRECTIVO_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher } = guard.context;

    const { searchParams } = new URL(req.url);
    const cct = resolveEffectiveCct(
      searchParams.get('cct'),
      teacher as Record<string, unknown>
    );

    if (!cct) {
      return NextResponse.json(
        { error: 'CCT escolar no proporcionado ni registrado en el perfil docente.' },
        { status: 400 }
      );
    }

    const { zoneContext, pmcSummary } = await loadZoneAndPmcContext(cct);
    return NextResponse.json(buildZonaContextPayload(cct, zoneContext, pmcSummary), {
      status: 200,
    });
  } catch (error) {
    logger.error('[API-PMC-ZonaContext] Error consultando contexto de zona:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar contexto de zona';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
