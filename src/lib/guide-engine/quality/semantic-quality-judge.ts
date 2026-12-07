/**
 * semantic-quality-judge.ts — Capa 2 (Juez IA Adversarial Desacoplado · PR 4.7.2)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * REGLAS ESTRICTAS DE ARQUITECTURA:
 * 1. NUNCA debe importarse desde `src/lib/editorial/*` ni desde rutas HTTP de exportación
 *    (`/api/pdf/*`, `/api/docx/*`). El juez IA corre ÚNICAMENTE en:
 *    - `job-worker.ts` en modo `sampled` (muestreo determinista por misión)
 *    - `scripts/audit-editorial-quality.ts` en modo `--judge-all` (auditoría 100 % offline)
 * 2. Ejecuta siempre la Capa 1 determinista (`evaluateSessionSemanticQualityV3`) primero:
 *    cero tokens desperdiciados en sesiones que ya incumplen umbrales deterministas.
 * 3. Caché por `contentHash`: si la sesión ya tiene un `qualityAudit` con el mismo hash y
 *    `judgeStatus === 'judged'`, reutiliza el veredicto sin volver a invocar IA.
 * 4. Honestidad de estado:
 *    - `sampled` reporta `WorkbookQualitySummary.judgeStatus = 'sampled'` (nunca `'judged'`
 *      salvo que el 100 % de las sesiones del bloque hayan sido juzgadas).
 *    - `--judge-all` exige 100 % de sesiones juzgadas y aprobadas para `verified100Percent`.
 * 5. Sin tercer reparador: si una sesión falla, lanza `SemanticQualityJudgeError` para que
 *    `job-worker.ts` aplique su mecanismo existente de evicción selectiva + checkpoint.
 */

import { z } from 'zod';
import {
  DEFAULT_STANDARD_MODEL,
  generateWithRotation,
} from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import {
  buildDeterministicSessionQualityAudit,
  computeSessionContentHash,
  evaluateSessionSemanticQualityV3,
  summarizeWorkbookQuality,
} from '@/lib/editorial/semantic-quality-contract';
import { resolveWorkbookContractVersion } from '@/lib/editorial/student-content-model';
import { isTransientCapacityError } from '@/lib/guide-engine/writer-scheduler';
import { logger } from '@/lib/logger';
import type {
  ActiveWorkTextbook,
  SessionPlan,
  SessionQualityAudit,
  WorkbookQualitySummary,
} from '@/types/work-textbook';

export const SEMANTIC_JUDGE_MIN_PASS_SCORE = 75;
export const SEMANTIC_JUDGE_SCORE_TOLERANCE = 2;
export const SEMANTIC_JUDGE_MIN_REMAINING_BUDGET_MS = 20_000;

export type SemanticJudgeMode = 'sampled' | 'all';

const JudgeDimensionsSchema = z.object({
  coherenciaTematica: z.number().min(0).max(20),
  rigorEjemploResuelto: z.number().min(0).max(20),
  independenciaAplicacionResuelta: z.number().min(0).max(20),
  calidadPracticaYPrivacidad: z.number().min(0).max(20),
  vozEstudianteYCeroRelleno: z.number().min(0).max(20),
});

const JudgeResponseSchema = z.object({
  passed: z.boolean(),
  score: z.number().min(0).max(100),
  dimensions: JudgeDimensionsSchema,
  criticalIssues: z.array(z.string()).default([]),
});

export interface FailedSessionJudgeDetail {
  sessionNumber: number;
  layer: 'deterministic' | 'ai_judge';
  score: number;
  issues: string[];
}

/**
 * Error fail-closed cuando una o más sesiones v3 fallan la Capa 1 determinista o el
 * Juez Semántico IA (Capa 2). Permite que `job-worker.ts` evicte selectivamente solo
 * al redactor propietario usando el sistema de checkpoints existente.
 */
export class SemanticQualityJudgeError extends Error {
  readonly failedSessions: number[];
  readonly failedDetails: FailedSessionJudgeDetail[];

