/**
 * Work-Textbook Types & Data Contracts
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Define la estructura completa del Libro-Cuaderno de Trabajo Activo del Estudiante
 * por Bloque (35-50 páginas en BGE / 50-80 páginas en BT) bajo el enfoque Finlandia-Puebla.
 */

export type WorkbookElementType =
  | 'lines'
  | 'empty_table'
  | 'checkbox_list'
  | 'code_box'
  | 'drawing_box'
  | 'data_recording';

export interface WorkbookElement {
  id: string;
  type: WorkbookElementType;
  title?: string;
  instruction?: string;
  config?: {
    rows?: number;             // Para renglones de escritura a mano
    cols?: string[];           // Para encabezados de tablas vacías
    sampleRows?: number;       // Cantidad de filas vacías para llenar
    initialCode?: string;      // Código base o plantilla en blanco
    heightPx?: number;         // Altura de cajas de dibujo o diagramación
    checkboxes?: string[];     // Textos de lista de verificación
  };
}

export interface TroubleshootItem {
  id: string;
  symptom: string;           // "El LED no enciende" o "Error: IndexError: list index out of range"
  rootCause: string;         // Causa técnica subyacente
  solutionSteps: string[];   // Pasos de solución metódica
  preventionTip: string;     // Cómo evitar este error en el futuro
  cause?: string;            // Causa técnica (formato directo SACRINT)
  solution?: string;         // Solución paso a paso (formato directo SACRINT)
  prevention?: string;       // Prevención (formato directo SACRINT)
}

export interface LabStepCard {
  stepNumber: number;
  title: string;
  actionDescription: string;
  codeSnippet?: string;
  expectedOutput?: string;
  tipOrNote?: string;
}

export interface ConceptCardItem {
  title: string;
  badge?: string;
  description: string;
  example?: string;
  materialSlug?: string; // Slug del catálogo existente (244 PNGs)
}

export interface ProcessFlowStep {
  stepNumber: number;
  title: string;
  subtitle?: string; // Ej: '2 hrs' o 'Fase Inicial'
}

export interface MissionSection {
  missionIndex: number;
  title: string;
  coveredSessions: number[];      // Ej: [1, 2, 3]
  sessionTopic: string;           // Tópico común del session-progression-engine
  sessionFocus: string;
  /** Índice 0-based del bloque original cuando se consolida en un Libro Semestral (`blockIndex: 99`). */
  sourceBlockIndex?: number;
  /** Nombre del bloque formativo original cuando se consolida en un Libro Semestral. */
  sourceBlockName?: string;
  phenomenonHook: {
    story: string;                // Desafío de la vida real situado en Puebla (PAEC)
    detonatingQuestion: string;   // Pregunta detonadora de pensamiento crítico
  };
  conceptZero: {
    physicalAnalogy: string;      // Analogía intuitiva de la vida diaria
    coreExplanation: string;      // Fundamento conceptual claro sin tecnicismos innecesarios
    narrativeExplanation?: string;// Dos párrafos detallados de fundamentación epistémica
    solvedExample?: {             // Ejemplo resuelto paso a paso
      problemStatement: string;
      solutionSteps: string[];
      interpretation: string;
    };
    contrastTable?: {             // Tabla de contraste entre concepto y error común
      correctConcept: string;
      commonMisconception: string;
      reasoning: string;
    }[];
    /** Tarjetas conceptuales opcionales con iconografía o catalog de materiales (Fase 3) */
    conceptCards?: ConceptCardItem[];
  };
  iDoSection: {
    stepByStepDemo: string;       // Demostración guiada resuelta por el autor ("Yo Hago")
    visualOrDiagram?: string;     // Mermaid o esquema de proceso
  };
  weDoSection: {
    guidedPractice: string;       // Ejercicio colaborativo guiado ("Hacemos")
    workbookElements: WorkbookElement[];
  };
  youDoSection: {
    autonomousChallenge: string;  // Reto práctico autónomo ("Tú Haces")
    workbookElements: WorkbookElement[];
  };
  troubleshooting: TroubleshootItem[];
  formativeCheckpoint: {
    question: string;
    reflectionPrompts: string[];
    criteriaChecklist: string[];
  };
  wordCount: number;

