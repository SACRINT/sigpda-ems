/**
 * evaluation-plan-selector.ts — Selector Determinista Pre-Writers de Evaluación Diversificada
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027 (PR 5.1)
 *
 * Ejecuta ANTES de los 4 redactores (`0` llamadas IA, `$0`) a partir del `BlockBlueprint`:
 *  - Selecciona `1` instrumento sumativo de bloque (`blockSummative`)
 *  - Selecciona `N_misiones` instrumentos formativos por misión (`missionInstruments`)
 *  - Construye los esqueletos deterministas para los `N = sessionsPerBlock` micro-instrumentos de sesión
 *  - Garante invariantes duros:
 *      * Sin hardcodear 18 sesiones (usa `blueprint.totalSessions` y `mission.sessionNumbers` dinámicos)
 *      * >= 3 familias/tipos de instrumentos distintos en el bloque
 *      * >= 1 instrumento completo de bloque/misión distinto de `rubric` y `checklist`
 *      * Ponderaciones enteras que suman exactamente 100%
 */

import {
  CATALOGO_INSTRUMENTOS_EVALUACION,
  inferirFamiliaDisciplinarParaInstrumento,
  obtenerInstrumentoPorId,
  sugerirInstrumentoParaEvidencia,
  type AgenteEvaluadorOficial,
  type InstrumentoEvaluacionOficial,
  type MomentoEvaluativo,
} from '@/lib/catalogo-instrumentos';
import type { FamiliaDisciplinar, TipoEvidencia } from '@/lib/curriculum-evidence-engine';
import type { DetailedSession } from '@/lib/session-progression-engine';
import type { Planning } from '@/types/planning';
import type {
  BlockEvaluationPlan,
  DiversifiedEvaluationInstrumentSpec,
  SessionMicroInstrument,
} from '@/types/work-textbook';
import type { BlockBlueprint, PlannedMissionBlueprint } from './blueprint-architect-agent';
import type { CurriculumContext } from './curriculum-context-agent';

export class EvaluationPlanInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationPlanInvariantError';
  }
}

export interface SelectBlockEvaluationPlanInput {
  blueprint: BlockBlueprint;
  planning: Planning;
  curriculum: CurriculumContext;
  /** Opcional para variar deterministamente la rotación en pruebas. */
  rotationSeed?: number;
  /** Timestamp ISO estable inyectado desde el orquestador (determinismo de pruebas). */
  generatedAt?: string;
}

const SUMMATIVE_NON_RUBRIC_FALLBACK_IDS = [
  'portafolio_evidencias_corte',
  'matriz_validacion_prototipo_steam',
  'prueba_objetiva_mixta',
  'guia_debate_foro',
] as const;

const FORMATIVE_NON_RUBRIC_FALLBACK_IDS = [
  'guia_observacion_laboratorio_taller',
  'bitacora_registro_experimental',
  'matriz_validacion_prototipo_steam',
  'guia_analisis_estudio_caso',
  'escala_estimativa_colaboracion',
  'guia_debate_foro',
  'lista_verificacion_seguridad_nom',
  'matriz_organizador_grafico',
  'diario_metacognitivo_autoevaluacion',
  'registro_anecdotico',
  'cuestionario_diagnostico_saberes',
] as const;

