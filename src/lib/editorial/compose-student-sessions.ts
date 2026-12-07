/**
 * compose-student-sessions.ts — Composición del capítulo editorial de estudiante
 * desde plannings.workbooks_json (block_N.current: missions, sessionPlans,
 * projectSection y evaluationSection).
 *
 * Contrato (Fase 3 · PUBLISHING_ENGINE_V2):
 *  1. Los recursos faltantes solo se completan con entradas REALES del catálogo.
 *     Autoevaluación, pistas y campos teóricos NO se rellenan con texto genérico.
 *  2. Si un plan falla por contenido genérico, teórico o práctico duro, se registra
 *     en `dropped` y la ruta aborta con 422 explícito — jamás se publica un libro
 *     parcial ni con relleno sintético en silencio.
 *  3. Numeración global 1..N con remapeo de referencias (offset = global − local).
 *  4. Extrae además `missions[]` (encuadre de las 4 misiones + escena por rol),
 *     `projectSections[]` y `evaluationSections[]` (estrictamente sin clave docente
 *     `answerExplanation`) al cierre de cada bloque.
 */

import { logger } from '@/lib/logger';
import { featureFlags } from '@/lib/platform/feature-flags';
import {
  LegacyV2StudentSessionSchema,
  StudentSessionSchema,
  adaptSessionPlanToStudentSession,
  isWorkbookFullyV3,
  remapSessionReferencesDeep,
  resolveSessionContractVersion,
  resolveWorkbookContractVersion,
  validateAplicacionResueltaContract,
  type BlockProjectMap,
  type StudentEvaluationSection,
  type StudentMissionFraming,
  type StudentProjectSection,
  type StudentSession,
} from './student-content-model';
import { assertValidSemesterProjectBackbone } from '@/lib/guide-engine/project-backbone-integrity';
import { evaluateSessionSemanticQualityV3 } from './semantic-quality-contract';
import { enforceEditorialSoftMinimums } from './session-plan-minimums';
import { findGenericContent } from '@/lib/guide-engine/quality/no-generic-content';
import { stripMaterialTokensDeep } from '@/lib/materials/material-tokens';
import {
  allocateEditorialSceneOnDisk,
  extractMissionPrimaryTopicForScene,
  missionIndexToSceneRole,
  type SceneFileExistsFn,
} from '@/lib/visual-engine/scene-allocator';
import type {
  EvaluationSection,
  MissionSection,
  ProjectSection,
  SessionPlan,
} from '@/types/work-textbook';

export interface DroppedSession {
  blockKey: string;
  sessionNumber: number;
  issues: string[];
}

/**
 * Error fail-closed cuando el Proyecto Integrador carece de fases válidas o alguna fase
 * omite `title` (≥2) o `instructions` (≥3). Prohíbe tanto inyectar texto genérico como
 * filtrar/perder fases silenciosamente.
 */
export class InvalidProjectPhaseError extends Error {
  readonly blockNumber: number;
  readonly invalidPhaseTitles: string[];

  constructor(blockNumber: number, invalidPhaseTitles: string[]) {
    super(
      `PROJECT_PHASE_INSTRUCTIONS_MISSING: Bloque ${blockNumber} contiene ${invalidPhaseTitles.length} fase(s) de proyecto inválidas o ausentes (${invalidPhaseTitles.join(', ')}).`,
    );
    this.name = 'InvalidProjectPhaseError';
    this.blockNumber = blockNumber;
    this.invalidPhaseTitles = invalidPhaseTitles;
  }
}

/**
 * Error tipado fail-closed (HTTP 422) cuando una exportación de un libro bajo contrato `v3`
 * falla composición o presenta sesiones/fases descartadas. Los compiladores unificados PDF/DOCX
 * JAMÁS deben tragar este error ni hacer fallback a renderizadores legados.
 */
export class V3ExportBlockedError extends Error {
  readonly code = 'V3_QUALITY_INCOMPLETE' as const;
  readonly statusCode = 422 as const;
  readonly reason: string;
  readonly dropped: DroppedSession[];

