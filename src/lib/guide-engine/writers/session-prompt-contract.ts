import type {
  DisciplinaryAdapterV2,
  EpistemologicalFamily,
} from '@/lib/prompts/disciplinary-adapters';
import type { SessionPlan, SessionProjectPiece } from '@/types/work-textbook';
import { MAX_WORDS_PER_SESSION } from '../content-budget';
import { toLocalProjectPieceSessionNumber } from '../project-backbone-integrity';

export type CanonicalMissionType = 'foundation' | 'lab' | 'project' | 'evaluation';

export interface CanonicalSessionPlanOptions {
  firstSession?: number;
}

/**
 * Fuente única de verdad (SSoT) del presupuesto de palabras por SessionPlan (Contrato Editorial v3).
 * Alineado con `content-budget.ts` (1,125–1,400 palabras totales por sesión con narrativa):
 * la suma de los mínimos de todos los campos (incluyendo `aplicacionResuelta`, `practica[].solucion`
 * y `sintesisVisual`, todos contabilizados por `countSessionPlanWords`) es 1,151 palabras
 * <= targetMin (1,160) <= targetMax (1,400).
 *
 * Condición vinculante PR 4.7: nunca recortar `contenido` por debajo de 300 palabras ni
 * `ejemploResuelto` por debajo de 220 palabras para forzar maqueta.
 */
export const SESSION_PLAN_WORD_CONTRACT = {
  targetMin: 1160,
  targetMax: MAX_WORDS_PER_SESSION,
  targetIdeal: 1280,
  fields: {
    objetivo: { min: 20, max: 35 },
    motivacion: { min: 60, max: 90 },
    saberesPrevios: { min: 40, max: 65 },
    contenido: { min: 300, max: 360 },
    ejemploResuelto: { min: 220, max: 260 },
    aplicacionResuelta: { min: 100, max: 140 },
    practicaEnunciadoPerItem: { min: 45, max: 75, count: 2 },
    practicaPistaPerItem: { min: 18, max: 30, count: 2 },
    practicaSolucionPerItem: { min: 20, max: 40, count: 2 },
    aplicacion: { min: 45, max: 70 },
    autoevaluacionPerItem: { min: 8, max: 15, count: 2 },
    recursosTituloPerItem: { min: 5, max: 10, count: 2 },
    productoIntegrador: { min: 40, max: 65 },
    sintesisVisualConceptoBreve: { min: 25, max: 38 },
    sintesisVisualFormulaORegla: { min: 3, max: 12 },
    sintesisVisualEjemploPlanteamiento: { min: 20, max: 38 },
    sintesisVisualEjemploPasosPerItem: { min: 10, max: 20, minCount: 2, maxCount: 3 },
    sintesisVisualEjemploConclusion: { min: 10, max: 20 },
    sintesisVisualMapaDefinicion: { min: 18, max: 26 },
    sintesisVisualMapaCriterio: { min: 14, max: 22 },
    sintesisVisualMapaError: { min: 12, max: 20 },
    sintesisVisualMapaCorreccion: { min: 12, max: 20 },
  },
} as const;

/**
 * Suma exacta de los mínimos declarados en `SESSION_PLAN_WORD_CONTRACT` (1,151 palabras).
 * Permite verificar como invariante determinista que `sum(min) <= targetMin <= targetMax`.
 */
export function computeSessionPlanContractMinWords(): number {
  const f = SESSION_PLAN_WORD_CONTRACT.fields;
  return (
    f.objetivo.min +
    f.motivacion.min +
    f.saberesPrevios.min +
    f.contenido.min +
    f.ejemploResuelto.min +
    f.aplicacionResuelta.min +
    f.practicaEnunciadoPerItem.min * f.practicaEnunciadoPerItem.count +
    f.practicaPistaPerItem.min * f.practicaPistaPerItem.count +
    f.practicaSolucionPerItem.min * f.practicaSolucionPerItem.count +
    f.aplicacion.min +
    f.autoevaluacionPerItem.min * f.autoevaluacionPerItem.count +
    f.recursosTituloPerItem.min * f.recursosTituloPerItem.count +
    f.productoIntegrador.min +
    f.sintesisVisualConceptoBreve.min +
    f.sintesisVisualFormulaORegla.min +
    f.sintesisVisualEjemploPlanteamiento.min +
    f.sintesisVisualEjemploPasosPerItem.min * f.sintesisVisualEjemploPasosPerItem.minCount +
    f.sintesisVisualEjemploConclusion.min +
    f.sintesisVisualMapaDefinicion.min +
    f.sintesisVisualMapaCriterio.min +
    f.sintesisVisualMapaError.min +
    f.sintesisVisualMapaCorreccion.min
  );
}

/**
 * Anclas disciplinares obligatorias por familia epistemológica (Condición vinculante 3):
 * evita exigir cifras inventadas en Humanidades, Lengua, Inglés, Artes o Historia,
 * y exige evidencia verificable propia de cada campo.
 */
const EPISTEMOLOGICAL_ANCHOR_DIRECTIVE: Record<EpistemologicalFamily, string> = {
  cuantitativa_experimental:
    'ANCLAS DISCIPLINARES (cuantitativa/experimental): incluye magnitudes explícitas con unidades del SI o convencionales, ecuaciones o modelos completos, pasos intermedios verificables y comprobación numérica o formal. Prohibido redactar ejemplos sin datos concretos ni cerrar sin comprobar el resultado.',
  computacional_algoritmica:
    'ANCLAS DISCIPLINARES (computacional/algorítmica): incluye parámetros técnicos verificables (puertos, estructuras de control, pseudocódigo, comandos, configuraciones o reglas de seguridad digital) y casos concretos de aula o comunidad. En sesiones de programación, algoritmia o datos, explicita entradas, procesos y salidas; en sesiones de ciudadanía o seguridad digital, verifica con procedimientos, configuraciones y criterios observables. Prohibido hablar de tecnología en abstracto sin entradas, procesos y salidas explícitas; prohibido forzar cálculos aritméticos o problemas de palabras cuando el tema no lo exige.',
  humanistica_comunicativa_social:
    'ANCLAS DISCIPLINARES (humanística/comunicativa/social): utiliza anclas textuales, filosóficas, históricas, lingüísticas o culturales verificables (fragmento breve citado o planteado, autor, corriente, época, hecho documentado, dilema ético o situación comunicativa situada). PROHIBIDO inventar cifras, porcentajes o estadísticas forzadas cuando la UAC es humanística, literaria, lingüística, histórica o artística.',
  corporal_motriz:
    'ANCLAS DISCIPLINARES (corporal/motriz): utiliza parámetros motrices y fisiológicos observables (fases biomecánicas del gesto, series/repeticiones, tiempos de ejecución y pausa, pulso o escala de esfuerzo percibido, alineación postural y prevención de lesiones), sin forzar fórmulas algebraicas ajenas.',
  tecnica_laboral:
    'ANCLAS DISCIPLINARES (técnica/laboral): utiliza especificaciones técnicas reales, insumos, tolerancias, normas oficiales pertinentes (NOM/ISO/SSA/STPS/NIF), secuencia operativa verificable y criterios concretos de control de calidad en taller, clínica o servicio.',
};

