/**
 * src/lib/analytics/pipeline.ts
 * Pipeline de Ingestión y Normalización de Métricas de Calidad Pedagógica (PR 5.3a · Analytics P0)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Principios de operación:
 * - Cero DDL (ALTER TABLE / CREATE INDEX) en tiempo de ejecución HTTP.
 * - Idempotencia respaldada en BD mediante `quality_content_hash` (SHA-256 canónico).
 * - Nunca muta `plannings.updated_at`; registra la marca temporal en `quality_evaluated_at`.
 * - Omisión explícita en autosave (`isAutosave: true`) y tolerancia fail-open si la migración
 *   aún no se ha aplicado en el entorno.
 */

import { createHash } from 'crypto';
import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  evaluatePlanningQuality,
  type PlanningQualityReport,
} from '@/lib/planning/quality-pipeline';
import { emitDomainEvent } from './events';
import type { Planning } from '@/types/planning';
import type { QualityMetric } from '@/types/analytics';

export const PLANNING_QUALITY_COLUMNS = [
  'quality_score',
  'quality_status',
  'quality_checks',
  'quality_content_hash',
  'quality_evaluated_at',
] as const;

export interface IngestPlanningQualityOptions {
  /** Fuerza recálculo y escritura incluso si `quality_content_hash` coincide en BD. */
  force?: boolean;
  /** Cuando true (autosave parcial), omite lecturas y escrituras por completo. */
  isAutosave?: boolean;
  /** Omite la emisión de evento en `domain_events` (útil para backfill masivo). */
  skipDomainEvent?: boolean;
  /** Evalúa y calcula hash sin ejecutar `UPDATE` ni emitir eventos. */
  dryRun?: boolean;
}

export interface PlanningQualitySnapshot {
  report: PlanningQualityReport;
  contentHash: string;
  metric: QualityMetric;
}

let qualitySchemaVerified = false;

export function resetPlanningQualitySchemaCache(): void {
  qualitySchemaVerified = false;
}

/**
 * Verificación de solo lectura (cero DDL) para confirmar que las columnas `quality_*`
 * existen en `public.plannings`. Las columnas deben crearse mediante la migración SQL:
 * `scripts/migrations/2026-12-pr53a-planning-quality-columns.sql`.
 */
export async function ensurePlanningQualityColumns(): Promise<boolean> {
  if (qualitySchemaVerified) return true;
  if (typeof sql !== 'function') return false;

  try {
    const db = sql();
    const rows = await db`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'plannings'
        AND column_name = ANY(${[...PLANNING_QUALITY_COLUMNS]})
    `;

    const present = new Set(
      (Array.isArray(rows) ? rows : []).map((row) =>
        String((row as Record<string, unknown>).column_name)
      )
    );
    const allPresent = PLANNING_QUALITY_COLUMNS.every((col) => present.has(col));
    if (allPresent) {
      qualitySchemaVerified = true;
    }
    return allPresent;
  } catch (error) {
    logger.warn(
      '[AnalyticsPipeline] No se pudieron verificar columnas de calidad en plannings:',
      error
    );
    return false;
  }
}

function canonicalSerialize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalSerialize(item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return (
    '{' +
    keys.map((k) => `${JSON.stringify(k)}:${canonicalSerialize(record[k])}`).join(',') +
    '}'
  );
}

function stripVolatileContentFields(contentJson: unknown): unknown {
  if (!contentJson || typeof contentJson !== 'object' || Array.isArray(contentJson)) {
    return contentJson ?? null;
  }
  const clone: Record<string, unknown> = { ...(contentJson as Record<string, unknown>) };
  delete clone.anexo12Audit;
  delete clone.dbepaAudit;
  return clone;
}

function stripVolatileSequenceFields(sequenceJson: unknown): unknown {
  if (!sequenceJson || typeof sequenceJson !== 'object' || Array.isArray(sequenceJson)) {
    return sequenceJson ?? null;
  }
  const normalized: Record<string, unknown> = {};
  for (const [blockKey, blockVal] of Object.entries(sequenceJson as Record<string, unknown>)) {
    if (blockVal && typeof blockVal === 'object' && !Array.isArray(blockVal)) {
      const blockClone: Record<string, unknown> = { ...(blockVal as Record<string, unknown>) };
      delete blockClone.updatedAt;
      normalized[blockKey] = blockClone;
    } else {
      normalized[blockKey] = blockVal;
    }
  }
  return normalized;
}