const MICRO_SESSION_CANDIDATE_IDS: ReadonlyArray<{
  id: string;
  phases: ReadonlyArray<'Apertura' | 'Desarrollo' | 'Cierre'>;
  minutes: number;
  moment: MomentoEvaluativo;
  defaultAgent: AgenteEvaluadorOficial;
}> = [
  {
    id: 'cuestionario_diagnostico_saberes',
    phases: ['Apertura'],
    minutes: 6,
    moment: 'diagnostica',
    defaultAgent: 'Autoevaluación',
  },
  {
    id: 'matriz_organizador_grafico',
    phases: ['Apertura', 'Desarrollo'],
    minutes: 7,
    moment: 'desarrollo',
    defaultAgent: 'Coevaluación',
  },
  {
    id: 'lista_verificacion_seguridad_nom',
    phases: ['Apertura', 'Desarrollo'],
    minutes: 5,
    moment: 'apertura',
    defaultAgent: 'Heteroevaluación',
  },
  {
    id: 'guia_observacion_laboratorio_taller',
    phases: ['Desarrollo'],
    minutes: 7,
    moment: 'desarrollo',
    defaultAgent: 'Heteroevaluación',
  },
  {
    id: 'bitacora_registro_experimental',
    phases: ['Desarrollo', 'Cierre'],
    minutes: 8,
    moment: 'desarrollo',
    defaultAgent: 'Autoevaluación',
  },
  {
    id: 'registro_anecdotico',
    phases: ['Desarrollo', 'Cierre'],
    minutes: 6,
    moment: 'desarrollo',
    defaultAgent: 'Heteroevaluación',
  },
  {
    id: 'escala_estimativa_colaboracion',
    phases: ['Desarrollo', 'Cierre'],
    minutes: 6,
    moment: 'cierre',
    defaultAgent: 'Coevaluación',
  },
  {
    id: 'ticket_salida_verificacion',
    phases: ['Cierre', 'Desarrollo'],
    minutes: 5,
    moment: 'cierre',
    defaultAgent: 'Heteroevaluación',
  },
  {
    id: 'diario_metacognitivo_autoevaluacion',
    phases: ['Cierre'],
    minutes: 7,
    moment: 'cierre',
    defaultAgent: 'Autoevaluación',
  },
  {
    id: 'lista_cotejo_producto_tecnico',
    phases: ['Desarrollo', 'Cierre'],
    minutes: 6,
    moment: 'cierre',
    defaultAgent: 'Coevaluación',
  },
];

function resolveEvidenceTypeHint(corpus: string, missionType?: PlannedMissionBlueprint['missionType']): TipoEvidencia {
  const norm = corpus
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (/prototipo|maqueta|circuito|artefacto/.test(norm)) return 'prototipo';
  if (/bitacora|registro de campo|diario/.test(norm)) return 'bitacora';
  if (/portafolio|carpeta|evidencias/.test(norm)) return 'portafolio';
  if (/debate|disertacion|ensayo|foro|argument/.test(norm)) return 'disertacion';
  if (/croquis|plano|esquema|diagrama/.test(norm)) return 'croquis';
  if (/manual|instructivo|protocolo|seguridad/.test(norm)) return 'manual';
  if (/ficha|especificacion/.test(norm)) return 'ficha_tecnica';
  if (/modelo|simulacion/.test(norm)) return 'modelo';
  if (missionType === 'lab') return 'bitacora';
  if (missionType === 'project') return 'prototipo';
  return 'producto';
}

function resolveMissionMomentAndAgent(
  mission: PlannedMissionBlueprint,
  index: number,
  totalMissions: number
): { moment: MomentoEvaluativo; agent: AgenteEvaluadorOficial } {
  if (mission.missionType === 'foundation' || index === 0) {
    return { moment: 'desarrollo', agent: 'Heteroevaluación' };
  }
  if (mission.missionType === 'lab') {
    return { moment: 'desarrollo', agent: 'Heteroevaluación' };
  }
  if (mission.missionType === 'project') {
    return { moment: 'cierre', agent: 'Coevaluación' };
  }
  if (mission.missionType === 'evaluation' || index === totalMissions - 1) {
    return { moment: 'cierre', agent: 'Autoevaluación' };
  }
  return { moment: 'cierre', agent: 'Coevaluación' };
}

function resolveAgentForInstrument(
  instrument: InstrumentoEvaluacionOficial,
  preferred: AgenteEvaluadorOficial
): AgenteEvaluadorOficial {
  if (instrument.agentesSugeridos.includes(preferred)) {
    return preferred;
  }
  return instrument.agentesSugeridos[0] || 'Heteroevaluación';
}