export function buildCanonicalSessionPlanInstructions(
  adapter: DisciplinaryAdapterV2,
  missionType: CanonicalMissionType,
  options: CanonicalSessionPlanOptions = {}
): string {
  const firstSession = options.firstSession ?? 1;
  const f = SESSION_PLAN_WORD_CONTRACT.fields;
  const missionFocus: Record<CanonicalMissionType, string> = {
    foundation: 'fundamentación, concepto cero e intuición inicial',
    lab: adapter.practiceSpaceLabel.toLowerCase(),
    project: 'avance del proyecto integrador y producto del bloque',
    evaluation: 'cierre, síntesis y evaluación formativa del bloque',
  };
  const actionVerbs = adapter.requiresQuantitativeData
    ? '"tú", "observa", "analiza", "calcula", "comprueba"'
    : '"tú", "observa", "analiza", "argumenta", "redacta"';
  const anchorRule = EPISTEMOLOGICAL_ANCHOR_DIRECTIVE[adapter.family];
  const appliedStepRequirement = adapter.requiresQuantitativeData
    ? 'Incluye al menos un cálculo, cifra o métrica de rendimiento real; una suma, resta o regla de tres aislada NO es suficiente para acreditar complejidad técnica.'
    : adapter.family === 'computacional_algoritmica'
      ? 'Incluye al menos una salida verificable, una métrica técnica o un criterio de seguridad/rendimiento observado; una suma, resta o regla de tres aislada NO es suficiente para acreditar complejidad técnica.'
      : 'Incluye al menos una evidencia, parámetro o criterio verificable propio del caso; una suma, resta o regla de tres aislada NO es suficiente para acreditar complejidad técnica.';
  const appliedScaleRule = adapter.requiresQuantitativeData
    ? 'Conserva una escala de datos comparable a la del "ejemploResuelto": cambia el escenario y las herramientas, pero no el orden de magnitud.'
    : 'Conserva un nivel de complejidad y una escala de datos comparable cuando existan datos numéricos: cambia el escenario y las herramientas, pero no el orden de magnitud.';

  return `CONTRATO CANÓNICO V3 DE "sessionPlans" (${missionFocus[missionType]}; inicia en la sesión ${firstSession}):
ESTRUCTURA OBLIGATORIA DE CADA SESIÓN (${SESSION_PLAN_WORD_CONTRACT.targetMin} a ${SESSION_PLAN_WORD_CONTRACT.targetMax} palabras totales por sesión, incluyendo aplicacionResuelta, práctica con solucionario docente y sintesisVisual):
META OBLIGATORIA DE EXTENSIÓN Y PROFUNDIDAD: redacta entre ${SESSION_PLAN_WORD_CONTRACT.targetMin} y ${SESSION_PLAN_WORD_CONTRACT.targetMax} palabras totales por sesión, con ${f.contenido.min} a ${f.contenido.max} palabras densas en "contenido", ${f.ejemploResuelto.min} a ${f.ejemploResuelto.max} palabras en "ejemploResuelto" y ${f.aplicacionResuelta.min} a ${f.aplicacionResuelta.max} palabras en "aplicacionResuelta". No recortes rigor conceptual ni resumas las últimas sesiones del paquete.
Escribe SIEMPRE en segunda persona dirigida al estudiante (${actionVerbs}).
PROHIBIDO usar lenguaje dirigido al docente ("el docente explica", "activar saberes", "dictamen formativo", "el estudiantado").
PROHIBIDO dirigirte a un evaluador o describir una evaluación externa ("Tu trabajo será evaluado", "el docente revisará", "se calificará"). La comprobación la ejecutas TÚ con un resultado observable.
PROHIBIDO el tono de manual ("debes", "es necesario", "se debe", "se recomienda") y las etiquetas administrativas de archivo ("expediente de bloque", "portafolio de evidencias"). Escribe "tú calculas", "tú comparas", "tú registras".
${anchorRule}

Para CADA sesión solicitada incluye exactamente estos campos:
(a) "sessionNumber": número entero exacto de la sesión.
(b) "contractVersion": valor literal "v3".
(c) "objetivo": ${f.objetivo.min} a ${f.objetivo.max} palabras; qué aprenderás y lograrás hoy, en presente o segunda persona natural. PROHIBIDO iniciar con verbos administrativos en futuro aislados o repetir el número de sesión dentro del texto.
(d) "motivacion": ${f.motivacion.min} a ${f.motivacion.max} palabras; situación real y cercana al estudiante, conectada de forma natural con el bloque o proyecto.
(e) "saberesPrevios": ${f.saberesPrevios.min} a ${f.saberesPrevios.max} palabras; conceptos o habilidades previas y una pregunta breve de activación.
(f) "contenido": OBLIGATORIO de ${f.contenido.min} a ${f.contenido.max} palabras en EXACTAMENTE 3 párrafos densos separados por doble salto de línea (\\n\\n), de 100 a 120 palabras CADA párrafo:
    - Párrafo 1 (100–120 palabras): definición formal y precisa de los conceptos nuevos y su alcance en la disciplina.
    - Párrafo 2 (100–120 palabras): principios, leyes, mecanismos, reglas formales o estructura metodológica paso a paso, explicando cada componente o variable.
    - Párrafo 3 (100–120 palabras): criterios de interpretación, errores frecuentes y método explícito para verificar que un análisis o resultado es válido.
    PROHIBIDO rellenar con frases grandilocuentes o parafrasear el mismo párrafo con palabras distintas.
(g) "ejemploResuelto": OBLIGATORIO de ${f.ejemploResuelto.min} a ${f.ejemploResuelto.max} palabras con distribución obligatoria por bloque (suma exacta 220–260 palabras):
    - "Planteamiento:": 50 a 60 palabras con contexto concreto y todos los datos, código, parámetros o fragmento fuente completo.
    - "Paso 1:", "Paso 2:" y "Paso 3:": 45 a 52 palabras CADA paso con desarrollo explícito sin saltos mágicos.
    - "Paso 4: Conclusión:" o "Paso 4: Resultado:": 35 a 44 palabras iniciando LITERALMENTE con "Paso 4: Conclusión:" o "Paso 4: Resultado:" para cerrar con verificación e interpretación concreta.
    ${adapter.workedExampleDirective}
    - El ejemploResuelto debe avanzar sin saltos lógicos: cada paso parte del resultado del anterior. Si el caso pasa de diagnóstico a implementación, explica la validación intermedia con datos o con la comunidad.
    - Toda métrica o unidad debe estar definida operacionalmente (qué mide, con qué instrumento o registro, unidad, escala y criterio de validez). PROHIBIDO inventar unidades vagas como "unidades de estrés" sin escala, fuente ni forma de medirlas.
    - La verificación del "Paso 4" debe contrastar el resultado con un límite, norma, cálculo inverso o dato observado; PROHIBIDO solo repetir la operación o reafirmar el resultado.
    REGLA DE FORMATO: "Planteamiento:", "Paso 1:", "Paso 2:", "Paso 3:" y "Paso 4: Conclusión:" SIEMPRE en líneas separadas mediante salto de línea (\\n). NUNCA pegues "Paso N:" después de un punto en la misma línea.
(h) "aplicacionResuelta": objeto OBLIGATORIO de ${f.aplicacionResuelta.min} a ${f.aplicacionResuelta.max} palabras en total (objetivo 100–135; máximo absoluto 140) que muestra una APLICACIÓN MODELO ya resuelta, narrada en segunda persona, sobre un CASO COMPLETAMENTE DISTINTO al de "ejemploResuelto" (otro escenario escolar, comunitario o laboral; PROHIBIDO copiar datos, cifras, fragmentos ni frases de "ejemploResuelto"):
    - PROHIBIDO reutilizar la misma secuencia de cálculo, fórmula, procedimiento o modelo del "ejemploResuelto" cambiando solo las cifras; usa otro procedimiento, otra variable de decisión o otro producto de análisis (por ejemplo, índice normalizado, comparación de umbrales, cálculo inverso o tabla de decisión).
    - La aplicación debe resolver el MISMO tipo de procedimiento técnico que pide el objetivo, no una operación aritmética aislada. Exige al menos 2 herramientas, protocolos, estándares, técnicas o parámetros reales de la UAC y una decisión técnica justificada; su complejidad debe ser comparable a la del "ejemploResuelto".
    - Si el objetivo pide representar un fenómeno (por ejemplo, colonialismo de datos, brecha digital o desigualdad), la aplicación debe modelar ese fenómeno central con sus variables (extracción de datos, quién los captura, beneficio corporativo), no sustituirlo por un tema adyacente como rendimiento escolar o costos.
    - ${appliedScaleRule}
    - "planteamiento": 25 a 35 palabras presentando el nuevo caso situado en un plantel o comunidad concreta, con sus condiciones, datos o elementos técnicos.
    - "pasos": arreglo de EXACTAMENTE 3 pasos secuenciales y EJECUTABLES (15 a 22 palabras cada uno). Cada paso se narra en segunda persona con verbo conjugado en presente ("mides...", "sustituyes...", "comparas..."), opera con los datos, elementos o criterios del caso y produce un resultado parcial verificable. PROHIBIDO el tono imperativo de manual ("Mide...", "Haz...") y PROHIBIDO que los pasos sean solo criterios, descripciones o preguntas de análisis sin decisión ni resultado verificable. ${appliedStepRequirement}
    - "resultado": 15 a 20 palabras con la solución o decisión concreta obtenida.
    - "verificacion": 15 a 19 palabras con una comprobación YA REALIZADA y su resultado explícito (sustitución numérica, prueba de funcionamiento, contraste contra límite/norma o lista de control). PROHIBIDO redactar una tarea futura ("compara...", "revisa...").
    - Comprueba la aritmética cuando haya porcentajes, promedios o totales: cada uno debe corresponder exactamente a los datos del caso; si auditas 7 de 10, el resultado es 70%, no 100%.
(i) "practica": arreglo de EXACTAMENTE 2 ejercicios progresivos:
    - Ejercicio 1 (AUTOCONTENIDO — aplicación guiada): "enunciado" de ${f.practicaEnunciadoPerItem.min} a ${f.practicaEnunciadoPerItem.max} palabras; DEBE ser 100% autocontenido y resoluble en el cuaderno sin internet ni fuentes externas, incluyendo su propio mini-caso, tabla, fragmento, código o datos completos y una consigna final explícita con verbo imperativo o pregunta directa. PROHIBIDO remitir a otro ejercicio ("del ejercicio anterior", "con los datos del ejemplo previo") o pedir "investiga en internet".
    - Ejercicio 2 (TRANSFERENCIA / ANÁLISIS / EVALUACIÓN / CREACIÓN — Bloom alto): "enunciado" de ${f.practicaEnunciadoPerItem.min} a ${f.practicaEnunciadoPerItem.max} palabras; introduce una restricción nueva, falla a depurar, dilema o caso de contraste donde debes analizar, evaluar, justificar o diseñar una alternativa con criterio verificable explícito. DEBE ser un ejercicio RESOLUBLE con datos, casos, configuraciones o evidencias y consigna cerrada; PROHIBIDO que sea solo una pregunta de reflexión u opinión sin producto evaluable; PROHIBIDO convertirlo en un problema aritmético de palabras cuando el tema no lo exige.
    - "pista": ${f.practicaPistaPerItem.min} a ${f.practicaPistaPerItem.max} palabras; orientación metodológica específica y distinta para cada ejercicio (única ayuda visible en el libro del estudiante).
    - "solucion": arreglo OBLIGATORIO de 3 a 5 cadenas concretas ("Paso 1: ...", "Paso 2: ...", "Respuesta final: ...", ~${f.practicaSolucionPerItem.min} a ${f.practicaSolucionPerItem.max} palabras en total) de USO EXCLUSIVO para el solucionario docente (jamás visible en el libro del estudiante).
(j) "aplicacion": ("Tu turno") ${f.aplicacion.min} a ${f.aplicacion.max} palabras; consigna ejecutable para transferir lo aprendido al entorno real o al proyecto del bloque con un entregable observable y criterio claro de verificación. Debe ser una resolución de caso, análisis o producto técnico verificable, NO un mapa conceptual, folleto, reflexión genérica o lista. Nombra el entregable por la acción técnica concreta y evita lenguaje administrativo ("portafolio de evidencias", "expediente de bloque", "memoria técnica", "reporte técnico", "presentación de resultados", "lámina"). PROHIBIDO redactar consignas vacías como "reflexiona con tus compañeros" o "comparte en plenaria" sin producto concreto. PROHIBIDO mencionar que un docente evaluará o revisará el entregable; tú mismo aplicas el criterio y registras el resultado.
(k) "autoevaluacion": arreglo de 2 preguntas reflexivas específicas sobre el dominio del tema (${f.autoevaluacionPerItem.min} a ${f.autoevaluacionPerItem.max} palabras cada una).
(l) "recursos": arreglo de 2 recursos del catálogo curado o portales institucionales oficiales. PROHIBIDO google.com/search, youtube.com/results o URLs inventadas.
(m) "productoIntegrador": ${f.productoIntegrador.min} a ${f.productoIntegrador.max} palabras; evidencia técnica concreta, en segunda persona, que conservas para tu proyecto. PROHIBIDO "portafolio de evidencias", "expediente de bloque" o cualquier etiqueta administrativa; describe el producto por lo que demuestra técnicamente.
(n) "sintesisVisual": objeto OBLIGATORIO para 08_Presentaciones y 09_Infografías:
    - "conceptoBreve": ${f.sintesisVisualConceptoBreve.min} a ${f.sintesisVisualConceptoBreve.max} palabras; oración completa con sujeto, verbo conjugado y predicado que explica qué es y cómo funciona el concepto central (PROHIBIDO entregar solo un título o sintagma nominal sin verbo).
    - "formulaOReglaClave": ${adapter.keyFormulaOrRuleDirective}
    - "ejemploBreve": DEBE sintetizar el MISMO caso y los MISMOS datos/fuentes de "ejemploResuelto" (PROHIBIDO inventar otro ejercicio distinto o telegráfico):
      * "planteamiento": ${f.sintesisVisualEjemploPlanteamiento.min} a ${f.sintesisVisualEjemploPlanteamiento.max} palabras autónomas con contexto, datos/fuente y meta clara (>= 45 caracteres).
      * "pasos": ${f.sintesisVisualEjemploPasosPerItem.minCount} o ${f.sintesisVisualEjemploPasosPerItem.maxCount} pasos completos de ${f.sintesisVisualEjemploPasosPerItem.min} a ${f.sintesisVisualEjemploPasosPerItem.max} palabras que muestren el desarrollo y la conclusión o valor verificado.
      * "conclusion": ${f.sintesisVisualEjemploConclusion.min} a ${f.sintesisVisualEjemploConclusion.max} palabras con el resultado concreto y su interpretación.
    - "mapaConceptual": { "definicionClave": ${f.sintesisVisualMapaDefinicion.min} a ${f.sintesisVisualMapaDefinicion.max} palabras sin tautologías; "criterioDesarrollo": ${f.sintesisVisualMapaCriterio.min} a ${f.sintesisVisualMapaCriterio.max} palabras; "errorComun": ${f.sintesisVisualMapaError.min} a ${f.sintesisVisualMapaError.max} palabras; "correccionBreve": ${f.sintesisVisualMapaCorreccion.min} a ${f.sintesisVisualMapaCorreccion.max} palabras }

CONTRAEJEMPLOS NEGATIVOS (PROHIBIDO — ESTO ES SUPERFICIAL Y SERÁ RECHAZADO):
- MAL ejemploResuelto: "En el plantel se analiza una situación real del entorno con dos registros comparables. Paso 1: Identifica los datos relevantes. Paso 2: Aplica el criterio adecuado..." → RECHAZADO por vacío y genérico (sin datos, código, norma ni fragmento concreto).
- MAL aplicacionResuelta: repetir el mismo caso, las mismas cantidades o el mismo texto de "ejemploResuelto" cambiando dos adjetivos → RECHAZADO por duplicación.
- MAL aplicacionResuelta: "64 GB - 12 GB - 15 GB = 37 GB" como único desarrollo → RECHAZADO por aritmética trivial sin procedimiento técnico.
- MAL aplicacion: "Crea un mapa conceptual..." o "Escribe una reflexión..." → RECHAZADO por no ser resolución de caso ni producto técnico verificable.
- MAL productoIntegrador: "Guarda tu trabajo en el portafolio de evidencias" → RECHAZADO por lenguaje administrativo y voz no estudiantil.
- MAL practica[0]: "Retoma la tabla del ejemplo anterior e investiga en internet cómo aplicarla en tu comunidad." → RECHAZADO por no ser autocontenido ni resoluble en cuaderno.
- MAL aplicacion: "Reflexiona con tus compañeros sobre la importancia del tema y comparte tus conclusiones en plenaria." → RECHAZADO por carecer de entregable observable y criterio de verificación.

REGLAS DE HIGIENE TIPOGRÁFICA Y MATEMÁTICA:
1. Usa símbolos Unicode limpios: √, ², ³, ≠, ≤, ≥, ≈, °, ×, ÷, π, Δ.
2. PROHIBIDO escribir "raiz(...)", "sqrt(...)", "!=", "\\frac", "\\begin{vmatrix}", "\\begin{pmatrix}", "\\begin{bmatrix}", "\\\\", "$...$" o subíndices con guion bajo como "x_v", "D_x" o "M_(simple)". Para determinantes usa notación lineal clara, p. ej. D = |a1, b1 ; a2, b2| = (a1·b2) - (a2·b1).
3. Contextualiza en "motivacion", "aplicacionResuelta" y "aplicacion" sin repetir mecánicamente "en Puebla" ni "PAEC" en cada párrafo, paso o ejercicio, y SIN introducir analogías de laboratorio químico ni seguridad en taller cuando la asignatura no es experimental ni técnica.
4. Sintaxis JSON estricta: usa comillas simples dentro de textos y evita comillas dobles sin escapar.

AUTOCHEQUEO ANTES DE RESPONDER (OBLIGATORIO PARA CADA SESIÓN):
Cuenta las palabras reales de "contenido", "ejemploResuelto", "aplicacionResuelta", "practica" y el total de la sesión ANTES de escribir el JSON final:
- ¿Cada párrafo de "contenido" tiene 100–120 palabras (3 párrafos = ${f.contenido.min}–${f.contenido.max} palabras en total)?
- ¿"ejemploResuelto" suma ${f.ejemploResuelto.min}–${f.ejemploResuelto.max} palabras con "Planteamiento:", Pasos 1–3 y cierre LITERAL con "Paso 4: Conclusión:" o "Paso 4: Resultado:" en líneas separadas?
- ¿"aplicacionResuelta" suma ${f.aplicacionResuelta.min}–${f.aplicacionResuelta.max} palabras (objetivo 100–135) sobre un CASO COMPLETAMENTE DISTINTO a "ejemploResuelto", narrado en segunda persona y situado en un plantel o comunidad, con 3 pasos que operan con datos o elementos del caso y una "verificacion" con resultado ya comprobado?
- ¿La "aplicacionResuelta" resuelve el procedimiento técnico del objetivo con al menos 2 herramientas/parámetros reales y una decisión, y NO es solo una suma, resta o regla de tres?
- ¿La "aplicacionResuelta" usa una secuencia de cálculo, procedimiento, fórmula o modelo DISTINTO al "ejemploResuelto", y no solo cambia las cifras?
- ¿Toda métrica o unidad, cuando exista, tiene unidad, instrumento y criterio de validez, y la verificación del ejemplo contrasta contra un límite/norma/cálculo inverso/dato observado?
- ¿La "aplicacion" es una resolución de caso o producto técnico, no un mapa conceptual/reflexión/folleto, y el "productoIntegrador" evita "portafolio de evidencias" y "expediente de bloque"?
- ¿El "ejemploResuelto" avanza sin saltos lógicos y la "aplicacionResuelta" mantiene una escala de datos comparable y el fenómeno central del objetivo?
- ¿"practica[0]" es 100% autocontenido en cuaderno (45–75 palabras), "practica[1]" es un ejercicio resoluble con datos, casos o evidencias y consigna cerrada (45–75 palabras), cada "pista" tiene 18–30 palabras y cada "solucion" tiene 3–5 pasos concretos?
- ¿Evitaste dirigirte a un evaluador o docente ("Tu trabajo será evaluado") y toda comprobación queda en tus propias manos con resultado observable?
- ¿La sesión completa suma ${SESSION_PLAN_WORD_CONTRACT.targetMin}–${SESSION_PLAN_WORD_CONTRACT.targetMax} palabras e incluye "contractVersion": "v3" y "sintesisVisual" completo?
Si algún campo está por debajo del rango objetivo o cae en un contraejemplo superficial, REESCRÍBELO con detalle disciplinar auténtico antes de responder.`;
}

