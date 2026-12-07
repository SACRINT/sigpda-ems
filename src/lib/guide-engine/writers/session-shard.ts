/**
 * session-shard.ts — Generación de planes de sesión por PAQUETES (sharding)
 * SIGPDA-EMS · Motor editorial MCCEMS
 *
 * Problema que resuelve: cada writer pedía TODAS sus sesiones (hasta 8 × ~1,150 palabras) en una
 * sola llamada de ~14 000 tokens. Esa mega-llamada roza `maxTokens`, tarda minutos y, si se trunca,
 * obliga a repetir TODA la misión. Aquí las sesiones se piden en paquetes de 2-3, ortogonales entre
 * sí, ejecutables en paralelo bajo el scheduler, con validación de densidad por sesión y reparación
 * quirúrgica de la sesión deficiente (no de la misión completa).
 *
 * Todo es genérico: no depende de la asignatura; los temas salen del blueprint (DetailedSession) y
 * de la planeación (PlanningActivities).
 */

import { generateWithRotation } from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import { logger } from '@/lib/logger';
import type { SessionPlan } from '@/types/work-textbook';
import { countSessionPlanWords } from '../content-budget';
import { buildPlanningAlignmentPrompt } from './planning-alignment-prompt';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import {
  parseEjemploResuelto,
  validateAplicacionResueltaContract,
} from '@/lib/editorial/student-content-model';
import {
  EMPTY_APPLICATION_CLICHE_RE,
  evaluateSessionSemanticQualityV3,
  SEMANTIC_QUALITY_V3_THRESHOLDS,
  WORKED_EXAMPLE_CLOSURE_RE,
} from '@/lib/editorial/semantic-quality-contract';
import {
  buildCanonicalSessionPlanInstructions,
  buildCanonicalSessionPlanJsonExample,
  buildProjectBackboneWriterDirective,
  computeSessionPlanContractMinWords,
  SESSION_PLAN_WORD_CONTRACT,
} from './session-prompt-contract';
import { isTransientCapacityError, runScheduled } from '../writer-scheduler';
import { compactTextToWordBudget } from '../session-plan-expansion';
import {
  repairDanglingEnding,
  type PedagogicalTextRole,
} from '@/lib/editorial/pedagogical-text-fitter';
import {
  completeSessionPlans,
  hasCompleteWorkedExampleClosure,
  hasExplicitPracticeTask,
  resolveRemainingBudgetMs,
  sanitizeSessionPlans,
  type FallbackPlanContext,
  type WriterInput,
  type WriterOutput,
} from './writer-contract';
import { findGenericContent, isGenericText } from '../quality/no-generic-content';

export type SessionMissionType = 'foundation' | 'lab' | 'project' | 'evaluation';

// ─── Parámetros ─────────────────────────────────────────────────────────────

export function resolvePackSize(): number {
  const env = Number(process.env.BOOK_WRITER_PACK_SIZE);
  if (Number.isFinite(env) && env >= 1) return Math.min(4, Math.floor(env));
  return 3;
}

/** ~3 sesiones × ~1,280 palabras en JSON + aplicacionResuelta + sintesisVisual: holgura v3 para evitar truncamiento. */
export const SESSION_PACK_MAX_TOKENS = 20480;
export const SESSION_PACK_TIMEOUT_MS = 75_000;
const PACK_ATTEMPTS = 2;

/**
 * Divide las sesiones en paquetes equilibrados de tamaño ≤ packSize.
 * 8 → [3,3,2] · 4 → [2,2] · 6 → [3,3] · 5 → [3,2] · 1 → [1].
 */
export function shardSessions(sessions: number[], packSize = resolvePackSize()): number[][] {
  const list = [...sessions];
  if (list.length === 0) return [];
  const size = Math.max(1, Math.floor(packSize));
  const packs = Math.ceil(list.length / size);
  const base = Math.floor(list.length / packs);
  const extra = list.length % packs;
  const out: number[][] = [];
  let cursor = 0;
  for (let i = 0; i < packs; i++) {
    const take = base + (i < extra ? 1 : 0);
    out.push(list.slice(cursor, cursor + take));
    cursor += take;
  }
  return out;
}

// ─── Densidad por sesión ────────────────────────────────────────────────────

export interface DensityThresholds {
  minContenidoWords: number;
  minContenidoParagraphs: number;
  minEjemploWords: number;
  minEjemploSteps: number;
  minPractica: number;
  minPracticaEnunciadoWords: number;
  maxPracticaEnunciadoWords?: number;
  minAplicacionWords: number;
  /** Palabras totales mínimas del plan (siempre >= suma de mínimos del contrato: 1,151 y <= maxTotalWords). */
  minTotalWords: number;
  /** Tope máximo estricto de palabras por sesión en contrato v3 (1,400 — SSoT: SEMANTIC_QUALITY_V3_THRESHOLDS). */
  maxTotalWords?: number;
  /** Exigir dígito o '=' en el cierre del ejemplo (familias cuantitativas). */
  requireNumericExample?: boolean;
  /** Exigir objeto `sintesisVisual` completo (V2/V3) para alimentar 08_Presentaciones y 09_Infografías. */
  requireVisualSynthesis?: boolean;
  /** Exigir objeto `aplicacionResuelta` válido (contrato V3: 3 pasos, 100–140 palabras, caso distinto). */
  requireAplicacionResuelta?: boolean;
  minAplicacionResueltaWords?: number;
  maxAplicacionResueltaWords?: number;
}

export interface DensityReport {
  ok: boolean;
  words: number;
  deficits: string[];
}

const wordCount = (s: string | undefined): number => (s ? s.split(/\s+/).filter(Boolean).length : 0);

/**
 * Objetivo de palabras por plan derivado del presupuesto de la misión (SSoT: `SEMANTIC_QUALITY_V3_THRESHOLDS`).
 * Alinea el objetivo de los writers con el contrato canónico V3 (1,160–1,400 palabras/sesión)
 * reservando ~6% para narrativa de la misión y acotando siempre al techo estricto de 1,400 palabras.
 */
export function sessionPlanWordTarget(idealWordsForMission: number, sessionCount: number): number {
  const per = idealWordsForMission / Math.max(1, sessionCount);
  const rawTarget = Math.round(per * 0.94);
  return Math.min(
    SEMANTIC_QUALITY_V3_THRESHOLDS.totalMaxWords,
    Math.max(SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords, rawTarget)
  );
}

/**
 * Umbrales de densidad alineados 1:1 con `SESSION_PLAN_WORD_CONTRACT` y `SEMANTIC_QUALITY_V3_THRESHOLDS` (SSoT V3):
 * - `minTotalWords`: >= suma exacta de mínimos del contrato (1,151) y nunca supera `totalMaxWords` (1,400).
 * - `maxTotalWords`: 1,400 en modo v3 (para que una sesión sobredimensionada se compacte dentro de SessionShard).
 * - `minContenidoWords`: 300 (piso duro v3).
 * - `minEjemploWords`: 220 (piso duro v3).
 * - `minPractica`: 2 ejercicios con enunciado de 45–75 palabras.
 * - `minAplicacionWords`: 45 palabras.
 * - `requireAplicacionResuelta`: true por defecto (3 pasos, 100–140 palabras, caso distinto al ejemplo).
 */
export function densityThresholdsFor(
  targetWordsPerPlan: number,
  requireNumericExample = false,
  requireVisualSynthesis = false,
  requireAplicacionResuelta = true
): DensityThresholds {
  const safeTarget = Math.max(900, Math.round(targetWordsPerPlan));
  const cappedTarget = requireAplicacionResuelta
    ? Math.min(SEMANTIC_QUALITY_V3_THRESHOLDS.totalMaxWords, safeTarget)
    : safeTarget;
  const contractMinSum = computeSessionPlanContractMinWords();
  const v3MinCap = SEMANTIC_QUALITY_V3_THRESHOLDS.totalMaxWords - 40; // 1,360 <= 1,400: deja margen de compactación
  const rawMinTotal = Math.max(contractMinSum, Math.round(cappedTarget * 0.992));
  const minTotalWords = requireAplicacionResuelta ? Math.min(v3MinCap, rawMinTotal) : rawMinTotal;

  return {
    minContenidoWords: SEMANTIC_QUALITY_V3_THRESHOLDS.contenidoMinWords,
    minContenidoParagraphs: 3,
    minEjemploWords: SEMANTIC_QUALITY_V3_THRESHOLDS.ejemploMinWords,
    minEjemploSteps: 3,
    minPractica: SEMANTIC_QUALITY_V3_THRESHOLDS.practicaMinItems,
    minPracticaEnunciadoWords: SEMANTIC_QUALITY_V3_THRESHOLDS.practicaEnunciadoMinWords,
    maxPracticaEnunciadoWords: SEMANTIC_QUALITY_V3_THRESHOLDS.practicaEnunciadoMaxWords,
    minAplicacionWords: SEMANTIC_QUALITY_V3_THRESHOLDS.aplicacionMinWords,
    minTotalWords,
    ...(requireAplicacionResuelta
      ? { maxTotalWords: SEMANTIC_QUALITY_V3_THRESHOLDS.totalMaxWords }
      : {}),
    requireNumericExample,
    requireVisualSynthesis,
    requireAplicacionResuelta,
    minAplicacionResueltaWords: SEMANTIC_QUALITY_V3_THRESHOLDS.aplicacionResueltaMinWords,
    maxAplicacionResueltaWords: SEMANTIC_QUALITY_V3_THRESHOLDS.aplicacionResueltaMaxWords,
  };
}

function aplicacionResueltaWordCount(plan: SessionPlan): number {
  const ar = plan.aplicacionResuelta;
  if (!ar) return 0;
  return wordCount(
    [ar.planteamiento || '', ...(ar.pasos || []), ar.resultado || '', ar.verificacion || ''].join(' ')
  );
}

/**
 * Valida presencia, esquema (3+ pasos), rango exacto [100, 140] palabras y no-duplicación
 * de `aplicacionResuelta` respecto a `ejemploResuelto` (Contrato Editorial V3).
 */
export function validateAplicacionResueltaDeficits(
  plan: SessionPlan,
  t?: Pick<DensityThresholds, 'minAplicacionResueltaWords' | 'maxAplicacionResueltaWords'>
): string[] {
  return validateAplicacionResueltaContract(plan, {
    minWords: t?.minAplicacionResueltaWords ?? SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.min,
    maxWords: t?.maxAplicacionResueltaWords ?? SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.max,
  });
}

/**
 * Valida presencia y completitud mínima de `sintesisVisual` (V2) para prevenir
 * caídas a destilación heurística sobre párrafos largos en 08_Presentaciones y 09_Infografías.
 */
export function validateVisualSynthesisDeficits(plan: SessionPlan): string[] {
  const sv = plan.sintesisVisual;
  if (!sv) {
    return ['falta el objeto sintesisVisual obligatorio (conceptoBreve, formulaOReglaClave, ejemploBreve y mapaConceptual)'];
  }
  const issues: string[] = [];
  if (wordCount(sv.conceptoBreve) < 15) {
    issues.push(`sintesisVisual.conceptoBreve es insuficiente (${wordCount(sv.conceptoBreve)} palabras; mínimo 15)`);
  }
  if (!sv.formulaOReglaClave || sv.formulaOReglaClave.trim().length < 3) {
    issues.push('sintesisVisual.formulaOReglaClave está vacío');
  }
  const ej = sv.ejemploBreve;
  const pasosValidos = (ej?.pasos || []).filter((p) => typeof p === 'string' && p.trim().length >= 8).length;
  if (!ej || wordCount(ej.planteamiento) < 10 || pasosValidos < 2 || wordCount(ej.conclusion) < 5) {
    issues.push('sintesisVisual.ejemploBreve incompleto (requiere planteamiento, ≥2 pasos y conclusión)');
  }
  const mc = sv.mapaConceptual;
  if (
    !mc ||
    wordCount(mc.definicionClave) < 6 ||
    wordCount(mc.criterioDesarrollo) < 6 ||
    wordCount(mc.errorComun) < 6 ||
    wordCount(mc.correccionBreve) < 6
  ) {
    issues.push('sintesisVisual.mapaConceptual incompleto (requiere los 4 campos con desarrollo suficiente)');
  }
  return issues;
}

/**
 * Tolerancia editorial acotada (15%) sobre `ejemploResuelto` únicamente cuando la sesión ya
 * cumple el volumen total mínimo y el ejemplo tiene todos los pasos y cierre verificable.
 * Evita tormentas de reparación (y saturación de cuota IA) por variaciones menores (p. ej. 201–214 vs 220 palabras)
 * en asignaturas cualitativas/humanísticas sin relajar el piso para ejemplos cortos o incompletos.
 */
const EJEMPLO_EDITORIAL_TOLERANCE_RATIO = 0.85;

function effectiveMinEjemploWords(
  plan: SessionPlan,
  t: DensityThresholds,
  steps: number,
  hasClosure: boolean,
  totalWords: number
): number {
  // En contrato v3 (requireAplicacionResuelta activo) el piso duro de 220 palabras no se relaja.
  if (t.requireAplicacionResuelta) {
    return t.minEjemploWords;
  }
  if (steps >= t.minEjemploSteps && hasClosure && totalWords >= t.minTotalWords) {
    return Math.round(t.minEjemploWords * EJEMPLO_EDITORIAL_TOLERANCE_RATIO);
  }
  return t.minEjemploWords;
}

