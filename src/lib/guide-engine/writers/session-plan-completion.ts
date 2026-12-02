import { generateWithRotation } from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import { logger } from '@/lib/logger';
import { isTransientCapacityError } from '../writer-scheduler';
import {
  getDisciplinaryAdapter,
  type DisciplinaryAdapterV2,
} from '@/lib/prompts/disciplinary-adapters';
import {
  buildCanonicalSessionPlanInstructions,
  SESSION_PLAN_WORD_CONTRACT,
} from './session-prompt-contract';

export interface MissingPlanParams {
  missionType: 'lab' | 'project';
  uacName: string;
  blockName?: string;
  subsystem: 'bge' | 'bt';
  component?: string;
  curriculumName?: string;
  careerOrProgramName?: string;
  coveredSessions: number[];
  missingSessions: number[];
  existingPlans: unknown[];
  teacherId?: string;
  signal?: AbortSignal;
  remainingBudgetMs?: number;
}

/**
 * Resuelve el adaptador disciplinar con el mismo contexto completo que los writers
 * (`uacName`, `component`, `curriculumName || careerOrProgramName`).
 */
export function resolveCompletionAdapter(
  params: Pick<MissingPlanParams, 'uacName' | 'component' | 'curriculumName' | 'careerOrProgramName'>
): DisciplinaryAdapterV2 {
  return getDisciplinaryAdapter(
    params.uacName,
    params.component,
    params.curriculumName || params.careerOrProgramName
  );
}

const MISSING_PLAN_CHUNK_SIZE = 3;
const MISSING_PLAN_CHUNK_ATTEMPTS = 2;

function sessionNumberOf(plan: unknown): number | null {
  if (!plan || typeof plan !== 'object') return null;
  const value = (plan as Record<string, unknown>).sessionNumber;
  return typeof value === 'number' ? value : null;
}

export function getPresentSessionNumbers(plans: unknown[]): Set<number> {
  const present = new Set<number>();
  for (const plan of plans) {
    const sessionNumber = sessionNumberOf(plan);
    if (sessionNumber !== null) present.add(sessionNumber);
  }
  return present;
}

export function mergeSessionPlans(
  existing: unknown[],
  generated: unknown[],
  coveredSessions: number[]
): unknown[] {
  const bySession = new Map<number, unknown>();
  for (const plan of [...existing, ...generated]) {
    const sessionNumber = sessionNumberOf(plan);
    if (sessionNumber !== null) bySession.set(sessionNumber, plan);
  }
  return coveredSessions
    .map((sessionNumber) => bySession.get(sessionNumber))
    .filter((plan): plan is unknown => plan !== undefined);
}

function parseGeneratedPlans(raw: string, allowed: Set<number>): unknown[] {
  const parsed = robustJsonParse(raw);
  const candidate = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).sessionPlans)
      ? ((parsed as Record<string, unknown>).sessionPlans as unknown[])
      : [];
  return candidate.filter((plan: unknown) => {
    const sessionNumber = sessionNumberOf(plan);
    return sessionNumber !== null && allowed.has(sessionNumber);
  });
}

