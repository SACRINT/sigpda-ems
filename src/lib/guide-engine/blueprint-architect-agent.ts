/**
 * Blueprint Architect Agent
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Agente 2 del motor de Libros de Trabajo.
 * Analiza la dosificación de 12-18 sesiones del bloque desde sequenceJson
 * (o la genera automáticamente si no existe con session-progression-engine.ts),
 * y aplica el algoritmo determinista de clustering por phase y title para
 * estructurar el libro en 3 a 5 Misiones Didácticas completas.
 */

import { generateBlockSessions, generateCurricularBlockSessions, type DetailedSession } from '@/lib/session-progression-engine';
import { resolveCurricularBlocks } from '@/lib/curricular-blocks';
import type { KeyActivityPlan, Planning, SecuenciaSesion } from '@/types/planning';
import type { BlockProjectSlice, SessionProjectPiece } from '@/types/work-textbook';
import type { CurriculumContext } from './curriculum-context-agent';
import {
  ProjectBackboneIntegrityError,
  resolveStartSessionFromMissions,
  toLocalProjectPieceSessionNumber,
} from './project-backbone-integrity';
import { WORDS_PER_PAGE, computeMissionBudget, resolveSessionsPerBlock, resolveWeeklyHours } from './content-budget';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';

export interface PlannedMissionBlueprint {
  missionIndex: number;
  title: string;
  sessionNumbers: number[];
  sessionTopic: string;
  focus: string;
  missionType: 'foundation' | 'lab' | 'project' | 'evaluation' | 'synthesis';
  targetPages: number;
  targetWords: number;
}

export type MissionBlueprint = PlannedMissionBlueprint;

export interface BlockBlueprint {
  blockIndex: number;
  blockName: string;
  totalSessions: number;
  sessions: DetailedSession[];
  missions: PlannedMissionBlueprint[];
  projectBlueprint: {
    artifactName: string;
    targetPages: number;
    targetWords: number;
    targetSessions: number[];
  };
  evaluationBlueprint: {
    reuseExtras: boolean;
    targetPages: number;
    targetWords: number;
  };
  totalPlannedWords: number;
  totalPlannedPages: number;
}

/**
 * Adaptador de compatibilidad: Normaliza SecuenciaSesion a DetailedSession
 */
function normalizeToDetailedSession(
  s: SecuenciaSesion | DetailedSession,
  activityIndex: number,
  activityName: string
): DetailedSession {
  if ('focus' in s && 'phaseColor' in s) {
    return s as DetailedSession;
  }
  const sec = s as SecuenciaSesion;
  return {
    sessionNum: sec.sessionNum,
    totalSessions: sec.totalSessions,
    activityIndex,
    activityName,
    phase: sec.phase,
    phaseColor: {
      bg: sec.phase === 'Apertura' ? 'rgba(59, 130, 246, 0.15)' : sec.phase === 'Cierre' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
      text: sec.phase === 'Apertura' ? '#60a5fa' : sec.phase === 'Cierre' ? '#34d399' : '#fbbf24',
      border: sec.phase === 'Apertura' ? 'rgba(59, 130, 246, 0.35)' : sec.phase === 'Cierre' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(245, 158, 11, 0.35)',
    },
    title: sec.title,
    description: `[Docente]: ${sec.teachingActivity} | [Estudiantes]: ${sec.learningActivity}`,
    focus: sec.evidence ? `Evidencia: ${sec.evidence}` : sec.title,
    teachingActivity: sec.teachingActivity,
    learningActivity: sec.learningActivity,
    evidence: sec.evidence,
    evaluation: sec.evaluation,
  };
}

function isContiguousGroup(group: DetailedSession[]): boolean {
  if (group.length <= 1) return true;
  for (let i = 1; i < group.length; i++) {
    if (group[i].sessionNum !== group[i - 1].sessionNum + 1) {
      return false;
    }
  }
  return true;
}

function deduplicateSessions(sessions: DetailedSession[]): DetailedSession[] {
  const seen = new Set<number>();
  const unique: DetailedSession[] = [];
  for (const s of sessions) {
    if (!s || !Number.isInteger(s.sessionNum) || seen.has(s.sessionNum)) continue;
    seen.add(s.sessionNum);
    unique.push(s);
  }
  return unique.sort((a, b) => a.sessionNum - b.sessionNum);
}

/**
 * Agrupa sesiones en las 4 misiones oficiales del enfoque Puebla-Finlandia:
 * 1. Misión 1 (foundation): Apertura e intuición pedagógica
 * 2. Misión 2 (lab): Primera mitad de desarrollo y experimentación técnica
 * 3. Misión 3 (project): Segunda mitad de desarrollo y construcción del artefacto
 * 4. Misión 4 (evaluation): Cierre, demostración integral y evaluación formativa NEM
 *
 * Garantiza siempre una partición estrictamente disjunta cuando existen >= 4 sesiones
 * (sin solapar ni duplicar sessionNumbers entre misiones).
 */