function isValidPracticaForDensity(
  p: SessionPlan['practica'][number],
  t: DensityThresholds
): boolean {
  const w = wordCount(p.enunciado);
  const maxW = t.maxPracticaEnunciadoWords ?? SESSION_PLAN_WORD_CONTRACT.fields.practicaEnunciadoPerItem.max;
  return (
    w >= t.minPracticaEnunciadoWords &&
    w <= maxW &&
    hasExplicitPracticeTask(p.enunciado) &&
    Boolean(p.pista) &&
    !isGenericText(p.pista)
  );
}

export function evaluateSessionPlanDensity(plan: SessionPlan, t: DensityThresholds): DensityReport {
  const words = countSessionPlanWords(plan);
  const explicitParagraphs = (plan.contenido || '')
    .split(/\n\s*\n/)
    .filter((p) => wordCount(p) >= 40).length;
  // sanitizeSessionPlans normaliza espacios múltiples (\s{2,} → ' '), por lo que también contamos
  // bloques discursivos sustanciales separados por punto o etiqueta "Párrafo N".
  const discourseBlocks = (plan.contenido || '')
    .split(/(?:\n\s*\n|\.\s+|(?=Párrafo\s*\d+\s*:))/i)
    .filter((p) => wordCount(p) >= 40).length;
  const paragraphs = Math.max(explicitParagraphs, discourseBlocks);
  const steps = (plan.ejemploResuelto || '').match(/Paso\s*\d+/gi)?.length ?? 0;

  // Modo V3 (SSoT único): delega las reglas semánticas deterministas a `evaluateSessionSemanticQualityV3`
  // y conserva únicamente los checks estructurales adicionales propios del generador (párrafos, 3 pasos,
  // cierre cuantitativo/sin cola colgante, consigna explícita en práctica y sintesisVisual).
  if (t.requireAplicacionResuelta) {
    const semantic = evaluateSessionSemanticQualityV3(plan, {
      enforceCachedJudgeVerdict: false,
      requireEjemploClosure: true,
    });
    const deficits: string[] = [...semantic.issues];

    if (paragraphs < t.minContenidoParagraphs) {
      deficits.push(
        `contenido tiene ${paragraphs} párrafos sustanciales (mínimo ${t.minContenidoParagraphs})`
      );
    }
    if (steps < t.minEjemploSteps) {
      deficits.push(`ejemploResuelto tiene ${steps} pasos numerados (mínimo ${t.minEjemploSteps})`);
    }
    const hasGeneratorClosure = hasCompleteWorkedExampleClosure(plan.ejemploResuelto || '', {
      requireNumeric: t.requireNumericExample,
    });
    if (!hasGeneratorClosure && !semantic.issues.some((i) => /ejemploResuelto/i.test(i) && /cierre/i.test(i))) {
      deficits.push('ejemploResuelto no cierra con resultado, ecuación o conclusión verificable');
    }

    const practica = plan.practica || [];
    const goodPractica = practica.filter((p) => isValidPracticaForDensity(p, t)).length;
    if (goodPractica < t.minPractica) {
      const maxW =
        t.maxPracticaEnunciadoWords ?? SEMANTIC_QUALITY_V3_THRESHOLDS.practicaEnunciadoMaxWords;
      deficits.push(
        `solo ${goodPractica} ejercicios completos con enunciado (${t.minPracticaEnunciadoWords}–${maxW} palabras) y pista propia (mínimo ${t.minPractica})`
      );
    }

    if (t.requireVisualSynthesis) {
      deficits.push(...validateVisualSynthesisDeficits(plan));
    }
    if (
      words < t.minTotalWords &&
      t.minTotalWords > SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords &&
      !semantic.issues.some((i) => /total de sesión/i.test(i))
    ) {
      deficits.push(`el plan suma ${words} palabras (mínimo ${t.minTotalWords})`);
    }

    return { ok: deficits.length === 0, words, deficits };
  }

  // Modo legado V2 (requireAplicacionResuelta = false): conserva tolerancia histórica del 15% en ejemploResuelto.
  const deficits: string[] = [];
  const contenidoWords = wordCount(plan.contenido);
  if (contenidoWords < t.minContenidoWords) {
    deficits.push(`contenido tiene ${contenidoWords} palabras (mínimo ${t.minContenidoWords})`);
  }
  if (paragraphs < t.minContenidoParagraphs) {
    deficits.push(`contenido tiene ${paragraphs} párrafos sustanciales (mínimo ${t.minContenidoParagraphs})`);
  }
  const ejemploWords = wordCount(plan.ejemploResuelto);
  const hasClosure = hasCompleteWorkedExampleClosure(plan.ejemploResuelto || '', {
    requireNumeric: t.requireNumericExample,
  });
  const minEjemploEffective = effectiveMinEjemploWords(plan, t, steps, hasClosure, words);
  if (ejemploWords < minEjemploEffective) {
    deficits.push(`ejemploResuelto tiene ${ejemploWords} palabras (mínimo ${minEjemploEffective})`);
  }
  if (steps < t.minEjemploSteps) {
    deficits.push(`ejemploResuelto tiene ${steps} pasos numerados (mínimo ${t.minEjemploSteps})`);
  }
  if (!hasClosure) {
    deficits.push('ejemploResuelto no cierra con resultado, ecuación o conclusión verificable');
  }
  const practica = plan.practica || [];
  const goodPractica = practica.filter((p) => isValidPracticaForDensity(p, t)).length;
  if (goodPractica < t.minPractica) {
    const maxW = t.maxPracticaEnunciadoWords ?? SESSION_PLAN_WORD_CONTRACT.fields.practicaEnunciadoPerItem.max;
    deficits.push(
      `solo ${goodPractica} ejercicios completos con enunciado (${t.minPracticaEnunciadoWords}–${maxW} palabras) y pista propia (mínimo ${t.minPractica})`
    );
  }
  const aplicacionWords = wordCount(plan.aplicacion);
  if (aplicacionWords < t.minAplicacionWords) {
    deficits.push(`aplicacion tiene ${aplicacionWords} palabras (mínimo ${t.minAplicacionWords})`);
  }
  if (t.requireVisualSynthesis) {
    deficits.push(...validateVisualSynthesisDeficits(plan));
  }
  if (words < t.minTotalWords) {
    deficits.push(`el plan suma ${words} palabras (mínimo ${t.minTotalWords})`);
  }
  return { ok: deficits.length === 0, words, deficits };
}

// ─── Prompts ────────────────────────────────────────────────────────────────

const MISSION_LABEL: Record<SessionMissionType, string> = {
  foundation: 'fundamentación e intuición (Concepto Cero)',
  lab: 'práctica y taller',
  project: 'proyecto integrador',
  evaluation: 'evaluación formativa y cierre',
};

export interface SessionShardContext {
  input: WriterInput;
  missionType: SessionMissionType;
  missionTitle: string;
  /** TODAS las sesiones de la misión (se reparten en paquetes). */
  coveredSessions: number[];
  /** Nombre visible de la disciplina (adapter.displayName). */
  disciplineName: string;
  fallbackContext: FallbackPlanContext;
  /** Objetivo de palabras por plan (ver sessionPlanWordTarget). */
  targetWordsPerPlan: number;
  /** Reglas adicionales propias del writer (p. ej. guardrails terminológicos). */
  extraGuardrails?: string;
  /** Términos de la planeación asignados a este redactor (se reparten entre sus paquetes). */
  requiredTerms?: string[];
  /** Exigir `sintesisVisual` completo al validar densidad de planes (por defecto true en V2). */
  requireVisualSynthesis?: boolean;
}

function sessionLine(input: WriterInput, sessionNumber: number): string {
  const s = input.sessions.find((x) => x.sessionNum === sessionNumber);
  if (!s) return `Sesión ${sessionNumber}`;
  const parts = [`Sesión ${sessionNumber} (${s.phase})`, s.title && `tema: ${s.title}`, s.focus && `enfoque: ${s.focus}`];
  if (s.evidence) parts.push(`evidencia: ${s.evidence}`);
  return parts.filter(Boolean).join(' — ');
}

/** Reparte los términos requeridos entre paquetes (round-robin) para que cada término aparezca en ≥1 paquete. */
export function distributeTermsAcrossPacks(terms: string[], packCount: number): string[][] {
  const out: string[][] = Array.from({ length: Math.max(1, packCount) }, () => []);
  terms.forEach((t, i) => out[i % out.length].push(t));
  return out;
}

