import { NextRequest, NextResponse } from 'next/server';
import { HORARIOS_READ_ROLES, guardRole } from '@/lib/rbac';
import { getZoneContextForSchool, type SchoolZoneContextResponse } from '@/lib/zone-sync-service';
import {
  buildUnauthorizedCctError,
  buildZonaContextPayload,
  loadPmcSummary,
  resolveAuthorizedCctForUser,
  type PmcSummaryContext,
} from '@/lib/pmc-zone-bridge';
import { logger } from '@/lib/logger';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { cartografiaContextProvider } from '@/lib/cartografia/context-provider';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const guard = await guardRole(HORARIOS_READ_ROLES);
    if (!guard.ok) return guard.response;
    const { teacher, role, isAdmin: isUserAdmin } = guard.context;

    // S0: Bloquear directores con CCT aún pendiente de verificación administrativa
    const rawCctVerified = (teacher as { cct_verified?: boolean | null }).cct_verified;
    if (!isUserAdmin && role.toLowerCase() === 'director' && rawCctVerified === false) {
      return NextResponse.json(
        {
          error:
            'Tu CCT está pendiente de verificación administrativa. Un administrador debe validar tu plantel antes de consultar datos institucionales.',
          code: 'CCT_PENDING_VERIFICATION',
        },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const cctAuth = await resolveAuthorizedCctForUser({
      teacher: { ...(teacher as Record<string, unknown>), role },
      isUserAdmin,
      requestedCct: searchParams.get('cct'),
      unauthorizedMode: 'reject',
    });

    if (!cctAuth.authorized) {
      const err = buildUnauthorizedCctError(cctAuth);
      return NextResponse.json({ error: err.error }, { status: err.status });
    }

    // N1 Strangler Fig (CARTOGRAFIA_ORCHESTRATOR_V2) + PR 5.3b PMC Zone Bridge en paralelo
    const zonePromise: Promise<SchoolZoneContextResponse> = isFeatureEnabled('CARTOGRAFIA_ORCHESTRATOR_V2')
      ? cartografiaContextProvider.exportContextForPmc(cctAuth.cct)
      : getZoneContextForSchool(cctAuth.cct);

    const [zoneContext, pmcSummary] = await Promise.all([
      zonePromise.catch((): SchoolZoneContextResponse => ({ found: false })),
      loadPmcSummary(cctAuth.cct).catch((): PmcSummaryContext => ({ found: false })),
    ]);

    return NextResponse.json(buildZonaContextPayload(cctAuth.cct, zoneContext, pmcSummary), {
      status: 200,
    });
  } catch (error) {
    logger.error('[API-PMC-ZonaContext] Error consultando contexto de zona:', error);
    return NextResponse.json(
      { error: 'Error interno al consultar contexto de zona' },
      { status: 500 }
    );
  }
}
