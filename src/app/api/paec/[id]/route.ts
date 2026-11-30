import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import {
  getTeacherByEmail,
  getPaecProjectById,
  deletePaecProject,
  updatePaecProjectStep,
  updatePaecQualityAudit,
  getProgramsCatalogCached,
  getProgramsCatalogForPaec,
  type PaecCatalogItem,
} from '@/lib/db';
import { SCHOOL_YEAR } from '@/lib/config';
import {
  inspectPaecProjectCleanliness,
  normalizePaecProject,
} from '@/lib/paec/normalize-project';
import { analyzePaecTransversalChains } from '@/lib/paec/transversality-and-coverage';
import {
  calculateGlobalPaecScore,
  evaluateCriterio24Transversality,
} from '@/lib/paec-quality-gate';
import type { PaecProject, PlanOperativoRow } from '@/types/paec';
import { logger } from '@/lib/logger';

async function loadCatalogSafe(): Promise<PaecCatalogItem[]> {
  try {
    if (typeof getProgramsCatalogCached === 'function') {
      return await getProgramsCatalogCached([1, 2, 3, 4, 5, 6]);
    }
    if (typeof getProgramsCatalogForPaec === 'function') {
      return await getProgramsCatalogForPaec([1, 2, 3, 4, 5, 6]);
    }
  } catch {
    // Fail-open para entornos sin BD o pruebas unitarias con mocks mínimos
  }
  return [];
}

function projectNeedsCatalogLookup(project: PaecProject, issues: ReturnType<typeof inspectPaecProjectCleanliness>): boolean {
  if (issues.some((i) => i.type === 'generic_topic')) return true;
  const mapeo = project.fase2Mapeo ?? [];
  return mapeo.some((m) => !m.component);
}

export async function GET(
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

    const cleanlinessIssues = inspectPaecProjectCleanliness(project);
    const catalog = projectNeedsCatalogLookup(project, cleanlinessIssues) ? await loadCatalogSafe() : [];
    const { project: displayProject } = normalizePaecProject(project, {
      mode: 'display',
      catalog,
      cicloEscolar: SCHOOL_YEAR,
    });

    return NextResponse.json({
      project: displayProject,
      cleanlinessIssues,
      cleanlinessIssueCount: cleanlinessIssues.length,
    });
  } catch (error) {
    logger.error('Error fetching PAEC project details:', error);
    return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
  }
}

