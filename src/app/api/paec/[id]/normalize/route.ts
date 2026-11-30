import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { logActivity } from '@/lib/ai-provider';
import { SCHOOL_YEAR } from '@/lib/config';
import {
  applyPaecNormalizedFields,
  getPaecProjectById,
  getProgramsCatalogCached,
  getProgramsCatalogForPaec,
  getTeacherByEmail,
  type PaecCatalogItem,
} from '@/lib/db';
import { logger } from '@/lib/logger';
import { calculateGlobalPaecScore } from '@/lib/paec-quality-gate';
import {
  inspectPaecProjectCleanliness,
  normalizePaecProject,
} from '@/lib/paec/normalize-project';

export const runtime = 'nodejs';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const teacher = await getTeacherByEmail(session.user.email);
    if (!teacher) {
      return NextResponse.json({ error: 'Docente no encontrado' }, { status: 404 });
    }

    const { id } = await params;
    const project = await getPaecProjectById(id, teacher.id);
    if (!project) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    const body = (await request.json().catch(() => ({}))) as { apply?: boolean };
    const apply = Boolean(body.apply);

    let catalog: PaecCatalogItem[] = [];
    try {
      if (typeof getProgramsCatalogCached === 'function') {
        catalog = await getProgramsCatalogCached([1, 2, 3, 4, 5, 6]);
      } else if (typeof getProgramsCatalogForPaec === 'function') {
        catalog = await getProgramsCatalogForPaec([1, 2, 3, 4, 5, 6]);
      }
    } catch {
      catalog = [];
    }

    const issuesBefore = inspectPaecProjectCleanliness(project);
    const norm = normalizePaecProject(project, {
      mode: 'persist',
      catalog,
      cicloEscolar: SCHOOL_YEAR,
    });
    const issuesAfter = inspectPaecProjectCleanliness(norm.project);
    const auditBefore = calculateGlobalPaecScore(project);
    const auditAfter = calculateGlobalPaecScore(norm.project);

    if (!apply) {
      return NextResponse.json({
        success: true,
        preview: true,
        applied: false,
        issueCountBefore: issuesBefore.length,
        issueCountAfter: issuesAfter.length,
        changedFields: norm.changedFields,
        changesCount: norm.changes.length,
        changesSample: norm.changes.slice(0, 12),
        scoreBefore: auditBefore.score,
        scoreAfter: auditAfter.score,
      });
    }

    const terminalStep = project.cycleType === 'A' ? 8 : 9;
    const shouldPersistAudit =
      project.status === 'completed' || (project.currentStep ?? 1) >= terminalStep || Boolean(project.qualityAudit);

    const updated =
      (await applyPaecNormalizedFields(id, teacher.id, {
        ...(norm.changedFields.includes('fase2_mapeo') ? { fase2Mapeo: norm.project.fase2Mapeo as object[] } : {}),
        ...(norm.changedFields.includes('fase2_detalle_curricular')
          ? { fase2DetalleCurricular: norm.project.fase2DetalleCurricular as object[] }
          : {}),
        ...(norm.changedFields.includes('fase3_plan_operativo_a')
          ? { fase3PlanOperativoA: norm.project.fase3PlanOperativoA as object[] }
          : {}),
        ...(norm.changedFields.includes('fase3_plan_operativo_b')
          ? { fase3PlanOperativoB: norm.project.fase3PlanOperativoB as object[] }
          : {}),
        ...(norm.changedFields.includes('fase2_plan_operativo')
          ? { fase2PlanOperativo: norm.project.fase2PlanOperativo as object }
          : {}),
        ...(shouldPersistAudit ? { qualityAudit: auditAfter } : {}),
      })) ?? {
        ...norm.project,
        ...(shouldPersistAudit ? { qualityAudit: auditAfter } : {}),
      };

    if (typeof logActivity === 'function') {
      try {
        await Promise.resolve(
          logActivity({
            teacherEmail: session.user.email,
            action: 'normalize_paec_project',
            entityType: 'paec',
            entityId: id,
            success: true,
          })
        );
      } catch {
        // No bloquear normalización por error de bitácora
      }
    }

    const displayUpdated = normalizePaecProject(updated, {
      mode: 'display',
      catalog,
      cicloEscolar: SCHOOL_YEAR,
    }).project;

    return NextResponse.json({
      success: true,
      preview: false,
      applied: true,
      changedFields: norm.changedFields,
      changesCount: norm.changes.length,
      cleanlinessIssues: inspectPaecProjectCleanliness(updated),
      cleanlinessIssueCount: inspectPaecProjectCleanliness(updated).length,
      audit: auditAfter,
      project: displayUpdated,
    });
  } catch (error) {
    logger.error('Error normalizing PAEC project:', error);
    return NextResponse.json(
      { error: 'Error al normalizar el proyecto PAEC' },
      { status: 500 }
    );
  }
}