export function buildSessionPackPrompts(
  ctx: SessionShardContext,
  packSessions: number[],
  opts: { packTerms?: string[]; directive?: string } = {}
): { system: string; user: string } {
  const { input, missionType } = ctx;
  const alignment = buildPlanningAlignmentPrompt(
    input.planningActivities,
    missionType,
    input.uacName,
    input.component,
    input.curriculumName,
    input.careerOrProgramName
  );
  const termsBlock =
    opts.packTerms && opts.packTerms.length > 0
      ? `\nCONCEPTOS, SABERES Y MATERIALES DE LA PLANEACIÓN QUE ESTAS SESIONES DEBEN CUBRIR (intégralos de forma natural en sustantivo o presente dentro de la explicación, ejemplos y prácticas; si algún término viene conjugado en futuro como 'Identificarás...', conviértelo a forma conceptual o presente): ${opts.packTerms.join(' | ')}`
      : '';
  const directiveBlock = opts.directive ? `\n[REQUISITO CRÍTICO DE REPARACIÓN]: ${opts.directive}` : '';
  const firstSession = packSessions[0];
  const adapter = getDisciplinaryAdapter(
    input.uacName,
    input.component,
    input.curriculumName || input.careerOrProgramName
  );
  const canonicalSessionContract = buildCanonicalSessionPlanInstructions(adapter, missionType, {
    firstSession,
  });
  const canonicalSessionJson = buildCanonicalSessionPlanJsonExample(adapter, firstSession);
  const appliedEvidenceRule = adapter.requiresQuantitativeData
    ? 'Debe resolver el MISMO procedimiento técnico del objetivo con al menos 2 herramientas/parámetros reales y una decisión; una suma, resta o regla de tres aislada NO basta.'
    : adapter.family === 'computacional_algoritmica'
      ? 'Debe resolver el MISMO procedimiento técnico del objetivo con al menos 2 herramientas/parámetros reales y una decisión verificable (salida, configuración o criterio de seguridad/rendimiento); una suma, resta o regla de tres aislada NO basta.'
      : 'Debe resolver el MISMO procedimiento o análisis del objetivo con al menos 2 herramientas, fuentes o criterios reales y una decisión justificada; una suma, resta o regla de tres aislada NO basta.';
  const appliedScaleRule = adapter.requiresQuantitativeData
    ? 'Mantén una escala de datos comparable al ejemploResuelto.'
    : 'Mantén un nivel de complejidad y una escala de datos comparable al ejemploResuelto cuando existan datos numéricos.';
  const appliedVerificationRequirement = adapter.requiresQuantitativeData
    ? 'incluye al menos un cálculo o métrica de rendimiento real'
    : adapter.family === 'computacional_algoritmica'
      ? 'incluye al menos una salida verificable, una métrica técnica o un criterio de seguridad/rendimiento observado'
      : 'incluye al menos una evidencia, parámetro o criterio verificable propio del caso';
  const backboneBlock = buildProjectBackboneWriterDirective(
    input.blockProjectBackbone,
    packSessions
  );

  const system = `Eres AUTOR DE LIBRO DE TEXTO para estudiantes de Bachillerato en Puebla (MCCEMS), especialista en ${ctx.disciplineName}.
Redactas los PLANES DE SESIÓN de la misión de ${MISSION_LABEL[missionType]} ("${ctx.missionTitle}") de un LIBRO PARA EL ESTUDIANTE, NO una guía para el docente: el estudiante debe poder aprender SOLO, leyendo el libro, sin que el maestro esté presente.
UAC: "${input.uacName}" (${input.subsystem.toUpperCase()}).
${alignment}${backboneBlock}${termsBlock}${ctx.extraGuardrails ? `\n${ctx.extraGuardrails}` : ''}${input.institutionalContext ? `\n\n${input.institutionalContext}` : ''}

REGLAS DE VOZ (CRÍTICO — el libro es del ESTUDIANTE):
- Escribe SIEMPRE en segunda persona dirigida al estudiante ("tú", "vas a aprender", "tu cuaderno", "observa", "resuelve").
- PROHIBIDO usar etiquetas "Docente:" o "Estudiante:", y verbos de instrucción al maestro ("activar el interés", "exponer y problematizar", "verificar comprensión", "orientar el avance", "plantear la situación", "retomar el desafío"). Eso va en el plan de clase, NO en el libro.
- El contenido debe ser REAL y AUTODIDACTA: definiciones, explicaciones, ejemplos resueltos con evidencia concreta (datos, configuraciones, código, fuentes o casos verificables) y ejercicios con evidencia concreta. Un estudiante que lee el libro aprende el tema.


Devuelve EXCLUSIVAMENTE un objeto JSON válido con el Contrato Canónico V3 de abajo:

${canonicalSessionContract}

EJEMPLO JSON CANÓNICO DE REFERENCIA:
${canonicalSessionJson}

PRECEDENCIA: este Contrato Canónico V3 sustituye cualquier cuota, estructura o ejemplo de sessionPlans indicado antes en este prompt.`;

  const siblings = ctx.coveredSessions.filter((n) => !packSessions.includes(n));
  const siblingLines = siblings.map((n) => `- ${sessionLine(input, n)}`).join('\n');
  const f = SESSION_PLAN_WORD_CONTRACT.fields;
  const user = `UAC: ${input.uacName}
Subsistema: ${input.subsystem.toUpperCase()}
Semestre: ${input.planning.semester}
Bloque: ${input.blockName}
Misión: ${ctx.missionTitle} (sesiones de la misión: ${ctx.coveredSessions.join(', ')})
Perfil de estudiantes: ${input.studentProfile}
Problemática PAEC: ${input.paecContext}

SESIONES QUE DEBES REDACTAR AHORA (exactamente ${packSessions.length}: ${packSessions.join(', ')}):
${packSessions.map((n) => `- ${sessionLine(input, n)}`).join('\n')}
${siblingLines ? `\nOTRAS SESIONES DE LA MISIÓN (las redactan otros autores; NO repitas su enfoque, solo mantén coherencia progresiva):\n${siblingLines}\n` : ''}${directiveBlock}
GATE FINAL DE LONGITUD Y ESTRUCTURA V3 (PROHIBIDO RESPONDER SI ALGUNA SESIÓN INCUMPLE):
- No abrevies ninguna sesión del paquete (${packSessions.join(', ')}): cada sesión debe incluir "contractVersion": "v3" y la misma extensión completa que la primera.
- "contenido": ${f.contenido.min} a ${f.contenido.max} palabras en EXACTAMENTE 3 párrafos separados por \\n\\n (100 a 120 palabras cada párrafo).
- "ejemploResuelto": ${f.ejemploResuelto.min} a ${f.ejemploResuelto.max} palabras en 5 líneas separadas por \\n: "Planteamiento:" (50–60 palabras), "Paso 1:", "Paso 2:", "Paso 3:" (45–52 palabras cada uno) y cierre LITERAL "Paso 4: Conclusión:" o "Paso 4: Resultado:" (35–44 palabras).
- "aplicacionResuelta": ${f.aplicacionResuelta.min} a ${f.aplicacionResuelta.max} palabras totales (APUNTA A 100–135; si tu borrador supera 138, RECÓRTALO antes de responder) sobre un CASO DISTINTO al ejemploResuelto ("planteamiento" 25–35 palabras, "pasos": 3 acciones secuenciales de 15–22 palabras c/u con verbo, datos y resultado parcial, "resultado" 15–20 palabras, "verificacion" 15–19 palabras con comprobación ya realizada y resultado explícito, NO una tarea futura). ${appliedEvidenceRule} Si el objetivo pide representar un fenómeno (colonialismo de datos, brecha, desigualdad), modela ese fenómeno central y no un tema adyacente. ${appliedScaleRule}
- "practica": 2 ejercicios completos y resolubles (Ejercicio 1 autocontenido en cuaderno; Ejercicio 2 análisis/evaluación/creación Bloom alto con datos y consigna cerrada, NO una pregunta de reflexión); cada "enunciado" de ${f.practicaEnunciadoPerItem.min} a ${f.practicaEnunciadoPerItem.max} palabras con datos y consigna explícita, cada "pista" de ${f.practicaPistaPerItem.min} a ${f.practicaPistaPerItem.max} palabras, y "solucion" de 3 a 5 pasos (${f.practicaSolucionPerItem.min} a ${f.practicaSolucionPerItem.max} palabras).
- "aplicacion": ${f.aplicacion.min} a ${f.aplicacion.max} palabras con entregable observable y criterio de verificación; debe ser resolución de caso o producto técnico verificable, NO mapa conceptual, folleto, reflexión o lista. Evita "portafolio de evidencias", "memoria técnica", "reporte técnico", "presentación de resultados" y "lámina"; PROHIBIDO "Tu trabajo será evaluado/revisado/calificado por el docente".
- "productoIntegrador": evidencia técnica concreta en segunda persona; PROHIBIDO "portafolio de evidencias", "expediente de bloque" o cualquier etiqueta administrativa.
- "ejemploResuelto" debe avanzar sin saltos lógicos: cada paso parte del anterior y, si pasas de diagnóstico a implementación, explica la validación intermedia con datos o con la comunidad. Toda métrica debe tener unidad, instrumento y criterio de validez cuando exista; la verificación final contrasta contra límite, norma, cálculo inverso o dato observado, no repite la operación.
- PROHIBIDO reutilizar en "aplicacionResuelta" la misma secuencia de cálculo, fórmula o modelo del "ejemploResuelto" cambiando solo las cifras; usa otro procedimiento o variable de decisión.
- PROHIBIDO el tono de manual ("debes", "es necesario", "se debe", "se recomienda"); escribe en segunda persona ("tú calculas", "tú comparas", "tú registras").
- "sintesisVisual": objeto completo (conceptoBreve 25–38 palabras, formulaOReglaClave, ejemploBreve con planteamiento/pasos/conclusion y mapaConceptual con sus 4 campos).
- Total por sesión: ${SESSION_PLAN_WORD_CONTRACT.targetMin} a ${SESSION_PLAN_WORD_CONTRACT.targetMax} palabras. Si algún campo queda corto en tu borrador, EXPÁNDELO antes de emitir el JSON.

VERIFICACIÓN FINAL ANTES DE RESPONDER (repasa cada punto; si algo falla, corrige el borrador):
- Cada sesión responde literalmente a su "sessionTopic" y "sessionFocus". Si el tema es técnico, cierra con un puente explícito a la ciudadanía digital y al proyecto comunitario; no divagues en un tema ajeno a la UAC.
- "aplicacionResuelta" usa un caso DISTINTO del "ejemploResuelto" (otro escenario, otros datos, otras herramientas y OTRA secuencia de cálculo/fórmula/modelo, no solo cifras cambiadas), suma 100–135 palabras, se narra en segunda persona (no en imperativo de manual) y tiene 3 pasos con acción + dato + resultado parcial y una "verificacion" ya ejecutada; ${appliedVerificationRequirement} y resuelve el mismo procedimiento técnico del objetivo con 2+ herramientas/parámetros y una decisión. Una suma, resta o regla de tres aislada NO es suficiente.
- Si el objetivo pide impacto psicosocial o comunitario, sitúa el caso en un plantel o comunidad concreta e incluye una consecuencia o decisión sobre las personas, no solo un cálculo técnico. Si el objetivo pide representar colonialismo de datos, brecha o desigualdad, modela ese fenómeno central y no un tema adyacente.
- "aplicacion" es una resolución de caso o producto técnico verificable, no un mapa conceptual/reflexión/folleto; "productoIntegrador" evita "portafolio de evidencias" y toda voz administrativa. Verifica la aritmética cuando haya porcentajes o totales: cada uno corresponde exactamente a los datos del caso.
- PROHIBIDO el literal "Tu trabajo será evaluado/revisado/calificado" y cualquier voz de docente o evaluador; la aplicación la ejecuta y verifica el estudiante.
- "practica[1]" es un ejercicio resoluble con datos, casos o evidencias y consigna cerrada, no una pregunta de reflexión u opinión; cada pista debe ser técnicamente verdadera y no contradecir la solución.

CRITERIOS DE AUDITORÍA ADVERSARIAL (el auditor evalúa 5 dimensiones de 20 puntos y exige 75/100; cúmplelos TODOS):
- Coherencia temática: objetivo, contenido, ejemplo y aplicación resuelven el mismo tema; la aplicación no se desvía a un tema adyacente. Si el objetivo pide representar colonialismo de datos, la aplicación resuelta debe analizar actores, extracción de datos y beneficios, no solo métricas de velocidad o costo. Si pide modelar brecha o desigualdad digital, usa las mismas variables del contenido (IIU, S, Δ) y no la sustituyas por extracción de datos ni por costos arbitrarios.
- Rigor del ejemplo: pasos reales y verificables; si mencionas gráfica, tabla o fuente, incluye sus datos y su interpretación; cierra con un resultado comprobado.
- Coherencia técnica: define cada variable, fórmula y unidad antes de usarla; usa exactamente la misma fórmula y notación en contenido, ejemplo y aplicación; toda cifra debe derivarse de datos dados o de una medición descrita, nunca de un supuesto no explicado.
- Independencia de la aplicación resuelta: caso distinto, 3 pasos de 15–22 palabras con acción + dato + resultado parcial, resultado y verificación; cada paso interpreta el dato y toma una decisión técnica, no solo registra cifras; no repitas la lógica del ejemplo.
- Calidad de prácticas: ambas resolubles con datos o casos completos; la práctica 1 incluye un criterio de verificación explícito; la práctica 2 exige herramientas y una decisión técnica, no un dilema ambiguo.
- Voz estudiante: segunda persona directa; PROHIBIDO "se realiza", "se analiza", "es importante", "Un error común al analizar", lenguaje administrativo como "lámina", "evidencia", "reporte", "memoria" o instrucciones al docente; si el objetivo usa "lámina", nómbralo por su acción técnica (gráfico, tabla, diagrama); cero clichés.

Redacta los ${packSessions.length} planes de sesión completos con máxima profundidad y rigor, cada uno con su "sessionNumber" correcto y "contractVersion": "v3":
${directiveBlock}`;

  return { system, user };
}

// ─── Generación ─────────────────────────────────────────────────────────────

function sessionNumberOf(plan: unknown): number | null {
  if (!plan || typeof plan !== 'object') return null;
  const v = (plan as Record<string, unknown>).sessionNumber;
  return typeof v === 'number' ? v : null;
}

function extractPlans(raw: string, allowed: Set<number>): unknown[] {
  const parsed = robustJsonParse(raw);
  const candidate = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).sessionPlans)
      ? ((parsed as Record<string, unknown>).sessionPlans as unknown[])
      : [];
  return candidate.filter((p) => {
    const n = sessionNumberOf(p);
    return n !== null && allowed.has(n);
  });
}

async function callPack(
  ctx: SessionShardContext,
  sessions: number[],
  opts: { packTerms?: string[]; directive?: string; budgetDeadlineOverrideMs?: number },
  label: string
): Promise<unknown[]> {
  const { system, user } = buildSessionPackPrompts(ctx, sessions, opts);
  const deadlineMs = opts.budgetDeadlineOverrideMs ?? ctx.input.budgetDeadlineMs;
  const remainingBudgetMs = resolveRemainingBudgetMs(deadlineMs);
  const raw = await runScheduled(ctx.input.scheduler, label, () =>
    generateWithRotation(system, user, ctx.input.planning.teacherId, false, {
      jsonMode: true,
      maxTokens: SESSION_PACK_MAX_TOKENS,
      timeoutMs: SESSION_PACK_TIMEOUT_MS,
      remainingBudgetMs,
      signal: ctx.input.signal,
    })
  );
  return extractPlans(raw, new Set(sessions));
}

/** Genera un paquete; si faltan sesiones reintenta SOLO las faltantes (máx. PACK_ATTEMPTS intentos). */
async function generatePack(
  ctx: SessionShardContext,
  pack: number[],
  opts: { packTerms?: string[]; directive?: string; budgetDeadlineOverrideMs?: number },
  packLabel: string
): Promise<unknown[]> {
  const collected: unknown[] = [];
  let remaining = [...pack];
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= PACK_ATTEMPTS && remaining.length > 0; attempt++) {
    if (ctx.input.signal?.aborted) break;
    try {
      const plans = await callPack(ctx, remaining, opts, `${packLabel}#${attempt}`);
      collected.push(...plans);
      const present = new Set(collected.map(sessionNumberOf).filter((n): n is number => n !== null));
      remaining = remaining.filter((n) => !present.has(n));
      if (remaining.length > 0) {
        logger.warn(`[SessionShard] ${packLabel} incompleto (intento ${attempt}): faltan sesiones ${remaining.join(', ')}.`);
      }
    } catch (err) {
      lastError = err;
      if (ctx.input.signal?.aborted) throw err;
      logger.warn(`[SessionShard] ${packLabel} falló (intento ${attempt}):`, { error: String(err) });
      if (isTransientCapacityError(err)) {
        break;
      }
    }
  }
  if (collected.length === 0 && lastError) throw lastError;
  return collected;
}

export interface ShardDiagnostics {
  packs: number[][];
  repairedSessions: number[];
  /**
   * Siempre vacío en un retorno exitoso: si tras reparar queda alguna sesión deficiente,
   * `generateShardedSessionPlans` lanza `SessionDensityDeficiencyError` (fail-closed real).
   */
  stillDeficient: Array<{ session: number; deficits: string[] }>;
}

/**
 * Fail-closed de densidad: tras agotar la reparación quirúrgica queda al menos una sesión por
 * debajo de los umbrales de densidad (palabras, estructura o `sintesisVisual` incompleto).
 * Nunca se rellena con texto sintético ni se bajan umbrales: el writer falla y el job se reintenta.
 *
 * El mensaje incluye "Sesiones afectadas: N, M" para que `resolvePostRedactionEvictionTarget`
 * (job-worker) descarte únicamente el redactor propietario de esas sesiones al reintentar.
 */
export class SessionDensityDeficiencyError extends Error {
  readonly missionType: SessionMissionType;
  readonly uacName: string;
  readonly sessions: number[];
  readonly deficits: Array<{ session: number; deficits: string[] }>;
  readonly repairedSessions: number[];
  readonly attemptedRepairs: number[];

  constructor(params: {
    missionType: SessionMissionType;
    uacName: string;
    deficits: Array<{ session: number; deficits: string[] }>;
    repairedSessions: number[];
    attemptedRepairs: number[];
  }) {
    const sessions = params.deficits.map((d) => d.session);
    const detail = params.deficits
      .map((d) => `S${d.session}: ${d.deficits.join(' / ')}`)
      .join(' | ');
    super(
      `[SessionDensity] ${params.missionType} de "${params.uacName}" quedó por debajo del umbral de densidad tras reparar. ` +
        `Sesiones afectadas: ${sessions.join(', ')}. Reparadas con mejora parcial: ${params.repairedSessions.join(', ') || 'ninguna'}. ` +
        `Detalle: ${detail}. No se persiste; reintente la misión.`
    );
    this.name = 'SessionDensityDeficiencyError';
    this.missionType = params.missionType;
    this.uacName = params.uacName;
    this.sessions = sessions;
    this.deficits = params.deficits;
    this.repairedSessions = params.repairedSessions;
    this.attemptedRepairs = params.attemptedRepairs;
  }
}

