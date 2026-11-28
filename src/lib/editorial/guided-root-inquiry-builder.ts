/**
 * guided-root-inquiry-builder.ts — PR 4.6.1 Piloto «Para ir a la raíz · Aprende a Preguntar»
 * SIGPDA-EMS · Enriquecimiento Opcional de Indagación Crítica ($0.00 USD, 0 tokens IA)
 *
 * Principios del Plan PR 4.6 v2 aprobado:
 * 1. Complementa (jamás sustituye) la explicación base del libro.
 * 2. 100 % opcional y NO evaluable por defecto; nunca pide resolver tareas/ejercicios.
 * 3. Eje de origen/raíz (7 dimensiones): origen, problema inicial, supuestos/límites,
 *    evidencia/huecos, intereses/sesgos, consecuencias/críticas y alternativas.
 * 4. Trípode inseparable: Pregunta a la raíz + Verificación crítica ("la IA no es autoridad;
 *    puede inventar fuentes; exige incertidumbre y contrasta con ≥ 2 fuentes") + Ruta sin IA.
 * 5. Apagado por defecto (`GUIDED_AI_INQUIRY_PILOT=false`); en piloto 4.6.1 acotado a
 *    Cultura Digital I · Bloque 1 (exactamente 4 cápsulas = 1 por misión, rollback instantáneo).
 */

import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import {
  cleanTopicForDiagram,
  extractMissionTopicPhrases,
  isDigitalCultureSubject,
} from '@/lib/visual-engine/visual-dispatcher';
import type {
  GuidedRootInquiry,
  GuidedRootInquiryAxis,
} from './student-content-model';

export const MAX_ROOT_INQUIRY_CAPSULES_PER_BOOK = 12;
export const MAX_ROOT_INQUIRY_CAPSULES_PILOT_BLOCK = 4;

export const EPISTEMIC_AI_WARNING =
  'La IA no es una autoridad ni fuente primaria; puede equivocarse o inventar referencias. Exígele declarar incertidumbre (qué no sabe o qué sigue en debate) y contrasta siempre con al menos 2 fuentes verificables.';

export const PRIVACY_HYGIENE_REMINDER =
  'Privacidad y equidad: no ingreses tu nombre completo, CURP, plantel ni datos personales en herramientas externas; no necesitas cuenta de pago y esta sección es opcional (no evaluable).';

export interface GuidedRootInquiryPilotPolicyInput {
  uacName: string;
  blockNumber: number;
  /** Override explícito para pruebas unitarias o comparativas A/B controladas. */
  forceEnabled?: boolean;
  /** Override del alcance (`'pilot_cd1_b1'` por defecto; `'all'` solo tras validación A/B). */
  scope?: 'pilot_cd1_b1' | 'all';
}

/**
 * Evalúa si la bandera `GUIDED_AI_INQUIRY_PILOT` permite inyectar cápsulas en este bloque.
 * Apagada por defecto (`false`) para garantizar 0 impacto y rollback instantáneo.
 */
export function isGuidedRootInquiryPilotEnabled(
  input: GuidedRootInquiryPilotPolicyInput,
): boolean {
  const flagOn =
    input.forceEnabled !== undefined
      ? input.forceEnabled
      : process.env.GUIDED_AI_INQUIRY_PILOT === 'true';
  if (!flagOn) return false;

  const effectiveScope =
    input.scope ??
    (process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE === 'all' ? 'all' : 'pilot_cd1_b1');

  if (effectiveScope === 'all') {
    return true;
  }

  // Piloto PR 4.6.1: acotado exclusivamente a Cultura Digital I · Bloque 1 (máx. 4 cápsulas)
  return isDigitalCultureSubject(input.uacName) && input.blockNumber === 1;
}

export interface BuildGuidedRootInquiryParams {
  uacName: string;
  missionIndex: number;
  blockNumber: number;
  topic: string;
  contextText?: string;
  includePrivacyReminder?: boolean;
}

interface AxisPromptVariant {
  axes: GuidedRootInquiryAxis[];
  buildPrompt: (topic: string, focusConcept: string, roleLabel: string) => string;
  buildOffline: (topic: string, focusConcept: string) => string;
  buildTeacherTip: (topic: string) => string;
}

function resolveTutorRoleLabel(uacName: string): string {
  const adapter = getDisciplinaryAdapter(uacName);
  switch (adapter.family) {
    case 'computacional_algoritmica':
      return 'tutor crítico de ciencias de la computación y ciudadanía digital';
    case 'cuantitativa_experimental':
      return 'tutor crítico de ciencias experimentales, matemáticas e historia de la ciencia';
    case 'humanistica_comunicativa_social':
      return 'tutor crítico de humanidades, historia, comunicación y análisis social';
    case 'corporal_motriz':
      return 'tutor crítico de ciencias del movimiento, salud y bienestar';
    case 'tecnica_laboral':
      return 'tutor crítico de ingeniería aplicada y normatividad técnica';
    default:
      return 'tutor crítico de educación media superior';
  }
}