function buildFamilyExamplePlan(
  family: EpistemologicalFamily,
  firstSession: number
): SessionPlan {
  switch (family) {
    case 'computacional_algoritmica':
      return {
        sessionNumber: firstSession,
        contractVersion: 'v3',
        objetivo:
          'Diseñas reglas de verificación de contraseñas seguras y evalúas su espacio de búsqueda mediante algoritmos condicionales claros para proteger cuentas escolares.',
        motivacion:
          'En el laboratorio de cómputo del plantel, varios estudiantes guardan trabajos en plataformas educativas usando fechas de nacimiento o palabras cortas como clave de acceso. Cuando alguien prueba combinaciones automatizadas desde un script sencillo, una contraseña de seis letras minúsculas cae en segundos y expone calificaciones o correos personales. Entender cómo crecen las combinaciones posibles te permite diseñar políticas de seguridad medibles y escribir validadores automáticos confiables.',
        saberesPrevios:
          'Recuerda cómo funcionan las variables de cadena, las potencias y las estructuras condicionales si-entonces que empleaste en diagramas anteriores. Piensa en cuántas teclas distintas tiene un teclado estándar y responde: ¿por qué agregar dos caracteres y un símbolo vuelve mucho más difícil adivinar una clave?',
        contenido:
          'La seguridad de una contraseña depende de dos factores medibles: el tamaño del alfabeto permitido (N) y la longitud de la cadena (L). El espacio total de combinaciones posibles se calcula como N elevado a L. Si una clave usa solo 26 letras minúsculas con longitud 6, existen 26⁶ = 308,915,776 combinaciones. En cambio, al combinar minúsculas, mayúsculas, dígitos y 10 símbolos especiales, el alfabeto crece a N = 72 y multiplica la entropía real de forma exponencial. Esta relación matemática demuestra por qué añadir longitud y variedad de caracteres protege muchísimo mejor cualquier cuenta estudiantil que una palabra corta pero rebuscada.\n\nPara automatizar la verificación en un algoritmo determinista, defines cuatro banderas booleanas iniciales en falso: tieneMayuscula, tieneMinuscula, tieneDigito y tieneSimbolo. Luego recorres cada carácter de la cadena con un ciclo para desde el índice 0 hasta longitud menos 1, clasificando cada símbolo mediante condicionales excluyentes o rangos de códigos ASCII bien delimitados. Al terminar el recorrido completo sin interrupciones, evalúas una conjunción lógica que exige longitud mayor o igual a 10 y las cuatro banderas verdaderas de manera simultánea, además de comprobar que la cadena no figure en un diccionario local de claves filtradas como 1234567890 o password123.\n\nUn error frecuente al programar validadores consiste en revisar únicamente la longitud e ignorar patrones predecibles o secuencias repetidas como aaaaaaaaaa, cuya entropía efectiva es mínima aunque cumpla diez caracteres. Otro fallo habitual es escribir operadores lógicos O en lugar de Y, lo que acepta claves vulnerables que cumplen solo una regla aislada. Para comprobar que tu algoritmo funciona correctamente en cualquier escenario real, diseña cuatro casos de prueba de frontera antes de implementarlo: una cadena de 9 caracteres completos (rechazada), una de 10 sin símbolo (rechazada), una de 10 con las cuatro clases (aceptada) y una clave filtrada común (rechazada).',
        ejemploResuelto:
          'Planteamiento: El comité de biblioteca escolar configura cuentas personales para 120 estudiantes y duda entre exigir claves de 6 dígitos numéricos (N = 10) o claves de 8 caracteres con letras minúsculas y dígitos (N = 36), considerando un atacante automatizado que ejecuta 1,000,000 intentos de acceso por segundo.\nPaso 1: Calcula el espacio de combinaciones para el esquema numérico: C1 = 10⁶ = 1,000,000 combinaciones distintas. A una velocidad sostenida de 1,000,000 intentos por segundo, el tiempo máximo para agotar todas las claves posibles es 1,000,000 ÷ 1,000,000 = 1 segundo completo de cómputo.\nPaso 2: Calcula el espacio total para el esquema alfanumérico de 8 caracteres: C2 = 36⁸ = 2,821,109,907,456 combinaciones posibles. Divide este total exacto entre la misma tasa de ataque de 1,000,000 intentos/s para estimar la duración real de fuerza bruta continua sin bloqueos.\nPaso 3: Obtienes 2,821,109.9 segundos; al dividir entre 86,400 segundos por día resultan aproximadamente 32.65 días de búsqueda ininterrumpida. Además, el algoritmo de registro aplica la regla estricta: SI longitud ≥ 8 Y tieneLetra Y tieneDigito ENTONCES estado = Valida SINO estado = Rechazada.\nPaso 4: Resultado: El esquema alfanumérico de 8 caracteres multiplica la resistencia por más de 2.8 millones de veces respecto al PIN de 6 dígitos, pasando de 1 segundo a 32.65 días continuos, y debe complementarse con bloqueo temporal automático tras 5 intentos fallidos.',
        aplicacionResuelta: {
          planteamiento:
            'El equipo de prensa escolar recibe 45 archivos por formulario web y necesita una regla automática para rechazar adjuntos mayores a 5 MB o distintos de .pdf y .png.',
          pasos: [
            'Define entradas por archivo: tamanoMB (real) y extension convertida a minúsculas para normalizar .PDF.',
            'Aplica la regla: SI tamanoMB ≤ 5 Y (extension == .pdf O extension == .png) ENTONCES Aceptar SINO Cuarentena.',
            'Evalúa reporte.exe (1.2 MB) y cartel.PDF (4.8 MB): el primero falla extensión y el segundo cumple ambas cláusulas.',
          ],
          resultado:
            'Solo cartel.PDF de 4.8 MB es aceptado; reporte.exe se envía a cuarentena automática.',
          verificacion:
            'Prueba la frontera de 5.0 MB .png (aceptado) y 5.1 MB .pdf (rechazado) para validar la desigualdad.',
        },
        practica: [
          {
            enunciado:
              'Un sistema de acceso al taller usa claves de 4 letras mayúsculas (N = 26) y un script de auditoría prueba 50,000 claves por segundo. Calcula las combinaciones posibles (26⁴), determina el tiempo máximo en segundos y escribe en pseudocódigo validarClave(cadena) exigiendo longitud ≥ 8 y un dígito.',
            pista:
              'Eleva 26 a la cuarta potencia, divide entre 50,000 intentos/s y recorre la cadena activando una bandera tieneDigito antes del condicional final.',
            solucion: [
              'Paso 1: Combinaciones 26⁴ = 456,976 claves.',
              'Paso 2: Tiempo = 456,976 ÷ 50,000 = 9.14 segundos.',
              'Respuesta final: validarClave retorna verdadero solo si longitud ≥ 8 Y tieneDigito es verdadero.',
            ],
          },
          {
            enunciado:
              'Un validador dice: SI longitud ≥ 10 O tieneSimbolo ENTONCES aceptar SINO rechazar. Al probarlo aceptó ab! (3 caracteres) y 1234567890. Identifica los dos defectos lógicos del algoritmo, reescribe la condición para exigir longitud ≥ 10, letra, dígito y símbolo, y crea dos casos de prueba.',
            pista:
              'Compara las tablas de verdad del operador O frente a Y y verifica qué ocurre cuando falta una clase de carácter.',
            solucion: [
              'Paso 1: El operador O aprueba con una sola regla (ab! tiene símbolo; 1234567890 mide 10 sin letra ni símbolo).',
              'Paso 2: Corrige con Y: longitud ≥ 10 Y tieneLetra Y tieneDigito Y tieneSimbolo.',
              'Respuesta final: ab! se rechaza y Red#2026ab se acepta.',
            ],
          },
        ],
        aplicacion:
          'Redacta en tu cuaderno una política de tres reglas verificables para las cuentas del aula de cómputo, escribe el pseudocódigo completo del validador con operador Y, y agrega una tabla de cuatro casos de prueba de frontera (dos válidos y dos rechazados) con su salida esperada.',
        autoevaluacion: [
          '¿Puedo calcular combinaciones con N elevado a L y estimar tiempos de prueba?',
          '¿Verifico con casos de frontera que mis condiciones Y/O no acepten entradas inválidas?',
        ],
        recursos: [
          {
            titulo: 'Guía oficial de ciberseguridad básica para estudiantes',
            url: 'https://www.gob.mx/sep',
            tipo: 'web',
          },
          {
            titulo: 'Fundamentos de algoritmos y lógica booleana en Khan Academy',
            url: 'https://es.khanacademy.org/computing/computer-science',
            tipo: 'lectura',
          },
        ],
        productoIntegrador:
          'Integra a tu portafolio la ficha técnica del módulo de acceso del proyecto: diagrama de flujo completo del validador de credenciales, tabla de cuatro pruebas de frontera documentadas y cálculo comparativo verificable de resistencia frente a ataques de fuerza bruta.',
        sintesisVisual: {
          conceptoBreve:
            'El espacio de búsqueda de una contraseña crece exponencialmente como N elevado a L, y un validador algorítmico comprueba cada regla mediante banderas booleanas y conjunción lógica.',
          formulaOReglaClave: 'Combinaciones = N^L ; Tiempo = N^L ÷ tasa',
          ejemploBreve: {
            planteamiento:
              'Compara claves de 6 dígitos (N = 10) contra 8 caracteres alfanuméricos (N = 36) frente a 1,000,000 intentos por segundo.',
            pasos: [
              'Calcula 10⁶ = 1,000,000 combinaciones, agotadas en exactamente 1 segundo.',
              'Calcula 36⁸ = 2.82 × 10¹² combinaciones, equivalentes a 32.65 días continuos.',
              'Valida el registro exigiendo longitud ≥ 8 Y letra Y dígito con bloqueo tras 5 fallos.',
            ],
            conclusion:
              'Ampliar el alfabeto y la longitud eleva la resistencia de 1 segundo a más de 32 días.',
          },
          mapaConceptual: {
            definicionClave:
              'Un validador de credenciales inspecciona longitud y clases de caracteres mediante banderas booleanas combinadas con el operador lógico Y.',
            criterioDesarrollo:
              'Recorre la cadena carácter por carácter, activa banderas y comprueba todas las condiciones en conjunto.',
            errorComun:
              'Usar el operador lógico O en vez de Y, aprobando cadenas cortas o de una sola clase.',
            correccionBreve:
              'Sustituye O por Y y ejecuta cuatro casos de prueba de frontera antes de publicar la regla.',
          },
        },
      };

    case 'cuantitativa_experimental':
      return {
        sessionNumber: firstSession,
        contractVersion: 'v3',
        objetivo:
          'Modelas relaciones lineales entre consumo energético y costo total mediante ecuaciones de primer grado para estimar y comprobar presupuestos escolares verificables.',
        motivacion:
          'En el taller escolar se conectan equipos de cómputo y lámparas durante jornadas extendidas, y al recibir el recibo bimestral surge la duda de cuánto corresponde al cargo fijo de servicio y cuánto al consumo en kilowatts-hora. Si solo divides el monto total entre los días de clase, obtienes un promedio engañoso que impide proyectar ahorros reales. Modelar el gasto con una ecuación lineal te permite anticipar costos exactos.',
        saberesPrevios:
          'Recupera cómo identificar la variable independiente y la variable dependiente en una tabla de valores, así como las propiedades de la igualdad para despejar una incógnita. Observa un recibo doméstico y responde: ¿qué parte del pago permanece constante aunque el consumo sea cero?',
        contenido:
          'Una función lineal de costo relaciona una variable independiente x (cantidad de unidades consumidas o producidas) con una variable dependiente C(x) mediante la expresión algebraica C(x) = m·x + b. El parámetro b representa el cargo fijo inicial que se cubre incluso cuando x = 0, mientras que m es la razón de cambio constante o costo unitario expresado en pesos por unidad medida. Reconocer el significado físico, geométrico y económico de ambos parámetros dentro del contexto real evita confundir incrementos proporcionales con cuotas fijas y te permite comparar tarifas escolares o comunitarias distintas con criterios objetivos y verificables.\n\nPara construir el modelo a partir de dos registros reales (x1, C1) y (x2, C2), primero calculas la pendiente mediante m = (C2 − C1) ÷ (x2 − x1), conservando estrictamente el mismo orden en numerador y denominador para preservar el signo correcto de la variación. Después sustituyes el valor de m y cualquiera de los dos pares ordenados en C = m·x + b para despejar la ordenada al origen b. Con la ecuación completa puedes predecir el gasto para cualquier nivel de consumo o resolver la ecuación inversa x = (C − b) ÷ m cuando el plantel fija un techo presupuestal máximo.\n\nAl interpretar la solución debes revisar tres criterios de consistencia matemática y física: las unidades deben cancelarse de manera coherente (pesos ÷ (pesos/kWh) = kWh), el valor despejado debe pertenecer al dominio real del fenómeno (consumos no negativos) y la sustitución directa en la ecuación original debe reproducir exactamente ambos datos de partida sin discrepancias. Un error frecuente consiste en invertir x y C al calcular la pendiente o en olvidar restar el cargo fijo b antes de dividir entre m, error que sobreestima gravemente el consumo realmente permitido por el presupuesto escolar disponible y conduce a déficits evitables.',
        ejemploResuelto:
          'Planteamiento: El aula audiovisual del plantel registró dos recibos bimestrales consecutivos bajo la misma tarifa eléctrica fija: en febrero consumió 120 kWh y pagó 484 pesos; en abril consumió 200 kWh y pagó 740 pesos. Determina la ecuación lineal de costo C(x) y calcula cuántos kWh máximos cubre un presupuesto de 900 pesos.\nPaso 1: Identifica los pares ordenados (120, 484) y (200, 740), donde x representa el consumo en kWh y C el importe en pesos. Calcula la pendiente constante: m = (740 − 484) ÷ (200 − 120) = 256 ÷ 80 = 3.2 pesos/kWh.\nPaso 2: Sustituye m = 3.2 y el primer punto (120, 484) en C = m·x + b para hallar el cargo fijo bimestral: 484 = 3.2(120) + b → 484 = 384 + b → b = 100 pesos. La ecuación queda C(x) = 3.2x + 100.\nPaso 3: Plantea el límite presupuestal de 900 pesos: 3.2x + 100 = 900. Resta 100 pesos en ambos miembros para obtener 3.2x = 800 pesos, y divide entre 3.2 pesos/kWh: x = 800 ÷ 3.2 = 250 kWh máximos.\nPaso 4: Resultado: El modelo verificado es C(x) = 3.2x + 100 pesos; comprobando en el recibo de abril, 3.2(200) + 100 = 740 pesos exactos, y con 900 pesos el consumo máximo permitido sin déficit presupuestal es de 250 kWh.',
        aplicacionResuelta: {
          planteamiento:
            'Un huerto escolar cuenta con un tinaco de 450 L para riego por goteo que descarga 18 L por hora y exige conservar 90 L de reserva.',
          pasos: [
            'Modela el volumen restante tras t horas como V(t) = 450 − 18t, con pendiente −18 L/h.',
            'Iguala a la reserva mínima: 450 − 18t = 90 → −18t = −360 → t = 20 horas.',
            'Verifica unidades: 360 L ÷ (18 L/h) = 20 h continuas antes de alcanzar la reserva.',
          ],
          resultado:
            'El riego puede operar un máximo de 20 horas sin bajar de 90 L.',
          verificacion:
            'Sustituye t = 20 en V(20) = 450 − 18(20) = 90 L exactos.',
        },
        practica: [
          {
            enunciado:
              'Una cooperativa estudiantil imprime cuadernillos de ejercicios con un costo fijo de 320 pesos y un cargo variable de 14 pesos por ejemplar. Escribe la ecuación C(x) según el número de ejemplares x, calcula el costo de 65 cuadernillos y determina cuántos ejemplares completos cubre un fondo de 1,580 pesos.',
            pista:
              'Usa C(x) = 14x + 320; evalúa primero x = 65 y luego resuelve 14x + 320 = 1580 restando 320 antes de dividir.',
            solucion: [
              'Paso 1: C(x) = 14x + 320 pesos.',
              'Paso 2: C(65) = 14(65) + 320 = 1,230 pesos.',
              'Respuesta final: 14x = 1260 → x = 90 cuadernillos exactos.',
            ],
          },
          {
            enunciado:
              'Para C(x) = 3.2x + 100 pesos, un alumno afirmó que con 900 pesos consume 281.25 kWh al dividir 900 ÷ 3.2. Diagnostica su error, calcula el sobrecosto real de consumir 281.25 kWh y fija un tope semanal (en 8 semanas) para no superar 820 pesos.',
            pista:
              'Evalúa x = 281.25 incluyendo b = 100 para medir el sobrecosto y después despeja x cuando C = 820 antes de dividir entre 8 semanas.',
            solucion: [
              'Paso 1: Omitió b = 100; C(281.25) = 1,000 pesos (sobrecosto de 100 pesos).',
              'Paso 2: 3.2x + 100 = 820 → x = 225 kWh bimestrales.',
              'Respuesta final: Tope semanal = 225 ÷ 8 = 28.125 kWh (28 kWh/semana).',
            ],
          },
        ],
        aplicacion:
          'Recaba dos valores reales de un servicio o insumo escolar (por ejemplo fotocopias o consumo de agua), escribe en tu cuaderno la ecuación lineal C(x) = m·x + b, despeja el máximo permitido para un presupuesto fijo y demuestra el resultado sustituyendo en la ecuación original.',
        autoevaluacion: [
          '¿Distingo claramente la razón de cambio m del cargo fijo b en un problema real?',
          '¿Comprobé mi resultado sustituyendo el valor despejado en la ecuación original?',
        ],
        recursos: [
          {
            titulo: 'Ecuaciones y funciones lineales aplicadas en Khan Academy',
            url: 'https://es.khanacademy.org/math/algebra',
            tipo: 'lectura',
          },
          {
            titulo: 'Graficación y modelado lineal en GeoGebra',
            url: 'https://www.geogebra.org/graphing',
            tipo: 'web',
          },
        ],
        productoIntegrador:
          'Agrega a tu portafolio la hoja de modelado financiero del proyecto: tabla ordenada con dos mediciones reales verificadas, cálculo detallado de pendiente y ordenada al origen, proyección del tope presupuestal del bloque y comprobación numérica directa paso a paso.',
        sintesisVisual: {
          conceptoBreve:
            'Una función lineal C(x) = m·x + b combina una razón de cambio constante m con un valor inicial b para modelar y verificar costos o consumos.',
          formulaOReglaClave: 'C(x) = m·x + b ; m = (C2 − C1) ÷ (x2 − x1)',
          ejemploBreve: {
            planteamiento:
              'Dos recibos eléctricos registran 120 kWh por 484 pesos y 200 kWh por 740 pesos; halla el modelo y el límite para 900 pesos.',
            pasos: [
              'Calcula la pendiente m = (740 − 484) ÷ (200 − 120) = 3.2 pesos/kWh.',
              'Despeja el cargo fijo: b = 484 − 3.2(120) = 100 pesos, obteniendo C(x) = 3.2x + 100.',
              'Resuelve 3.2x + 100 = 900 → x = 800 ÷ 3.2 = 250 kWh máximos.',
            ],
            conclusion:
              'Con 900 pesos el aula puede consumir hasta 250 kWh y el modelo coincide exactamente con ambos recibos.',
          },
          mapaConceptual: {
            definicionClave:
              'La función lineal expresa una variación constante m a partir de una condición inicial fija b.',
            criterioDesarrollo:
              'Calcula m respetando el orden de los pares, despeja b y verifica por sustitución.',
            errorComun:
              'Dividir el presupuesto total entre m sin restar primero el cargo fijo b.',
            correccionBreve:
              'Resta b en ambos lados antes de dividir entre m y comprueba las unidades.',
          },
        },
      };

    case 'humanistica_comunicativa_social':
      return {
        sessionNumber: firstSession,
        contractVersion: 'v3',
        objetivo:
          'Identificas la tesis, las razones y la garantía argumentativa en un texto de opinión para evaluar la solidez de una postura sin caer en falacias.',
        motivacion:
          'Cada semana circulan en redes vecinales y periódicos locales textos que defienden posturas opuestas sobre el transporte público, los horarios comerciales o el uso de plazas comunitarias. Muchos persuaden usando adjetivos emotivos o ataques personales en lugar de razones verificables. Aprender a desmontar la estructura interna de un argumento te permite tomar una posición propia, dialogar con rigor y distinguir un razonamiento válido de una manipulación retórica.',
        saberesPrevios:
          'Retoma la diferencia entre un hecho observable y una opinión personal que trabajaste en lecturas anteriores, así como el uso de conectores causales como porque, por consiguiente y sin embargo. Piensa en una discusión reciente y responde: ¿qué convierte una simple preferencia en un argumento defendible?',
        contenido:
          'Un argumento sólido articula tres componentes reconocibles en cualquier discurso público, periodístico o académico: la tesis o afirmación central que el autor busca defender, las razones o evidencias verificables que la respaldan y la garantía que explica por qué esas razones justifican la tesis propuesta. En un texto de opinión bien construido, estos elementos aparecen enlazados mediante marcadores discursivos de causa, consecuencia y concesión que guían la lectura crítica del destinatario. Reconocer la tesis exige formular en una oración declarativa precisa qué postura defiende el texto, diferenciándola del tema general o del conflicto comunitario inicial sobre el que se conversa.\n\nEvaluar la calidad argumentativa implica aplicar tres criterios explícitos derivados de la lógica informal contemporánea: pertinencia (las razones guardan relación directa y comprobable con la tesis defendida), suficiencia (el respaldo alcanza para sostener el alcance real de la afirmación sin incurrir en generalizaciones apresuradas) y aceptabilidad (las premisas provienen de hechos documentados, documentos públicos, testimonios verificables o principios éticos compartidos por la comunidad). Además, un texto riguroso incorpora el contraargumento de forma honesta y respetuosa: anticipa de buena fe la objeción más fuerte del interlocutor y la refuta mediante razones concretas, evitando descalificaciones personales o caricaturas de la postura contraria.\n\nEntre los errores más frecuentes al analizar textos argumentativos destaca confundir el tema general con la tesis defendida o aceptar una postura únicamente porque coincide con creencias previas del lector. También es común pasar por alto falacias informales muy extendidas como el ataque personal (ad hominem), la apelación acrítica a la mayoría (ad populum) o el falso dilema que reduce un problema complejo a solo dos salidas extremas. Para comprobar que tu análisis textual es verdaderamente riguroso y verificable, reescribe la tesis en una sola oración declarativa y verifica si las razones citadas conservan fuerza lógica real cuando eliminas los adjetivos emotivos del autor.',
        ejemploResuelto:
          'Planteamiento: Analiza el siguiente fragmento editorial publicado en un diario local sobre movilidad urbana: La ampliación de banquetas en el centro histórico beneficia al comercio vecinal, puesto que facilita el tránsito seguro de adultos mayores y familias que recorren los locales a pie; aunque algunos conductores temen menos estacionamiento, las calles peatonales cercanas ya mostraron mayor permanencia de visitantes.\nPaso 1: Delimita el tema general del texto (movilidad urbana y diseño de banquetas en el centro histórico) y extrae la tesis central en una sola oración declarativa clara y comprobable: la ampliación de banquetas en el centro histórico beneficia al comercio vecinal.\nPaso 2: Identifica las razones introducidas por el conector causal puesto que: la medida favorece el tránsito seguro de adultos mayores y familias que recorren los negocios caminando, lo cual establece la garantía implícita de que mayor accesibilidad peatonal incrementa la afluencia comercial diaria.\nPaso 3: Reconoce el contraargumento introducido por el conector concesivo aunque (el temor legítimo de conductores ante la reducción de cajones de estacionamiento) y distingue la refutación apoyada en el antecedente concreto de calles peatonales cercanas donde aumentó la permanencia de visitantes.\nPaso 4: Conclusión: El argumento presenta estructura completa (tesis, razón pertinente, garantía reconocible y refutación del contraargumento sin ataques personales), aunque ganaría mayor suficiencia probatoria si citara testimonios documentados de comerciantes o informes municipales de las calles peatonales mencionadas.',
        aplicacionResuelta: {
          planteamiento:
            'En un grupo vecinal circula este aviso: No debemos aprobar el reglamento de reciclaje porque quien lo redactó llegó hace poco a la colonia y nunca asistió a las juntas pasadas.',
          pasos: [
            'Extrae la tesis implícita: rechazar la propuesta de reglamento de reciclaje vecinal.',
            'Examina la única razón ofrecida: la antigüedad del autor en la colonia y su asistencia previa a juntas.',
            'Contrasta con el criterio de pertinencia: la premisa ataca al autor en lugar de evaluar el contenido del reglamento.',
          ],
          resultado:
            'El aviso incurre en falacia ad hominem y carece de razones pertinentes sobre la viabilidad del reglamento.',
          verificacion:
            'Si omites la alusión personal al autor, no queda ningún argumento sobre operación, costos ni impacto ambiental.',
        },
        practica: [
          {
            enunciado:
              'Lee esta carta escolar: Instalar bebederos con filtro reducirá las botellas plásticas en el recreo, ya que habrá agua potable gratuita toda la jornada; si bien requieren limpieza periódica, la cooperativa puede asignar una comisión rotativa. Identifica por separado tesis, razón principal, contraargumento y refutación.',
            pista:
              'Subraya los conectores ya que y si bien: el primero introduce la razón que sostiene la tesis y el segundo marca la objeción anticipada.',
            solucion: [
              'Paso 1: Tesis: instalar bebederos con filtro reducirá las botellas plásticas en el recreo.',
              'Paso 2: Razón: disponibilidad de agua potable gratuita durante toda la jornada.',
              'Respuesta final: Contraargumento: requiere limpieza periódica; refutación: comisión rotativa de la cooperativa.',
            ],
          },
          {
            enunciado:
              'Un cartel escolar dice: O prohibimos por completo el celular en la escuela o renunciamos a la disciplina; además, todo el mundo sabe que solo distrae. Identifica las dos falacias, explica por qué debilitan la postura y redacta un argumento sólido con concesión y razón pertinente.',
            pista:
              'Revisa si se reducen las salidas a dos extremos excluyentes y si se reemplaza la evidencia por lo que supuestamente todo el mundo sabe.',
            solucion: [
              'Paso 1: Falso dilema (ignora reglas intermedias) y ad populum (todo el mundo sabe).',
              'Paso 2: Ambas falacias sustituyen evidencia verificable por polarización retórica.',
              'Respuesta final: Regular el celular evita interrupciones; aunque sirve como diccionario o cronómetro, conviene limitarlo a actividades guiadas.',
            ],
          },
        ],
        aplicacion:
          'Selecciona un artículo breve de opinión o comunicado escolar real de tu entorno, subraya su tesis central y sus conectores causales o concesivos, y entrega en tu cuaderno una ficha crítica escrita que evalúe pertinencia, suficiencia y posible presencia de falacias con justificación textual verificable.',
        autoevaluacion: [
          '¿Distingo con claridad el tema general de la tesis defendida por un autor?',
          '¿Identifico cuándo una postura sustituye evidencias por una falacia ad hominem o falso dilema?',
        ],
        recursos: [
          {
            titulo: 'Repositorio de lectura crítica y argumentación de la UNAM',
            url: 'https://portalacademico.cch.unam.mx/alumno/tlriid3',
            tipo: 'lectura',
          },
          {
            titulo: 'Biblioteca Digital Mexicana de fuentes históricas y culturales',
            url: 'https://bdmx.mx/',
            tipo: 'web',
          },
        ],
        productoIntegrador:
          'Incorpora al portafolio el dictamen argumentativo completo de un texto comunitario vinculado con tu proyecto: transcripción fiel del fragmento clave, desglose ordenado de tesis, razones, garantía y contraargumento, y evaluación escrita sobre pertinencia, suficiencia probatoria y ausencia de falacias.',
        sintesisVisual: {
          conceptoBreve:
            'Un argumento sólido vincula una tesis defendible con razones pertinentes y un contraargumento refutado, evitando falacias que desvían la atención hacia ataques personales o falsos dilemas.',
          formulaOReglaClave: 'Tesis + Razones pertinentes + Garantía + Refutación de objeción',
          ejemploBreve: {
            planteamiento:
              'Editorial local sobre ampliar banquetas en el centro histórico para favorecer el comercio vecinal y la movilidad peatonal.',
            pasos: [
              'Extrae la tesis central: ampliar banquetas beneficia al comercio vecinal.',
              'Ubica la razón causal (tránsito seguro de familias) y el contraargumento (menos estacionamiento).',
              'Evalúa la refutación mediante calles peatonales previas y señala qué evidencia faltaría citar.',
            ],
            conclusion:
              'La estructura argumentativa es coherente y libre de falacias, aunque requiere respaldar las ventas con registros.',
          },
          mapaConceptual: {
            definicionClave:
              'La estructura argumentativa organiza tesis, razones verificables y refutaciones para justificar una postura con rigor.',
            criterioDesarrollo:
              'Evalúa pertinencia, suficiencia y aceptabilidad de las premisas mediante conectores causales y concesivos.',
            errorComun:
              'Confundir el tema con la tesis o aceptar ataques personales como si fueran pruebas válidas.',
            correccionBreve:
              'Reescribe la tesis en una oración declarativa y verifica si las razones se sostienen sin adjetivos emotivos.',
          },
        },
      };

    case 'corporal_motriz':
      return {
        sessionNumber: firstSession,
        contractVersion: 'v3',
        objetivo:
          'Regulas la intensidad de tu entrenamiento aeróbico mediante la frecuencia cardiaca y la escala de esfuerzo percibido para ejecutar circuitos escolares con seguridad postural.',
        motivacion:
          'Durante los circuitos de resistencia en la cancha escolar, es habitual ver estudiantes que inician corriendo a máxima velocidad durante dos minutos y abandonan exhaustos antes de completar el bloque, mientras otros caminan sin elevar suficientemente su pulso. Dosificar la carga física con indicadores fisiológicos objetivos evita mareos, sobrecargas articulares y desmotivación, y convierte el ejercicio en un hábito saludable sostenible para toda la comunidad.',
        saberesPrevios:
          'Recuerda cómo tomar tu pulso radial en la muñeca o carotídeo en el cuello durante 15 segundos y multiplicarlo por 4 para obtener latidos por minuto. Reflexiona sobre tu última clase práctica y responde: ¿qué señales corporales te indican que pasaste de esfuerzo moderado a fatiga excesiva?',
        contenido:
          'La dosificación del ejercicio aeróbico se fundamenta en controlar de forma consciente la zona de frecuencia cardiaca de entrenamiento sin comprometer la técnica biomecánica en ningún gesto motor. Una estimación práctica de la frecuencia cardiaca máxima (FCM) en jóvenes adolescentes consiste en restar la edad en años a 220. Para desarrollar resistencia cardiorrespiratoria segura en educación media superior se trabaja habitualmente entre el 60% y el 75% de la FCM, franja fisiológica saludable en la que el sistema cardiorrespiratorio sostiene el aporte continuo de oxígeno sin acumular fatiga neuromuscular prematura ni alterar el control postural ni la estabilidad articular durante los desplazamientos.\n\nPara monitorear la carga en tiempo real durante la práctica escolar se combinan dos indicadores complementarios y fáciles de registrar en cancha: la toma inmediata de pulso radial al terminar cada bloque (conteo exacto durante 15 segundos multiplicado por 4 para expresar latidos por minuto) y la escala modificada de Borg de esfuerzo percibido del 1 al 10, donde el nivel 5 a 7 corresponde a respiración acelerada que todavía permite pronunciar frases cortas sin ahogo. Toda sesión segura respeta tres fases fisiológicas obligatorias: calentamiento articular y elevación progresiva (8 a 10 minutos), fase medular con pausas activas y vuelta a la calma.\n\nLos errores más frecuentes en la cancha escolar consisten en omitir el calentamiento inicial para ganar minutos, retener la respiración durante ejercicios de fuerza (maniobra de Valsalva que eleva bruscamente la presión arterial) y sacrificar la alineación de rodillas, tobillos y columna vertebral para acelerar las repeticiones. Para verificar de manera objetiva y confiable que tu dosificación física fue adecuada, comprueba al cierre de cada bloque que tu pulso permanezca dentro de tu zona objetivo, que recuperes al menos 20 latidos por minuto tras dos minutos de caminata suave y que no aparezca mareo, dolor articular agudo ni colapso postural.',
        ejemploResuelto:
          'Planteamiento: Una estudiante de 16 años diseña un circuito aeróbico escolar de 18 minutos en la cancha (3 bloques de 4 minutos de trote suave y desplazamientos laterales alternados con 2 minutos de caminata de recuperación activa) y necesita determinar con precisión su zona aeróbica segura entre el 60% y el 75% de su FCM.\nPaso 1: Estima la frecuencia cardiaca máxima restando su edad a 220: FCM = 220 − 16 = 204 latidos por minuto (lpm). Este valor sirve como referencia fisiológica superior para dosificar de forma segura toda la sesión.\nPaso 2: Calcula el límite inferior al 60% multiplicando 204 × 0.60 = 122.4 ≈ 122 lpm, y el límite superior al 75% multiplicando 204 × 0.75 = 153 lpm, delimitando así su franja aeróbica segura en cancha.\nPaso 3: Al concluir el primer bloque de 4 minutos, palpa su pulso radial durante 15 segundos exactos y cuenta 36 latidos. Multiplica 36 × 4 = 144 lpm y reporta nivel 6 en la escala de Borg, conservando postura erguida, apoyo amortiguado y respiración nasal-bucal rítmica.\nPaso 4: Conclusión: Sus 144 lpm se ubican dentro de la zona segura de 122 a 153 lpm y coinciden con Borg 6, por lo que sostiene ese ritmo en los bloques 2 y 3 y verifica descenso de al menos 20 lpm durante la vuelta a la calma.',
        aplicacionResuelta: {
          planteamiento:
            'Un estudiante de 17 años realiza 3 series de 30 segundos de plancha isométrica frontal, pero al segundo 20 hunde la zona lumbar y contiene la respiración.',
          pasos: [
            'Detiene la serie al detectar hiperlordosis lumbar para prevenir sobrecarga en la espalda baja.',
            'Reajusta la postura: alinea hombros sobre codos, activa abdomen y glúteos y sostiene exhalación fluida sin bloquear el aire.',
            'Reduce el tiempo de ejecución a 3 series de 20 segundos con 40 segundos de pausa hasta consolidar la alineación.',
          ],
          resultado:
            'Completa las 3 series de 20 segundos con columna neutra y respiración continua sin molestia lumbar.',
          verificacion:
            'Un compañero observa lateralmente que oreja, hombro, cadera y tobillo formen una línea recta durante toda la serie.',
        },
        practica: [
          {
            enunciado:
              'Un estudiante de 15 años entrenará en zona aeróbica del 60%–75% de su FCM. Calcula su FCM estimada (220 − edad), halla los límites inferior y superior en lpm e indica si 42 latidos contados en 15 segundos al cerrar el primer bloque cumplen la zona segura.',
            pista:
              'Resta 220 − 15, multiplica ese valor por 0.60 y 0.75, y convierte los 42 latidos en 15 segundos multiplicando por 4.',
            solucion: [
              'Paso 1: FCM = 220 − 15 = 205 lpm.',
              'Paso 2: Zona segura: 123 lpm (60%) a 154 lpm (75%).',
              'Respuesta final: 42 × 4 = 168 lpm supera 154 lpm; debe bajar el ritmo y recuperar.',
            ],
          },
          {
            enunciado:
              'Un equipo omitió el calentamiento en una sesión de 30 minutos de saltos; a los 10 minutos dos jóvenes reportaron Borg 9, mareo y rodillas colapsando hacia adentro. Analiza los dos errores y rediseña los 30 minutos con tiempos de calentamiento, pausa activa y ajuste técnico.',
            pista:
              'Aplica las tres fases fisiológicas obligatorias y corrige la alineación de rodillas respecto a la punta de los pies al aterrizar.',
            solucion: [
              'Paso 1: Errores: omitir calentamiento y sobrecarga sin pausa con valgo de rodilla y Borg 9.',
              'Paso 2: Rediseño: 8 min calentamiento, 16 min circuito Borg 6 (pausas 1:1) y 6 min calma.',
              'Respuesta final: Cambiar saltos por sentadilla controlada alineando rodillas con puntas de pies.',
            ],
          },
        ],
        aplicacion:
          'Diseña y registra en tu cuaderno tu bitácora personal de un circuito aeróbico de 20 minutos indicando tu FCM, tu zona objetivo de lpm, las tres fases de la sesión, tu pulso medido a 15 segundos en cada bloque y tu puntuación de Borg verificada.',
        autoevaluacion: [
          '¿Sé calcular mi zona de frecuencia cardiaca objetivo y medir mi pulso en 15 segundos?',
          '¿Reconozco cuándo debo reducir la intensidad para conservar mi alineación postural y respiración?',
        ],
        recursos: [
          {
            titulo: 'Recomendaciones de actividad física juvenil de la OMS',
            url: 'https://www.who.int/es/news-room/fact-sheets/detail/physical-activity',
            tipo: 'lectura',
          },
          {
            titulo: 'Lineamientos de educación física y salud escolar SEP',
            url: 'https://www.gob.mx/sep',
            tipo: 'web',
          },
        ],
        productoIntegrador:
          'Agrega a tu portafolio la ficha fisiológica personal del bloque: cálculo completo de FCM y zona aeróbica objetivo, registro cronológico de pulso en reposo, esfuerzo y recuperación a dos minutos, y lista de control postural verificada tras tu circuito escolar.',
        sintesisVisual: {
          conceptoBreve:
            'Dosificar el entrenamiento aeróbico entre el 60% y el 75% de la frecuencia cardiaca máxima protege la salud cardiovascular y conserva la alineación biomecánica.',
          formulaOReglaClave: 'FCM = 220 − edad ; Pulso (lpm) = latidos(15s) × 4',
          ejemploBreve: {
            planteamiento:
              'Estudiante de 16 años calcula su zona aeróbica (60%–75% FCM) y evalúa 36 latidos en 15 segundos durante un circuito.',
            pasos: [
              'Obtiene FCM = 220 − 16 = 204 lpm como referencia máxima.',
              'Calcula la zona segura: 122 lpm (60%) a 153 lpm (75%).',
              'Convierte 36 × 4 = 144 lpm y confirma nivel 6 de Borg dentro del rango.',
            ],
            conclusion:
              'Con 144 lpm mantiene el ritmo aeróbico seguro durante los tres bloques del circuito.',
          },
          mapaConceptual: {
            definicionClave:
              'La dosificación aeróbica ajusta la intensidad mediante pulso y escala de Borg respetando calentamiento, desarrollo y vuelta a la calma.',
            criterioDesarrollo:
              'Mide el pulso en 15 segundos, compara con tu rango 60%–75% y prioriza la técnica corporal.',
            errorComun:
              'Omitir el calentamiento o mantener un ritmo que provoca valgo de rodilla y apnea.',
            correccionBreve:
              'Disminuye la velocidad, normaliza la exhalación y corrige la alineación articular antes de continuar.',
          },
        },
      };

    case 'tecnica_laboral':
      return {
        sessionNumber: firstSession,
        contractVersion: 'v3',
        objetivo:
          'Verificas la caída de tensión y la capacidad de conducción de un circuito monofásico conforme a la NOM-001-SEDE para prevenir sobrecalentamientos en instalaciones de taller.',
        motivacion:
          'En un taller de mantenimiento eléctrico, conectar varios equipos de alta demanda a una extensión delgada o a un circuito derivado subdimensionado produce calentamiento del aislamiento, disparos frecuentes del interruptor termomagnético y riesgo real de incendio. Aplicar los criterios normativos de corriente nominal y caída de tensión antes de energizar una línea garantiza instalaciones seguras, durables y verificables para cualquier usuario.',
        saberesPrevios:
          'Recuerda la relación entre potencia activa (W), tensión (V) y corriente eléctrica (A), así como el uso seguro del multímetro en escala de voltaje alterno. Revisa la placa de datos de una herramienta del taller y responde: ¿por qué dos equipos con igual voltaje requieren calibres de conductor diferentes?',
        contenido:
          'En instalaciones eléctricas de baja tensión en México, la norma NOM-001-SEDE establece que la caída de tensión máxima recomendada en un circuito derivado no debe exceder el 3% de la tensión nominal (y 5% sumando alimentador y circuito derivado). Para un sistema monofásico de 127 V, ese umbral del 3% equivale a 3.81 V como pérdida máxima tolerable entre el tablero de distribución y la carga más lejana del taller. Superar este límite normativo reduce el par de arranque en motores eléctricos, provoca operación deficiente en luminarias, eleva el consumo inútil y acelera el deterioro térmico del aislamiento del conductor.\n\nEl procedimiento técnico de verificación sigue cuatro etapas secuenciales rigurosas y auditables: primero se calcula la corriente nominal I = P ÷ (V · fp) a partir de la potencia en watts y el factor de potencia indicado en la placa del equipo; segundo se selecciona el calibre AWG cuya ampacidad soporte al menos 1.25 veces la corriente continua; tercero se calcula la caída de tensión porcentual mediante e% = (4 · L · I) ÷ (V · S) usando la longitud simple L en metros y la sección transversal S en mm² de cobre; cuarto se coordina el interruptor termomagnético para proteger al conductor.\n\nLos errores operativos más riesgosos consisten en elegir el interruptor únicamente por el tamaño disponible en almacén (por ejemplo instalar un interruptor de 30 A sobre cable calibre 14 AWG cuya ampacidad es 15 A) o ignorar la distancia total del recorrido cuando la máquina trabaja lejos del tablero principal. Antes de energizar cualquier circuito nuevo o intervenido, debes portar calzado dieléctrico y lentes de seguridad, comprobar ausencia de tensión con multímetro categoría III, confirmar continuidad en el conductor de puesta a tierra física y registrar el porcentaje final calculado en la bitácora oficial de mantenimiento del taller.',
        ejemploResuelto:
          'Planteamiento: En un taller escolar se alimentará una sierra de banco monofásica de 1,524 W a 127 V (factor de potencia 1.0) ubicada a 20 m del tablero usando conductor de cobre calibre 12 AWG (sección S = 3.31 mm², ampacidad 20 A). Verifica corriente nominal, caída de tensión conforme a NOM-001-SEDE y protección termomagnética adecuada.\nPaso 1: Calcula la corriente nominal de la sierra: I = P ÷ V = 1,524 W ÷ 127 V = 12 A. Para carga continua aplica el factor reglamentario 1.25: I_diseno = 12 × 1.25 = 15 A, valor inferior a los 20 A de ampacidad del cable 12 AWG.\nPaso 2: Calcula la caída de tensión porcentual en cobre monofásico mediante la fórmula reglamentaria: e% = (4 · L · I) ÷ (V · S) = (4 × 20 × 12) ÷ (127 × 3.31) = 960 ÷ 420.37 = 2.28%.\nPaso 3: Compara el porcentaje obtenido contra el límite normativo del 3% para circuito derivado (2.28% < 3%) y determina la pérdida real en volts: ΔV = 127 × 0.0228 = 2.90 V, entregando 124.1 V efectivos en bornes del motor eléctrico.\nPaso 4: Resultado: El calibre 12 AWG coordinado con interruptor termomagnético de 20 A y conductor de puesta a tierra cumple la NOM-001-SEDE al registrar 2.28% de caída de tensión (< 3%) y operar con margen térmico seguro.',
        aplicacionResuelta: {
          planteamiento:
            'En el comedor técnico escolar llegan 18 kg de pollo fresco que deben almacenarse bajo orden PEPS a temperatura máxima de 4 °C conforme a la NOM-251-SSA1.',
          pasos: [
            'Mide el centro térmico con termómetro calibrado: registra 3.2 °C, dentro del límite seguro ≤ 4 °C.',
            'Etiqueta fecha y caducidad y coloca el lote nuevo detrás de los 6 kg recibidos ayer (PEPS).',
            'Ubica las charolas en el anaquel inferior y anota temperatura y lote en la bitácora.',
          ],
          resultado:
            'El lote de 18 kg queda aceptado, rotulado y resguardado bajo PEPS a 3.2 °C.',
          verificacion:
            'Comprueba a las 2 horas que el termógrafo siga ≤ 4 °C sin escurrimientos.',
        },
        practica: [
          {
            enunciado:
              'Un circuito monofásico a 127 V alimenta un compresor de 1,905 W (fp = 1.0) a 25 m del tablero en cable de cobre 12 AWG (S = 3.31 mm², 20 A). Calcula la corriente I, la caída porcentual e% = (4 · L · I) ÷ (V · S) y dictamina si cumple NOM-001-SEDE.',
            pista:
              'Divide 1,905 W entre 127 V para obtener I y sustituye L = 25 y S = 3.31 en e% antes de comparar contra 3%.',
            solucion: [
              'Paso 1: I = 1,905 ÷ 127 = 15 A (ampacidad 20 A suficiente).',
              'Paso 2: e% = (4 × 25 × 15) ÷ (127 × 3.31) = 3.57%.',
              'Respuesta final: Excede el 3%; requiere subir a cobre calibre 10 AWG.',
            ],
          },
          {
            enunciado:
              'Durante una inspección técnica detectas un cable 14 AWG (ampacidad 15 A) con interruptor termomagnético de 30 A alimentando tres cafeteras simultáneas de 1,016 W a 127 V. Calcula la corriente total, identifica los dos incumplimientos críticos de la NOM-001-SEDE y especifica la corrección técnica antes de energizar.',
            pista:
              'Suma la potencia de las tres cafeteras, divide entre 127 V y contrasta contra 15 A del cable y 30 A del interruptor.',
            solucion: [
              'Paso 1: P = 3,048 W → I = 3,048 ÷ 127 = 24 A.',
              'Paso 2: Cable 14 AWG sobrecargado (24 A > 15 A) e interruptor 30 A sin protegerlo.',
              'Respuesta final: Dividir en dos circuitos 12 AWG con interruptores independientes de 20 A.',
            ],
          },
        ],
        aplicacion:
          'Inspecciona una estación de trabajo del taller sin manipular partes energizadas, registra potencia y voltaje de placa de dos equipos y entrega en tu cuaderno la hoja técnica con corriente nominal, calibre de cobre sugerido, protección termomagnética y comprobación de caída de tensión ≤ 3%.',
        autoevaluacion: [
          '¿Verifico tanto la ampacidad del conductor como la caída de tensión ≤ 3% antes de aprobar un circuito?',
          '¿Puedo detectar cuándo un interruptor termomagnético está sobredimensionado respecto al calibre del cable?',
        ],
        recursos: [
          {
            titulo: 'Norma Oficial Mexicana NOM-001-SEDE de instalaciones eléctricas',
            url: 'https://www.gob.mx/sener',
            tipo: 'lectura',
          },
          {
            titulo: 'Catálogo de Normas Oficiales Mexicanas de seguridad laboral STPS',
            url: 'https://www.gob.mx/stps',
            tipo: 'web',
          },
        ],
        productoIntegrador:
          'Adjunta al portafolio técnico la memoria de cálculo completa del circuito del proyecto: tabla detallada de cargas del taller, verificación de ampacidad y caída de tensión porcentual conforme a NOM-001-SEDE, y lista de control de seguridad firmada antes de energizar.',
        sintesisVisual: {
          conceptoBreve:
            'Un circuito derivado seguro cumple simultáneamente ampacidad del conductor, caída de tensión máxima del 3% según NOM-001-SEDE y protección termomagnética coordinada.',
          formulaOReglaClave: 'I = P ÷ V ; e% = (4 · L · I) ÷ (V · S) ≤ 3%',
          ejemploBreve: {
            planteamiento:
              'Sierra de 1,524 W a 127 V a 20 m del tablero con cable de cobre calibre 12 AWG (S = 3.31 mm²).',
            pasos: [
              'Calcula corriente I = 1,524 ÷ 127 = 12 A (15 A con factor 1.25 < 20 A).',
              'Calcula caída de tensión e% = (4 × 20 × 12) ÷ (127 × 3.31) = 2.28%.',
              'Confirma 2.28% < 3% y coordinación con interruptor termomagnético de 20 A.',
            ],
            conclusion:
              'La línea en 12 AWG cumple NOM-001-SEDE con 124.1 V efectivos en bornes y margen térmico seguro.',
          },
          mapaConceptual: {
            definicionClave:
              'La verificación de circuitos derivados valida ampacidad, caída de tensión porcentual y coordinación de protecciones.',
            criterioDesarrollo:
              'Calcula I, aplica factor 1.25 para carga continua, verifica e% ≤ 3% y selecciona protección acorde al cable.',
            errorComun:
              'Colocar un interruptor mayor que la ampacidad del conductor o ignorar la longitud del recorrido.',
            correccionBreve:
              'Coordina el interruptor al calibre del conductor y recalcula e% subiendo calibre cuando supere 3%.',
          },
        },
      };
  }
}