function buildWeightAllocation(missionCount: number): {
  summativeWeight: number;
  missionWeights: number[];
} {
  if (missionCount <= 0) {
    return { summativeWeight: 100, missionWeights: [] };
  }
  const summativeWeight = 40;
  const remaining = 100 - summativeWeight;
  const base = Math.floor(remaining / missionCount);
  const extra = remaining - base * missionCount;
  const missionWeights = Array.from({ length: missionCount }, (_, idx) =>
    idx === missionCount - 1 ? base + extra : base
  );
  return { summativeWeight, missionWeights };
}

function resolveSessionPhase(
  session: DetailedSession,
  mission: PlannedMissionBlueprint | undefined,
  sessionPosInBlock: number,
  totalSessions: number
): 'Apertura' | 'Desarrollo' | 'Cierre' {
  if (session.phase === 'Apertura' || session.phase === 'Desarrollo' || session.phase === 'Cierre') {
    return session.phase;
  }
  if (mission?.missionType === 'foundation' && sessionPosInBlock < Math.max(1, Math.floor(totalSessions * 0.25))) {
    return 'Apertura';
  }
  if (mission?.missionType === 'evaluation' || sessionPosInBlock >= Math.floor(totalSessions * 0.75)) {
    return 'Cierre';
  }
  return 'Desarrollo';
}

function isSafetyOrLabFamily(family: FamiliaDisciplinar, corpus: string): boolean {
  const norm = corpus
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (family === 'formacion_laboral' || family === 'fisica_quimica') {
    return /taller|laboratorio|seguridad|epp|nom|reactivo|practica|equipo|calibr/.test(norm);
  }
  return /seguridad|nom|epp|bioseguridad|protocolo/.test(norm);
}

/**
 * Selecciona determinísticamente (`0` llamadas IA) el plan diversificado de evaluación para el bloque.
 */
