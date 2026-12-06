/**
 * audit-log.ts — Registro Estructurado de Auditoría Administrativa y de Seguridad
 * SIGPDA-EMS · Seguridad P0/P1 (C-1, M-1, B-4)
 *
 * Persiste trazas inmutables de acciones privilegiadas (cambios de rol, bloqueo,
 * reasignación de CCT/plantel) en `activity_log` con SQL parametrizado y log estructurado.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { sql } from '@/lib/db/client';
import { logger } from '@/lib/logger';

export interface SecurityAuditChange {
  field: string;
  previous: string | boolean | null;
  next: string | boolean | null;
}

export interface SecurityAuditEvent {
  actorEmail: string;
  action:
    | 'ADMIN_ROLE_CHANGE'
    | 'ADMIN_USER_UPDATE'
    | 'ADMIN_CCT_OVERRIDE'
    | 'ADMIN_CCT_CATALOG_IMPORT'
    | 'ADMIN_ZONE_SCHOOL_ASSIGN'
    | 'ADMIN_ZONE_SCHOOL_UPDATE'
    | 'ADMIN_ZONE_SCHOOL_REMOVE';
  targetTeacherId: string;
  targetEmail: string | null;
  changes: SecurityAuditChange[];
}

export async function recordSecurityAuditEvent(
  event: SecurityAuditEvent,
  dbClient?: NeonQueryFunction<false, false>
): Promise<void> {
  const payload = JSON.stringify({
    actor: event.actorEmail,
    targetTeacherId: event.targetTeacherId,
    targetEmail: event.targetEmail,
    changes: event.changes,
  });

  logger.info('[SecurityAudit]', {
    action: event.action,
    actorEmail: event.actorEmail,
    targetTeacherId: event.targetTeacherId,
    targetEmail: event.targetEmail,
    changes: event.changes,
  });

  try {
    const db = dbClient ?? sql();
    await db`
      INSERT INTO activity_log
        (teacher_email, action, entity_type, entity_id, provider_used, model_used, success)
      VALUES
        (${event.actorEmail}, ${event.action}, 'teacher', ${event.targetTeacherId}, 'security_audit', ${payload}, true)
    `;
  } catch (err) {
    logger.warn('[SecurityAudit] No se pudo persistir evento en activity_log:', {
      action: event.action,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
