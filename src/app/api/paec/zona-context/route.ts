import { NextRequest, NextResponse } from 'next/server';
import {
  buildZonaContextPayload,
  loadZoneAndPmcContext,
} from '@/lib/pmc-zone-bridge';
import { logger } from '@/lib/logger';
import {
  assertSchoolScopeAccess,
  guardActivePrincipal,
  normalizeCct,
} from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const { searchParams } = new URL(req.url);
    const requestedCct = normalizeCct(searchParams.get('cct'));
    const cct = requestedCct || principal.cct;

    // M-3 + S0: Validar alcance multi-tenant y estado cct_verified (bloquea CCT ajeno o pendiente)
    const scope = await assertSchoolScopeAccess(principal, cct, {
      allowDocenteOwnCct: true,
    });
    if (!scope.authorized) {
      return NextResponse.json(
        { error: scope.error, ...(scope.code ? { code: scope.code } : {}) },
        { status: scope.status }
      );
    }

    // PR 5.3b: Retornar contexto de zona unificado con resumen PMC
    const { zoneContext, pmcSummary } = await loadZoneAndPmcContext(scope.cct);
    return NextResponse.json(buildZonaContextPayload(scope.cct, zoneContext, pmcSummary), {
      status: 200,
    });
  } catch (error) {
    logger.error('[API-PAEC-ZonaContext] Error consultando contexto de zona para PAEC:', error);
    return NextResponse.json(
      { error: 'Error interno al consultar contexto de zona' },
      { status: 500 }
    );
  }
}
