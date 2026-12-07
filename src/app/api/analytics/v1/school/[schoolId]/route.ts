/**
 * src/app/api/analytics/v1/school/[schoolId]/route.ts
 * Endpoint REST v1 para detalle y drill-down analítico de un Plantel Escolar (Fase 5)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 */

import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  assertSchoolScopeAccess,
  guardActivePrincipal,
} from '@/lib/security/tenant-authz';

export const runtime = 'nodejs';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ schoolId: string }> }
) {
  try {
    const guard = await guardActivePrincipal();
    if (!guard.ok) return guard.response;
    const { principal } = guard;

    const { schoolId } = await params;
    const cleanCct = decodeURIComponent(schoolId).trim().toUpperCase();

    // C-3: Aislamiento multi-tenant estricto basado en DB (rol, is_blocked y scope CCT/zona)
    const scope = await assertSchoolScopeAccess(principal, cleanCct);
    if (!scope.authorized) {
      return NextResponse.json(
        { error: scope.error, ...(scope.code ? { code: scope.code } : {}) },
        { status: scope.status }
      );
    }

    const db = sql();

    // 1. Obtener planeaciones y desglose de calidad por docente para este CCT autorizado
    const plannings = await db`
      SELECT
        p.id,
        p.uac_name,
        p.semester,
        p.component,
        p.quality_score,
        p.quality_status,
        p.quality_checks,
        p.quality_evaluated_at,
        p.created_at,
        p.updated_at,
        t.id as teacher_id,
        t.name as teacher_name,
        t.email as teacher_email
      FROM plannings p
      JOIN teachers t ON p.teacher_id = t.id
      WHERE UPPER(COALESCE(t.cct, '')) = ${scope.cct}
      ORDER BY p.updated_at DESC
      LIMIT 100
    `;

    let scoredPlanningsCount = 0;
    let sumQualityScore = 0;
    let retoSituadoApproved = 0;
    let tresSaberesApproved = 0;
    let balancedHoursCount = 0;

    for (const row of plannings) {
      const score =
        row.quality_score !== null && row.quality_score !== undefined
          ? Number(row.quality_score)
          : null;
      if (score !== null && !Number.isNaN(score)) {
        scoredPlanningsCount++;
        sumQualityScore += score;
      }
      const checks = (row.quality_checks || {}) as Record<string, Record<string, unknown>>;
      if (checks.retoSituado && Number(checks.retoSituado.score) === 4) {
        retoSituadoApproved++;
      }
      if (checks.tresSaberes && Number(checks.tresSaberes.coverageScore) === 3) {
        tresSaberesApproved++;
      }
      if (checks.horasPorCorte && Boolean(checks.horasPorCorte.isValid)) {
        balancedHoursCount++;
      }
    }

    const avgQualityScore =
      scoredPlanningsCount > 0 ? Math.round(sumQualityScore / scoredPlanningsCount) : 0;

    // 2. Obtener estado de PMC y PAEC
    const [pmcRow] = await db`
      SELECT id, status, current_step, updated_at
      FROM pmc_projects
      WHERE UPPER(school_cct) = ${scope.cct}
      ORDER BY updated_at DESC
      LIMIT 1
    `;

    const [paecRow] = await db`
      SELECT id, status, current_step, project_name, updated_at
      FROM paec_projects
      WHERE UPPER(COALESCE(school_context->>'cct', community_context->>'cct', '')) = ${scope.cct}
      ORDER BY updated_at DESC
      LIMIT 1
    `;

    return NextResponse.json({
      cct: scope.cct,
      pmc: pmcRow || null,
      paec: paecRow || null,
      planningsCount: plannings.length,
      summary: {
        scoredPlanningsCount,
        avgQualityScore,
        retoSituadoApproved,
        tresSaberesApproved,
        balancedHoursCount,
      },
      plannings,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[API-Analytics-School] Error consultando detalle de escuela:', error);
    const message = error instanceof Error ? error.message : 'Error interno al consultar plantel';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
