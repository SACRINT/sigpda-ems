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
 * 5. Encendido por defecto para los libros; rollback instantáneo con `GUIDED_AI_INQUIRY_PILOT=false`.
 *    Alcance por defecto `all` (todas las UAC/bloques); `GUIDED_AI_INQUIRY_PILOT_SCOPE=pilot_cd1_b1`
 *    conserva el piloto acotado a Cultura Digital I · Bloque 1 (4 cápsulas = 1 por misión).
 */

import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import { normalizeUnicode } from '@/lib/utils/normalize';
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
  /** Override del alcance (`'all'` por defecto; `'pilot_cd1_b1'` para el piloto acotado). */
  scope?: 'pilot_cd1_b1' | 'all';
}

/**
 * Resuelve el alcance efectivo del piloto PR 4.6.1 («all» por defecto;
 * «pilot_cd1_b1» acotado a Cultura Digital I · Bloque 1).
 */
export function resolveGuidedRootInquiryScope(
  overrideScope?: 'pilot_cd1_b1' | 'all',
): 'pilot_cd1_b1' | 'all' {
  if (overrideScope) return overrideScope;
  const envScope = (process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE ?? '').trim().toLowerCase();
  return envScope === 'pilot_cd1_b1' ? 'pilot_cd1_b1' : 'all';
}

/**
 * Evalúa si la bandera `GUIDED_AI_INQUIRY_PILOT` permite inyectar cápsulas en este bloque.
 * Encendida por defecto para los libros; solo se apaga con `false`/`0`/`off`/`no`.
 * El alcance por defecto es `all`; `GUIDED_AI_INQUIRY_PILOT_SCOPE=pilot_cd1_b1` lo acota.
 */
