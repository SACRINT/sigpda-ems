/**
 * student-content-model.ts — Modelo Canónico de Contenido de Estudiante
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 1 Spike)
 *
 * SSoT del contenido autodidacta para libros de texto escolares (MCCEMS 2026-2027).
 * Cumple estrictamente con la Salvedad Crítica del Gate 0 (§9):
 * - Voz dirigida exclusivamente al ESTUDIANTE en segunda persona ("tú").
 * - CERO etiquetas de docente ("Docente:", "Estudiante:").
 * - CERO verbos de instrucción de aula ("activar el interés", "verificar comprensión", "orientar el avance").
 * - Teoría real, ejemplos numéricos paso a paso, práctica con pistas y recursos de ampliación.
 */

import { z } from 'zod';
import type {
  AplicacionResuelta,
  EditorialQualityContractVersion,
  SessionPlan,
} from '@/types/work-textbook';
import {
  parseMaterialTokens,
  parseMaterialTokensWithFallback,
  stripMaterialTokensDeep,
} from '@/lib/materials/material-tokens';
import { formatSolvedExampleBlocks } from '@/lib/editorial/text-normalization';
import { composeSessionHeading } from '@/lib/editorial/topic-title-resolver';
import {
  DISCIPLINARY_DOMAIN_IDS,
  EditorialDisciplinaryUiSchema,
  type EditorialDisciplinaryUi,
} from '@/lib/editorial/disciplinary-ui';

// ============================================================================
// 1. Tipos e Interfaces Fundamentales
// ============================================================================

export type TipoContenidoBloque = 'parrafo' | 'formula' | 'definicion' | 'tabla';

export interface ContenidoBloque {
  tipo: TipoContenidoBloque;
  texto?: string;
  titulo?: string;
  formulaLatex?: string;
  columnas?: string[];
  filas?: string[][];
}

export interface EjemploResuelto {
  enunciado: string;
  pasos: string[];
}

export interface PracticaItem {
  enunciado: string;
  pista: string;
}

export type TipoRecurso = 'video' | 'web' | 'lectura';

export interface RecursoItem {
  titulo: string;
  url: string;
  tipo: TipoRecurso;
}

export interface SpotMaterial {
  nombre: string;
  archivo: string; // ej. "abaco.png" o "escena.webp" en public/images/materiales/
  pie?: string;
  anchoCm?: number; // Máximo permitido: 4.2 cm (>= 300 DPI a 512x512)
}

export const EditorialSceneSchema = z.object({
  id: z.string().min(3),
  domainId: z.enum(DISCIPLINARY_DOMAIN_IDS),
  archetype: z.enum(['portada', 'concepto', 'practica', 'comunidad']),
  role: z.enum([
    'block_cover',
    'mission_1',
    'mission_2',
    'mission_3',
    'mission_4',
    'slides_hero',
    'slides_concept',
    'infographic_activity',
  ]),
  crop: z.enum(['full', 'top_band', 'horizontal_editorial', 'detail_right']),
  relativePath: z
    .string()
    .regex(/^\/images\/escenas\/.+\.(webp|png)$/i, 'La escena editorial debe ser .webp o .png bajo /images/escenas/'),
  alt: z.string().min(5),
  aspectRatio: z.enum(['16:9', '4:5']),
});

export type EditorialScene = z.infer<typeof EditorialSceneSchema>;

export const ActiveSpaceSchema = z.object({
  kind: z.enum(['writing_lines', 'data_table', 'code_box']),
  title: z.string().min(3),
  lines: z.number().int().min(2).max(8).optional(),
  headers: z.array(z.string().min(1)).min(2).max(5).optional(),
  rows: z.number().int().min(2).max(7).optional(),
  language: z.string().optional(),
  starterCode: z.string().optional(),
});

export type ActiveSpaceItem = z.infer<typeof ActiveSpaceSchema>;

export const EmbeddedDiagramSchema = z.object({
  title: z.string().min(3),
  caption: z.string().optional(),
  svg: z.string().includes('<svg'),
});

export type EmbeddedDiagram = z.infer<typeof EmbeddedDiagramSchema>;

export const DigitalToolQrSchema = z.object({
  name: z.string().min(2),
  url: z.string().url(),
  description: z.string().min(4),
  svg: z.string().includes('<svg'),
});

export type DigitalToolQr = z.infer<typeof DigitalToolQrSchema>;

export const GuidedRootInquiryAxisSchema = z.enum([
  'origen',
  'problema_inicial',
  'supuestos_limites',
  'evidencia_huecos',
  'intereses_sesgos',
  'consecuencias_criticas',
  'alternativas',
]);

export type GuidedRootInquiryAxis = z.infer<typeof GuidedRootInquiryAxisSchema>;

/**
 * PR 4.6 · Cápsula opcional «Para ir a la raíz · Aprende a Preguntar» (Plan v2 aprobado).
 * Complementa (nunca sustituye) la explicación base del libro; no es evaluable por defecto.
 */
export const GuidedRootInquirySchema = z.object({
  heading: z.string().min(5),
  optionalTag: z.string().min(5),
  inquiryAxes: z.array(GuidedRootInquiryAxisSchema).min(2).max(3),
  guidedPrompt: z.string().min(30),
  epistemicWarning: z.string().min(20),
  criticalVerification: z.array(z.string().min(10)).min(2).max(3),
  offlineAlternative: z.string().min(20),
  privacyReminder: z.string().min(10).optional(),
  teacherMediationTip: z.string().optional(),
});

export type GuidedRootInquiry = z.infer<typeof GuidedRootInquirySchema>;

export const StudentMissionFramingSchema = z.object({
  blockNumber: z.number().int().positive(),
  missionIndex: z.number().int().positive(),
  title: z.string().min(3),
  stageLabel: z.string().min(3),
  startSession: z.number().int().positive(),
  endSession: z.number().int().positive(),
  realLifeContext: z.string().optional(),
  scene: EditorialSceneSchema.optional(),
  trafficLight: z
    .object({
      green: z.string(),
      yellow: z.string(),
      red: z.string(),
    })
    .optional(),
});