  // ── Campos opcionales V6: Pedagogía de Vida Diaria ─────────────────────────
  /** Evaluación diagnóstica de saberes previos al inicio de la misión (3 preguntas situadas). */
  diagnosticEvaluation?: {
    context: string;                // Contexto o situación introductoria del diagnóstico
    questions: string[];            // 3 preguntas de activación de conocimientos previos
  };
  /** Conexión explícita con aplicaciones de la vida diaria del estudiante. */
  realLifeConnection?: {
    context: string;                // Descripción breve de la conexión cotidiana
    householdApplication: string;   // Actividad concreta en el hogar (medir, identificar, entrevistar)
    communityImpact: string;        // Impacto o utilidad comunitaria observable
  };
  /** Semáforo de autoevaluación metacognitiva al cierre de la misión. */
  metacognitiveTrafficLight?: {
    green: string;    // Descriptor: "Domino y puedo aplicar esto en mi vida diaria"
    yellow: string;   // Descriptor: "Lo entiendo pero necesito más práctica"
    red: string;      // Descriptor: "Tengo dudas significativas, requiero asesoría"
  };
  /** Tip técnico de seguridad o rigor metodológico para el sidebar (extraído o provisto). */
  safetyOrWorkshopTip?: string;

  /**
   * Plan pedagógico por sesión (Opción B — guía real sesión a sesión).
   * Generado por los writers de IA para cada sesión cubierta por la misión.
   * Cuando existe, los renderers lo priorizan sobre el scaffold determinista
   * de rotación de contenido (fallback).
   */
  sessionPlans?: SessionPlan[];
}

/** Un recurso de ampliación (video / página web / lectura) para que el estudiante profundice. */
export interface RecursoItem {
  titulo: string;
  url: string;
  tipo: 'video' | 'web' | 'lectura';
}

/** Un ejercicio de práctica con su pista (hint). El estudiante resuelve; no se entrega la solución completa. */
export interface PracticaItem {
  enunciado: string;
  pista: string;
  /**
   * Solución modelo en pasos numerados — SOLO para el solucionario docente.
   * Los renderers del libro del estudiante (DOCX/PDF) NUNCA deben leer este
   * campo: la garantía se valida en `src/__tests__/student-teacher-parity.test.ts`.
   */
  solucion?: string[];
}

/**
 * Plan de una sesión individual como LIBRO PARA EL ESTUDIANTE (autodidacta).
 * Voz en "tú", dirigida al estudiante. NUNCA verbos de instrucción al docente.
 * Estructura pedagógica: objetivo → motivación/saberes → teoría → ejemplo →
 * práctica (con pistas) → aplicación → autoevaluación → recursos.
 */
export interface SessionVisualSynthesis {
  conceptoBreve: string;
  formulaOReglaClave: string;
  ejemploBreve: {
    planteamiento: string;
    pasos: string[];
    conclusion: string;
  };
  mapaConceptual: {
    definicionClave: string;
    criterioDesarrollo: string;
    errorComun: string;
    correccionBreve: string;
  };
}

/** Versión del contrato editorial de calidad semántica (`v2` legado vs `v3` con aplicación resuelta). */
export type EditorialQualityContractVersion = 'v2' | 'v3';

/** Estado de auditoría del juez IA adversarial (PR 4.7). */
export type QualityJudgeStatus = 'not_required' | 'sampled' | 'judged' | 'failed';

/** Caso real/situado resuelto (distinto al ejemplo resuelto) para Conexión con tu Comunidad (PAEC). */
export interface AplicacionResuelta {
  /** Caso contextualizado: actor, necesidad, datos/fuente y restricción concreta. */
  planteamiento: string;
  /** 3 pasos explícitos con desarrollo operativo, técnico o argumentativo. */
  pasos: string[];
  /** Decisión, respuesta o producto concreto obtenido. */
  resultado: string;
  /** Cómo se comprueba que el resultado es correcto y atiende la restricción. */
  verificacion: string;
}

/** Auditoría de calidad persistida por sesión y cacheada por hash de contenido (PR 4.7). */
export interface SessionQualityAudit {
  contractVersion: EditorialQualityContractVersion;
  contentHash: string;
  passed: boolean;
  score: number;
  issues: string[];
  judgeStatus: QualityJudgeStatus;
  judgeModel?: string;
  judgeScore?: number;
  checkedAt: string;
}

