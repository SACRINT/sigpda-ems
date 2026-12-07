import {
  hasDanglingEnding,
  repairDanglingEnding,
} from '@/lib/editorial/pedagogical-text-fitter';
import {
  resolveSessionContractVersion,
  validateAplicacionResueltaContract,
} from '@/lib/editorial/student-content-model';
import { countSessionPlanWords, type MissionBudget } from './content-budget';
import { SESSION_PLAN_WORD_CONTRACT } from './writers/session-prompt-contract';
import {
  evaluateQuality,
  hasCompleteWorkedExampleClosure,
  hasExplicitPracticeTask,
  type WriterOutput,
} from './writers/writer-contract';
import type { SessionPlan } from '@/types/work-textbook';

type WriterType = WriterOutput['type'];

/**
 * Error fail-closed cuando el cierre editorial detecta que el bloque permanece
 * debajo del mínimo de palabras objetivo, sin las 2 prácticas requeridas o sin
 * `aplicacionResuelta` válida en sesiones `v3`.
 */
export class SessionFinalizationDeficitError extends Error {
  readonly totalWords: number;
  readonly targetMinWords: number;
  readonly shortfallWords: number;
  readonly underTargetMissions: WriterType[];
  readonly sessionsWithoutPractice: number[];
  readonly sessionsWithoutAplicacionResuelta: number[];

  constructor(params: {
    totalWords: number;
    targetMinWords: number;
    underTargetMissions: WriterType[];
    sessionsWithoutPractice: number[];
    sessionsWithoutAplicacionResuelta?: number[];
  }) {
    const shortfallWords = Math.max(0, params.targetMinWords - params.totalWords);
    const sessionsWithoutAplicacionResuelta = params.sessionsWithoutAplicacionResuelta ?? [];
    const details: string[] = [];
    if (params.totalWords < params.targetMinWords) {
      details.push(
        `[BlockIntegrity][SessionPlanFinalizer] Bloque por debajo del mínimo tras cierre editorial (${params.totalWords}/${params.targetMinWords} palabras; déficit: ${shortfallWords}).`
      );
    }
    if (params.underTargetMissions.length > 0) {
      details.push(`Misiones deficientes: ${params.underTargetMissions.join(', ')}.`);
    }
    if (params.sessionsWithoutPractice.length > 0) {
      details.push(`Sesiones con práctica incompleta (< 2 ítems): ${params.sessionsWithoutPractice.join(', ')}.`);
    }
    if (sessionsWithoutAplicacionResuelta.length > 0) {
      details.push(
        `Sesiones v3 sin aplicacionResuelta válida: ${sessionsWithoutAplicacionResuelta.join(', ')}.`
      );
    }
    const message =
      params.totalWords < params.targetMinWords
        ? details.join(' ')
        : details.length > 0
          ? `[BlockIntegrity][SessionPlanFinalizer] Fallo de contrato editorial (${params.totalWords}/${params.targetMinWords} palabras): ${details.join(' ')}`
          : `[BlockIntegrity][SessionPlanFinalizer] Fallo en cierre editorial (${params.totalWords}/${params.targetMinWords} palabras).`;
    super(message);
    this.name = 'SessionFinalizationDeficitError';
    this.totalWords = params.totalWords;
    this.targetMinWords = params.targetMinWords;
    this.shortfallWords = shortfallWords;
    this.underTargetMissions = params.underTargetMissions;
    this.sessionsWithoutPractice = params.sessionsWithoutPractice;
    this.sessionsWithoutAplicacionResuelta = sessionsWithoutAplicacionResuelta;
  }
}

function repairText(value: string | undefined | null): { value: string; repaired: boolean } {
  const text = String(value || '').trim();
  if (!text || !hasDanglingEnding(text)) return { value: text, repaired: false };
  const repaired = repairDanglingEnding(text, true).trim();
  return repaired && !hasDanglingEnding(repaired)
    ? { value: repaired, repaired: true }
    : { value: text, repaired: false };
}

/**
 * Política anti-fallback (PR 4.7.1): JAMÁS sintetiza ejercicios ni pistas genéricas
 * cuando falta `practica`. El contrato exige al menos 2 ejercicios completos por sesión;
 * cualquier sesión con `< 2` prácticas se registra en `sessionsWithoutPractice`
 * y bloquea el cierre cuando `failOnMissingPractice` está activo.
 */
function hasInsufficientPractice(plan: SessionPlan): boolean {
  return !Array.isArray(plan.practica) || plan.practica.length < 2;
}

function hasInvalidAplicacionResuelta(plan: SessionPlan): boolean {
  const { min, max } = SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta;
  return (
    validateAplicacionResueltaContract(plan, {
      minWords: min,
      maxWords: max,
    }).length > 0
  );
}