  constructor(params: { reason: string; dropped: DroppedSession[]; message?: string }) {
    const flatIssues = params.dropped.flatMap((d) =>
      d.issues.map((issue) => `${d.blockKey} S${d.sessionNumber}: ${issue}`),
    );
    super(
      params.message ||
        `V3_QUALITY_INCOMPLETE: Exportación bloqueada (${params.reason}). ${
          flatIssues.length > 0 ? flatIssues.slice(0, 5).join(' | ') : 'Sin sesiones válidas para exportar.'
        }`,
    );
    this.name = 'V3ExportBlockedError';
    this.reason = params.reason;
    this.dropped = params.dropped;
  }
}

/**
 * Error tipado fail-closed (HTTP 422) cuando el cliente exige explícitamente `?contract=v3`
 * sobre un libro o compendio que aún persiste bloques en versión heredada `v2`.
 */
export class V3ContractUpgradeRequiredError extends Error {
  readonly code = 'V3_CONTRACT_REQUIRED' as const;
  readonly statusCode = 422 as const;
  readonly currentContract = 'v2' as const;
  readonly requiredContract = 'v3' as const;
  readonly legacyBlocks: string[];

  constructor(params: { legacyBlocks: string[]; message?: string }) {
    const blocksText =
      params.legacyBlocks.length > 0 ? params.legacyBlocks.join(', ') : 'alcance completo';
    super(
      params.message ||
        `V3_CONTRACT_REQUIRED: Se solicitó exportación bajo contrato v3, pero los siguientes bloques siguen en versión v2 (${blocksText}). Regenera los bloques indicados para actualizarlos a Calidad Editorial v3 con Caso Aplicado Resuelto.`,
    );
    this.name = 'V3ContractUpgradeRequiredError';
    this.legacyBlocks = params.legacyBlocks;
  }
}

/**
 * Error tipado fail-closed (HTTP 502 / 504) cuando el motor editorial (Typst / Render o DOCX V2)
 * falla renderizando un libro bajo contrato `v3`. Prohibido degradar silenciosamente a
 * renderizadores legados (`jspdf_fallback` / `legacy_docx_fallback`) para libros `v3`.
 */
export class V3EditorialRenderError extends Error {
  readonly code: 'V3_RENDER_FAILED' | 'V3_RENDER_TIMEOUT';
  readonly statusCode: 502 | 504;
  readonly format: 'pdf' | 'docx';
  readonly reason: string;

  constructor(params: {
    format: 'pdf' | 'docx';
    reason: string;
    isTimeout?: boolean;
    message?: string;
  }) {
    const isTimeout = Boolean(params.isTimeout);
    const code = isTimeout ? 'V3_RENDER_TIMEOUT' : 'V3_RENDER_FAILED';
    super(
      params.message ||
        `${code}: Error renderizando el libro editorial v3 (${params.format.toUpperCase()}) sin degradar a formato legado: ${params.reason}`,
    );
    this.name = 'V3EditorialRenderError';
    this.code = code;
    this.statusCode = isTimeout ? 504 : 502;
    this.format = params.format;
    this.reason = params.reason;
  }
}

export interface LegacyV2SessionRef {
  blockKey: string;
  sessionNumber: number;
}

type ScopedWorkbookContractLike = {
  contractVersion?: string;
  missions?: Array<{
    sessionPlans?: Array<{
      sessionNumber?: number;
      contractVersion?: string;
      aplicacionResuelta?: unknown;
      aplicacion_resuelta?: unknown;
      resolvedApplication?: unknown;
    }>;
  }>;
};

/**
 * Devuelve las sesiones individuales dentro del alcance que aún permanecen en contrato
 * heredado `v2` (o `sessionNumber: 0` cuando un bloque no tiene sesiones).
 * Permite detectar bloques mixtos v2/v3 bajo validación estricta de contrato `v3`.
 */
