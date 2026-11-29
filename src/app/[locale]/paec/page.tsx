import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { getTeacherByEmail } from '@/lib/db';
import { sql } from '@/lib/db/client';
import { isAdmin } from '@/lib/admin-unified';
import AppLayout from '@/components/layout/AppLayout';
import Link from 'next/link';
import type { Metadata } from 'next';
import DeletePaecButton from './DeletePaecButton';
import { getPlatformName } from '@/lib/platform/platform-name';

export async function generateMetadata(): Promise<Metadata> {
  const platformName = await getPlatformName();
  return { title: `Proyectos PAEC-PEC — ${platformName}` };
}

const CYCLE_LABELS: Record<string, string> = {
  A: 'Semestre A (1°, 3° y 5°)',
  B: 'Semestre B (2°, 4° y 6°)',
  annual: 'Ciclo Anual (1° al 6°)',
};

function getStepDisplay(currentStep: number, cycleType?: string): string {
  const total = cycleType === 'annual' ? 9 : 7;
  let stepNum = currentStep || 1;
  if (cycleType === 'A' && stepNum >= 8) {
    stepNum = 7;
  } else if (cycleType === 'B') {
    if (stepNum >= 9) stepNum = 7;
    else if (stepNum >= 7) stepNum = 6;
  }
  return `Paso ${stepNum} de ${total}`;
}

export default async function PaecDashboardPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const session = await auth();
  if (!session?.user?.email) redirect(`/${locale}/login`);

  const teacher = await getTeacherByEmail(session.user.email);
  if (!teacher) redirect(`/${locale}/login`);

  const isUserAdmin = await isAdmin(session.user.email, teacher.role);

  const isDirector = isUserAdmin || teacher.role === 'director';
  if (!isDirector) {
    redirect(`/${locale}/dashboard`);
  }

  // Direct fetch from DB for Server Component
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set');
  const db = sql();
  const projects = await db`
    SELECT id, project_name, problem_statement, cycle_type, current_step, status, created_at
    FROM paec_projects
    WHERE teacher_id = ${teacher.id}::uuid
    ORDER BY created_at DESC
  `;

  return (
    <AppLayout locale={locale} activeSection="paec">
      <div className="page-header">
        <h1 className="page-title">Proyectos PAEC-PEC</h1>
        <p className="page-subtitle">
          Programa Aula, Escuela y Comunidad & Proyecto Escolar Comunitario · {projects.length} proyecto{projects.length !== 1 ? 's' : ''}
        </p>
        <div className="page-actions">
          <Link href={`/${locale}/paec/nuevo`} className="btn btn-primary">
            + Nuevo Proyecto PAEC
          </Link>
        </div>
      </div>

      {projects.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">🏫</div>
          <h2 className="empty-state-title">Aún no tienes proyectos PAEC</h2>
          <p className="empty-state-text">
            Crea tu primer Proyecto Escolar Comunitario (PEC) transversalizando las asignaturas de tu plantel en base al ciclo de relevos.
          </p>
          <Link href={`/${locale}/paec/nuevo`} className="btn btn-primary">
            Crear primer proyecto
          </Link>
        </div>
      ) : (
        <div className="planning-grid">
          {projects.map((p) => (
            <div key={p.id as string} className="planning-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div>
                <div className="planning-card-header">
                  <h3 className="planning-card-title">{p.project_name as string}</h3>
                </div>
                <p style={{ fontSize: '13px', color: 'var(--c-text-muted)', marginBottom: '12px', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', minHeight: '38px' }}>
                  <strong>Problema:</strong> {p.problem_statement as string}
                </p>
                <div className="planning-card-meta" style={{ marginBottom: '16px' }}>
                  <span className="badge badge-component" style={{ backgroundColor: 'var(--c-blue-mid)', color: '#fff' }}>
                    {CYCLE_LABELS[p.cycle_type as string] || p.cycle_type as string}
                  </span>
                  <span className={`badge ${p.status === 'completed' ? 'badge-generated' : 'badge-draft'}`} style={{
                    backgroundColor: p.status === 'completed' ? '#28a745' : p.status === 'incomplete' ? '#e11d48' : '#ffc107',
                    color: p.status === 'completed' || p.status === 'incomplete' ? '#fff' : '#212529'
                  }}>
                    {p.status === 'completed'
                      ? 'Completado'
                      : p.status === 'incomplete'
                        ? `Incompleto · ${getStepDisplay(p.current_step as number, p.cycle_type as string)}`
                        : getStepDisplay(p.current_step as number, p.cycle_type as string)}
                  </span>
                </div>
              </div>
              <div>
                <p className="planning-card-date">
                  Creado: {new Date(p.created_at as string).toLocaleDateString('es-MX', {
                    year: 'numeric', month: 'short', day: 'numeric'
                  })}
                </p>
                <div className="planning-card-actions" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <Link href={`/${locale}/paec/nuevo?id=${p.id as string}`} className="btn btn-secondary btn-sm">
                    {p.status === 'completed' ? 'Ver' : p.status === 'incomplete' ? 'Reanudar' : 'Continuar'}
                  </Link>
                  {p.status === 'completed' && (
                    <>
                      <a href={`/api/docx/paec/${p.id as string}`} className="btn btn-primary btn-sm" style={{ backgroundColor: 'var(--c-amber)', borderColor: 'var(--c-amber)', color: '#fff' }}>
                        ↓ Word
                      </a>
                      <a href={`/api/pdf/paec/${p.id as string}`} className="btn btn-primary btn-sm" style={{ backgroundColor: '#c0392b', borderColor: '#c0392b', color: '#fff' }}>
                        ↓ PAEC Oficial PDF
                      </a>
                    </>
                  )}
                  <DeletePaecButton id={p.id as string} />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </AppLayout>
  );
}
