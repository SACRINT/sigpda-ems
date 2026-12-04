import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { getTeacherByEmail, getTeacherSchoolZone, getPlanningById, getPlanningExtras } from '@/lib/db';
import { getSubscriptionStatus } from '@/lib/subscription-gate';
import { canViewGenerationTelemetry } from '@/lib/subscription-plans';
import { resolverIdentidadEscolar } from '@/lib/school-identity';
import AppLayout from '@/components/layout/AppLayout';
import { featureFlags } from '@/lib/platform/feature-flags';
import PlanningDetailClient from './PlanningDetailClient';
import type { Metadata } from 'next';
import type {
  Planning,
  PlanningExtra,
  CurriculumComponent,
  ExtractedPdfData,
  GeneratedPlanningContent,
  PlanningStatus,
} from '@/types/planning';
import { getPlatformName } from '@/lib/platform/platform-name';

export async function generateMetadata(): Promise<Metadata> {
  const platformName = await getPlatformName();
  return { title: `Ver UAC y Recursos — ${platformName}` };
}

export default async function PlanningDetailPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const session = await auth();
  if (!session?.user?.email) redirect(`/${locale}/login`);

  const teacher = await getTeacherByEmail(session.user.email);
  if (!teacher) redirect(`/${locale}/login`);

  const planning = await getPlanningById(id, teacher.id);
  if (!planning) redirect(`/${locale}/dashboard`);

  // Fetch initial generated extras (rubrics, materials, lesson plans)
  const extras = await getPlanningExtras(id, teacher.id);

  // Inyectar CCT/nombre del plantel/zona del docente en sectionI (los generadores PDF/DOCX
  // leen s1.cct/s1.schoolName/s1.schoolZone; en BD sectionI no siempre los trae).
  // Precedencia: plantel escrito en la planeación > perfil docente > catálogo oficial > sin dato.
  const teacherZone = await getTeacherSchoolZone(teacher.id);
  const rawContent = planning.content_json as unknown as GeneratedPlanningContent | null;
  const baseSectionI = rawContent?.sectionI ?? ({} as GeneratedPlanningContent['sectionI']);
  const identidad = resolverIdentidadEscolar({
    schoolName: baseSectionI.schoolName || teacher.school_name,
    cct: baseSectionI.cct || teacher.cct,
    municipality: baseSectionI.municipality || teacher.municipality,
    schoolZone: baseSectionI.schoolZone || teacherZone,
  });
  const contentJson: GeneratedPlanningContent | null = rawContent
    ? {
        ...rawContent,
        sectionI: {
          ...baseSectionI,
          schoolName: identidad.schoolName || undefined,
          cct: identidad.cct || undefined,
          schoolZone: identidad.schoolZone || undefined,
          municipality: identidad.municipality || undefined,
        },
      }
    : null;

  // Cast raw db rows to standard interfaces
  const planningTyped: Planning = {
    id: planning.id,
    teacherId: planning.teacher_id,
    uacName: planning.uac_name,
    semester: planning.semester,
    component: planning.component as CurriculumComponent,
    curriculumName: planning.curriculum_name || '',
    paecContext: planning.paec_context || '',
    extractedData: planning.extracted_data as unknown as ExtractedPdfData | null,
    contentJson,
    status: planning.status as PlanningStatus,
    createdAt: planning.created_at,
    updatedAt: planning.updated_at,
    metodologiaActiva: planning.metodologia_activa || undefined,
    evaluationJson: planning.evaluation_json || null,
    sequenceJson: planning.sequence_json || null,
    workbooksJson: planning.workbooks_json || null,
  };

  const extrasTyped: PlanningExtra[] = extras
    .filter((ex) => !ex.rawTypeQuarantined)
    .map((ex) => ({
      id: ex.id,
      planningId: ex.planning_id,
      type: ex.type as PlanningExtra['type'],
      title: ex.title,
      keyIndex: ex.key_index,
      contentText: ex.content_text,
      createdAt: ex.created_at,
    }));

  const isPublishingV2 = featureFlags.isEnabled('PUBLISHING_ENGINE_V2');
  const subStatus = await getSubscriptionStatus(teacher.id, session.user.email);
  // Cuando PUBLISHING_ENGINE_V2 está activo, el libro editorial Typst ya está fusionado
  // en los botones normales de PDF y Paquete ZIP; solo el admin conserva la barra separada de diagnóstico.
  const editorialEngineEnabled =
    featureFlags.isEnabled('EDITORIAL_PUBLISHER_ENGINE') && (!isPublishingV2 || subStatus.isAdmin);
  const canEditDocument = Boolean(subStatus.isAdmin || subStatus.hasActiveSubscription);
  const showGenerationTelemetry =
    subStatus.isAdmin ||
    canViewGenerationTelemetry(subStatus.subscription?.planName);

  return (
    <AppLayout locale={locale}>
      <PlanningDetailClient
        locale={locale}
        planning={planningTyped}
        initialExtras={extrasTyped}
        editorialEngineEnabled={editorialEngineEnabled}
        canEditDocument={canEditDocument}
        showGenerationTelemetry={showGenerationTelemetry}
      />
    </AppLayout>
  );
}