  constructor(params: {
    uacName: string;
    blockIndex: number;
    failedDetails: FailedSessionJudgeDetail[];
  }) {
    const failedSessions = params.failedDetails.map((d) => d.sessionNumber);
    const summary = params.failedDetails
      .slice(0, 5)
      .map((d) => `S${d.sessionNumber} [${d.layer}, ${d.score}/100]: ${d.issues.join('; ')}`)
      .join(' | ');
    super(
      `[SemanticQualityGate] Bloque ${params.blockIndex} de "${params.uacName}" rechazado en sesiones ${failedSessions.join(', ')}: ${summary}`,
    );
    this.name = 'SemanticQualityJudgeError';
    this.failedSessions = failedSessions;
    this.failedDetails = params.failedDetails;
  }
}

export interface JudgeWorkbookOptions {
  mode: SemanticJudgeMode;
  teacherId: string;
  uacName?: string;
  signal?: AbortSignal;
  /** Presupuesto restante del job en ms; en modo `sampled` omite llamadas IA si queda < 20s. */
  remainingBudgetMs?: number;
  /** Si true, ignora `qualityAudit` cacheado con mismo `contentHash`. */
  forceRejudge?: boolean;
  /** Si true, lanza `SemanticQualityJudgeError` si alguna sesión falla (default: true). */
  failClosed?: boolean;
  /** Override de modelo reportado en `judgeModel` (default: `DEFAULT_STANDARD_MODEL`). */
  judgeModelLabel?: string;
}

export interface JudgeWorkbookResult {
  mode: SemanticJudgeMode;
  passed: boolean;
  totalSessions: number;
  deterministicPassedCount: number;
  judgedCount: number;
  cachedJudgedCount: number;
  skippedDueToBudgetCount: number;
  failedDetails: FailedSessionJudgeDetail[];
  summary: WorkbookQualitySummary;
  /** Verdadero ÚNICAMENTE en modo `'all'` con 100 % de sesiones juzgadas y aprobadas. */
  verified100Percent: boolean;
}

/**
 * Selección determinista de sesiones a auditar por el juez IA:
 * - `all`: 100 % de las sesiones del bloque.
 * - `sampled`: 1 sesión representativa por misión (la primera sesión de cada misión,
 *   ej. 4 sesiones por bloque de 18 ≈ 22 %), determinista y sin aleatoriedad.
 */
export function selectSessionsForAiJudge(
  workbook: ActiveWorkTextbook,
  mode: SemanticJudgeMode,
): Set<number> {
  const selected = new Set<number>();
  const missions = Array.isArray(workbook.missions) ? workbook.missions : [];
  if (mode === 'all') {
    for (const mission of missions) {
      for (const plan of mission?.sessionPlans ?? []) {
        if (typeof plan?.sessionNumber === 'number') {
          selected.add(plan.sessionNumber);
        }
      }
    }
    return selected;
  }

  for (const mission of missions) {
    const plans = Array.isArray(mission?.sessionPlans) ? mission.sessionPlans : [];
    if (plans.length > 0 && typeof plans[0]?.sessionNumber === 'number') {
      selected.add(plans[0].sessionNumber);
    }
  }
  return selected;
}

