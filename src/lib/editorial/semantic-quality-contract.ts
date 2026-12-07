/**
 * semantic-quality-contract.ts — Capa 1 Determinista del Gate Semántico Editorial v3 (PR 4.7.2)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * REGLAS DE ARQUITECTURA ESTRICTAS:
 * 1. 100 % determinista, síncrono, cero llamadas LLM, cero imports de `@/lib/ai-provider`.
 *    Seguro para ejecutarse en composición y en TODAS las rutas HTTP de exportación.
 * 2. Umbrales fijos sin rebajas ni contenido sintético (Acuerdo PR 4.7):
 *    - contenido >= 300 palabras
 *    - ejemploResuelto >= 220 palabras + pasos explícitos "Paso N" (>= 2) + cierre explícito
 *    - practica >= 2 ítems × enunciado 45–75 palabras + pista propia (>= 5 caracteres)
 *    - aplicacion >= 45 palabras (sin consignas vacías)
 *    - aplicacionResuelta: esquema 3+ pasos + 100–140 palabras + Jaccard < 0.5 vs ejemploResuelto
 *    - total sesión: 1,160–1,400 palabras
 * 3. Honra cualquier veredicto `failed` del juez IA (Capa 2) persistido para el mismo
 *    `contentHash`, sin re-ejecutar el juez en HTTP.
 * 4. Honestidad de reporte: `WorkbookQualitySummary.judgeStatus` solo puede ser `'judged'`
 *    cuando el 100 % de las sesiones fueron juzgadas y aprobadas; el muestreo se reporta
 *    explícitamente como `'sampled'`.
 */

import * as crypto from 'node:crypto';
import type {
  ActiveWorkTextbook,
  QualityJudgeStatus,
  SessionPlan,
  SessionQualityAudit,
  WorkbookQualitySummary,
} from '@/types/work-textbook';
import {
  APLICACION_RESUELTA_MAX_JACCARD_OVERLAP,
  APLICACION_RESUELTA_MAX_WORDS,
  APLICACION_RESUELTA_MIN_WORDS,
  MissingWorkedExampleError,
  parseEjemploResuelto,
  resolveWorkbookContractVersion,
  validateAplicacionResueltaContract,
} from './student-content-model';
import { countSessionPlanWords } from '@/lib/guide-engine/content-budget';
import { findGenericContent } from '@/lib/guide-engine/quality/no-generic-content';

export const SEMANTIC_QUALITY_V3_THRESHOLDS = {
  contenidoMinWords: 300,
  ejemploMinWords: 220,
  ejemploMinSteps: 2,
  practicaMinItems: 2,
  practicaEnunciadoMinWords: 45,
  practicaEnunciadoMaxWords: 75,
  practicaPistaMinChars: 5,
  aplicacionMinWords: 45,
  aplicacionResueltaMinWords: APLICACION_RESUELTA_MIN_WORDS,
  aplicacionResueltaMaxWords: APLICACION_RESUELTA_MAX_WORDS,
  aplicacionResueltaMaxJaccard: APLICACION_RESUELTA_MAX_JACCARD_OVERLAP,
  totalMinWords: 1160,
  totalMaxWords: 1400,
} as const;

export interface DeterministicSemanticQualityMetrics {
  contenidoWords: number;
  ejemploWords: number;
  ejemploSteps: number;
  hasEjemploClosure: boolean;
  practicaCount: number;
  practicaValidCount: number;
  aplicacionWords: number;
  aplicacionResueltaWords: number;
  totalWords: number;
}

export interface DeterministicSemanticQualityResult {
  passed: boolean;
  score: number;
  contentHash: string;
  issues: string[];
  metrics: DeterministicSemanticQualityMetrics;
}

export const EMPTY_APPLICATION_CLICHE_RE =
  /^\s*(?:reflexiona\s+con\s+tus\s+compa|comparte\s+en\s+plenaria|comenta\s+con\s+tu\s+grupo)/i;

export const WORKED_EXAMPLE_CLOSURE_RE =
  /(?:paso\s*4\s*[:.\-–]?\s*(?:conclusi[oó]n|resultado|verificaci[oó]n|cierre)|conclusi[oó]n\s*:|resultado\s+final\s*:|verificaci[oó]n\s+final\s*:)/i;

