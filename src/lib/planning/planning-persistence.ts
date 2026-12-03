/**
 * planning-persistence.ts — Helper unificado de persistencia y validación pedagógica.
 * SIGPDA-EMS · Gate Pedagógico Dual (Anexo 12 USICAMM + DBEPA Quality Gate)
 *
 * SSoT para la persistencia de planeaciones didácticas.
 * Ejecuta deterministamente tanto el validador del Anexo 12 USICAMM como el Quality Gate
 * DBEPA, incrustando ambos reportes estructurados en `content_json` para consulta directa
 * desde UI, exportaciones y SQL administrativo.
 *
 * Comportamiento de Gate:
 *   - En modo estricto / nueva planeación (isNewOrStrictMode = true):
 *       Si existen fallas críticas de horas o ponderación en Anexo 12, aborta sin persistir.
 *   - En modo permisivo (DUA, ediciones menores, backfill histórico):
 *       Persiste los reportes y emite advertencia sin bloquear al docente.
 */

import type { GeneratedPlanningContent } from '@/types/planning';
import { updatePlanningContent } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  validateAnexo12,
  type Anexo12Check,
  type Anexo12Context,
  type Anexo12Report,
} from '@/lib/planning/anexo12-validator';
import {
  evaluateDBEPA,
  type DBEPAAudit,
} from '@/lib/planning/dbepa-quality-gate';
import {
  recordPlanningVersion,
  type PlanningVersionRecord,
} from '@/lib/planning/planning-versions';
import { triggerPlanningQualityIngestion } from '@/lib/analytics/pipeline';

export interface PersistPlanningOptions {
  /**
   * true = fail-closed: aborta la persistencia si criticalFailures > 0.
   * false (default en DUA y backfill) = persiste con warning.
   */
  isNewOrStrictMode?: boolean;
  context?: Anexo12Context;
  changeSummary?: string;
  createVersionSnapshot?: boolean;
  /** Cuando true (autosave parcial), omite la ingesta de calidad analítica. */
  isAutosave?: boolean;
  /** Permite omitir explícitamente la ingesta de calidad (ej. scripts batch). */
  skipQualityIngestion?: boolean;
}

export interface PersistPlanningResult {
  success: boolean;
  planning?: unknown;
  versionRecord?: PlanningVersionRecord | null;
  anexo12Report: Anexo12Report;
  dbepaReport: DBEPAAudit;
  error?: string;
  criticalFailures?: Anexo12Check[];
}

export async function validateAndPersistPlanningContent(
  planningId: string,
  teacherId: string,
  contentJson: GeneratedPlanningContent | Record<string, unknown>,
  options: PersistPlanningOptions = {}
): Promise<PersistPlanningResult> {
  const content = (contentJson || {}) as Record<string, unknown>;
  const secI = (content.sectionI || {}) as Record<string, unknown>;

  const resolvedUacName =
    options.context?.uacName ||
    (typeof secI.subjectName === 'string' ? secI.subjectName : undefined);
  const resolvedSemester =
    options.context?.semester ||
    (typeof secI.semester === 'number' ? secI.semester : Number(secI.semester) || undefined);

  const validationContext: Anexo12Context = {
    ...options.context,
    uacName: resolvedUacName,
    semester: resolvedSemester,
  };

  // 1. Evaluación Anexo 12 USICAMM (40 criterios normativos)
  const anexo12Report = validateAnexo12(content, validationContext);

  // 2. Evaluación DBEPA Puebla (12 criterios de calidad didáctica)
  const dbepaReport = evaluateDBEPA(content as unknown as GeneratedPlanningContent, {
    uacName: resolvedUacName,
    semester: resolvedSemester,
    subsystem: options.context?.subsystem,
  });

  // 3. Control Fail-Closed ante Fallas Críticas
  if (options.isNewOrStrictMode && anexo12Report.criticalFailures > 0) {
    const criticals = anexo12Report.checks.filter((c) => !c.ok && c.severity === 'critical');
    logger.warn(
      `[validateAndPersistPlanningContent] Persistencia bloqueada (Fail-Closed) para planeación ${planningId}: ${anexo12Report.criticalFailures} fallas críticas en Anexo 12.`
    );
    return {
      success: false,
      anexo12Report,
      dbepaReport,
      error: `La planeación presenta ${anexo12Report.criticalFailures} inconsistencias críticas de conformidad con el Anexo 12 USICAMM.`,
      criticalFailures: criticals,
    };
  }

  // 4. Incrustar reportes de auditoría estructurados dentro del JSON
  content.anexo12Audit = anexo12Report;
  content.dbepaAudit = dbepaReport;

  // 5. Persistencia atómica en Neon PostgreSQL
  try {
    const updated = await updatePlanningContent(planningId, teacherId, content);

    // 6. Registro de Control Documental Inmutable (ISO 21001:2018)
    let versionRecord: PlanningVersionRecord | null = null;
    if (options.createVersionSnapshot !== false) {
      try {
        versionRecord = await recordPlanningVersion({
          planningId,
          teacherId,
          contentJson: content,
          anexo12Score: anexo12Report.score,
          dbepaScore: dbepaReport.score,
          changeSummary:
            options.changeSummary ??
            'Actualización con validación pedagógica dual (Anexo 12 + DBEPA)',
        });
      } catch (vErr) {
        logger.warn(
          `[validateAndPersistPlanningContent] Advertencia: no se pudo registrar la versión histórica para planeación ${planningId}:`,
          vErr
        );
      }
    }

    // 7. Ingesta analítica idempotente por quality_content_hash (nunca en autosave, nunca muta updated_at)
    if (!options.isAutosave && !options.skipQualityIngestion) {
      await triggerPlanningQualityIngestion(planningId, {
        isAutosave: false,
      });
    }

    return {
      success: true,
      planning: updated,
      versionRecord,
      anexo12Report,
      dbepaReport,
    };
  } catch (err) {
    logger.error('[validateAndPersistPlanningContent] Error al actualizar planeación en BD:', err);
    return {
      success: false,
      anexo12Report,
      dbepaReport,
      error: err instanceof Error ? err.message : 'Error interno de base de datos al guardar planeación.',
    };
  }
}