function buildJudgePrompts(plan: SessionPlan, uacName: string): {
  system: string;
  user: string;
} {
  const system = [
    'Eres un auditor pedagógico adversarial de libros de texto EMS (MCCEMS Puebla, México).',
    'Tu trabajo NO es ser indulgente: evalúa con rigor técnico y didáctico una sesión de estudiante v3.',
    'Responde EXCLUSIVAMENTE en JSON válido con la estructura exacta:',
    '{"passed": boolean, "score": number, "dimensions": {"coherenciaTematica": 0..20, "rigorEjemploResuelto": 0..20, "independenciaAplicacionResuelta": 0..20, "calidadPracticaYPrivacidad": 0..20, "vozEstudianteYCeroRelleno": 0..20}, "criticalIssues": string[]}',
    'Criterios de aprobación estricta (passed=true SOLO si score >= 75 y criticalIssues=[]):',
    '1. coherenciaTematica (0-20): contenido, ejemploResuelto y aplicacionResuelta corresponden genuinamente al objetivo y a la UAC.',
    '2. rigorEjemploResuelto (0-20): desarrollo paso a paso real, verificable y con cierre explícito (sin saltos ni plantillas vacías).',
    '3. independenciaAplicacionResuelta (0-20): resuelve un caso situado/comunitario DISTINTO al ejemploResuelto, con 3 pasos concretos, resultado y verificación.',
    '4. calidadPracticaYPrivacidad (0-20): las 2 prácticas son resolvibles con datos claros y pistas que orientan sin revelar la respuesta final.',
    '5. vozEstudianteYCeroRelleno (0-20): voz directa en "tú" al estudiante, cero instrucciones dirigidas al docente, cero clichés vacíos.',
    'El campo "score" DEBE ser exactamente la suma de las 5 dimensiones (0-100); si la suma no coincide, corrige las dimensiones o el score antes de responder.',
    'Una sesión que cumple todos los criterios de una dimensión debe recibir al menos 15/20 en esa dimensión; no inventes penalizaciones fuera de la rúbrica.',
  ].join('\n');

  const sanitizedForJudge = {
    uacName,
    sessionNumber: plan.sessionNumber,
    objetivo: plan.objetivo,
    motivacion: plan.motivacion,
    contenido: plan.contenido,
    ejemploResuelto: plan.ejemploResuelto,
    practica: (Array.isArray(plan.practica) ? plan.practica : []).map((p) => ({
      enunciado: p?.enunciado ?? '',
      pista: p?.pista ?? '',
    })),
    aplicacionResuelta: plan.aplicacionResuelta ?? null,
    aplicacion: plan.aplicacion,
    productoIntegrador: plan.productoIntegrador,
  };

  const user = `Audita la siguiente sesión v3 de "${uacName}" y devuelve únicamente el JSON de veredicto:\n\n${JSON.stringify(sanitizedForJudge, null, 2)}`;

  return { system, user };
}

/**
 * Audita una sesión individual con el Juez IA Adversarial (Capa 2).
 */
export async function judgeSingleSessionWithAi(params: {
  plan: SessionPlan;
  uacName: string;
  teacherId: string;
  contentHash: string;
  signal?: AbortSignal;
  remainingBudgetMs?: number;
  judgeModelLabel?: string;
}): Promise<SessionQualityAudit> {
  const { system, user } = buildJudgePrompts(params.plan, params.uacName);
  const raw = await generateWithRotation(system, user, params.teacherId, false, {
    jsonMode: true,
    maxTokens: 1024,
    timeoutMs: 25_000,
    remainingBudgetMs: params.remainingBudgetMs,
    signal: params.signal,
  });

  const parsedJson = robustJsonParse(raw);
  const parsed = JudgeResponseSchema.safeParse(parsedJson);
  const checkedAt = new Date().toISOString();
  const judgeModel = params.judgeModelLabel || DEFAULT_STANDARD_MODEL;

  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ');
    return {
      contractVersion: 'v3',
      contentHash: params.contentHash,
      passed: false,
      score: 0,
      issues: [`Respuesta inválida del juez IA: ${issueSummary}`],
      judgeStatus: 'failed',
      judgeModel,
      judgeScore: 0,
      checkedAt,
    };
  }

  const verdict = parsed.data;
  const dims = verdict.dimensions;
  const rawDimensionsSum =
    dims.coherenciaTematica +
    dims.rigorEjemploResuelto +
    dims.independenciaAplicacionResuelta +
    dims.calidadPracticaYPrivacidad +
    dims.vozEstudianteYCeroRelleno;
  // Usar Math.floor (nunca Math.round) para que 74.5–74.99 jamás se redondee a 75 y apruebe.
  const dimensionsSum = Math.floor(rawDimensionsSum);
  const reportedScore = Math.floor(verdict.score);
  const scoreMatchesDimensions =
    Math.abs(verdict.score - rawDimensionsSum) <= SEMANTIC_JUDGE_SCORE_TOLERANCE;
  const effectiveScore = Math.min(reportedScore, dimensionsSum);

  const criticalIssues = verdict.criticalIssues
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const issues = [...criticalIssues];

  if (!scoreMatchesDimensions) {
    issues.push(
      `Respuesta inconsistente del juez IA: score=${verdict.score} difiere de la suma de las 5 dimensiones (${Number(rawDimensionsSum.toFixed(2))})`,
    );
  }
  if (rawDimensionsSum < SEMANTIC_JUDGE_MIN_PASS_SCORE) {
    issues.push(
      `Suma de las 5 dimensiones insuficiente (${Number(rawDimensionsSum.toFixed(2))}/${SEMANTIC_JUDGE_MIN_PASS_SCORE})`,
    );
  }

  const approved =
    verdict.passed &&
    scoreMatchesDimensions &&
    rawDimensionsSum >= SEMANTIC_JUDGE_MIN_PASS_SCORE &&
    verdict.score >= SEMANTIC_JUDGE_MIN_PASS_SCORE &&
    criticalIssues.length === 0;

  if (!approved && issues.length === 0) {
    issues.push(
      `Juez semántico IA reprobó la sesión (score=${effectiveScore}/${SEMANTIC_JUDGE_MIN_PASS_SCORE})`,
    );
  }

  return {
    contractVersion: 'v3',
    contentHash: params.contentHash,
    passed: approved,
    score: effectiveScore,
    issues,
    judgeStatus: approved ? 'judged' : 'failed',
    judgeModel,
    judgeScore: effectiveScore,
    checkedAt,
  };
}