export type StudentMissionFraming = z.infer<typeof StudentMissionFramingSchema>;

export const StudentProjectSectionSchema = z.object({
  blockNumber: z.number().int().positive(),
  blockName: z.string().min(3),
  afterSession: z.number().int().positive().optional(),
  artifactName: z.string().min(3),
  communityUtility: z.string().min(5),
  requiredMaterials: z.array(z.string()).default([]),
  phases: z
    .array(
      z.object({
        phaseNum: z.number().int().positive(),
        title: z.string().min(2),
        allocatedHours: z.number().nonnegative(),
        deliverables: z.array(z.string()).default([]),
        instructions: z.string().min(3),
      }),
    )
    .default([]),
  technicalSpecs: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  registrationFormat: z.string().optional(),
});

export type StudentProjectSection = z.infer<typeof StudentProjectSectionSchema>;

export const StudentEvaluationSectionSchema = z.object({
  blockNumber: z.number().int().positive(),
  blockName: z.string().min(3),
  afterSession: z.number().int().positive().optional(),
  rubric: z
    .array(
      z.object({
        criterion: z.string().min(2),
        weightPercent: z.number().nonnegative(),
        levels: z.array(
          z.object({
            levelName: z.string().min(2),
            points: z.number().nonnegative(),
            descriptor: z.string().min(2),
          }),
        ),
      }),
    )
    .default([]),
  checklist: z
    .array(
      z.object({
        item: z.string().min(3),
        category: z.string().min(2),
      }),
    )
    .default([]),
  reflectionPrompts: z.array(z.string().min(4)).default([]),
  quizQuestions: z
    .array(
      z.object({
        questionNumber: z.number().int().positive(),
        scenario: z.string(),
        question: z.string().min(4),
        options: z.array(z.string()).optional(),
      }),
    )
    .default([]),
});

export type StudentEvaluationSection = z.infer<typeof StudentEvaluationSectionSchema>;

export const ProjectPieceMapItemSchema = z.object({
  sessionNumber: z.number().int().positive(),
  previousSessionInput: z.string().min(4),
  dailyAdvance: z.string().min(4),
  productDeliverable: z.string().min(4),
  closingInstrumentId: z.string().optional(),
  achievementCriterion: z.string().min(4),
  finalArtifactContribution: z.string().min(4),
});

export type ProjectPieceMapItem = z.infer<typeof ProjectPieceMapItemSchema>;

export const BlockProjectMapSchema = z.object({
  blockNumber: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  firstSession: z.number().int().positive(),
  semesterProjectTitle: z.string().min(3),
  blockMilestoneTitle: z.string().min(3),
  blockDeliverableName: z.string().min(3),
  assemblySummary: z.string().min(4),
  sessionsPerBlock: z.number().int().positive(),
  pieces: z.array(ProjectPieceMapItemSchema).min(1),
});

export type BlockProjectMap = z.infer<typeof BlockProjectMapSchema>;

export type { AplicacionResuelta, EditorialQualityContractVersion };

export interface StudentSession {
  numero: number;
  contractVersion?: EditorialQualityContractVersion;
  titulo: string;
  objetivo: string;
  motivacion: string;
  saberesPrevios: string;
  contenido: ContenidoBloque[];
  ejemploResuelto: EjemploResuelto;
  practica: PracticaItem[];
  aplicacionResuelta?: AplicacionResuelta;
  aplicacion: string;
  autoevaluacion: string[];
  recursos: RecursoItem[];
  materialSpot?: SpotMaterial;
  sidenote?: string;
  productoIntegrador?: string;
  embeddedDiagram?: EmbeddedDiagram;
  digitalToolQr?: DigitalToolQr;
  activeSpaces?: ActiveSpaceItem[];
  guidedRootInquiry?: GuidedRootInquiry;
}

export const PrintEditionConfigSchema = z.object({
  enabled: z.boolean().default(false),
  bleedMm: z.number().min(0).max(10).default(3),
  cropMarks: z.boolean().default(true),
  spineLabel: z.string().optional(),
  includeColophonSpine: z.boolean().default(true),
});

export type PrintEditionConfig = z.infer<typeof PrintEditionConfigSchema>;

export const ChunkRenderFrontmatterSessionSchema = z.object({
  numero: z.number().int().positive(),
  titulo: z.string().min(1),
  objetivo: z.string().min(1),
});

export const ChunkRenderConfigSchema = z.object({
  includeCover: z.boolean().default(true),
  includeFrontmatter: z.boolean().default(true),
  includeTrailingSections: z.boolean().default(true),
  startPageNumber: z.number().int().positive().default(1),
  startSessionNumber: z.number().int().positive().default(1),
  frontmatterSessions: z.array(ChunkRenderFrontmatterSessionSchema).optional(),
  chunkIndex: z.number().int().nonnegative().optional(),
  totalChunks: z.number().int().positive().optional(),
});

export type ChunkRenderConfig = z.infer<typeof ChunkRenderConfigSchema>;

export interface StudentChapter {
  uac: string;
  bloque: string;
  semestre: number | string;
  cicloEscolar: string;
  plantel: string;
  cct: string;
  zonaEscolar: string;
  subsecretaria?: string;
  editorialSubtitle?: string;
  disciplinaUi?: EditorialDisciplinaryUi;
  coverScene?: EditorialScene;
  missions?: StudentMissionFraming[];
  projectSections?: StudentProjectSection[];
  evaluationSections?: StudentEvaluationSection[];
  projectMaps?: BlockProjectMap[];
  printEdition?: PrintEditionConfig;
  chunkRender?: ChunkRenderConfig;
  sesiones: StudentSession[];
}

// ============================================================================
// 2. Esquemas Zod para Validación en Runtime
// ============================================================================

export const ContenidoBloqueSchema = z.object({
  tipo: z.enum(['parrafo', 'formula', 'definicion', 'tabla']),
  texto: z.string().optional().default(''),
  titulo: z.string().optional(),
  formulaLatex: z.string().optional(),
  columnas: z.array(z.string()).optional(),
  filas: z.array(z.array(z.string())).optional(),
});

