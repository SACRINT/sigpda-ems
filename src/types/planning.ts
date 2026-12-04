import type {
  EvidenciaDisciplinar,
  DocenteOverride,
  ProductoIntegrador,
} from '@/lib/curriculum-evidence-engine';
import type { PlanningExtraType } from '@/lib/planning-extras-types';

export type PlanningStatus = 'draft' | 'generated' | 'downloaded';

// Open string to support all subsystems (BGE, Digital, EMSAD, CECyTE, CBTIS, CBTA, CONALEP, DGB, etc.)
export type Subsystem = string;

export type CurriculumComponent = 'laboral' | 'fundamental' | 'ampliado' | 'ext_obligatorio' | 'ext_optativo' | 'ffeo' | 'ffe_optativa';

export interface KeyActivity {
  name: string;
  hours: number;
  order: number;
  corte?: string; // e.g. "Corte 1" | "Corte 2" | "Corte 3" (dosificación semestral)
}

export interface ExtractedPdfData {
  uacName: string;
  component?: string;
  learningOutcome: string;
  totalHours: number;
  activities: KeyActivity[];
  evidences: string[];
  rawText?: string;
  parseConfidence: 'high' | 'medium' | 'low' | 'failed';
  year?: number;
  cct?: string;
  contenidosFormativos?: Array<{
    order?: number;
    proposito?: string;
    progresion?: string;
    contenidos?: string[] | string;
    categorias?: string[];
    subcategorias?: string[];
    metas?: string[];
    /** Formato Bachillerato Técnico (módulos/submódulos) */
    actividad?: string;
    saberes?: string[];
  }> | null;
  carreraTecnica?: string;
  evidenciasEstructuradas?: EvidenciaDisciplinar[];
  teacherOverrides?: DocenteOverride;
  productoIntegrador?: ProductoIntegrador;
}

export interface PaecOperationalActivity {
  asignatura: string;
  actividad: string;
  propositoFormativo?: string;
  estrategiaDidactica?: string;
  semana?: string;
  fase?: string;
  progresion?: string;
  isPrescheduled: boolean; // true = proveniente de la tabla oficial del PAEC; false = sugerida o manual
}

export interface PaecParseResult {
  projectName: string | null;
  objective: string | null;
  problem: string | null;
  studentContext: string | null;
  schoolName: string | null;
  municipality: string | null;
  cct: string | null;
  isSuggestedProblem: boolean;
  planOperativo?: PaecOperationalActivity[];
}

export interface FechasCortes {
  corte1: string;
  corte2: string;
  corte3: string;
}

export interface TeacherContext {
  teacherName: string;
  directorName?: string;         // Nombre del director(a) del plantel (firma oficial)
  supervisorName?: string;       // Nombre del supervisor(a) de zona (Vo. Bo. oficial)
  schoolName: string;
  cct?: string;                  // Clave de Centro de Trabajo oficial
  locality?: string;             // Localidad o comunidad específica
  municipality: string;
  schoolZone?: string;           // Zona Escolar oficial (ej: 'Zona Escolar 086')
  state: string;                 // Estado (default "Puebla")
  region: string;                // Región administrativa / CORDE
  subsystem: Subsystem;
  groupInfo: string;
  applicationPeriod?: string;    // Período de aplicación (Ago-Dic 2026)
  fechasCortes?: FechasCortes;   // Fechas oficiales de los 3 cortes de evaluación
  paecProjectName?: string;      // Nombre del proyecto PAEC/PEC
  paecObjective?: string;        // Objetivo general del proyecto
  paecProblem: string;           // Problemática comunitaria (requerido)
  paecOperationalActivity?: PaecOperationalActivity | null; // Actividad principal del plan operativo
  paecOperationalActivities?: Array<PaecOperationalActivity & { corte?: 1 | 2 | 3 }>; // Trayectoria completa por corte
  usePaecActivity?: boolean;     // Switch para respetar e integrar la actividad del PAEC
  schoolResources?: string;      // Recursos del plantel
  studentContext: string;        // Caracterización de estudiantes
  metodologiaActiva?: string;    // ID de metodología activa (ej: 'abp', 'steam', 'abr')
}

export interface TransversalityItem {
  area: string;
  description: string;
}

export interface ActivityPhase {
  activities: string;
  processes: string;
  materials: string;
}

