/**
 * project-backbone-integrity.ts — Contratos Zod, Hashing SSoT y Gates Fail-Closed (PR 5.2)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Módulo neutral (sin imports hacia orquestador, DB o AI provider) para validar
 * invariantes de la cadena `1 → 3 → N` en cualquier punto del pipeline o render.
 */

import { z } from 'zod';
import { findPlaceholderToken, sha256Utf8 } from './evaluation-integrity';
import type {
  ActiveWorkTextbook,
  BlockEvaluationPlan,
  BlockProjectSlice,
  MissionSection,
  ProjectBackboneRef,
  ProjectSection,
  SemesterProjectBackbone,
  SessionProjectPiece,
} from '@/types/work-textbook';

export const SessionProjectPieceSchema = z.object({
  sessionNumber: z.number().int().positive(),
  previousSessionInput: z.string().trim().min(6),
  dailyAdvance: z.string().trim().min(6),
  productDeliverable: z.string().trim().min(6),
  closingInstrumentId: z.string().trim().min(2).optional(),
  achievementCriterion: z.string().trim().min(6),
  finalArtifactContribution: z.string().trim().min(6),
});

export const BlockProjectSliceSchema = z.object({
  blockIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  blockMilestoneTitle: z.string().trim().min(4),
  blockDeliverableName: z.string().trim().min(4),
  sessionsPerBlock: z.number().int().positive(),
  assemblySummary: z.string().trim().min(8),
  pieces: z.array(SessionProjectPieceSchema).min(1),
});

export const SemesterProjectBackboneSchema = z.object({
  version: z.literal('v1'),
  planningId: z.string().trim().min(1),
  contentHash: z.string().trim().min(8),
  semesterProjectTitle: z.string().trim().min(4),
  paecAlignmentSummary: z.string().trim().min(8),
  semesterMilestones: z.tuple([
    z.string().trim().min(4),
    z.string().trim().min(4),
    z.string().trim().min(4),
  ]),
  slices: z.tuple([BlockProjectSliceSchema, BlockProjectSliceSchema, BlockProjectSliceSchema]),
  generatedAt: z.string().trim().min(4),
});

export class ProjectBackboneIntegrityError extends Error {
  readonly code: string;
  readonly observedContentHash?: string;

  constructor(
    message: string,
    code = 'PROJECT_BACKBONE_INTEGRITY_ERROR',
    observedContentHash?: string
  ) {
    super(message);
    this.name = 'ProjectBackboneIntegrityError';
    this.code = code;
    if (observedContentHash !== undefined) {
      this.observedContentHash = observedContentHash;
    }
  }
}

const transientBlockProjectSliceMap = new WeakMap<ActiveWorkTextbook, BlockProjectSlice>();

export function attachTransientBlockProjectSlice(
  workbook: ActiveWorkTextbook,
  slice: BlockProjectSlice
): void {
  transientBlockProjectSliceMap.set(workbook, slice);
}

export function getTransientBlockProjectSlice(
  workbook: ActiveWorkTextbook | null | undefined
): BlockProjectSlice | undefined {
  if (!workbook) return undefined;
  return transientBlockProjectSliceMap.get(workbook);
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'para', 'como', 'con', 'del', 'las', 'los', 'una', 'uno', 'unos', 'unas',
  'que', 'por', 'desde', 'hacia', 'sobre', 'entre', 'sesion', 'sesiones',
  'bloque', 'avance', 'producto', 'entregable', 'previo', 'previa', 'anterior',
]);

function significantTokens(value: string): string[] {
  return normalizeText(value)
    .split(' ')
    .filter((tok) => tok.length >= 4 && !STOPWORDS.has(tok));
}

function hasPreviousStepContinuity(prevDeliverable: string, currInput: string, prevSessionNum: number): boolean {
  const normPrev = normalizeText(prevDeliverable);
  const normCurr = normalizeText(currInput);
  if (!normPrev || !normCurr) return false;
  if (normPrev === normCurr) return false;

  const prevTokens = significantTokens(prevDeliverable);
  const currSet = new Set(significantTokens(currInput));
  const shared = prevTokens.filter((t) => currSet.has(t));
  const requiredShared = prevTokens.length >= 2 ? 2 : 1;
  if (shared.length >= requiredShared) return true;

  // Acepta referencia explícita a la sesión previa solo si además retoma al menos 1 palabra clave técnica
  // o describe continuidad concreta (>= 16 caracteres sin placeholders)
  const explicitSessionRef = new RegExp(`\\b(s${prevSessionNum}|sesion\\s+${prevSessionNum})\\b`, 'i');
  return explicitSessionRef.test(normCurr) && normCurr.length >= 16 && (prevTokens.length === 0 || shared.length >= 1);
}