export const EjemploResueltoSchema = z.object({
  enunciado: z.string().min(10, 'El enunciado del ejemplo debe ser detallado'),
  pasos: z
    .array(z.string().min(5))
    .min(2, 'El ejemplo resuelto debe tener al menos 2 pasos numerados'),
});

export const LEGACY_V2_NARRATIVE_MIN_WORDS = 40;
export const LEGACY_V2_NARRATIVE_MIN_CHARS = 200;

/**
 * Excepción explícita y acotada SOLO para lectura/exportación de libros heredados `v2`
 * ya persistidos en Neon (5 de 24 planeaciones tienen 12 sesiones: 11 de 1 paso real y
 * 1 narrativa sin marcadores de paso de 59 palabras / 401 caracteres en Actividades
 * Artísticas y Culturales block_1 s6, antes ocultas por el relleno sintético eliminado en
 * PR 4.7.1). Si `pasos` está vacío, exige enunciado narrativo sustantivo (>= 40 palabras
 * y >= 200 caracteres) para impedir ejemplos vacíos o triviales.
 * Nunca se usa en `v3` ni relaja `EjemploResueltoSchema` / `StudentSessionSchema`.
 */
export const LegacyV2EjemploResueltoSchema = z
  .object({
    enunciado: z.string().min(10, 'El enunciado del ejemplo debe ser detallado'),
    pasos: z.array(z.string().min(5)),
  })
  .superRefine((ejemplo, ctx) => {
    if (ejemplo.pasos.length === 0) {
      const trimmed = ejemplo.enunciado.trim();
      const words = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
      if (words < LEGACY_V2_NARRATIVE_MIN_WORDS || trimmed.length < LEGACY_V2_NARRATIVE_MIN_CHARS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Ejemplo narrativo legacy v2 sin pasos requiere enunciado de al menos ${LEGACY_V2_NARRATIVE_MIN_WORDS} palabras y ${LEGACY_V2_NARRATIVE_MIN_CHARS} caracteres (recibido: ${words} palabras, ${trimmed.length} caracteres)`,
          path: ['enunciado'],
        });
      }
    }
  });

export const PracticaItemSchema = z.object({
  enunciado: z.string().min(10, 'El enunciado del ejercicio debe tener datos concretos'),
  pista: z.string().min(5, 'La pista debe dar una orientación sin revelar la solución'),
});

export const RecursoItemSchema = z.object({
  titulo: z.string().min(3),
  url: z.string().url('La URL del recurso debe ser válida'),
  tipo: z.enum(['video', 'web', 'lectura']),
});

export const SpotMaterialSchema = z.object({
  nombre: z.string(),
  archivo: z.string().regex(/\.(png|webp)$/i, 'El asset debe ser un archivo .png o .webp'),
  pie: z.string().optional(),
  anchoCm: z.number().max(4.2, 'El ancho del asset spot no puede superar 4.2 cm (>= 300 DPI)').optional(),
});

export const EditorialQualityContractVersionSchema = z.enum(['v2', 'v3']);

export const AplicacionResueltaSchema = z.object({
  planteamiento: z
    .string()
    .min(20, 'El planteamiento de la aplicación resuelta debe describir actor, contexto y datos o fuente'),
  pasos: z
    .array(z.string().min(10, 'Cada paso de la aplicación resuelta debe incluir desarrollo explícito'))
    .min(3, 'La aplicación resuelta requiere al menos 3 pasos concretos'),
  resultado: z
    .string()
    .min(10, 'La aplicación resuelta debe declarar un resultado o decisión concreta'),
  verificacion: z
    .string()
    .min(10, 'La aplicación resuelta debe explicar cómo se verifica el resultado'),
});

export const APLICACION_RESUELTA_MIN_WORDS = 100;
export const APLICACION_RESUELTA_MAX_WORDS = 140;
export const APLICACION_RESUELTA_MAX_JACCARD_OVERLAP = 0.5;

/**
 * SSoT determinista del contrato `aplicacionResuelta` (v3): valida presencia,
 * esquema (3+ pasos), rango exacto de palabras [100, 140] y anti-duplicación
 * (Jaccard < 0.5) respecto a `ejemploResuelto`. Usado en sharding, finalizer y compose.
 */
export function validateAplicacionResueltaContract(
  plan: Pick<SessionPlan, 'aplicacionResuelta' | 'ejemploResuelto'>,
  options?: { minWords?: number; maxWords?: number; maxJaccardOverlap?: number }
): string[] {
  const ar = plan.aplicacionResuelta;
  if (!ar) {
    return [
      'falta aplicacionResuelta obligatoria en contrato v3 (planteamiento, 3 pasos, resultado y verificacion en 100–140 palabras sobre un caso distinto)',
    ];
  }
  const parsed = AplicacionResueltaSchema.safeParse(ar);
  if (!parsed.success) {
    return parsed.error.issues.map(
      (issue) => `aplicacionResuelta.${issue.path.join('.') || 'root'}: ${issue.message}`
    );
  }

  const issues: string[] = [];
  const { planteamiento, pasos, resultado, verificacion } = parsed.data;
  const fullText = [planteamiento, ...pasos, resultado, verificacion].join(' ').trim();
  const words = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;
  const minWords = options?.minWords ?? APLICACION_RESUELTA_MIN_WORDS;
  const maxWords = options?.maxWords ?? APLICACION_RESUELTA_MAX_WORDS;
  if (words < minWords) {
    issues.push(`aplicacionResuelta tiene ${words} palabras (mínimo ${minWords})`);
  } else if (words > maxWords) {
    issues.push(`aplicacionResuelta tiene ${words} palabras (máximo ${maxWords})`);
  }

  const maxOverlap = options?.maxJaccardOverlap ?? APLICACION_RESUELTA_MAX_JACCARD_OVERLAP;
  const normTokens = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((tok) => tok.length >= 4);
  const ejSet = new Set(normTokens(plan.ejemploResuelto || ''));
  const arSet = new Set(normTokens(fullText));
  if (ejSet.size > 0 && arSet.size > 0) {
    let overlap = 0;
    for (const tok of arSet) {
      if (ejSet.has(tok)) overlap++;
    }
    const union = ejSet.size + arSet.size - overlap;
    if (union > 0 && overlap / union >= maxOverlap) {
      issues.push(
        'aplicacionResuelta duplica el caso de ejemploResuelto (debe resolver un caso completamente distinto)'
      );
    }
  }

  return issues;
}

const StudentSessionBaseShape = {
  numero: z.number().int().positive(),
  contractVersion: EditorialQualityContractVersionSchema.optional(),
  titulo: z.string().min(5),
  objetivo: z.string().min(10, 'El objetivo debe describir lo que el estudiante va a aprender'),
  motivacion: z.string().min(20, 'La motivación situada debe presentar un caso real o detonador'),
  saberesPrevios: z.string().min(10),
  contenido: z.array(ContenidoBloqueSchema).min(1, 'La sesión debe contener teoría real'),
  ejemploResuelto: EjemploResueltoSchema,
  practica: z.array(PracticaItemSchema).min(1, 'Debe incluir al menos un ejercicio práctico'),
  aplicacionResuelta: AplicacionResueltaSchema.optional(),
  aplicacion: z.string().min(15, 'Debe incluir aplicación a la vida real'),
  autoevaluacion: z.array(z.string()).min(2, 'Debe incluir al menos 2 puntos de autoevaluación'),
  recursos: z.array(RecursoItemSchema).min(1, 'Debe incluir al menos 1 recurso de ampliación'),
  materialSpot: SpotMaterialSchema.optional(),
  sidenote: z.string().optional(),
  productoIntegrador: z.string().optional(),
  embeddedDiagram: EmbeddedDiagramSchema.optional(),
  digitalToolQr: DigitalToolQrSchema.optional(),
  activeSpaces: z.array(ActiveSpaceSchema).optional(),
  guidedRootInquiry: GuidedRootInquirySchema.optional(),
};

export const StudentSessionSchema = z.object(StudentSessionBaseShape).superRefine((session, ctx) => {
  const isV3Session =
    session.contractVersion === 'v3' || session.aplicacionResuelta !== undefined;
  if (isV3Session) {
    if (session.ejemploResuelto.pasos.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'El ejemplo resuelto v3 requiere al menos 2 pasos numerados ("Paso N:")',
        path: ['ejemploResuelto', 'pasos'],
      });
    }
    if (session.practica.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La sesión v3 requiere al menos 2 ejercicios prácticos',
        path: ['practica'],
      });
    }
    if (!session.aplicacionResuelta) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'V3_QUALITY_INCOMPLETE: aplicacionResuelta requerida en sesión v3',
        path: ['aplicacionResuelta'],
      });
    }
  }
});

/**
 * Excepción explícita de compatibilidad SOLO para sesiones heredadas `v2` ya persistidas
 * cuyo `ejemploResuelto` real tiene < 2 pasos. Rechaza estrictamente cualquier sesión `v3`.
 */
export const LegacyV2StudentSessionSchema = z.object({
  ...StudentSessionBaseShape,
  contractVersion: z.literal('v2').optional(),
  ejemploResuelto: LegacyV2EjemploResueltoSchema,
  aplicacionResuelta: z.undefined().optional(),
});

export const StudentChapterSchema = z.object({
  uac: z.string().min(3),
  bloque: z.string().min(3),
  semestre: z.union([z.number(), z.string()]),
  cicloEscolar: z.string().min(4),
  plantel: z.string().min(3),
  cct: z.string().min(5),
  zonaEscolar: z.string().min(3),
  subsecretaria: z.string().optional(),
  editorialSubtitle: z.string().optional(),
  disciplinaUi: EditorialDisciplinaryUiSchema.optional(),
  coverScene: EditorialSceneSchema.optional(),
  missions: z.array(StudentMissionFramingSchema).optional(),
  projectSections: z.array(StudentProjectSectionSchema).optional(),
  evaluationSections: z.array(StudentEvaluationSectionSchema).optional(),
  projectMaps: z.array(BlockProjectMapSchema).optional(),
  printEdition: PrintEditionConfigSchema.optional(),
  chunkRender: ChunkRenderConfigSchema.optional(),
  sesiones: z
    .array(z.union([StudentSessionSchema, LegacyV2StudentSessionSchema]))
    .min(1, 'El capítulo debe contener sesiones'),
}).superRefine((chapter, ctx) => {
  // Invariante Load-Bearing anti-F11: continuidad estricta start..start+N-1 sin omisiones ni desorden
  const startNum = chapter.chunkRender?.startSessionNumber ?? 1;
  for (let i = 0; i < chapter.sesiones.length; i++) {
    const s = chapter.sesiones[i];
    const expectedNum = startNum + i;
    if (s.numero !== expectedNum) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Discontinuidad en numeración de sesiones (anti-F11): se esperaba sesión ${expectedNum} pero se encontró ${s.numero}`,
        path: ['sesiones', i, 'numero'],
      });
    }
  }
});