function finalizePlanText(plan: SessionPlan): number {
  let repaired = 0;
  const wc = (s: string | undefined): number => (s ? s.split(/\s+/).filter(Boolean).length : 0);
  const repairField = (
    value: string | undefined,
    set: (next: string) => void,
    accept?: (next: string) => boolean
  ) => {
    const result = repairText(value);
    if (result.repaired && (!accept || accept(result.value))) {
      set(result.value);
      repaired++;
    }
  };

  repairField(plan.objetivo, (next) => {
    plan.objetivo = next;
  });
  repairField(plan.motivacion, (next) => {
    plan.motivacion = next;
  });
  repairField(plan.saberesPrevios, (next) => {
    plan.saberesPrevios = next;
  });
  repairField(
    plan.contenido,
    (next) => {
      plan.contenido = next;
    },
    (next) => !(wc(plan.contenido) >= 300 && wc(next) < 300)
  );
  const hadValidAplicacionResuelta = !hasInvalidAplicacionResuelta(plan);
  repairField(
    plan.ejemploResuelto,
    (next) => {
      plan.ejemploResuelto = next;
    },
    (next) =>
      !(wc(plan.ejemploResuelto) >= 220 && wc(next) < 220) &&
      (!hasCompleteWorkedExampleClosure(plan.ejemploResuelto || '') ||
        hasCompleteWorkedExampleClosure(next)) &&
      (!hadValidAplicacionResuelta || !hasInvalidAplicacionResuelta({ ...plan, ejemploResuelto: next }))
  );
  const tryApplyAplicacionResuelta = (
    buildNext: (
      current: NonNullable<SessionPlan['aplicacionResuelta']>
    ) => NonNullable<SessionPlan['aplicacionResuelta']> | null
  ) => {
    const currentAr = plan.aplicacionResuelta;
    if (!currentAr) return;
    const nextAr = buildNext(currentAr);
    if (!nextAr) return;
    if (hasInvalidAplicacionResuelta({ ...plan, aplicacionResuelta: nextAr })) {
      return;
    }
    plan.aplicacionResuelta = nextAr;
    repaired++;
  };
  if (plan.aplicacionResuelta) {
    for (const key of ['planteamiento', 'resultado', 'verificacion'] as const) {
      tryApplyAplicacionResuelta((currentAr) => {
        const res = repairText(currentAr[key]);
        if (!res.repaired) return null;
        return { ...currentAr, [key]: res.value };
      });
    }
    if (Array.isArray(plan.aplicacionResuelta.pasos)) {
      for (let i = 0; i < plan.aplicacionResuelta.pasos.length; i++) {
        tryApplyAplicacionResuelta((currentAr) => {
          const res = repairText(currentAr.pasos[i]);
          if (!res.repaired) return null;
          const nextPasos = [...currentAr.pasos];
          nextPasos[i] = res.value;
          return { ...currentAr, pasos: nextPasos };
        });
      }
    }
  }
  repairField(
    plan.aplicacion,
    (next) => {
      plan.aplicacion = next;
    },
    (next) => {
      const minAplicacionWords = SESSION_PLAN_WORD_CONTRACT.fields.aplicacion.min;
      return !(wc(plan.aplicacion) >= minAplicacionWords && wc(next) < minAplicacionWords);
    }
  );
  repairField(
    plan.productoIntegrador,
    (next) => {
      plan.productoIntegrador = next;
    },
    (next) => {
      const minProductoWords = SESSION_PLAN_WORD_CONTRACT.fields.productoIntegrador.min;
      return !(wc(plan.productoIntegrador) >= minProductoWords && wc(next) < minProductoWords);
    }
  );

  for (const item of plan.practica ?? []) {
    repairField(
      item.enunciado,
      (next) => {
        item.enunciado = next;
      },
      (next) => {
        const minPracticeWords =
          SESSION_PLAN_WORD_CONTRACT.fields.practicaEnunciadoPerItem.min;
        return (
          !(wc(item.enunciado) >= minPracticeWords && wc(next) < minPracticeWords) &&
          (!hasExplicitPracticeTask(item.enunciado || '') || hasExplicitPracticeTask(next))
        );
      }
    );
    repairField(item.pista, (next) => {
      item.pista = next;
    });
  }

  plan.autoevaluacion = (plan.autoevaluacion ?? []).map((item) => repairText(item).value);
  for (const item of plan.recursos ?? []) {
    repairField(item.titulo, (next) => {
      item.titulo = next;
    });
  }

  return repaired;
}

