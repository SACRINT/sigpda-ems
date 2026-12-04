/**
 * Background Job Worker para Generación de Libros de Bloque
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Desacopla la orquestación editorial pesada de los límites de tiempo HTTP:
 * 1. Reclama el trabajo atómicamente con lease_id criptográfico (fencing token).
 * 2. Emite heartbeat periódico (<=30s) para renovar el lease y detectar pérdida de concesión.
 * 3. Temporizador preventivo estricto (270s) para abortar antes del corte forzado de Vercel.
 * 4. Persistencia única e idempotente por jobId en plannings y generation_jobs.
 * 5. Cascada de materiales protegida contra sobrescritura de workers zombies.
 */

import {
  getGenerationJobById,
  claimGenerationJob,
  renewGenerationJobLease,
  updateGenerationJobProgress,
  completeGenerationJob,
  failGenerationJob,
  saveBlockWorkbook,
  saveGenerationJobCheckpoint,
  requeueGenerationJob,
  WorkerLeaseLostError,
  JOB_LEASE_SECONDS,
  JOB_MAX_DURATION_SECONDS,
  type GenerationJob,
} from '@/lib/db';
import { generateBlockWorkTextbook } from './guide-engine/block-guide-orchestrator';
import { SessionPlanExpansionError } from './guide-engine/session-plan-expansion';
import { SessionFinalizationDeficitError } from './guide-engine/session-plan-finalizer';
import { isTransientCapacityError } from './guide-engine/writer-scheduler';
import {
  RepairBudgetExhaustedError,
  SessionDensityDeficiencyError,
} from './guide-engine/writers/session-shard';
import { GenericContentError } from './guide-engine/quality/no-generic-content';
import {
  judgeWorkbookSemanticQuality,
  SemanticQualityJudgeError,
} from './guide-engine/quality/semantic-quality-judge';
import { resolveWorkbookContractVersion } from './editorial/student-content-model';
import { featureFlags } from '@/lib/platform/feature-flags';
import type { WriterOutput } from './guide-engine/writers/writer-contract';
import type { SessionPlan } from '@/types/work-textbook';
import { logger } from '@/lib/logger';

const MAX_CHECKPOINT_REQUEUES = 8;

type MissionWriterType = WriterOutput['type'];
type PartialSessionPlansMap = Partial<Record<MissionWriterType, SessionPlan[]>>;
type PartialNarrativesMap = Partial<Record<MissionWriterType, string>>;

type RetryDirectivesMap = Partial<Record<MissionWriterType, string>>;

interface JobCheckpoint {
  writerOutputs: WriterOutput[];
  partialSessionPlans?: PartialSessionPlansMap;
  partialNarratives?: PartialNarrativesMap;
  retryDirectivesByWriter?: RetryDirectivesMap;
  attempts: number;
  updatedAt: string;
  nextRetryAt?: string;
  /** Reanudar solo con expansión dirigida, conservando los 4 redactores. */
  expandOnly?: boolean;
}

function readCheckpoint(result: unknown): JobCheckpoint | null {
  if (!result || typeof result !== 'object') return null;
  const candidate = result as Record<string, unknown>;
  if (!Array.isArray(candidate.writerOutputs)) return null;
  if (typeof candidate.attempts !== 'number') return null;
  const rawPartials = candidate.partialSessionPlans;
  const partialSessionPlans =
    rawPartials && typeof rawPartials === 'object' && !Array.isArray(rawPartials)
      ? (rawPartials as PartialSessionPlansMap)
      : undefined;
  const rawNarratives = candidate.partialNarratives;
  const partialNarratives =
    rawNarratives && typeof rawNarratives === 'object' && !Array.isArray(rawNarratives)
      ? (rawNarratives as PartialNarrativesMap)
      : undefined;
  const rawDirectives = candidate.retryDirectivesByWriter;
  const retryDirectivesByWriter =
    rawDirectives && typeof rawDirectives === 'object' && !Array.isArray(rawDirectives)
      ? (rawDirectives as RetryDirectivesMap)
      : undefined;
  return {
    writerOutputs: candidate.writerOutputs as WriterOutput[],
    ...(partialSessionPlans ? { partialSessionPlans } : {}),
    ...(partialNarratives ? { partialNarratives } : {}),
    ...(retryDirectivesByWriter ? { retryDirectivesByWriter } : {}),
    attempts: candidate.attempts,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : new Date().toISOString(),
    ...(typeof candidate.nextRetryAt === 'string' ? { nextRetryAt: candidate.nextRetryAt } : {}),
    ...(candidate.expandOnly === true ? { expandOnly: true } : {}),
  };
}