export function findLegacyV2SessionsInScope(
  scopedWorkbooks:
    | Record<string, { current?: ScopedWorkbookContractLike | null } | undefined>
    | null
    | undefined,
  fallbackWorkbook?: ScopedWorkbookContractLike | null,
): LegacyV2SessionRef[] {
  const keys = Object.keys(scopedWorkbooks ?? {})
    .filter((k) => /^block_\d+$/.test(k) && Boolean(scopedWorkbooks?.[k]?.current))
    .sort((a, b) => Number(a.slice('block_'.length)) - Number(b.slice('block_'.length)));

  const collectFromWorkbook = (blockKey: string, wb: ScopedWorkbookContractLike | null | undefined): LegacyV2SessionRef[] => {
    const plans = (wb?.missions ?? []).flatMap((m) =>
      Array.isArray(m?.sessionPlans) ? m.sessionPlans : [],
    );
    if (plans.length === 0) {
      return [{ blockKey, sessionNumber: 0 }];
    }
    const legacySessions: LegacyV2SessionRef[] = [];
    plans.forEach((plan, index) => {
      if (resolveSessionContractVersion(plan) !== 'v3') {
        legacySessions.push({
          blockKey,
          sessionNumber: typeof plan?.sessionNumber === 'number' ? plan.sessionNumber : index + 1,
        });
      }
    });
    return legacySessions;
  };

  if (keys.length === 0) {
    if (fallbackWorkbook) {
      return collectFromWorkbook('block_0', fallbackWorkbook);
    }
    return [{ blockKey: 'scope', sessionNumber: 0 }];
  }

  const out: LegacyV2SessionRef[] = [];
  for (const key of keys) {
    out.push(...collectFromWorkbook(key, scopedWorkbooks?.[key]?.current));
  }
  return out;
}

/**
 * Devuelve las claves de bloques (`block_0`, `block_1`, ...) dentro del alcance que NO
 * cumplen íntegramente el contrato `v3` (incluyendo bloques puros `v2`, bloques mixtos
 * `v2/v3` donde falta al menos una sesión `v3`, o bloques vacíos).
 * Se usa como SSoT estricto para validar `?contract=v3`.
 */
export function findLegacyV2BlocksInScope(
  scopedWorkbooks:
    | Record<string, { current?: ScopedWorkbookContractLike | null } | undefined>
    | null
    | undefined,
  fallbackWorkbook?: ScopedWorkbookContractLike | null,
): string[] {
  const keys = Object.keys(scopedWorkbooks ?? {})
    .filter((k) => /^block_\d+$/.test(k) && Boolean(scopedWorkbooks?.[k]?.current))
    .sort((a, b) => Number(a.slice('block_'.length)) - Number(b.slice('block_'.length)));

  if (keys.length === 0) {
    if (fallbackWorkbook) {
      return isWorkbookFullyV3(fallbackWorkbook) ? [] : ['block_0'];
    }
    return ['scope'];
  }

  const legacy: string[] = [];
  for (const key of keys) {
    const current = scopedWorkbooks?.[key]?.current;
    if (!isWorkbookFullyV3(current)) {
      legacy.push(key);
    }
  }
  return legacy;
}

export interface ComposedStudentSessions {
  sessions: StudentSession[];
  blocksPresent: number[];
  /** Planes que fallaron por reglas DURAS (contenido corrupto) → la ruta responde 422. */
  dropped: DroppedSession[];
  /** Total de planes leídos en workbooks_json. */
  totalPlans: number;
  /** Cuántos planes recibieron un recurso REAL del catálogo (sin relleno textual). */
  padded: number;
  /** Fase 3: Encuadre de las misiones pedagógicas con rango de sesiones globales. */
  missions: StudentMissionFraming[];
  /** Fase 3: Proyectos Integradores PAEC al cierre de cada bloque. */
  projectSections: StudentProjectSection[];
  /** Fase 3: Secciones de Evaluación Formativa NEM (sin clave docente). */
  evaluationSections: StudentEvaluationSection[];
  /** PR 5.2: Mapas de piezas encadenadas del Proyecto Integrador Semestral por bloque compilado. */
  projectMaps?: BlockProjectMap[];
}

const MISSION_STAGE_LABELS = [
  'Concepto Cero',
  'Yo Hago',
  'Nosotros Hacemos',
  'Tú Haces',
] as const;

interface RawWorkbookLike {
  blockName?: string;
  contractVersion?: string;
  projectBackboneRef?: { hash?: string; blockIndex?: number };
  missions?: Array<Partial<MissionSection> & { sessionPlans?: SessionPlan[] }>;
  projectSection?: ProjectSection;
  evaluationSection?: EvaluationSection;
}