export class RepairBudgetExhaustedError extends Error {
  readonly missionType: SessionMissionType;
  readonly uacName: string;
  readonly remainingBudgetMs: number;
  readonly minRequiredMs: number;
  readonly pendingSessions: number[];

  constructor(params: {
    missionType: SessionMissionType;
    uacName: string;
    remainingBudgetMs: number;
    minRequiredMs: number;
    pendingSessions: number[];
  }) {
    const remainingSec = Math.max(0, Math.round(params.remainingBudgetMs / 1000));
    const minSec = Math.round(params.minRequiredMs / 1000);
    super(
      `[SessionShard] Presupuesto crítico para reparar ${params.missionType} de "${params.uacName}" ` +
        `(restan ${remainingSec}s < ${minSec}s; sesiones pendientes: ${params.pendingSessions.join(', ')}). ` +
        'Error transitorio: se conserva el checkpoint para reintentar con presupuesto completo.'
    );
    this.name = 'RepairBudgetExhaustedError';
    this.missionType = params.missionType;
    this.uacName = params.uacName;
    this.remainingBudgetMs = params.remainingBudgetMs;
    this.minRequiredMs = params.minRequiredMs;
    this.pendingSessions = params.pendingSessions;
  }
}

/**
 * Genera TODOS los planes de sesión de una misión por paquetes paralelos, valida densidad por sesión
 * y repara quirúrgicamente SOLO los campos deficientes de cada sesión. Fail-closed:
 *  - si el presupuesto restante no alcanza para reparar lanza `RepairBudgetExhaustedError` (transitorio);
 *  - si falta alguna sesión lanza `IncompleteSessionPlansError` (vía completeSessionPlans);
 *  - si tras reparar queda alguna sesión por debajo del umbral de densidad (incluido `sintesisVisual`
 *    incompleto) lanza `SessionDensityDeficiencyError`.
 * NUNCA rellena con contenido sintético ni baja umbrales.
 */
const REPAIR_BATCH_SIZE = 3;
export const REPAIR_RESERVE_MS = 40_000;
export const MIN_REPAIR_BUDGET_MS = 30_000;
export const FIELD_REPAIR_MAX_TOKENS = 8192;
const FIELD_REPAIR_TIMEOUT_MS = 50_000;

export type RepairableSessionField =
  | 'contenido'
  | 'ejemploResuelto'
  | 'aplicacionResuelta'
  | 'practica'
  | 'aplicacion'
  | 'sintesisVisual'
  | 'objetivo'
  | 'motivacion'
  | 'saberesPrevios'
  | 'productoIntegrador'
  | 'autoevaluacion';

const REPAIRABLE_FIELD_SET: ReadonlySet<string> = new Set<RepairableSessionField>([
  'contenido',
  'ejemploResuelto',
  'aplicacionResuelta',
  'practica',
  'aplicacion',
  'sintesisVisual',
  'objetivo',
  'motivacion',
  'saberesPrevios',
  'productoIntegrador',
  'autoevaluacion',
]);

export interface DeficientTarget {
  plan: SessionPlan;
  report: DensityReport;
}

function countContenidoParagraphs(contenido: string | undefined): number {
  const explicitParagraphs = (contenido || '')
    .split(/\n\s*\n/)
    .filter((p) => wordCount(p) >= 40).length;
  const discourseBlocks = (contenido || '')
    .split(/(?:\n\s*\n|\.\s+|(?=Párrafo\s*\d+\s*:))/i)
    .filter((p) => wordCount(p) >= 40).length;
  return Math.max(explicitParagraphs, discourseBlocks);
}

function extractGenericFieldName(path: string): RepairableSessionField | null {
  const seg = path.split('.')[1]?.replace(/\[\d+\]$/, '');
  if (seg && REPAIRABLE_FIELD_SET.has(seg)) {
    return seg as RepairableSessionField;
  }
  return null;
}

function collectGenericRepairFields(plan: SessionPlan): Set<RepairableSessionField> {
  const fields = new Set<RepairableSessionField>();
  const issues = findGenericContent(plan, `session_${plan.sessionNumber}`);
  for (const issue of issues) {
    const field = extractGenericFieldName(issue.path);
    if (field) fields.add(field);
  }
  return fields;
}

function countGenericHitsOnField(plan: SessionPlan, field: RepairableSessionField): number {
  const issues = findGenericContent(plan, `session_${plan.sessionNumber}`);
  let count = 0;
  for (const issue of issues) {
    if (extractGenericFieldName(issue.path) === field) count++;
  }
  return count;
}

function evaluateContenidoFieldDeficits(plan: SessionPlan, t: DensityThresholds): number {
  let count = 0;
  if (wordCount(plan.contenido) < t.minContenidoWords) count++;
  if (countContenidoParagraphs(plan.contenido) < t.minContenidoParagraphs) count++;
  if (t.requireAplicacionResuelta) {
    count += countGenericHitsOnField(plan, 'contenido');
  }
  return count;
}

function evaluateEjemploFieldDeficits(plan: SessionPlan, t: DensityThresholds): number {
  let count = 0;
  const ejemploText = plan.ejemploResuelto || '';
  const steps = ejemploText.match(/Paso\s*\d+/gi)?.length ?? 0;
  const hasClosure = hasCompleteWorkedExampleClosure(ejemploText, {
    requireNumeric: t.requireNumericExample,
  });
  const minEjemploEffective = effectiveMinEjemploWords(
    plan,
    t,
    steps,
    hasClosure,
    countSessionPlanWords(plan)
  );
  if (wordCount(ejemploText) < minEjemploEffective) count++;
  if (steps < t.minEjemploSteps) count++;
  if (!hasClosure) {
    count++;
  }
  if (t.requireAplicacionResuelta) {
    if (!WORKED_EXAMPLE_CLOSURE_RE.test(ejemploText)) {
      count++;
    }
    try {
      const parsed = parseEjemploResuelto(ejemploText, { strictV3: true });
      if (parsed.pasos.length < SEMANTIC_QUALITY_V3_THRESHOLDS.ejemploMinSteps) {
        count++;
      }
    } catch {
      count++;
    }
    count += countGenericHitsOnField(plan, 'ejemploResuelto');
  }
  return count;
}

function countValidPracticaItems(plan: SessionPlan, t: DensityThresholds): number {
  const practica = plan.practica || [];
  return practica.filter((p) => isValidPracticaForDensity(p, t)).length;
}

function evaluatePracticaFieldDeficits(plan: SessionPlan, t: DensityThresholds): number {
  const practica = plan.practica || [];
  let count = 0;
  if (practica.length < t.minPractica) {
    count += t.minPractica - practica.length;
  }
  if (t.requireAplicacionResuelta) {
    const maxW =
      t.maxPracticaEnunciadoWords ?? SEMANTIC_QUALITY_V3_THRESHOLDS.practicaEnunciadoMaxWords;
    for (const item of practica) {
      const enWords = wordCount(item?.enunciado);
      const pistaLen = (item?.pista || '').trim().length;
      if (enWords < t.minPracticaEnunciadoWords || enWords > maxW) count++;
      if (pistaLen < SEMANTIC_QUALITY_V3_THRESHOLDS.practicaPistaMinChars || isGenericText(item?.pista || '')) {
        count++;
      }
      if (!hasExplicitPracticeTask(item?.enunciado || '')) count++;
    }
    count += countGenericHitsOnField(plan, 'practica');
  } else if (countValidPracticaItems(plan, t) < t.minPractica) {
    count++;
  }
  return count;
}

function evaluateAplicacionFieldDeficits(plan: SessionPlan, t: DensityThresholds): number {
  let count = 0;
  const text = plan.aplicacion || '';
  if (wordCount(text) < t.minAplicacionWords) count++;
  if (t.requireAplicacionResuelta) {
    if (EMPTY_APPLICATION_CLICHE_RE.test(text)) count++;
    count += countGenericHitsOnField(plan, 'aplicacion');
  }
  return count;
}

function countPracticaWords(plan: SessionPlan): number {
  return (plan.practica || []).reduce(
    (acc, p) =>
      acc +
      wordCount(p.enunciado) +
      wordCount(p.pista) +
      (p.solucion || []).reduce((sAcc, step) => sAcc + wordCount(step), 0),
    0
  );
}

function effectiveTotalMinWords(t: DensityThresholds): number {
  return t.requireAplicacionResuelta
    ? Math.max(t.minTotalWords, SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords)
    : t.minTotalWords;
}

/**
 * Identifica quirúrgicamente qué campos de la sesión causan el déficit o exceso de densidad/calidad,
 * mapeando todos los issues semánticos V3 (incluido exceso > 1,400 palabras, 3er ejercicio fuera de
 * rango, cierres y frases genéricas/clichés) a campos reparables concretos.
 */
export function classifyDeficientFields(
  plan: SessionPlan,
  t: DensityThresholds
): RepairableSessionField[] {
  const fields: RepairableSessionField[] = [];
  const addField = (field: RepairableSessionField) => {
    if (!fields.includes(field)) fields.push(field);
  };

  if (evaluateContenidoFieldDeficits(plan, t) > 0) {
    addField('contenido');
  }
  if (evaluateEjemploFieldDeficits(plan, t) > 0) {
    addField('ejemploResuelto');
  }
  if (
    t.requireAplicacionResuelta &&
    (validateAplicacionResueltaDeficits(plan, t).length > 0 ||
      countGenericHitsOnField(plan, 'aplicacionResuelta') > 0)
  ) {
    addField('aplicacionResuelta');
  }
  if (evaluatePracticaFieldDeficits(plan, t) > 0) {
    addField('practica');
  }
  if (evaluateAplicacionFieldDeficits(plan, t) > 0) {
    addField('aplicacion');
  }
  if (
    t.requireVisualSynthesis &&
    (validateVisualSynthesisDeficits(plan).length > 0 ||
      (t.requireAplicacionResuelta && countGenericHitsOnField(plan, 'sintesisVisual') > 0))
  ) {
    addField('sintesisVisual');
  }

  // Mapear cualquier frase genérica en campos auxiliares (objetivo, motivacion, saberesPrevios, etc.)
  if (t.requireAplicacionResuelta) {
    for (const genericField of collectGenericRepairFields(plan)) {
      addField(genericField);
    }
  }

  const totalWords = countSessionPlanWords(plan);

  // Compactación dirigida cuando la sesión excede el tope máximo V3 (1,400 palabras).
  // No basta con pedir el campo que rebasa su máximo individual: el exceso puede
  // deberse a la suma de varios campos dentro de rango. Se solicitan todos los
  // campos con holgura real para que la reparación tenga margen suficiente.
  if (t.maxTotalWords && totalWords > t.maxTotalWords) {
    const f = SESSION_PLAN_WORD_CONTRACT.fields;
    const hasHeadroom = (current: number, min: number): boolean => current > min + 5;

    if (hasHeadroom(wordCount(plan.contenido), f.contenido.min)) {
      addField('contenido');
    }
    if (hasHeadroom(wordCount(plan.ejemploResuelto), f.ejemploResuelto.min)) {
      addField('ejemploResuelto');
    }
    const practicaMinWords =
      f.practicaEnunciadoPerItem.min * f.practicaEnunciadoPerItem.count +
      f.practicaPistaPerItem.min * f.practicaPistaPerItem.count +
      f.practicaSolucionPerItem.min * f.practicaSolucionPerItem.count * 3;
    if (
      (plan.practica || []).length > f.practicaEnunciadoPerItem.count ||
      hasHeadroom(countPracticaWords(plan), practicaMinWords)
    ) {
      addField('practica');
    }
    if (hasHeadroom(wordCount(plan.aplicacion), f.aplicacion.min)) {
      addField('aplicacion');
    }
    if (
      t.requireAplicacionResuelta &&
      hasHeadroom(aplicacionResueltaWordCount(plan), f.aplicacionResuelta.min)
    ) {
      addField('aplicacionResuelta');
    }
    const visualMinWords =
      f.sintesisVisualConceptoBreve.min +
      f.sintesisVisualFormulaORegla.min +
      f.sintesisVisualEjemploPlanteamiento.min +
      f.sintesisVisualEjemploPasosPerItem.min * f.sintesisVisualEjemploPasosPerItem.minCount +
      f.sintesisVisualEjemploConclusion.min +
      f.sintesisVisualMapaDefinicion.min +
      f.sintesisVisualMapaCriterio.min +
      f.sintesisVisualMapaError.min +
      f.sintesisVisualMapaCorreccion.min;
    if (t.requireVisualSynthesis && hasHeadroom(visualSynthesisWordCount(plan), visualMinWords)) {
      addField('sintesisVisual');
    }

    const auxiliaryMins: Array<[RepairableSessionField, number]> = [
      ['objetivo', f.objetivo.min],
      ['motivacion', f.motivacion.min],
      ['saberesPrevios', f.saberesPrevios.min],
      ['productoIntegrador', f.productoIntegrador.min],
      ['autoevaluacion', f.autoevaluacionPerItem.min * f.autoevaluacionPerItem.count],
    ];
    for (const [field, min] of auxiliaryMins) {
      if (hasHeadroom(auxiliaryFieldWordCount(plan, field), min)) {
        addField(field);
      }
    }

    if (fields.length === 0) {
      addField('contenido');
      addField('ejemploResuelto');
    }
  } else if (fields.length === 0 && totalWords < effectiveTotalMinWords(t)) {
    addField('contenido');
    addField('ejemploResuelto');
  }

  return fields;
}

