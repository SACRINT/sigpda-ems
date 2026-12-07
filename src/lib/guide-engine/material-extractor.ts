import type { ActiveWorkTextbook, BlockProjectSlice, MissionSection, SessionPlan } from '@/types/work-textbook';
import type { SecuenciaBloque } from '@/types/planning';
import {
  getTransientBlockProjectSlice,
  toLocalProjectPieceSessionNumber,
} from './project-backbone-integrity';
import {
  isStemSubject,
  isHumanitiesSubject,
  isTechnicalDrawingSubject,
  isLaboralSubject,
} from '@/lib/visual-engine/visual-dispatcher';
import { getRuntimePlatformName } from '@/lib/platform/platform-name-shared';
import { buildSessionMoments } from './pedagogical-moments';
import { auditPlanWorkbookCoherence, type CoherenceReport } from './plan-workbook-coherence';
import {
  parseMaterialTokens,
  parseMaterialTokensWithFallback,
  resolveMaterialTokensForMarkdown,
  stripMaterialTokens,
  type ResolvedMaterial,
} from '@/lib/materials/material-tokens';
import { autoTokenizeMaterials } from '@/lib/materials/auto-tokenize';
import { getMaterial, getMaterialImagePaths } from '@/lib/materials/materials-catalog';
import { normalizeUnicode } from '@/lib/utils/normalize';
import { normalizeBlockTitle } from '@/lib/document-branding';
import {
  dedupeMiddleDotSegments,
  diversifyLessonOpeningActivity,
  normalizeEditorialText,
  normalizeSessionDescriptorTense,
  repairExtraPedagogicalArtifacts,
} from '@/lib/editorial/text-normalization';
import { finalizeVisibleText } from '@/lib/editorial/pedagogical-text-fitter';
import {
  composeSessionHeading,
  sanitizeMissionFocus,
  sanitizeWorkbookTocTitle,
} from '@/lib/editorial/topic-title-resolver';

function formatExtractedBlockName(rawBlockName: string | undefined, blockNum: number): string {
  const normalized = normalizeBlockTitle(rawBlockName, blockNum);
  if (!normalized) return `Bloque ${blockNum}`;
  if (/^\(\s*Corte\s+\d+\s*\)$/i.test(normalized)) {
    return normalizeEditorialText(`Bloque ${blockNum} ${normalized}`);
  }
  return normalizeEditorialText(`Bloque ${blockNum}: ${normalized}`);
}

/**
 * Anclaje curricular oficial del bloque (MCC 2025, 1º-4º semestre).
 * Permite que el plan de clase muestre la Meta educativa, el Propósito Formativo
 * y el Contenido Formativo reales del programa de estudios, en lugar de una
 * paráfrasis derivada de la evidencia de sesión.
 */
export interface BlockCurricularAnchor {
  metaEducativa?: string;
  propositoFormativo?: string;
  contenidoFormativo?: string;
}

/**
 * Plan de Clase individual por sesión derivado determinísticamente del Libro de Bloque.
 * Cumple con la interfaz SesionClase de SEMS Puebla y MCCEMS 2026.
 */
export interface PlanDeClaseDerivado {
  numeroSesion: number;
  duracionMinutos: number;
  tituloSesion: string;
  propósitoOMeta: string;
  metaEducativa?: string;
  propositoFormativo?: string;
  contenidoFormativo?: string;
  transversalidad: string;
  apertura: {
    actividadDocente: string;
    actividadEstudiante: string;
    saberesPrevios: string;
    tiempoMinutos: number;
  };
  desarrollo: {
    actividadDocente: string;
    actividadEstudiante: string;
    metodologiaActiva: string;
    recursosDidacticos: string;
    tiempoMinutos: number;
  };
  cierre: {
    actividadDocente: string;
    actividadEstudiante: string;
    evaluacionFormativa: string;
    metacognicion: string;
    productoEsperado: string;
    tiempoMinutos: number;
  };
  instrumentoEvaluacion: string;
}

export class MissingWorkbookMissionsError extends Error {
  constructor(blockName?: string) {
    super(
      `[material-extractor] El bloque "${blockName || 'sin nombre'}" no tiene misiones reales. ` +
        'No se puede derivar un plan de clase sin contenido; regenere el bloque antes de extraer materiales.'
    );
    this.name = 'MissingWorkbookMissionsError';
  }
}

export interface ExtractedBlockMaterials {
  metadata: {
    extractedAt: string;
    blockIndex: number;
    blockName: string;
    totalPlanesClase: number;
    subjectName: string;
    schoolName: string;
    executionTimeMs: number;
  };
  planesDeClase: PlanDeClaseDerivado[];
  /** Auditoría de coherencia cruzada Plan de Clase ↔ Libro (H-324). */
  coherencia?: CoherenceReport;
  guiaDelBloque: string;
  solucionarioDocente: string;
  instrumentosEvaluacion: string;
  rubricaEvaluacion?: string;
  listaCotejo?: string;
  materialDidactico: string;
  fichasTrabajo: string;
  quiz: Array<{
    questionNumber: number;
    question: string;
    scenario: string;
    options?: string[];
    answerExplanation: string;
  }>;
}

/**
 * Calcula dinámicamente el total oficial de sesiones del bloque (12, 18 o 24)
 * respetando la carga horaria curricular de la UAC (36h -> 12/bloque, 54h -> 18/bloque, 72h -> 24/bloque)
 * y manteniendo retrocompatibilidad con mocks parciales de pruebas unitarias.
 */
export interface BlockSessionRange {
  targetSessions: number;
  startSession: number;
  endSession: number;
}

/**
 * Calcula dinámicamente el total oficial de sesiones del bloque (12, 18 o 24)
 * respetando la carga horaria curricular de la UAC (36h -> 12/bloque, 54h -> 18/bloque, 72h -> 24/bloque)
 * y manteniendo retrocompatibilidad con mocks parciales de pruebas unitarias.
 */
export function resolveTargetSessionsForWorkbook(
  workbook: ActiveWorkTextbook,
  blockSequence?: SecuenciaBloque | null
): number {
  if (Array.isArray(blockSequence?.sessions) && blockSequence.sessions.length >= 6) {
    const validSeqNums = blockSequence.sessions
      .map((s) => s?.sessionNum)
      .filter((n): n is number => Number.isInteger(n) && n >= 1);
    const uniqueSeqCount = new Set(validSeqNums).size;
    if (uniqueSeqCount >= 6) {
      return uniqueSeqCount;
    }
    return blockSequence.sessions.length;
  }
  if (blockSequence?.hours && blockSequence.hours >= 6) {
    return Math.round(blockSequence.hours);
  }
  if (
    typeof workbook.sessionsPerBlock === 'number' &&
    workbook.sessionsPerBlock >= 6 &&
    workbook.sessionsPerBlock <= 36
  ) {
    return Math.round(workbook.sessionsPerBlock);
  }
  const missions = workbook.missions || [];
  if (missions.length >= 1) {
    const validSessions = missions
      .flatMap((m) => (Array.isArray(m.coveredSessions) ? m.coveredSessions : []))
      .filter((s) => Number.isInteger(s) && s >= 1);
    if (validSessions.length > 0) {
      const minSession = Math.min(...validSessions);
      const maxSession = Math.max(...validSessions);
      if (minSession === 1) {
        if (maxSession >= 6 && maxSession <= 30) {
          return maxSession;
        }
      } else {
        // Bloques con numeración acumulada en el semestre (ej. 19..36, 37..54, 13..24, 25..48).
        const span = maxSession - minSession + 1;
        const uniqueCount = new Set(validSessions).size;
        const inferred = span >= uniqueCount && span <= 36 ? span : uniqueCount;
        if (inferred >= 6 && inferred <= 36) {
          return inferred;
        }
      }
    }
  }
  // Fallback histórico para workbooks legacy sin sessionsPerBlock ni secuencia.
  return 24;
}

/**
 * Resuelve el rango oficial de sesiones [startSession..endSession] del bloque.
 * Soporta tanto bloques locales (1..N en cada bloque) como bloques con numeración
 * semestral acumulada (ej. B1: 1..18, B2: 19..36, B3: 37..54).
 */
export function resolveBlockSessionRange(
  workbook: ActiveWorkTextbook,
  blockSequence?: SecuenciaBloque | null
): BlockSessionRange {
  const targetSessions = resolveTargetSessionsForWorkbook(workbook, blockSequence);
  const seqNums = Array.isArray(blockSequence?.sessions)
    ? Array.from(
        new Set(
          blockSequence.sessions
            .map((s) => s?.sessionNum)
            .filter((n): n is number => Number.isInteger(n) && n >= 1)
        )
      )
    : [];

  const missions = Array.isArray(workbook?.missions) ? workbook.missions : [];
  const declaredNums = missions
    .flatMap((m) => (Array.isArray(m.coveredSessions) ? m.coveredSessions : []))
    .filter((n): n is number => Number.isInteger(n) && n >= 1);
  const planNums = missions
    .flatMap((m) =>
      Array.isArray(m.sessionPlans) ? m.sessionPlans.map((sp) => sp.sessionNumber) : []
    )
    .filter((n): n is number => Number.isInteger(n) && n >= 1);
  const bookNums = declaredNums.length > 0 ? declaredNums : planNums;

  const rawBlockIdx =
    typeof blockSequence?.blockIndex === 'number'
      ? blockSequence.blockIndex
      : typeof workbook?.blockIndex === 'number'
        ? workbook.blockIndex
        : 0;

  let startSession = 1;
  if (seqNums.length === targetSessions) {
    const seqMin = Math.min(...seqNums);
    const seqMax = Math.max(...seqNums);
    const seqContiguous =
      seqMax - seqMin + 1 === targetSessions && new Set(seqNums).size === targetSessions;
    const bookStartsAtOne = bookNums.length > 0 && Math.min(...bookNums) === 1;
    if (seqContiguous && seqMin > 1 && !bookStartsAtOne) {
      startSession = seqMin;
    }
  }

  if (startSession === 1 && bookNums.length > 0) {
    const minBook = Math.min(...bookNums);
    const maxBook = Math.max(...bookNums);
    if (maxBook > targetSessions) {
      if (minBook > targetSessions) {
        if (rawBlockIdx > 0) {
          const alignedStart = rawBlockIdx * targetSessions + 1;
          if (minBook >= alignedStart && maxBook <= alignedStart + targetSessions - 1) {
            startSession = alignedStart;
          } else if (
            maxBook - minBook + 1 === targetSessions &&
            new Set(bookNums).size === targetSessions
          ) {
            startSession = minBook;
          } else {
            const inferredIdx = Math.floor((minBook - 1) / targetSessions);
            startSession = inferredIdx * targetSessions + 1;
          }
        } else {
          const inferredIdx = Math.floor((minBook - 1) / targetSessions);
          startSession = inferredIdx * targetSessions + 1;
        }
      } else if (
        rawBlockIdx > 0 &&
        minBook > 1 &&
        maxBook - minBook + 1 === targetSessions &&
        new Set(bookNums).size === targetSessions
      ) {
        startSession = minBook;
      }
    }
  }

  return {
    targetSessions,
    startSession,
    endSession: startSession + targetSessions - 1,
  };
}