export function adaptProjectSection(
  raw: ProjectSection,
  blockNumber: number,
  blockName: string,
  afterSession: number,
): StudentProjectSection | null {
  const clean = stripMaterialTokensDeep(raw);
  const artifactName = (clean.artifactName || '').trim();
  const communityUtility = (clean.communityUtility || '').trim();
  if (artifactName.length < 3 || communityUtility.length < 5) return null;

  // Fail-closed (PR 4.7.1): validar TODAS las fases antes de mapear; jamás filtrar
  // silenciosamente fases sin título ni aceptar `phases` ausente o vacío.
  if (!Array.isArray(clean.phases) || clean.phases.length === 0) {
    throw new InvalidProjectPhaseError(blockNumber, ['phases ausente o vacío']);
  }

  const invalidPhaseDetails: string[] = [];
  for (let idx = 0; idx < clean.phases.length; idx++) {
    const ph = clean.phases[idx];
    const hasTitle = Boolean(ph && typeof ph.title === 'string' && ph.title.trim().length >= 2);
    const hasInstructions = Boolean(
      ph && typeof ph.instructions === 'string' && ph.instructions.trim().length >= 3,
    );
    const label = hasTitle
      ? ph.title.trim()
      : `Fase #${(ph && Number(ph.phaseNum)) || idx + 1}`;
    if (!hasTitle && !hasInstructions) {
      invalidPhaseDetails.push(`${label} (sin title ni instructions)`);
    } else if (!hasTitle) {
      invalidPhaseDetails.push(`${label} (sin title)`);
    } else if (!hasInstructions) {
      invalidPhaseDetails.push(`${label} (sin instructions)`);
    }
  }
  if (invalidPhaseDetails.length > 0) {
    throw new InvalidProjectPhaseError(blockNumber, invalidPhaseDetails);
  }

  return {
    blockNumber,
    blockName: blockName || `Bloque ${blockNumber}`,
    afterSession,
    artifactName,
    communityUtility,
    requiredMaterials: Array.isArray(clean.requiredMaterials)
      ? clean.requiredMaterials.filter((m) => typeof m === 'string' && m.trim().length > 0)
      : [],
    phases: clean.phases.map((ph, idx) => ({
      phaseNum: ph.phaseNum || idx + 1,
      title: ph.title.trim(),
      allocatedHours: Number(ph.allocatedHours) || 0,
      deliverables: Array.isArray(ph.deliverables) ? ph.deliverables.filter(Boolean) : [],
      instructions: ph.instructions.trim(),
    })),
    technicalSpecs: Array.isArray(clean.technicalSpecs) ? clean.technicalSpecs.filter(Boolean) : [],
    acceptanceCriteria: Array.isArray(clean.acceptanceCriteria) ? clean.acceptanceCriteria.filter(Boolean) : [],
    ...(clean.registrationFormat ? { registrationFormat: clean.registrationFormat } : {}),
  };
}

function adaptEvaluationSection(
  raw: EvaluationSection,
  blockNumber: number,
  blockName: string,
  afterSession: number,
): StudentEvaluationSection | null {
  const clean = stripMaterialTokensDeep(raw);
  const rubric = Array.isArray(clean.rubric)
    ? clean.rubric
        .filter((c) => c && typeof c.criterion === 'string' && c.criterion.trim().length >= 2)
        .map((c) => ({
          criterion: c.criterion.trim(),
          weightPercent: Number(c.weightPercent) || 0,
          levels: Array.isArray(c.levels)
            ? c.levels.map((l) => ({
                levelName: l.levelName,
                points: Number(l.points) || 0,
                descriptor: (l.descriptor || '').trim() || '—',
              }))
            : [],
        }))
    : [];

  const checklist = Array.isArray(clean.checklist)
    ? clean.checklist
        .filter((i) => i && typeof i.item === 'string' && i.item.trim().length >= 3)
        .map((i) => ({
          item: i.item.trim(),
          category: (i.category || 'Desempeño').trim(),
        }))
    : [];

  const reflectionPrompts = Array.isArray(clean.metacognitiveReflection?.prompts)
    ? clean.metacognitiveReflection.prompts.filter((p) => typeof p === 'string' && p.trim().length >= 4)
    : [];

  // Seguridad estudiante-docente: NUNCA proyectar `answerExplanation` al libro del estudiante
  const quizQuestions = Array.isArray(clean.criticalThinkingQuiz)
    ? clean.criticalThinkingQuiz
        .filter((q) => q && typeof q.question === 'string' && q.question.trim().length >= 4)
        .map((q, idx) => ({
          questionNumber: q.questionNumber || idx + 1,
          scenario: (q.scenario || '').trim(),
          question: q.question.trim(),
          ...(Array.isArray(q.options) && q.options.length > 0 ? { options: q.options } : {}),
        }))
    : [];

  if (rubric.length === 0 && checklist.length === 0 && reflectionPrompts.length === 0 && quizQuestions.length === 0) {
    return null;
  }

  return {
    blockNumber,
    blockName: blockName || `Bloque ${blockNumber}`,
    afterSession,
    rubric,
    checklist,
    reflectionPrompts,
    quizQuestions,
  };
}