export function isGuidedRootInquiryPilotEnabled(
  input: GuidedRootInquiryPilotPolicyInput,
): boolean {
  const envFlag = (process.env.GUIDED_AI_INQUIRY_PILOT ?? '').trim().toLowerCase();
  const flagOn =
    input.forceEnabled !== undefined
      ? input.forceEnabled
      : !['false', '0', 'off', 'no'].includes(envFlag);
  if (!flagOn) return false;

  const effectiveScope = resolveGuidedRootInquiryScope(input.scope);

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

const FOCUS_TOKEN_STOPWORDS = new Set([
  'para', 'como', 'sobre', 'entre', 'desde', 'hacia', 'mediante', 'durante', 'ante', 'bajo', 'contra',
  'segun', 'tras', 'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas', 'aquel', 'aquella',
  'unos', 'unas', 'los', 'las', 'del', 'con', 'por', 'que', 'sus', 'tus', 'mis', 'les', 'nos', 'son',
  'era', 'eran', 'fue', 'fueron', 'ser', 'estar', 'estan', 'han', 'hay', 'pero', 'sino', 'porque',
  'aunque', 'mientras', 'ademas', 'tambien', 'muy', 'mas', 'menos', 'solo', 'ahora', 'aqui', 'ahi',
]);

function normalizeFocusText(text: string): string {
  return normalizeUnicode(text || '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFocusTokens(text: string): string[] {
  return normalizeFocusText(text)
    .split(' ')
    .filter((token) => token.length >= 4 && !FOCUS_TOKEN_STOPWORDS.has(token));
}

function isRedundantFocus(focus: string, topic: string): boolean {
  const focusNorm = normalizeFocusText(focus);
  const topicNorm = normalizeFocusText(topic);
  if (!focusNorm || !topicNorm) return true;
  if (focusNorm === topicNorm) return true;
  return (
    ` ${topicNorm} `.includes(` ${focusNorm} `) ||
    ` ${focusNorm} `.includes(` ${topicNorm} `)
  );
}

const FOCUS_GENERIC_TOKENS = new Set([
  'digital', 'tecnologia', 'tecnologias', 'datos', 'metodo', 'metodos', 'proceso', 'procesos',
  'sistema', 'sistemas', 'problema', 'problemas', 'resultado', 'resultados', 'verificacion',
  'contraste', 'modelado', 'diagnostico', 'procedimiento', 'procedimientos', 'innovacion',
  'corporacion', 'corporaciones',
]);

function sharesFocusToken(focus: string, topic: string): boolean {
  const focusTokens = extractFocusTokens(focus);
  if (focusTokens.length === 0) return false;
  const topicTokens = new Set(extractFocusTokens(topic));
  const sharedTokens = focusTokens.filter((token) => topicTokens.has(token));
  if (sharedTokens.length >= 2) return true;
  return sharedTokens.some((token) => !FOCUS_GENERIC_TOKENS.has(token));
}

function resolveInquiryFocusConcept(topic: string, contextText: string): string {
  const phrases = extractMissionTopicPhrases(topic, contextText, 8);
  for (const phrase of phrases) {
    if (isRedundantFocus(phrase, topic)) continue;
    if (!sharesFocusToken(phrase, topic)) continue;
    return phrase;
  }
  return '';
}

function formatFocusSuffix(topic: string, focus: string): string {
  const focusNorm = normalizeFocusText(focus);
  const topicNorm = normalizeFocusText(topic);
  return focusNorm && topicNorm && focusNorm !== topicNorm ? ` (${focus})` : '';
}

function formatParticularFocusSuffix(topic: string, focus: string): string {
  const focusNorm = normalizeFocusText(focus);
  const topicNorm = normalizeFocusText(topic);
  return focusNorm && topicNorm && focusNorm !== topicNorm ? ` (en particular ${focus})` : '';
}

function formatOfflineFocusSuffix(topic: string, focus: string): string {
  const focusNorm = normalizeFocusText(focus);
  const topicNorm = normalizeFocusText(topic);
  return focusNorm && topicNorm && focusNorm !== topicNorm ? ` en ${focus}` : '';
}

const ROOT_AXIS_VARIANTS: AxisPromptVariant[] = [
  // Misión 1: Origen + Problema inicial + Alternativas
  {
    axes: ['origen', 'problema_inicial', 'alternativas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No resuelvas ejercicios ni tareas; quiero comprender desde la raíz «${topic}»${formatParticularFocusSuffix(topic, focus)}. 1) ¿De dónde surge este concepto o tecnología y qué problema concreto intentaba resolver originalmente? 2) ¿Qué alternativas existían en su momento y por qué se eligió esta solución? 3) Declara con honestidad qué aspectos siguen en debate o tienen incertidumbre y dame 2 fuentes verificables para investigar más.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: con el glosario de esta misión y un compañero, traza en tu cuaderno una línea breve de 3 pasos sobre «${topic}» (problema original → solución actual${formatOfflineFocusSuffix(topic, focus)} → una alternativa distinta que podrían diseñar) y compártanla en clase.`,
    buildTeacherTip: (topic) =>
      `Si el grupo explora la cápsula opcional de «${topic}», pide que compartan qué origen les sorprendió y qué fuente verificaron; evalúa la pertinencia de su pregunta, nunca respuestas copiadas.`,
  },
  // Misión 2: Origen + Intereses/sesgos + Consecuencias no previstas / críticas
  {
    axes: ['origen', 'intereses_sesgos', 'consecuencias_criticas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No hagas ninguna tarea por mí; ayúdame a examinar críticamente «${topic}»${formatFocusSuffix(topic, focus)}. 1) ¿Qué actores o intereses económicos e institucionales impulsaron su adopción masiva y qué pudo omitirse al promoverla? 2) ¿Qué consecuencias no previstas, riesgos o críticas documentadas han surgido con el tiempo? 3) Señala qué partes tienen evidencia incompleta o debate abierto y cita 2 fuentes verificables de posturas distintas.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: divide una hoja de tu cuaderno en dos columnas sobre «${topic}» (beneficios visibles${formatOfflineFocusSuffix(topic, focus)} vs. posibles riesgos, costos ocultos o intereses detrás), contrástala con tu libro y discute 1 pregunta crítica con tu equipo.`,
    buildTeacherTip: (topic) =>
      `Para «${topic}», anima a distinguir beneficios declarados de consecuencias a largo plazo y a verificar siempre quién respalda cada afirmación.`,
  },
  // Misión 3: Problema inicial + Supuestos/límites + Alternativas
  {
    axes: ['problema_inicial', 'supuestos_limites', 'alternativas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No resuelvas actividades escolares; quiero profundizar hasta la raíz técnica de «${topic}»${formatFocusSuffix(topic, focus)}. 1) ¿Qué problema fundamental obligó a diseñar esta arquitectura o método? 2) ¿Qué supuestos da por ciertos y bajo qué condiciones deja de funcionar o muestra limitaciones? 3) ¿Qué alternativas abiertas o más robustas existen hoy? Declara cualquier incertidumbre y sugiere 2 fuentes técnicas verificables.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: observa directamente un caso real o el equipo del plantel vinculado con «${topic}»${formatFocusSuffix(topic, focus)}, anota 2 condiciones donde funciona bien y 1 límite claro donde fallaría, y formula por escrito 1 pregunta de raíz para tu clase.`,
    buildTeacherTip: (topic) =>
      `En «${topic}», guía a los alumnos curiosos a identificar los supuestos ocultos y límites reales del sistema antes de aceptar una única solución.`,
  },
  // Misión 4: Evidencia/huecos + Intereses/sesgos + Consecuencias/críticas
  {
    axes: ['evidencia_huecos', 'intereses_sesgos', 'consecuencias_criticas'],
    buildPrompt: (topic, focus, role) =>
      `Actúa como ${role}. No redactes entregas ni tareas; ayúdame a formar criterio propio sobre «${topic}»${formatFocusSuffix(topic, focus)}. 1) ¿Qué evidencia sólida respalda las afirmaciones más comunes sobre este tema y qué evidencia aún falta o está en disputa? 2) ¿Qué sesgos, conflictos de interés o consecuencias no previstas conviene vigilar? 3) Explica explícitamente qué incertidumbre persiste y proporciona 2 fuentes primarias o académicas verificables.`,
    buildOffline: (topic, focus) =>
      `Sin internet ni cuenta de IA: revisa tus apuntes y el libro sobre «${topic}»${formatFocusSuffix(topic, focus)}, separa en tu cuaderno 2 hechos demostrados de 1 afirmación que requeriría más evidencia, y redacta tu propia postura fundamentada en 4 líneas.`,
    buildTeacherTip: (topic) =>
      `Al cierre de «${topic}», valora si el estudiante logra separar evidencia comprobada de opiniones o discursos comerciales, citando sus fuentes de contraste.`,
  },
];

const SOCIAL_PRIVACY_VARIANT: AxisPromptVariant = {
  axes: ['evidencia_huecos', 'intereses_sesgos', 'consecuencias_criticas'],
  buildPrompt: (topic, focus, role) =>
    `Actúa como ${role}. No resuelvas tareas ni entregas; quiero examinar «${topic}»${formatFocusSuffix(topic, focus)} desde sus tensiones sociales y técnicas. 1) ¿Qué intereses económicos, institucionales o políticos sostienen las prácticas dominantes y qué derechos o riesgos están en juego? 2) ¿Qué evidencia sólida respalda las afirmaciones más comunes y qué falta o está en disputa? 3) ¿Qué consecuencias no previstas, sesgos o conflictos de interés conviene vigilar? Declara qué incertidumbre persiste y cita 2 fuentes verificables de posturas distintas.`,
  buildOffline: (topic, focus) =>
    `Sin internet ni cuenta de IA: analiza un caso real o cercano de «${topic}»${formatFocusSuffix(topic, focus)}; identifica 2 actores, 1 derecho o riesgo en juego, 1 evidencia que falta y 1 pregunta crítica para discutir con tu equipo.`,
  buildTeacherTip: (topic) =>
    `En «${topic}», pide distinguir derechos, intereses y evidencia; valora la calidad de la pregunta, no una respuesta copiada.`,
};

const PROCEDURAL_VARIANT: AxisPromptVariant = {
  axes: ['problema_inicial', 'supuestos_limites', 'alternativas'],
  buildPrompt: (topic, focus, role) =>
    `Actúa como ${role}. No resuelvas actividades escolares; quiero entender «${topic}»${formatFocusSuffix(topic, focus)} como método, no como receta. 1) ¿Qué problema práctico o necesidad originó este procedimiento y qué supuestos da por ciertos? 2) ¿Bajo qué condiciones funciona, dónde falla o puede producir resultados engañosos? 3) ¿Qué alternativas metodológicas existen y qué evidencia permitiría compararlas? Declara cualquier incertidumbre y cita 2 fuentes verificables.`,
  buildOffline: (topic, focus) =>
    `Sin internet ni cuenta de IA: aplica el procedimiento de «${topic}»${formatFocusSuffix(topic, focus)} a un caso del plantel; escribe 3 pasos, 2 supuestos, 1 límite y 1 alternativa, y compártelo con tu equipo.`,
  buildTeacherTip: (topic) =>
    `Para «${topic}», pide separar el método de la receta: qué problema resuelve, qué supuestos exige y dónde falla.`,
};

const SOCIAL_PRIVACY_TOPIC_RE =
  /\b(?:privacidad|proteccion de datos|datos personales|ciudadania digital|derechos digitales|seguridad digital)\b/;
const PROCEDURAL_TOPIC_RE =
  /\b(?:pasos|procedimiento|procedimientos|metodologia|metodologico|modelado|diagnostico|diagnostica|problematizacion|contraste|verificacion|solucion de problemas)\b/;

function resolveAxisVariant(topic: string, missionIndex: number): AxisPromptVariant {
  const normalizedTopic = normalizeUnicode(topic);
  if (SOCIAL_PRIVACY_TOPIC_RE.test(normalizedTopic)) return SOCIAL_PRIVACY_VARIANT;
  if (PROCEDURAL_TOPIC_RE.test(normalizedTopic)) return PROCEDURAL_VARIANT;
  return ROOT_AXIS_VARIANTS[(Math.max(1, missionIndex) - 1) % ROOT_AXIS_VARIANTS.length]!;
}

/**
 * Construye determinísticamente ($0 tokens) una cápsula opcional «Para ir a la raíz · Aprende a Preguntar»
 * contextualizada a la UAC y al tema real de la misión.
 */
export function buildGuidedRootInquiryForMission(
  params: BuildGuidedRootInquiryParams,
): GuidedRootInquiry {
  const cleanTopic = cleanTopicForDiagram(params.topic || '', 64) || 'el tema de esta misión';
  const focusConcept = resolveInquiryFocusConcept(cleanTopic, params.contextText || '');
  const variant = resolveAxisVariant(cleanTopic, params.missionIndex);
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