async function generateMissingChunk(
  params: MissingPlanParams,
  missingSessions: number[],
  existingPlans: unknown[]
): Promise<unknown[]> {
  const adapter = resolveCompletionAdapter(params);
  const missionLabel =
    params.missionType === 'lab'
      ? adapter.practiceSpaceLabel.toLowerCase()
      : 'proyecto integrador';
  const examplePlan = existingPlans.length > 0 ? JSON.stringify(existingPlans[0], null, 2) : '{}';
  const canonicalContract = buildCanonicalSessionPlanInstructions(adapter, params.missionType, {
    firstSession: missingSessions[0],
  });
  const systemInstruction = `Eres autor de libro de texto para Educación Media Superior (MCCEMS Puebla), especialista en ${adapter.displayName}, en voz de estudiante (tú).
UAC: ${params.uacName}. Bloque: ${params.blockName || 'Bloque actual'}. Subsistema: ${params.subsystem.toUpperCase()}.
Debes completar los planes de sesión faltantes de una misión de ${missionLabel}.`;

  const userPrompt = `${canonicalContract}

Sesiones ya cubiertas: ${params.coveredSessions.join(', ')}.
Sesiones faltantes: ${missingSessions.join(', ')}.

Genera EXACTAMENTE un plan por cada sesión faltante (${missingSessions.join(', ')}), sin omitir ninguna y sin duplicar las ya cubiertas. Cada plan debe conservar la misma estructura, campos y profundidad que este plan de ejemplo:
${examplePlan}

Requisitos por plan (${SESSION_PLAN_WORD_CONTRACT.targetMin} a ${SESSION_PLAN_WORD_CONTRACT.targetMax} palabras, contrato v3): contenido teórico real de ${SESSION_PLAN_WORD_CONTRACT.fields.contenido.min} a ${SESSION_PLAN_WORD_CONTRACT.fields.contenido.max} palabras en 3 párrafos densos; ejemplo resuelto de ${SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.min} a ${SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.max} palabras con 4 pasos separados por salto de línea; aplicacionResuelta de ${SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.min} a ${SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.max} palabras sobre un CASO DISTINTO al ejemplo resuelto (planteamiento, 3 pasos, resultado, verificacion); 2 prácticas progresivas (Ejercicio 1 100% autocontenido y resoluble en cuaderno; Ejercicio 2 de transferencia/análisis/evaluación/creación con criterio verificable), con pista y solución docente de 3 a 5 pasos; aplicación ("Tu turno") con entregable observable, autoevaluación, recursos y sintesisVisual completo. No uses marcadores ni puntos suspensivos.
Devuelve EXCLUSIVAMENTE un objeto JSON válido con la forma {"sessionPlans": [ ... ]} que contenga únicamente las sesiones faltantes.`;

  const raw = await generateWithRotation(
    systemInstruction,
    userPrompt,
    params.teacherId,
    false,
    {
      jsonMode: true,
      maxTokens: 20480,
      timeoutMs: 85000,
      remainingBudgetMs: params.remainingBudgetMs,
      signal: params.signal,
    }
  );
  return parseGeneratedPlans(raw, new Set(missingSessions));
}

export async function generateMissingSessionPlans(params: MissingPlanParams): Promise<unknown[]> {
  if (params.missingSessions.length === 0) return [];

  const collected: unknown[] = [];
  for (let i = 0; i < params.missingSessions.length; i += MISSING_PLAN_CHUNK_SIZE) {
    const chunk = params.missingSessions.slice(i, i + MISSING_PLAN_CHUNK_SIZE);
    let remaining = [...chunk];

    for (let attempt = 1; attempt <= MISSING_PLAN_CHUNK_ATTEMPTS && remaining.length > 0; attempt++) {
      try {
        const generated = await generateMissingChunk(
          params,
          remaining,
          [...params.existingPlans, ...collected]
        );
        collected.push(...generated);
        const present = getPresentSessionNumbers(collected);
        remaining = remaining.filter((sessionNumber) => !present.has(sessionNumber));
        if (remaining.length > 0) {
          logger.warn(
            `[SessionPlanCompletion] Lote ${chunk.join(', ')} incompleto en intento ${attempt}: faltan ${remaining.join(', ')}.`
          );
        }
      } catch (err) {
        if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        if (isTransientCapacityError(err)) {
          throw err;
        }
        logger.warn(`[SessionPlanCompletion] Falló el lote ${remaining.join(', ')}:`, { error: String(err) });
      }
    }

    if (remaining.length > 0) {
      logger.warn(
        `[SessionPlanCompletion] No se generaron las sesiones ${remaining.join(', ')} tras ${MISSING_PLAN_CHUNK_ATTEMPTS} intentos.`
      );
    }
  }

  return mergeSessionPlans(params.existingPlans, collected, params.missingSessions);
}