/**
 * Compone las sesiones, misiones, proyectos integradores y evaluaciones NEM desde
 * `plannings.workbooks_json`, ordenando por bloque y renumerando 1..N (invariante anti-F11).
 */
export function composeStudentSessionsFromWorkbooks(
  rawPlanning: {
    uac_name?: string | null;
    workbooks_json?: Record<string, { current?: RawWorkbookLike } | null> | null;
    project_backbone_json?: unknown;
  },
  options?: {
    sceneFileExists?: SceneFileExistsFn;
    /** Override opcional del flag `QUALITY_GATE_V3_ENABLED` para pruebas unitarias. */
    enforceSemanticGateV3?: boolean;
  },
): ComposedStudentSessions {
  const semanticGateV3Enabled =
    options?.enforceSemanticGateV3 ?? featureFlags.isEnabled('QUALITY_GATE_V3_ENABLED');
  const workbooks = rawPlanning.workbooks_json;
  if (!workbooks || typeof workbooks !== 'object') {
    return {
      sessions: [],
      blocksPresent: [],
      dropped: [],
      totalPlans: 0,
      padded: 0,
      missions: [],
      projectSections: [],
      evaluationSections: [],
    };
  }

  const blockKeys = Object.keys(workbooks)
    .filter((key) => /^block_\d+$/.test(key))
    .sort((a, b) => Number(a.slice('block_'.length)) - Number(b.slice('block_'.length)));

  const plans: Array<{
    blockKey: string;
    blockIndex: number;
    missionPos: number;
    blockContractVersion: 'v2' | 'v3';
    plan: SessionPlan;
  }> = [];
  const blocksPresent: number[] = [];
  const blockMetaMap = new Map<number, RawWorkbookLike>();

  for (const key of blockKeys) {
    const current = workbooks[key]?.current;
    const rawMissions = Array.isArray(current?.missions) ? current!.missions : [];
    const blockIndex = Number(key.slice('block_'.length));
    const blockContractVersion = resolveWorkbookContractVersion(current);

    const blockPlans: Array<{ missionPos: number; plan: SessionPlan }> = [];
    rawMissions.forEach((mission, mIdx) => {
      if (Array.isArray(mission?.sessionPlans)) {
        for (const p of mission.sessionPlans) {
          blockPlans.push({ missionPos: mIdx, plan: p });
        }
      }
    });
    if (blockPlans.length === 0) continue;

    blocksPresent.push(blockIndex);
    if (current) blockMetaMap.set(blockIndex, current);

    blockPlans.sort((a, b) => (a.plan?.sessionNumber || 0) - (b.plan?.sessionNumber || 0));
    for (const item of blockPlans) {
      plans.push({
        blockKey: key,
        blockIndex,
        missionPos: item.missionPos,
        blockContractVersion,
        plan: item.plan,
      });
    }
  }

  const validEntries: Array<{
    blockIndex: number;
    missionPos: number;
    session: StudentSession;
  }> = [];
  const dropped: DroppedSession[] = [];
  let padded = 0;

  for (const { blockKey, blockIndex, missionPos, blockContractVersion, plan } of plans) {
    const prepared = enforceEditorialSoftMinimums(plan);
    if (prepared !== plan) padded++;

    const genericIssues = findGenericContent(prepared, `session_${plan?.sessionNumber ?? '?'}`);
    if (genericIssues.length > 0) {
      dropped.push({
        blockKey,
        sessionNumber: plan?.sessionNumber ?? -1,
        issues: genericIssues.map((issue) => `${issue.path}: ${issue.label}`),
      });
      continue;
    }

    // Anti-downgrade v3 → v2: si el bloque es v3 O la sesión declara v3 / incluye
    // `aplicacionResuelta` (aunque falte `contractVersion`), se exige contrato v3 completo.
    // Cuando `QUALITY_GATE_V3_ENABLED` está activo (default), se aplica la Capa 1 determinista
    // completa (contenido 300+, ejemplo 220+ con Paso N y cierre, práctica 2×45–75, aplicación 45+,
    // aplicacionResuelta 100–140 con Jaccard < 0.5, total 1,160–1,400 y veredicto previo de juez
    // sin ejecutar LLM en HTTP). Las sesiones v2 puras siguen pasando sin bloqueo.
    const effectiveContractVersion =
      blockContractVersion === 'v3' ? 'v3' : resolveSessionContractVersion(prepared);
    if (effectiveContractVersion === 'v3') {
      if (semanticGateV3Enabled) {
        const semanticEval = evaluateSessionSemanticQualityV3(prepared);
        if (!semanticEval.passed) {
          dropped.push({
            blockKey,
            sessionNumber: plan?.sessionNumber ?? -1,
            issues: [
              `V3_QUALITY_INCOMPLETE: ${semanticEval.issues.join('; ')}`,
            ],
          });
          continue;
        }
      } else {
        const appResolvedIssues = validateAplicacionResueltaContract(prepared);
        if (appResolvedIssues.length > 0) {
          dropped.push({
            blockKey,
            sessionNumber: plan?.sessionNumber ?? -1,
            issues: [
              `V3_QUALITY_INCOMPLETE: aplicacionResuelta ausente o inválida (${appResolvedIssues.join('; ')})`,
            ],
          });
          continue;
        }
      }
    }

    const planForAdapt =
      effectiveContractVersion === 'v3' && prepared.contractVersion !== 'v3'
        ? { ...prepared, contractVersion: 'v3' as const }
        : prepared;

    try {
      const adapted = adaptSessionPlanToStudentSession(planForAdapt, undefined, {
        uacName: rawPlanning.uac_name || undefined,
      });
      const parsed = StudentSessionSchema.safeParse(adapted);
      if (parsed.success) {
        validEntries.push({ blockIndex, missionPos, session: parsed.data });
      } else {
        // Excepción explícita y auditable SOLO para libros legacy v2 ya persistidos
        // cuyo único defecto es `ejemploResuelto.pasos` con < 2 pasos reales (sin relleno sintético).
        const onlyLegacyExampleStepCount =
          effectiveContractVersion === 'v2' &&
          parsed.error.issues.length > 0 &&
          parsed.error.issues.every(
            (issue) =>
              issue.path.length === 2 &&
              issue.path[0] === 'ejemploResuelto' &&
              issue.path[1] === 'pasos' &&
              issue.code === 'too_small',
          );
        if (onlyLegacyExampleStepCount) {
          const legacyParsed = LegacyV2StudentSessionSchema.safeParse(adapted);
          if (legacyParsed.success) {
            logger.warn(
              '[editorial/compose] Excepción explícita legacy v2 aplicada en ejemploResuelto (< 2 pasos reales, sin relleno sintético):',
              {
                blockKey,
                sessionNumber: plan?.sessionNumber ?? -1,
                pasosCount: legacyParsed.data.ejemploResuelto.pasos.length,
              },
            );
            validEntries.push({ blockIndex, missionPos, session: legacyParsed.data });
            continue;
          }
        }
        dropped.push({
          blockKey,
          sessionNumber: plan?.sessionNumber ?? -1,
          issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        });
      }
    } catch (error) {
      dropped.push({
        blockKey,
        sessionNumber: plan?.sessionNumber ?? -1,
        issues: [
          `adaptación SessionPlan→StudentSession falló: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ],
      });
    }
  }

  if (padded > 0) {
    logger.warn('[editorial/compose] Red de seguridad determinista aplicada (campos blandos reparados):', {
      padded,
      totalPlans: plans.length,
      note: 'Si el reparador IA no cubrió estas sesiones, revisar logs de plan-completeness.',
    });
  }

  // Numeración global 1..N + rastreo de rangos por bloque y por misión
  const missionRanges = new Map<string, { blockIndex: number; missionPos: number; start: number; end: number }>();
  const blockFirstSession = new Map<number, number>();
  const blockLastSession = new Map<number, number>();

  const sessions = validEntries.map((entry, index) => {
    const globalNumber = index + 1;
    const offset = globalNumber - entry.session.numero;
    const remapped = offset !== 0 ? remapSessionReferencesDeep(entry.session, offset) : entry.session;

    const mKey = `${entry.blockIndex}:${entry.missionPos}`;
    const existingRange = missionRanges.get(mKey);
    if (!existingRange) {
      missionRanges.set(mKey, {
        blockIndex: entry.blockIndex,
        missionPos: entry.missionPos,
        start: globalNumber,
        end: globalNumber,
      });
    } else {
      existingRange.end = globalNumber;
    }
    if (!blockFirstSession.has(entry.blockIndex)) {
      blockFirstSession.set(entry.blockIndex, globalNumber);
    }
    blockLastSession.set(entry.blockIndex, globalNumber);

    return {
      ...remapped,
      numero: globalNumber,
      titulo: remapped.titulo.replace(/^Sesión \d+:\s*/, `Sesión ${globalNumber}: `),
    };
  });

  // Proyectar encuadre de misiones (4 misiones por bloque)
  const missions: StudentMissionFraming[] = [];
  let previousMissionSceneId: string | undefined;
  for (const range of missionRanges.values()) {
    const wb = blockMetaMap.get(range.blockIndex);
    const rawMission = wb?.missions?.[range.missionPos];
    const blockNumber = range.blockIndex + 1;
    const missionIndex = rawMission?.missionIndex || range.missionPos + 1;
    const cleanMission = rawMission ? stripMaterialTokensDeep(rawMission) : undefined;
    const rawTitle = (cleanMission?.title || `Misión ${missionIndex}`).trim();
    const title =
      range.start > 1
        ? rawTitle.replace(
            /(—\s*Sesi[oó]n\s+)(\d+)(\s*:)/i,
            (match, prefix: string, numStr: string, suffix: string) =>
              Number(numStr) < range.start ? `${prefix}${range.start}${suffix}` : match
          )
        : rawTitle;
    const stageLabel = MISSION_STAGE_LABELS[range.missionPos % MISSION_STAGE_LABELS.length];
    const missionTopicText = extractMissionPrimaryTopicForScene({
      title,
      sessionTopic: cleanMission?.sessionTopic,
      sessionFocus: cleanMission?.sessionFocus,
    });

    const scene = options?.sceneFileExists
      ? allocateEditorialSceneOnDisk({
          uacName: rawPlanning.uac_name || undefined,
          blockNumber,
          role: missionIndexToSceneRole(range.missionPos),
          topicText: missionTopicText,
          avoidSceneIds: previousMissionSceneId ? [previousMissionSceneId] : undefined,
          fileExists: options.sceneFileExists,
        })
      : null;
    if (scene?.id) {
      previousMissionSceneId = scene.id;
    }

    missions.push({
      blockNumber,
      missionIndex,
      title,
      stageLabel,
      startSession: range.start,
      endSession: range.end,
      ...(cleanMission?.realLifeConnection?.context
        ? { realLifeContext: cleanMission.realLifeConnection.context.trim() }
        : {}),
      ...(scene ? { scene } : {}),
      ...(cleanMission?.metacognitiveTrafficLight
        ? { trafficLight: cleanMission.metacognitiveTrafficLight }
        : {}),
    });
  }
  missions.sort((a, b) => a.startSession - b.startSession);

  // Proyectar ProjectSection y EvaluationSection al cierre de cada bloque
  const projectSections: StudentProjectSection[] = [];
  const evaluationSections: StudentEvaluationSection[] = [];

  for (const blockIndex of blocksPresent) {
    const wb = blockMetaMap.get(blockIndex);
    const afterSession = blockLastSession.get(blockIndex);
    if (!wb || !afterSession) continue;
    const blockNumber = blockIndex + 1;
    const blockName = wb.blockName || `Bloque ${blockNumber}`;

    if (wb.projectSection) {
      try {
        const adaptedProj = adaptProjectSection(wb.projectSection, blockNumber, blockName, afterSession);
        if (adaptedProj) projectSections.push(adaptedProj);
      } catch (error) {
        dropped.push({
          blockKey: `block_${blockIndex}`,
          sessionNumber: afterSession,
          issues: [error instanceof Error ? error.message : String(error)],
        });
      }
    }
    if (wb.evaluationSection) {
      const adaptedEval = adaptEvaluationSection(wb.evaluationSection, blockNumber, blockName, afterSession);
      if (adaptedEval) evaluationSections.push(adaptedEval);
    }
  }

  if (dropped.length > 0) {
    logger.error(
      '[editorial/compose] Sesiones o fases de proyecto con contenido DURAMENTE inválido (la exportación se abortará con 422):',
      {
        dropped: dropped.map((d) => `${d.blockKey} sesión local ${d.sessionNumber}`),
        issues: dropped.map((d) => ({ session: d.sessionNumber, issues: d.issues })),
      },
    );
  }

  // PR 5.2: Proyectar mapa compacto de piezas por bloque solo si `project_backbone_json` pasa integridad + hash SSoT real.
  // Política fail-closed explícita ante corrupción/hash manipulado en `project_backbone_json`: se registra warning
  // y se omite por completo `projectMaps` sin contaminar el libro ni bloquear la exportación de las sesiones ya validadas.
  const projectMaps: BlockProjectMap[] = [];
  if (rawPlanning.project_backbone_json) {
    let verifiedBackbone: ReturnType<typeof assertValidSemesterProjectBackbone> | null = null;
    try {
      verifiedBackbone = assertValidSemesterProjectBackbone(rawPlanning.project_backbone_json, {
        verifyHash: true,
      });
    } catch (err) {
      logger.warn('[editorial/compose] project_backbone_json inválido o hash manipulado; se omite projectMaps fail-closed:', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (verifiedBackbone) {
      for (const blockIndex of blocksPresent) {
        const firstSession = blockFirstSession.get(blockIndex);
        const slice = verifiedBackbone.slices[blockIndex];
        const wb = blockMetaMap.get(blockIndex);
        if (!firstSession || !slice) continue;
        if (!wb?.projectBackboneRef) continue;
        if (wb.projectBackboneRef.hash !== verifiedBackbone.contentHash) {
          logger.warn('[editorial/compose] Hash divergente entre projectBackboneRef y project_backbone_json:', {
            blockIndex,
            refHash: wb.projectBackboneRef.hash?.slice(0, 12) ?? null,
            backboneHash: verifiedBackbone.contentHash.slice(0, 12),
          });
          continue;
        }
        if (
          wb.projectBackboneRef.blockIndex !== undefined &&
          wb.projectBackboneRef.blockIndex !== blockIndex
        ) {
          logger.warn('[editorial/compose] blockIndex divergente en projectBackboneRef; se omite mapa del bloque:', {
            expectedBlockIndex: blockIndex,
            refBlockIndex: wb.projectBackboneRef.blockIndex,
          });
          continue;
        }
        projectMaps.push({
          blockNumber: (blockIndex + 1) as 1 | 2 | 3,
          firstSession,
          semesterProjectTitle: verifiedBackbone.semesterProjectTitle,
          blockMilestoneTitle: slice.blockMilestoneTitle,
          blockDeliverableName: slice.blockDeliverableName,
          assemblySummary: slice.assemblySummary,
          sessionsPerBlock: slice.sessionsPerBlock,
          pieces: slice.pieces.map((p) => ({
            sessionNumber: firstSession + p.sessionNumber - 1,
            previousSessionInput: p.previousSessionInput,
            dailyAdvance: p.dailyAdvance,
            productDeliverable: p.productDeliverable,
            ...(p.closingInstrumentId ? { closingInstrumentId: p.closingInstrumentId } : {}),
            achievementCriterion: p.achievementCriterion,
            finalArtifactContribution: p.finalArtifactContribution,
          })),
        });
      }
    }
  }

  return {
    sessions,
    blocksPresent,
    dropped,
    totalPlans: plans.length,
    padded,
    missions,
    projectSections,
    evaluationSections,
    ...(projectMaps.length > 0 ? { projectMaps } : {}),
  };
}