// ============================================================================
// 3. Guardrails de Contenido — Filtro Anti-Voz de Docente (Salvedad Crítica §9)
// ============================================================================

export const FORBIDDEN_TEACHER_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bDocente\s*:/i, label: 'Etiqueta de rol "Docente:"' },
  { regex: /\bEstudiante\s*:/i, label: 'Etiqueta de rol "Estudiante:"' },
  { regex: /activar\s+el\s+inter[eé]s/i, label: 'Instrucción docente "activar el interés"' },
  { regex: /verificar\s+comprensi[oó]n/i, label: 'Instrucción docente "verificar comprensión"' },
  { regex: /orientar\s+el\s+avance/i, label: 'Instrucción docente "orientar el avance"' },
  { regex: /plantear\s+la\s+situaci[oó]n/i, label: 'Instrucción docente "plantear la situación"' },
  { regex: /retomar\s+el\s+desaf[ií]o/i, label: 'Instrucción docente "retomar el desafío"' },
  { regex: /exponer\s+y\s+problematizar/i, label: 'Instrucción docente "exponer y problematizar"' },
];

export interface ValidationViolation {
  campo: string;
  patron: string;
  fragmento: string;
}

export interface StudentContentValidationResult {
  isValid: boolean;
  violations: ValidationViolation[];
  errors: string[];
}