function auxiliaryFieldWordCount(plan: SessionPlan, field: RepairableSessionField): number {
  if (field === 'autoevaluacion') {
    return (plan.autoevaluacion || []).reduce((acc, item) => acc + wordCount(item), 0);
  }
  const val = plan[field as keyof SessionPlan];
  return typeof val === 'string' ? wordCount(val) : 0;
}

function visualSynthesisWordCount(plan: SessionPlan): number {
  const sv = plan.sintesisVisual;
  if (!sv || typeof sv !== 'object') return 0;
  const ej = sv.ejemploBreve;
  const mc = sv.mapaConceptual;
  return [
    sv.conceptoBreve,
    sv.formulaOReglaClave,
    ej?.planteamiento,
    ...(Array.isArray(ej?.pasos) ? ej.pasos : []),
    ej?.conclusion,
    mc?.definicionClave,
    mc?.criterioDesarrollo,
    mc?.errorComun,
    mc?.correccionBreve,
  ].reduce((acc, value) => acc + wordCount(typeof value === 'string' ? value : ''), 0);
}

interface CompactableTextField {
  get: () => string;
  set: (value: string) => void;
  minWords: number;
  role: PedagogicalTextRole;
  compact?: (targetWords: number) => string;
}

function hardTrimToAtLeast(raw: string, minWords: number): string {
  const all = raw.trim().split(/\s+/).filter(Boolean);
  if (all.length <= minWords) return raw;
  let take = minWords;
  let trimmed = repairDanglingEnding(all.slice(0, take).join(' '), true);
  while (wordCount(trimmed) < minWords && take < all.length) {
    take++;
    trimmed = repairDanglingEnding(all.slice(0, take).join(' '), true);
  }
  return trimmed;
}

function compactContenidoToWords(plan: SessionPlan, targetWords: number): string {
  const raw = plan.contenido || '';
  const paragraphs = raw
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  if (paragraphs.length !== 3) {
    return compactTextToWordBudget(raw, targetWords, 'concept');
  }
  const currentTotal = paragraphs.reduce((acc, paragraph) => acc + wordCount(paragraph), 0);
  if (currentTotal <= targetWords) return raw;
  const safeTarget = Math.max(SESSION_PLAN_WORD_CONTRACT.fields.contenido.min, targetWords);
  let remaining = safeTarget;
  const perParagraph = paragraphs.map((paragraph, index) => {
    const current = wordCount(paragraph);
    if (index === paragraphs.length - 1) {
      return Math.max(100, remaining);
    }
    const share = Math.max(
      100,
      Math.round((safeTarget * current) / Math.max(1, currentTotal))
    );
    remaining -= share;
    return Math.min(current, share);
  });
  const compacted = paragraphs
    .map((paragraph, index) =>
      compactTextToWordBudget(paragraph, Math.max(100, perParagraph[index] ?? 100), 'concept')
    )
    .join('\n\n');
  if (wordCount(compacted) >= SESSION_PLAN_WORD_CONTRACT.fields.contenido.min) {
    return compacted;
  }
  return paragraphs
    .map((paragraph) => hardTrimToAtLeast(paragraph, 100))
    .join('\n\n');
}

function compactEjemploToWords(plan: SessionPlan, targetWords: number): string {
  const raw = plan.ejemploResuelto || '';
  const lines = raw
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 5) {
    return compactTextToWordBudget(raw, targetWords, 'conclusion');
  }
  const closure = lines[lines.length - 1];
  const body = lines.slice(0, -1);
  const bodyCurrent = body.reduce((acc, line) => acc + wordCount(line), 0);
  const bodyTarget = Math.max(
    body.length * 20,
    Math.max(SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.min, targetWords) -
      wordCount(closure)
  );
  const compactedBody = body.map((line) => {
    const colon = line.indexOf(':');
    const label = colon >= 0 ? line.slice(0, colon + 1) : '';
    const text = colon >= 0 ? line.slice(colon + 1).trim() : line;
    const share = Math.max(
      20,
      Math.round((bodyTarget * wordCount(text)) / Math.max(1, bodyCurrent))
    );
    const compacted = compactTextToWordBudget(text, share, 'conclusion');
    return `${label}${label ? ' ' : ''}${compacted}`.trim();
  });
  return [...compactedBody, closure].join('\n');
}

function collectCompactableFields(plan: SessionPlan): CompactableTextField[] {
  const f = SESSION_PLAN_WORD_CONTRACT.fields;
  const fields: CompactableTextField[] = [];
  const addString = (
    get: () => string,
    set: (value: string) => void,
    minWords: number,
    role: PedagogicalTextRole
  ) => {
    fields.push({ get, set, minWords, role });
  };

  addString(() => plan.objetivo, (value) => (plan.objetivo = value), f.objetivo.min, 'concept');
  addString(
    () => plan.motivacion,
    (value) => (plan.motivacion = value),
    f.motivacion.min,
    'application'
  );
  addString(
    () => plan.saberesPrevios,
    (value) => (plan.saberesPrevios = value),
    f.saberesPrevios.min,
    'concept'
  );
  addString(
    () => plan.productoIntegrador,
    (value) => (plan.productoIntegrador = value),
    f.productoIntegrador.min,
    'concept'
  );
  (plan.autoevaluacion || []).forEach((item, index) => {
    addString(
      () => plan.autoevaluacion[index],
      (value) => (plan.autoevaluacion[index] = value),
      f.autoevaluacionPerItem.min,
      'concept'
    );
  });
  (plan.recursos || []).forEach((item, index) => {
    addString(
      () => plan.recursos[index].titulo,
      (value) => (plan.recursos[index].titulo = value),
      f.recursosTituloPerItem.min,
      'concept'
    );
  });

  const visual = plan.sintesisVisual;
  if (visual && typeof visual === 'object') {
    addString(
      () => visual.conceptoBreve,
      (value) => (visual.conceptoBreve = value),
      f.sintesisVisualConceptoBreve.min,
      'concept'
    );
    addString(
      () => visual.formulaOReglaClave,
      (value) => (visual.formulaOReglaClave = value),
      f.sintesisVisualFormulaORegla.min,
      'concept'
    );
    addString(
      () => visual.ejemploBreve.planteamiento,
      (value) => (visual.ejemploBreve.planteamiento = value),
      f.sintesisVisualEjemploPlanteamiento.min,
      'concept'
    );
    (visual.ejemploBreve.pasos || []).forEach((_, index) => {
      addString(
        () => visual.ejemploBreve.pasos[index],
        (value) => (visual.ejemploBreve.pasos[index] = value),
        f.sintesisVisualEjemploPasosPerItem.min,
        'concept'
      );
    });
    addString(
      () => visual.ejemploBreve.conclusion,
      (value) => (visual.ejemploBreve.conclusion = value),
      f.sintesisVisualEjemploConclusion.min,
      'concept'
    );
    addString(
      () => visual.mapaConceptual.definicionClave,
      (value) => (visual.mapaConceptual.definicionClave = value),
      f.sintesisVisualMapaDefinicion.min,
      'concept'
    );
    addString(
      () => visual.mapaConceptual.criterioDesarrollo,
      (value) => (visual.mapaConceptual.criterioDesarrollo = value),
      f.sintesisVisualMapaCriterio.min,
      'concept'
    );
    addString(
      () => visual.mapaConceptual.errorComun,
      (value) => (visual.mapaConceptual.errorComun = value),
      f.sintesisVisualMapaError.min,
      'concept'
    );
    addString(
      () => visual.mapaConceptual.correccionBreve,
      (value) => (visual.mapaConceptual.correccionBreve = value),
      f.sintesisVisualMapaCorreccion.min,
      'concept'
    );
  }

  (plan.practica || []).forEach((item) => {
    (item.solucion || []).forEach((_, stepIndex) => {
      addString(
        () => item.solucion![stepIndex],
        (value) => (item.solucion![stepIndex] = value),
        5,
        'concept'
      );
    });
    addString(
      () => item.pista,
      (value) => (item.pista = value),
      f.practicaPistaPerItem.min,
      'hint'
    );
  });

  addString(
    () => plan.aplicacion,
    (value) => (plan.aplicacion = value),
    f.aplicacion.min,
    'application'
  );

  fields.push({
    get: () => plan.contenido,
    set: (value) => (plan.contenido = value),
    minWords: f.contenido.min,
    role: 'concept',
    compact: (targetWords) => compactContenidoToWords(plan, targetWords),
  });
  fields.push({
    get: () => plan.ejemploResuelto,
    set: (value) => (plan.ejemploResuelto = value),
    minWords: f.ejemploResuelto.min,
    role: 'conclusion',
    compact: (targetWords) => compactEjemploToWords(plan, targetWords),
  });

  return fields;
}

/**
 * Último recurso determinista: si la sesión sigue por encima del máximo V3
 * después de dos rondas de reparación con IA, recorta únicamente campos con
 * holgura real sin bajar mínimos de contrato. Nunca toca `aplicacionResuelta`
 * para no alterar su Jaccard contra `ejemploResuelto`.
 */
export function compactPlanToV3Max(
  plan: SessionPlan,
  maxWords: number,
  minWords = 0
): boolean {
  let total = countSessionPlanWords(plan);
  if (total <= maxWords) return false;
  let changed = false;
  let guard = 0;
  while (total > maxWords && guard < 120) {
    guard++;
    let trimmedInPass = false;
    for (const field of collectCompactableFields(plan)) {
      const current = wordCount(field.get());
      const headroom = current - field.minWords;
      if (headroom <= 0) continue;
      const excess = total - maxWords;
      const reduceBy = Math.min(headroom, Math.max(excess, 1));
      const target = current - reduceBy;
      if (target < field.minWords) continue;
      const before = field.get();
      const next = field.compact
        ? field.compact(target)
        : compactTextToWordBudget(before, target, field.role);
      if (!next || next === before) continue;
      field.set(next);
      const nextTotal = countSessionPlanWords(plan);
      if (nextTotal < minWords) {
        field.set(before);
        continue;
      }
      if (nextTotal < total) {
        total = nextTotal;
        changed = true;
        trimmedInPass = true;
        break;
      }
      field.set(before);
    }
    if (!trimmedInPass) break;
  }
  return changed;
}

/**
 * Fusiona ÚNICAMENTE los campos solicitados que mejoren respecto al plan original.
 * - Cuando la sesión está en déficit: acepta mejoras de déficit o expansiones que no rebasen `maxTotalWords`.
 * - Cuando la sesión excede `maxTotalWords` (> 1,400 palabras): acepta compactaciones que reduzcan palabras
 *   sin degradar los déficits del campo ni bajar el total por debajo de `totalMinWords` (1,160).
 * Nunca sobrescribe campos ya válidos fuera de `fieldsToRepair` ni baja mínimos de contrato.
 */