function buildEvictionRetryDirective(error: unknown, errorMsg: string): string | undefined {
  if (/\[CrossContamination\]/i.test(errorMsg)) {
    const fieldsMatch = errorMsg.match(/Campos:\s*(.+)$/i);
    const offendingDetail = fieldsMatch ? fieldsMatch[1].trim().slice(0, 260) : '';
    return (
      `CORRECCIÓN ANTI-CONTAMINACIÓN DISCIPLINAR: El intento anterior fue rechazado por incluir vocabulario de otra disciplina` +
      `${offendingDetail ? ` (${offendingDetail})` : ''}. ` +
      'Redacta nuevamente evitando ESTRICTAMENTE esos términos y empleando únicamente conceptos, instrumentos y vocabulario propios de la asignatura.'
    );
  }
  if (
    error instanceof GenericContentError ||
    /\[NoGenericContent\]|marcadores\s+\[\.\.\.\]|placeholder/i.test(errorMsg)
  ) {
    return (
      'CORRECCIÓN ANTI-PLACEHOLDERS: El intento anterior fue rechazado por contener texto incompleto, ' +
      'marcadores ([completar], [placeholder], [...]) o frases genéricas. Redacta todos los campos íntegros y específicos.'
    );
  }
  if (error instanceof SemanticQualityJudgeError) {
    const summary = error.failedDetails
      .slice(0, 4)
      .map((d) => `S${d.sessionNumber} (${d.layer}): ${d.issues.join('; ')}`)
      .join(' | ')
      .slice(0, 360);
    return (
      `CORRECCIÓN DE GATE SEMÁNTICO V3: La auditoría semántica rechazó el intento anterior (${summary}). ` +
      'Asegura contenido ≥300 palabras, ejemploResuelto ≥220 palabras con pasos explícitos Paso 1..Paso 4 y cierre, ' +
      '2 prácticas de 45–75 palabras con pista útil sin revelar solución, aplicacion ≥45 palabras, ' +
      'aplicacionResuelta de 100–140 palabras en 3 pasos sobre un caso distinto al ejemplo (Jaccard < 0.5) y total 1,160–1,400 palabras.'
    );
  }
  if (error instanceof SessionDensityDeficiencyError) {
    const summary = error.deficits
      .slice(0, 4)
      .map((d) => `S${d.session}: ${d.deficits.join('; ')}`)
      .join(' | ')
      .slice(0, 320);
    return (
      `CORRECCIÓN DE DENSIDAD Y CIERRE DE SESIONES: El intento anterior fue rechazado por incumplir requisitos estructurales (${summary}). ` +
      'Cumple estrictamente la extensión mínima por campo, incluye "Paso 4: Conclusión:" o "Paso 4: Resultado:" con ecuación, valor numérico o expresión formal verificable (en matemáticas/ciencias), 2 prácticas con consigna explícita y sintesisVisual completo.'
    );
  }
  return undefined;
}

function hasAnyPartialSessionPlans(partials?: PartialSessionPlansMap): boolean {
  if (!partials) return false;
  return Object.values(partials).some((plans) => Array.isArray(plans) && plans.length > 0);
}

function hasAnyPartialNarratives(narratives?: PartialNarrativesMap): boolean {
  if (!narratives) return false;
  return Object.values(narratives).some((raw) => typeof raw === 'string' && raw.trim().length > 0);
}

export function isTransientJobError(error: unknown): boolean {
  if (error instanceof RepairBudgetExhaustedError) return true;
  if (isTransientCapacityError(error)) return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return /timeout|econnreset|fetch failed|network|socket|presupuesto.*cr[ií]tico|job_max_duration_seconds|repairbudgetexhausted/i.test(
    msg
  );
}

function computeCooldownBackoffMs(errorMsg: string, isTransient: boolean): number {
  if (!isTransient) return 0;
  const match = errorMsg.match(/restan\s+(\d+)s/i);
  if (match) {
    const remainingSec = parseInt(match[1], 10);
    if (Number.isFinite(remainingSec)) {
      return Math.min(60_000, Math.max(15_000, (remainingSec + 5) * 1000));
    }
  }
  return 50_000;
}

/**
 * Un déficit de volumen es recuperable con expansión dirigida: no debe destruir
 * los 4 redactores del checkpoint. Solo se considera volumen puro si el gate
 * no reporta además placeholders, contenido genérico, fallback, sesiones
 * incompletas, desalineación o calidad insuficiente.
 */
export function isVolumeOnlyBlockIntegrity(errorMsg: string): boolean {
  const lower = errorMsg.toLowerCase();
  if (!lower.includes('blockintegrity') || !lower.includes('palabras_ai=')) {
    return false;
  }
  if (
    /contenido_genérico=|fallbackwords=|sesiones=|alineacion_planeacion=|placeholder|solo \d+ de 4/i.test(
      errorMsg
    )
  ) {
    return false;
  }

  // Solo un déficit es recuperable expandiendo sesiones. Un exceso debe
  // compactarse o regenerarse: expandOnly lo agravaría en cada reintento.
  const volumeMatch = lower.match(/palabras_ai=(\d+)\/(\d+)(?:-(\d+))?/);
  if (!volumeMatch) return false;
  const aiWords = Number.parseInt(volumeMatch[1], 10);
  const maxWords = Number.parseInt(volumeMatch[3] ?? volumeMatch[2], 10);
  if (!Number.isFinite(aiWords) || !Number.isFinite(maxWords)) return false;
  return aiWords < maxWords;
}