/** Resumen de calidad persistido a nivel bloque en `ActiveWorkTextbook`. */
export interface WorkbookQualitySummary {
  contractVersion: EditorialQualityContractVersion;
  passed: boolean;
  score: number;
  judgeStatus: QualityJudgeStatus;
  auditedAt: string;
  totalSessions: number;
  sessionsWithAplicacionResuelta: number;
}

export interface SessionPlan {
  sessionNumber: number;
  /** Versión del contrato de calidad (`'v2'` implícito si no existe; `'v3'` en generación nueva). */
  contractVersion?: EditorialQualityContractVersion;
  /** "Lo que vas a aprender" — objetivo de aprendizaje del estudiante (1-2 frases). */
  objetivo: string;
  /** Motivación: caso real / historia detonadora contada AL estudiante. */
  motivacion: string;
  /** Saberes previos: qué ya sabe el estudiante que conecta con esto. */
  saberesPrevios: string;
  /** TEORÍA REAL: definiciones, fórmulas, explicación conceptual (varios párrafos). */
  contenido: string;
  /** Ejemplo resuelto paso a paso CON NÚMEROS o evidencia disciplinar. */
  ejemploResuelto: string;
  /** Práctica: ejercicios concretos con datos y pista (solución solo docente). */
  practica: PracticaItem[];
  /** Caso aplicado real resuelto (contrato v3; distinto al ejemplo resuelto). */
  aplicacionResuelta?: AplicacionResuelta;
  /** Aplicación "Tu turno": tarea breve con evidencia concreta para el estudiante. */
  aplicacion: string;
  /** Autoevaluación: preguntas o checklist de autorevisión. */
  autoevaluacion: string[];
  /** Recursos de ampliación (enlaces a video / web / lectura). */
  recursos: RecursoItem[];
  /** Producto integrador: qué agrega el estudiante a su proyecto hoy. */
  productoIntegrador: string;
  /** Síntesis visual nativa generada por el LLM para 08_Presentaciones y 09_Infografías. */
  sintesisVisual?: SessionVisualSynthesis;
  /** Resultado de auditoría de calidad semántica (gate determinista + juez si aplica). */
  qualityAudit?: SessionQualityAudit;
  /** Marca interna: indica si el plan proviene de fallback/stub sintético en lugar de IA directa. */
  isFallback?: boolean;
}

export interface ProjectPhase {
  phaseNum: number;
  title: string;
  allocatedHours: number;
  deliverables: string[];
  instructions: string;
}

export interface ProjectSection {
  artifactName: string;          // Prototipo, código, filtro, sistema contable, etc.
  communityUtility: string;      // Utilidad concreta para la vida diaria o empleo
  learningObjectives?: string[]; // Objetivos formativos y de aprendizaje del proyecto
  requiredMaterials?: string[];  // Materiales e insumos requeridos con especificaciones
  executionSteps?: string[];     // Pasos estructurados de ejecución procedimental
  deliveryCriteria?: string[];   // Criterios y condiciones de entrega del entregable
  registrationFormat?: string;   // Formato de bitácora y registro de avance en portafolio
  phases: ProjectPhase[];
  technicalSpecs: string[];      // Normas NOM/ISO o especificaciones técnicas
  acceptanceCriteria: string[];  // Criterios objetivos de funcionamiento
}

export interface EvaluationRubricLevel {
  levelName: 'Excelente' | 'Bueno' | 'Suficiente' | 'Requiere Apoyo';
  points: number;
  descriptor: string;
}

export interface EvaluationRubricCriterion {
  criterion: string;
  weightPercent: number;
  levels: EvaluationRubricLevel[];
}

export interface TieredExercise {
  number: number;
  statement: string;
  contextOrData?: string;
  expectedOutputOrCriteria: string;
  hint?: string;
}

export interface TieredExerciseLevel {
  level: 'basico' | 'intermedio' | 'avanzado';
  levelName: string;
  description: string;
  exercises: TieredExercise[];
}

export interface DiversifiedEvaluationInstrumentSpec {
  id: string;
  instrumentId: string;
  instrumentName: string;
  instrumentShortName: string;
  extraType: import('@/lib/planning-extras-types').EvaluationExtraType;
  scope: 'block_summative' | 'mission_formative';
  missionIndex?: number;
  missionTitle?: string;
  sessionNumbers: number[];
  moment: 'diagnostica' | 'apertura' | 'desarrollo' | 'cierre' | 'sumativa';
  agent: 'Heteroevaluación' | 'Coevaluación' | 'Autoevaluación';
  rationale: string;
  targetEvidence?: string;
  weightingPercent: number;
  criteriaCount?: number;
  title?: string;
  /** SHA-256 del Markdown renderizado en `planning_extras` (SSoT sin duplicar Markdown aquí). */
  contentHash?: string;
}