/**
 * Escanea recursivamente cualquier estructura de datos en búsqueda de marcas
 * o instrucciones dirigidas al maestro en lugar del estudiante.
 */
function scanForTeacherVoice(obj: unknown, path: string, violations: ValidationViolation[]): void {
  if (typeof obj === 'string') {
    for (const { regex, label } of FORBIDDEN_TEACHER_PATTERNS) {
      if (regex.test(obj)) {
        const match = obj.match(regex);
        violations.push({
          campo: path,
          patron: label,
          fragmento: match ? match[0] : label,
        });
      }
    }
    return;
  }

  if (Array.isArray(obj)) {
    obj.forEach((item, index) => scanForTeacherVoice(item, `${path}[${index}]`, violations));
    return;
  }

  if (obj !== null && typeof obj === 'object') {
    for (const [key, value] of Object.entries(obj)) {
      scanForTeacherVoice(value, path ? `${path}.${key}` : key, violations);
    }
  }
}

/**
 * Valida un capítulo completo asegurando que cumpla el esquema Zod
 * y que no contenga ninguna marca de voz de docente.
 */
export function validateStudentChapter(chapter: unknown): StudentContentValidationResult {
  const parseResult = StudentChapterSchema.safeParse(chapter);
  const errors: string[] = [];

  if (!parseResult.success) {
    for (const issue of parseResult.error.issues) {
      errors.push(`${issue.path.join('.')}: ${issue.message}`);
    }
  }

  const violations: ValidationViolation[] = [];
  scanForTeacherVoice(chapter, 'chapter', violations);

  if (violations.length > 0) {
    for (const v of violations) {
      errors.push(`Voz docente detectada en ${v.campo}: ${v.patron} ('${v.fragmento}')`);
    }
  }

  return {
    isValid: errors.length === 0 && violations.length === 0,
    violations,
    errors,
  };
}

export class StudentContentValidationError extends Error {
  public readonly violations: ValidationViolation[];
  public readonly errors: string[];

  constructor(message: string, violations: ValidationViolation[], errors: string[]) {
    super(message);
    this.name = 'StudentContentValidationError';
    this.violations = violations;
    this.errors = errors;
  }
}

/**
 * Lanza un error de validación descriptivo si el contenido no es puramente para estudiante.
 */
export function assertValidStudentChapter(chapter: unknown): asserts chapter is StudentChapter {
  const result = validateStudentChapter(chapter);
  if (!result.isValid) {
    throw new StudentContentValidationError(
      `El capítulo contiene marcas inválidas o no cumple el modelo de estudiante:\n${result.errors.join('\n')}`,
      result.violations,
      result.errors,
    );
  }
}

// ============================================================================
// 4. Adaptador Bidireccional OpenCode (SessionPlan <-> StudentSession) — H-03
// ============================================================================

/**
 * Convierte un bloque de texto plano o markdown generado por los writers de OpenCode
 * en bloques estructurados ContenidoBloque[] requeridos por el motor editorial Typst.
 */
export function parseContenidoToBloques(rawContenido: string): ContenidoBloque[] {
  if (!rawContenido || typeof rawContenido !== 'string') {
    return [{ tipo: 'parrafo', texto: '' }];
  }

  const rawParagraphs = rawContenido
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (rawParagraphs.length === 0) {
    return [{ tipo: 'parrafo', texto: rawContenido.trim() }];
  }

  return rawParagraphs.map((parrafo) => {
    // Detección de fórmulas en display o bloques matemáticos
    if (/^\$\$[\s\S]+\$\$$/.test(parrafo) || /^\\\[[\s\S]+\\\]$/.test(parrafo)) {
      const cleanMath = parrafo.replace(/^\$\$|^\$\$\$|\$\$$|\\\[|\\\]/g, '').trim();
      return { tipo: 'formula', texto: cleanMath };
    }

    // Detección de definiciones formales
    if (/^(definici[oó]n|concepto|propiedad)\b/i.test(parrafo)) {
      const match = parrafo.match(/^(definici[oó]n|concepto|propiedad)\s*(?:[:\-–]\s*(.+?))?[:\-–]\s*(.+)$/i);
      if (match) {
        return {
          tipo: 'definicion',
          titulo: match[2]?.trim() || match[1]?.trim() || 'Definición Formal',
          texto: match[3]?.trim() || parrafo,
        };
      }
      return { tipo: 'definicion', titulo: 'Definición', texto: parrafo };
    }

    return { tipo: 'parrafo', texto: parrafo };
  });
}

/**
 * Error explícito fail-closed cuando `ejemploResuelto` viene vacío o ausente.
 * Prohibido inventar ejemplos o pasos genéricos en silencio (PR 4.7.1).
 */
export class MissingWorkedExampleError extends Error {
  constructor(message = 'Falta ejemploResuelto real en la sesión; no se permite sintetizar un ejemplo genérico.') {
    super(message);
    this.name = 'MissingWorkedExampleError';
  }
}

type SessionContractLike = {
  contractVersion?: string;
  aplicacionResuelta?: unknown;
  aplicacion_resuelta?: unknown;
  resolvedApplication?: unknown;
};

type WorkbookContractLike = {
  contractVersion?: string;
  missions?: Array<{ sessionPlans?: Array<SessionContractLike> }>;
};

/**
 * Resuelve la versión de contrato de una sesión sin permitir downgrade silencioso v3 → v2:
 * si `contractVersion === 'v3'` O si el plan persistido trae `aplicacionResuelta` (o sus
 * alias), se interpreta como `'v3'` incluso cuando `contractVersion` falte.
 * Los planes antiguos sin `contractVersion` ni `aplicacionResuelta` siguen leyendo como `'v2'`.
 */