export function mergeRepairedSessionFields(params: {
  prevPlan: SessionPlan;
  rawPatch: Record<string, unknown>;
  fieldsToRepair: RepairableSessionField[];
  thresholds: DensityThresholds;
  fallbackContext: FallbackPlanContext;
}): { plan: SessionPlan; updatedFields: RepairableSessionField[] } {
  const { prevPlan, rawPatch, fieldsToRepair, thresholds, fallbackContext } = params;
  let current: SessionPlan = { ...prevPlan };
  const updatedFields: RepairableSessionField[] = [];
  const totalMin = effectiveTotalMinWords(thresholds);

  for (const field of fieldsToRepair) {
    if (rawPatch[field] === undefined || rawPatch[field] === null) continue;
    const rawCandidate = { ...current, [field]: rawPatch[field] };
    const sanitizedCandidate = sanitizeSessionPlans(
      [rawCandidate],
      [prevPlan.sessionNumber],
      fallbackContext
    )?.[0];
    if (!sanitizedCandidate) continue;

    const beforeTotal = countSessionPlanWords(current);
    const afterTotal = countSessionPlanWords(sanitizedCandidate);
    const isTotalExcess = Boolean(thresholds.maxTotalWords && beforeTotal > thresholds.maxTotalWords);
    const withinMaxIfNotExcess =
      !thresholds.maxTotalWords || afterTotal <= thresholds.maxTotalWords;
    const safeCompactionTotal = afterTotal < beforeTotal && afterTotal >= totalMin;

    if (field === 'contenido') {
      const beforeDef = evaluateContenidoFieldDeficits(current, thresholds);
      const afterDef = evaluateContenidoFieldDeficits(sanitizedCandidate, thresholds);
      const beforeWords = wordCount(current.contenido);
      const afterWords = wordCount(sanitizedCandidate.contenido);
      const improvesDeficit = afterDef < beforeDef;
      const compactsExcess =
        afterDef <= beforeDef &&
        isTotalExcess &&
        afterWords < beforeWords &&
        afterWords >= thresholds.minContenidoWords &&
        safeCompactionTotal;
      const expandsDeficit =
        afterDef === beforeDef &&
        !isTotalExcess &&
        afterWords > beforeWords &&
        withinMaxIfNotExcess;

      if (improvesDeficit || compactsExcess || expandsDeficit) {
        current = { ...current, contenido: sanitizedCandidate.contenido };
        updatedFields.push('contenido');
      }
    } else if (field === 'ejemploResuelto') {
      const beforeDef = evaluateEjemploFieldDeficits(current, thresholds);
      const afterDef = evaluateEjemploFieldDeficits(sanitizedCandidate, thresholds);
      const beforeWords = wordCount(current.ejemploResuelto);
      const afterWords = wordCount(sanitizedCandidate.ejemploResuelto);
      const appResBeforeDef = thresholds.requireAplicacionResuelta
        ? validateAplicacionResueltaDeficits(current, thresholds).length
        : 0;
      const appResAfterDef = thresholds.requireAplicacionResuelta
        ? validateAplicacionResueltaDeficits(sanitizedCandidate, thresholds).length
        : 0;
      const preservesAppRes = appResAfterDef <= appResBeforeDef;

      const improvesDeficit = afterDef < beforeDef && preservesAppRes;
      const compactsExcess =
        afterDef <= beforeDef &&
        preservesAppRes &&
        isTotalExcess &&
        afterWords < beforeWords &&
        afterWords >= thresholds.minEjemploWords &&
        safeCompactionTotal;
      const expandsDeficit =
        afterDef === beforeDef &&
        preservesAppRes &&
        !isTotalExcess &&
        afterWords > beforeWords &&
        withinMaxIfNotExcess;

      if (improvesDeficit || compactsExcess || expandsDeficit) {
        current = { ...current, ejemploResuelto: sanitizedCandidate.ejemploResuelto };
        updatedFields.push('ejemploResuelto');
      }
    } else if (field === 'aplicacionResuelta') {
      if (!sanitizedCandidate.aplicacionResuelta) continue;
      const beforeDef =
        validateAplicacionResueltaDeficits(current, thresholds).length +
        countGenericHitsOnField(current, 'aplicacionResuelta');
      const afterDef =
        validateAplicacionResueltaDeficits(sanitizedCandidate, thresholds).length +
        countGenericHitsOnField(sanitizedCandidate, 'aplicacionResuelta');
      const mid =
        ((thresholds.minAplicacionResueltaWords ?? 100) +
          (thresholds.maxAplicacionResueltaWords ?? 140)) /
        2;
      const beforeDist = Math.abs(aplicacionResueltaWordCount(current) - mid);
      const afterDist = Math.abs(aplicacionResueltaWordCount(sanitizedCandidate) - mid);
      const compactsExcess =
        afterDef <= beforeDef &&
        isTotalExcess &&
        aplicacionResueltaWordCount(sanitizedCandidate) < aplicacionResueltaWordCount(current) &&
        safeCompactionTotal;
      if (afterDef < beforeDef || compactsExcess || (afterDef === beforeDef && afterDist < beforeDist)) {
        current = {
          ...current,
          contractVersion: 'v3',
          aplicacionResuelta: sanitizedCandidate.aplicacionResuelta,
        };
        updatedFields.push('aplicacionResuelta');
      }
    } else if (field === 'practica') {
      const isValidPracticaItem = (p: SessionPlan['practica'][number]): boolean =>
        isValidPracticaForDensity(p, thresholds);
      const beforeDef = evaluatePracticaFieldDeficits(current, thresholds);
      const afterDef = evaluatePracticaFieldDeficits(sanitizedCandidate, thresholds);
      const beforeValid = countValidPracticaItems(current, thresholds);
      const afterValid = countValidPracticaItems(sanitizedCandidate, thresholds);
      const beforeWords = countPracticaWords(current);
      const afterWords = countPracticaWords(sanitizedCandidate);

      const improvesDeficit = afterDef < beforeDef;
      const compactsExcess =
        afterDef <= beforeDef &&
        isTotalExcess &&
        afterWords < beforeWords &&
        safeCompactionTotal;
      const expandsValid =
        afterDef === beforeDef &&
        !isTotalExcess &&
        (afterValid > beforeValid || (afterValid === beforeValid && afterWords > beforeWords)) &&
        withinMaxIfNotExcess;

      if (improvesDeficit || compactsExcess || expandsValid) {
        current = { ...current, practica: sanitizedCandidate.practica };
        updatedFields.push('practica');
      } else if (beforeValid === 1 && afterValid === 1) {
        const goodOld = (current.practica || []).find(isValidPracticaItem);
        const goodNew = (sanitizedCandidate.practica || []).find(
          (p) => isValidPracticaItem(p) && p.enunciado !== goodOld?.enunciado
        );
        if (goodOld && goodNew) {
          current = { ...current, practica: [goodOld, goodNew] };
          updatedFields.push('practica');
        }
      }
    } else if (field === 'aplicacion') {
      const beforeDef = evaluateAplicacionFieldDeficits(current, thresholds);
      const afterDef = evaluateAplicacionFieldDeficits(sanitizedCandidate, thresholds);
      const beforeWords = wordCount(current.aplicacion);
      const afterWords = wordCount(sanitizedCandidate.aplicacion);
      const minApp = thresholds.minAplicacionWords;

      const improvesDeficit = afterDef < beforeDef;
      const compactsExcess =
        afterDef <= beforeDef &&
        isTotalExcess &&
        afterWords < beforeWords &&
        afterWords >= minApp &&
        safeCompactionTotal;
      const expandsShort =
        afterDef === beforeDef &&
        !isTotalExcess &&
        beforeWords < minApp &&
        afterWords > beforeWords &&
        withinMaxIfNotExcess;

      if (improvesDeficit || compactsExcess || expandsShort) {
        current = { ...current, aplicacion: sanitizedCandidate.aplicacion };
        updatedFields.push('aplicacion');
      }
    } else if (field === 'sintesisVisual') {
      const beforeDef =
        validateVisualSynthesisDeficits(current).length +
        countGenericHitsOnField(current, 'sintesisVisual');
      const afterDef =
        validateVisualSynthesisDeficits(sanitizedCandidate).length +
        countGenericHitsOnField(sanitizedCandidate, 'sintesisVisual');
      const beforeWords = visualSynthesisWordCount(current);
      const afterWords = visualSynthesisWordCount(sanitizedCandidate);
      const compactsExcess =
        afterDef <= beforeDef &&
        isTotalExcess &&
        afterWords < beforeWords &&
        safeCompactionTotal;
      if (afterDef < beforeDef || compactsExcess) {
        current = { ...current, sintesisVisual: sanitizedCandidate.sintesisVisual };
        updatedFields.push('sintesisVisual');
      }
    } else if (
      field === 'objetivo' ||
      field === 'motivacion' ||
      field === 'saberesPrevios' ||
      field === 'productoIntegrador' ||
      field === 'autoevaluacion'
    ) {
      const beforeGeneric = countGenericHitsOnField(current, field);
      const afterGeneric = countGenericHitsOnField(sanitizedCandidate, field);
      const beforeWords = auxiliaryFieldWordCount(current, field);
      const afterWords = auxiliaryFieldWordCount(sanitizedCandidate, field);
      if (
        (afterGeneric < beforeGeneric && afterWords > 0) ||
        (afterGeneric <= beforeGeneric && isTotalExcess && afterWords > 0 && afterWords < beforeWords && safeCompactionTotal)
      ) {
        current = { ...current, [field]: sanitizedCandidate[field] } as SessionPlan;
        updatedFields.push(field);
      }
    }
  }

  return { plan: current, updatedFields };
}

function extractFieldRepairPatches(
  raw: string,
  allowed: Set<number>
): Array<Record<string, unknown>> {
  const parsed = robustJsonParse(raw);
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && allowed.has(sessionNumberOf(item) ?? -1))
    );
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.sessionPlans)) {
      return obj.sessionPlans.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object' && allowed.has(sessionNumberOf(item) ?? -1))
      );
    }
    const sNum = sessionNumberOf(obj);
    if (sNum !== null && allowed.has(sNum)) {
      return [obj];
    }
    if (
      allowed.size === 1 &&
      Array.from(REPAIRABLE_FIELD_SET).some((key) => key in obj)
    ) {
      return [{ ...obj, sessionNumber: Array.from(allowed)[0] }];
    }
  }
  return [];
}

export function buildFieldRepairPrompts(
  ctx: SessionShardContext,
  targets: DeficientTarget[],
  thresholds: DensityThresholds
): { system: string; user: string } {
  const { input, missionType } = ctx;
  const adapter = getDisciplinaryAdapter(
    input.uacName,
    input.component,
    input.curriculumName || input.careerOrProgramName
  );
  const batchSessions = targets.map((t) => t.plan.sessionNumber);
  const sessionList = batchSessions.join(', ');
  const f = SESSION_PLAN_WORD_CONTRACT.fields;
  const maxTotalWords = thresholds.maxTotalWords ?? SEMANTIC_QUALITY_V3_THRESHOLDS.totalMaxWords;
  const anyNeedsCompaction = targets.some(
    (t) => Boolean(thresholds.maxTotalWords && t.report.words > thresholds.maxTotalWords)
  );

  const perSessionSpecs = targets
    .map(({ plan, report }) => {
      const fields = classifyDeficientFields(plan, thresholds);
      const needsCompaction = Boolean(thresholds.maxTotalWords && report.words > thresholds.maxTotalWords);
      const excessWords = needsCompaction ? report.words - maxTotalWords : 0;
      const fieldInstructions: string[] = [];

      for (const field of fields) {
        if (field === 'contenido') {
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'compactar/ajustar' : 'reparar'} "contenido" (actual: ${wordCount(plan.contenido)} palabras; objetivo obligatorio: ${f.contenido.min} a ${f.contenido.max} palabras en EXACTAMENTE 3 párrafos separados por "\\n\\n", de 100 a 120 palabras CADA párrafo; sin bajar de ${f.contenido.min} palabras):\n` +
              `    Texto actual de "contenido": ${JSON.stringify(plan.contenido ?? '')}`
          );
        } else if (field === 'ejemploResuelto') {
          const needsClosureFix = report.deficits.some((d) =>
            /no cierra con resultado|cierre explícito|paso\(s\) explícitos/i.test(d)
          );
          const closureExtra = needsClosureFix
            ? `\n    CORRECCIÓN DE CIERRE OBLIGATORIA: el ejemplo anterior fue rechazado por cierre incompleto. Termina con la línea literal "Paso 4: Conclusión:" o "Paso 4: Resultado:" con oración completa (sin preposiciones/artículos colgantes al final)${
                thresholds.requireNumericExample
                  ? ' e incluye explícitamente al menos una ecuación/igualdad (=), dato numérico o expresión lógica formal verificable (ej. p → q, V ∧ F = F, tabla de verdad)'
                  : ''
              }.`
            : '';
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'compactar/ajustar' : 'reparar'} "ejemploResuelto" (actual: ${wordCount(plan.ejemploResuelto)} palabras; objetivo obligatorio: ${f.ejemploResuelto.min} a ${f.ejemploResuelto.max} palabras en 5 bloques separados por "\\n": "Planteamiento:" 50–60 palabras, "Paso 1:" 45–52 palabras, "Paso 2:" 45–52 palabras, "Paso 3:" 45–52 palabras, y cierre LITERAL con "Paso 4: Conclusión:" o "Paso 4: Resultado:" de 35–44 palabras; sin bajar de ${f.ejemploResuelto.min} palabras):${closureExtra}\n` +
              `    Directiva disciplinar: ${adapter.workedExampleDirective}\n` +
              `    Texto actual de "ejemploResuelto": ${JSON.stringify(plan.ejemploResuelto ?? '')}`
          );
        } else if (field === 'aplicacionResuelta') {
          fieldInstructions.push(
            `  * Campo a reparar "aplicacionResuelta" (actual: ${aplicacionResueltaWordCount(plan)} palabras; objetivo obligatorio: objeto JSON de ${f.aplicacionResuelta.min} a ${f.aplicacionResuelta.max} palabras totales sobre un CASO COMPLETAMENTE DISTINTO al de "ejemploResuelto": { "planteamiento" (25–35 palabras), "pasos" (EXACTAMENTE 3 pasos de 15–22 palabras c/u), "resultado" (15–20 palabras), "verificacion" (15–19 palabras) }):\n` +
              `    Valor actual de "aplicacionResuelta": ${JSON.stringify(plan.aplicacionResuelta ?? null)}`
          );
        } else if (field === 'practica') {
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'ajustar/compactar' : 'reparar'} "practica" (objetivo obligatorio: arreglo de EXACTAMENTE 2 ejercicios progresivos —elimina cualquier ejercicio adicional fuera de rango—; cada "enunciado" estrictamente de ${f.practicaEnunciadoPerItem.min} a ${f.practicaEnunciadoPerItem.max} palabras con contexto, datos completos y consigna explícita que incluya pregunta directa "¿...?" o verbo imperativo; cada "pista" de ${f.practicaPistaPerItem.min} a ${f.practicaPistaPerItem.max} palabras específicas y no genéricas; cada "solucion" con 3 a 5 pasos de ${f.practicaSolucionPerItem.min} a ${f.practicaSolucionPerItem.max} palabras):\n` +
              `    Valor actual de "practica": ${JSON.stringify(plan.practica ?? [])}`
          );
        } else if (field === 'aplicacion') {
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'compactar/ajustar' : 'reparar'} "aplicacion" (actual: ${wordCount(plan.aplicacion)} palabras; objetivo obligatorio: ${f.aplicacion.min} a ${f.aplicacion.max} palabras con entregable observable y criterio verificable; PROHIBIDO iniciar con "reflexiona con tus compañeros", "comparte en plenaria" o frases genéricas):\n` +
              `    Texto actual de "aplicacion": ${JSON.stringify(plan.aplicacion ?? '')}`
          );
        } else if (field === 'sintesisVisual') {
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'compactar/ajustar' : 'reparar'} "sintesisVisual" (objetivo obligatorio: objeto completo con "conceptoBreve" de 25–38 palabras con verbo conjugado, "formulaOReglaClave" [${adapter.keyFormulaOrRuleDirective}], "ejemploBreve" con "planteamiento" 20–38 palabras, "pasos" [3 pasos de 10–20 palabras] y "conclusion" 10–20 palabras, y "mapaConceptual" con "definicionClave" 18–26, "criterioDesarrollo" 14–22, "errorComun" 12–20 y "correccionBreve" 12–20 palabras; sin bajar de los mínimos):\n` +
              `    Valor actual de "sintesisVisual": ${JSON.stringify(plan.sintesisVisual ?? null)}`
          );
        } else {
          const currentVal = plan[field as keyof SessionPlan];
          fieldInstructions.push(
            `  * Campo a ${needsCompaction ? 'compactar/ajustar' : 'reparar'} "${field}" (${needsCompaction ? 'reduce palabras sin bajar del mínimo del contrato y ' : ''}elimina cualquier frase genérica o cliché y redacta contenido disciplinar concreto y situado para "${input.uacName}"):\n` +
              `    Valor actual de "${field}": ${JSON.stringify(currentVal ?? '')}`
          );
        }
      }

      const compactionBanner = needsCompaction
        ? `  ACCIÓN OBLIGATORIA DE COMPACTACIÓN: la sesión suma ${report.words} palabras y EXCEDE el máximo estricto de ${maxTotalWords} palabras (exceso: +${excessWords} palabras). Compacta los campos solicitados conservando rigor disciplinar para que el total de la sesión quede estrictamente entre ${SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords} y ${maxTotalWords} palabras (ideal ~1,280), SIN bajar ningún mínimo por campo y SIN texto sintético.\n`
        : '';

      return (
        `- ${sessionLine(input, plan.sessionNumber)}\n` +
        compactionBanner +
        `  Incidencias detectadas: ${report.deficits.join('; ')}\n` +
        `  Campos EXCLUSIVOS a devolver para la sesión ${plan.sessionNumber}: ["sessionNumber", ${fields.map((fld) => `"${fld}"`).join(', ')}]\n` +
        fieldInstructions.join('\n')
      );
    })
    .join('\n\n');

  const actionVerb = anyNeedsCompaction
    ? 'AJUSTAR, COMPACTAR Y REPARAR EXCLUSIVAMENTE'
    : 'AJUSTAR Y REPARAR EXCLUSIVAMENTE';

  const system = `Eres EDITOR QUIRÚRGICO DE LIBRO DE TEXTO para estudiantes de Bachillerato en Puebla (MCCEMS), especialista en ${ctx.disciplineName}.
