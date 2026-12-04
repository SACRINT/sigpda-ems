import type { PlanningExtra } from '@/types/planning';
import {
  assertPlanningExtraType,
  normalizePlanningExtraType,
  type PlanningExtraType,
} from '@/lib/planning-extras-types';
import { logger } from '@/lib/logger';
import { sql } from './client';

// ─── Planning Extras queries ──────────────────────────────────────────────────

export interface PlanningExtraRecord extends PlanningExtra {
  planning_id: string;
  key_index: number | null;
  content_text: string;
  created_at: Date;
  rawTypeQuarantined?: string;
}

export function mapRawPlanningExtra(r: Record<string, unknown>): PlanningExtraRecord {
  const { type, quarantinedRawType } = normalizePlanningExtraType(r.type);
  if (quarantinedRawType) {
    logger.warn(
      `[planning-extras] Tipo desconocido "${quarantinedRawType}" puesto en cuarentena al leer extra ${String(r.id ?? '')} de planning ${String(r.planning_id ?? '')}.`
    );
  }
  return {
    id: r.id as string,
    planningId: r.planning_id as string,
    planning_id: r.planning_id as string,
    type,
    title: r.title as string,
    keyIndex: (r.key_index as number | null) ?? null,
    key_index: (r.key_index as number | null) ?? null,
    contentText: r.content_text as string,
    content_text: r.content_text as string,
    createdAt: r.created_at as Date,
    created_at: r.created_at as Date,
    ...(quarantinedRawType ? { rawTypeQuarantined: quarantinedRawType } : {}),
  };
}

export async function getPlanningExtras(planningId: string, teacherId: string) {
  const rows = await sql()`
    SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
    FROM planning_extras pe
    JOIN plannings p ON pe.planning_id = p.id
    WHERE pe.planning_id = ${planningId}::uuid AND p.teacher_id = ${teacherId}::uuid
    ORDER BY pe.created_at ASC
  `;
  return rows.map((r: Record<string, unknown>) => mapRawPlanningExtra(r));
}

/**
 * Todos los extras de un tipo en TODOS los bloques (sin asumir cantidad de bloques),
 * ordenados por bloque y luego por creación. Base de las descargas combinadas.
 */
export async function getPlanningExtrasByType(
  planningId: string,
  teacherId: string,
  type: string
): Promise<PlanningExtraRecord[]> {
  const rows = await sql()`
    SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
    FROM planning_extras pe
    JOIN plannings p ON pe.planning_id = p.id
    WHERE pe.planning_id = ${planningId}::uuid
      AND pe.type = ${type}
      AND p.teacher_id = ${teacherId}::uuid
    ORDER BY pe.key_index ASC NULLS LAST, pe.created_at ASC, pe.id ASC
  `;
  return rows.map((r: Record<string, unknown>) => mapRawPlanningExtra(r));
}

export async function getPlanningExtraById(id: string, teacherId: string) {
  const rows = await sql()`
    SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
    FROM planning_extras pe
    JOIN plannings p ON pe.planning_id = p.id
    WHERE pe.id = ${id}::uuid AND p.teacher_id = ${teacherId}::uuid
    LIMIT 1
  `;
  if (!rows || rows.length === 0) return null;
  return mapRawPlanningExtra(rows[0] as Record<string, unknown>);
}

export async function createPlanningExtra(
  data: {
    planningId: string;
    type: PlanningExtraType;
    title: string;
    keyIndex: number | null;
    contentText: string;
  },
  teacherId: string
) {
  // First verify planning ownership
  const pRows = await sql()`
    SELECT id FROM plannings
    WHERE id = ${data.planningId}::uuid AND teacher_id = ${teacherId}::uuid
    LIMIT 1
  `;
  if (pRows.length === 0) {
    throw new Error('Planeación no encontrada o no autorizada');
  }

  const validatedType = assertPlanningExtraType(data.type);

  const rows = await sql()`
    INSERT INTO planning_extras (planning_id, type, title, key_index, content_text)
    VALUES (
      ${data.planningId}::uuid,
      ${validatedType},
      ${data.title},
      ${data.keyIndex},
      ${data.contentText}
    )
    RETURNING id, planning_id, type, title, key_index, content_text, created_at
  `;
  return mapRawPlanningExtra(rows[0] as Record<string, unknown>);
}

export async function deletePlanningExtra(id: string, teacherId: string) {
  await sql()`
    DELETE FROM planning_extras
    WHERE id = ${id}::uuid AND planning_id IN (
      SELECT id FROM plannings WHERE teacher_id = ${teacherId}::uuid
    )
  `;
}

export async function getPlanningExtrasByBlock(
  planningId: string,
  keyIndex: number,
  teacherId: string,
  type?: string
): Promise<PlanningExtraRecord[]> {
  const db = sql();
  let rows;
  if (type) {
    rows = await db`
      SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
      FROM planning_extras pe
      JOIN plannings p ON pe.planning_id = p.id
      WHERE pe.planning_id = ${planningId}::uuid
        AND pe.key_index = ${keyIndex}
        AND pe.type = ${type}
        AND p.teacher_id = ${teacherId}::uuid
      ORDER BY pe.created_at ASC, pe.id ASC
    `;
  } else {
    rows = await db`
      SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
      FROM planning_extras pe
      JOIN plannings p ON pe.planning_id = p.id
      WHERE pe.planning_id = ${planningId}::uuid
        AND pe.key_index = ${keyIndex}
        AND p.teacher_id = ${teacherId}::uuid
      ORDER BY pe.created_at ASC, pe.id ASC
    `;
  }
  return rows.map((r: Record<string, unknown>) => mapRawPlanningExtra(r));
}

export async function getPlanningExtrasByIds(
  ids: string[],
  teacherId: string
): Promise<PlanningExtraRecord[]> {
  if (!ids || ids.length === 0) return [];
  const db = sql();
  const rows = await db`
    SELECT pe.id, pe.planning_id, pe.type, pe.title, pe.key_index, pe.content_text, pe.created_at
    FROM planning_extras pe
    JOIN plannings p ON pe.planning_id = p.id
    WHERE pe.id = ANY(${ids}::uuid[])
      AND p.teacher_id = ${teacherId}::uuid
    ORDER BY pe.created_at ASC, pe.id ASC
  `;
  return rows.map((r: Record<string, unknown>) => mapRawPlanningExtra(r));
}