function recalculateOutput(
  output: WriterOutput,
  originalPlansWords: number,
  budget: MissionBudget,
  subsystem: 'bge' | 'bt'
): void {
  const plans = output.section?.sessionPlans ?? [];
  const plansWords = plans.reduce((acc, plan) => acc + countSessionPlanWords(plan), 0);
  const sectionWords = Math.max(0, output.wordCount - originalPlansWords);
  const nextWords = sectionWords + plansWords;
  output.section.wordCount = nextWords;
  output.wordCount = nextWords;
  const quality = evaluateQuality({
    wordCount: nextWords,
    targetWords: budget.targetWords,
    content: JSON.stringify(output.section),
    subsystem,
    workbookElementsCount: 2,
  });
  output.qualityScore = quality.qualityScore;
  output.warnings = quality.warnings;
}

export interface FinalizeSessionPlansResult {
  repairedFields: number;
  addedPractices: number;
  totalWords: number;
  targetMinWords: number;
  withinTargetMin: boolean;
  underTargetMissions: WriterType[];
  sessionsWithoutPractice: number[];
  sessionsWithoutAplicacionResuelta: number[];
}

/**
 * SSoT de cierre editorial: repara colas truncadas y verifica que toda sesión
 * tenga >= 2 prácticas reales y (en contrato v3) `aplicacionResuelta` válida
 * (sin rellenos sintéticos). Emite telemetría explícita de déficit y lanza
 * `SessionFinalizationDeficitError` cuando el gate fail-closed está activo.
 */
export function finalizeSessionPlans(params: {
  writerOutputs: WriterOutput[];
  missionBudgets: Record<WriterType, MissionBudget>;
  subsystem: 'bge' | 'bt';
  blockTargetMinWords?: number;
  failOnDeficit?: boolean;
  failOnMissingPractice?: boolean;
  failOnMissingAplicacionResuelta?: boolean;
  requireAplicacionResuelta?: boolean;
}): FinalizeSessionPlansResult {
  let repairedFields = 0;
  const addedPractices = 0;
  const sessionsWithoutPractice: number[] = [];
  const sessionsWithoutAplicacionResuelta: number[] = [];

  for (const output of params.writerOutputs) {
    const plans = output.section?.sessionPlans ?? [];
    if (plans.length === 0) continue;
    const originalPlansWords = plans.reduce((acc, plan) => acc + countSessionPlanWords(plan), 0);
    let outputChanged = false;

    for (const plan of plans) {
      const beforeWords = countSessionPlanWords(plan);
      const repaired = finalizePlanText(plan);
      if (hasInsufficientPractice(plan)) {
        sessionsWithoutPractice.push(plan.sessionNumber);
      }
      const needsAppRes =
        params.requireAplicacionResuelta === true ||
        resolveSessionContractVersion(plan) === 'v3';
      if (needsAppRes && hasInvalidAplicacionResuelta(plan)) {
        sessionsWithoutAplicacionResuelta.push(plan.sessionNumber);
      }
      if (repaired > 0) {
        repairedFields += repaired;
        outputChanged = true;
      }
      if (countSessionPlanWords(plan) !== beforeWords) outputChanged = true;
    }

    if (outputChanged) {
      recalculateOutput(
        output,
        originalPlansWords,
        params.missionBudgets[output.type],
        params.subsystem
      );
    }
  }

  const totalWords = params.writerOutputs.reduce((acc, output) => acc + (output.wordCount || 0), 0);
  const targetMinWords =
    params.blockTargetMinWords ??
    params.writerOutputs.reduce(
      (acc, output) => acc + (params.missionBudgets[output.type]?.targetWords.min || 0),
      0
    );
  const underTargetMissions = params.writerOutputs
    .filter((output) => (output.wordCount || 0) < (params.missionBudgets[output.type]?.targetWords.min || 0))
    .map((output) => output.type);
  const withinTargetMin = totalWords >= targetMinWords;

  if (
    (params.failOnDeficit && !withinTargetMin) ||
    (params.failOnMissingPractice && sessionsWithoutPractice.length > 0) ||
    ((params.failOnMissingAplicacionResuelta || params.failOnDeficit) &&
      sessionsWithoutAplicacionResuelta.length > 0)
  ) {
    throw new SessionFinalizationDeficitError({
      totalWords,
      targetMinWords,
      underTargetMissions,
      sessionsWithoutPractice,
      sessionsWithoutAplicacionResuelta,
    });
  }

  return {
    repairedFields,
    addedPractices,
    totalWords,
    targetMinWords,
    withinTargetMin,
    underTargetMissions,
    sessionsWithoutPractice,
    sessionsWithoutAplicacionResuelta,
  };
}