export function resolveSessionContractVersion(
  plan: SessionContractLike | null | undefined,
): EditorialQualityContractVersion {
  if (!plan) return 'v2';
  if (plan.contractVersion === 'v3') return 'v3';
  if (
    plan.aplicacionResuelta !== undefined ||
    plan.aplicacion_resuelta !== undefined ||
    plan.resolvedApplication !== undefined
  ) {
    return 'v3';
  }
  return 'v2';
}

/**
 * Resuelve la versión de contrato de un bloque/workbook sin permitir downgrade silencioso:
 * si el bloque declara `contractVersion === 'v3'` O contiene al menos una sesión `'v3'`
 * (incluyendo presencia de `aplicacionResuelta`), el bloque se trata como `'v3'`.
 */
export function resolveWorkbookContractVersion(
  workbook: WorkbookContractLike | null | undefined,
): EditorialQualityContractVersion {
  if (!workbook) return 'v2';
  if (workbook.contractVersion === 'v3') return 'v3';
  const plans = (workbook.missions ?? []).flatMap((m) => m?.sessionPlans ?? []);
  if (plans.some((p) => resolveSessionContractVersion(p) === 'v3')) return 'v3';
  return 'v2';
}

/**
 * Validación ESTRICTA de contrato `v3` completo (PR 4.7.3):
 * exige al menos 1 sesión y que TODAS las sesiones del bloque sean `v3`
 * (prohíbe aceptar bloques mixtos v2/v3 o bloques vacíos como `v3`).
 *
 * NO modifica `resolveWorkbookContractVersion` (que mantiene semántica fail-closed
 * para impedir downgrade silencioso a legado en bloques parciales).
 */
export function isWorkbookFullyV3(
  workbook: WorkbookContractLike | null | undefined,
): boolean {
  if (!workbook) return false;
  const plans = (workbook.missions ?? []).flatMap((m) =>
    Array.isArray(m?.sessionPlans) ? m.sessionPlans : [],
  );
  if (plans.length === 0) return false;
  return plans.every((p) => resolveSessionContractVersion(p) === 'v3');
}

/**
 * Determina si un conjunto de bloques en alcance de exportación (bloque individual o
 * compendio semestral) pertenece al contrato `v3`. Si cualquiera de los bloques o el
 * workbook de respaldo es `v3`, la exportación es estrictamente fail-closed (nunca fallback legado).
 */
export function isWorkbooksScopeV3(
  scopedWorkbooks: Record<string, { current?: WorkbookContractLike | null } | undefined> | null | undefined,
  fallbackWorkbook?: WorkbookContractLike | null,
): boolean {
  if (resolveWorkbookContractVersion(fallbackWorkbook) === 'v3') return true;
  if (!scopedWorkbooks) return false;
  for (const entry of Object.values(scopedWorkbooks)) {
    if (resolveWorkbookContractVersion(entry?.current) === 'v3') return true;
  }
  return false;
}

/**
 * Convierte una cadena de ejemplo resuelto en el formato estructurado
 * { enunciado: string, pasos: string[] } requerido por el motor editorial.
 * Fail-closed: si el ejemplo está vacío lanza `MissingWorkedExampleError` y
 * nunca rellena pasos faltantes con texto genérico.
 *
 * Cuando `options.strictV3` es `true`, exige marcadores explícitos `"Paso N"` y
 * JAMÁS deriva pasos heurísticamente desde oraciones sueltas ni listas genéricas.
 */
export function parseEjemploResuelto(
  rawEjemplo: string,
  options?: { strictV3?: boolean },
): EjemploResuelto {
  if (!rawEjemplo || typeof rawEjemplo !== 'string' || !rawEjemplo.trim()) {
    throw new MissingWorkedExampleError();
  }

  const strictV3 = options?.strictV3 === true;

  // Expand inline step markers ("... Paso 1: ... Paso 2: ...") into separate segments
  const normalizedRaw = formatSolvedExampleBlocks(rawEjemplo);

  const lines = normalizedRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const hasExplicitPasoMarkers = lines.some((l) => /^paso\s*\d+\s*[:.\-–]?/i.test(l));
  const pasoRegex =
    strictV3 || hasExplicitPasoMarkers
      ? /^paso\s*\d+\s*[:.\-–]?\s*(.+)$/i
      : /^(?:paso\s*\d+\s*[:.\-–]?|\d+[.)\-]|[-*•])\s*(.+)$/i;

  const pasos: string[] = [];
  const enunciadoLines: string[] = [];

  const cleanPasoText = (raw: string): string =>
    raw
      .replace(/^[\s•*\-–—.:;]+/, '')
      .replace(/:\s*:/g, ':')
      .replace(/\s+/g, ' ')
      .trim();

  const barePasoLabelRe = /^paso\s*\d+\s*[:.\-–—\s]*$/i;
  let prevWasBarePaso = false;

  for (const line of lines) {
    if (barePasoLabelRe.test(line)) {
      prevWasBarePaso = true;
      continue;
    }
    const match = line.match(pasoRegex);
    if (match) {
      prevWasBarePaso = false;
      const cleanedPaso = cleanPasoText(match[1]);
      if (cleanedPaso) pasos.push(cleanedPaso);
      continue;
    }
    if (prevWasBarePaso) {
      prevWasBarePaso = false;
      const cleanedBody = cleanPasoText(line);
      if (cleanedBody) {
        pasos.push(cleanedBody);
        continue;
      }
    }
    prevWasBarePaso = false;
    if (pasos.length === 0) {
      enunciadoLines.push(line);
    } else {
      const cleanedLine = cleanPasoText(line);
      if (!cleanedLine) continue;
      const prev = pasos[pasos.length - 1];
      const hasUnclosedParen = (prev.match(/\(/g) || []).length > (prev.match(/\)/g) || []).length;
      const endsWithOperator = /[=+\-*/×÷^(]$/.test(prev.trimEnd());
      const sep = !hasUnclosedParen && !endsWithOperator && !/[.:;?!]$/.test(prev) && /^\d+[.)]/.test(cleanedLine) ? '; ' : ' ';
      pasos[pasos.length - 1] = `${prev}${sep}${cleanedLine}`;
    }
  }

  let enunciado =
    enunciadoLines
      .join(' ')
      .replace(/^(?:planteamiento|problema|situaci[oó]n|enunciado)\s*:\s*/i, '')
      .trim() || (pasos.length > 0 ? pasos.shift()! : rawEjemplo.slice(0, 140).trim());

  // En legado v2 (strictV3 = false), si no hubo marcadores "Paso N", deriva segmentos reales
  // desde las oraciones propias del ejemplo. En v3 (strictV3 = true) se prohíbe derivar pasos
  // desde oraciones: debe incluir marcadores "Paso N" explícitos o fallar cerrado.
  if (!strictV3 && pasos.length === 0 && enunciado.length > 80) {
    const sentences = enunciado
      .split(/(?<=[.?!])\s+(?=[A-ZÁÉÍÓÚÑ¿¡0-9])/)
      .map((s) => s.trim())
      .filter((s) => s.length > 12);
    if (sentences.length >= 3) {
      enunciado = sentences[0];
      for (const s of sentences.slice(1, 5)) {
        pasos.push(s);
      }
    } else if (sentences.length === 2) {
      enunciado = sentences[0];
      pasos.push(sentences[1]);
    }
  }

  // Fail-closed: no inventar pasos genéricos de relleno si el ejemplo tiene < 2 pasos reales;
  // EjemploResueltoSchema / gate v3 rechazarán el plan incompleto para reparación dirigida.
  return { enunciado, pasos };
}