export function buildCanonicalSessionPlanJsonExample(
  adapter: DisciplinaryAdapterV2,
  firstSession = 1
): string {
  const plan = buildFamilyExamplePlan(adapter.family, firstSession);
  return JSON.stringify(
    {
      sessionPlans: [plan],
    },
    null,
    2
  );
}

/**
 * Formatea la directiva compartida del Proyecto Integrador Semestral (PR 5.2) para los 4 writers
 * filtrando estrictamente por `sessionNumbers` asignados (sin duplicar lógica en cada writer).
 */
export function buildProjectBackboneWriterDirective(
  backbone: {
    semesterProjectTitle: string;
    blockMilestoneTitle: string;
    blockDeliverableName: string;
    assemblySummary: string;
    assignedPieces: SessionProjectPiece[];
    startSession?: number;
  } | undefined,
  targetSessions?: number[],
  options: { enforceExactArtifactName?: boolean } = {}
): string {
  if (!backbone) return '';
  const startSession = backbone.startSession ?? 1;
  const filterSet =
    targetSessions && targetSessions.length > 0
      ? new Set(targetSessions.map((s) => toLocalProjectPieceSessionNumber(s, startSession)))
      : null;
  const scopedPieces = filterSet
    ? backbone.assignedPieces.filter((p) => filterSet.has(p.sessionNumber))
    : backbone.assignedPieces;

  const pieceLines = scopedPieces
    .map((p) => {
      const displaySession = startSession > 1 ? startSession + p.sessionNumber - 1 : p.sessionNumber;
      return `  * Sesión ${displaySession}: insumo previo="${p.previousSessionInput}" -> avance="${p.dailyAdvance}" -> entregable="${p.productDeliverable}" (criterio: "${p.achievementCriterion}" | aporta al artefacto: "${p.finalArtifactContribution}")`;
    })
    .join('\n');

  const artifactRule = options.enforceExactArtifactName
    ? `\n- REQUISITO OBLIGATORIO DE CONTRATO: el campo raíz JSON "artifactName" DEBE ser literalmente "${backbone.blockDeliverableName}".`
    : '';

  return [
    `\nCADENA INVERSA DEL PROYECTO INTEGRADOR SEMESTRAL (PR 5.2 — SINCRONIZACIÓN OBLIGATORIA):`,
    `- Proyecto Semestral PAEC: "${backbone.semesterProjectTitle}"`,
    `- Hito del Bloque: "${backbone.blockMilestoneTitle}" · Entregable Final del Bloque: "${backbone.blockDeliverableName}"`,
    `- Ensamblaje del bloque: ${backbone.assemblySummary}${artifactRule}`,
    pieceLines
      ? `- Piezas asignadas a estas sesiones (retoma el insumo previo, guía el avance y exige en productoIntegrador el entregable exacto):\n${pieceLines}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