export function computeSemesterProjectBackboneHash(
  backbone: Omit<SemesterProjectBackbone, 'contentHash'>
): string {
  const canonical = {
    version: backbone.version,
    planningId: backbone.planningId,
    semesterProjectTitle: backbone.semesterProjectTitle.trim(),
    paecAlignmentSummary: backbone.paecAlignmentSummary.trim(),
    semesterMilestones: backbone.semesterMilestones.map((m) => m.trim()),
    slices: backbone.slices.map((s) => ({
      blockIndex: s.blockIndex,
      blockMilestoneTitle: s.blockMilestoneTitle.trim(),
      blockDeliverableName: s.blockDeliverableName.trim(),
      sessionsPerBlock: s.sessionsPerBlock,
      assemblySummary: s.assemblySummary.trim(),
      pieces: [...s.pieces]
        .sort((a, b) => a.sessionNumber - b.sessionNumber)
        .map((p) => ({
          sessionNumber: p.sessionNumber,
          previousSessionInput: p.previousSessionInput.trim(),
          dailyAdvance: p.dailyAdvance.trim(),
          productDeliverable: p.productDeliverable.trim(),
          closingInstrumentId: p.closingInstrumentId?.trim() || null,
          achievementCriterion: p.achievementCriterion.trim(),
          finalArtifactContribution: p.finalArtifactContribution.trim(),
        })),
    })),
  };
  return sha256Utf8(JSON.stringify(canonical));
}

export function buildProjectBackboneRef(
  backbone: SemesterProjectBackbone,
  blockIndex: 0 | 1 | 2
): ProjectBackboneRef {
  const slice = backbone.slices[blockIndex];
  return {
    version: 'v1',
    hash: backbone.contentHash,
    blockIndex,
    semesterProjectTitle: backbone.semesterProjectTitle,
    blockMilestoneTitle: slice.blockMilestoneTitle,
    blockDeliverableName: slice.blockDeliverableName,
  };
}

/**
 * Valida estructuralmente el backbone semestral completo (3 slices, N piezas/bloque,
 * continuidad S(n-1)->S(n), 0 huérfanos/duplicados, 0 placeholders y hash SSoT).
 */