/**
 * Calcula un hash SHA-256 determinista sobre los campos pedagógicos de la planeación
 * que determinan su reporte de calidad (excluye metadatos volátiles de auditoría/fechas).
 */
export function computePlanningQualityContentHash(planning: Partial<Planning>): string {
  const payload = {
    uacName: planning.uacName ?? null,
    semester: planning.semester ?? null,
    component: planning.component ?? null,
    curriculumName: planning.curriculumName ?? null,
    metodologiaActiva: planning.metodologiaActiva ?? null,
    paecContext: planning.paecContext ?? null,
    extractedTotalHours: planning.extractedData?.totalHours ?? null,
    contentJson: stripVolatileContentFields(planning.contentJson),
    sequenceJson: stripVolatileSequenceFields(planning.sequenceJson),
  };
  return createHash('sha256').update(canonicalSerialize(payload)).digest('hex');
}

function buildMetricFromReport(
  report: PlanningQualityReport,
  contentHash: string,
  skipped: boolean
): QualityMetric {
  return {
    score: report.score,
    status: report.status as QualityMetric['status'],
    retoSituadoOk: report.checks.retoSituado.score === 4,
    tresSaberesOk: report.checks.tresSaberes.coverageScore === 3,
    coherenciaOk: report.checks.coherenciaMetodologica.isValid,
    horasOk: report.checks.horasPorCorte.isValid,
    evaluatedAt: report.evaluatedAt,
    contentHash,
    skipped,
  };
}

function buildMetricFromPersistedRow(
  row: Record<string, unknown>,
  contentHash: string
): QualityMetric {
  const checks = (row.quality_checks || {}) as Record<string, Record<string, unknown>>;
  const evaluatedAtRaw = row.quality_evaluated_at;
  const evaluatedAt = evaluatedAtRaw
    ? new Date(String(evaluatedAtRaw)).toISOString()
    : new Date().toISOString();

  return {
    score: Number(row.quality_score ?? 0),
    status: String(row.quality_status || 'insuficiente') as QualityMetric['status'],
    retoSituadoOk: Boolean(checks.retoSituado && Number(checks.retoSituado.score) === 4),
    tresSaberesOk: Boolean(checks.tresSaberes && Number(checks.tresSaberes.coverageScore) === 3),
    coherenciaOk: Boolean(checks.coherenciaMetodologica && checks.coherenciaMetodologica.isValid),
    horasOk: Boolean(checks.horasPorCorte && checks.horasPorCorte.isValid),
    evaluatedAt,
    contentHash,
    skipped: true,
  };
}

/**
 * Mapea una fila cruda de `plannings` (snake_case) al subconjunto de `Planning`
 * consumido por el pipeline determinista de calidad.
 */
export function mapDbRowToQualityPlanning(row: Record<string, unknown>): Partial<Planning> {
  return {
    id: row.id as string,
    teacherId: row.teacher_id as string,
    uacName: row.uac_name as string,
    semester: Number(row.semester) || 1,
    component: row.component as string,
    curriculumName: row.curriculum_name as string,
    metodologiaActiva: (row.metodologia_activa || undefined) as string | undefined,
    extractedData: row.extracted_data as Planning['extractedData'],
    paecContext: (row.paec_context || undefined) as string | undefined,
    contentJson: row.content_json as Planning['contentJson'],
    sequenceJson: row.sequence_json as Planning['sequenceJson'],
  } as Partial<Planning>;
}

/**
 * Evalúa deterministamente una planeación en memoria sin escribir en BD.
 */
export function evaluatePlanningQualitySnapshot(
  planning: Partial<Planning>
): PlanningQualitySnapshot {
  const contentHash = computePlanningQualityContentHash(planning);
  const report = evaluatePlanningQuality(planning);
  const metric = buildMetricFromReport(report, contentHash, false);
  return { report, contentHash, metric };
}

function isUndefinedColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  if (record.code === '42703') return true;
  const message = typeof record.message === 'string' ? record.message : '';
  return /column\s+"?quality_/i.test(message) && /does not exist/i.test(message);
}