export interface SessionMicroInstrument {
  sessionNumber: number;
  missionIndex: number;
  phase: 'Apertura' | 'Desarrollo' | 'Cierre';
  instrumentId: string;
  instrumentName: string;
  extraType: import('@/lib/planning-extras-types').EvaluationExtraType;
  moment: 'diagnostica' | 'apertura' | 'desarrollo' | 'cierre' | 'sumativa';
  agent: 'Heteroevaluación' | 'Coevaluación' | 'Autoevaluación';
  estimatedMinutes: number; // 5..10 min
  evidenceTarget: string;
  observableItems: string[]; // 3..5 indicadores concretos
}

export interface BlockEvaluationPlan {
  version: 'diversified_v1';
  blockIndex: number;
  sessionsPerBlock: number;
  distinctFamiliesCount: number;
  hasNonRubricNonChecklistInstrument: boolean;
  blockSummative: DiversifiedEvaluationInstrumentSpec;
  missionInstruments: DiversifiedEvaluationInstrumentSpec[];
  sessionMicroInstruments: SessionMicroInstrument[];
  microCompendiumTitle?: string;
  microCompendiumHash?: string;
  /** Hash canónico del conjunto de filas evaluativas en `planning_extras` (verificación SSoT). */
  renderedExtrasHash?: string;
  generatedAt: string;
}

export interface EvaluationSection {
  source: 'reused_from_extras' | 'generated_fresh';
  rubric: EvaluationRubricCriterion[];
  checklist: {
    item: string;
    category: string;
  }[];
  tieredExercises?: TieredExerciseLevel[];
  criticalThinkingQuiz: {
    questionNumber: number;
    question: string;
    scenario: string;
    options?: string[];
    answerExplanation: string;
  }[];
  metacognitiveReflection: {
    prompts: string[];
    selfAssessmentScale?: {
      dimension: string;
      description: string;
    }[];
  };
  /** Trazabilidad ligera PR 5.1; el Markdown imprimible completo vive en `planning_extras`. */
  diversifiedPlan?: BlockEvaluationPlan;
}

// ─── PR 5.2: Diseño Inverso SemesterProjectBackbone (1 -> 3 -> N) ──────────

export interface SessionProjectPiece {
  sessionNumber: number;           // 1..sessionsPerBlock (dinámico: 6/12/18/24/30)
  previousSessionInput: string;    // Contexto inicial PAEC en S1; productDeliverable previo en S2..SN
  dailyAdvance: string;
  productDeliverable: string;
  closingInstrumentId?: string;    // Enlazado 1:1 con PR 5.1 cuando DIVERSIFIED_EVALUATION_V1 está ON
  achievementCriterion: string;
  finalArtifactContribution: string;
}

export interface BlockProjectSlice {
  blockIndex: 0 | 1 | 2;
  blockMilestoneTitle: string;
  blockDeliverableName: string;
  sessionsPerBlock: number;        // Dinámico: 6, 12, 18, 24 o 30
  assemblySummary: string;
  pieces: SessionProjectPiece[];   // Exactamente sessionsPerBlock piezas (1..N)
}

export interface SemesterProjectBackbone {
  version: 'v1';
  planningId: string;
  contentHash: string;             // Hash SHA-256 determinista del backbone completo
  semesterProjectTitle: string;
  paecAlignmentSummary: string;
  semesterMilestones: [string, string, string];
  slices: [BlockProjectSlice, BlockProjectSlice, BlockProjectSlice];
  generatedAt: string;
}

/**
 * Puntero liviano guardado dentro de `ActiveWorkTextbook` (`workbooks_json -> block_N`).
 * Nunca duplica los slices ni la matriz completa de sesiones en `workbooks_json`;
 * el SSoT semestral vive en `plannings.project_backbone_json`.
 */
export interface ProjectBackboneRef {
  version: 'v1';
  hash: string;
  blockIndex: 0 | 1 | 2;
  semesterProjectTitle: string;
  blockMilestoneTitle: string;
  blockDeliverableName: string;
}