export async function PUT(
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
    const body = await request.json();
    const { fieldName, stepData, step } = body;

    if (!fieldName || !stepData || step === undefined) {
      return NextResponse.json({ error: 'Parámetros incompletos' }, { status: 400 });
    }

    const existingProject = await getPaecProjectById(id, teacher.id);
    if (!existingProject) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    let payloadToSave: object = stepData;
    const normalizableField =
      fieldName === 'fase2_mapeo' ||
      fieldName === 'fase2_detalle_curricular' ||
      fieldName === 'fase3_plan_operativo_a' ||
      fieldName === 'fase3_plan_operativo_b';
    const catalog =
      normalizableField && projectNeedsCatalogLookup(existingProject, inspectPaecProjectCleanliness(existingProject))
        ? await loadCatalogSafe()
        : [];

    const mergeProjectForPersist = (base: PaecProject): PaecProject => {
      const merged: PaecProject = { ...base };
      if (fieldName === 'fase2_mapeo') {
        merged.fase2Mapeo = stepData;
        merged.fase2_mapeo = stepData;
      } else if (fieldName === 'fase2_detalle_curricular') {
        merged.fase2DetalleCurricular = stepData;
        merged.fase2_detalle_curricular = stepData;
      } else if (fieldName === 'fase3_plan_operativo_a') {
        merged.fase3PlanOperativoA = stepData;
        merged.fase3_plan_operativo_a = stepData;
      } else if (fieldName === 'fase3_plan_operativo_b') {
        merged.fase3PlanOperativoB = stepData;
        merged.fase3_plan_operativo_b = stepData;
      }
      return merged;
    };

    if (
      fieldName === 'fase2_mapeo' ||
      fieldName === 'fase2_detalle_curricular' ||
      fieldName === 'fase3_plan_operativo_a' ||
      fieldName === 'fase3_plan_operativo_b'
    ) {
      const normalized = normalizePaecProject(mergeProjectForPersist(existingProject), {
        mode: 'persist',
        catalog,
        cicloEscolar: SCHOOL_YEAR,
      }).project;

      if (fieldName === 'fase2_mapeo' && normalized.fase2Mapeo) {
        payloadToSave = normalized.fase2Mapeo;
      } else if (fieldName === 'fase2_detalle_curricular' && normalized.fase2DetalleCurricular) {
        payloadToSave = normalized.fase2DetalleCurricular;
      } else if (fieldName === 'fase3_plan_operativo_a' && normalized.fase3PlanOperativoA) {
        payloadToSave = normalized.fase3PlanOperativoA;
      } else if (fieldName === 'fase3_plan_operativo_b' && normalized.fase3PlanOperativoB) {
        payloadToSave = normalized.fase3PlanOperativoB;
      }
    }

    // Validar cadenas transversales en edición inline de Planes Operativos A / B (C24)
    if (fieldName === 'fase3_plan_operativo_a' || fieldName === 'fase3_plan_operativo_b') {
      const rows = Array.isArray(payloadToSave) ? (payloadToSave as PlanOperativoRow[]) : [];
      const isSemA = fieldName === 'fase3_plan_operativo_a';
      const chainAudit = analyzePaecTransversalChains(isSemA ? { planA: rows } : { planB: rows });
      const c24 = isSemA
        ? evaluateCriterio24Transversality(rows, null, null, 'A')
        : evaluateCriterio24Transversality(null, rows, null, 'B');

      if (chainAudit.hasStructuredFields && (chainAudit.brokenChainsCount > 0 || c24.status === 'fail')) {
        const errors =
          chainAudit.brokenChainDetails.length > 0 ? chainAudit.brokenChainDetails : [c24.feedback];
        return NextResponse.json(
          {
            error: `Edición rechazada por ruptura de cadena transversal (Criterio 24): ${errors[0]}`,
            code: 'PAEC_TRANSVERSAL_CHAIN_BROKEN',
            transversalityErrors: errors,
          },
          { status: 422 }
        );
      }
    }

    let updated = await updatePaecProjectStep(id, teacher.id, Number(step), fieldName, payloadToSave);

    // Sincronizar fase2_plan_operativo legacy cuando se edita Semestre A o Semestre B
    if (fieldName === 'fase3_plan_operativo_a' || fieldName === 'fase3_plan_operativo_b') {
      const isSemA = fieldName === 'fase3_plan_operativo_a';
      const legacyPayload = {
        semestreA: isSemA
          ? (payloadToSave as PlanOperativoRow[])
          : (updated.fase3PlanOperativoA || updated.fase2PlanOperativo?.semestreA || []),
        semestreB: !isSemA
          ? (payloadToSave as PlanOperativoRow[])
          : (updated.fase3PlanOperativoB || updated.fase2PlanOperativo?.semestreB || []),
      };
      updated = await updatePaecProjectStep(id, teacher.id, Number(step), 'fase2_plan_operativo', legacyPayload);
    }

    // Recalcular quality_audit si el proyecto ya alcanzó el paso terminal
    const terminalStep = updated.cycleType === 'A' ? 8 : 9;
    if (updated.status === 'completed' || (updated.currentStep ?? 1) >= terminalStep) {
      const nextAudit = calculateGlobalPaecScore(updated);
      await updatePaecQualityAudit(id, teacher.id, nextAudit);
      updated.qualityAudit = nextAudit;
    }

    const cleanlinessIssues = inspectPaecProjectCleanliness(updated);
    const needsCatalogAfterUpdate = projectNeedsCatalogLookup(updated, cleanlinessIssues);
    const displayCatalog = needsCatalogAfterUpdate && catalog.length === 0 ? await loadCatalogSafe() : catalog;
    const { project: displayUpdated } = normalizePaecProject(updated, {
      mode: 'display',
      catalog: displayCatalog,
      cicloEscolar: SCHOOL_YEAR,
    });

    return NextResponse.json({
      success: true,
      project: displayUpdated,
      cleanlinessIssues,
      cleanlinessIssueCount: cleanlinessIssues.length,
    });
  } catch (error) {
    logger.error('Error updating PAEC project step:', error);
    return NextResponse.json({ error: 'Error al actualizar el proyecto' }, { status: 500 });
  }
}

export async function DELETE(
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
    await deletePaecProject(id, teacher.id);
    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('Error deleting PAEC project:', error);
    return NextResponse.json({ error: 'Error al eliminar el proyecto' }, { status: 500 });
  }
}