export function selectBlockEvaluationPlan(
  input: SelectBlockEvaluationPlanInput
): BlockEvaluationPlan {
  const { blueprint, planning, curriculum, rotationSeed = 0 } = input;

  const missions = Array.isArray(blueprint.missions) ? blueprint.missions : [];
  const sessions = Array.isArray(blueprint.sessions) ? blueprint.sessions : [];

  if (missions.length === 0) {
    throw new EvaluationPlanInvariantError(
      `[EvaluationPlanSelector] Bloque ${blueprint.blockIndex} no tiene misiones definidas.`
    );
  }
  if (sessions.length === 0) {
    throw new EvaluationPlanInvariantError(
      `[EvaluationPlanSelector] Bloque ${blueprint.blockIndex} no tiene sesiones definidas.`
    );
  }

  const sessionsPerBlock = blueprint.totalSessions > 0 ? blueprint.totalSessions : sessions.length;
  if (sessions.length !== sessionsPerBlock) {
    throw new EvaluationPlanInvariantError(
      `[EvaluationPlanSelector] Desajuste de sesiones en bloque ${blueprint.blockIndex}: ` +
        `blueprint.sessions=${sessions.length} vs totalSessions=${sessionsPerBlock}.`
    );
  }

  const blockCorpus = [
    planning.uacName,
    blueprint.blockName,
    curriculum.paecConnection.projectName,
    curriculum.paecConnection.communityProblem,
    blueprint.projectBlueprint.artifactName,
    ...missions.map((m) => `${m.title} ${m.sessionTopic} ${m.focus}`),
  ]
    .filter(Boolean)
    .join(' ');

  const familia = inferirFamiliaDisciplinarParaInstrumento(
    planning.uacName,
    planning.component,
    blockCorpus
  );

  const usedIds = new Set<string>();
  const { summativeWeight, missionWeights } = buildWeightAllocation(missions.length);

  // 1. Instrumento Sumativo del Bloque (1)
  const blockEvidenceType = resolveEvidenceTypeHint(
    `${blueprint.projectBlueprint.artifactName} ${blueprint.blockName}`,
    'project'
  );
  const blockSummativeInstrument = sugerirInstrumentoParaEvidencia({
    actividadNombre: `Evaluación Integradora · ${blueprint.blockName}`,
    evidencia: blueprint.projectBlueprint.artifactName,
    contenidoFormativo: `${planning.uacName} · ${curriculum.paecConnection.projectName}`,
    momento: 'sumativa',
    agente: 'Heteroevaluación',
    metodologia: planning.metodologiaActiva,
    uacName: planning.uacName,
    component: planning.component,
    familiaDisciplinar: familia,
    tipoEvidencia: blockEvidenceType,
    indiceRotacion: rotationSeed,
    instrumentosYaUsados: usedIds,
  });
  usedIds.add(blockSummativeInstrument.id);

  // 2. Instrumentos Formativos por Misión (N_misiones, usando mission.sessionNumbers reales)
  const missionPicks: Array<{
    mission: PlannedMissionBlueprint;
    instrument: InstrumentoEvaluacionOficial;
    moment: MomentoEvaluativo;
    agent: AgenteEvaluadorOficial;
    weight: number;
  }> = [];

  for (let mIdx = 0; mIdx < missions.length; mIdx++) {
    const mission = missions[mIdx];
    const { moment, agent } = resolveMissionMomentAndAgent(mission, mIdx, missions.length);
    const missionCorpus = `${mission.title} ${mission.sessionTopic} ${mission.focus}`;
    const evidenceHint = resolveEvidenceTypeHint(missionCorpus, mission.missionType);

    let pick = sugerirInstrumentoParaEvidencia({
      actividadNombre: mission.title,
      evidencia: mission.sessionTopic,
      contenidoFormativo: mission.focus,
      momento: moment,
      agente: agent,
      metodologia: planning.metodologiaActiva,
      uacName: planning.uacName,
      component: planning.component,
      familiaDisciplinar: familia,
      tipoEvidencia: evidenceHint,
      indiceRotacion: rotationSeed + mIdx + 1,
      instrumentosYaUsados: usedIds,
    });

    // Especialización normativa para prácticas con NOM/seguridad en laboral o experimental
    if (
      mission.missionType === 'lab' &&
      isSafetyOrLabFamily(familia, blockCorpus) &&
      !usedIds.has('lista_verificacion_seguridad_nom') &&
      pick.extraType === 'rubric'
    ) {
      pick =
        obtenerInstrumentoPorId('lista_verificacion_seguridad_nom') ||
        obtenerInstrumentoPorId('guia_observacion_laboratorio_taller') ||
        pick;
    }

    usedIds.add(pick.id);
    missionPicks.push({
      mission,
      instrument: pick,
      moment,
      agent: resolveAgentForInstrument(pick, agent),
      weight: missionWeights[mIdx] ?? 15,
    });
  }

  // 3. Garantía determinista de diversidad mínima en instrumentos completos:
  //    a) >= 1 instrumento completo fuera de `rubric` y `checklist`
  //    b) >= 3 tipos/familias distintos (`extraType`) considerando los instrumentos del bloque
  const resolveNonRubricPick = (
    preferredIds: readonly string[],
    preferredFamily: FamiliaDisciplinar,
    alreadyUsedIds: Set<string>,
    requireDistinctExtraTypeFrom?: Set<string>
  ): InstrumentoEvaluacionOficial => {
    for (const candidateId of preferredIds) {
      const candidate = obtenerInstrumentoPorId(candidateId);
      if (!candidate) continue;
      if (candidate.extraType === 'rubric' || candidate.extraType === 'checklist') continue;
      if (alreadyUsedIds.has(candidate.id)) continue;
      if (requireDistinctExtraTypeFrom && requireDistinctExtraTypeFrom.has(candidate.extraType)) {
        continue;
      }
      if (
        candidate.familiasAfines.includes('todas') ||
        candidate.familiasAfines.includes(preferredFamily)
      ) {
        return candidate;
      }
    }
    const fallback = CATALOGO_INSTRUMENTOS_EVALUACION.find(
      (c) =>
        c.extraType !== 'rubric' &&
        c.extraType !== 'checklist' &&
        !alreadyUsedIds.has(c.id) &&
        (!requireDistinctExtraTypeFrom || !requireDistinctExtraTypeFrom.has(c.extraType))
    );
    return fallback || obtenerInstrumentoPorId('guia_observacion_laboratorio_taller')!;
  };

  let finalSummative = blockSummativeInstrument;
  const allCompleteSpecs = () => [finalSummative, ...missionPicks.map((p) => p.instrument)];

  if (!allCompleteSpecs().some((inst) => inst.extraType !== 'rubric' && inst.extraType !== 'checklist')) {
    if (missionPicks.length > 0) {
      const targetIdx =
        missionPicks.findIndex((p) => p.mission.missionType === 'lab') >= 0
          ? missionPicks.findIndex((p) => p.mission.missionType === 'lab')
          : 0;
      const replacement = resolveNonRubricPick(
        FORMATIVE_NON_RUBRIC_FALLBACK_IDS,
        familia,
        usedIds
      );
      missionPicks[targetIdx].instrument = replacement;
      missionPicks[targetIdx].agent = resolveAgentForInstrument(
        replacement,
        missionPicks[targetIdx].agent
      );
      usedIds.add(replacement.id);
    } else {
      finalSummative = resolveNonRubricPick(SUMMATIVE_NON_RUBRIC_FALLBACK_IDS, familia, usedIds);
      usedIds.add(finalSummative.id);
    }
  }

  // Asegurar >= 3 `extraType` distintos entre [blockSummative, ...missionInstruments] (cuando hay >= 3 slots)
  const targetDistinctTypes = Math.min(3, 1 + missionPicks.length);
  let safetyLoop = 0;
  while (
    new Set(allCompleteSpecs().map((i) => i.extraType)).size < targetDistinctTypes &&
    safetyLoop < missionPicks.length
  ) {
    const existingTypes = new Set(allCompleteSpecs().map((i) => i.extraType));
    // Encontrar un índice de misión cuyo extraType ya esté repetido (prefiriendo rubric/checklist repetidos)
    const counts = new Map<string, number>();
    for (const inst of allCompleteSpecs()) {
      counts.set(inst.extraType, (counts.get(inst.extraType) ?? 0) + 1);
    }
    const duplicateIdx = missionPicks.findIndex((p) => (counts.get(p.instrument.extraType) ?? 0) > 1);
    const slotIdx = duplicateIdx >= 0 ? duplicateIdx : missionPicks.length - 1 - safetyLoop;
    if (slotIdx < 0 || slotIdx >= missionPicks.length) break;

    const diversified = resolveNonRubricPick(
      FORMATIVE_NON_RUBRIC_FALLBACK_IDS,
      familia,
      usedIds,
      existingTypes
    );
    missionPicks[slotIdx].instrument = diversified;
    missionPicks[slotIdx].agent = resolveAgentForInstrument(
      diversified,
      missionPicks[slotIdx].agent
    );
    usedIds.add(diversified.id);
    safetyLoop++;
  }

  const allSessionNumsSorted = [...sessions]
    .map((s) => s.sessionNum)
    .sort((a, b) => a - b);

  const blockSummativeSpec: DiversifiedEvaluationInstrumentSpec = {
    id: `block-${blueprint.blockIndex}-summative`,
    instrumentId: finalSummative.id,
    instrumentName: finalSummative.nombre,
    instrumentShortName: finalSummative.nombreCorto,
    extraType: finalSummative.extraType,
    scope: 'block_summative',
    sessionNumbers: allSessionNumsSorted,
    moment: 'sumativa',
    agent: resolveAgentForInstrument(finalSummative, 'Heteroevaluación'),
    rationale: `Evaluación integradora de cierre para "${blueprint.blockName}" enfocada en "${blueprint.projectBlueprint.artifactName}" (${familia}).`,
    targetEvidence: blueprint.projectBlueprint.artifactName,
    weightingPercent: summativeWeight,
  };

  const missionInstrumentSpecs: DiversifiedEvaluationInstrumentSpec[] = missionPicks.map((pick) => ({
    id: `block-${blueprint.blockIndex}-mission-${pick.mission.missionIndex}`,
    instrumentId: pick.instrument.id,
    instrumentName: pick.instrument.nombre,
    instrumentShortName: pick.instrument.nombreCorto,
    extraType: pick.instrument.extraType,
    scope: 'mission_formative',
    missionIndex: pick.mission.missionIndex,
    missionTitle: pick.mission.title,
    sessionNumbers: [...pick.mission.sessionNumbers].sort((a, b) => a - b),
    moment: pick.moment,
    agent: pick.agent,
    rationale: `Evaluación formativa de Misión ${pick.mission.missionIndex} (${pick.mission.sessionTopic}) con sesiones [${pick.mission.sessionNumbers.join(', ')}].`,
    targetEvidence: pick.mission.sessionTopic,
    weightingPercent: pick.weight,
  }));

  // 4. Micro-instrumentos por sesión (N = sessionsPerBlock exactos, 0 hardcodeo de 18)
  const sortedSessions = [...sessions].sort((a, b) => a.sessionNum - b.sessionNum);
  const sessionToMission = new Map<number, PlannedMissionBlueprint>();
  for (const mission of missions) {
    for (const sNum of mission.sessionNumbers) {
      sessionToMission.set(sNum, mission);
    }
  }

  const sessionMicroInstruments: SessionMicroInstrument[] = sortedSessions.map((session, sIdx) => {
    const parentMission =
      sessionToMission.get(session.sessionNum) ||
      missions[Math.min(missions.length - 1, Math.floor((sIdx * missions.length) / sortedSessions.length))];
    const phase = resolveSessionPhase(session, parentMission, sIdx, sortedSessions.length);

    const eligiblePool = MICRO_SESSION_CANDIDATE_IDS.filter((candidate) => {
      if (candidate.id === 'lista_verificacion_seguridad_nom' && !isSafetyOrLabFamily(familia, blockCorpus)) {
        return false;
      }
      return candidate.phases.includes(phase);
    });
    const activePool = eligiblePool.length > 0 ? eligiblePool : MICRO_SESSION_CANDIDATE_IDS;
    const candidate = activePool[(sIdx + rotationSeed) % activePool.length];
    const catalogInst =
      obtenerInstrumentoPorId(candidate.id) ||
      obtenerInstrumentoPorId('ticket_salida_verificacion')!;

    const topic = session.title || parentMission?.sessionTopic || blueprint.blockName;
    const evidence = session.evidence || `Evidencia breve de Sesión ${session.sessionNum} (${topic})`;
    const baseDims = catalogInst.dimensionesBase.slice(0, 3);
    const observableItems = baseDims.map(
      (dim, dIdx) =>
        `S${session.sessionNum}.${dIdx + 1}: ${dim} aplicado a "${evidence.slice(0, 90)}"`
    );

    return {
      sessionNumber: session.sessionNum,
      missionIndex: parentMission?.missionIndex ?? 1,
      phase,
      instrumentId: catalogInst.id,
      instrumentName: catalogInst.nombreCorto,
      extraType: catalogInst.extraType,
      moment: candidate.moment,
      agent: resolveAgentForInstrument(catalogInst, candidate.defaultAgent),
      estimatedMinutes: Math.max(5, Math.min(10, candidate.minutes)),
      evidenceTarget: evidence,
      observableItems,
    };
  });

  const distinctFamilies = new Set<string>([
    blockSummativeSpec.extraType,
    ...missionInstrumentSpecs.map((spec) => spec.extraType),
    ...sessionMicroInstruments.map((micro) => micro.extraType),
  ]);

  const deterministicGeneratedAt =
    input.generatedAt ||
    (planning.updatedAt instanceof Date
      ? planning.updatedAt.toISOString()
      : typeof planning.updatedAt === 'string' && planning.updatedAt
        ? planning.updatedAt
        : '1970-01-01T00:00:00.000Z');

  const plan: BlockEvaluationPlan = {
    version: 'diversified_v1',
    blockIndex: blueprint.blockIndex,
    sessionsPerBlock,
    distinctFamiliesCount: distinctFamilies.size,
    hasNonRubricNonChecklistInstrument: [blockSummativeSpec, ...missionInstrumentSpecs].some(
      (spec) => spec.extraType !== 'rubric' && spec.extraType !== 'checklist'
    ),
    blockSummative: blockSummativeSpec,
    missionInstruments: missionInstrumentSpecs,
    sessionMicroInstruments,
    generatedAt: deterministicGeneratedAt,
  };

  assertValidBlockEvaluationPlan(plan, sessionsPerBlock, missions.length);
  return plan;
}