/**
 * Función pura determinística que extrae los Planes de Clase del bloque (12, 18 o 24 según UAC), la Guía de Trabajo,
 * los Instrumentos de Evaluación y el Material Didáctico del Libro de Bloque (ActiveWorkTextbook).
 * Opcionalmente integra la secuencia didáctica guardada (SecuenciaBloque) para desacoplar
 * pedagógicamente cada una de las sesiones individuales y evitar clones homogéneos.
 *
 * Rendimiento: < 5 ms de ejecución en memoria.
 * Costo: 0 llamadas de red / 0 tokens de IA.
 */
export function extractMaterialsFromWorkbook(
  workbook: ActiveWorkTextbook,
  blockSequence?: SecuenciaBloque | null,
  curricularAnchor?: BlockCurricularAnchor | null,
  projectSlice?: BlockProjectSlice | null
): ExtractedBlockMaterials {
  const startTime = performance.now();
  const resolvedProjectSlice = projectSlice ?? getTransientBlockProjectSlice(workbook) ?? null;

  const missions = workbook.missions || [];
  if (missions.length === 0) {
    throw new MissingWorkbookMissionsError(workbook.blockName);
  }
  const planesDeClase: PlanDeClaseDerivado[] = [];

  // 1. Extraer o mapear las sesiones oficiales de clase a partir de las misiones y secuencia
  const { targetSessions: TARGET_SESSIONS, startSession, endSession } = resolveBlockSessionRange(
    workbook,
    blockSequence
  );

  if (missions.length > 0) {
    // Si las misiones tienen coveredSessions explícitas, mapearlas
    for (let mIdx = 0; mIdx < missions.length; mIdx++) {
      const mission = missions[mIdx];
      const sessions =
        Array.isArray(mission.coveredSessions) && mission.coveredSessions.length > 0
          ? mission.coveredSessions
          : [startSession + mIdx * 3, startSession + mIdx * 3 + 1, startSession + mIdx * 3 + 2];

      for (const sNum of sessions) {
        if (sNum >= startSession && sNum <= endSession) {
          planesDeClase.push(
            buildPlanDeClase(
              workbook,
              mission,
              sNum,
              blockSequence,
              curricularAnchor,
              resolvedProjectSlice,
              startSession
            )
          );
        }
      }
    }
  }

  // Si la cobertura de misiones es menor al total del bloque, se completan las
  // sesiones reutilizando misiones REALES de forma proporcional. Nunca se inventa
  // una misión de contingencia con texto genérico.
  if (planesDeClase.length < TARGET_SESSIONS) {
    const presentSessions = new Set(planesDeClase.map((p) => p.numeroSesion));
    for (let sNum = startSession; sNum <= endSession && planesDeClase.length < TARGET_SESSIONS; sNum++) {
      if (!presentSessions.has(sNum)) {
        const parentMission = missions[(sNum - startSession) % missions.length];
        planesDeClase.push(
          buildPlanDeClase(
            workbook,
            parentMission,
            sNum,
            blockSequence,
            curricularAnchor,
            resolvedProjectSlice,
            startSession
          )
        );
        presentSessions.add(sNum);
      }
    }
  }

  // Ordenar sesiones por número correlativo
  planesDeClase.sort((a, b) => a.numeroSesion - b.numeroSesion);

  // 2. Extraer Guía de Trabajo del Estudiante (Markdown operativo sin notas pedagógicas del docente)
  const guiaDelBloque = buildGuiaDelBloqueMarkdown(workbook);

  // 2.1 Extraer Solucionario y Guía de Mediación Docente (STEM determinístico, humanidades referencia)
  const solucionarioDocente = buildSolucionarioDocenteMarkdown(workbook);

  // 3. Extraer Instrumentos de Evaluación (Rúbricas analíticas oficiales de 4 niveles y listas de cotejo)
  const rubricaEvaluacion = buildRubricaEvaluacionMarkdown(workbook);
  const listaCotejo = buildListaCotejoMarkdown(workbook);
  const instrumentosEvaluacion = buildInstrumentosEvaluacionMarkdown(workbook);

  // 4. Extraer Material Didáctico (Insumos, reactivos, herramientas y equipo por sesión)
  const sharedSessionMaterials = buildSessionMaterialIndex(workbook, planesDeClase);
  const materialDidactico = buildMaterialDidacticoMarkdown(workbook, planesDeClase, sharedSessionMaterials);
  const fichasTrabajo = buildFichasTrabajoMarkdown(workbook, planesDeClase, sharedSessionMaterials);

  // 5. Extraer Quiz de Pensamiento Crítico
  const quiz = (workbook.evaluationSection?.criticalThinkingQuiz || []).map((q, idx) => ({
    questionNumber: q.questionNumber || idx + 1,
    question: q.question,
    scenario: q.scenario,
    options: q.options,
    answerExplanation: q.answerExplanation,
  }));

  const endTime = performance.now();
  const executionTimeMs = Math.round((endTime - startTime) * 100) / 100;
  const blockNum = (workbook.blockIndex ?? 0) + 1;

  return {
    metadata: {
      extractedAt: new Date().toISOString(),
      blockIndex: blockNum,
      blockName: formatExtractedBlockName(workbook.blockName, blockNum),
      totalPlanesClase: planesDeClase.length,
      subjectName: workbook.coverData?.subjectName || '',
      schoolName: workbook.coverData?.schoolName || '',
      executionTimeMs,
    },
    planesDeClase,
    coherencia: auditPlanWorkbookCoherence(workbook, planesDeClase, {
      expectedSessions: TARGET_SESSIONS,
      startSession,
    }),
    guiaDelBloque,
    solucionarioDocente,
    instrumentosEvaluacion,
    rubricaEvaluacion,
    listaCotejo,
    materialDidactico,
    fichasTrabajo,
    quiz,
  };
}

// ─── Helpers de Construcción Determinística ──────────────────────────────────

