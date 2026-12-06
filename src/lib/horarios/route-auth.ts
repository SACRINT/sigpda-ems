import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getTeacherByEmail } from '@/lib/db';

type TeacherRecord = NonNullable<Awaited<ReturnType<typeof getTeacherByEmail>>>;

/**
 * Guardia unificado de identidad activa para endpoints de Horarios (Observación B-2).
 * Valida sesión, existencia en DB y rechaza cuentas marcadas con `is_blocked = true`
 * (tanto en sesión JWT como en la fuente de verdad de `teachers`).
 */
export async function guardActiveScheduleTeacher(): Promise<
  | { ok: true; teacher: TeacherRecord }
  | { ok: false; response: NextResponse }
> {
  const session = await auth();
  if (!session?.user?.email) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'No autorizado', code: 'UNAUTHORIZED' },
        { status: 401 }
      ),
    };
  }

  if (Boolean((session.user as { is_blocked?: boolean }).is_blocked)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Cuenta bloqueada. Contacta al administrador.', code: 'ACCOUNT_BLOCKED' },
        { status: 403 }
      ),
    };
  }

  const teacher = await getTeacherByEmail(session.user.email);
  if (!teacher) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Docente no encontrado', code: 'NOT_FOUND' },
        { status: 404 }
      ),
    };
  }

  if (Boolean((teacher as { is_blocked?: boolean }).is_blocked)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Cuenta bloqueada. Contacta al administrador.', code: 'ACCOUNT_BLOCKED' },
        { status: 403 }
      ),
    };
  }

  return { ok: true, teacher };
}
