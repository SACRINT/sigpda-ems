import { sql } from '@/lib/db/client';
import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, adminUnauthorized, adminForbidden } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import {
  ASSIGNABLE_USER_ROLES,
  isAssignableUserRole,
  isOfficialCctFormat,
  normalizeCct,
} from '@/lib/security/tenant-authz';
import {
  recordSecurityAuditEvent,
  type SecurityAuditChange,
} from '@/lib/security/audit-log';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getDb() { return sql(); }

// GET /api/admin/users — list all teachers with stats
export async function GET(req: NextRequest) {
  try {
    await requireAdmin();
    const db = getDb();
    const { searchParams } = new URL(req.url);
    const search = searchParams.get('q') || '';

    // is_blocked / is_premium may not exist in older DBs — safe migration guards
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard is_blocked warning', { error: err }); });
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS is_premium BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard is_premium warning', { error: err }); });
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS cct_verified BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard cct_verified warning', { error: err }); });

    const teachers = search
      ? await db`
          SELECT
            t.id, t.name, t.email, t.school_name, t.cct, t.municipality, t.subsystem,
            COALESCE(t.is_blocked, false) AS is_blocked,
            COALESCE(t.school_locked, false) AS school_locked,
            COALESCE((to_jsonb(t)->>'cct_verified')::boolean, COALESCE(t.school_locked, false)) AS cct_verified,
            COALESCE(t.role, 'docente') AS role,
            COALESCE(t.is_premium, false) AS is_premium,
            t.created_at,
            t.last_seen_at,
            (SELECT COUNT(*)::int FROM plannings p WHERE p.teacher_id = t.id) AS planning_count,
            (SELECT COUNT(*)::int FROM paec_projects pa WHERE pa.teacher_id = t.id) AS paec_count,
            (SELECT COUNT(*)::int FROM pmc_projects pm WHERE pm.teacher_id = t.id) AS pmc_count,
            (SELECT COUNT(*)::int FROM user_documents ud WHERE ud.teacher_email = t.email) AS doc_count,
            (SELECT MAX(created_at) FROM activity_log al WHERE al.teacher_email = t.email) AS last_active
          FROM teachers t
          WHERE t.name ILIKE ${'%' + search + '%'} OR t.email ILIKE ${'%' + search + '%'}
          ORDER BY t.created_at DESC
        `
      : await db`
          SELECT
            t.id, t.name, t.email, t.school_name, t.cct, t.municipality, t.subsystem,
            COALESCE(t.is_blocked, false) AS is_blocked,
            COALESCE(t.school_locked, false) AS school_locked,
            COALESCE((to_jsonb(t)->>'cct_verified')::boolean, COALESCE(t.school_locked, false)) AS cct_verified,
            COALESCE(t.role, 'docente') AS role,
            COALESCE(t.is_premium, false) AS is_premium,
            t.created_at,
            t.last_seen_at,
            (SELECT COUNT(*)::int FROM plannings p WHERE p.teacher_id = t.id) AS planning_count,
            (SELECT COUNT(*)::int FROM paec_projects pa WHERE pa.teacher_id = t.id) AS paec_count,
            (SELECT COUNT(*)::int FROM pmc_projects pm WHERE pm.teacher_id = t.id) AS pmc_count,
            (SELECT COUNT(*)::int FROM user_documents ud WHERE ud.teacher_email = t.email) AS doc_count,
            (SELECT MAX(created_at) FROM activity_log al WHERE al.teacher_email = t.email) AS last_active
          FROM teachers t
          ORDER BY t.created_at DESC
        `;

    return NextResponse.json({ teachers });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('GET /api/admin/users error:', { error: e });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// PUT /api/admin/users — block/unblock, change role (whitelisted + audited), or approve CCT reassignment
export async function PUT(req: NextRequest) {
  try {
    const adminEmail = await requireAdmin();
    const body = await req.json();
    const { teacherId, isBlocked, role, isPremium, cct, schoolLocked, cctVerified } = body ?? {};

    if (typeof teacherId !== 'string' || !UUID_REGEX.test(teacherId)) {
      return NextResponse.json({ error: 'teacherId UUID inválido.' }, { status: 400 });
    }

    // C-1 / B-4: Whitelist estricta de roles asignables
    let normalizedRole: string | undefined;
    if (role !== undefined) {
      if (!isAssignableUserRole(role)) {
        return NextResponse.json(
          {
            error: `Rol no válido. Valores permitidos: ${ASSIGNABLE_USER_ROLES.join(', ')}.`,
            code: 'INVALID_ROLE',
          },
          { status: 400 }
        );
      }
      normalizedRole = role.trim().toLowerCase();
    }

    // M-1: Validación de CCT cuando un administrador aprueba/reasigna plantel
    let normalizedCct: string | undefined;
    if (cct !== undefined) {
      const cleanCct = normalizeCct(cct);
      if (!isOfficialCctFormat(cleanCct)) {
        return NextResponse.json(
          {
            error: 'CCT inválido. Debe tener 10 caracteres oficiales SEP (ej. 21EBH0200X).',
            code: 'INVALID_CCT',
          },
          { status: 400 }
        );
      }
      normalizedCct = cleanCct;
    }

    if (isBlocked !== undefined && typeof isBlocked !== 'boolean') {
      return NextResponse.json({ error: 'isBlocked debe ser booleano.' }, { status: 400 });
    }
    if (isPremium !== undefined && typeof isPremium !== 'boolean') {
      return NextResponse.json({ error: 'isPremium debe ser booleano.' }, { status: 400 });
    }
    if (schoolLocked !== undefined && typeof schoolLocked !== 'boolean') {
      return NextResponse.json({ error: 'schoolLocked debe ser booleano.' }, { status: 400 });
    }
    if (cctVerified !== undefined && typeof cctVerified !== 'boolean') {
      return NextResponse.json({ error: 'cctVerified debe ser booleano.' }, { status: 400 });
    }

    const db = getDb();

    const targetRows = await db`
      SELECT
        id,
        email,
        COALESCE(role, 'docente') AS role,
        cct,
        COALESCE(is_blocked, false) AS is_blocked,
        COALESCE(school_locked, false) AS school_locked,
        COALESCE((to_jsonb(teachers)->>'cct_verified')::boolean, COALESCE(school_locked, false)) AS cct_verified,
        COALESCE(is_premium, false) AS is_premium
      FROM teachers
      WHERE id = ${teacherId}::uuid
      LIMIT 1
    `;

    if (!Array.isArray(targetRows) || targetRows.length === 0) {
      return NextResponse.json({ error: 'Usuario no encontrado.' }, { status: 404 });
    }

    const target = targetRows[0];
    const isSelf =
      typeof target.email === 'string' &&
      target.email.toLowerCase().trim() === adminEmail.toLowerCase().trim();

    if (isSelf && isBlocked === true) {
      return NextResponse.json(
        { error: 'No puedes bloquear tu propia cuenta de administrador.' },
        { status: 400 }
      );
    }

    if (
      isSelf &&
      normalizedRole !== undefined &&
      normalizedRole !== 'administrador' &&
      normalizedRole !== 'admin'
    ) {
      return NextResponse.json(
        { error: 'No puedes degradar tu propio rol de administrador.' },
        { status: 400 }
      );
    }

    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard is_blocked warning', { error: err }); });
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'docente'`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard role warning', { error: err }); });
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS is_premium BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard is_premium warning', { error: err }); });
    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS cct_verified BOOLEAN DEFAULT FALSE`
      .catch((err) => { logger.warn('[AdminUsers] Migration guard cct_verified warning', { error: err }); });

    const changes: SecurityAuditChange[] = [];

    if (isBlocked !== undefined && isBlocked !== Boolean(target.is_blocked)) {
      await db`UPDATE teachers SET is_blocked = ${isBlocked}, updated_at = NOW() WHERE id = ${teacherId}::uuid`;
      changes.push({ field: 'is_blocked', previous: Boolean(target.is_blocked), next: isBlocked });
    }

    if (normalizedRole !== undefined && normalizedRole !== String(target.role || 'docente')) {
      await db`UPDATE teachers SET role = ${normalizedRole}, updated_at = NOW() WHERE id = ${teacherId}::uuid`;
      changes.push({ field: 'role', previous: String(target.role || 'docente'), next: normalizedRole });
    }

    if (isPremium !== undefined && isPremium !== Boolean(target.is_premium)) {
      await db`UPDATE teachers SET is_premium = ${isPremium}, updated_at = NOW() WHERE id = ${teacherId}::uuid`;
      changes.push({ field: 'is_premium', previous: Boolean(target.is_premium), next: isPremium });
    }

    if (normalizedCct !== undefined) {
      const effectiveLock = schoolLocked !== undefined ? schoolLocked : true;
      const effectiveVerified = cctVerified !== undefined ? cctVerified : true;
      await db`
        UPDATE teachers
        SET cct = ${normalizedCct},
            school_locked = ${effectiveLock},
            cct_verified = ${effectiveVerified},
            updated_at = NOW()
        WHERE id = ${teacherId}::uuid
      `;
      if (normalizedCct !== normalizeCct(target.cct)) {
        changes.push({ field: 'cct', previous: target.cct ? String(target.cct) : null, next: normalizedCct });
      }
      if (effectiveLock !== Boolean(target.school_locked)) {
        changes.push({ field: 'school_locked', previous: Boolean(target.school_locked), next: effectiveLock });
      }
      if (effectiveVerified !== Boolean(target.cct_verified)) {
        changes.push({ field: 'cct_verified', previous: Boolean(target.cct_verified), next: effectiveVerified });
      }
    } else if (
      (schoolLocked !== undefined && schoolLocked !== Boolean(target.school_locked)) ||
      (cctVerified !== undefined && cctVerified !== Boolean(target.cct_verified))
    ) {
      const nextLock = schoolLocked !== undefined ? schoolLocked : Boolean(target.school_locked);
      const nextVer = cctVerified !== undefined ? cctVerified : Boolean(target.cct_verified);
      await db`
        UPDATE teachers
        SET school_locked = ${nextLock}, cct_verified = ${nextVer}, updated_at = NOW()
        WHERE id = ${teacherId}::uuid
      `;
      if (nextLock !== Boolean(target.school_locked)) {
        changes.push({ field: 'school_locked', previous: Boolean(target.school_locked), next: nextLock });
      }
      if (nextVer !== Boolean(target.cct_verified)) {
        changes.push({ field: 'cct_verified', previous: Boolean(target.cct_verified), next: nextVer });
      }
    }

    if (changes.length > 0) {
      const hasRoleChange = changes.some((c) => c.field === 'role');
      const hasCctChange = changes.some(
        (c) => c.field === 'cct' || c.field === 'school_locked' || c.field === 'cct_verified'
      );
      await recordSecurityAuditEvent(
        {
          actorEmail: adminEmail,
          action: hasRoleChange
            ? 'ADMIN_ROLE_CHANGE'
            : hasCctChange
              ? 'ADMIN_CCT_OVERRIDE'
              : 'ADMIN_USER_UPDATE',
          targetTeacherId: teacherId,
          targetEmail: typeof target.email === 'string' ? target.email : null,
          changes,
        },
        db
      );
    }

    return NextResponse.json({ success: true, changes });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('PUT /api/admin/users error:', { error: e });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