/**
 * Adapta un SessionPlan generado por los writers de OpenCode en una StudentSession
 * compatible con el compilador editorial de Typst (Fase 3/5).
 *
 * Paridad Libro ↔ Plan: traduce los tokens [[material:...]] a su etiqueta humana
 * antes de validar, para que el libro del estudiante nunca muestre sintaxis cruda.
 */
/**
 * Límite del título de sesión (banner y Mapa de Sesiones). El corte es por
 * palabra con "…" — nunca a media palabra. Medición real de los 72 planes
 * (2026-10-19): max=222, p95=205, media=152 chars ("Sesión N: " + objetivo);
 * con 150 se cortaba ~la mitad de los títulos, por lo que el límite ahora
 * asegura el 100% de los objetivos actuales con margen de crecimiento.
 */
const TITULO_SESION_MAX = 300;

function tituloDeSesion(numero: number, objetivo: unknown): string {
  const full = composeSessionHeading({
    number: numero,
    objective: objetivo == null ? '' : String(objetivo),
  });
  if (full.length <= TITULO_SESION_MAX) return full;
  const corte = full.slice(0, TITULO_SESION_MAX);
  const espacio = corte.lastIndexOf(' ');
  return `${(espacio > 40 ? corte.slice(0, espacio) : corte).trim()}…`;
}

const SIDENOTE_MAX_CHARS = 220;

function trimToWordBoundary(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

/**
 * Extrae el primer material físico válido del catálogo ANTES de limpiar tokens `[[material:slug]]`.
 * Usa el schema real `SpotMaterial`: `{ nombre, archivo, pie?, anchoCm? }` apuntando al PNG verificado.
 */
function extractSessionMaterialSpot(
  rawPlan: SessionPlan,
  uacName?: string,
): SpotMaterial | undefined {
  const combinedText = [
    rawPlan.motivacion,
    rawPlan.contenido,
    rawPlan.ejemploResuelto,
    rawPlan.aplicacionResuelta?.planteamiento,
    ...(rawPlan.aplicacionResuelta?.pasos ?? []),
    rawPlan.aplicacionResuelta?.resultado,
    rawPlan.aplicacion,
    rawPlan.productoIntegrador,
    ...(Array.isArray(rawPlan.practica) ? rawPlan.practica.map((p) => p.enunciado) : []),
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n');

  if (!combinedText) return undefined;

  const explicit = parseMaterialTokens(combinedText).find((m) => m.exists && m.item);
  const resolved =
    explicit ??
    parseMaterialTokensWithFallback(combinedText, uacName ? { uacName } : undefined).find(
      (m) => m.exists && m.item,
    );

  if (!resolved?.item) return undefined;

  return {
    nombre: resolved.item.name,
    archivo: `${resolved.item.slug}.png`,
    pie: resolved.item.name,
    anchoCm: 3.6,
  };
}

/**
 * Construye una nota marginal didáctica sin costo adicional de IA:
 * prioridad 1) `sintesisVisual.mapaConceptual.definicionClave`,
 * prioridad 2) `sintesisVisual.conceptoBreve` / `formulaOReglaClave`,
 * prioridad 3) primer bloque `definicion` de contenido o primera oración de `saberesPrevios`.
 */
function extractSessionSidenote(
  cleanPlan: SessionPlan,
  contenido: ContenidoBloque[],
): string | undefined {
  const candidates: Array<string | undefined> = [
    cleanPlan.sintesisVisual?.mapaConceptual?.definicionClave,
    cleanPlan.sintesisVisual?.conceptoBreve,
    cleanPlan.sintesisVisual?.formulaOReglaClave,
    contenido.find((b) => b.tipo === 'definicion' && b.texto && b.texto.trim().length >= 15)?.texto,
    typeof cleanPlan.saberesPrevios === 'string'
      ? cleanPlan.saberesPrevios.split(/(?<=[.!?])\s+/)[0]
      : undefined,
  ];

  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (normalized.length >= 15) {
      return trimToWordBoundary(normalized, SIDENOTE_MAX_CHARS);
    }
  }
  return undefined;
}

function adaptAplicacionResuelta(
  raw: SessionPlan['aplicacionResuelta'],
): AplicacionResuelta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const planteamiento = typeof raw.planteamiento === 'string' ? raw.planteamiento.trim() : '';
  const pasos = Array.isArray(raw.pasos)
    ? raw.pasos
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
    : [];
  const resultado = typeof raw.resultado === 'string' ? raw.resultado.trim() : '';
  const verificacion = typeof raw.verificacion === 'string' ? raw.verificacion.trim() : '';
  if (!planteamiento && pasos.length === 0 && !resultado && !verificacion) return undefined;
  return { planteamiento, pasos, resultado, verificacion };
}