export function assertValidSemesterProjectBackbone(
  rawBackbone: unknown,
  options: {
    expectedSessionsByBlock?: [number, number, number];
    expectedPlanningId?: string;
    verifyHash?: boolean;
  } = {}
): SemesterProjectBackbone {
  const observedContentHash =
    rawBackbone &&
    typeof rawBackbone === 'object' &&
    typeof (rawBackbone as { contentHash?: unknown }).contentHash === 'string'
      ? (rawBackbone as { contentHash: string }).contentHash.trim()
      : '';
  const fail = (message: string, code: string): never => {
    throw new ProjectBackboneIntegrityError(message, code, observedContentHash);
  };

  const parsed = SemesterProjectBackboneSchema.safeParse(rawBackbone);
  if (!parsed.success) {
    fail(
      `[ProjectBackbone] Contrato Zod inválido: ${parsed.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join(' | ')}`,
      'PROJECT_BACKBONE_SCHEMA_INVALID'
    );
  }

  const backbone = parsed.data!;
  if (options.expectedPlanningId && backbone.planningId !== options.expectedPlanningId) {
    fail(
      `[ProjectBackbone] planningId inconsistente (esperado ${options.expectedPlanningId}, recibido ${backbone.planningId}).`,
      'PROJECT_BACKBONE_PLANNING_MISMATCH'
    );
  }

  const placeholderGlobal =
    findPlaceholderToken(backbone.semesterProjectTitle) ||
    findPlaceholderToken(backbone.paecAlignmentSummary) ||
    backbone.semesterMilestones.map((m) => findPlaceholderToken(m)).find(Boolean);
  if (placeholderGlobal) {
    fail(
      `[ProjectBackbone] Placeholder prohibido detectado en nivel semestral ("${placeholderGlobal}").`,
      'PROJECT_BACKBONE_PLACEHOLDER'
    );
  }

  for (let blockIdx = 0; blockIdx < 3; blockIdx++) {
    const slice = backbone.slices[blockIdx];
    if (slice.blockIndex !== blockIdx) {
      fail(
        `[ProjectBackbone] Slice ${blockIdx} declara blockIndex=${slice.blockIndex} inválido.`,
        'PROJECT_BACKBONE_SLICE_INDEX'
      );
    }

    const expectedN = options.expectedSessionsByBlock?.[blockIdx] ?? slice.sessionsPerBlock;
    if (slice.sessionsPerBlock !== expectedN || slice.pieces.length !== expectedN) {
      fail(
        `[ProjectBackbone] Bloque ${blockIdx}: se esperaban exactamente ${expectedN} piezas (slice.sessionsPerBlock=${slice.sessionsPerBlock}, pieces=${slice.pieces.length}).`,
        'PROJECT_BACKBONE_SESSION_COUNT_MISMATCH'
      );
    }

    const slicePlaceholder =
      findPlaceholderToken(slice.blockMilestoneTitle) ||
      findPlaceholderToken(slice.blockDeliverableName) ||
      findPlaceholderToken(slice.assemblySummary);
    if (slicePlaceholder) {
      fail(
        `[ProjectBackbone] Placeholder prohibido en Bloque ${blockIdx} ("${slicePlaceholder}").`,
        'PROJECT_BACKBONE_PLACEHOLDER'
      );
    }

    const sortedPieces = [...slice.pieces].sort((a, b) => a.sessionNumber - b.sessionNumber);
    const seenSessions = new Set<number>();

    for (let i = 0; i < sortedPieces.length; i++) {
      const piece = sortedPieces[i];
      const expectedNum = i + 1;
      if (seenSessions.has(piece.sessionNumber)) {
        fail(
          `[ProjectBackbone] Bloque ${blockIdx}: sesión duplicada S${piece.sessionNumber}.`,
          'PROJECT_BACKBONE_DUPLICATE_SESSION'
        );
      }
      if (piece.sessionNumber !== expectedNum) {
        fail(
          `[ProjectBackbone] Bloque ${blockIdx}: secuencia discontinua (esperado S${expectedNum}, encontrado S${piece.sessionNumber}).`,
          'PROJECT_BACKBONE_ORPHAN_OR_GAP_SESSION'
        );
      }
      seenSessions.add(piece.sessionNumber);

      const piecePlaceholder =
        findPlaceholderToken(piece.previousSessionInput) ||
        findPlaceholderToken(piece.dailyAdvance) ||
        findPlaceholderToken(piece.productDeliverable) ||
        findPlaceholderToken(piece.achievementCriterion) ||
        findPlaceholderToken(piece.finalArtifactContribution);
      if (piecePlaceholder) {
        fail(
          `[ProjectBackbone] Bloque ${blockIdx} S${piece.sessionNumber}: placeholder prohibido ("${piecePlaceholder}").`,
          'PROJECT_BACKBONE_PLACEHOLDER'
        );
      }

      if (i > 0) {
        const prev = sortedPieces[i - 1];
        if (!hasPreviousStepContinuity(prev.productDeliverable, piece.previousSessionInput, prev.sessionNumber)) {
          fail(
            `[ProjectBackbone] Bloque ${blockIdx}: ruptura de cadena S${prev.sessionNumber} -> S${piece.sessionNumber}. ` +
              `previousSessionInput ("${piece.previousSessionInput.slice(0, 60)}") no retoma "${prev.productDeliverable.slice(0, 60)}".`,
            'PROJECT_BACKBONE_CHAIN_DISCONTINUITY'
          );
        }
      }
    }
  }

  if (options.verifyHash !== false) {
    const expectedHash = computeSemesterProjectBackboneHash(backbone);
    if (backbone.contentHash !== expectedHash) {
      fail(
        `[ProjectBackbone] contentHash inválido (esperado ${expectedHash.slice(0, 12)}, recibido ${backbone.contentHash.slice(0, 12)}).`,
        'PROJECT_BACKBONE_HASH_MISMATCH'
      );
    }
  }

  return backbone;
}

export function toLocalProjectPieceSessionNumber(
  sessionNumber: number,
  startSession = 1
): number {
  if (startSession > 1 && sessionNumber >= startSession) {
    return sessionNumber - startSession + 1;
  }
  return sessionNumber;
}

export function resolveStartSessionFromMissions(
  missions: ReadonlyArray<{ sessionNumbers?: number[]; coveredSessions?: number[] }>,
  sessionsPerBlock: number,
  startSessionOverride?: number
): number {
  if (
    typeof startSessionOverride === 'number' &&
    Number.isInteger(startSessionOverride) &&
    startSessionOverride > 1
  ) {
    return startSessionOverride;
  }
  const nums: number[] = [];
  for (const m of missions) {
    const rawList =
      Array.isArray(m.sessionNumbers) && m.sessionNumbers.length > 0
        ? m.sessionNumbers
        : Array.isArray(m.coveredSessions)
          ? m.coveredSessions
          : [];
    for (const s of rawList) {
      if (Number.isInteger(s) && s >= 1) nums.push(s);
    }
  }
  if (nums.length === 0) return 1;
  const minNum = Math.min(...nums);
  const maxNum = Math.max(...nums);
  if (minNum > 1 && maxNum > sessionsPerBlock) {
    return minNum;
  }
  return 1;
}

