/**
 * project-backbone-agent.ts — Agente de Diseño Inverso SemesterProjectBackbone (1 -> 3 -> N)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027 (PR 5.2)
 *
 * Responsabilidades:
 *  1. Generar o reutilizar (idempotente) un único `SemesterProjectBackbone` por planeación en
 *     `plannings.project_backbone_json`:
 *       1 Proyecto Integrador Semestral PAEC -> 3 Hitos/Entregables de Bloque -> 3 Slices de N piezas
 *     donde `N = sessionsPerBlock` (6, 12, 18, 24 o 30; cero constantes fijas `18`).
 *  2. Garantizar atomicidad SSoT entre bloques concurrentes (insert-if-absent en BD).
 *  3. Enlazar dinámicamente cada `SessionProjectPiece` con `closingInstrumentId` de PR 5.1
 *     cuando `DIVERSIFIED_EVALUATION_V1` está activo.
 *  4. Fallar cerrado (`ProjectBackboneGenerationError` / `ProjectBackboneIntegrityError`) ante
 *     cualquier ruptura de cadena, conteo incorrecto o fallo de IA, sin fallback sintético.
 */

import { z } from 'zod';
import { generateWithRotation } from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import { resolveCurricularBlocks } from '@/lib/curricular-blocks';
import {
  getPlanningProjectBackbone,
  savePlanningProjectBackbone,
} from '@/lib/db/plannings';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import { logger } from '@/lib/logger';
import {
  resolveSessionsPerBlock,
  resolveWeeklyHours,
} from './content-budget';
import {
  assertValidSemesterProjectBackbone,
  buildProjectBackboneRef,
  computeSemesterProjectBackboneHash,
  ProjectBackboneIntegrityError,
  resolveStartSessionFromMissions,
  toLocalProjectPieceSessionNumber,
} from './project-backbone-integrity';
import type {
  BlockEvaluationPlan,
  BlockProjectSlice,
  ProjectBackboneRef,
  SemesterProjectBackbone,
  SessionProjectPiece,
} from '@/types/work-textbook';
import type { Planning } from '@/types/planning';

export class ProjectBackboneGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectBackboneGenerationError';
  }
}

const AiPieceSchema = z.object({
  sessionNumber: z.number().int().positive(),
  previousSessionInput: z.string().trim().min(6),
  dailyAdvance: z.string().trim().min(6),
  productDeliverable: z.string().trim().min(6),
  closingInstrumentId: z.string().trim().min(2).optional(),
  achievementCriterion: z.string().trim().min(6),
  finalArtifactContribution: z.string().trim().min(6),
});

const AiSliceSchema = z.object({
  blockIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  blockMilestoneTitle: z.string().trim().min(4),
  blockDeliverableName: z.string().trim().min(4),
  assemblySummary: z.string().trim().min(8),
  pieces: z.array(AiPieceSchema).min(1),
});

const AiSemesterBackboneSchema = z.object({
  semesterProjectTitle: z.string().trim().min(4),
  paecAlignmentSummary: z.string().trim().min(8),
  semesterMilestones: z.tuple([
    z.string().trim().min(4),
    z.string().trim().min(4),
    z.string().trim().min(4),
  ]),
  slices: z.tuple([AiSliceSchema, AiSliceSchema, AiSliceSchema]),
});

export interface GenerateOrReuseBackboneInput {
  planning: Planning;
  paecContext?: string;
  existingBackbone?: SemesterProjectBackbone | null;
  sessionsPerBlockOverride?: number;
  generatedAt?: string;
  signal?: AbortSignal;
  isPremium?: boolean;
  remainingBudgetMs?: number;
  /** Permite sobrescribir si existe explícitamente una regeneración solicitada. */
  forceRegenerate?: boolean;
  /** Hooks inyectables para pruebas unitarias aisladas sin DB real. */
  loadFromDb?: (planningId: string) => Promise<SemesterProjectBackbone | null>;
  saveToDb?: (
    planningId: string,
    backbone: SemesterProjectBackbone,
    options?: { forceOverwrite?: boolean; expectedPreviousHash?: string }
  ) => Promise<SemesterProjectBackbone>;
}

