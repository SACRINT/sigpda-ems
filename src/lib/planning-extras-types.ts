/**
 * planning-extras-types.ts — Single Source of Truth para `planning_extras.type`
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027 (PR 5.1)
 *
 * Mapeo exacto 19 instrumentos del catálogo -> tipos persistidos en `planning_extras`:
 *  1.  rubrica_analitica_proyecto          -> rubric
 *  2.  rubrica_analitica_resolucion_problemas -> rubric
 *  3.  rubrica_analitica_argumentacion_ensayo -> rubric
 *  4.  rubrica_holistica_defensa_oral      -> rubric
 *  5.  lista_cotejo_producto_tecnico       -> checklist
 *  6.  guia_observacion_laboratorio_taller -> observation_guide
 *  7.  escala_estimativa_colaboracion      -> scale
 *  8.  bitacora_registro_experimental      -> bitacora
 *  9.  portafolio_evidencias_corte         -> portfolio
 * 10.  cuestionario_diagnostico_saberes    -> evaluation
 * 11.  guia_analisis_estudio_caso          -> case_guide
 * 12.  matriz_validacion_prototipo_steam   -> validation_matrix
 * 13.  diario_metacognitivo_autoevaluacion -> metacognitive_diary
 * 14.  ticket_salida_verificacion          -> exit_ticket
 * 15.  prueba_objetiva_mixta               -> exam
 * 16.  registro_anecdotico                 -> anecdotal_record
 * 17.  guia_debate_foro                    -> debate_guide
 * 18.  lista_verificacion_seguridad_nom    -> safety_checklist
 * 19.  matriz_organizador_grafico          -> graphic_organizer_matrix
 *
 * Los 8 tipos existentes se preservan intactos y solo se añaden los 13 tipos nuevos
 * efectivamente referenciados por el catálogo (0 tipos huérfanos en CHECK).
 */

export const LEGACY_PLANNING_EXTRA_TYPES = [
  'rubric',
  'checklist',
  'material',
  'lesson_plan',
  'practice_guide',
  'teacher_guide',
  'visual',
  'evaluation',
] as const;

export const NEW_DIVERSIFIED_EVALUATION_TYPES = [
  'observation_guide',
  'scale',
  'bitacora',
  'portfolio',
  'case_guide',
  'validation_matrix',
  'metacognitive_diary',
  'exit_ticket',
  'exam',
  'anecdotal_record',
  'debate_guide',
  'safety_checklist',
  'graphic_organizer_matrix',
] as const;

/**
 * Conjunto completo de tipos evaluativos persistibles en `planning_extras` (16 tipos):
 * 3 heredados (`rubric`, `checklist`, `evaluation`) + 13 nuevos de PR 5.1.
 */
export const EVALUATION_EXTRA_TYPES = [
  'rubric',
  'checklist',
  'evaluation',
  ...NEW_DIVERSIFIED_EVALUATION_TYPES,
] as const;

/**
 * Conjunto completo de valores permitidos por el CHECK `planning_extras_type_check` (21 valores).
 */
export const ALL_PLANNING_EXTRA_TYPES = [
  ...LEGACY_PLANNING_EXTRA_TYPES,
  ...NEW_DIVERSIFIED_EVALUATION_TYPES,
] as const;

export type LegacyPlanningExtraType = (typeof LEGACY_PLANNING_EXTRA_TYPES)[number];
export type EvaluationExtraType = (typeof EVALUATION_EXTRA_TYPES)[number];
export type PlanningExtraType = (typeof ALL_PLANNING_EXTRA_TYPES)[number];

const PLANNING_EXTRA_TYPE_SET = new Set<string>(ALL_PLANNING_EXTRA_TYPES);
const EVALUATION_EXTRA_TYPE_SET = new Set<string>(EVALUATION_EXTRA_TYPES);

/**
 * Valida si un string pertenece al conjunto cerrado de `planning_extras.type`.
 */