/**
 * Audita la coherencia fail-closed en un bloque ensamblado:
 *  - Coincidencia 1:1 de `projectSection.artifactName` con `slice.blockDeliverableName`
 *  - Igualdad exacta de conjuntos y cobertura disjunta entre `slice.pieces` y `missions[].coveredSessions`
 *    (soporta numeración local `1..N` y semestral acumulada `startSession..endSession`)
 *  - Si PR 5.1 está ON (`diversifiedPlan`), paridad 1:1 con `closingInstrumentId` por sesión.
 */
export function assertBlockProjectBackboneCoherence(params: {
  slice: BlockProjectSlice;
  missions: MissionSection[];
  projectSection: ProjectSection;
  diversifiedPlan?: BlockEvaluationPlan | null;
  startSession?: number;
}): void {
  const { slice, missions, projectSection, diversifiedPlan } = params;

  const normArtifact = normalizeText(projectSection.artifactName || '');
  const normDeliverable = normalizeText(slice.blockDeliverableName || '');
  if (!normArtifact || normArtifact !== normDeliverable) {
    throw new ProjectBackboneIntegrityError(
      `[ProjectBackbone] Desalineación Bloque ${slice.blockIndex}: projectSection.artifactName ` +
        `"${projectSection.artifactName}" no coincide con slice.blockDeliverableName "${slice.blockDeliverableName}".`,
      'PROJECT_BACKBONE_ARTIFACT_MISMATCH'
    );
  }

  // Verificar igualdad de conjuntos y partición disjunta contra misiones reales (local o acumulada)
  const startSession = resolveStartSessionFromMissions(
    missions,
    slice.sessionsPerBlock,
    params.startSession
  );
  const expectedLocalSet = new Set(slice.pieces.map((p) => p.sessionNumber));
  const coveredCountByLocalSession = new Map<number, number>();
  for (const m of missions) {
    for (const rawNum of m.coveredSessions || []) {
      const localNum = toLocalProjectPieceSessionNumber(rawNum, startSession);
      if (!expectedLocalSet.has(localNum)) {
        throw new ProjectBackboneIntegrityError(
          `[ProjectBackbone] Bloque ${slice.blockIndex}: la misión ${m.missionIndex} cubre una sesión extra S${rawNum} (local=${localNum}) fuera del slice (${slice.pieces.length} piezas).`,
          'PROJECT_BACKBONE_EXTRA_COVERED_SESSION'
        );
      }
      coveredCountByLocalSession.set(localNum, (coveredCountByLocalSession.get(localNum) ?? 0) + 1);
    }
  }
  for (const piece of slice.pieces) {
    const hits = coveredCountByLocalSession.get(piece.sessionNumber) ?? 0;
    if (hits !== 1) {
      throw new ProjectBackboneIntegrityError(
        `[ProjectBackbone] Bloque ${slice.blockIndex}: pieza S${piece.sessionNumber} asignada ${hits} veces a misiones (debe ser exactamente 1).`,
        'PROJECT_BACKBONE_MISSION_ASSIGNMENT'
      );
    }
  }

  if (diversifiedPlan) {
    const microStartSession = resolveStartSessionFromMissions(
      [{ sessionNumbers: diversifiedPlan.sessionMicroInstruments.map((m) => m.sessionNumber) }],
      slice.sessionsPerBlock,
      params.startSession
    );
    const microByLocalSession = new Map<number, string>();
    for (const micro of diversifiedPlan.sessionMicroInstruments) {
      const localNum = toLocalProjectPieceSessionNumber(micro.sessionNumber, microStartSession);
      microByLocalSession.set(localNum, micro.instrumentId);
    }
    for (const piece of slice.pieces) {
      const microInstrumentId = microByLocalSession.get(piece.sessionNumber);
      if (!microInstrumentId) {
        throw new ProjectBackboneIntegrityError(
          `[ProjectBackbone] Bloque ${slice.blockIndex}: falta micro-instrumento PR 5.1 para sesión ${piece.sessionNumber}.`,
          'PROJECT_BACKBONE_EVALUATION_LINK_MISSING'
        );
      }
      if (piece.closingInstrumentId !== microInstrumentId) {
        throw new ProjectBackboneIntegrityError(
          `[ProjectBackbone] Bloque ${slice.blockIndex} S${piece.sessionNumber}: closingInstrumentId ` +
            `"${piece.closingInstrumentId ?? ''}" no coincide con PR 5.1 "${microInstrumentId}".`,
          'PROJECT_BACKBONE_EVALUATION_LINK_MISMATCH'
        );
      }
    }
  }
}

export function indexSlicePiecesBySession(
  slice: BlockProjectSlice
): Map<number, SessionProjectPiece> {
  const map = new Map<number, SessionProjectPiece>();
  for (const piece of slice.pieces) {
    map.set(piece.sessionNumber, piece);
  }
  return map;
}