export interface GenerateOrReuseBackboneResult {
  backbone: SemesterProjectBackbone;
  source: 'reused' | 'generated_fresh';
}

function resolveDeterministicTimestamp(planning: Planning, override?: string): string {
  if (override && override.trim()) return override;
  const rawRecord = planning as unknown as { updatedAt?: unknown; updated_at?: unknown };
  const raw = rawRecord.updatedAt ?? rawRecord.updated_at;
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === 'string' && raw.trim()) return raw;
  return '1970-01-01T00:00:00.000Z';
}

function buildBackbonePrompt(params: {
  planning: Planning;
  paecContext: string;
  sessionsPerBlock: number;
  curricularBlocksSummary: string;
  disciplineName: string;
  catalogExampleIds: string;
}): string {
  const {
    planning,
    paecContext,
    sessionsPerBlock,
    curricularBlocksSummary,
    disciplineName,
    catalogExampleIds,
  } = params;

  return `Eres arquitecto curricular del Sistema SIGPDA-EMS (SEMS Puebla MCCEMS 2026-2027), especialista en ${disciplineName}.
Diseña mediante DISEÑO INVERSO (Backward Design 1 -> 3 -> ${sessionsPerBlock}) un ÚNICO Proyecto Integrador Semestral articulado al PAEC para toda la UAC "${planning.uacName}" (${planning.semester}° semestre, componente ${planning.component}).

CONTEXTO CURRICULAR DE LOS 3 BLOQUES DEL SEMESTRE:
${curricularBlocksSummary}

PROBLEMÁTICA Y PROYECTO PAEC:
${paecContext}

ESPECIFICACIÓN DE CARGA HORARIA REAL (PROHIBIDO HARDCODEAR 18 SI NO CORRESPONDE):
- Cada uno de los 3 bloques (blockIndex 0, 1 y 2) tiene EXACTAMENTE ${sessionsPerBlock} sesiones (numeradas del 1 al ${sessionsPerBlock}).
- En total diseñarás:
  * 1 Proyecto Integrador Semestral (` + '`semesterProjectTitle`' + ` + ` + '`paecAlignmentSummary`' + `)
  * 3 Hitos y Entregables de Bloque (` + '`semesterMilestones`' + ` [3 elementos] y 3 ` + '`slices`' + ` con ` + '`blockIndex`' + `: 0, 1, 2)
  * Exactamente ${sessionsPerBlock} objetos en ` + '`pieces`' + ` dentro de CADA slice (sessionNumber 1..${sessionsPerBlock}, sin saltos ni duplicados).

REGLA INQUEBRANTABLE DE CADENA S(n-1) -> S(n):
- En la sesión 1 (` + '`sessionNumber: 1`' + `), ` + '`previousSessionInput`' + ` parte del contexto diagnóstico PAEC del bloque.
- Para cada sesión n = 2..${sessionsPerBlock}, ` + '`previousSessionInput`' + ` DEBE mencionar explícitamente qué retoma o transforma de ` + '`productDeliverable`' + ` de la sesión n-1 (usando al menos 2 palabras clave sustantivas compartidas del producto previo para comprobar continuidad técnica real).
- ` + '`dailyAdvance`' + `: acción concreta que el estudiante realiza en esa sesión de 50 minutos.
- ` + '`productDeliverable`' + `: micro-producto verificable que produce en esa sesión (bitácora, cálculo, croquis, borrador, tabla, prototipo parcial, etc.).
- ` + '`closingInstrumentId`' + `: identificador sugerido del instrumento de cierre (${catalogExampleIds}).
- ` + '`achievementCriterion`' + `: criterio de logro observable para validar el producto de esa sesión.
- ` + '`finalArtifactContribution`' + `: explicación de cómo ese micro-producto se ensambla en el ` + '`blockDeliverableName`' + ` del bloque.
- PROHIBIDO usar placeholders como "[completar]", "...", "undefined", o texto genérico.

Devuelve EXCLUSIVAMENTE un objeto JSON válido con esta estructura exacta:
{
  "semesterProjectTitle": "Nombre específico del proyecto integrador semestral PAEC...",
  "paecAlignmentSummary": "Explicación concreta de cómo los 3 bloques contribuyen al proyecto comunitario PAEC...",
  "semesterMilestones": [
    "Hito integrador Corte 1...",
    "Hito integrador Corte 2...",
    "Hito integrador Corte 3..."
  ],
  "slices": [
    {
      "blockIndex": 0,
      "blockMilestoneTitle": "Hito Bloque 1...",
      "blockDeliverableName": "Nombre concreto del entregable final del Bloque 1",
      "assemblySummary": "Cómo se ensamblan las piezas 1..${sessionsPerBlock} en el entregable del Bloque 1...",
      "pieces": [
        {
          "sessionNumber": 1,
          "previousSessionInput": "Diagnóstico inicial PAEC y datos base del plantel...",
          "dailyAdvance": "...",
          "productDeliverable": "...",
          "closingInstrumentId": "lista_cotejo_producto_tecnico",
          "achievementCriterion": "...",
          "finalArtifactContribution": "..."
        }
      ]
    },
    { "blockIndex": 1, "...": "exactamente ${sessionsPerBlock} pieces 1..${sessionsPerBlock}" },
    { "blockIndex": 2, "...": "exactamente ${sessionsPerBlock} pieces 1..${sessionsPerBlock}" }
  ]
}`;
}