function clusterSessionsIntoMissions(
  sessions: DetailedSession[],
  planning?: Planning
): PlannedMissionBlueprint[] {
  const uniqueSessions = deduplicateSessions(sessions);
  if (uniqueSessions.length === 0) return [];

  // Categorizar por fase didáctica oficial
  let apertura = uniqueSessions.filter((s) => s.phase === 'Apertura');
  let desarrollo = uniqueSessions.filter((s) => s.phase === 'Desarrollo');
  let cierre = uniqueSessions.filter((s) => s.phase === 'Cierre');

  // Si el bloque contiene múltiples actividades con sus propios ciclos (Apertura -> Desarrollo -> Cierre
  // repetidos por actividad) o una fase quedó vacía/insuficiente para 4 misiones disjuntas
  // (p. ej. todas las sesiones etiquetadas como Apertura o sin Cierre), usar partición contigua
  // estrictamente disjunta sobre uniqueSessions para nunca duplicar números de sesión.
  const total = uniqueSessions.length;
  const hasMultipleActivityCycles =
    !isContiguousGroup(apertura) ||
    !isContiguousGroup(desarrollo) ||
    !isContiguousGroup(cierre);
  const coversAllUniquely = apertura.length + desarrollo.length + cierre.length === total;
  const canSplitFourDisjoint =
    total >= 4
      ? apertura.length >= 1 && desarrollo.length >= 2 && cierre.length >= 1
      : apertura.length > 0 || desarrollo.length > 0 || cierre.length > 0;

  if (
    hasMultipleActivityCycles ||
    !coversAllUniquely ||
    (total >= 4 && !canSplitFourDisjoint) ||
    (apertura.length === 0 && desarrollo.length === 0 && cierre.length === 0)
  ) {
    if (total >= 4) {
      const rawAp = total >= 16 ? 3 : total >= 10 ? 2 : 1;
      const rawCi = total >= 16 ? 3 : total >= 10 ? 2 : 1;
      const apCount = total - rawAp - rawCi >= 2 ? rawAp : 1;
      const ciCount = total - apCount - rawCi >= 2 ? rawCi : 1;
      apertura = uniqueSessions.slice(0, apCount);
      desarrollo = uniqueSessions.slice(apCount, total - ciCount);
      cierre = uniqueSessions.slice(total - ciCount);
    } else {
      const apCount = Math.max(1, Math.round(total * 0.2));
      const ciCount = Math.max(1, Math.round(total * 0.2));
      apertura = uniqueSessions.slice(0, apCount);
      desarrollo = uniqueSessions.slice(apCount, Math.max(apCount, total - ciCount));
      cierre = uniqueSessions.slice(Math.max(apCount, total - ciCount));
    }
  } else if (total < 4) {
    if (apertura.length === 0 && desarrollo.length > 2) {
      apertura = [desarrollo.shift()!];
    }
    if (cierre.length === 0 && desarrollo.length > 2) {
      cierre = [desarrollo.pop()!];
    }
  }

  // Dividir la fase de Desarrollo equitativamente entre Laboratorio y Proyecto
  const midPoint = Math.ceil(desarrollo.length / 2);
  const labGroup = desarrollo.slice(0, midPoint);
  const projectGroup = desarrollo.slice(midPoint);

  // Asegurar que ningún grupo quede vacío incluso con bloques degenerados (< 4 sesiones)
  const finalLabGroup =
    labGroup.length > 0
      ? labGroup
      : apertura.length > 1
        ? [apertura[apertura.length - 1]]
        : uniqueSessions.slice(0, 1);
  const finalProjectGroup =
    projectGroup.length > 0
      ? projectGroup
      : cierre.length > 1
        ? [cierre[0]]
        : uniqueSessions.slice(-1);

  const mission1 = createMissionBlueprint(1, apertura.length > 0 ? apertura : uniqueSessions.slice(0, 1), 'foundation', planning);
  const mission2 = createMissionBlueprint(2, finalLabGroup, 'lab', planning);
  const mission3 = createMissionBlueprint(3, finalProjectGroup, 'project', planning);
  const mission4 = createMissionBlueprint(4, cierre.length > 0 ? cierre : uniqueSessions.slice(-1), 'evaluation', planning);

  return [mission1, mission2, mission3, mission4];
}