const MISSION_WRITER_TYPES: readonly MissionWriterType[] = [
  'foundation',
  'lab',
  'project',
  'evaluation',
];

function extractListedMissionTypes(errorMsgLower: string): MissionWriterType[] {
  const listMatch = errorMsgLower.match(
    /misiones\s+(?:debajo\s+del\s+m[ií]nimo|deficientes)\s*:\s*([^.\n]+)/i
  );
  if (!listMatch) return [];
  const raw = listMatch[1];
  const found = new Set<MissionWriterType>();
  for (const m of MISSION_WRITER_TYPES) {
    if (new RegExp(`\\b${m}\\b`, 'i').test(raw)) {
      found.add(m);
    }
  }
  return Array.from(found);
}

function resolveOwnersBySessionNumbers(
  sessionNumbers: number[],
  writers: WriterOutput[]
): MissionWriterType[] {
  if (sessionNumbers.length === 0) return [];
  const counts = new Map<MissionWriterType, number>();
  for (const writer of writers) {
    const covered = writer.section?.coveredSessions ?? [];
    const matches = sessionNumbers.filter((s) => covered.includes(s)).length;
    if (matches > 0) {
      counts.set(writer.type, (counts.get(writer.type) ?? 0) + matches);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([type]) => type);
}

function pickLowestWordCountWriter(writers: WriterOutput[]): MissionWriterType[] {
  const sorted = [...writers].sort((a, b) => (a.wordCount || 0) - (b.wordCount || 0));
  return sorted[0]?.type ? [sorted[0].type] : [];
}

/**
 * Resuelve el redactor propietario a partir de las sesiones realmente cubiertas
 * por cada writer (o lista explícita de misiones deficientes). Sin rangos
 * hardcodeados: un bloque de 24 sesiones no asume qué sesiones pertenecen a evaluación.
 */
function detectFailedWriterFromMessage(errorMsgLower: string): MissionWriterType | null {
  const quotedRedactor = errorMsgLower.match(/el\s+redactor\s+["']?(foundation|lab|project|evaluation)["']?/i);
  if (quotedRedactor) return quotedRedactor[1].toLowerCase() as MissionWriterType;

  const placeholderList = errorMsgLower.match(/redactores\s+con\s+placeholders\s*:\s*([^.)\n]+)/i);
  if (placeholderList) {
    for (const m of MISSION_WRITER_TYPES) {
      if (new RegExp(`\\b${m}\\b`, 'i').test(placeholderList[1])) {
        return m;
      }
    }
  }

  const bracketedWriter = errorMsgLower.match(/\[(foundation|lab|project|evaluation)\]/i);
  if (bracketedWriter) return bracketedWriter[1].toLowerCase() as MissionWriterType;

  if (errorMsgLower.includes('foundationwriter') || errorMsgLower.includes('misión 1:') || errorMsgLower.includes('mision 1:')) {
    return 'foundation';
  }
  if (errorMsgLower.includes('labwriter') || errorMsgLower.includes('misión 2:') || errorMsgLower.includes('mision 2:')) {
    return 'lab';
  }
  if (errorMsgLower.includes('projectwriter') || errorMsgLower.includes('misión 3:') || errorMsgLower.includes('mision 3:')) {
    return 'project';
  }
  if (errorMsgLower.includes('evaluationwriter') || errorMsgLower.includes('misión 4:') || errorMsgLower.includes('mision 4:')) {
    return 'evaluation';
  }
  return null;
}

export function resolvePostRedactionEvictionTarget(
  errorMsgLower: string,
  writers: WriterOutput[]
): MissionWriterType | null {
  const explicitWriter = detectFailedWriterFromMessage(errorMsgLower);
  if (explicitWriter) {
    return explicitWriter;
  }

  const affectedSessions = Array.from(
    errorMsgLower.matchAll(/sesi[oó]n(?:es)?(?:\s+afectadas?|\s+sin\s+pr[aá]ctica)?[:\s]+([\d,\sy]+)/gi)
  ).flatMap((match) =>
    (match[1].match(/\d+/g) ?? []).map((n) => parseInt(n, 10)).filter(Number.isFinite)
  );

  if (affectedSessions.length > 0) {
    const owners = resolveOwnersBySessionNumbers(affectedSessions, writers);
    if (owners.length > 0) return owners[0];
  }

  const listedMissions = extractListedMissionTypes(errorMsgLower);
  if (listedMissions.length > 0) {
    const ranked = writers
      .filter((w) => listedMissions.includes(w.type))
      .sort((a, b) => (a.wordCount || 0) - (b.wordCount || 0));
    return ranked[0]?.type ?? listedMissions[0];
  }

  if (errorMsgLower.includes('evaluation') || errorMsgLower.includes('rúbrica') || errorMsgLower.includes('rubric')) {
    return 'evaluation';
  }
  if (errorMsgLower.includes('project') || errorMsgLower.includes('proyecto')) {
    return 'project';
  }
  return null;
}

export interface PostRedactionRecoveryPlan {
  mode: 'expand_only' | 'evict' | 'none';
  evictedTypes: MissionWriterType[];
}

/**
 * Decide recuperación determinista para fallos de expansión/cierre/integridad:
 * - Si es déficit de volumen puro y aún no se probó `expandOnly`, preserva los 4
 *   redactores y activa `expandOnly` para dar todo el presupuesto al expansor.
 * - Si `expandOnly` ya se intentó sin éxito, hubo fallos de lote o faltan prácticas,
 *   evicta únicamente las misiones deficientes/afectadas y apaga `expandOnly` para
 *   regenerarlas desde cero.
 */
export function resolvePostRedactionRecoveryPlan(
  error: unknown,
  errorMsg: string,
  writers: WriterOutput[],
  alreadyExpandOnly: boolean
): PostRedactionRecoveryPlan {
  if (error instanceof SemanticQualityJudgeError) {
    const owners = resolveOwnersBySessionNumbers(error.failedSessions, writers);
    return owners.length > 0
      ? { mode: 'evict', evictedTypes: owners }
      : { mode: 'none', evictedTypes: [] };
  }
  if (error instanceof SessionDensityDeficiencyError) {
    return { mode: 'evict', evictedTypes: [error.missionType] };
  }

  if (error instanceof SessionPlanExpansionError) {
    const targets =
      error.deficientMissions.length > 0
        ? error.deficientMissions
        : pickLowestWordCountWriter(writers);
    if (!alreadyExpandOnly && error.failedBatches === 0 && error.finalWords < error.targetMinWords) {
      return { mode: 'expand_only', evictedTypes: [] };
    }
    return targets.length > 0
      ? { mode: 'evict', evictedTypes: targets }
      : { mode: 'none', evictedTypes: [] };
  }

  if (error instanceof SessionFinalizationDeficitError) {
    if (error.sessionsWithoutPractice.length > 0) {
      const owners = resolveOwnersBySessionNumbers(error.sessionsWithoutPractice, writers);
      const targets = Array.from(new Set([...owners, ...error.underTargetMissions]));
      return targets.length > 0
        ? { mode: 'evict', evictedTypes: targets }
        : { mode: 'none', evictedTypes: [] };
    }
    if (!alreadyExpandOnly && error.totalWords < error.targetMinWords) {
      return { mode: 'expand_only', evictedTypes: [] };
    }
    const targets =
      error.underTargetMissions.length > 0
        ? error.underTargetMissions
        : pickLowestWordCountWriter(writers);
    return targets.length > 0
      ? { mode: 'evict', evictedTypes: targets }
      : { mode: 'none', evictedTypes: [] };
  }

  const volumeOnly = isVolumeOnlyBlockIntegrity(errorMsg);
  if (volumeOnly) {
    if (!alreadyExpandOnly) {
      return { mode: 'expand_only', evictedTypes: [] };
    }
    const fallbackTargets = pickLowestWordCountWriter(writers);
    return fallbackTargets.length > 0
      ? { mode: 'evict', evictedTypes: fallbackTargets }
      : { mode: 'none', evictedTypes: [] };
  }

  const singleTarget = resolvePostRedactionEvictionTarget(errorMsg.toLowerCase(), writers);
  return singleTarget
    ? { mode: 'evict', evictedTypes: [singleTarget] }
    : { mode: 'none', evictedTypes: [] };
}

export async function processGenerationJob(
  jobId: string,
  providedLeaseId?: string
): Promise<GenerationJob | null> {
  let job = await getGenerationJobById(jobId);
  if (!job) {
    logger.error(`[job-worker] Job ${jobId} no encontrado`);
    return null;
  }

  // Si ya terminó satisfactoriamente, retornar de inmediato (idempotencia)
  if (job.status === 'completed') {
    return job;
  }

  let leaseId = providedLeaseId;

  // Si no se proporcionó leaseId o el job sigue pending/stale, adquirir el lease atómicamente
  if (!leaseId) {
    const claimed = await claimGenerationJob(jobId, JOB_LEASE_SECONDS);
    if (!claimed || !claimed.lease_id) {
      logger.warn(`[job-worker] No se pudo reclamar el job ${jobId} (ya reclamado con lease activo).`);
      return job;
    }
    job = claimed;
    leaseId = claimed.lease_id;
  }

  const checkpoint = readCheckpoint(job.result);
  let checkpointState: JobCheckpoint = checkpoint ?? {
    writerOutputs: [],
    attempts: 0,
    updatedAt: new Date().toISOString(),
  };
  const previousWriterOutputs = checkpointState.writerOutputs;

  if (checkpointState.attempts >= MAX_CHECKPOINT_REQUEUES) {
    const errorMsg = `Se agotaron los reintentos de reanudación (${MAX_CHECKPOINT_REQUEUES}) para el job ${jobId}.`;
    await failGenerationJob(jobId, errorMsg, leaseId).catch((failErr) =>
      logger.error(`[job-worker] No se pudo marcar job como fallido:`, failErr)
    );
    throw new Error(errorMsg);
  }

  logger.info(`[job-worker] Iniciando procesamiento de job ${jobId} (lease: ${leaseId}, Planeación: ${job.planning_id}, Bloque: ${job.block_index}, redactores recuperados: ${previousWriterOutputs.length})...`);

  // Marcar en running si estaba en pending
  if (job.status === 'pending') {
    await updateGenerationJobProgress(
      jobId,
      {
        status: 'running',
        progress: 5,
        current_phase: 'analyzing',
        current_step: 'Iniciando pipeline de agentes curriculares...',
      },
      leaseId
    );
  }

  const abortController = new AbortController();
  let leaseLost = false;

  // 1. Heartbeat en segundo plano (cada 25 s) para renovar el lease y detectar fencing sin solapamiento
  let isRenewing = false;
  const heartbeatInterval = setInterval(async () => {
    if (isRenewing || leaseLost || abortController.signal.aborted) return;
    isRenewing = true;
    try {
      const renewed = await renewGenerationJobLease(jobId, leaseId!, JOB_LEASE_SECONDS);
      if (!renewed) {
        leaseLost = true;
        logger.warn(`[job-worker] Heartbeat falló para job ${jobId}: lease revocado o expirado.`);
        abortController.abort(new WorkerLeaseLostError(`Lease revocado para job ${jobId}`));
        clearInterval(heartbeatInterval);
      }
    } catch (hbErr) {
      logger.warn(`[job-worker] Error renovando lease de job ${jobId}:`, hbErr);
    } finally {
      isRenewing = false;
    }
  }, 25_000);

  // 2. Timeout real preventivo (270 segundos) para abortar antes del corte de 300s de Vercel
  const maxDurationTimeout = setTimeout(() => {
    logger.warn(`[job-worker] Límite de ${JOB_MAX_DURATION_SECONDS}s alcanzado para job ${jobId}. Abortando pipeline...`);
    abortController.abort(new Error(`JOB_MAX_DURATION_SECONDS (${JOB_MAX_DURATION_SECONDS}s) alcanzado`));
  }, JOB_MAX_DURATION_SECONDS * 1000);

  // Presupuesto máximo del orquestador (240s = 270s - 30s) para ensamblar y persistir antes del corte
  const maxBudgetMs = (JOB_MAX_DURATION_SECONDS - 30) * 1000;

  let checkpointQueue = Promise.resolve();
  const persistCheckpoint = (incomingOutputs: WriterOutput[]): Promise<void> => {
    const snapshot = [...incomingOutputs];
    checkpointQueue = checkpointQueue
      .catch(() => undefined)
      .then(async () => {
        if (leaseLost) return;
        const mergedByType = new Map<MissionWriterType, WriterOutput>();
        for (const w of checkpointState.writerOutputs) {
          if (w?.type) mergedByType.set(w.type, w);
        }
        const nextPartials: PartialSessionPlansMap = {
          ...(checkpointState.partialSessionPlans ?? {}),
        };
        const nextNarratives: PartialNarrativesMap = {
          ...(checkpointState.partialNarratives ?? {}),
        };
        const nextDirectives: RetryDirectivesMap = {
          ...(checkpointState.retryDirectivesByWriter ?? {}),
        };
        for (const w of snapshot) {
          if (w?.type) {
            mergedByType.set(w.type, w);
            delete nextPartials[w.type];
            delete nextNarratives[w.type];
            delete nextDirectives[w.type];
          }
        }
        checkpointState = {
          writerOutputs: Array.from(mergedByType.values()),
          ...(Object.keys(nextPartials).length > 0 ? { partialSessionPlans: nextPartials } : {}),
          ...(Object.keys(nextNarratives).length > 0 ? { partialNarratives: nextNarratives } : {}),
          ...(Object.keys(nextDirectives).length > 0 ? { retryDirectivesByWriter: nextDirectives } : {}),
          attempts: checkpointState.attempts,
          updatedAt: new Date().toISOString(),
          ...(checkpointState.expandOnly ? { expandOnly: true } : {}),
        };
        await saveGenerationJobCheckpoint(
          jobId,
          checkpointState as unknown as Record<string, unknown>,
          leaseId
        );
      });
    return checkpointQueue;
  };

  const persistPartialSessionPlans = (
    writerType: MissionWriterType,
    plans: SessionPlan[]
  ): Promise<void> => {
    const snapshot = [...plans];
    checkpointQueue = checkpointQueue
      .catch(() => undefined)
      .then(async () => {
        if (leaseLost) return;
        if (checkpointState.writerOutputs.some((w) => w.type === writerType)) return;
        const nextPartials: PartialSessionPlansMap = {
          ...(checkpointState.partialSessionPlans ?? {}),
          [writerType]: snapshot,
        };
        checkpointState = {
          writerOutputs: checkpointState.writerOutputs,
          partialSessionPlans: nextPartials,
          ...(checkpointState.partialNarratives
            ? { partialNarratives: checkpointState.partialNarratives }
            : {}),
          ...(checkpointState.retryDirectivesByWriter
            ? { retryDirectivesByWriter: checkpointState.retryDirectivesByWriter }
            : {}),
          attempts: checkpointState.attempts,
          updatedAt: new Date().toISOString(),
          ...(checkpointState.expandOnly ? { expandOnly: true } : {}),
        };
        await saveGenerationJobCheckpoint(
          jobId,
          checkpointState as unknown as Record<string, unknown>,
          leaseId
        );
      });
    return checkpointQueue;
  };

  const persistPartialNarrative = (
    writerType: MissionWriterType,
    rawNarrativeJson: string
  ): Promise<void> => {
    checkpointQueue = checkpointQueue
      .catch(() => undefined)
      .then(async () => {
        if (leaseLost) return;
        if (checkpointState.writerOutputs.some((w) => w.type === writerType)) return;
        const nextNarratives: PartialNarrativesMap = {
          ...(checkpointState.partialNarratives ?? {}),
          [writerType]: rawNarrativeJson,
        };
        checkpointState = {
          writerOutputs: checkpointState.writerOutputs,
          ...(checkpointState.partialSessionPlans
            ? { partialSessionPlans: checkpointState.partialSessionPlans }
            : {}),
          partialNarratives: nextNarratives,
          ...(checkpointState.retryDirectivesByWriter
            ? { retryDirectivesByWriter: checkpointState.retryDirectivesByWriter }
            : {}),
          attempts: checkpointState.attempts,
          updatedAt: new Date().toISOString(),
          ...(checkpointState.expandOnly ? { expandOnly: true } : {}),
        };
        await saveGenerationJobCheckpoint(
          jobId,
          checkpointState as unknown as Record<string, unknown>,
          leaseId
        );
      });
    return checkpointQueue;
  };

  try {
    // Ejecutar el orquestador editorial completo (con persistWorkbook: false para persistencia única)
    const workbook = await generateBlockWorkTextbook(
      job.planning_id,
      job.block_index,
      {
        jobId,
        leaseId,
        signal: abortController.signal,
        persistWorkbook: false,
        maxBudgetMs,
        // Misma ruta editorial que la regeneración offline: expande sesiones
        // deficientes solo si queda presupuesto suficiente (ver orquestador).
        expandDeficientSessions: true,
        expandOnly: checkpointState.expandOnly === true,
        previousWriterOutputs,
        previousPartialSessionPlans: checkpointState.partialSessionPlans,
        previousPartialNarratives: checkpointState.partialNarratives,
        retryDirectivesByWriter: checkpointState.retryDirectivesByWriter,
        onCheckpoint: persistCheckpoint,
        onPartialSessionPlansCheckpoint: persistPartialSessionPlans,
        onPartialNarrativeCheckpoint: persistPartialNarrative,
      }
    );

    const jobStartedAtMs = job.started_at ? new Date(job.started_at).getTime() : NaN;
    workbook.generationStartedAt =
      workbook.generationStartedAt ||
      (Number.isFinite(jobStartedAtMs)
        ? new Date(jobStartedAtMs).toISOString()
        : new Date().toISOString());
    workbook.generationDurationMs =
      workbook.generationDurationMs ??
      (Number.isFinite(jobStartedAtMs) ? Math.max(0, Date.now() - jobStartedAtMs) : undefined);
    workbook.generationAttempts =
      workbook.generationAttempts ?? checkpointState.attempts + 1;

    // 0. Gate Semántico v3 (PR 4.7.2): Capa 1 determinista + Capa 2 Juez IA en modo `sampled`
    //    Desacoplado de HTTP: corre solo aquí en job-worker (y en CLI --judge-all) bajo QUALITY_GATE_V3_ENABLED.
    const hasSessionPlans = (workbook.missions ?? []).some(
      (m) => Array.isArray(m?.sessionPlans) && m.sessionPlans.length > 0
    );
    if (
      featureFlags.isEnabled('QUALITY_GATE_V3_ENABLED') &&
      resolveWorkbookContractVersion(workbook) === 'v3' &&
      hasSessionPlans
    ) {
      const elapsedJobMs = Number.isFinite(jobStartedAtMs) ? Math.max(0, Date.now() - jobStartedAtMs) : 0;
      const remainingForJudgeMs = Math.max(0, (JOB_MAX_DURATION_SECONDS - 20) * 1000 - elapsedJobMs);
      const judgeResult = await judgeWorkbookSemanticQuality(workbook, {
        mode: 'sampled',
        teacherId: job.teacher_id,
        uacName: workbook.coverData?.subjectName || '',
        signal: abortController.signal,
        remainingBudgetMs: remainingForJudgeMs,
        failClosed: true,
      });
      logger.info(
        `[job-worker] Gate Semántico v3 (${judgeResult.summary.judgeStatus}) en bloque ${job.block_index}: ` +
          `score=${judgeResult.summary.score}, juzgadas=${judgeResult.judgedCount}/${judgeResult.totalSessions}, ` +
          `caché=${judgeResult.cachedJudgedCount}, omitidasPorPresupuesto=${judgeResult.skippedDueToBudgetCount}.`
      );
    }

    // 1 y 2. Persistencia atómica por bloque cuando hay Evaluación Diversificada PR 5.1;
    //        en ruta legacy conserva exactamente saveBlockWorkbook + cascadeBlockMaterials.
    if (workbook.evaluationSection?.diversifiedPlan) {
      const [{ cascadeBlockMaterials }, { getTransientEvaluationDocuments }] = await Promise.all([
        import('@/lib/guide-engine/cascade-block-materials'),
        import('@/lib/guide-engine/evaluation-instrument-generator'),
      ]);
      const atomicResult = await cascadeBlockMaterials(
        job.planning_id,
        job.block_index,
        workbook,
        job.teacher_id,
        {
          jobId,
          leaseId,
          uacName: workbook.coverData?.subjectName || '',
          failOnAnyError: true,
          persistWorkbookAtomically: true,
          diversifiedEvaluationDocuments: getTransientEvaluationDocuments(workbook),
        }
      );
      if (!atomicResult.success || (atomicResult.review && !atomicResult.review.ok)) {
        const errorCodes = (atomicResult.review?.errors ?? []).map((e) => e.code).join(', ');
        throw new Error(
          `[job-worker] Persistencia atómica PR 5.1 abortada en bloque ${job.block_index} (job ${jobId}): ` +
            `${errorCodes || atomicResult.error || 'error estructural'}`
        );
      }
    } else {
      const saveResult = await saveBlockWorkbook(job.planning_id, job.block_index, workbook, jobId, leaseId);
      if (!saveResult.success) {
        throw new Error(`Fallo al persistir workbook: ${saveResult.error || 'error de concurrencia'}`);
      }

      const { cascadeBlockMaterials } = await import('@/lib/guide-engine/cascade-block-materials');
      const cascadeResult = await cascadeBlockMaterials(job.planning_id, job.block_index, workbook, job.teacher_id, {
        jobId,
        leaseId,
        uacName: workbook.coverData?.subjectName || '',
      });
      if (
        !cascadeResult.success ||
        (cascadeResult.omitted && cascadeResult.omitted.length > 0) ||
        (cascadeResult.review && !cascadeResult.review.ok)
      ) {
        const errorCodes = (cascadeResult.review?.errors ?? []).map((e) => e.code).join(', ');
        logger.error(
          `[job-worker] Revisión R1 detectó inconsistencias en materiales del bloque ${job.block_index} (job ${jobId}): ` +
            `omitidos=[${(cascadeResult.omitted ?? []).join(', ')}], errores=[${errorCodes || cascadeResult.error || 'desconocido'}].`
        );
      }
    }

    // 3. Marcar el job como completado con fencing de leaseId
    await completeGenerationJob(jobId, workbook, leaseId);

    logger.info(`[job-worker] Job ${jobId} completado exitosamente con ${workbook.totalWords} palabras (versión v${workbook.version}).`);

    return await getGenerationJobById(jobId);
  } catch (error: unknown) {
    if (leaseLost) {
      logger.warn(`[job-worker] Worker descartó finalización de job ${jobId} porque perdió el lease ante otro worker.`);
      return null;
    }

    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.error(`[job-worker] Falló job ${jobId}:`, error);

    await checkpointQueue.catch(() => undefined);

    const transientError = isTransientJobError(error);
    const hasProgress =
      checkpointState.writerOutputs.length > 0 ||
      hasAnyPartialSessionPlans(checkpointState.partialSessionPlans) ||
      hasAnyPartialNarratives(checkpointState.partialNarratives);
    const canResume =
      (hasProgress || transientError) &&
      checkpointState.attempts + 1 < MAX_CHECKPOINT_REQUEUES;

    if (canResume) {
      let writersToKeep = [...checkpointState.writerOutputs];
      const nextPartials = checkpointState.partialSessionPlans
        ? { ...checkpointState.partialSessionPlans }
        : undefined;
      const nextNarratives = checkpointState.partialNarratives
        ? { ...checkpointState.partialNarratives }
        : undefined;
      const nextDirectives: RetryDirectivesMap = {
        ...(checkpointState.retryDirectivesByWriter ?? {}),
      };
      const shouldResolveRecovery =
        !transientError &&
        (writersToKeep.length >= 4 ||
          error instanceof SemanticQualityJudgeError ||
          error instanceof SessionDensityDeficiencyError ||
          error instanceof GenericContentError ||
          hasAnyPartialSessionPlans(nextPartials) ||
          hasAnyPartialNarratives(nextNarratives));
      const recovery = shouldResolveRecovery
        ? resolvePostRedactionRecoveryPlan(
            error,
            errorMsg,
            writersToKeep,
            checkpointState.expandOnly === true
          )
        : { mode: 'none' as const, evictedTypes: [] as MissionWriterType[] };

      if (shouldResolveRecovery) {
        if (recovery.mode === 'expand_only') {
          logger.warn(
            `[job-worker] Déficit de volumen en job ${jobId}; se conservan los 4 redactores y se reintentará solo con expansión dirigida.`
          );
        } else if (recovery.mode === 'evict' && recovery.evictedTypes.length > 0) {
          const evictedSet = new Set(recovery.evictedTypes);
          writersToKeep = writersToKeep.filter((w) => !evictedSet.has(w.type));
          const retryDirective = buildEvictionRetryDirective(error, errorMsg);
          for (const t of evictedSet) {
            if (nextPartials) {
              delete nextPartials[t];
            }
            if (nextNarratives) {
              delete nextNarratives[t];
            }
            if (retryDirective) {
              nextDirectives[t] = retryDirective;
            }
          }
          logger.warn(
            `[job-worker] Error de validación/contenido detectado en job ${jobId}; descartando redactor(es) '${recovery.evictedTypes.join(', ')}' del checkpoint para forzar regeneración fresca en el reintento.`
          );
        } else if ((nextPartials || nextNarratives) && writersToKeep.length < 4) {
          const completedTypes = new Set(writersToKeep.map((w) => w.type));
          if (nextPartials) {
            for (const key of Object.keys(nextPartials) as MissionWriterType[]) {
              if (!completedTypes.has(key)) {
                delete nextPartials[key];
              }
            }
          }
          if (nextNarratives) {
            for (const key of Object.keys(nextNarratives) as MissionWriterType[]) {
              if (!completedTypes.has(key)) {
                delete nextNarratives[key];
              }
            }
          }
          logger.warn(
            `[job-worker] Error no transitorio durante redacción en job ${jobId}; se limpian sesiones parciales pendientes conservando ${writersToKeep.length} redactor(es) completos.`
          );
        } else {
          logger.warn(
            `[job-worker] Error post-redacción sin propietario identificable en job ${jobId}; se conservan los 4 redactores para evitar evicción arbitraria.`
          );
        }
      }

      const backoffMs = computeCooldownBackoffMs(errorMsg, transientError);
      const nextRetryAt =
        backoffMs > 0 ? new Date(Date.now() + backoffMs).toISOString() : undefined;
      const resumeStep =
        backoffMs > 0
          ? `Esperando enfriamiento de APIs IA (~${Math.ceil(backoffMs / 1000)}s) antes de reanudar desde checkpoint...`
          : undefined;

      const nextExpandOnly =
        recovery.mode === 'expand_only' ||
        (transientError && checkpointState.expandOnly === true);
      const nextCheckpoint: JobCheckpoint = {
        writerOutputs: writersToKeep,
        ...(nextPartials && Object.keys(nextPartials).length > 0
          ? { partialSessionPlans: nextPartials }
          : {}),
        ...(nextNarratives && Object.keys(nextNarratives).length > 0
          ? { partialNarratives: nextNarratives }
          : {}),
        ...(Object.keys(nextDirectives).length > 0
          ? { retryDirectivesByWriter: nextDirectives }
          : {}),
        attempts: checkpointState.attempts + 1,
        updatedAt: new Date().toISOString(),
        ...(nextRetryAt ? { nextRetryAt } : {}),
        ...(nextExpandOnly ? { expandOnly: true } : {}),
      };
      try {
        const partialCount = nextPartials
          ? Object.values(nextPartials).reduce((acc, list) => acc + (list?.length ?? 0), 0)
          : 0;
        const resumeProgress = Math.min(
          65,
          25 + nextCheckpoint.writerOutputs.length * 10 + (partialCount > 0 ? 5 : 0)
        );
        const requeued = await requeueGenerationJob(
          jobId,
          nextCheckpoint as unknown as Record<string, unknown>,
          leaseId,
          resumeProgress,
          resumeStep
        );
        if (requeued) {
          logger.warn(
            `[job-worker] Job ${jobId} reencolado con ${nextCheckpoint.writerOutputs.length} redactores y ${partialCount} sesiones parciales (reintento ${nextCheckpoint.attempts}/${MAX_CHECKPOINT_REQUEUES}${backoffMs > 0 ? `, backoff ${Math.ceil(backoffMs / 1000)}s` : ''}).`
          );
          return await getGenerationJobById(jobId);
        }
      } catch (requeueErr) {
        logger.error(`[job-worker] No se pudo reencolar job ${jobId}:`, requeueErr);
      }
    }

    await failGenerationJob(jobId, errorMsg, leaseId).catch((failErr) =>
      logger.error(`[job-worker] No se pudo marcar job como fallido:`, failErr)
    );

    throw error;
  } finally {
    clearInterval(heartbeatInterval);
    clearTimeout(maxDurationTimeout);
  }
}