/**
 * Evalúa y persiste de forma idempotente la calidad pedagógica de una planeación existente.
 *
 * - Si `options.isAutosave === true`, retorna `null` inmediatamente sin consultar ni escribir en BD.
 * - Compara el `quality_content_hash` calculado con el persistido en BD; si coinciden (y no se
 *   solicita `force: true`), omite el `UPDATE` y el evento de dominio (0 escrituras).
 * - Actualiza exclusivamente columnas `quality_*` y `quality_evaluated_at = NOW()`,
 *   sin tocar `updated_at`.
 */
export async function ingestPlanningQuality(
  planningId: string,
  planningData?: Partial<Planning>,
  options: IngestPlanningQualityOptions = {}
): Promise<QualityMetric | null> {
  if (!planningId || options.isAutosave) {
    return null;
  }

  if (typeof sql !== 'function') {
    return null;
  }

  try {
    const db = sql();
    const rows = await db`
      SELECT
        id,
        teacher_id,
        uac_name,
        semester,
        component,
        curriculum_name,
        metodologia_activa,
        extracted_data,
        paec_context,
        content_json,
        sequence_json,
        quality_score,
        quality_status,
        quality_checks,
        quality_content_hash,
        quality_evaluated_at
      FROM plannings
      WHERE id = ${planningId}::uuid
      LIMIT 1
    `;

    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }

    const row = rows[0] as Record<string, unknown>;
    const dbPlanning = mapDbRowToQualityPlanning(row);
    const planning: Partial<Planning> = planningData
      ? {
          ...dbPlanning,
          ...planningData,
          contentJson: planningData.contentJson ?? dbPlanning.contentJson,
          sequenceJson: planningData.sequenceJson ?? dbPlanning.sequenceJson,
        }
      : dbPlanning;

    const contentHash = computePlanningQualityContentHash(planning);
    const persistedHash =
      typeof row.quality_content_hash === 'string' ? row.quality_content_hash : null;

    if (
      !options.force &&
      persistedHash &&
      persistedHash === contentHash &&
      row.quality_score !== null &&
      row.quality_score !== undefined &&
      row.quality_status
    ) {
      return buildMetricFromPersistedRow(row, contentHash);
    }

    // 1. Ejecutar el validador oficial determinista MCCEMS
    const report: PlanningQualityReport = evaluatePlanningQuality(planning);

    if (options.dryRun) {
      return buildMetricFromReport(report, contentHash, false);
    }

    // 2. Persistir exclusivamente en columnas quality_* (NUNCA actualizar updated_at)
    const checksJson = JSON.stringify(report.checks);
    await db`
      UPDATE plannings
      SET
        quality_score = ${report.score},
        quality_status = ${report.status},
        quality_checks = ${checksJson}::jsonb,
        quality_content_hash = ${contentHash},
        quality_evaluated_at = NOW()
      WHERE id = ${planningId}::uuid
    `;

    // 3. Emitir evento de dominio analítico (opcional en backfill masivo)
    if (!options.skipDomainEvent) {
      await emitDomainEvent({
        eventType: 'quality_score_calculated',
        aggregateId: planningId,
        aggregateType: 'planning',
        payload: {
          score: report.score,
          status: report.status,
          contentHash,
          uacName: planning.uacName,
          teacherId: planning.teacherId,
          checks: report.checks,
        },
      });
    }

    return buildMetricFromReport(report, contentHash, false);
  } catch (error) {
    if (isUndefinedColumnError(error)) {
      logger.warn(
        `[AnalyticsPipeline] Columnas quality_* aún no existen en plannings; omitiendo ingesta para ${planningId} hasta aplicar migración PR 5.3a.`
      );
      return null;
    }
    logger.error(
      `[AnalyticsPipeline] Error procesando calidad para planeación ${planningId}:`,
      error
    );
    return null;
  }
}

/**
 * Hook seguro no-bloqueante (fail-open) para invocar desde rutas de guardado,
 * evaluación y sincronización de secuencia sin arriesgar la operación principal.
 */
export async function triggerPlanningQualityIngestion(
  planningId: string | null | undefined,
  options: {
    planningData?: Partial<Planning>;
    isAutosave?: boolean;
    force?: boolean;
  } = {}
): Promise<QualityMetric | null> {
  if (!planningId || options.isAutosave) {
    return null;
  }
  try {
    return await ingestPlanningQuality(planningId, options.planningData, {
      isAutosave: false,
      force: options.force,
    });
  } catch (error) {
    logger.warn(
      `[AnalyticsPipeline] Hook de calidad omitido tras error no crítico en planeación ${planningId}:`,
      error
    );
    return null;
  }
}
