import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import {
  getTeacherByEmail,
  getPlanningById,
  getPlanningExtras,
  createPlanningExtra,
  deletePlanningExtra,
} from '@/lib/db';
import { generateWithRotation, resolveUserIsPremium, logActivity } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import {
  SYSTEM_PROMPT_EXTRAS,
  RUBRIC_PROMPT_TEMPLATE,
  MATERIAL_PROMPT_TEMPLATE,
  LESSON_PLAN_PROMPT_TEMPLATE,
  PRACTICE_GUIDE_PROMPT_TEMPLATE,
  TEACHER_GUIDE_PROMPT_TEMPLATE,
  type PracticeGuideAlignment,
} from '@/lib/prompts/extras-prompts';
import { CATALOGO_METODOLOGIAS_ACTIVAS } from '@/lib/catalogo-metodologias';
import type { GeneratedPlanningContent, SecuenciaBloque, SecuenciaSesion } from '@/types/planning';
import { generateBlockSessions, type DetailedSession } from '@/lib/session-progression-engine';

export const runtime = 'nodejs';
export const maxDuration = 60; // Claude call could take up to 60s

// ── GET: List all extras for a planning ──────────────────────────────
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
    const extras = (await getPlanningExtras(id, teacher.id)).filter((ex) => !ex.rawTypeQuarantined);
    return NextResponse.json(extras);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Error desconocido';
    logger.error('GET extras error:', error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// ── POST: Generate and save a new extra ──────────────────────────────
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

    const { id: planningId } = await params;
    const planning = await getPlanningById(planningId, teacher.id);
    if (!planning) {
      return NextResponse.json({ error: 'Planeación no encontrada' }, { status: 404 });
    }

    const body = await request.json();
    const {
      type,
      title,
      keyIndex = null,
      activityName = '',
      evidence = '',
      sessionNum = 1,
      totalSessions = 18,
      practiceNumber = 1,
      practiceTitle = '',
      sessionTopic = '',
      sessionFocus = '',
      teachingActivity = '',
      learningActivity = '',
      evaluation = '',
      phase = '',
    } = body as {
      type: 'rubric' | 'checklist' | 'material' | 'lesson_plan' | 'practice_guide' | 'teacher_guide' | 'evaluation';
      title: string;
      keyIndex?: number | null;
      activityName?: string;
      evidence?: string;
      sessionNum?: number;
      totalSessions?: number;
      practiceNumber?: number;
      practiceTitle?: string;
      sessionTopic?: string;
      sessionFocus?: string;
      teachingActivity?: string;
      learningActivity?: string;
      evaluation?: string;
      phase?: string;
    };

    if (!type || !title) {
      return NextResponse.json({ error: 'Faltan campos requeridos: type y title' }, { status: 400 });
    }

    const contentJson = planning.content_json as GeneratedPlanningContent | null;
    const paecProblem = planning.paec_context || 'Problemática comunitaria no especificada';

    let userPrompt = '';

    if (type === 'rubric' || type === 'checklist') {
      const instrumentType = type === 'rubric' ? 'Rúbrica analítica' : 'Lista de cotejo';
      userPrompt = RUBRIC_PROMPT_TEMPLATE(
        planning.uac_name,
        activityName || `Actividad Clave ${keyIndex !== null ? keyIndex + 1 : ''}`,
        evidence || 'Evidencia de desempeño/producto',
        instrumentType,
        planning.metodologia_activa || undefined
      );
    } else if (type === 'material') {
      const uacContext = `
UAC: ${planning.uac_name}
Propósito Formativo: ${contentJson?.sectionII?.purpose || ''}
Resultados de Aprendizaje: ${(contentJson?.sectionII?.learningOutcomes || []).join(' | ')}
      `.trim();
      userPrompt = MATERIAL_PROMPT_TEMPLATE(
        planning.uac_name,
        title,
        paecProblem,
        uacContext,
        planning.metodologia_activa || undefined
      );
    } else if (type === 'lesson_plan') {
      const studentContext = planning.extracted_data?.studentContext || 'Estudiantes de bachillerato general estatal';
      const learningOutcome =
        keyIndex !== null && contentJson?.sectionII?.learningOutcomes?.[keyIndex]
          ? contentJson.sectionII.learningOutcomes[keyIndex]
          : 'Resultado de aprendizaje general';

      // ── Recuperar datos de la secuencia didáctica y planeación con fallback automático ──
      const planningRecord = planning as unknown as Record<string, unknown>;
      const seqData = (planningRecord.sequence_json || planningRecord.sequenceJson) as Record<number, SecuenciaBloque> | null;
      const currentBlockSeq = keyIndex !== null && seqData ? seqData[keyIndex] : null;
      let sessionFromSeq: SecuenciaSesion | DetailedSession | undefined = currentBlockSeq?.sessions?.find((s) => s.sessionNum === sessionNum);

      const currentBlockActivity = keyIndex !== null ? contentJson?.sectionIV?.activities?.[keyIndex] : null;

      // Si la secuencia aún no se ha guardado en BD con IA, usar el motor heurístico como fallback
      if (!sessionFromSeq && currentBlockActivity) {
        const isLaboral = planning.component === 'laboral';
        const fallbackSessions = generateBlockSessions(currentBlockActivity, keyIndex!, totalSessions, learningOutcome, isLaboral);
        sessionFromSeq = fallbackSessions.find((s) => s.sessionNum === sessionNum);
      }

      const resolvedPhase = phase || sessionFromSeq?.phase || (sessionNum === 1 ? 'Apertura' : 'Desarrollo');
      const resolvedTopic = sessionTopic || sessionFromSeq?.title || '';
      const resolvedTeaching = teachingActivity || sessionFromSeq?.teachingActivity || '';
      const resolvedLearning = learningActivity || sessionFromSeq?.learningActivity || '';
      const resolvedEvidence = evidence || sessionFromSeq?.evidence || '';
      const resolvedEvaluation = evaluation || sessionFromSeq?.evaluation || '';

      userPrompt = LESSON_PLAN_PROMPT_TEMPLATE(
        planning.uac_name,
        activityName || `Actividad Clave ${keyIndex !== null ? keyIndex + 1 : ''}`,
        sessionNum,
        totalSessions,
        paecProblem,
        studentContext,
        learningOutcome,
        planning.metodologia_activa || undefined,
        resolvedTopic || undefined,
        sessionFocus || undefined,
        {
          phase: resolvedPhase,
          teachingActivity: resolvedTeaching,
          learningActivity: resolvedLearning,
          evidence: resolvedEvidence,
          evaluation: resolvedEvaluation,
          saberes: currentBlockActivity?.saberes || null,
          macroApertura: currentBlockActivity?.apertura?.activities,
          macroEjecucion: currentBlockActivity?.ejecucion?.activities,
          macroConclusion: currentBlockActivity?.conclusion?.activities,
        }
      );
    } else if (type === 'practice_guide') {
      const studentContext = planning.extracted_data?.studentContext || 'Estudiantes de bachillerato general estatal';
      const learningOutcome =
        keyIndex !== null && contentJson?.sectionII?.learningOutcomes?.[keyIndex]
          ? contentJson.sectionII.learningOutcomes[keyIndex]
          : 'Protocolo formativo de práctica y experimentación situada';

      const resolvedPracticeNumber = practiceNumber || (keyIndex !== null ? keyIndex + 1 : 1);
      const resolvedPracticeTitle = practiceTitle || activityName || `Práctica ${resolvedPracticeNumber}: ${planning.uac_name}`;

      const currentBlockActivity = keyIndex !== null ? contentJson?.sectionIV?.activities?.[keyIndex] : null;
      const planningRecord = planning as unknown as Record<string, unknown>;
      const seqData = (planningRecord.sequence_json || planningRecord.sequenceJson) as Record<number, SecuenciaBloque> | null;
      const currentBlockSeq = keyIndex !== null && seqData ? seqData[keyIndex] : null;

      const metObj = planning.metodologia_activa
        ? CATALOGO_METODOLOGIAS_ACTIVAS.find(
            (m) =>
              m.id.toLowerCase() === planning.metodologia_activa?.toLowerCase().trim() ||
              m.nombre.toLowerCase() === planning.metodologia_activa?.toLowerCase().trim() ||
              m.nombreCorto.toLowerCase() === planning.metodologia_activa?.toLowerCase().trim()
          )
        : null;
      const metodologiaFases = metObj?.fases || undefined;

      const plannedMaterials = [
        currentBlockActivity?.apertura?.materials,
        currentBlockActivity?.ejecucion?.materials,
        currentBlockActivity?.conclusion?.materials,
        ...(contentJson?.sectionVI?.studentMaterials || []),
        ...(contentJson?.sectionVI?.teacherMaterials || []),
      ].filter(Boolean) as string[];

      const plannedReferences = [
        ...(contentJson?.sectionVI?.references || []),
      ].filter(Boolean) as string[];

      const devSessions = currentBlockSeq?.sessions?.filter((s) => s.phase === 'Desarrollo') || [];
      const devSessionsSummary = devSessions.length > 0
        ? devSessions.map((s) => `Sesión ${s.sessionNum}: ${s.title} — ${s.learningActivity || s.teachingActivity}`).join('\n')
        : undefined;

      const practiceAlignment: PracticeGuideAlignment = {
        saberes: currentBlockActivity?.saberes || null,
        plannedEjecucion: currentBlockActivity?.ejecucion?.activities || undefined,
        devSessionsSummary,
        plannedMaterials: plannedMaterials.length > 0 ? plannedMaterials : undefined,
        plannedReferences: plannedReferences.length > 0 ? plannedReferences : undefined,
      };

      userPrompt = PRACTICE_GUIDE_PROMPT_TEMPLATE(
        planning.uac_name,
        activityName || `Actividad Clave ${resolvedPracticeNumber}`,
        resolvedPracticeNumber,
        resolvedPracticeTitle,
        paecProblem,
        learningOutcome,
        studentContext,
        planning.metodologia_activa || undefined,
        metodologiaFases,
        practiceAlignment
      );
    } else if (type === 'teacher_guide') {
      const learningOutcome =
        keyIndex !== null && contentJson?.sectionII?.learningOutcomes?.[keyIndex]
          ? contentJson.sectionII.learningOutcomes[keyIndex]
          : 'Orientación pedagógica y mediación de resolución de problemas situados';

      const resolvedPracticeTitle = practiceTitle || activityName || `Práctica ${practiceNumber}: ${planning.uac_name}`;

      userPrompt = TEACHER_GUIDE_PROMPT_TEMPLATE(
        planning.uac_name,
        activityName || `Actividad Clave ${keyIndex !== null ? keyIndex + 1 : practiceNumber}`,
        practiceNumber,
        resolvedPracticeTitle,
        paecProblem,
        learningOutcome,
        planning.metodologia_activa || undefined
      );
    } else {
      return NextResponse.json({ error: 'Tipo de recurso no válido' }, { status: 400 });
    }

    // Call AI via AI Provider (key rotation + fallback)
    logger.info(`Generating extra of type ${type} using AI Provider...`);
    const isPremium = await resolveUserIsPremium(teacher.id);
    const generatedMarkdown = await generateWithRotation(SYSTEM_PROMPT_EXTRAS, userPrompt, teacher.id, isPremium);

    // Save to Database
    const newExtra = await createPlanningExtra(
      {
        planningId,
        type,
        title,
        keyIndex,
        contentText: generatedMarkdown,
      },
      teacher.id
    );

    // Log activity
    await logActivity({
      teacherEmail: session.user.email!,
      action: `generate_extra_${type}`,
      entityType: 'planning',
      entityId: planningId,
      success: true,
    });

    return NextResponse.json({ success: true, extra: newExtra });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Error al generar recurso extra';
    logger.error('POST extras error:', error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// ── DELETE: Delete an extra ──────────────────────────────────────────
export async function DELETE(
  request: NextRequest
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

    const url = new URL(request.url);
    const extraId = url.searchParams.get('extraId');

    if (!extraId) {
      return NextResponse.json({ error: 'Falta extraId en los parámetros' }, { status: 400 });
    }

    await deletePlanningExtra(extraId, teacher.id);
    return NextResponse.json({ success: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Error al eliminar recurso extra';
    logger.error('DELETE extras error:', error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