Tu única tarea es ${actionVerb} los campos solicitados de cada sesión de "${input.uacName}" (${input.subsystem.toUpperCase()}), en segunda persona dirigida al estudiante ("tú"), con rigor disciplinar real, símbolos Unicode limpios (PROHIBIDO LaTeX crudo como \\frac, \\begin{vmatrix}, sqrt(...) o etiquetas "Docente:"/"Estudiante:") y SIN texto sintético ni clichés genéricos.
RESPETA ESTRICTAMENTE EL TECHO MÁXIMO DE ${maxTotalWords} PALABRAS TOTALES POR SESIÓN (rango V3 obligatorio: ${SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords}–${maxTotalWords} palabras). NO devuelvas campos que no fueron solicitados.`;

  const outputShape =
    targets.length === 1
      ? `{ "sessionNumber": ${targets[0].plan.sessionNumber}, ...soloLosCamposSolicitados }`
      : `{ "sessionPlans": [ { "sessionNumber": N, ...soloLosCamposSolicitados } ] }`;

  const user = `UAC: ${input.uacName} (${input.subsystem.toUpperCase()}) — Bloque: ${input.blockName} — Misión: ${ctx.missionTitle} (${MISSION_LABEL[missionType]})
Problemática PAEC: ${input.paecContext}

SESIONES QUE DEBES REDACTAR AHORA (exactamente ${batchSessions.length}: ${sessionList}):
REPARACIÓN DE DENSIDAD POR CAMPO PARA EL LOTE DE SESIONES (${sessionList})${anyNeedsCompaction ? ` — MODO AJUSTAR/COMPACTAR (MÁXIMO ESTRICTO ${maxTotalWords} PALABRAS/SESIÓN)` : ''}.

${perSessionSpecs}