export function adaptSessionPlanToStudentSession(
  plan: SessionPlan,
  tituloPersonalizado?: string,
  options?: { uacName?: string },
): StudentSession {
  // Fase 1: extraer `materialSpot` (schema real { nombre, archivo, pie, anchoCm })
  // ANTES de despojar los tokens [[material:...]] del texto del estudiante.
  const materialSpot = extractSessionMaterialSpot(plan, options?.uacName);
  plan = stripMaterialTokensDeep(plan);
  const contractVersion = resolveSessionContractVersion(plan);
  const contenido = parseContenidoToBloques(plan.contenido);
  const ejemploResuelto = parseEjemploResuelto(plan.ejemploResuelto, {
    strictV3: contractVersion === 'v3',
  });
  const sidenote = extractSessionSidenote(plan, contenido);
  const aplicacionResuelta = adaptAplicacionResuelta(plan.aplicacionResuelta);

  return {
    numero: plan.sessionNumber,
    contractVersion,
    titulo: tituloPersonalizado || tituloDeSesion(plan.sessionNumber, plan.objetivo),
    objetivo: plan.objetivo,
    motivacion: plan.motivacion,
    saberesPrevios: plan.saberesPrevios,
    contenido,
    ejemploResuelto,
    practica: plan.practica.map((p) => ({
      enunciado: p.enunciado,
      pista: p.pista,
    })),
    ...(aplicacionResuelta ? { aplicacionResuelta } : {}),
    aplicacion: plan.aplicacion,
    autoevaluacion: plan.autoevaluacion,
    recursos: plan.recursos.map((r) => ({
      titulo: r.titulo,
      url: r.url,
      tipo: (r.tipo === 'video' || r.tipo === 'web' || r.tipo === 'lectura' ? r.tipo : 'web') as
        | 'video'
        | 'web'
        | 'lectura',
    })),
    ...(materialSpot ? { materialSpot } : {}),
    ...(sidenote ? { sidenote } : {}),
    productoIntegrador: plan.productoIntegrador,
  };
}

/**
 * Adapta una StudentSession del motor editorial a un SessionPlan para interoperabilidad con OpenCode.
 *
 * NOTA DE DISEÑO (AUD-07):
 * Esta transformación es de interoperabilidad hacia el modelo plano heredado. Descarta intencionalmente
 * campos del motor editorial no soportados por el esquema de SessionPlan (como `titulo`, `materialSpot`
 * y `sidenote`). Garantiza preservación de la estructura pedagógica fundamental (número, objetivo, contenidos,
 * ejemplo, práctica, autoevaluación y producto integrador).
 */
export function adaptStudentSessionToSessionPlan(session: StudentSession): SessionPlan {
  const contenidoStr = session.contenido
    .map((b) => (b.titulo ? `${b.titulo}:\n${b.texto}` : b.texto))
    .join('\n\n');

  const ejemploStr = `${session.ejemploResuelto.enunciado}\n${session.ejemploResuelto.pasos
    .map((p, i) => `Paso ${i + 1}: ${p}`)
    .join('\n')}`;

  return {
    sessionNumber: session.numero,
    ...(session.contractVersion ? { contractVersion: session.contractVersion } : {}),
    objetivo: session.objetivo,
    motivacion: session.motivacion,
    saberesPrevios: session.saberesPrevios,
    contenido: contenidoStr,
    ejemploResuelto: ejemploStr,
    practica: session.practica.map((p) => ({
      enunciado: p.enunciado,
      pista: p.pista,
    })),
    ...(session.aplicacionResuelta ? { aplicacionResuelta: session.aplicacionResuelta } : {}),
    aplicacion: session.aplicacion,
    autoevaluacion: session.autoevaluacion,
    recursos: session.recursos.map((r) => ({
      titulo: r.titulo,
      url: r.url,
      tipo: r.tipo,
    })),
    productoIntegrador: session.productoIntegrador || '',
  };
}

// ============================================================================
// 5. Renumeración Global de Referencias de Sesión (Fase C — numeración 1..72)
// ============================================================================
// Los sessionPlans se generan con numeración LOCAL por bloque (1..24). El libro
// editorial imprime la numeración GLOBAL 1..72, por lo que toda referencia en
// prosa ("las sesiones 4 a 11", "Sesión 4 hasta la 11", "Sesiones 13, 14, 15",
// "Sesión 1:") debe desplazarse por el offset del bloque (0, +24 o +48).

const SESSION_NUM_EXPR_SRC =
  '\\d{1,2}(?!\\d)(?:\\s*(?:[,y]\\s*|a(?:\\s+la)?\\s+|al\\s+|hasta(?:\\s+la)?\\s+|[-–—])\\s*\\d{1,2}(?!\\d))*';
const SESSION_REF_REGEX = new RegExp(`(sesi(?:ón|ones|on)\\b\\s*)(${SESSION_NUM_EXPR_SRC})`, 'gi');

/** Desplaza las referencias de sesión en un texto (offset 0 = no-op). */
export function remapSessionReferences(text: string, offset: number): string {
  if (!offset || !text) return text;
  return text.replace(SESSION_REF_REGEX, (_full, prefix: string, numExpr: string) => {
    const remapped = numExpr.replace(/\d{1,2}/g, (digit) => {
      const v = Number(digit);
      const target = v + offset;
      return v >= 1 && v <= 24 && target >= 1 && target <= 72 ? String(target) : digit;
    });
    return `${prefix}${remapped}`;
  });
}

/** Aplica remapSessionReferences recursivamente a todas las cadenas de una estructura. */
export function remapSessionReferencesDeep<T>(value: T, offset: number): T {
  if (!offset) return value;
  if (typeof value === 'string') return remapSessionReferences(value, offset) as T;
  if (Array.isArray(value)) return value.map((item) => remapSessionReferencesDeep(item, offset)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = remapSessionReferencesDeep(item, offset);
    }
    return out as T;
  }
  return value;
}