function safeStr(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function wordCount(text: unknown): number {
  const trimmed = safeStr(text);
  return trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
}

function aplicacionResueltaWordCount(plan: Pick<SessionPlan, 'aplicacionResuelta'>): number {
  const ar = plan.aplicacionResuelta;
  if (!ar || typeof ar !== 'object') return 0;
  const pasos = Array.isArray(ar.pasos) ? ar.pasos.map(safeStr) : [];
  return wordCount(
    [safeStr(ar.planteamiento), ...pasos, safeStr(ar.resultado), safeStr(ar.verificacion)].join(' '),
  );
}

/**
 * Calcula un hash SHA-256 estable del contenido pedagógico de una sesión,
 * excluyendo `qualityAudit` para que adjuntar o actualizar auditorías no invalide la caché.
 * Tolerante a datos malformados (non-string / non-array) para evitar TypeError 500.
 */
export function computeSessionContentHash(plan: SessionPlan): string {
  const rawPractica = Array.isArray(plan?.practica) ? plan.practica : [];
  const rawAuto = Array.isArray(plan?.autoevaluacion) ? plan.autoevaluacion : [];
  const rawAppRes =
    plan?.aplicacionResuelta && typeof plan.aplicacionResuelta === 'object'
      ? plan.aplicacionResuelta
      : null;

  const canonical = {
    sessionNumber: typeof plan?.sessionNumber === 'number' ? plan.sessionNumber : 0,
    objetivo: safeStr(plan?.objetivo),
    motivacion: safeStr(plan?.motivacion),
    saberesPrevios: safeStr(plan?.saberesPrevios),
    contenido: safeStr(plan?.contenido),
    ejemploResuelto: safeStr(plan?.ejemploResuelto),
    practica: rawPractica.map((p) =>
      p && typeof p === 'object'
        ? {
            enunciado: safeStr(p.enunciado),
            pista: safeStr(p.pista),
            solucion: Array.isArray(p.solucion) ? p.solucion.map(safeStr) : [],
          }
        : { enunciado: '', pista: '', solucion: [] },
    ),
    aplicacionResuelta: rawAppRes
      ? {
          planteamiento: safeStr(rawAppRes.planteamiento),
          pasos: Array.isArray(rawAppRes.pasos) ? rawAppRes.pasos.map(safeStr) : [],
          resultado: safeStr(rawAppRes.resultado),
          verificacion: safeStr(rawAppRes.verificacion),
        }
      : null,
    aplicacion: safeStr(plan?.aplicacion),
    autoevaluacion: rawAuto.map(safeStr),
    productoIntegrador: safeStr(plan?.productoIntegrador),
  };
  const hex = crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return `sha256:${hex.slice(0, 24)}`;
}

/**
 * Capa 1 (100 % determinista, sin IA): evalúa el cumplimiento íntegro del contrato
 * semántico editorial v3 para una sesión. Apto para generación, composición y exportación HTTP.
 */
export function evaluateSessionSemanticQualityV3(
  plan: SessionPlan,
  options?: {
    /** Si true, exige cierre explícito Paso 4 / Conclusión / Resultado en ejemploResuelto (default: true). */
    requireEjemploClosure?: boolean;
    /** Si true, valida si existe un `qualityAudit` previo fallido para el mismo `contentHash` (default: true). */
    enforceCachedJudgeVerdict?: boolean;
  },
): DeterministicSemanticQualityResult {
  const t = SEMANTIC_QUALITY_V3_THRESHOLDS;
  const requireClosure = options?.requireEjemploClosure !== false;
  const enforceCachedJudgeVerdict = options?.enforceCachedJudgeVerdict !== false;
  const issues: string[] = [];
  const contentHash = computeSessionContentHash(plan);

  const contenidoWords = wordCount(plan.contenido);
  const ejemploWords = wordCount(plan.ejemploResuelto);
  const aplicacionWords = wordCount(plan.aplicacion);
  const appResWords = aplicacionResueltaWordCount(plan);
  const totalWords = countSessionPlanWords(plan);

  // 1) Cero contenido genérico / placeholders
  const genericIssues = findGenericContent(plan, `session_${plan.sessionNumber}`);
  for (const g of genericIssues) {
    issues.push(`contenido genérico detectado (${g.path}: ${g.label})`);
  }

  // 2) Contenido teórico mínimo (300+ palabras; no se recorta profundidad)
  if (contenidoWords < t.contenidoMinWords) {
    issues.push(`contenido tiene ${contenidoWords} palabras (mínimo ${t.contenidoMinWords})`);
  }

  // 3) Ejemplo resuelto (220+ palabras, marcadores explícitos "Paso N" >= 2, cierre explícito)
  let ejemploSteps = 0;
  let hasEjemploClosure = false;
  const ejemploText = safeStr(plan?.ejemploResuelto);
  if (ejemploWords < t.ejemploMinWords) {
    issues.push(`ejemploResuelto tiene ${ejemploWords} palabras (mínimo ${t.ejemploMinWords})`);
  }
  try {
    const parsedEjemplo = parseEjemploResuelto(ejemploText, { strictV3: true });
    ejemploSteps = parsedEjemplo.pasos.length;
    if (ejemploSteps < t.ejemploMinSteps) {
      issues.push(
        `ejemploResuelto tiene ${ejemploSteps} paso(s) explícitos "Paso N" (mínimo ${t.ejemploMinSteps})`,
      );
    }
    hasEjemploClosure = WORKED_EXAMPLE_CLOSURE_RE.test(ejemploText);
    if (requireClosure && !hasEjemploClosure) {
      issues.push(
        'ejemploResuelto carece de cierre explícito ("Paso 4: Conclusión:" / "Paso 4: Resultado:" / "Conclusión:")',
      );
    }
  } catch (err) {
    if (err instanceof MissingWorkedExampleError) {
      issues.push('ejemploResuelto está vacío o ausente');
    } else {
      issues.push(
        `ejemploResuelto inválido: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 4) Práctica (2 ejercicios × 45–75 palabras cada enunciado + pista propia)
  const practicas = Array.isArray(plan?.practica) ? plan.practica : [];
  let practicaValidCount = 0;
  if (practicas.length < t.practicaMinItems) {
    issues.push(
      `practica tiene ${practicas.length} ejercicio(s) (mínimo ${t.practicaMinItems})`,
    );
  }
  practicas.forEach((item, idx) => {
    const enWords = wordCount(item?.enunciado);
    const pistaLen = safeStr(item?.pista).length;
    const enOk = enWords >= t.practicaEnunciadoMinWords && enWords <= t.practicaEnunciadoMaxWords;
    const pistaOk = pistaLen >= t.practicaPistaMinChars;
    if (enOk && pistaOk) {
      practicaValidCount++;
    } else {
      if (enWords < t.practicaEnunciadoMinWords) {
        issues.push(
          `practica[${idx}].enunciado tiene ${enWords} palabras (rango requerido ${t.practicaEnunciadoMinWords}–${t.practicaEnunciadoMaxWords})`,
        );
      } else if (enWords > t.practicaEnunciadoMaxWords) {
        issues.push(
          `practica[${idx}].enunciado tiene ${enWords} palabras (máximo ${t.practicaEnunciadoMaxWords})`,
        );
      }
      if (!pistaOk) {
        issues.push(
          `practica[${idx}].pista ausente o menor a ${t.practicaPistaMinChars} caracteres`,
        );
      }
    }
  });

  // 5) Aplicación "Tu turno" (>= 45 palabras y sin consignas vacías)
  if (aplicacionWords < t.aplicacionMinWords) {
    issues.push(`aplicacion tiene ${aplicacionWords} palabras (mínimo ${t.aplicacionMinWords})`);
  }
  if (EMPTY_APPLICATION_CLICHE_RE.test(safeStr(plan?.aplicacion))) {
    issues.push('aplicacion inicia con consigna genérica sin entregable concreto');
  }

  // 6) aplicacionResuelta SSoT (esquema 3+ pasos + 100–140 palabras + Jaccard < 0.5 vs ejemploResuelto)
  const appResIssues = validateAplicacionResueltaContract(plan, {
    minWords: t.aplicacionResueltaMinWords,
    maxWords: t.aplicacionResueltaMaxWords,
    maxJaccardOverlap: t.aplicacionResueltaMaxJaccard,
  });
  for (const issue of appResIssues) {
    issues.push(issue);
  }

  // 7) Presupuesto total de sesión (1,160–1,400 palabras)
  if (totalWords < t.totalMinWords) {
    issues.push(
      `total de sesión es ${totalWords} palabras (rango requerido ${t.totalMinWords}–${t.totalMaxWords})`,
    );
  } else if (totalWords > t.totalMaxWords) {
    issues.push(
      `total de sesión es ${totalWords} palabras (máximo permitido ${t.totalMaxWords})`,
    );
  }

  // 8) Veredicto previo del juez IA (Capa 2) para el mismo contentHash — determinista, 0 LLM en HTTP
  if (
    enforceCachedJudgeVerdict &&
    plan.qualityAudit &&
    plan.qualityAudit.contentHash === contentHash &&
    (plan.qualityAudit.judgeStatus === 'failed' || plan.qualityAudit.passed === false)
  ) {
    const judgeDetail =
      plan.qualityAudit.issues.length > 0
        ? plan.qualityAudit.issues.slice(0, 3).join('; ')
        : 'juez semántico marcó la sesión como no aprobada';
    issues.push(`V3_JUDGE_REJECTED: ${judgeDetail}`);
  }

  const score = Math.max(0, Math.min(100, 100 - issues.length * 15));

  return {
    passed: issues.length === 0,
    score,
    contentHash,
    issues,
    metrics: {
      contenidoWords,
      ejemploWords,
      ejemploSteps,
      hasEjemploClosure,
      practicaCount: practicas.length,
      practicaValidCount,
      aplicacionWords,
      aplicacionResueltaWords: appResWords,
      totalWords,
    },
  };
}

/**
 * Construye un `SessionQualityAudit` determinista (Capa 1).
 * - Si `preserveCachedJudge` es `true` (default) y el `contentHash` coincide, preserva el
 *   veredicto previo; invariante estricto: jamás devuelve `passed: true` con `judgeStatus: 'failed'`.
 * - Si `preserveCachedJudge` es `false` (ej. `forceRejudge`), limpia el veredicto previo
 *   del juez y deja `judgeStatus: 'not_required'`.
 */
export function buildDeterministicSessionQualityAudit(
  plan: SessionPlan,
  result: DeterministicSemanticQualityResult,
  options?: string | { checkedAt?: string; preserveCachedJudge?: boolean },
): SessionQualityAudit {
  const checkedAt =
    typeof options === 'string' ? options : (options?.checkedAt ?? new Date().toISOString());
  const preserveCachedJudge =
    typeof options === 'string' ? true : options?.preserveCachedJudge !== false;
  const existing = preserveCachedJudge ? plan.qualityAudit : undefined;
  const sameHash = Boolean(existing && existing.contentHash === result.contentHash);

  if (sameHash && existing && existing.judgeStatus === 'judged' && result.passed) {
    return {
      ...existing,
      contractVersion: 'v3',
      passed: existing.passed && result.passed,
      score: Math.min(existing.score, result.score),
    };
  }

  const inheritedFailed = Boolean(sameHash && existing?.judgeStatus === 'failed');
  return {
    contractVersion: 'v3',
    contentHash: result.contentHash,
    passed: inheritedFailed ? false : result.passed,
    score:
      inheritedFailed && typeof existing?.judgeScore === 'number'
        ? Math.min(result.score, existing.judgeScore)
        : result.score,
    issues:
      inheritedFailed && result.issues.length === 0 && existing?.issues.length
        ? [...existing.issues]
        : [...result.issues],
    judgeStatus: inheritedFailed ? 'failed' : 'not_required',
    ...(sameHash && existing?.judgeModel ? { judgeModel: existing.judgeModel } : {}),
    ...(sameHash && typeof existing?.judgeScore === 'number'
      ? { judgeScore: existing.judgeScore }
      : {}),
    checkedAt,
  };
}

/**
 * Agrega los resultados de auditoría de todas las sesiones del bloque en un
 * `WorkbookQualitySummary` honesto:
 * - `'failed'` si alguna sesión falló el juez o la Capa 1.
 * - `'judged'` ÚNICAMENTE si el 100 % de las sesiones tienen `judgeStatus === 'judged'` y aprobaron.
 * - `'sampled'` si solo un subconjunto fue juzgado por IA (nunca afirma 100 % verificado).
 * - `'not_required'` si ninguna sesión fue juzgada por IA.
 */
export function summarizeWorkbookQuality(
  workbook: ActiveWorkTextbook,
  auditedAt = new Date().toISOString(),
): WorkbookQualitySummary {
  const contractVersion = resolveWorkbookContractVersion(workbook);
  const plans = (workbook.missions ?? []).flatMap((m) => m?.sessionPlans ?? []);
  const totalSessions = plans.length;
  const sessionsWithAplicacionResuelta = plans.filter(
    (p) => validateAplicacionResueltaContract(p).length === 0,
  ).length;

  let judgedCount = 0;
  let failedJudgeCount = 0;
  let allPassed = totalSessions > 0;
  let scoreSum = 0;
  let auditedCount = 0;

  for (const plan of plans) {
    const audit = plan.qualityAudit;
    if (audit) {
      auditedCount++;
      scoreSum += audit.score;
      if (!audit.passed) allPassed = false;
      if (audit.judgeStatus === 'judged') judgedCount++;
      if (audit.judgeStatus === 'failed') {
        failedJudgeCount++;
        allPassed = false;
      }
    } else if (contractVersion === 'v3') {
      const det = evaluateSessionSemanticQualityV3(plan);
      auditedCount++;
      scoreSum += det.score;
      if (!det.passed) allPassed = false;
    }
  }

  let judgeStatus: QualityJudgeStatus;
  if (failedJudgeCount > 0) {
    judgeStatus = 'failed';
  } else if (totalSessions > 0 && judgedCount === totalSessions) {
    judgeStatus = 'judged';
  } else if (judgedCount > 0) {
    judgeStatus = 'sampled';
  } else {
    judgeStatus = 'not_required';
  }

  const score = auditedCount > 0 ? Math.round(scoreSum / auditedCount) : 0;

  return {
    contractVersion,
    passed: allPassed && failedJudgeCount === 0,
    score,
    judgeStatus,
    auditedAt,
    totalSessions,
    sessionsWithAplicacionResuelta,
  };
}