GATE FINAL DE REPARACIÓN POR CAMPO V3 (PROHIBIDO EMITIR EL JSON SI ALGÚN CAMPO SOLICITADO INCUMPLE O SI LA SESIÓN REBASA ${maxTotalWords} PALABRAS):
- Total por sesión obligatorio: ${SEMANTIC_QUALITY_V3_THRESHOLDS.totalMinWords} a ${maxTotalWords} palabras (NUNCA superar ${maxTotalWords} palabras).
- Si se solicita "contenido": devuelve EXACTAMENTE 3 párrafos separados por "\\n\\n", con 100 a 120 palabras en CADA párrafo (total: ${f.contenido.min} a ${f.contenido.max} palabras).
- Si se solicita "ejemploResuelto": devuelve 5 líneas separadas por "\\n": "Planteamiento:" (50–60 palabras), "Paso 1:", "Paso 2:", "Paso 3:" (45–52 palabras cada uno) y cierre LITERAL "Paso 4: Conclusión:" o "Paso 4: Resultado:" (35–44 palabras), sumando ${f.ejemploResuelto.min} a ${f.ejemploResuelto.max} palabras en total.
- Si se solicita "aplicacionResuelta": devuelve un objeto sobre un CASO DISTINTO al ejemploResuelto con "planteamiento" (25–35 palabras), "pasos" (3 acciones secuenciales de 15–22 palabras c/u, con verbo, datos y resultado parcial), "resultado" (15–20 palabras) y "verificacion" (15–19 palabras con comprobación ya realizada y resultado explícito, NO una tarea futura), sumando ${f.aplicacionResuelta.min} a ${f.aplicacionResuelta.max} palabras en total (APUNTA A 100–135; si superas 138, RECORTA sin perder pasos ni verificación).
- Si se solicita "practica": devuelve EXACTAMENTE 2 ejercicios completos y resolubles con "enunciado" de ${f.practicaEnunciadoPerItem.min} a ${f.practicaEnunciadoPerItem.max} palabras (con datos y consigna cerrada; el segundo no puede ser solo reflexión), "pista" de ${f.practicaPistaPerItem.min} a ${f.practicaPistaPerItem.max} palabras y "solucion" de 3 a 5 pasos (${f.practicaSolucionPerItem.min} a ${f.practicaSolucionPerItem.max} palabras).
- Si se solicita "aplicacion": devuelve ${f.aplicacion.min} a ${f.aplicacion.max} palabras con entregable concreto y criterio de verificación (sin clichés ni frases genéricas; PROHIBIDO "Tu trabajo será evaluado por el docente").
- Si se solicita "sintesisVisual": devuelve el objeto completo con todos sus subcampos desarrollados.
- Si el tema es técnico, cierra con un puente explícito a la ciudadanía digital y al proyecto comunitario. PROHIBIDO el literal "Tu trabajo será evaluado/revisado/calificado" o cualquier voz de docente/evaluador.
Devuelve EXCLUSIVAMENTE un JSON válido con la forma ${outputShape}:`;

  return { system, user };
}

export async function repairDeficientFields(params: {
  ctx: SessionShardContext;
  targets: DeficientTarget[];
  thresholds: DensityThresholds;
  label: string;
  round: number;
  sanitizedBySession: Map<number, SessionPlan>;
  attemptedRepairs: Set<number>;
  repaired: Set<number>;
}): Promise<void> {
  const { ctx, targets, thresholds, label, round, sanitizedBySession, attemptedRepairs, repaired } =
    params;
  if (targets.length === 0 || ctx.input.signal?.aborted) return;

  const preRoundBudget = resolveRemainingBudgetMs(ctx.input.budgetDeadlineMs);
  if (preRoundBudget !== undefined && preRoundBudget < MIN_REPAIR_BUDGET_MS) {
    throw new RepairBudgetExhaustedError({
      missionType: ctx.missionType,
      uacName: ctx.input.uacName,
      remainingBudgetMs: preRoundBudget,
      minRequiredMs: MIN_REPAIR_BUDGET_MS,
      pendingSessions: targets.map((t) => t.plan.sessionNumber),
    });
  }

  const targetBySession = new Map(targets.map((t) => [t.plan.sessionNumber, t]));
  const batches = shardSessions(
    targets.map((t) => t.plan.sessionNumber),
    REPAIR_BATCH_SIZE
  );

  const settled = await Promise.allSettled(
    batches.map(async (batchSessions) => {
      const remainingBudget = resolveRemainingBudgetMs(ctx.input.budgetDeadlineMs);
      if (remainingBudget !== undefined && remainingBudget < MIN_REPAIR_BUDGET_MS) {
        throw new RepairBudgetExhaustedError({
          missionType: ctx.missionType,
          uacName: ctx.input.uacName,
          remainingBudgetMs: remainingBudget,
          minRequiredMs: MIN_REPAIR_BUDGET_MS,
          pendingSessions: batchSessions,
        });
      }

      for (const sNum of batchSessions) attemptedRepairs.add(sNum);
      const batchTargets = batchSessions
        .map((n) => targetBySession.get(n))
        .filter((t): t is DeficientTarget => t !== undefined);

      const { system, user } = buildFieldRepairPrompts(ctx, batchTargets, thresholds);
      const raw = await runScheduled(
        ctx.input.scheduler,
        `${label}-reparacion-r${round}[${batchSessions.join('-')}]`,
        () =>
          generateWithRotation(system, user, ctx.input.planning.teacherId, false, {
            jsonMode: true,
            maxTokens: FIELD_REPAIR_MAX_TOKENS,
            timeoutMs: FIELD_REPAIR_TIMEOUT_MS,
            remainingBudgetMs: resolveRemainingBudgetMs(ctx.input.budgetDeadlineMs),
            signal: ctx.input.signal,
          })
      );
      const patches = extractFieldRepairPatches(raw, new Set(batchSessions));
      return { batchSessions, patches };
    })
  );

  // Primero aplicamos cualquier mejora de lotes que sí completaron antes de relanzar errores transitorios
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const patch of r.value.patches) {
      const sNum = sessionNumberOf(patch);
      if (sNum === null) continue;
      const prev = targetBySession.get(sNum);
      if (!prev) continue;
      const currentPlan = sanitizedBySession.get(sNum) ?? prev.plan;
      const fieldsToRepair = classifyDeficientFields(currentPlan, thresholds);
      const { plan: mergedPlan, updatedFields } = mergeRepairedSessionFields({
        prevPlan: currentPlan,
        rawPatch: patch,
        fieldsToRepair,
        thresholds,
        fallbackContext: ctx.fallbackContext,
      });
      if (updatedFields.length > 0) {
        const after = evaluateSessionPlanDensity(mergedPlan, thresholds);
        const better =
          after.ok ||
          after.deficits.length <= prev.report.deficits.length;
        if (better) {
          sanitizedBySession.set(sNum, mergedPlan);
          repaired.add(sNum);
        }
      }
    }
  }

  const rejected = settled
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);
  if (ctx.input.signal?.aborted && rejected.length > 0) {
    throw rejected[0];
  }
  const capacityRejection = rejected.find(isTransientCapacityError);
  if (capacityRejection) {
    logger.warn(
      `[SessionShard] Abortando reparaciones por campo de ${ctx.missionType} por agotamiento de cuota/servicio/presupuesto; el job debe reintentar con backoff:`,
      { error: String(capacityRejection) }
    );
    throw capacityRejection;
  }
  for (const err of rejected) {
    logger.warn(
      `[SessionShard] Falló un lote de reparación r${round} en ${ctx.missionType}; las sesiones residuales fallarán cerradas si persiste el déficit:`,
      { error: String(err) }
    );
  }
}

export async function generateShardedSessionPlans(
  ctx: SessionShardContext
): Promise<{ plans: SessionPlan[]; diagnostics: ShardDiagnostics }> {
  const preCached = ctx.input.cachedSessionPlans?.length
    ? (sanitizeSessionPlans(ctx.input.cachedSessionPlans, ctx.coveredSessions, ctx.fallbackContext) ?? [])
    : [];
  const raw: unknown[] = [...preCached];
  const cachedNums = new Set(preCached.map((p) => p.sessionNumber));
  const pendingSessions = ctx.coveredSessions.filter((n) => !cachedNums.has(n));
  const packs = shardSessions(pendingSessions);
  const termShares = distributeTermsAcrossPacks(ctx.requiredTerms ?? [], packs.length);
  const label = `${ctx.missionType}:sessions`;

  const initialRemainingBudget = resolveRemainingBudgetMs(ctx.input.budgetDeadlineMs);
  if (
    pendingSessions.length > 0 &&
    initialRemainingBudget !== undefined &&
    initialRemainingBudget < MIN_REPAIR_BUDGET_MS
  ) {
    throw new RepairBudgetExhaustedError({
      missionType: ctx.missionType,
      uacName: ctx.input.uacName,
      remainingBudgetMs: initialRemainingBudget,
      minRequiredMs: MIN_REPAIR_BUDGET_MS,
      pendingSessions,
    });
  }

  // Reserva explícita de tiempo para la fase de reparación quirúrgica por campo
  const initialPackDeadlineMs =
    ctx.input.budgetDeadlineMs !== undefined &&
    initialRemainingBudget !== undefined &&
    initialRemainingBudget > REPAIR_RESERVE_MS + MIN_REPAIR_BUDGET_MS
      ? ctx.input.budgetDeadlineMs - REPAIR_RESERVE_MS
      : ctx.input.budgetDeadlineMs;

  const notifyPartialCheckpoint = async () => {
    if (!ctx.input.onPartialSessionPlans) return;
    const partialSanitized = sanitizeSessionPlans(raw, ctx.coveredSessions, ctx.fallbackContext) ?? [];
    if (partialSanitized.length === 0) return;
    try {
      await ctx.input.onPartialSessionPlans(partialSanitized);
    } catch {
      /* checkpoint incremental best-effort */
    }
  };

  const settled = await Promise.allSettled(
    packs.map(async (pack, i) => {
      const result = await generatePack(
        ctx,
        pack,
        {
          packTerms: termShares[i],
          directive: ctx.input.alignmentDirective,
          budgetDeadlineOverrideMs: initialPackDeadlineMs,
        },
        `${label}[${pack.join('-')}]`
      );
      if (result.length > 0) {
        raw.push(...result);
        await notifyPartialCheckpoint();
      }
      return result;
    })
  );

  const rejected: unknown[] = [];
  for (const r of settled) {
    if (r.status === 'rejected') rejected.push(r.reason);
  }
  const capacityRejection = rejected.find(isTransientCapacityError);
  if (ctx.input.signal?.aborted && rejected.length > 0) throw rejected[0];
  if (raw.length === 0 && rejected.length > 0) throw capacityRejection ?? rejected[0];

  // Una pasada final solo para las sesiones que aún falten (paquetes caídos), antes de fallar cerrado
  const presentAfter = new Set(raw.map(sessionNumberOf).filter((n): n is number => n !== null));
  const missing = ctx.coveredSessions.filter((n) => !presentAfter.has(n));
  if (missing.length > 0 && capacityRejection) {
    throw capacityRejection;
  }

  let rescueCapacityRejection: unknown = null;
  if (missing.length > 0 && !ctx.input.signal?.aborted) {
    const rescueBudget = resolveRemainingBudgetMs(ctx.input.budgetDeadlineMs);
    if (rescueBudget !== undefined && rescueBudget < MIN_REPAIR_BUDGET_MS) {
      throw new RepairBudgetExhaustedError({
        missionType: ctx.missionType,
        uacName: ctx.input.uacName,
        remainingBudgetMs: rescueBudget,
        minRequiredMs: MIN_REPAIR_BUDGET_MS,
        pendingSessions: missing,
      });
    }
    const rescue = await Promise.allSettled(
      shardSessions(missing).map(async (pack) => {
        const result = await generatePack(
          ctx,
          pack,
          {
            packTerms: [],
            budgetDeadlineOverrideMs: initialPackDeadlineMs,
            directive:
              `Estas sesiones no se generaron en el intento anterior: ${pack.join(', ')}. ` +
              'Genera cada una COMPLETA en contrato v3 ("contractVersion": "v3") con contenido de 3 párrafos (300–360 palabras), ejemploResuelto con 4 pasos y cierre verificable (220–260 palabras), aplicacionResuelta sobre un caso DISTINTO (3 pasos, 100–140 palabras), 2 prácticas (45–75 palabras c/u) con datos + consigna explícita + pista + solución docente, aplicacion (45–70 palabras) y sintesisVisual completo.',
          },
          `${label}-rescate[${pack.join('-')}]`
        );
        if (result.length > 0) {
          raw.push(...result);
          await notifyPartialCheckpoint();
        }
        return result;
      })
    );
    for (const r of rescue) {
      if (r.status === 'rejected' && !rescueCapacityRejection && isTransientCapacityError(r.reason)) {
        rescueCapacityRejection = r.reason;
      }
    }
  }

  const presentPostRescue = new Set(raw.map(sessionNumberOf).filter((n): n is number => n !== null));
  const missingPostRescue = ctx.coveredSessions.filter((n) => !presentPostRescue.has(n));
  if (missingPostRescue.length > 0 && rescueCapacityRejection) {
    throw rescueCapacityRejection;
  }

  // Valida densidad por sesión sobre planes ya sanitizados
  const adapter = getDisciplinaryAdapter(
    ctx.input.uacName,
    ctx.input.component,
    ctx.input.curriculumName || ctx.input.careerOrProgramName
  );
  const thresholds = densityThresholdsFor(
    ctx.targetWordsPerPlan,
    adapter.family === 'cuantitativa_experimental',
    ctx.requireVisualSynthesis ?? true
  );
  let sanitized = sanitizeSessionPlans(raw, ctx.coveredSessions, ctx.fallbackContext) ?? [];
  const evaluateDeficient = (list: SessionPlan[]): DeficientTarget[] =>
    list
      .map((plan) => ({ plan, report: evaluateSessionPlanDensity(plan, thresholds) }))
      .filter((x) => !x.report.ok);

  const deficient = evaluateDeficient(sanitized);
  const repairedSet = new Set<number>();
  const attemptedSet = new Set<number>();

  if (deficient.length > 0 && !ctx.input.signal?.aborted) {
    const sanitizedBySession = new Map(sanitized.map((p) => [p.sessionNumber, p]));
    const syncSanitizedAndCheckpoint = async () => {
      sanitized = Array.from(sanitizedBySession.values()).sort(
        (a, b) => a.sessionNumber - b.sessionNumber
      );
      if (repairedSet.size > 0 && ctx.input.onPartialSessionPlans) {
        try {
          await ctx.input.onPartialSessionPlans(sanitized);
        } catch {
          /* checkpoint incremental best-effort */
        }
      }
    };

    try {
      await repairDeficientFields({
        ctx,
        targets: deficient,
        thresholds,
        label,
        round: 1,
        sanitizedBySession,
        attemptedRepairs: attemptedSet,
        repaired: repairedSet,
      });
    } finally {
      await syncSanitizedAndCheckpoint();
    }

    const residual = evaluateDeficient(sanitized);
    if (residual.length > 0 && !ctx.input.signal?.aborted) {
      try {
        await repairDeficientFields({
          ctx,
          targets: residual,
          thresholds,
          label,
          round: 2,
          sanitizedBySession,
          attemptedRepairs: attemptedSet,
          repaired: repairedSet,
        });
      } finally {
        await syncSanitizedAndCheckpoint();
      }
    }
  }

  // Último recurso determinista: si la IA no logró compactar el exceso de
  // palabras en dos rondas, recorta campos con holgura real sin tocar
  // `aplicacionResuelta` ni bajar mínimos de contrato.
  if (!ctx.input.signal?.aborted && thresholds.maxTotalWords) {
    const maxWords = thresholds.maxTotalWords;
    const minWords = effectiveTotalMinWords(thresholds);
    let compactedAny = false;
    sanitized = sanitized.map((plan) => {
      const before = evaluateSessionPlanDensity(plan, thresholds);
      if (before.words <= maxWords) return plan;
      const candidate = JSON.parse(JSON.stringify(plan)) as SessionPlan;
      if (!compactPlanToV3Max(candidate, maxWords, minWords)) return plan;
      const after = evaluateSessionPlanDensity(candidate, thresholds);
      if (after.ok || after.deficits.length < before.deficits.length) {
        compactedAny = true;
        repairedSet.add(candidate.sessionNumber);
        return candidate;
      }
      return plan;
    });
    if (compactedAny && ctx.input.onPartialSessionPlans) {
      try {
        await ctx.input.onPartialSessionPlans(sanitized);
      } catch {
        /* checkpoint incremental best-effort */
      }
    }
  }

  const repaired = Array.from(repairedSet);
  const attemptedRepairs = Array.from(attemptedSet);

  // Fail-closed: lanza IncompleteSessionPlansError si falta alguna sesi��n
  const plans = completeSessionPlans(sanitized, ctx.coveredSessions, ctx.fallbackContext);

  // Una cancelación no debe enmascararse como déficit de densidad.
  if (ctx.input.signal?.aborted) {
    throw ctx.input.signal.reason instanceof Error
      ? ctx.input.signal.reason
      : new DOMException('Generation aborted', 'AbortError');
  }

  const stillDeficient = plans
    .map((p) => ({ session: p.sessionNumber, report: evaluateSessionPlanDensity(p, thresholds) }))
    .filter((x) => !x.report.ok)
    .map((x) => ({ session: x.session, deficits: x.report.deficits }));
  if (stillDeficient.length > 0) {
    logger.error(
      `[SessionShard] ${ctx.missionType}: ${stillDeficient.length} sesión(es) siguen por debajo del umbral tras reparar (${stillDeficient.map((d) => d.session).join(', ')}). Fallo cerrado.`
    );
    throw new SessionDensityDeficiencyError({
      missionType: ctx.missionType,
      uacName: ctx.input.uacName,
      deficits: stillDeficient,
      repairedSessions: repaired,
      attemptedRepairs,
    });
  }

  return { plans, diagnostics: { packs, repairedSessions: repaired, stillDeficient: [] } };
}

/**
 * Regenera SOLO las sesiones indicadas (reparación quirúrgica de alineación) y las fusiona con las
 * existentes. Devuelve los planes completos de la misión; conserva el plan previo si la
 * regeneración falla o no mejora la cobertura (el gate downstream decide).
 */
interface SessionRepairRequest {
  session: number;
  terms: string[];
  directive?: string;
}

async function regenerateSessions(
  ctx: SessionShardContext,
  existing: SessionPlan[],
  requests: SessionRepairRequest[],
  label: string
): Promise<SessionPlan[]> {
  const entries = requests.filter((entry) => ctx.coveredSessions.includes(entry.session));
  if (entries.length === 0) return existing;
  const adapter = getDisciplinaryAdapter(
    ctx.input.uacName,
    ctx.input.component,
    ctx.input.curriculumName || ctx.input.careerOrProgramName
  );
  const thresholds = densityThresholdsFor(
    ctx.targetWordsPerPlan,
    adapter.family === 'cuantitativa_experimental',
    ctx.requireVisualSynthesis ?? true
  );
  const results = await Promise.allSettled(
    entries.map(({ session, terms, directive }) =>
      callPack(
        ctx,
        [session],
        {
          ...(terms.length > 0 ? { packTerms: terms } : {}),
          directive:
            directive ??
            'Esta sesión debe incorporar de forma natural los conceptos/saberes/materiales indicados arriba, conservando toda la profundidad y estructura exigidas.',
        },
        `${ctx.missionType}:${label}[${session}]`
      )
    )
  );
  let merged = [...existing];
  results.forEach((res, idx) => {
    if (res.status !== 'fulfilled') return;
    const session = entries[idx].session;
    const candidate = sanitizeSessionPlans(res.value, [session], ctx.fallbackContext)?.[0];
    if (!candidate) return;
    const prev = merged.find((p) => p.sessionNumber === session);
    const candReport = evaluateSessionPlanDensity(candidate, thresholds);
    const prevReport = prev ? evaluateSessionPlanDensity(prev, thresholds) : null;
    // Se acepta si no empeora la densidad (la cobertura de términos es el motivo de la reparación)
    if (!prevReport || candReport.deficits.length <= prevReport.deficits.length) {
      merged = merged.map((p) => (p.sessionNumber === session ? candidate : p));
    }
  });
  return merged.sort((a, b) => a.sessionNumber - b.sessionNumber);
}

export async function regenerateSessionsWithTerms(
  ctx: SessionShardContext,
  existing: SessionPlan[],
  termsBySession: Map<number, string[]>
): Promise<SessionPlan[]> {
  return regenerateSessions(
    ctx,
    existing,
    Array.from(termsBySession.entries()).map(([session, terms]) => ({ session, terms })),
    'sessions-alineacion'
  );
}

export async function regenerateSessionsWithDirectives(
  ctx: SessionShardContext,
  existing: SessionPlan[],
  directivesBySession: Map<number, string>
): Promise<SessionPlan[]> {
  return regenerateSessions(
    ctx,
    existing,
    Array.from(directivesBySession.entries()).map(([session, directive]) => ({
      session,
      terms: [],
      directive,
    })),
    'sessions-reparacion-semantica'
  );
}

/**
 * Aplica reparación quirúrgica de sesiones sobre un `WriterOutput` previo (Fase 8.5):
 * regenera únicamente las sesiones indicadas en `termsBySession` y conserva intacta la
 * narrativa de la misión y el resto de sesiones. Si ninguna sesión de esta misión
 * requiere reparación, devuelve `previous` sin realizar llamadas de IA.
 */
export async function applySurgicalSessionRepair(
  ctx: SessionShardContext,
  previous: WriterOutput,
  termsBySession: Map<number, string[]>,
  directivesBySession?: Map<number, string>
): Promise<WriterOutput> {
  const existingPlans = previous.section.sessionPlans ?? [];
  const updatedPlans =
    directivesBySession && directivesBySession.size > 0
      ? await regenerateSessionsWithDirectives(ctx, existingPlans, directivesBySession)
      : await regenerateSessionsWithTerms(ctx, existingPlans, termsBySession);
  if (updatedPlans === existingPlans) return previous;
  const oldPlansWords = existingPlans.reduce((acc, p) => acc + countSessionPlanWords(p), 0);
  const newPlansWords = updatedPlans.reduce((acc, p) => acc + countSessionPlanWords(p), 0);
  const narrativeWords = Math.max(0, previous.wordCount - oldPlansWords);
  const totalWords = narrativeWords + newPlansWords;
  return {
    ...previous,
    wordCount: totalWords,
    tokensUsed: Math.round(totalWords * 1.3),
    section: {
      ...previous.section,
      sessionPlans: updatedPlans,
      wordCount: totalWords,
    },
  };
}