function buildPlanDeClase(
  workbook: ActiveWorkTextbook,
  mission: MissionSection,
  sessionNum: number,
  blockSequence?: SecuenciaBloque | null,
  curricularAnchor?: BlockCurricularAnchor | null,
  projectSlice?: BlockProjectSlice | null,
  blockStartSession?: number
): PlanDeClaseDerivado {
  const paecText = workbook.coverData?.paecProjectName
    ? `Vinculación PAEC: ${workbook.coverData.paecProjectName}. Impacto escolar y comunitario.`
    : `Transversalidad comunitaria vinculada a "${mission.sessionTopic || mission.title}".`;

  // Buscar si la sesión específica está modelada en la secuencia didáctica guardada (SecuenciaBloque)
  const sessionFromSeq = blockSequence?.sessions?.find((s) => s.sessionNum === sessionNum);
  const rawMissionTopic = (mission.sessionTopic || mission.title || '').replace(/^Sesi[oó]n\s*\d+\s*[:.\-–—]\s*/i, '');
  const missionTopicLabel = normalizeSessionDescriptorTense(
    finalizeVisibleText(
      sanitizeWorkbookTocTitle(rawMissionTopic, mission.title),
      { fallback: 'el tema de la misión', ensurePeriod: false }
    )
  );

  // Momentos base diferenciados por rol de sesión (H-323): introducción / práctica / consolidación
  const moments = buildSessionMoments(mission, sessionNum);
  const aperturaDocenteBase = moments.apertura.docente;
  const aperturaEstudianteBase = moments.apertura.estudiante;
  const saberes = moments.apertura.saberesPrevios;
  const desarrolloDocenteBase = moments.desarrollo.docente;
  const desarrolloEstudianteBase = moments.desarrollo.estudiante;
  const cierreDocenteBase = moments.cierre.docente;
  const cierreEstudianteBase = moments.cierre.estudiante;

  // Desacoplamiento pedagógico por fase si existe sesión en la secuencia
  let aperturaDocente = aperturaDocenteBase;
  let aperturaEstudiante = aperturaEstudianteBase;
  let desarrolloDocente = desarrolloDocenteBase;
  let desarrolloEstudiante = desarrolloEstudianteBase;
  let cierreDocente = cierreDocenteBase;
  let cierreEstudiante = cierreEstudianteBase;
  let tiempoApertura = moments.tiempos.apertura;
  let tiempoDesarrollo = moments.tiempos.desarrollo;
  let tiempoCierre = moments.tiempos.cierre;

  if (sessionFromSeq) {
    if (sessionFromSeq.phase === 'Apertura') {
      tiempoApertura = 15;
      tiempoDesarrollo = 25;
      tiempoCierre = 10;
      aperturaDocente = sessionFromSeq.teachingActivity || aperturaDocenteBase;
      aperturaEstudiante = sessionFromSeq.learningActivity || aperturaEstudianteBase;
      if (mission.iDoSection?.stepByStepDemo) {
        const demoClean = mission.iDoSection.stepByStepDemo.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
        const sentenceMatch = demoClean.match(/^([^.!?]+[.!?])/);
        const demoText = sentenceMatch && sentenceMatch[1].length >= 25 ? sentenceMatch[1].trim() : demoClean.slice(0, 180).replace(/\s+[^\s]*$/, '');
        desarrolloDocente = `Modelado introductorio: ${demoText}`;
      }
      if (mission.weDoSection?.guidedPractice) {
        const practiceClean = mission.weDoSection.guidedPractice.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
        const sentenceMatch = practiceClean.match(/^([^.!?]+[.!?])/);
        const practiceText = sentenceMatch && sentenceMatch[1].length >= 25 ? sentenceMatch[1].trim() : practiceClean.slice(0, 140).replace(/\s+[^\s]*$/, '');
        desarrolloEstudiante = `Exploración inicial grupal: ${practiceText}`;
      }
    } else if (sessionFromSeq.phase === 'Cierre') {
      tiempoApertura = 10;
      tiempoDesarrollo = 25;
      tiempoCierre = 15;
      aperturaDocente = `Encuadre de entrega y socialización: Revisión de rúbrica para ${sessionFromSeq.title}.`;
      aperturaEstudiante = `Verificar criterios de calidad en bitácora y preparar producto de sesión.`;
      desarrolloDocente = sessionFromSeq.teachingActivity || desarrolloDocenteBase;
      desarrolloEstudiante = sessionFromSeq.learningActivity || desarrolloEstudianteBase;
      cierreDocente = `Moderación de coevaluación y síntesis de cierre para ${sessionFromSeq.title}.`;
      cierreEstudiante = `Presentación de evidencias, coevaluación y autoevaluación formativa.`;
    } else {
      // Desarrollo
      tiempoApertura = 10;
      tiempoDesarrollo = 30;
      tiempoCierre = 10;
      aperturaDocente = `Activación focalizada: Conectar sesión anterior con el reto "${sessionFromSeq.title}".`;
      aperturaEstudiante = diversifyLessonOpeningActivity(sessionNum, missionTopicLabel);
      desarrolloDocente = sessionFromSeq.teachingActivity || desarrolloDocenteBase;
      desarrolloEstudiante = sessionFromSeq.learningActivity || desarrolloEstudianteBase;
      const cleanSeqEval = sessionFromSeq.evaluation
        ? sessionFromSeq.evaluation.replace(/\s*·\s*Sesi[oó]n\s*\d+\s*[:.\-–—].*$/i, '').trim()
        : '';
      cierreDocente = cleanSeqEval
        ? `Monitoreo del avance: ${cleanSeqEval} · Sesión ${sessionNum}.`
        : cierreDocenteBase;
      cierreEstudiante = sessionFromSeq.evidence
        ? `Registro de avance sobre "${sessionFromSeq.evidence}" y revisión de dudas críticas.`
        : cierreEstudianteBase;
    }
  }

  // Paridad plan de clase ↔ libro: si la sesión tiene sessionPlan, la actividad del
  // estudiante refleja lo que realmente hará en el libro (teoría, ejemplo, práctica) e
  // incluye LOS MISMOS enunciados con sus pistas (1:1 con el libro del estudiante y
  // con el solucionario docente — Fase B de alineación).
  const bookPlan = mission.sessionPlans?.find((p) => p.sessionNumber === sessionNum);
  if (bookPlan) {
    const cleanObjetivo = normalizeSessionDescriptorTense(
      finalizeVisibleText(
        composeSessionHeading({ number: sessionNum, objective: bookPlan.objetivo }).replace(
          new RegExp(`^Sesi[oó]n\\s*${sessionNum}\\s*:\\s*`, 'i'),
          ''
        ),
        { fallback: missionTopicLabel, ensurePeriod: false }
      )
    );
    const ejercicios = bookPlan.practica
      .map((pr, i) => {
        const cleanStmt = pr.enunciado.replace(/^Ejercicio\s*\d+\s*:\s*/i, '').replace(/^Ejercicio\s*\d+\.\s+/i, '').trim();
        return `${i + 1}. ${cleanStmt}${pr.pista ? ` Pista: ${pr.pista}` : ''}`;
      })
      .join('\n');
    const bookAct =
      `Libro del estudiante: estudia "${cleanObjetivo}" — lee la teoría y el ejemplo resuelto, ` +
      `resuelve ${bookPlan.practica.length} ejercicio(s) de práctica con pistas y registra tu evidencia.` +
      (ejercicios ? `\n${ejercicios}` : '');
    desarrolloEstudiante = sessionFromSeq?.learningActivity
      ? `${desarrolloEstudiante} ${bookAct}`
      : bookAct;
  }

  // Título pedagógico desacoplado e idempotente (sin duplicar "Sesión N:" ni futuro en 2a persona)
  const rawTitle = normalizeSessionDescriptorTense(
    sanitizeWorkbookTocTitle(
      sessionFromSeq?.title || mission.title || 'Misión de Aprendizaje',
      mission.sessionTopic
    )
  );
  const tituloSesion = composeSessionHeading({
    number: sessionNum,
    objective: rawTitle,
    fallback: missionTopicLabel,
  });

  const propósitoOMeta = sessionFromSeq?.evidence
    ? `Consolidar: ${sessionFromSeq.evidence} (${sessionFromSeq.phase || 'Formativa'})`
    : moments.proposito;

  const metaEducativa = curricularAnchor?.metaEducativa?.trim() || '';
  const propositoFormativo = curricularAnchor?.propositoFormativo?.trim() || '';
  const contenidoFormativo = curricularAnchor?.contenidoFormativo?.trim() || '';

  const transversalidad = sessionFromSeq?.utilidadReal
    ? `${paecText} Aplicación en contexto real: ${sessionFromSeq.utilidadReal}.`
    : paecText;

  const metodologiaActiva = sessionFromSeq?.procesoPensamiento
    ? `Aprendizaje Activo focalizado en ${sessionFromSeq.procesoPensamiento} y Modelado Cognitivo (I Do - We Do - You Do)`
    : `Modelado Cognitivo (I Do - We Do - You Do) aplicado a "${missionTopicLabel}"`;

  const recursosDidacticos = sessionFromSeq?.garantiaDualOffline
    ? `Cuaderno de Trabajo Activo, bitácora de trabajo. Estrategia dual sin conectividad: ${autoTokenizeMaterials(sessionFromSeq.garantiaDualOffline)}`
    : autoTokenizeMaterials(
        `Cuaderno de Trabajo Activo y bitácora para "${missionTopicLabel}".`
      );

  const productoEsperado = sessionFromSeq?.evidence
    ? sessionFromSeq.evidence
    : `Evidencia práctica documentada de la Misión ${mission.missionIndex} (Sesión ${sessionNum})`;

  const evaluacionFormativa =
    sessionFromSeq?.evaluation ||
    mission.formativeCheckpoint?.question ||
    `Checkpoint de comprensión sobre "${missionTopicLabel}"`;
  const metacognicion =
    mission.formativeCheckpoint?.reflectionPrompts?.join(' ') ||
    `Reflexión sobre el proceso de aprendizaje de "${missionTopicLabel}".`;

  const resolvedStartSession =
    blockStartSession ?? resolveBlockSessionRange(workbook, blockSequence).startSession;
  const localSessionNum = toLocalProjectPieceSessionNumber(sessionNum, resolvedStartSession);
  const diversifiedMicro =
    workbook.evaluationSection?.diversifiedPlan?.sessionMicroInstruments?.find(
      (item) => item.sessionNumber === sessionNum
    ) ??
    (localSessionNum !== sessionNum
      ? workbook.evaluationSection?.diversifiedPlan?.sessionMicroInstruments?.find(
          (item) => item.sessionNumber === localSessionNum
        )
      : undefined);
  const projectPiece = (projectSlice ?? getTransientBlockProjectSlice(workbook))?.pieces.find(
    (piece) => piece.sessionNumber === localSessionNum
  );
  if (projectPiece) {
    aperturaEstudiante = `${aperturaEstudiante} Retomar pieza previa de proyecto: ${projectPiece.previousSessionInput}.`.trim();
    desarrolloEstudiante = `${desarrolloEstudiante} Avance de pieza (${projectPiece.dailyAdvance}) -> Entregable: ${projectPiece.productDeliverable}.`.trim();
    cierreEstudiante = `${cierreEstudiante} Aporte al artefacto del bloque: ${projectPiece.finalArtifactContribution}.`.trim();
  }
  const resolvedInstrumentoEvaluacion = diversifiedMicro
    ? `${diversifiedMicro.instrumentName} (${diversifiedMicro.moment} · ${diversifiedMicro.agent}, ${diversifiedMicro.estimatedMinutes} min) · Evidencia: ${diversifiedMicro.evidenceTarget}${projectPiece ? ` · Criterio pieza: ${projectPiece.achievementCriterion}` : ''} · Sesión ${sessionNum}`
    : projectPiece && projectPiece.closingInstrumentId
      ? `Rúbrica de Desempeño y Lista de Cotejo (${projectPiece.closingInstrumentId}) · Criterio: ${projectPiece.achievementCriterion} · Sesión ${sessionNum}`
      : sessionFromSeq?.evaluation
        ? `${sessionFromSeq.evaluation.replace(/\s*·\s*Sesi[oó]n\s*\d+\s*[:.\-–—].*$/i, '').trim()} · Sesión ${sessionNum}`
        : `Rúbrica de Desempeño y Lista de Cotejo · ${missionTopicLabel} · Sesión ${sessionNum}`;

  return {
    numeroSesion: sessionNum,
    duracionMinutos: 50,
    tituloSesion,
    propósitoOMeta,
    metaEducativa,
    propositoFormativo,
    contenidoFormativo,
    transversalidad,
    apertura: {
      actividadDocente: aperturaDocente,
      actividadEstudiante: aperturaEstudiante,
      saberesPrevios: saberes,
      tiempoMinutos: tiempoApertura,
    },
    desarrollo: {
      actividadDocente: desarrolloDocente,
      actividadEstudiante: desarrolloEstudiante,
      metodologiaActiva,
      recursosDidacticos,
      tiempoMinutos: tiempoDesarrollo,
    },
    cierre: {
      actividadDocente: cierreDocente,
      actividadEstudiante: cierreEstudiante,
      evaluacionFormativa,
      metacognicion,
      productoEsperado,
      tiempoMinutos: tiempoCierre,
    },
    instrumentoEvaluacion: resolvedInstrumentoEvaluacion,
  };
}