/**
 * Obtiene el `SemesterProjectBackbone` válido de la planeación o lo genera una única vez
 * mediante `generateWithRotation` y persistencia atómica SSoT en `plannings.project_backbone_json`.
 */
export async function generateOrReuseSemesterProjectBackbone(
  input: GenerateOrReuseBackboneInput
): Promise<GenerateOrReuseBackboneResult> {
  const { planning } = input;
  const sessionsPerBlock =
    input.sessionsPerBlockOverride ?? resolveSessionsPerBlock(resolveWeeklyHours(planning));
  const expectedSessionsByBlock: [number, number, number] = [
    sessionsPerBlock,
    sessionsPerBlock,
    sessionsPerBlock,
  ];
  const loadBackbone = input.loadFromDb ?? getPlanningProjectBackbone;
  const saveBackbone = input.saveToDb ?? savePlanningProjectBackbone;
  let shouldForceOverwrite = Boolean(input.forceRegenerate);
  let expectedPreviousHash: string | undefined;

  // 1. Reutilización SSoT idempotente (Bloques 0, 1, 2 comparten exactamente el mismo backbone)
  if (!input.forceRegenerate) {
    let candidate: SemesterProjectBackbone | null = null;
    try {
      candidate = input.existingBackbone ?? (await loadBackbone(planning.id));
    } catch (loadErr) {
      if (loadErr instanceof ProjectBackboneIntegrityError) {
        shouldForceOverwrite = true;
        expectedPreviousHash = loadErr.observedContentHash ?? '';
        logger.warn(
          `[ProjectBackbone] Backbone almacenado corrupto/inválido al leer ${planning.id}; se regenerará con CAS:`,
          { error: loadErr.message, code: loadErr.code }
        );
      } else {
        // Error transitorio de red/DB: JAMÁS disparar IA ni forceOverwrite; propagar fallo real.
        throw loadErr;
      }
    }
    if (candidate) {
      try {
        const verified = assertValidSemesterProjectBackbone(candidate, {
          expectedSessionsByBlock,
          expectedPlanningId: planning.id,
          verifyHash: true,
        });
        return { backbone: verified, source: 'reused' };
      } catch (reuseErr) {
        shouldForceOverwrite = true;
        expectedPreviousHash =
          reuseErr instanceof ProjectBackboneIntegrityError && reuseErr.observedContentHash !== undefined
            ? reuseErr.observedContentHash
            : candidate.contentHash || '';
        logger.warn(
          `[ProjectBackbone] Backbone existente inválido o incompatible para ${planning.id} (sesiones esperadas=${sessionsPerBlock}); se regenerará con CAS:`,
          { error: reuseErr instanceof Error ? reuseErr.message : String(reuseErr) }
        );
      }
    }
  }

  // 2. Diseño inverso mediante generateWithRotation (único proveedor/rotador del proyecto)
  const curricularBlocks = resolveCurricularBlocks(planning.contentJson, planning);
  const blocksSummary = [0, 1, 2]
    .map((idx) => {
      const blk = curricularBlocks[idx];
      if (!blk) return `- Bloque ${idx + 1} (Corte ${idx + 1}): Sin desglose explícito.`;
      return `- Bloque ${idx + 1} (${blk.corteLabel} · ${blk.title}): ${blk.contenidoFormativo || blk.learningOutcome || blk.name}`;
    })
    .join('\n');

  const paecContext =
    (input.paecContext || planning.paecContext || '').trim() ||
    'Proyecto Escolar Comunitario PAEC contextualizado al plantel';
  const discipline = getDisciplinaryAdapter(
    planning.uacName,
    planning.component,
    planning.curriculumName
  );
  const catalogExampleIds =
    'ticket_salida_verificacion | lista_cotejo_producto_tecnico | bitacora_registro_experimental | escala_estimativa_colaboracion | diario_metacognitivo_autoevaluacion';

  const prompt = buildBackbonePrompt({
    planning,
    paecContext,
    sessionsPerBlock,
    curricularBlocksSummary: blocksSummary,
    disciplineName: discipline.displayName,
    catalogExampleIds,
  });

  if (input.signal?.aborted) {
    throw new ProjectBackboneGenerationError('Generación de ProjectBackbone cancelada por signal.');
  }

  const systemPrompt =
    'Eres arquitecto pedagógico de SEMS Puebla (MCCEMS). Responde ÚNICAMENTE con un objeto JSON válido que cumpla estrictamente las cantidades exactas de bloques (3) y piezas por bloque.';

  let rawResponse: string;
  try {
    rawResponse = await generateWithRotation(
      systemPrompt,
      prompt,
      planning.teacherId,
      Boolean(input.isPremium),
      {
        jsonMode: true,
        temperature: 0.25,
        maxTokens: Math.min(28000, 3500 + sessionsPerBlock * 3 * 240),
        signal: input.signal,
        remainingBudgetMs: input.remainingBudgetMs,
      }
    );
  } catch (err) {
    throw new ProjectBackboneGenerationError(
      `[ProjectBackbone] Error al invocar generateWithRotation para planning ${planning.id}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = robustJsonParse(rawResponse);
  } catch (parseErr) {
    throw new ProjectBackboneGenerationError(
      `[ProjectBackbone] Respuesta JSON inválida de generateWithRotation para planning ${planning.id}: ${
        parseErr instanceof Error ? parseErr.message : String(parseErr)
      }`
    );
  }

  const aiParsed = AiSemesterBackboneSchema.safeParse(parsedRaw);
  if (!aiParsed.success) {
    throw new ProjectBackboneGenerationError(
      `[ProjectBackbone] Estructura JSON incompleta desde IA para planning ${planning.id}: ${aiParsed.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join(' | ')}`
    );
  }

  const sortedSlices = [...aiParsed.data.slices]
    .sort((a, b) => a.blockIndex - b.blockIndex)
    .map((s) => ({
      blockIndex: s.blockIndex,
      blockMilestoneTitle: s.blockMilestoneTitle.trim(),
      blockDeliverableName: s.blockDeliverableName.trim(),
      sessionsPerBlock,
      assemblySummary: s.assemblySummary.trim(),
      pieces: [...s.pieces]
        .sort((a, b) => a.sessionNumber - b.sessionNumber)
        .map(
          (p): SessionProjectPiece => ({
            sessionNumber: p.sessionNumber,
            previousSessionInput: p.previousSessionInput.trim(),
            dailyAdvance: p.dailyAdvance.trim(),
            productDeliverable: p.productDeliverable.trim(),
            ...(p.closingInstrumentId ? { closingInstrumentId: p.closingInstrumentId.trim() } : {}),
            achievementCriterion: p.achievementCriterion.trim(),
            finalArtifactContribution: p.finalArtifactContribution.trim(),
          })
        ),
    })) as [BlockProjectSlice, BlockProjectSlice, BlockProjectSlice];

  const generatedAt = resolveDeterministicTimestamp(planning, input.generatedAt);
  const draftWithoutHash: Omit<SemesterProjectBackbone, 'contentHash'> = {
    version: 'v1',
    planningId: planning.id,
    semesterProjectTitle: aiParsed.data.semesterProjectTitle.trim(),
    paecAlignmentSummary: aiParsed.data.paecAlignmentSummary.trim(),
    semesterMilestones: [
      aiParsed.data.semesterMilestones[0].trim(),
      aiParsed.data.semesterMilestones[1].trim(),
      aiParsed.data.semesterMilestones[2].trim(),
    ],
    slices: sortedSlices,
    generatedAt,
  };

  const assembled: SemesterProjectBackbone = {
    ...draftWithoutHash,
    contentHash: computeSemesterProjectBackboneHash(draftWithoutHash),
  };

  // Validación fail-closed estricta (sin fallback silencioso)
  const verified = assertValidSemesterProjectBackbone(assembled, {
    expectedSessionsByBlock,
    expectedPlanningId: planning.id,
    verifyHash: true,
  });

  // Persistencia SSoT atómica e idempotente (insert-if-absent, CAS si recuperó candidato inválido, o forceOverwrite explícito)
  const persisted = await saveBackbone(planning.id, verified, {
    forceOverwrite: shouldForceOverwrite,
    ...(expectedPreviousHash !== undefined ? { expectedPreviousHash } : {}),
  });
  const persistedVerified = assertValidSemesterProjectBackbone(persisted, {
    expectedSessionsByBlock,
    expectedPlanningId: planning.id,
    verifyHash: true,
  });

  const wonRace = persistedVerified.contentHash === verified.contentHash;
  return {
    backbone: persistedVerified,
    source: wonRace ? 'generated_fresh' : 'reused',
  };
}

export function extractBlockProjectSlice(
  backbone: SemesterProjectBackbone,
  blockIndex: number
): BlockProjectSlice {
  const slice = backbone.slices.find((s) => s.blockIndex === blockIndex);
  if (!slice) {
    throw new ProjectBackboneIntegrityError(
      `[ProjectBackbone] No existe slice para blockIndex=${blockIndex}.`,
      'PROJECT_BACKBONE_SLICE_MISSING'
    );
  }
  return slice;
}

/**
 * Sinergia PR 5.1 x PR 5.2:
 * Cuando `DIVERSIFIED_EVALUATION_V1` está ON (`evaluationPlan !== null`), cada pieza enlaza su
 * `closingInstrumentId` 1:1 contra el micro-instrumento de la misma sesión (`sessionNumber`).
 * Cuando está OFF (`evaluationPlan === null`), conserva `closingInstrumentId` únicamente como referencia informativa.
 */
export function linkSliceWithEvaluationPlan(
  slice: BlockProjectSlice,
  evaluationPlan: BlockEvaluationPlan | null,
  startSessionOverride?: number
): BlockProjectSlice {
  if (!evaluationPlan) return slice;

  const microStartSession = resolveStartSessionFromMissions(
    [{ sessionNumbers: evaluationPlan.sessionMicroInstruments.map((m) => m.sessionNumber) }],
    slice.sessionsPerBlock,
    startSessionOverride
  );
  const microByLocalSession = new Map<number, string>();
  for (const micro of evaluationPlan.sessionMicroInstruments) {
    const localNum = toLocalProjectPieceSessionNumber(micro.sessionNumber, microStartSession);
    microByLocalSession.set(localNum, micro.instrumentId);
  }

  return {
    ...slice,
    pieces: slice.pieces.map((piece) => {
      const matchedId = microByLocalSession.get(piece.sessionNumber);
      if (!matchedId) {
        throw new ProjectBackboneIntegrityError(
          `[ProjectBackbone] No se encontró SessionMicroInstrument de PR 5.1 para Bloque ${slice.blockIndex} S${piece.sessionNumber}.`,
          'PROJECT_BACKBONE_EVALUATION_LINK_MISSING'
        );
      }
      return {
        ...piece,
        closingInstrumentId: matchedId,
      };
    }),
  };
}

export { buildProjectBackboneRef, type ProjectBackboneRef };