function createMissionBlueprint(
  index: number,
  sessionGroup: DetailedSession[],
  missionType: 'foundation' | 'lab' | 'project' | 'evaluation',
  planning?: Planning
): PlannedMissionBlueprint {
  const sessionNumbers = sessionGroup.map((s) => s.sessionNum);
  const mainTitle = sessionGroup[0]?.title || `Tema ${index}`;
  const discipline = getDisciplinaryAdapter(
    planning?.uacName,
    planning?.component,
    planning?.curriculumName
  );

  let titlePrefix = `Misión ${index}`;
  if (missionType === 'foundation') {
    titlePrefix = `Misión ${index}: Fundamentación y Activación`;
  } else if (missionType === 'lab') {
    titlePrefix = `Misión ${index}: Práctica y Aplicación (${discipline.displayName})`;
  } else if (missionType === 'project') {
    titlePrefix = `Misión ${index}: Proyecto Integrador`;
  } else if (missionType === 'evaluation') {
    titlePrefix = `Misión ${index}: Evaluación y Cierre`;
  }

  const title = `${titlePrefix} — ${mainTitle}`;
  const missionBudget = computeMissionBudget(sessionGroup.length);
  const pages = missionBudget.targetPages.ideal;
  const words = missionBudget.targetWords.ideal;

  return {
    missionIndex: index,
    title,
    sessionNumbers,
    sessionTopic: mainTitle,
    focus: sessionGroup.map((s) => s.title).join(' · '),
    missionType,
    targetPages: pages,
    targetWords: words,
  };
}

/**
 * Genera el Blueprint maestro para la redacción del Libro del Bloque
 */
export function buildBlockBlueprint(params: {
  blockIndex: number;
  blockName?: string;
  planning: Planning;
  curriculum: CurriculumContext;
  hasExistingExtras?: boolean;
}): BlockBlueprint {
  const { blockIndex, planning, curriculum, hasExistingExtras } = params;
  const blockName = params.blockName || `Bloque ${blockIndex + 1}`;

  // 1. Obtener las sesiones desde sequenceJson / sequence_json o autogenerarlas si no existen.
  //    Regla inmortal: solo se reutiliza sequence_json cuando coincide con las sesiones canónicas
  //    del bloque (6, 12, 18, 24 o 30 según carga semanal); nunca se heredan secuencias desbalanceadas.
  let sessions: DetailedSession[] = [];
  const legacyPlanning = planning as Planning & {
    sequence_json?: Planning['sequenceJson'];
    content_json?: Planning['contentJson'];
  };
  const sequenceData = planning.sequenceJson || legacyPlanning.sequence_json || {};
  const currentBlockSeq = sequenceData[blockIndex];
  const expectedBlockSessions =
    curriculum.budget?.sessionsPerBlock ||
    resolveSessionsPerBlock(resolveWeeklyHours(planning));

  const dedupedCandidate =
    currentBlockSeq && Array.isArray(currentBlockSeq.sessions) && currentBlockSeq.sessions.length > 0
      ? deduplicateSessions(
          currentBlockSeq.sessions.map((s: SecuenciaSesion | DetailedSession) =>
            normalizeToDetailedSession(s, blockIndex, blockName)
          )
        )
      : [];

  if (dedupedCandidate.length === expectedBlockSessions) {
    sessions = dedupedCandidate;
  } else {
    // Autogeneraci��n silenciosa en 5ms leyendo directamente los bloques curriculares
    const isLaboral = curriculum.subsystem === 'bt' || curriculum.component === 'laboral';
    const content = planning.contentJson || legacyPlanning.content_json;
    const curricularBlocks = resolveCurricularBlocks(content, planning);
    const targetBlock = curricularBlocks[blockIndex];

    if (targetBlock) {
      sessions = generateCurricularBlockSessions(targetBlock, isLaboral, null);
    } else {
      const realActivity = content?.sectionIV?.activities?.[blockIndex];
      const hours = realActivity?.hours || (curriculum.subsystem === 'bt' ? 18 : 12);
      const activityPlan: KeyActivityPlan = {
        name: realActivity?.name || blockName,
        hours,
        methodology: realActivity?.methodology || planning.metodologiaActiva || 'abp',
        apertura: realActivity?.apertura || { activities: 'Encuadre, saberes previos y problematización', processes: '', materials: '' },
        ejecucion: realActivity?.ejecucion || { activities: 'Indagación, práctica y resolución situada', processes: '', materials: '' },
        conclusion: realActivity?.conclusion || { activities: 'Síntesis, coevaluación y metacognición', processes: '', materials: '' },
        contenidoFormativo: realActivity?.contenidoFormativo,
        saberes: realActivity?.saberes,
      };
      const outcome = content?.sectionII?.learningOutcomes?.[blockIndex] || '';
      sessions = generateBlockSessions(activityPlan, blockIndex, hours, outcome, isLaboral);
    }
  }

  // 2. Agrupar sesiones en Misiones coherentes usando s.phase y s.title
  const missions = clusterSessionsIntoMissions(sessions, planning);

  // 3. Blueprint del Proyecto / Artefacto Real y Evaluación Formativa derivados directamente de las misiones
  const projectMission = missions.find((m) => m.missionType === 'project') || missions[2];
  const evalMission = missions.find((m) => m.missionType === 'evaluation') || missions[3];

  const projectPages = projectMission?.targetPages || (curriculum.budget ? curriculum.budget.missionBudgets.project.targetPages.ideal : 6);
  const projectWords = projectMission?.targetWords || (curriculum.budget ? curriculum.budget.missionBudgets.project.targetWords.ideal : projectPages * WORDS_PER_PAGE);

  const lastMissions = missions.filter((m) => m.missionType === 'project' || m.missionType === 'lab');
  const projectSessions = lastMissions.flatMap((m) => m.sessionNumbers).slice(-4);

  const evalPages = evalMission?.targetPages || (curriculum.budget ? curriculum.budget.missionBudgets.evaluation.targetPages.ideal : 4);
  const evalWords = evalMission?.targetWords || (curriculum.budget ? curriculum.budget.missionBudgets.evaluation.targetWords.ideal : evalPages * WORDS_PER_PAGE);

  // 4. El libro completo está compuesto por las 4 misiones curriculares sin doble conteo (única fuente de verdad)
  const totalPlannedWords = missions.reduce((acc, m) => acc + m.targetWords, 0);
  const totalPlannedPages = Math.round(totalPlannedWords / WORDS_PER_PAGE);

  return {
    blockIndex,
    blockName,
    totalSessions: sessions.length,
    sessions,
    missions,
    projectBlueprint: {
      artifactName: `Producto Integrador: Solución Aplicada para ${curriculum.paecConnection.projectName}`,
      targetPages: projectPages,
      targetWords: projectWords,
      targetSessions: projectSessions.length > 0 ? projectSessions : [sessions.length - 2, sessions.length - 1],
    },
    evaluationBlueprint: {
      reuseExtras: Boolean(hasExistingExtras),
      targetPages: evalPages,
      targetWords: evalWords,
    },
    totalPlannedWords,
    totalPlannedPages,
  };
}

