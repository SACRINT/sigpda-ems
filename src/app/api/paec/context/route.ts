import { NextRequest, NextResponse } from 'next/server';
import { loadPaecContext } from '@/lib/paec-context';
import { assertSchoolScopeAccess, guardActivePrincipal } from '@/lib/security/tenant-authz';
import { logger } from '@/lib/logger';

export async function GET(request: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) {
      return authGuard.response;
    }
    const { principal } = authGuard;

    const { searchParams } = new URL(request.url);
    const requestedCct = (searchParams.get('cct') || principal.cct || '').trim();
    if (!requestedCct) {
      return NextResponse.json({ found: false });
    }

    const scope = await assertSchoolScopeAccess(principal, requestedCct, {
      allowDocenteOwnCct: true,
    });
    if (!scope.authorized) {
      return NextResponse.json(
        {
          error: scope.error,
          ...(scope.code ? { code: scope.code } : {}),
        },
        { status: scope.status }
      );
    }

    const semester = searchParams.get('semester') ? Number(searchParams.get('semester')) : undefined;
    const uacName = searchParams.get('uac') || undefined;
    const totalActivitiesParam = searchParams.get('totalActivities');
    const totalCurricularActivities = totalActivitiesParam && Number.isFinite(Number(totalActivitiesParam))
      ? Number(totalActivitiesParam)
      : undefined;

    const context = await loadPaecContext(scope.cct, {
      semester,
      uacName,
      teacherId: principal.id,
      totalCurricularActivities,
    });

    return NextResponse.json(context);
  } catch (error) {
    logger.error('Error fetching PAEC context:', error);
    return NextResponse.json({ error: 'Error interno al consultar PAEC' }, { status: 500 });
  }
}