export interface KeyActivityPlan {
  name: string;
  contenidoFormativo?: string;
  hours: number;
  methodology: string;
  order?: number;
  corte?: string;
  apertura: ActivityPhase;
  ejecucion: ActivityPhase;
  conclusion: ActivityPhase;
  saberes?: {
    saber: string;       // Saber Teórico / Conceptual / Normativo NOM
    saberHacer: string;  // Saber Práctico / Procedimental en Taller o Laboratorio
    saberSer: string;    // Saber Actitudinal / Seguridad Industrial / Ética
  };
}

export interface RetoSituadoValidation {
  hasInfinitiveVerb: boolean;      // 1. Verbo en infinitivo
  hasLocalContext: boolean;        // 2. Contexto local/comunitario específico
  hasRealProblem: boolean;         // 3. Problemática o fenómeno real de la vida cotidiana
  hasCurricularAlignment: boolean; // 4. Alineado al propósito/progresión del programa
  score: number;                   // 0 a 4
  feedback: string[];
  isApproved: boolean;             // true si score === 4
  repairedText?: string;
}

export interface RetoSituado {
  titulo: string;
  verboInfinitivo: string;
  contextoLocal: string;
  problematicaReal: string;
  propositoCurricular: string;
  retoCompleto: string;
  validacion?: RetoSituadoValidation;
}

export interface DiagnosticoSituado3D {
  dimensionTerritorial: string;   // Geografía, dispersión, transporte, contexto comunitario
  dimensionPraxisJuvenil: string; // 44% estudiantes trabajadores, saberes empíricos, resiliencia
  dimensionAulaEdiems: string;    // Línea base EDIEMS/ESA (42% aciertos ingreso), BAP
}

export type ProcesoPensamientoTipo =
  | 'asombro'
  | 'problematizacion'
  | 'traduccion'
  | 'conceptualizacion'
  | 'razonamiento'
  | 'indagacion'
  | 'reflexion'
  | 'transferencia';

export interface ProcesoPensamientoFase {
  proceso: ProcesoPensamientoTipo;
  descripcion: string;
  actividadEstudiante: string;
  utilidadReal: string; // Garantía finlandesa: aplicación directa en la vida real
  garantiaDualOffline: string; // Alternativa analógica en aula (gis, papel bond, bitácora)
}

export interface BitacoraEstudianteRow {
  no: number;
  nombreEstudiante: string;
  // 50% Nivel de Proceso (Observación continua)
  participativo: boolean; // (1)
  dialogante: boolean;    // (2)
  cuestionador: boolean;  // (3)
  apoyo: boolean;         // (4)
  // 20% Evidencia Colectiva
  evidenciaColectivaCalificacion: number; // e.g. 0-10 o ponderado
  // 30% Evidencia Individual
  evidenciaIndividualCalificacion: number; // Bitácora + Ticket de Salida
  // Notas de Acompañamiento
  notasAcompanamiento: string;
}

export interface Bitacora502030 {
  uacName: string;
  corteEvaluativo: 'Corte 1' | 'Corte 2' | 'Corte 3';
  criterioProceso50: string;      // Rúbrica/criterios de observación
  evidenciaColectiva20: string;   // Nombre del friso, modelo o prototipo colectivo
  evidenciaIndividual30: string;  // Ticket de salida / bitácora reflexiva personal
  ticketSalidaPregunta: string;   // Pregunta detonadora del ticket de salida
  filasEstudiantes: BitacoraEstudianteRow[];
}

export interface EvaluationRow {
  type: string;
  agent: string;
  moment: string;
  evidence: string;
  instrument: string;
  percentage: number;
}

export type DUACategoria =
  | 'bap_sensorial'
  | 'bap_motriz'
  | 'ritmos_rezago'
  | 'sobresalientes';

export interface DUAAdjustment {
  id: string;
  categoria: DUACategoria;
  titulo: string;
  descripcion: string;
  estrategias: string[];
  evaluacionDiferenciada: string;
  recursos: string[];
}

export interface AjustesDUA {
  generadoEn: string;
  fuente: 'ia' | 'determinista' | 'manual';
  resumen: string;
  ajustes: DUAAdjustment[];
}