/**
 * Asigna dinámicamente cada `SessionProjectPiece` del slice (PR 5.2) a su misión
 * verificando `mission.sessionNumbers.includes(piece.sessionNumber)` (cero rangos fijos).
 * Falla cerrado si alguna pieza queda huérfana o duplicada en múltiples misiones.
 */
export function assignProjectPiecesToMissions(
  missions: PlannedMissionBlueprint[],
  slice: BlockProjectSlice,
  options: { startSession?: number } = {}
): Map<number, SessionProjectPiece[]> {
  const result = new Map<number, SessionProjectPiece[]>();
  const startSession = resolveStartSessionFromMissions(
    missions,
    slice.sessionsPerBlock,
    options.startSession
  );
  const expectedLocalSet = new Set(slice.pieces.map((p) => p.sessionNumber));
  const localNumbersByMission = new Map<number, Set<number>>();

  for (const mission of missions) {
    result.set(mission.missionIndex, []);
    const localSet = new Set<number>();
    for (const rawNum of mission.sessionNumbers) {
      const localNum = toLocalProjectPieceSessionNumber(rawNum, startSession);
      if (!expectedLocalSet.has(localNum)) {
        throw new ProjectBackboneIntegrityError(
          `[BlueprintArchitect] Bloque ${slice.blockIndex}: misión ${mission.missionIndex} declara sesión extra S${rawNum} (local=${localNum}) fuera del slice (${slice.pieces.length} piezas).`,
          'PROJECT_BACKBONE_EXTRA_COVERED_SESSION'
        );
      }
      localSet.add(localNum);
    }
    localNumbersByMission.set(mission.missionIndex, localSet);
  }

  for (const piece of slice.pieces) {
    const owners = missions.filter((m) =>
      localNumbersByMission.get(m.missionIndex)?.has(piece.sessionNumber)
    );
    if (owners.length !== 1) {
      throw new ProjectBackboneIntegrityError(
        `[BlueprintArchitect] Bloque ${slice.blockIndex}: pieza S${piece.sessionNumber} tiene ${owners.length} misiones asignadas mediante sessionNumbers (debe ser exactamente 1).`,
        'PROJECT_BACKBONE_MISSION_ASSIGNMENT'
      );
    }
    const list = result.get(owners[0].missionIndex)!;
    list.push(piece);
  }

  for (const list of result.values()) {
    list.sort((a, b) => a.sessionNumber - b.sessionNumber);
  }
  return result;
}