const ROOT_AXIS_VARIANTS: AxisPromptVariant[] = [
  // Misión 1: Origen + Problema inicial + Alternativas
  {
    axes: ['origen', 'problema_inicial', 'alternativas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No resuelvas ejercicios ni tareas; quiero comprender desde la raíz «${topic}» (en particular ${focus}). 1) ¿De dónde surge este concepto o tecnología y qué problema concreto intentaba resolver originalmente? 2) ¿Qué alternativas existían en su momento y por qué se eligió esta solución? 3) Declara con honestidad qué aspectos siguen en debate o tienen incertidumbre y dame 2 fuentes verificables para investigar más.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: con el glosario de esta misión y un compañero, traza en tu cuaderno una línea breve de 3 pasos sobre «${topic}» (problema original → solución actual en ${focus} → una alternativa distinta que podrían diseñar) y compártanla en clase.`,
    buildTeacherTip: (topic) =>
      `Si el grupo explora la cápsula opcional de «${topic}», pide que compartan qué origen les sorprendió y qué fuente verificaron; evalúa la pertinencia de su pregunta, nunca respuestas copiadas.`,
  },
  // Misión 2: Origen + Intereses/sesgos + Consecuencias no previstas / críticas
  {
    axes: ['origen', 'intereses_sesgos', 'consecuencias_criticas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No hagas ninguna tarea por mí; ayúdame a examinar críticamente «${topic}» (${focus}). 1) ¿Qué actores o intereses económicos e institucionales impulsaron su adopción masiva y qué pudo omitirse al promoverla? 2) ¿Qué consecuencias no previstas, riesgos o críticas documentadas han surgido con el tiempo? 3) Señala qué partes tienen evidencia incompleta o debate abierto y cita 2 fuentes verificables de posturas distintas.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: divide una hoja de tu cuaderno en dos columnas sobre «${topic}» (beneficios visibles en ${focus} vs. posibles riesgos, costos ocultos o intereses detrás), contrástala con tu libro y discute 1 pregunta crítica con tu equipo.`,
    buildTeacherTip: (topic) =>
      `Para «${topic}», anima a distinguir beneficios declarados de consecuencias a largo plazo y a verificar siempre quién respalda cada afirmación.`,
  },
  // Misión 3: Problema inicial + Supuestos/límites + Alternativas
  {
    axes: ['problema_inicial', 'supuestos_limites', 'alternativas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No resuelvas actividades escolares; quiero profundizar hasta la raíz técnica de «${topic}» (${focus}). 1) ¿Qué problema fundamental obligó a diseñar esta arquitectura o método? 2) ¿Qué supuestos da por ciertos y bajo qué condiciones deja de funcionar o muestra limitaciones? 3) ¿Qué alternativas abiertas o más robustas existen hoy? Declara cualquier incertidumbre y sugiere 2 fuentes técnicas verificables.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: observa directamente un caso real o el equipo del plantel vinculado con «${topic}» (${focus}), anota 2 condiciones donde funciona bien y 1 límite claro donde fallaría, y formula por escrito 1 pregunta de raíz para tu clase.`,
    buildTeacherTip: (topic) =>
      `En «${topic}», guía a los alumnos curiosos a identificar los supuestos ocultos y límites reales del sistema antes de aceptar una única solución.`,
  },
  // Misión 4: Evidencia/huecos + Intereses/sesgos + Consecuencias/críticas
  {
    axes: ['evidencia_huecos', 'intereses_sesgos', 'consecuencias_criticas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No redactes entregas ni tareas; ayúdame a formar criterio propio sobre «${topic}» (${focus}). 1) ¿Qué evidencia sólida respalda las afirmaciones más comunes sobre este tema y qué evidencia aún falta o está en disputa? 2) ¿Qué sesgos, conflictos de interés o consecuencias no previstas conviene vigilar? 3) Explica explícitamente qué incertidumbre persiste y proporciona 2 fuentes primarias o académicas verificables.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: revisa tus apuntes y el libro sobre «${topic}» (${focus}), separa en tu cuaderno 2 hechos demostrados de 1 afirmación que requeriría más evidencia, y redacta tu propia postura fundamentada en 4 líneas.`,
    buildTeacherTip: (topic) =>
      `Al cierre de «${topic}», valora si el estudiante logra separar evidencia comprobada de opiniones o discursos comerciales, citando sus fuentes de contraste.`,
  },
];

/**
 * Construye determinísticamente ($0 tokens) una cápsula opcional «Para ir a la raíz · Aprende a Preguntar»
 * contextualizada a la UAC y al tema real de la misión.
 */
export function buildGuidedRootInquiryForMission(
  params: BuildGuidedRootInquiryParams,
): GuidedRootInquiry {
  const cleanTopic = cleanTopicForDiagram(params.topic || '', 64) || 'el tema de esta misión';
  const phrases = extractMissionTopicPhrases(cleanTopic, params.contextText || '', 4);
  const focusConcept =
    phrases.find((p) => p.toLowerCase() !== cleanTopic.toLowerCase()) ||
    phrases[0] ||
    cleanTopic;

  const variant =
    ROOT_AXIS_VARIANTS[(Math.max(1, params.missionIndex) - 1) % ROOT_AXIS_VARIANTS.length]!;
  const tutorRole = resolveTutorRoleLabel(params.uacName);

  return {
    heading: `Para ir a la raíz · Aprende a Preguntar (${cleanTopic})`,
    optionalTag: 'Enriquecimiento opcional · No evaluable · No sustituye el libro',
    inquiryAxes: [...variant.axes],
    guidedPrompt: variant.buildPrompt(cleanTopic, focusConcept, tutorRole),
    epistemicWarning: EPISTEMIC_AI_WARNING,
    criticalVerification: [
      `Contrasta la respuesta con la sección teórica y el esquema de esta misión sobre «${cleanTopic}» para detectar omisiones o generalidades.`,
      'Comprueba al menos 2 fuentes verificables (manual técnico, documentación oficial, artículo revisado o tu biblioteca/docente) y redacta en 3 líneas tu criterio propio.',
    ],
    offlineAlternative: variant.buildOffline(cleanTopic, focusConcept),
    ...(params.includePrivacyReminder ? { privacyReminder: PRIVACY_HYGIENE_REMINDER } : {}),
    teacherMediationTip: variant.buildTeacherTip(cleanTopic),
  };
}