/**
 * Ejecuta el Gate Semántico en 2 Capas sobre un `ActiveWorkTextbook`:
 * - Capa 1 (determinista) sobre el 100 % de las sesiones.
 * - Capa 2 (juez IA) en modo `sampled` (`job-worker`) o `all` (CLI `--judge-all`),
 *   con caché por `contentHash` y reporte honesto en `workbook.qualitySummary`.
 */
export async function judgeWorkbookSemanticQuality(
  workbook: ActiveWorkTextbook,
  options: JudgeWorkbookOptions,
): Promise<JudgeWorkbookResult> {
  const startedAt = Date.now();
  const uacName = options.uacName || workbook.coverData?.subjectName || 'UAC';
  const failClosed = options.failClosed !== false;
  const plans = (workbook.missions ?? []).flatMap((m) => m?.sessionPlans ?? []);
  const selectedForJudge = selectSessionsForAiJudge(workbook, options.mode);

  const failedDetails: FailedSessionJudgeDetail[] = [];
  let deterministicPassedCount = 0;
  let judgedCount = 0;
  let cachedJudgedCount = 0;
  let skippedDueToBudgetCount = 0;

  const preserveCachedJudge = !options.forceRejudge;

  for (const plan of plans) {
    const det = evaluateSessionSemanticQualityV3(plan, {
      // No bloquear por un veredicto anterior si se pidió forceRejudge
      enforceCachedJudgeVerdict: preserveCachedJudge,
    });
    const contentHash = det.contentHash || computeSessionContentHash(plan);

    if (!det.passed) {
      plan.qualityAudit = buildDeterministicSessionQualityAudit(plan, det, {
        preserveCachedJudge,
      });
      failedDetails.push({
        sessionNumber: plan.sessionNumber,
        layer: 'deterministic',
        score: det.score,
        issues: det.issues,
      });
      continue;
    }

    deterministicPassedCount++;

    if (!selectedForJudge.has(plan.sessionNumber)) {
      plan.qualityAudit = buildDeterministicSessionQualityAudit(plan, det, {
        preserveCachedJudge,
      });
      if (plan.qualityAudit.judgeStatus === 'judged') {
        judgedCount++;
        cachedJudgedCount++;
      }
      continue;
    }

    // Reutilizar caché por contentHash cuando ya fue juzgada y aprobada
    if (
      preserveCachedJudge &&
      plan.qualityAudit?.contentHash === contentHash &&
      plan.qualityAudit.judgeStatus === 'judged' &&
      plan.qualityAudit.passed
    ) {
      judgedCount++;
      cachedJudgedCount++;
      continue;
    }

    // Control de presupuesto restante (en modo sampled protege contra corte 300s de Vercel)
    const elapsedMs = Date.now() - startedAt;
    const remainingMs =
      typeof options.remainingBudgetMs === 'number'
        ? Math.max(0, options.remainingBudgetMs - elapsedMs)
        : undefined;
    if (
      options.mode === 'sampled' &&
      remainingMs !== undefined &&
      remainingMs < SEMANTIC_JUDGE_MIN_REMAINING_BUDGET_MS
    ) {
      skippedDueToBudgetCount++;
      plan.qualityAudit = buildDeterministicSessionQualityAudit(plan, det, {
        preserveCachedJudge,
      });
      logger.warn(
        `[SemanticQualityJudge] Presupuesto restante insuficiente (${remainingMs}ms) para juzgar S${plan.sessionNumber} en modo sampled; se conserva auditoría determinista.`,
      );
      continue;
    }

    try {
      const audit = await judgeSingleSessionWithAi({
        plan,
        uacName,
        teacherId: options.teacherId,
        contentHash,
        signal: options.signal,
        remainingBudgetMs: remainingMs,
        judgeModelLabel: options.judgeModelLabel,
      });
      plan.qualityAudit = audit;
      if (audit.passed && audit.judgeStatus === 'judged') {
        judgedCount++;
      } else {
        failedDetails.push({
          sessionNumber: plan.sessionNumber,
          layer: 'ai_judge',
          score: audit.score,
          issues: audit.issues,
        });
      }
    } catch (err) {
      if (options.mode === 'sampled' && isTransientCapacityError(err)) {
        // Error transitorio de cuota/capacidad en muestreo: no corrompe ni marca 'judged'
        skippedDueToBudgetCount++;
        plan.qualityAudit = buildDeterministicSessionQualityAudit(plan, det, {
          preserveCachedJudge,
        });
        logger.warn(
          `[SemanticQualityJudge] Error transitorio del proveedor IA al juzgar S${plan.sessionNumber} en modo sampled; se omite juez sin marcar verified:`,
          { error: err instanceof Error ? err.message : String(err) },
        );
        continue;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      plan.qualityAudit = {
        contractVersion: 'v3',
        contentHash,
        passed: false,
        score: 0,
        issues: [`Error ejecutando juez IA: ${errMsg}`],
        judgeStatus: 'failed',
        judgeModel: options.judgeModelLabel || DEFAULT_STANDARD_MODEL,
        judgeScore: 0,
        checkedAt: new Date().toISOString(),
      };
      failedDetails.push({
        sessionNumber: plan.sessionNumber,
        layer: 'ai_judge',
        score: 0,
        issues: [`Error ejecutando juez IA: ${errMsg}`],
      });
    }
  }

  const summary = summarizeWorkbookQuality(workbook);
  if (resolveWorkbookContractVersion(workbook) === 'v3') {
    workbook.qualitySummary = summary;
  }

  const totalSessions = plans.length;
  const passed = failedDetails.length === 0 && totalSessions > 0 && summary.passed;
  const verified100Percent =
    options.mode === 'all' &&
    passed &&
    totalSessions > 0 &&
    judgedCount === totalSessions &&
    summary.judgeStatus === 'judged';

  if (failClosed && failedDetails.length > 0) {
    throw new SemanticQualityJudgeError({
      uacName,
      blockIndex: workbook.blockIndex,
      failedDetails,
    });
  }

  return {
    mode: options.mode,
    passed,
    totalSessions,
    deterministicPassedCount,
    judgedCount,
    cachedJudgedCount,
    skippedDueToBudgetCount,
    failedDetails,
    summary,
    verified100Percent,
  };
}

export interface WorkbooksMapSemanticAuditResult {
  mode: SemanticJudgeMode;
  v3BlocksAudited: number;
  skippedV2Blocks: string[];
  skippedV2Sessions: number;
  totalV3Sessions: number;
  deterministicPassedCount: number;
  judgedCount: number;
  failedCount: number;
  judgeStatus: WorkbookQualitySummary['judgeStatus'];
  verified100Percent: boolean;
  judgedSessionsByKey: Map<string, SessionPlan>;
}

/**
 * Audita un mapa `workbooks_json` (solo lectura sobre clones en memoria) aplicando el
 * Gate Semántico v3 (`--judge-all` / `--judge-sample`) ÚNICAMENTE a bloques bajo contrato `v3`.
 * Los bloques `v2` heredados se reportan explícitamente como omitidos (`skippedV2Blocks`),
 * evitando falsas regresiones cuando el CLI se ejecuta sobre planeaciones v2 (como CD1 previo a 4.7.4).
 */
export async function auditWorkbooksMapWithSemanticGate(
  workbooksJson: Record<string, { current?: ActiveWorkTextbook } | null> | null | undefined,
  options: {
    mode: SemanticJudgeMode;
    teacherId: string;
    uacName?: string;
    signal?: AbortSignal;
    forceRejudge?: boolean;
  },
): Promise<WorkbooksMapSemanticAuditResult> {
  const blockKeys = Object.keys(workbooksJson || {})
    .filter((k) => /^block_\d+$/.test(k) && workbooksJson?.[k]?.current)
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));

  let v3BlocksAudited = 0;
  const skippedV2Blocks: string[] = [];
  let skippedV2Sessions = 0;
  let totalV3Sessions = 0;
  let deterministicPassedCount = 0;
  let judgedCount = 0;
  let failedCount = 0;
  const judgedSessionsByKey = new Map<string, SessionPlan>();

  for (const blockKey of blockKeys) {
    const current = workbooksJson?.[blockKey]?.current;
    if (!current) continue;

    if (resolveWorkbookContractVersion(current) !== 'v3') {
      skippedV2Blocks.push(blockKey);
      const v2Count = (current.missions ?? []).reduce(
        (acc, m) => acc + (Array.isArray(m?.sessionPlans) ? m.sessionPlans.length : 0),
        0,
      );
      skippedV2Sessions += v2Count;
      continue;
    }

    v3BlocksAudited++;
    const cloneWb = JSON.parse(JSON.stringify(current)) as ActiveWorkTextbook;
    const judgeRes = await judgeWorkbookSemanticQuality(cloneWb, {
      mode: options.mode,
      teacherId: options.teacherId,
      uacName: options.uacName || cloneWb.coverData?.subjectName || 'UAC',
      signal: options.signal,
      forceRejudge: options.forceRejudge,
      failClosed: false,
    });

    totalV3Sessions += judgeRes.totalSessions;
    deterministicPassedCount += judgeRes.deterministicPassedCount;
    judgedCount += judgeRes.judgedCount;
    failedCount += judgeRes.failedDetails.length;

    for (const m of cloneWb.missions ?? []) {
      for (const sp of m?.sessionPlans ?? []) {
        judgedSessionsByKey.set(`${blockKey}:${sp.sessionNumber}`, sp);
      }
    }
  }

  const judgeStatus: WorkbookQualitySummary['judgeStatus'] =
    failedCount > 0
      ? 'failed'
      : totalV3Sessions > 0 && judgedCount === totalV3Sessions
        ? 'judged'
        : judgedCount > 0
          ? 'sampled'
          : 'not_required';

  const verified100Percent =
    options.mode === 'all' &&
    v3BlocksAudited > 0 &&
    skippedV2Blocks.length === 0 &&
    totalV3Sessions > 0 &&
    failedCount === 0 &&
    deterministicPassedCount === totalV3Sessions &&
    judgedCount === totalV3Sessions &&
    judgeStatus === 'judged';

  return {
    mode: options.mode,
    v3BlocksAudited,
    skippedV2Blocks,
    skippedV2Sessions,
    totalV3Sessions,
    deterministicPassedCount,
    judgedCount,
    failedCount,
    judgeStatus,
    verified100Percent,
    judgedSessionsByKey,
  };
}

/**
 * Resuelve el código de salida CLI del auditor semántico:
 * - `--judge-all`: falla (`1`) si hubo bloques `v3` auditados sin `verified100Percent`.
 * - `--judge-sample`: falla (`1`) si `failedCount > 0` (cualquier sesión v3 reprobada).
 * - Planeación 100 % `v2` (`v3BlocksAudited === 0` y `failedCount === 0`): salida `0`
 *   (los bloques `v2` se reportan explícitamente como `skippedV2Blocks`).
 */
export function resolveAuditCliExitCode(params: {
  judgeMode: 'none' | SemanticJudgeMode;
  v3BlocksAudited: number;
  failedCount: number;
  verified100Percent: boolean;
}): 0 | 1 {
  if (params.judgeMode === 'all' && params.v3BlocksAudited > 0 && !params.verified100Percent) {
    return 1;
  }
  if (params.judgeMode === 'sampled' && params.failedCount > 0) {
    return 1;
  }
  return 0;
}