export function isValidPlanningExtraType(value: string): value is PlanningExtraType {
  return PLANNING_EXTRA_TYPE_SET.has(value);
}

/**
 * Indica si un `planning_extras.type` corresponde a un instrumento de evaluación (`07_Instrumentos`).
 */
export function isEvaluationExtraType(value: string): value is EvaluationExtraType {
  const clean = (value || '').trim();
  return (
    EVALUATION_EXTRA_TYPE_SET.has(clean) ||
    clean.startsWith('evaluation') ||
    clean.startsWith('instrument')
  );
}

/**
 * Convierte cualquier valor crudo proveniente de PostgreSQL a `PlanningExtraType` validado.
 * Lanza error explícito si se recibe un tipo fuera de contrato en lugar de silenciosamente ignorarlo.
 */
export function assertPlanningExtraType(value: unknown): PlanningExtraType {
  if (typeof value === 'string' && isValidPlanningExtraType(value)) {
    return value;
  }
  throw new Error(
    `Tipo de planning_extras fuera de contrato: "${String(value)}". Permitidos: ${ALL_PLANNING_EXTRA_TYPES.join(', ')}`
  );
}

/**
 * Normaliza un tipo leído desde PostgreSQL con mecanismo de cuarentena segura:
 * si aparece un tipo histórico o futuro desconocido, no derriba la carga completa;
 * degrada de forma segura a `'material'` marcando `quarantinedRawType` para su exclusión de 07.
 */
export function normalizePlanningExtraType(value: unknown): {
  type: PlanningExtraType;
  quarantinedRawType?: string;
} {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (isValidPlanningExtraType(trimmed)) {
      return { type: trimmed };
    }
  }
  return {
    type: 'material',
    quarantinedRawType: String(value ?? 'unknown'),
  };
}

/**
 * Metadatos legibles para UI, modal de vista previa y renderizado institucional.
 */
export const PLANNING_EXTRA_TYPE_UI_LABELS: Record<PlanningExtraType, string> = {
  rubric: 'Rúbrica analítica',
  checklist: 'Lista de cotejo',
  material: 'Material didáctico',
  lesson_plan: 'Plan de clase',
  practice_guide: 'Guía de práctica',
  teacher_guide: 'Solucionario docente',
  visual: 'Recurso Gráfico Vectorial',
  evaluation: 'Cuestionario diagnóstico',
  observation_guide: 'Guía de observación',
  scale: 'Escala estimativa',
  bitacora: 'Bitácora experimental',
  portfolio: 'Portafolio de evidencias',
  case_guide: 'Estudio de caso',
  validation_matrix: 'Matriz de validación STEAM',
  metacognitive_diary: 'Diario metacognitivo',
  exit_ticket: 'Tickets de salida (micro-evaluación)',
  exam: 'Prueba objetiva mixta',
  anecdotal_record: 'Registro anecdótico',
  debate_guide: 'Guía de debate y foro',
  safety_checklist: 'Lista de seguridad NOM',
  graphic_organizer_matrix: 'Matriz de organizador gráfico',
};

/**
 * Indica si este tipo debe maquetarse con tabla ancha en paisaje (landscape) por defecto en PDF/DOCX.
 */
export function isLandscapeEvaluationType(extraType: string, title = ''): boolean {
  const cleanType = (extraType || '').trim();
  if (
    cleanType === 'rubric' ||
    cleanType === 'observation_guide' ||
    cleanType === 'scale' ||
    cleanType === 'validation_matrix' ||
    cleanType === 'graphic_organizer_matrix' ||
    cleanType === 'case_guide' ||
    cleanType === 'debate_guide' ||
    cleanType === 'portfolio'
  ) {
    return true;
  }
  const t = (title || '').toLowerCase();
  if (t.includes('rúbrica') || t.includes('rubrica')) return true;
  if (cleanType === 'evaluation' && /r[uú]brica|matriz|escala|gu[ií]a|bit[aá]cora/i.test(t)) {
    return true;
  }
  return false;
}