function buildGuiaDelBloqueMarkdown(workbook: ActiveWorkTextbook): string {
  const parts: string[] = [];
  const cover = (workbook.coverData || {}) as Record<string, unknown>;
  const blockNum = (workbook.blockIndex ?? 0) + 1;

  parts.push(`# GUÍA DE TRABAJO DEL ESTUDIANTE · BLOQUE ${blockNum}`);
  parts.push(`**Asignatura / UAC:** ${(cover.subjectName as string) || ''}`);
  parts.push(`**Plantel:** ${(cover.schoolName as string) || ''} | **Semestre:** ${(cover.semester as number | string) || 1}°`);
  if (cover.paecProjectName) parts.push(`**Proyecto PAEC:** ${cover.paecProjectName as string}`);
  parts.push('\n---\n');

  parts.push('## INSTRUCCIONES GENERALES');
  parts.push('Esta guía contiene las misiones prácticas, ejercicios escalonados y retos de aplicación que deberás resolver a lo largo del bloque formativo.\n');

  for (const mission of workbook.missions || []) {
    parts.push(`### MISIÓN ${mission.missionIndex}: ${stripLeadingMissionLabel(mission.title).toUpperCase()}`);
    parts.push(`*Tópico central:* ${mission.sessionTopic}`);
    parts.push(`\n**1. Situación Detonadora:**\n${mission.phenomenonHook?.story || ''}`);
    parts.push(`\n> **Pregunta Clave:** ${mission.phenomenonHook?.detonatingQuestion || ''}\n`);

    if (mission.conceptZero?.coreExplanation) {
      parts.push(`**2. Fundamento Esencial:**\n${mission.conceptZero.coreExplanation}\n`);
    }

    if (mission.weDoSection?.guidedPractice) {
      parts.push(`**3. Práctica Guiada (En Equipo):**\n${mission.weDoSection.guidedPractice}\n`);
    }

    if (mission.youDoSection?.autonomousChallenge) {
      parts.push(`**4. Reto Autónomo (Individual):**\n${mission.youDoSection.autonomousChallenge}\n`);
    }

    if (mission.troubleshooting && mission.troubleshooting.length > 0) {
      parts.push('**5. Guía de Solución de Errores Comunes:**');
      for (const t of mission.troubleshooting) {
        parts.push(`- **Síntoma:** ${t.symptom}`);
        parts.push(`  - *Causa:* ${t.rootCause || t.cause || ''}`);
        parts.push(`  - *Solución:* ${Array.isArray(t.solutionSteps) ? t.solutionSteps.join('; ') : t.solution || ''}`);
      }
      parts.push('');
    }

    parts.push('---\n');
  }

  // Proyecto Integrador de Bloque
  if (workbook.projectSection) {
    const p = workbook.projectSection;
    parts.push(`## PROYECTO INTEGRADOR: ${p.artifactName.toUpperCase()}`);
    parts.push(`**Utilidad Comunitaria:** ${p.communityUtility}\n`);

    if (p.learningObjectives && p.learningObjectives.length > 0) {
      parts.push('### Objetivos Formativos:');
      for (const obj of p.learningObjectives) {
        parts.push(`- ${obj}`);
      }
      parts.push('');
    }

    if (p.requiredMaterials && p.requiredMaterials.length > 0) {
      parts.push('### Materiales e Insumos:');
      for (const mat of p.requiredMaterials) {
        parts.push(`- [ ] ${resolveMaterialTokensForMarkdown(mat)}`);
      }
      parts.push('');
    }

    if (p.executionSteps && p.executionSteps.length > 0) {
      parts.push('### Secuencia de Construcción:');
      for (const step of p.executionSteps) {
        parts.push(`- ${step}`);
      }
      parts.push('');
    }

    if (p.phases && p.phases.length > 0) {
      parts.push('### Fases de Ejecución:');
      for (const ph of p.phases) {
        parts.push(`- **Fase ${ph.phaseNum}: ${ph.title}** (${ph.allocatedHours} hrs): ${ph.instructions}`);
      }
      parts.push('');
    }

    if (p.deliveryCriteria && p.deliveryCriteria.length > 0) {
      parts.push('### Criterios de Entrega:');
      for (const crit of p.deliveryCriteria) {
        parts.push(`- ${crit}`);
      }
      parts.push('');
    }
  }

  // Evaluación Escalonada por Niveles
  if (workbook.evaluationSection?.tieredExercises && workbook.evaluationSection.tieredExercises.length > 0) {
    parts.push('## EVALUACIÓN FORMATIVA ESCALONADA POR NIVELES\n');
    for (const tier of workbook.evaluationSection.tieredExercises) {
      parts.push(`### ${tier.levelName.toUpperCase()}`);
      if (tier.description) parts.push(`*${tier.description}*\n`);
      for (const ex of tier.exercises) {
        parts.push(`**Ejercicio ${ex.number}:** ${ex.statement}`);
        if (ex.contextOrData) parts.push(`- *Datos/Contexto:* ${ex.contextOrData}`);
        if (ex.hint) parts.push(`- *Pista:* ${ex.hint}`);
        parts.push(`- *Criterio esperado:* ${ex.expectedOutputOrCriteria}\n`);
      }
    }
  }

  return parts.join('\n');
}