/**
 * Audita los invariantes estructurales duros del plan de evaluación antes/después de los writers.
 */
export function assertValidBlockEvaluationPlan(
  plan: BlockEvaluationPlan,
  expectedSessions: number,
  expectedMissionsCount?: number
): void {
  if (!plan.blockSummative) {
    throw new EvaluationPlanInvariantError('Plan diversificado inválido: falta blockSummative.');
  }
  if (!Array.isArray(plan.missionInstruments) || plan.missionInstruments.length === 0) {
    throw new EvaluationPlanInvariantError('Plan diversificado inválido: missionInstruments vacío.');
  }
  if (expectedMissionsCount !== undefined && plan.missionInstruments.length !== expectedMissionsCount) {
    throw new EvaluationPlanInvariantError(
      `Plan diversificado inválido: ${plan.missionInstruments.length} instrumentos de misión vs ${expectedMissionsCount} misiones.`
    );
  }
  if (!Array.isArray(plan.sessionMicroInstruments) || plan.sessionMicroInstruments.length !== expectedSessions) {
    throw new EvaluationPlanInvariantError(
      `Plan diversificado inválido: se requieren ${expectedSessions} micro-instrumentos (encontrados: ${plan.sessionMicroInstruments?.length ?? 0}).`
    );
  }
  if (plan.distinctFamiliesCount < 3) {
    throw new EvaluationPlanInvariantError(
      `Diversidad insuficiente en el bloque: solo ${plan.distinctFamiliesCount} familia(s) distinta(s) (< 3).`
    );
  }
  if (!plan.hasNonRubricNonChecklistInstrument) {
    throw new EvaluationPlanInvariantError(
      'Monocultivo prohibido: el bloque debe incluir al menos 1 instrumento completo distinto de rúbrica y lista de cotejo.'
    );
  }

  for (const micro of plan.sessionMicroInstruments) {
    if (micro.estimatedMinutes < 5 || micro.estimatedMinutes > 10) {
      throw new EvaluationPlanInvariantError(
        `Micro-instrumento de Sesión ${micro.sessionNumber} fuera de rango temporal (${micro.estimatedMinutes} min, esperado 5..10).`
      );
    }
    if (!Array.isArray(micro.observableItems) || micro.observableItems.length < 3) {
      throw new EvaluationPlanInvariantError(
        `Micro-instrumento de Sesión ${micro.sessionNumber} tiene menos de 3 reactivos observables.`
      );
    }
  }
}