export interface ActiveWorkTextbook {
  id: string;
  planningId: string;
  blockIndex: number;
  blockName: string;
  version: number;
  /** Versión del contrato de calidad editorial del bloque (`v2` si no está definido). */
  contractVersion?: EditorialQualityContractVersion;
  /** Resumen consolidado de auditoría semántica del bloque (PR 4.7). */
  qualitySummary?: WorkbookQualitySummary;
  subsystem: 'bge' | 'bt' | string;
  methodology?: string;
  targetPages: number;
  totalPages: number;
  totalWords: number;
  // ── Calibración editorial por sesiones (Fase P3) ─────────────────────────
  sessionsPerBlock?: number;
  targetWords?: number;
  aiWords?: number;
  fallbackWords?: number;
  pagesDelta?: number;
  wordsDelta?: number;
  coverageReport?: {
    sessionsCovered: number;
    sessionsExpected: number;
    allSessionsPresent: boolean;
    averageWordsPerSession: number;
    withinTargetRange: boolean;
    aiWords?: number;
    fallbackWords?: number;
  };
  generatedAt: string;
  /** Inicio real del job que produjo este libro (para mostrar duración total). */
  generationStartedAt?: string;
  /** Duración total del job, incluyendo reintentos y backoff. */
  generationDurationMs?: number;
  /** Número total de intentos usados (1 = corrida limpia sin reencolados). */
  generationAttempts?: number;
  qualityScore: number;           // 0 - 100
  qualityWarning: boolean;        // true si se us� fallback de calidad
  /**
   * Resultado de la alineación DURA planeación ↔ libro (Fase 8.5 del orquestador).
   * Determinista, 0 tokens. `pass=false` fuerza `qualityWarning=true`.
   */
  planningAlignment?: {
    score: number;
    pass: boolean;
    summary: string;
  };
  coverData: {
    title: string;
    subtitle: string;
    subjectName: string;
    semester: number;
    blockNumber: number;
    teacherName: string;
    schoolName: string;
    cct?: string;
    paecProjectName?: string;
    municipality?: string;
  };
  tableOfContents: {
    missionIndex: number;
    title: string;
    sessionsRange: string;
    pageEstimate: number;
  }[];
  missions: MissionSection[];
  projectSection: ProjectSection;
  evaluationSection: EvaluationSection;
  /** Puntero liviano SSoT PR 5.2 hacia `plannings.project_backbone_json` (sin duplicación). */
  projectBackboneRef?: ProjectBackboneRef;
  markdownContent?: string;       // Texto consolidado para renderizadores
}

export interface CanonicalSeed {
  id?: string;
  uacId: string;
  subsystem: 'bge' | 'bt' | string;
  topic: string;
  practiceType: 'lab' | 'workshop' | 'field' | 'theoretical';
  content: {
    title: string;
    procedures: string[];
    dataTableSchema?: {
      columns: string[];
      sampleRows: number;
    };
    commonErrors: TroubleshootItem[];
    materials: string[];
    nomNorms?: string[];
  };
  source?: 'ai_generated' | 'manual';
  qualityScore: number;           // 0 - 100 (solo >= 80 se guarda)
  timesUsed?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface GenerationProgressState {
  planningId: string;
  blockIndex: number;
  phase: 'idle' | 'analyzing' | 'blueprint' | 'writing' | 'troubleshooting' | 'validating' | 'assembling' | 'completed' | 'failed';
  currentStep: string;
  percent: number;
  currentMission?: number;
  totalMissions?: number;
  qualityScore?: number;
  wordCount?: number;
  totalWords?: number;
  error?: string;
  /** Job que emitió este estado (permite monotonía de percent dentro de un mismo job). */
  jobId?: string;
  /** Inicio real del job, para cronómetro en vivo. */
  startedAt?: string;
  /** Fin real del job, para duración final. */
  completedAt?: string;
  /** Duración total calculada por el servidor o el cliente. */
  durationMs?: number;
  /** Intento actual (1 = primera corrida; 2+ = reencolado por enfriamiento). */
  attempts?: number;
  /** ISO de la próxima reanudación cuando el job espera enfriamiento de IA. */
  nextRetryAt?: string;
  updatedAt: string;
}

export interface BlockletHistoryEntry {
  version: number;
  generatedAt: string;
  totalPages: number;
  totalWords: number;
  qualityScore: number;
  qualityWarning: boolean;
}