function buildSolucionarioDocenteMarkdown(workbook: ActiveWorkTextbook): string {
  const parts: string[] = [];
  const cover = (workbook.coverData || {}) as Record<string, unknown>;
  const subjectName = (cover.subjectName as string) || '';
  const blockNum = (workbook.blockIndex ?? 0) + 1;
  const isStem = isStemSubject(subjectName);
  const isHumanities = isHumanitiesSubject(subjectName);

  parts.push(`# SOLUCIONARIO Y GUÍA DE MEDIACIÓN PEDAGÓGICA (USO EXCLUSIVO DOCENTE) · BLOQUE ${blockNum}`);
  parts.push(`**Asignatura / UAC:** ${subjectName} (${isStem ? 'Área STEM / Ciencias Exactas' : isHumanities ? 'Área Humanidades / Ciencias Sociales' : 'Formación Fundamental'})`);
  parts.push(`**Plantel:** ${(cover.schoolName as string) || ''} | **Semestre:** ${(cover.semester as number | string) || 1}°`);
  if (cover.paecProjectName) parts.push(`**Proyecto Comunitario (PAEC):** ${cover.paecProjectName}`);
  const totalSessions = resolveTargetSessionsForWorkbook(workbook);
  parts.push('\n> **DOCUMENTO CONFIDENCIAL DE USO EXCLUSIVO PARA EL DOCENTE**');
  parts.push(`> Contiene resoluciones modelo, claves de respuesta esperadas, criterios de mediación dialéctica y pautas de retroalimentación formativa para la conducción de las ${totalSessions} sesiones de clase.\n`);
  parts.push('---\n');

  parts.push('## 1. RESOLUCIÓN DETALLADA Y GUÍA DE MEDIACIÓN POR MISIÓN\n');

  let isFirstMission = true;
  for (const mission of workbook.missions || []) {
    if (!isFirstMission) parts.push('<!-- pagebreak -->');
    isFirstMission = false;
    const sStart = mission.coveredSessions?.[0] ?? (mission.missionIndex * 3 - 2);
    const sEnd = mission.coveredSessions?.[mission.coveredSessions.length - 1] ?? (mission.missionIndex * 3);
    const cleanMissionHead = finalizeVisibleText(
      sanitizeWorkbookTocTitle(stripLeadingMissionLabel(mission.title), mission.sessionTopic),
      { fallback: `Misión ${mission.missionIndex}`, ensurePeriod: false }
    );
    const cleanTopic = finalizeVisibleText(
      sanitizeWorkbookTocTitle(mission.sessionTopic || mission.title, mission.title),
      { fallback: cleanMissionHead, ensurePeriod: false }
    );
    const cleanFocus = sanitizeMissionFocus(mission.sessionFocus, 'Desarrollo de competencias situadas');
    parts.push(`### MISIÓN ${mission.missionIndex}: ${cleanMissionHead.toUpperCase()} (Sesiones ${sStart} a ${sEnd})`);
    parts.push(`*Foco instruccional:* ${cleanTopic} — ${cleanFocus}\n`);

    // A. Activación y preguntas detonadoras
    if (mission.phenomenonHook?.detonatingQuestion) {
      parts.push(`#### A. Mediación de Saberes Previos (Apertura)`);
      parts.push(`- **Pregunta Detonadora:** "${mission.phenomenonHook.detonatingQuestion}"`);
      parts.push(`- **Respuesta / Reflexión Esperada:** El estudiantado debe identificar la problemática real vinculada a su contexto. El docente debe validar hipótesis intuitivas y orientar hacia el concepto clave (${mission.conceptZero?.physicalAnalogy || 'conexión intuitiva'}) sin descalificar respuestas iniciales.`);
      parts.push('');
    }

    // B. Ejemplos resueltos y modelado
    if (mission.conceptZero?.solvedExample) {
      const ex = mission.conceptZero.solvedExample;
      parts.push(`#### B. Clave de Resolución del Ejemplo Modelo (Yo Hago)`);
      parts.push(`- **Planteamiento del Problema:** ${ex.problemStatement}`);
      parts.push(`- **Procedimiento Paso a Paso:**`);
      for (let sIdx = 0; sIdx < ex.solutionSteps.length; sIdx++) {
        parts.push(`  ${sIdx + 1}. ${ex.solutionSteps[sIdx]}`);
      }
      parts.push(`- **Interpretación / Resultado Oficial:** ${ex.interpretation}`);
      parts.push('');
    } else if (mission.iDoSection?.stepByStepDemo) {
      parts.push(`#### B. Pauta de Demostración Docente (Yo Hago)`);
      parts.push(`- **Procedimiento Demostrativo Guiado:** ${mission.iDoSection.stepByStepDemo}`);
      parts.push('');
    }

    // C. Paridad 1:1 con el libro del estudiante: cada sesión con sessionPlans
    //    aporta EXACTAMENTE los ejercicios impresos en su bloque "Practica".
    const sessionPlans = (mission.sessionPlans ?? [])
      .slice()
      .sort((a, b) => a.sessionNumber - b.sessionNumber);
    if (sessionPlans.length > 0) {
      for (const plan of sessionPlans) {
        parts.push(`#### ${composeSessionHeading({ number: plan.sessionNumber, objective: normalizeSessionDescriptorTense(plan.objetivo) })}`);
        plan.practica.forEach((item, idx) => {
          const cleanStmt = item.enunciado.replace(/^Ejercicio\s*\d+\s*:\s*/i, '').replace(/^Ejercicio\s*\d+\.\s+/i, '').trim();
          parts.push(`**Ejercicio ${idx + 1}:** ${cleanStmt}`);
          if (item.pista) parts.push(`   - *Pista (visible en el libro):* ${item.pista}`);
          if (item.solucion && item.solucion.length > 0) {
            parts.push(`   - *Solución modelo (solo docente):*`);
            item.solucion.forEach((step, sIdx) => {
              const trimmed = step.trim();
              if (/^(?:Paso\s*\d+\s*[:.\-–]|(?:Respuesta|Conclusi[oó]n|Interpretaci[oó]n|Resultado)(?:\s+final)?\s*:)/i.test(trimmed)) {
                parts.push(`     ${trimmed}`);
              } else {
                parts.push(`     ${sIdx + 1}. ${trimmed.replace(/^\d+\.\s+/, '')}`);
              }
            });
          } else {
            parts.push(`   - *Solución modelo:* modelar en el pizarrón siguiendo el ejemplo resuelto de la sesión y validar el procedimiento con el grupo.`);
          }
        });
        parts.push('');
      }
    }

    // C. Práctica guiada y reto autónomo (STEM vs Humanidades)
    parts.push(`#### C. Criterios de Acreditación y Solución del Reto ("Hacemos" y "Tú Haces")`);
    if (mission.weDoSection?.guidedPractice) {
      parts.push(`- **Práctica Guiada (En Equipo):** ${mission.weDoSection.guidedPractice}`);
    }
    if (mission.youDoSection?.autonomousChallenge) {
      parts.push(`- **Reto Autónomo (Individual):** ${mission.youDoSection.autonomousChallenge}`);
      if (isStem) {
        parts.push(`- **Pauta de Resolución STEM:** Verificar el planteamiento de datos o variables, la aplicación estricta del algoritmo o modelo matemático, el manejo de unidades dimensionales o sintaxis técnica, y la exactitud del resultado final.`);
      } else {
        parts.push(`- **Pauta de Evaluación Argumentativa / Humanística:** Evaluar la postura crítica del estudiante, la solidez de sus premisas dialécticas, la contextualización comunitaria y la coherencia discursiva según los descriptores del MCCEMS.`);
      }
    }
    parts.push('');

    // D. Matriz de Prevención de Errores
    if (mission.conceptZero?.contrastTable && mission.conceptZero.contrastTable.length > 0) {
      parts.push(`#### D. Tabla de Contraste y Corrección de Errores Comunes`);
      parts.push('| Concepto Riguroso | Idea Errónea Frecuente | Intervención Docente Sugerida |');
      parts.push('|---|---|---|');
      for (const ct of mission.conceptZero.contrastTable) {
        parts.push(`| ${ct.correctConcept.replace(/\|/g, '/')} | ${ct.commonMisconception.replace(/\|/g, '/')} | ${ct.reasoning.replace(/\|/g, '/')} |`);
      }
      parts.push('');
    } else if (mission.troubleshooting && mission.troubleshooting.length > 0) {
      parts.push(`#### D. Guía de Intervención ante Errores Operativos (Troubleshooting)`);
      for (const t of mission.troubleshooting) {
        parts.push(`- **Síntoma Detectado:** ${t.symptom}`);
        parts.push(`  - *Causa Raíz:* ${t.rootCause || t.cause || 'Desajuste procedimental'}`);
        parts.push(`  - *Solución Recomendada:* ${Array.isArray(t.solutionSteps) ? t.solutionSteps.join('; ') : t.solution || 'Revisar modelado paso a paso'}`);
      }
      parts.push('');
    }

    // E. Checkpoint formativo de salida
    if (mission.formativeCheckpoint) {
      const fc = mission.formativeCheckpoint;
      parts.push(`#### E. Checkpoint Formativo y Metacognición (Cierre)`);
      parts.push(`- **Pregunta de Verificación Rápida:** "${fc.question}"`);
      if (fc.criteriaChecklist && fc.criteriaChecklist.length > 0) {
        parts.push(`- **Criterios de Aprobación Inmediata:**`);
        for (const c of fc.criteriaChecklist) {
          parts.push(`  - [x] ${c}`);
        }
      }
      if (fc.reflectionPrompts && fc.reflectionPrompts.length > 0) {
        parts.push(`- **Guía de Reflexión Metacognitiva:** Guiar al estudiante con las siguientes interrogantes: ${fc.reflectionPrompts.join('; ')}.`);
      }
      parts.push('');
    }

    parts.push('---\n');
  }

  // 2. Evaluación Escalonada por Niveles
  if (workbook.evaluationSection?.tieredExercises && workbook.evaluationSection.tieredExercises.length > 0) {
    parts.push('## 2. SOLUCIONARIO DE LA EVALUACIÓN ESCALONADA POR NIVELES\n');
    for (const tier of workbook.evaluationSection.tieredExercises) {
      parts.push(`### ${tier.levelName.toUpperCase()}`);
      if (tier.description) parts.push(`*${tier.description}*\n`);
      for (const ex of tier.exercises) {
        parts.push(`**Ejercicio ${ex.number}:** ${ex.statement}`);
        if (ex.contextOrData) parts.push(`- *Datos/Variables:* ${ex.contextOrData}`);
        if (ex.hint) parts.push(`- *Pista Didáctica:* ${ex.hint}`);
        parts.push(`- **Solución y Criterio Esperado:** ${repairExtraPedagogicalArtifacts(ex.expectedOutputOrCriteria, { type: 'teacher_guide' })}\n`);
      }
    }
    parts.push('---\n');
  }

  // 3. Reactivos de Pensamiento Crítico / Quiz
  const quizItems = workbook.evaluationSection?.criticalThinkingQuiz || [];
  if (quizItems.length > 0) {
    parts.push('## 3. BANCO DE REACTIVOS TIPO EXANI/PLANEA CON JUSTIFICACIÓN DOCENTE\n');
    for (const q of quizItems) {
      parts.push(`**Reactivo ${q.questionNumber}:** ${q.question}`);
      if (q.scenario) parts.push(`*Contexto:* ${q.scenario}`);
      if (q.options && q.options.length > 0) {
        parts.push('**Opciones:**');
        for (const opt of q.options) {
          parts.push(`- ${opt}`);
        }
      }
      parts.push(`**Clave y Justificación Pedagógica:**\n${q.answerExplanation}\n`);
    }
    parts.push('---\n');
  }

  // 4. Proyecto Integrador de Bloque
  if (workbook.projectSection) {
    const p = workbook.projectSection;
    parts.push(`## 4. PAUTA DE EVALUACIÓN DEL PROYECTO INTEGRADOR: ${p.artifactName.toUpperCase()}`);
    parts.push(`**Finalidad Comunitaria:** ${p.communityUtility}\n`);
    if (p.deliveryCriteria && p.deliveryCriteria.length > 0) {
      parts.push('### Criterios de Acreditación y Validación:');
      for (const crit of p.deliveryCriteria) {
        parts.push(`- [x] ${crit}`);
      }
      parts.push('');
    }
    if (p.phases && p.phases.length > 0) {
      parts.push('### Ponderación por Fases de Ejecución:');
      for (const ph of p.phases) {
        parts.push(`- **Fase ${ph.phaseNum}: ${ph.title}** (${ph.allocatedHours} hrs): Supervisar: "${ph.instructions}"`);
      }
      parts.push('');
    }
  }

  parts.push(`*${getRuntimePlatformName()} · Solucionario y Guía Pedagógica Oficial del Docente (MCCEMS 2026-2027)*\n`);
  return parts.join('\n');
}

