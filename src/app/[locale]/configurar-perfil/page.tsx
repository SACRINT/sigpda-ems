import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { getTeacherByEmail, getTeacherSchoolZone } from '@/lib/db';
import ConfigurarPerfilClient from './ConfigurarPerfilClient';
import { getPlatformName } from '@/lib/platform/platform-name';
import { CATALOGO_PUEBLA_FIJO } from '@/lib/catalogo-escuelas';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const platformName = await getPlatformName();
  return { title: `Configura tu perfil — ${platformName}` };
}

export default async function ConfigurarPerfilPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const session = await auth();
  if (!session?.user?.email) redirect(`/${locale}/login`);

  const teacher = await getTeacherByEmail(session.user.email);
  if (!teacher) redirect(`/${locale}/login`);

  // El perfil es editable en cualquier momento (multiplantel): solo se marca si
  // ya fue completado para mostrar el flujo de edición en vez del onboarding.
  const schoolZone = await getTeacherSchoolZone(teacher.id);
  const platformName = await getPlatformName();

  const rawCctVerified = (teacher as { cct_verified?: boolean | null }).cct_verified;
  const isCctVerified =
    rawCctVerified === false ? false : Boolean(teacher.school_locked || (rawCctVerified === true && teacher.cct));

  return (
    <ConfigurarPerfilClient
      locale={locale}
      platformName={platformName}
      teacherName={session.user.name || session.user.email}
      teacherEmail={session.user.email}
      editMode={Boolean(teacher.profile_completed)}
      currentRole={(teacher.role as string) || 'docente'}
      schoolLocked={Boolean(teacher.school_locked)}
      cctVerified={isCctVerified}
      catalogCount={CATALOGO_PUEBLA_FIJO.length}
      currentData={{
        schoolName: (teacher.school_name as string) || '',
        municipality: (teacher.municipality as string) || '',
        city: (teacher.city as string) || '',
        cct: (teacher.cct as string) || '',
        subsystem: (teacher.subsystem as string) || '',
        schoolZone: schoolZone || '',
      }}
    />
  );
}
