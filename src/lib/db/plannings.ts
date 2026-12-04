import { sql } from './client';
import type { SemesterProjectBackbone } from '@/types/work-textbook';
import {
  assertValidSemesterProjectBackbone,
} from '@/lib/guide-engine/project-backbone-integrity';

// ─── Planning queries ───────────────────────────────────────────────────────

export async function getPlanningsByTeacher(teacherId: string) {
  return sql()`
    SELECT id, teacher_id, uac_name, semester, component, curriculum_name,
           status, created_at, updated_at
    FROM plannings
    WHERE teacher_id = ${teacherId}::uuid
    ORDER BY created_at DESC
  `;
}

export async function getPlanningById(id: string, teacherId?: string) {
  if (teacherId) {
    const rows = await sql()`
      SELECT *
      FROM plannings
      WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
      LIMIT 1
    `;
    return rows[0] || null;
  }
  const rows = await sql()`
    SELECT *
    FROM plannings
    WHERE id = ${id}::uuid
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function createPlanning(data: {
  teacherId: string;
  uacName: string;
  semester: number;
  component: string;
  curriculumName?: string;
  paecContext?: string;
  extractedData?: object;
  metodologiaActiva?: string;   // ID de metodología activa seleccionada (ej: 'abp', 'steam')
  paecOperationalActivity?: object | null;
  teacherName?: string;
  schoolName?: string | null;
  cct?: string | null;
  municipality?: string | null;
  schoolZone?: string | null;
  subsystem?: string | null;
  totalHours?: number | null;
  totalHoursWeekly?: number | null;
  contentJson?: object | null;
}) {
  const sectionI: Record<string, unknown> = {};
  if (data.uacName) sectionI.uacName = data.uacName;
  if (data.semester) sectionI.semester = data.semester;
  if (data.component) sectionI.component = data.component;
  if (data.subsystem) sectionI.subsystem = data.subsystem;
  if (data.totalHours && data.totalHours > 0) sectionI.totalHours = data.totalHours;
  if (data.totalHoursWeekly && data.totalHoursWeekly > 0) sectionI.totalHoursWeekly = data.totalHoursWeekly;
  if (data.metodologiaActiva) sectionI.metodologiaActiva = data.metodologiaActiva;
  if (data.teacherName) sectionI.teacherName = data.teacherName;
  if (data.schoolName) sectionI.schoolName = data.schoolName;
  if (data.cct) sectionI.cct = data.cct;
  if (data.municipality) sectionI.municipality = data.municipality;
  if (data.schoolZone) sectionI.schoolZone = data.schoolZone;
  if (data.paecOperationalActivity) sectionI.paecOperationalActivity = data.paecOperationalActivity;
  const initialContent = data.contentJson || (Object.keys(sectionI).length > 0 ? { sectionI } : null);

  const rows = await sql()`
    INSERT INTO plannings (
      teacher_id, uac_name, semester, component,
      curriculum_name, paec_context, extracted_data, status,
      metodologia_activa, content_json
    )
    VALUES (
      ${data.teacherId}::uuid,
      ${data.uacName},
      ${data.semester},
      ${data.component},
      ${data.curriculumName || null},
      ${data.paecContext || null},
      ${data.extractedData ? JSON.stringify(data.extractedData) : null},
      'draft',
      ${data.metodologiaActiva || null},
      ${initialContent ? JSON.stringify(initialContent) : null}
    )
    RETURNING *
  `;
  return rows[0];
}

export async function updatePlanningContent(
  id: string,
  teacherId: string,
  contentJson: object
) {
  const rows = await sql()`
    UPDATE plannings
    SET
      content_json = ${JSON.stringify(contentJson)},
      status = 'generated',
      updated_at = NOW()
    WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
    RETURNING *
  `;
  return rows[0];
}

export async function markPlanningDownloaded(id: string, teacherId: string) {
  await sql()`
    UPDATE plannings
    SET status = 'downloaded', updated_at = NOW()
    WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
  `;
}

export async function deletePlanning(id: string, teacherId: string) {
  await sql()`
    DELETE FROM plannings
    WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
  `;
}

// ─── PDF uploads ─────────────────────────────────────────────────────────────

export async function savePdfUpload(data: {
  teacherId: string;
  planningId?: string;
  filename: string;
  blobUrl: string;
  parsedOk: boolean;
}) {
  const rows = await sql()`
    INSERT INTO uploaded_pdfs (teacher_id, planning_id, filename, blob_url, parsed_ok)
    VALUES (
      ${data.teacherId}::uuid,
      ${data.planningId ? data.planningId : null},
      ${data.filename},
      ${data.blobUrl},
      ${data.parsedOk}
    )
    RETURNING *
  `;
  return rows[0];
}

// ─── Planning Audit Results ──────────────────────────────────────────────────

export async function getAuditResultByPlanningId(planningId: string) {
  const client = sql();
  const rows = await client`
    SELECT *
    FROM audit_results
    WHERE planning_id = ${planningId}::uuid
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

// ─── PR 5.2: SemesterProjectBackbone SSoT ────────────────────────────────────

/**
 * Lee el `SemesterProjectBackbone` persistido a nivel planeación semestral (`plannings.project_backbone_json`).
 * Retorna `null` si aún no existe; lanza error si la columna contiene un payload corrupto.
 */
export async function getPlanningProjectBackbone(
  planningId: string,
  options: { expectedSessionsByBlock?: [number, number, number] } = {}
): Promise<SemesterProjectBackbone | null> {
  const client = sql();
  const rows = await client`
    SELECT project_backbone_json
    FROM plannings
    WHERE id = ${planningId}::uuid
    LIMIT 1
  `;
  const raw = rows[0]?.project_backbone_json;
  if (!raw) return null;

  return assertValidSemesterProjectBackbone(raw, {
    expectedPlanningId: planningId,
    verifyHash: true,
    ...(options.expectedSessionsByBlock
      ? { expectedSessionsByBlock: options.expectedSessionsByBlock }
      : {}),
  });
}

/**
 * Persiste `project_backbone_json` de forma atómica e idempotente:
 * - Por defecto (`forceOverwrite=false`): insert-if-absent cuando es NULL o distinto a `v1`.
 * - En recuperación automática (`forceOverwrite=true` con `expectedPreviousHash`): usa CAS sobre
 *   `COALESCE(project_backbone_json->>'contentHash', '') = expectedPreviousHash` para evitar
 *   que dos bloques concurrentes se sobrescriban mutuamente al recuperar un `v1` inválido/incompatible.
 * - En regeneración manual explícita (`forceOverwrite=true` sin `expectedPreviousHash`): reemplaza incondicionalmente.
 */
export async function savePlanningProjectBackbone(
  planningId: string,
  backbone: SemesterProjectBackbone,
  options: { forceOverwrite?: boolean; expectedPreviousHash?: string } = {}
): Promise<SemesterProjectBackbone> {
  const validated = assertValidSemesterProjectBackbone(backbone, {
    expectedPlanningId: planningId,
    verifyHash: true,
  });
  const client = sql();
  const payload = JSON.stringify(validated);

  if (options.forceOverwrite) {
    if (options.expectedPreviousHash !== undefined) {
      const casRows = await client`
        UPDATE plannings
        SET project_backbone_json = ${payload}::jsonb,
            updated_at = NOW()
        WHERE id = ${planningId}::uuid
          AND (
            project_backbone_json IS NULL
            OR COALESCE(project_backbone_json->>'version', '') <> 'v1'
            OR COALESCE(project_backbone_json->>'contentHash', '') = ${options.expectedPreviousHash}
          )
        RETURNING project_backbone_json
      `;
      if (casRows[0]?.project_backbone_json) {
        return assertValidSemesterProjectBackbone(casRows[0].project_backbone_json, {
          expectedPlanningId: planningId,
          verifyHash: true,
        });
      }
      const existingWinner = await getPlanningProjectBackbone(planningId);
      if (existingWinner) {
        return existingWinner;
      }
      throw new Error(
        `[plannings] No se encontró la planeación ${planningId} o falló CAS al guardar project_backbone_json.`
      );
    }

    const rows = await client`
      UPDATE plannings
      SET project_backbone_json = ${payload}::jsonb,
          updated_at = NOW()
      WHERE id = ${planningId}::uuid
      RETURNING project_backbone_json
    `;
    const saved = rows[0]?.project_backbone_json;
    if (!saved) {
      throw new Error(`[plannings] No se encontró la planeación ${planningId} al guardar project_backbone_json.`);
    }
    return assertValidSemesterProjectBackbone(saved, {
      expectedPlanningId: planningId,
      verifyHash: true,
    });
  }

  const inserted = await client`
    UPDATE plannings
    SET project_backbone_json = ${payload}::jsonb,
        updated_at = NOW()
    WHERE id = ${planningId}::uuid
      AND (
        project_backbone_json IS NULL
        OR COALESCE(project_backbone_json->>'version', '') <> 'v1'
      )
    RETURNING project_backbone_json
  `;

  if (inserted[0]?.project_backbone_json) {
    return assertValidSemesterProjectBackbone(inserted[0].project_backbone_json, {
      expectedPlanningId: planningId,
      verifyHash: true,
    });
  }

  const existing = await getPlanningProjectBackbone(planningId);
  if (existing) {
    return existing;
  }

  throw new Error(`[plannings] No se pudo persistir ni recuperar project_backbone_json para planning ${planningId}.`);
}