function buildRubricaEvaluacionMarkdown(workbook: ActiveWorkTextbook): string {
  const parts: string[] = [];
  const evalSec = workbook.evaluationSection;
  const blockNum = (workbook.blockIndex ?? 0) + 1;

  parts.push(`# RÚBRICA ANALÍTICA DE EVALUACIÓN · BLOQUE ${blockNum}`);
  parts.push(`**Asignatura:** ${workbook.coverData?.subjectName || ''} | **Plantel:** ${workbook.coverData?.schoolName || ''}\n`);

  if (evalSec?.rubric && evalSec.rubric.length > 0) {
    parts.push('## RÚBRICA ANALÍTICA DE DESEMPEÑO (4 NIVELES NEM)\n');

    // Nombres estándar de niveles con sus puntos en los encabezados de columna
    const standardLevels = [
      { name: 'Sobresaliente / Excelente', defaultPts: 10 },
      { name: 'Notable / Bueno', defaultPts: 8 },
      { name: 'Suficiente / Básico', defaultPts: 6 },
      { name: 'Insuficiente / Requiere Apoyo', defaultPts: 4 },
    ];

    const firstLevels = evalSec.rubric[0]?.levels || [];
    const levelHeaders = standardLevels.map((std, idx) => {
      const pts = firstLevels[idx]?.points ?? std.defaultPts;
      return `${std.name} (${pts} pts)`;
    });

    const headerRow = `| Criterio de Evaluación y Ponderación | ${levelHeaders.join(' | ')} |`;
    const separatorRow = `|---|---|---|---|---|`;
    parts.push(headerRow);
    parts.push(separatorRow);

    for (const crit of evalSec.rubric) {
      const critCell = `**${crit.criterion.replace(/\|/g, '/')}** (${crit.weightPercent}%)`;
      const levelCells = (crit.levels || []).map((lvl) => {
        // Limpiar saltos de línea y pipes para mantener la integridad de la fila Markdown
        const cleanDesc = (lvl.descriptor || '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\|/g, '/')
          .trim();
        return cleanDesc || '—';
      });

      // Asegurar 4 columnas de descriptores
      while (levelCells.length < 4) levelCells.push('—');
      parts.push(`| ${critCell} | ${levelCells.join(' | ')} |`);
    }
    parts.push('\n');
  }

  return parts.join('\n');
}

function buildListaCotejoMarkdown(workbook: ActiveWorkTextbook): string {
  const parts: string[] = [];
  const evalSec = workbook.evaluationSection;
  const blockNum = (workbook.blockIndex ?? 0) + 1;

  parts.push(`# LISTA DE COTEJO DE PRODUCTO Y DESEMPEÑO · BLOQUE ${blockNum}`);
  parts.push(`**Asignatura:** ${workbook.coverData?.subjectName || ''} | **Plantel:** ${workbook.coverData?.schoolName || ''}\n`);

  if (evalSec?.checklist && evalSec.checklist.length > 0) {
    parts.push('## LISTA DE COTEJO FORMATIVA DE VERIFICACIÓN\n');
    parts.push('| Categoría | Indicador / Criterio de Verificación | Cumple (Sí/No) | Observaciones |');
    parts.push('|---|---|---|---|');
    for (const item of evalSec.checklist) {
      parts.push(`| ${item.category} | ${dedupeMiddleDotSegments(item.item)} | [ ] Sí  [ ] No | |`);
    }
    parts.push('\n');
  }

  return parts.join('\n');
}

function buildInstrumentosEvaluacionMarkdown(workbook: ActiveWorkTextbook): string {
  const parts: string[] = [];
  const evalSec = workbook.evaluationSection;
  const blockNum = (workbook.blockIndex ?? 0) + 1;

  parts.push(`# INSTRUMENTOS DE EVALUACIÓN OFICIALES · BLOQUE ${blockNum}`);
  parts.push(`**Asignatura:** ${workbook.coverData?.subjectName || ''} | **Plantel:** ${workbook.coverData?.schoolName || ''}\n`);

  // 1. Rúbricas Analíticas Unificadas
  if (evalSec?.rubric && evalSec.rubric.length > 0) {
    parts.push('## 1. RÚBRICA ANALÍTICA DE DESEMPEÑO (4 NIVELES NEM)\n');
    const standardLevels = [
      { name: 'Sobresaliente / Excelente', defaultPts: 10 },
      { name: 'Notable / Bueno', defaultPts: 8 },
      { name: 'Suficiente / Básico', defaultPts: 6 },
      { name: 'Insuficiente / Requiere Apoyo', defaultPts: 4 },
    ];
    const firstLevels = evalSec.rubric[0]?.levels || [];
    const levelHeaders = standardLevels.map((std, idx) => {
      const pts = firstLevels[idx]?.points ?? std.defaultPts;
      return `${std.name} (${pts} pts)`;
    });

    parts.push(`| Criterio de Evaluación y Ponderación | ${levelHeaders.join(' | ')} |`);
    parts.push('|---|---|---|---|---|');
    for (const crit of evalSec.rubric) {
      const critCell = `**${crit.criterion.replace(/\|/g, '/')}** (${crit.weightPercent}%)`;
      const levelCells = (crit.levels || []).map((lvl) => {
        const cleanDesc = (lvl.descriptor || '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\|/g, '/')
          .trim();
        return cleanDesc || '—';
      });
      while (levelCells.length < 4) levelCells.push('—');
      parts.push(`| ${critCell} | ${levelCells.join(' | ')} |`);
    }
    parts.push('\n');
  }

  // 2. Listas de Cotejo
  if (evalSec?.checklist && evalSec.checklist.length > 0) {
    parts.push('## 2. LISTA DE COTEJO DE PRODUCTO Y DESEMPEÑO\n');
    parts.push('| Categoría | Indicador / Criterio de Verificación | Cumple (Sí/No) | Observaciones |');
    parts.push('|---|---|---|---|');
    for (const item of evalSec.checklist) {
      parts.push(`| ${item.category} | ${dedupeMiddleDotSegments(item.item)} | [ ] Sí  [ ] No | |`);
    }
    parts.push('\n');
  }

  return parts.join('\n');
}

function buildMaterialDidacticoMarkdown(
  workbook: ActiveWorkTextbook,
  planes: PlanDeClaseDerivado[],
  precomputedSessionMaterials?: Map<number, ResolvedMaterial[]>
): string {
  const parts: string[] = [];
  const blockNum = (workbook.blockIndex ?? 0) + 1;
  const sessionMaterials = precomputedSessionMaterials ?? buildSessionMaterialIndex(workbook, planes);
  const resolvedBySlug = new Map<string, ResolvedMaterial>();
  const usage = new Map<string, number[]>();

  for (const [sessionNumber, tokens] of sessionMaterials) {
    for (const token of tokens) {
      resolvedBySlug.set(token.slug, token);
      const sessions = usage.get(token.slug) ?? [];
      sessions.push(sessionNumber);
      usage.set(token.slug, sessions);
    }
  }

  const inventory = buildBlockMaterialInventory(workbook);
  const inventorySlugs = new Set(inventory.map((row) => row.slug).filter((slug): slug is string => Boolean(slug)));

  for (const [slug, sessions] of usage) {
    if (inventorySlugs.has(slug)) continue;
    const token = resolvedBySlug.get(slug);
    if (token) inventory.push(toInventoryRow(token, sessions, false));
  }

  const targetedUsage = detectInventoryUsage(workbook, planes, inventory);
  for (const [slug, sessions] of targetedUsage) {
    const merged = new Set([...(usage.get(slug) ?? []), ...sessions]);
    usage.set(slug, Array.from(merged).sort((a, b) => a - b));
  }

  const sessionLabels = new Map<number, string[]>();
  for (const row of inventory) {
    if (!row.slug) continue;
    for (const sessionNumber of usage.get(row.slug) ?? []) {
      const labels = sessionLabels.get(sessionNumber) ?? [];
      if (!labels.includes(row.label)) labels.push(row.label);
      sessionLabels.set(sessionNumber, labels);
    }
  }

  parts.push(`# REQUERIMIENTOS DE MATERIAL DIDÁCTICO E INSUMOS`);
  parts.push(`**Bloque ${blockNum}** · ${workbook.coverData?.subjectName || ''}\n`);
  parts.push('## DISTRIBUCIÓN POR SESIÓN\n');
  parts.push('| Sesión | Misión / Práctica | Materiales de la sesión | Espacio requerido |');
  parts.push('|---|---|---|---|');

  for (const plan of planes) {
    const isLab =
      plan.desarrollo.actividadEstudiante.toLowerCase().includes('laboratorio') ||
      plan.desarrollo.actividadEstudiante.toLowerCase().includes('taller') ||
      plan.tituloSesion.toLowerCase().includes('práctica');
    const espacio = isLab ? 'Laboratorio / Taller Especializado' : 'Aula de Clases';
    const labels = sessionLabels.get(plan.numeroSesion) ?? [];
    const sessionMaterialsText =
      labels.length > 0
        ? labels.join('; ')
        : 'Según la actividad';

    parts.push(
      `| Sesión ${plan.numeroSesion} | ${sanitizeTableCell(cleanSessionTitle(plan.tituloSesion, plan.numeroSesion))} | ${sanitizeTableCell(sessionMaterialsText)} | ${sanitizeTableCell(espacio)} |`
    );
  }

  return parts.join('\n');
}

interface BlockMaterialRow {
  slug?: string;
  label: string;
  token?: string;
  image?: string;
  epp: string[];
  virtual?: { nombre: string; url: string };
  sessionNumbers: number[];
  isProject: boolean;
}

function collectMaterialsFromText(
  text: string | null | undefined,
  allowAutoTokenize: boolean
): ResolvedMaterial[] {
  if (!text) return [];
  const resolved = allowAutoTokenize ? parseMaterialTokensWithFallback(text) : parseMaterialTokens(text);
  const unique = new Map<string, ResolvedMaterial>();
  for (const token of resolved) {
    if (!unique.has(token.slug)) unique.set(token.slug, token);
  }
  return Array.from(unique.values());
}

function mergeMaterials(...groups: ResolvedMaterial[][]): ResolvedMaterial[] {
  const merged = new Map<string, ResolvedMaterial>();
  for (const group of groups) {
    for (const token of group) {
      if (!merged.has(token.slug)) merged.set(token.slug, token);
    }
  }
  return Array.from(merged.values());
}

interface SessionLookup {
  bookPlanBySession: Map<number, SessionPlan>;
  missionBySession: Map<number, MissionSection>;
}

function buildSessionLookup(workbook: ActiveWorkTextbook): SessionLookup {
  const bookPlanBySession = new Map<number, SessionPlan>();
  const missionBySession = new Map<number, MissionSection>();

  for (const mission of workbook.missions ?? []) {
    for (const sessionNumber of mission.coveredSessions ?? []) {
      missionBySession.set(sessionNumber, mission);
    }
    for (const sessionPlan of mission.sessionPlans ?? []) {
      bookPlanBySession.set(sessionPlan.sessionNumber, sessionPlan);
      missionBySession.set(sessionPlan.sessionNumber, mission);
    }
  }

  return { bookPlanBySession, missionBySession };
}

function buildSessionSpecificTextParts(
  plan: PlanDeClaseDerivado,
  bookPlan: SessionPlan | undefined
): string[] {
  const textParts: string[] = [
    plan.tituloSesion,
    plan.propósitoOMeta,
    plan.transversalidad,
    plan.apertura.actividadDocente,
    plan.apertura.actividadEstudiante,
    plan.apertura.saberesPrevios,
    plan.desarrollo.actividadDocente,
    plan.desarrollo.actividadEstudiante,
    plan.desarrollo.recursosDidacticos,
    plan.cierre.actividadDocente,
    plan.cierre.actividadEstudiante,
    plan.cierre.productoEsperado,
  ];

  if (bookPlan) {
    textParts.push(
      bookPlan.objetivo,
      bookPlan.motivacion,
      bookPlan.contenido,
      bookPlan.ejemploResuelto,
      bookPlan.aplicacion,
      bookPlan.productoIntegrador,
      ...bookPlan.practica.flatMap((item) => [item.enunciado, item.pista ?? ''])
    );
  }

  return textParts;
}

function buildSessionTextParts(
  plan: PlanDeClaseDerivado,
  bookPlan: SessionPlan | undefined,
  mission: MissionSection | undefined
): string[] {
  const textParts = buildSessionSpecificTextParts(plan, bookPlan);

  if (mission) {
    textParts.push(
      mission.title,
      mission.sessionTopic,
      mission.sessionFocus,
      mission.phenomenonHook?.story ?? '',
      mission.phenomenonHook?.detonatingQuestion ?? '',
      mission.conceptZero?.physicalAnalogy ?? '',
      mission.conceptZero?.coreExplanation ?? ''
    );
  }

  return textParts;
}

function buildSessionMaterialIndex(
  workbook: ActiveWorkTextbook,
  planes: PlanDeClaseDerivado[]
): Map<number, ResolvedMaterial[]> {
  const { bookPlanBySession, missionBySession } = buildSessionLookup(workbook);
  const index = new Map<number, ResolvedMaterial[]>();
  const resourceTokensCache = new Map<string, ResolvedMaterial[]>();

  for (const plan of planes) {
    const textParts = buildSessionTextParts(
      plan,
      bookPlanBySession.get(plan.numeroSesion),
      missionBySession.get(plan.numeroSesion)
    );
    const explicitTokens = collectMaterialsFromText(textParts.filter(Boolean).join('\n'), false);
    const rawRec = plan.desarrollo.recursosDidacticos || '';
    let resourceTokens = resourceTokensCache.get(rawRec);
    if (!resourceTokens) {
      resourceTokens = collectMaterialsFromText(rawRec, true);
      resourceTokensCache.set(rawRec, resourceTokens);
    }
    index.set(plan.numeroSesion, mergeMaterials(explicitTokens, resourceTokens));
  }

  return index;
}

const GENERIC_SINGLE_WORD_PATTERNS = new Set([
  'balanza',
  'regla',
  'plano',
  'grafica',
  'papel',
  'cuaderno',
  'libreta',
  'mapa',
  'tarjetas',
  'hojas',
  'hoja',
  'material',
  'materiales',
  'equipo',
  'instrumento',
  'instrumentos',
  'libro',
  'cuadernillo',
]);

const NAME_PREFIX_STOPWORDS = new Set([
  'de',
  'del',
  'la',
  'el',
  'los',
  'las',
  'en',
  'para',
  'con',
  'y',
  'o',
]);

function normalizeUsageText(value: string): string {
  return normalizeUnicode(value)
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeUsageRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildUsagePatterns(row: BlockMaterialRow): RegExp[] {
  if (!row.slug) return [];
  const item = getMaterial(row.slug);
  const candidates = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    const normalized = normalizeUsageText(value);
    if (normalized.length >= 8) candidates.add(normalized);
  };

  const cleanName = normalizeUsageText((item?.name ?? '').replace(/\(.*?\)/g, ''));
  add(cleanName);
  add(row.slug.replace(/-/g, ' '));
  for (const alias of item?.aliases ?? []) {
    const normalized = normalizeUsageText(alias);
    if (!normalized.includes(' ') && GENERIC_SINGLE_WORD_PATTERNS.has(normalized)) continue;
    add(alias);
  }

  const nameWords = cleanName.split(' ').filter(Boolean);
  for (const size of [2, 3]) {
    if (nameWords.length < size) continue;
    if (NAME_PREFIX_STOPWORDS.has(nameWords[size - 1])) continue;
    add(nameWords.slice(0, size).join(' '));
  }

  const firstWord = nameWords[0] ?? '';
  if (firstWord.length >= 8 && !GENERIC_SINGLE_WORD_PATTERNS.has(firstWord)) {
    candidates.add(firstWord);
  }

  return Array.from(candidates).map(
    (pattern) => new RegExp(`\\b${escapeUsageRegExp(pattern)}\\b`)
  );
}

function detectInventoryUsage(
  workbook: ActiveWorkTextbook,
  planes: PlanDeClaseDerivado[],
  inventory: BlockMaterialRow[]
): Map<string, number[]> {
  const { bookPlanBySession } = buildSessionLookup(workbook);
  const sessionTexts = new Map<number, string>();

  for (const plan of planes) {
    const text = buildSessionSpecificTextParts(
      plan,
      bookPlanBySession.get(plan.numeroSesion)
    )
      .filter(Boolean)
      .join('\n');
    sessionTexts.set(plan.numeroSesion, normalizeUsageText(text));
  }

  const usage = new Map<string, number[]>();
  for (const row of inventory) {
    if (!row.slug) continue;
    const patterns = buildUsagePatterns(row);
    if (patterns.length === 0) continue;

    const sessions: number[] = [];
    for (const [sessionNumber, text] of sessionTexts) {
      if (patterns.some((regex) => regex.test(text))) {
        sessions.push(sessionNumber);
      }
    }
    if (sessions.length > 0) usage.set(row.slug, sessions);
  }

  return usage;
}

function buildBlockMaterialInventory(workbook: ActiveWorkTextbook): BlockMaterialRow[] {
  const rows: BlockMaterialRow[] = [];
  const seen = new Set<string>();

  for (const raw of workbook.projectSection?.requiredMaterials ?? []) {
    const tokens = collectMaterialsFromText(raw, true);
    if (tokens.length === 0) {
      const label = resolveMaterialTokensForMarkdown(raw).trim();
      if (!label) continue;
      const key = `text:${label.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ label, epp: [], sessionNumbers: [], isProject: false });
      continue;
    }

    for (const token of tokens) {
      if (seen.has(token.slug)) continue;
      seen.add(token.slug);
      rows.push(toInventoryRow(token, [], true));
    }
  }

  return rows;
}

function toInventoryRow(token: ResolvedMaterial, sessions: number[], isProject: boolean): BlockMaterialRow {
  return {
    slug: token.slug,
    label: token.label || token.item?.name || token.slug,
    token: `[[material:${token.slug}]]`,
    image: getMaterialImagePaths(token.slug).png,
    epp: token.item?.eppRequerido ?? [],
    virtual: token.item?.equivalenteVirtual,
    sessionNumbers: sessions,
    isProject,
  };
}

function uniqueLabels(tokens: ResolvedMaterial[]): string[] {
  const labels = new Map<string, string>();
  for (const token of tokens) {
    if (!labels.has(token.slug)) labels.set(token.slug, token.label || token.item?.name || token.slug);
  }
  return Array.from(labels.values());
}

function sanitizeTableCell(value: string): string {
  return value.replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
}

const SESSION_COMMON_RESOURCES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bcalculadora(?:\s+cient[ií]fica)?\b/i, label: 'Calculadora científica' },
  { pattern: /\bjuego\s+de\s+geometr[ií]a\b/i, label: 'Juego de geometría' },
  { pattern: /\btransportador(?:es)?\b/i, label: 'Transportador' },
  { pattern: /\bcomp[aá]s\b/i, label: 'Compás' },
  { pattern: /\bescuadras?\b/i, label: 'Escuadras' },
  { pattern: /\bregla\s+(?:graduada|m[eé]trica|y\s+comp[aá]s)\b|\bregla\b/i, label: 'Regla graduada' },
  { pattern: /\b(?:hojas?|papel)\s+milim[eé]tric[ao]s?\b/i, label: 'Hojas milimétricas' },
  { pattern: /\b(?:hojas?|papel|cuaderno)\s+cuadriculad[ao]s?\b/i, label: 'Cuaderno u hojas cuadriculadas' },
  { pattern: /\bplano\s+cartesiano\b/i, label: 'Plano cartesiano impreso' },
  { pattern: /\bcinta\s+m[eé]trica\b|\bflex[oó]metro\b/i, label: 'Cinta métrica o flexómetro' },
  { pattern: /\bcron[oó]metro\b/i, label: 'Cronómetro' },
  { pattern: /\bgeogebra\b/i, label: 'GeoGebra (o trazado manual en hoja cuadriculada)' },
  { pattern: /\bhoja\s+de\s+c[aá]lculo\b|\bexcel\b/i, label: 'Hoja de cálculo o registro tabulado' },
  { pattern: /\bcartulina\b|\bpapel\s+bond\b/i, label: 'Cartulina o papel bond' },
  { pattern: /\bplumones?\b|\bmarcadores?\b|\bl[aá]pices?\s+de\s+colores?\b/i, label: 'Colores o marcadores' },
  { pattern: /\btabla\s+peri[oó]dica\b/i, label: 'Tabla periódica' },
];

function stripLeadingMissionLabel(title: string | undefined | null): string {
  const trimmed = (title || '').trim();
  const stripped = trimmed.replace(/^(?:misi[oó]n\s*(?:\d+|[IVXLCDM]+)?\s*[:\-–—.]\s*)+/i, '').trim();
  return stripped || trimmed;
}

function resolveSessionMaterialsText(
  workbook: ActiveWorkTextbook,
  plan: PlanDeClaseDerivado,
  bookPlan: SessionPlan | undefined,
  tokenLabels: string[]
): string {
  if (tokenLabels.length > 0) {
    return tokenLabels.map(sanitizeInline).join('; ');
  }

  // 1. Extraer estrategia dual explícita si el plan de sesión declara materiales concretos
  const rec = stripMaterialTokens(plan.desarrollo.recursosDidacticos || '').trim();
  const dualMarker = /Estrategia dual sin conectividad:\s*(.+)$/i;
  const dualMatch = rec.match(dualMarker);
  if (dualMatch && dualMatch[1]) {
    const dualClean = sanitizeInline(dualMatch[1].replace(/\.$/, ''));
    if (dualClean.length >= 6 && !/^cuaderno de trabajo activo/i.test(dualClean)) {
      return dualClean;
    }
  }

  // 2. Detectar instrumentos y recursos concretos mencionados en esta sesión
  const sessionText = [
    bookPlan?.objetivo,
    bookPlan?.contenido,
    bookPlan?.ejemploResuelto,
    bookPlan?.aplicacion,
    ...(bookPlan?.practica?.map((p) => `${p.enunciado} ${p.pista ?? ''}`) ?? []),
    plan.apertura.actividadEstudiante,
    plan.desarrollo.actividadEstudiante,
  ]
    .filter(Boolean)
    .join(' ');

  const detected: string[] = [];
  for (const res of SESSION_COMMON_RESOURCES) {
    if (res.pattern.test(sessionText) && !detected.includes(res.label)) {
      detected.push(res.label);
    }
    if (detected.length >= 4) break;
  }
  if (detected.length > 0) {
    return detected.join('; ');
  }

  // 3. Reutilizar insumos concretos del proyecto de bloque si existen
  const projectMats = (workbook.projectSection?.requiredMaterials ?? [])
    .map((m) => sanitizeInline(stripMaterialTokens(m)))
    .filter((m) => m.length >= 3)
    .slice(0, 3);
  if (projectMats.length > 0) {
    return projectMats.join('; ');
  }

  // 4. Baseline disciplinar concreto (cero frase de marcador genérico)
  const subjectName = workbook.coverData?.subjectName || '';
  if (isTechnicalDrawingSubject(subjectName)) {
    return 'Lámina de dibujo, juego de escuadras, compás y lápiz HB/2H';
  }
  if (isStemSubject(subjectName)) {
    return 'Cuaderno cuadriculado, regla graduada, lápiz y calculadora';
  }
  if (isLaboralSubject(subjectName)) {
    return 'Bitácora técnica de práctica, formato de registro y equipo de seguridad escolar';
  }
  return 'Libro de bloque, cuaderno de trabajo, bolígrafo y bitácora de sesión';
}

function buildFichasTrabajoMarkdown(
  workbook: ActiveWorkTextbook,
  planes: PlanDeClaseDerivado[],
  precomputedSessionMaterials?: Map<number, ResolvedMaterial[]>
): string {
  if (planes.length === 0) return '';
  const blockNum = (workbook.blockIndex ?? 0) + 1;
  const bookPlanBySession = new Map<number, SessionPlan>();
  for (const mission of workbook.missions ?? []) {
    for (const sessionPlan of mission.sessionPlans ?? []) {
      bookPlanBySession.set(sessionPlan.sessionNumber, sessionPlan);
    }
  }
  const sessionMaterials = precomputedSessionMaterials ?? buildSessionMaterialIndex(workbook, planes);

  const parts: string[] = [];
  parts.push(`# FICHAS DE TRABAJO IMPRIMIBLES · BLOQUE ${blockNum}`);
  if (workbook.coverData?.subjectName) {
    parts.push(`**Asignatura / UAC:** ${sanitizeInline(workbook.coverData.subjectName)}`);
  }
  if (workbook.coverData?.schoolName) {
    parts.push(`**Plantel:** ${sanitizeInline(workbook.coverData.schoolName)}`);
  }
  parts.push(`**Bloque:** ${sanitizeInline(formatExtractedBlockName(workbook.blockName, blockNum))}`);
  parts.push(
    '**Instrucciones generales:** Resuelve cada ficha en el espacio indicado. Escribe tu procedimiento completo, no solo el resultado. Puedes apoyarte en tu Libro de Bloque para consultar la teoría y el ejemplo resuelto.'
  );
  parts.push('');

  planes.forEach((plan, index) => {
    if (index > 0) parts.push('<!-- pagebreak -->');

    const bookPlan = bookPlanBySession.get(plan.numeroSesion);
    const materiales = uniqueLabels(sessionMaterials.get(plan.numeroSesion) ?? []);

    parts.push(
      `## FICHA DE TRABAJO · SESIÓN ${plan.numeroSesion}: ${sanitizeInline(cleanSessionTitle(plan.tituloSesion, plan.numeroSesion))}`
    );
    parts.push(
      '**Nombre:** ______________________________________  **Grupo:** ________  **Fecha:** ____/____/________'
    );
    parts.push(`**Propósito:** ${sanitizeInline(bookPlan?.objetivo || plan.propósitoOMeta)}`);
    const materialesTexto = resolveSessionMaterialsText(workbook, plan, bookPlan, materiales);
    parts.push(`**Materiales:** ${materialesTexto}`);
    parts.push('');

    const ejercicios = bookPlan?.practica ?? [];
    if (ejercicios.length > 0) {
      buildExerciseBlocks(parts, ejercicios);
    } else {
      parts.push('**Actividad.** ' + sanitizeInline(plan.desarrollo.actividadEstudiante));
      parts.push('Planteamiento: ______________________________________________________');
      parts.push('Operaciones: ________________________________________________________');
      parts.push('Respuesta: __________________________________________________________');
      parts.push('');
    }

    if (bookPlan?.aplicacion) {
      parts.push(`**Aplicación a la vida real:** ${sanitizeInline(bookPlan.aplicacion)}`);
      parts.push('____________________________________________________________________');
      parts.push('');
    }

    const producto = bookPlan?.productoIntegrador || plan.cierre.productoEsperado;
    if (producto) {
      parts.push(`**Producto de la sesión:** ${sanitizeInline(producto)}`);
      parts.push('____________________________________________________________________');
      parts.push('');
    }

    const autoevaluacion = bookPlan?.autoevaluacion ?? [];
    const metacognicion = autoevaluacion.length > 0 ? autoevaluacion : [plan.cierre.metacognicion];
    if (metacognicion.some(Boolean)) {
      parts.push('**Autoevaluación:**');
      for (const item of metacognicion.filter(Boolean)) {
        parts.push(`- [ ] ${sanitizeInline(item)}`);
      }
      parts.push('');
    }
  });

  return parts.join('\n');
}

function buildExerciseBlocks(
  parts: string[],
  ejercicios: NonNullable<SessionPlan['practica']>
): void {
  parts.push('**Ejercicios**');
  parts.push('');
  ejercicios.forEach((ejercicio, index) => {
    const cleanStmt = sanitizeInline(ejercicio.enunciado).replace(/^Ejercicio\s*\d+\s*:\s*/i, '').replace(/^Ejercicio\s*\d+\.\s+/i, '').trim();
    parts.push(`**Ejercicio ${index + 1}.** ${cleanStmt}`);
    if (ejercicio.pista) {
      parts.push(`**Pista:** ${sanitizeInline(ejercicio.pista)}`);
    }
    parts.push('Planteamiento: ______________________________________________________');
    parts.push('Operaciones: ________________________________________________________');
    parts.push('Respuesta: __________________________________________________________');
    parts.push('');
  });
}

function sanitizeInline(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanSessionTitle(title: string, sessionNumber: number): string {
  const prefix = new RegExp(`^Sesi[oó]n\\s*${sessionNumber}\\s*[:\\-–—]\\s*`, 'i');
  return title.replace(prefix, '').trim() || title;
}

/**
 * Extrae un paquete de material específico bajo demanda.
 */
export function extractSpecificMaterial(
  workbook: ActiveWorkTextbook,
  type: 'guia' | 'solucionario' | 'instrumentos' | 'materiales' | 'fichas'
): string {
  const extracted = extractMaterialsFromWorkbook(workbook);
  switch (type) {
    case 'guia':
      return extracted.guiaDelBloque;
    case 'solucionario':
      return extracted.solucionarioDocente;
    case 'instrumentos':
      return extracted.instrumentosEvaluacion;
    case 'materiales':
      return extracted.materialDidactico;
    case 'fichas':
      return extracted.fichasTrabajo;
    default:
      return extracted.guiaDelBloque;
  }
}