export interface GeneratedPlanningContent {
  // Section I - Admin Data (pre-filled from context)
  sectionI: {
    teacherName: string;
    directorName?: string;
    supervisorName?: string;
    uacName: string;
    semester: number;
    groups: string;
    schoolYear: string;
    applicationPeriod: string;
    estimatedSessions: string;
    component: string;
    totalHours: number;
    subsystem: string;
    schoolName?: string;
    cct?: string;
    schoolZone?: string;
    municipality?: string;
    period?: string;
    totalHoursWeekly?: number;
    totalHoursSemester?: number;
    paecOperationalActivity?: PaecOperationalActivity | null;
    metodologiaActiva?: string;
    fechasCortes?: FechasCortes;
  };
  // Section II - Curricular Intent
  sectionII: {
    purpose: string;
    learningOutcomes: string[];
    paecConnection: string;
    activities: KeyActivity[];
    retoSituado?: RetoSituado;
    diagnosticoSituado3D?: DiagnosticoSituado3D;
  };
  // Section III - Transversality
  sectionIII: {
    fundamentalCurriculum: TransversalityItem[];
    expandedCurriculum: TransversalityItem[];
  };
  // Section IV - Didactic Sequence
  sectionIV: {
    note: string;
    activities: KeyActivityPlan[];
    procesosPensamiento?: ProcesoPensamientoFase[];
  };
  // Section V - Formative Evaluation
  sectionV: {
    evaluationAgreement?: string; // Acuerdo de acreditación firmado con el grupo (Anexo 12)
    evaluations: EvaluationRow[];
    bitacora502030?: Bitacora502030;
  };
  // Section VI - Resources
  sectionVI: {
    studentMaterials: string[];
    teacherMaterials: string[];
    digital: string[];
    spaces: string[];
    references: string[];
  };
  // Section VII - Signatures (always empty template)
  sectionVII: Record<string, never>;
  // Ajustes razonables / Diseño Universal para el Aprendizaje (DUA)
  ajustesDUA?: AjustesDUA;
}

export interface Planning {
  id: string;
  teacherId: string;
  uacName: string;
  semester: number;
  component: CurriculumComponent;
  curriculumName: string;
  paecContext: string;
  paecOperationalActivity?: PaecOperationalActivity | null;
  extractedData: ExtractedPdfData | null;
  contentJson: GeneratedPlanningContent | null;
  status: PlanningStatus;
  createdAt: Date;
  updatedAt: Date;
  metodologiaActiva?: string;    // ID de metodología activa seleccionada por el docente
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  evaluationJson?: any | null;
  sequenceJson?: Record<number, SecuenciaBloque> | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workbooksJson?: Record<string, any> | null;
  projectBackboneJson?: import('./work-textbook').SemesterProjectBackbone | null;
}

export interface SecuenciaSesion {
  sessionNum: number;
  totalSessions: number;
  phase: 'Apertura' | 'Desarrollo' | 'Cierre';
  title: string;
  teachingActivity: string; // Rol del docente
  learningActivity: string; // Rol del estudiante
  evidence: string;         // Evidencia o producto formativo
  evaluation?: string;      // Criterio o instrumento formativo
  procesoPensamiento?: ProcesoPensamientoTipo; // 8 procesos de pensamiento
  utilidadReal?: string;    // Garantía finlandesa: aplicación directa en la vida real
  garantiaDualOffline?: string; // Alternativa análoga en aula (gis, papel bond, bitácora)
}

export interface SecuenciaBloque {
  blockIndex: number;
  blockName: string;
  hours: number;
  sessions: SecuenciaSesion[];
  updatedAt?: string;
}

export type SecuenciaCompleta = Record<number, SecuenciaBloque>;

export interface CreatePlanningInput {
  uacName: string;
  semester: number;
  component: CurriculumComponent;
  curriculumName?: string;
  extractedData: ExtractedPdfData;
  context: TeacherContext;
  metodologiaActiva?: string;    // ID de metodología activa seleccionada por el docente
}

export interface PlanningExtra {
  id: string;
  planningId: string;
  type: PlanningExtraType;
  rawTypeQuarantined?: string;
  title: string;
  keyIndex: number | null;
  contentText: string;
  createdAt: Date;
}

export interface ImageAsset {
  id: string;
  planningId: string;
  blockIndex: number;
  missionIndex: number;
  source: 'openverse' | 'synthetic_svg' | 'upload';
  externalId?: string | null;
  title: string;
  creator?: string | null;
  creatorUrl?: string | null;
  license: string;
  licenseUrl?: string | null;
  sourceUrl?: string | null;
  imageUrl: string;
  thumbnailUrl?: string | null;
  caption: string;
  width?: number | null;
  height?: number | null;
  createdAt: Date;
}
