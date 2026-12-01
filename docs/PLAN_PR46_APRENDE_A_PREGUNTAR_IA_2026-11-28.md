# Plan de Implementación PR 4.6 — «Para ir a la raíz · Aprende a Preguntar» (Enriquecimiento Opcional de Indagación Crítica)

- **Fecha:** 2026-11-28 (revisión v2 — aprobado por OpenCode; piloto PR 4.6.1 implementado detrás de flag)
- **Estado (2026-11-30):** **cápsula encendida por defecto para los libros** (`GUIDED_AI_INQUIRY_PILOT` ya no requiere `true`; `false` es rollback instantáneo) y con alcance `all` por defecto. `GUIDED_AI_INQUIRY_PILOT_SCOPE=pilot_cd1_b1` conserva el piloto acotado a *Cultura Digital I · Bloque 1*. Colocación: 1 cápsula por misión/progresión al cierre (máx. 12 por libro semestral), validada con A/B en DOCX V2 + Typst 0.15.1.
- **Nota operativa (2026-11-30):** al estar encendida por defecto, basta **volver a generar/descargar** el libro; el `contentHash` cambia e invalida el PDF anterior. Para el comportamiento previo, definir `GUIDED_AI_INQUIRY_PILOT=false` y redesplegar. En caso de fallback a los renderers legacy (`jspdf_fallback`/`legacy_docx_fallback`), la cápsula no se dibuja: el motor V2 es el que la implementa.
- **Origen pedagógico:** Visión del docente/creador de SIGPDA-EMS:
  - El libro de texto cubre lo esencial del currículo MCCEMS, pero el formato impreso/semestral no tiene espacio ni gráficos para desmenuzar desde su origen cada tema complejo (p. ej., cómo el núcleo de un sistema operativo gestiona el hardware, o cómo surge y se estudia el ADN).
  - La tarea más transformadora de un maestro es **enseñar al estudiante a preguntar**: que aquel alumno al que le despierte genuina curiosidad un tema sepa **cómo indagar hasta la raíz**, en lugar de quedarse con una lectura superficial o confiar a ciegas en quien desarrolló o promueve una tecnología, producto o teoría.
  - **Propósito central:** formar criterio propio y pensamiento científico/crítico (origen del conocimiento, supuestos, evidencia, intereses, límites y consecuencias), **nunca** ayudar a resolver tareas ni sustituir la explicación base del libro.
- **Nombre editorial sugerido para la cápsula:** **«Para ir a la raíz · Aprende a Preguntar»** (en lugar de *"Investiga aquí"* o *"Pregunta a la IA"*).
- **Alineación normativa:** Marco Curricular Común de la Educación Media Superior (**MCCEMS**) y Nueva Escuela Mexicana (**NEM**) — pensamiento crítico, autonomía intelectual, alfabetización científica/digital y ética de la información.

---

## 1. Principios Pedagógicos Innegociables (Encuadre Correcto)

1. **Regla 1 — La cápsula complementa, no sustituye la explicación base:**
   - El libro de texto es autosuficiente para cubrir el propósito de cada sesión y los aprendizajes esenciales del MCCEMS.
   - Esta cápsula **no existe para tapar fallas del libro ni como parche de cobertura**; es una **ventana de profundización opcional** para estudiantes que quieran ir más allá de lo esencial y entender un tema desde su origen o raíz.
2. **Regla 2 — Enriquecimiento 100 % opcional y NO evaluado por defecto:**
   - No es obligatoria para acreditar la sesión ni entra en la calificación ordinaria.
   - Si un docente decide incorporarla voluntariamente en su grupo, lo que se valora es **la calidad de la pregunta formulada por el estudiante y su verificación crítica con fuentes**, jamás la respuesta generada por la IA.
3. **Regla 3 — Cero resolución de tareas o actividades:**
   - Ninguna pregunta sugerida pedirá redactar entregables, contestar cuestionarios ni resolver los ejercicios de la sección `Practica`. Su único objetivo es **comprender desde la raíz** y **desarrollar criterio propio**.
4. **Regla 4 — La IA no es autoridad (desconfianza metódica):**
   - Toda cápsula advierte explícitamente: **«La IA no es una autoridad ni fuente primaria; puede equivocarse o inventar referencias. Exígele declarar incertidumbre (qué no sabe o qué sigue en debate) y contrasta siempre con al menos 2 fuentes verificables.»**
5. **Regla 5 — Privacidad y equidad sin cuenta obligatoria:**
   - Aviso visible al inicio de cada bloque: *"No ingreses tu nombre completo, CURP, plantel ni datos personales en herramientas externas."*
   - Diseño **agnóstico de plataforma** (sin exigir cuentas comerciales ni suscripciones) y con **ruta equivalente 100 % sin IA / offline** en cada cápsula.

> **Nota de separación de alcance (`PR 4.6.0` en paralelo):**
> Se mantiene en backlog, como mejora independiente y **en paralelo** (no como prerrequisito ni justificación de esta cápsula), un auditor determinista de suficiencia base (`Objetivo ↔ Contenido`) para garantizar que toda sesión del libro mantenga alta densidad explicativa por sí misma.

---

## 2. Eje de Indagación «Ir a la Raíz» (7 Preguntas Generadoras de Criterio)

Para que la sección no se reduzca a prompts genéricos de *"explícame con una analogía"*, toda cápsula se construye a partir del **Eje de Origen, Evidencia y Consecuencias**, seleccionando en cada misión las **2 a 3 dimensiones más pertinentes al tema real** (evitando fórmulas repetitivas):

| Dimensión crítica | Pregunta raíz que entrena en el estudiante | Qué hábito mental forma |
|---|---|---|
| **1. Origen** | *¿De dónde surge este concepto, tecnología o descubrimiento?* | Entender que el conocimiento tiene historia, contexto y autores falibles. |
| **2. Problema inicial** | *¿Qué problema concreto intentaba resolver cuando se creó?* | Distinguir el fin original del uso comercial o actual. |
| **3. Supuestos y límites** | *¿Qué supuestos da por ciertos y en qué condiciones deja de funcionar?* | Reconocer fronteras técnicas, científicas o contextuales. |
| **4. Evidencia y huecos** | *¿Qué evidencia sólida lo sostiene y qué evidencia aún falta o sigue en debate?* | Separar hechos verificados de hipótesis o consensos provisionales. |
| **5. Intereses y sesgos** | *¿Qué intereses económicos, institucionales o sesgos pueden haber influido en cómo se presenta?* | No aceptar narrativas sin preguntar quién la produjo y qué pudo omitir. |
| **6. Consecuencias y críticas** | *¿Qué consecuencias no previstas, riesgos o críticas documentadas han surgido?* | Evaluar beneficios **y** costos/daños a largo plazo antes de adoptar algo. |
| **7. Alternativas** | *¿Qué otras soluciones existían, por qué se eligió esta y qué podría mejorarse hoy?* | Abrir espacio a la innovación y a diseñar soluciones mejores que las actuales. |

---

## 3. Anatomía Obligatoria de la Cápsula (Trípode Inseparable)

Cada cápsula **«Para ir a la raíz · Aprende a Preguntar»** ocupa un recuadro compacto (`breakable: false`, máx. 9–11 líneas visuales) integrado por **3 partes obligatorias**:

| Parte | Etiqueta visible | Qué contiene | Ejemplo concreto (CD1 · Misión 3 · Sistemas Operativos) |
|---|---|---|---|
| **1. Pregunta guiada a la raíz** | **Pregunta para ir a la raíz (opcional)** | Modelo de pregunta profunda sobre el tema de la misión que fija rol de tutor crítico (sin resolver tareas), indaga **origen, supuestos, límites, alternativas o consecuencias** y exige a la IA declarar qué puntos tienen debate o incertidumbre. | *"Actúa como tutor de ciencias de la computación. Quiero entender de raíz los sistemas operativos: 1) ¿Qué problema concreto del hardware obligó a inventar el núcleo (kernel) y cómo evolucionó desde las primeras computadoras? 2) ¿Qué supuestos o limitaciones tiene la arquitectura monolítica frente a un microkernel y qué alternativas existen hoy? 3) Indica qué aspectos siguen siendo debate técnico y dame 2 fuentes técnicas verificables para profundizar."* |
| **2. Verificación crítica** | **Verifica antes de creer (la IA no es autoridad)** | Regla explícita anti-alucinación + 2 pasos breves de contraste contra el libro y al menos **2 fuentes verificables**, cerrando con criterio propio del estudiante. | *"La IA no es una autoridad y puede inventar fuentes. 1) Contrasta la respuesta con el diagrama y la sección «Aprende» de esta misión. 2) Verifica las 2 fuentes citadas (p. ej. documentación oficial de Linux/GNU o libro de arquitectura) y anota en 3 líneas qué te sorprendió del origen del tema y qué limitación no conocías."* |
| **3. Ruta sin IA / offline** | **¿Sin internet o sin cuenta? Profundiza así** | Alternativa equivalente realizable sin celular, sin internet ni registro en plataformas externas (observación directa, biblioteca escolar, entrevista o análisis en pares). | *"En el equipo del aula o en tu cuaderno, abre el Monitor del Sistema / Administrador de Tareas (o revisa el glosario de la misión), identifica 3 procesos simultáneos y discute con un compañero: ¿qué pasaría si ningún programa coordinara los turnos de CPU y RAM, y qué riesgos habría si ese coordinador fuera de código cerrado?"* |

---

## 4. Matriz Estricta de Ubicación y Límites por Material

| Artefacto | ¿Incluye cápsula? | Ubicación y tope estricto | Regla de calidad |
|---|---|---|---|
| **01 · Planeación Didáctica Semestral** | **NO (0)** | Nunca. Documento normativo oficial. | 0 menciones. |
| **02 · Secuencia Didáctica** | **NO (0)** | Nunca. Dosificación curricular oficial. | 0 menciones. |
| **06 · Libro Semestral / por Bloque (`PDF` y `DOCX`)** | **SÍ (principal)** | **1 cápsula por misión (máximo 12 por libro semestral, NO 18)**, al cierre de la misión o junto a `Para saber más`, claramente rotulada como **Opcional · Para ir a la raíz**. | Compacta (`≤ 12–15 %` de página); nunca desplaza `Aprende` ni `Practica`; impacto ≤ 3–4 págs en todo el libro semestral. |
| **05 · Guías de Práctica** | **OPCIONAL** | Recuadro breve opcional al pie de prácticas de indagación/análisis. | Siempre con el trípode completo; nunca requisito de entrega. |
| **03 · Planes de Clase (Docente)** | **SÍ (solo docente)** | Nota breve de mediación docente (2 min): cómo animar a los estudiantes curiosos a formular mejores preguntas y cuestionar supuestos/fuentes. | Guía pedagógica para el maestro, no duplicado del cuadro estudiantil. |
| **04 · Solucionario (Docente)** | **SÍ (solo docente)** | Nota breve de orientación: si el grupo usa la cápsula, qué observar (calidad de la pregunta y contraste con 2 fuentes, nunca calificación de respuestas copiadas de IA). | Solo visible para el docente. |
| **08 · Presentaciones (`.pptx`)** | **SOLO NOTAS DEL ORADOR** | Exclusivamente en las **Speaker Notes** de cierre de misión. | 0 texto extra en diapositivas visuales. |
| **07 · Instrumentos de Evaluación** | **OPCIONAL (1 criterio, apagado por defecto)** | Solo si el docente habilita expresamente la opción: 1 criterio cualitativo/formativo (*"Formula preguntas críticas sobre origen/evidencia y contrasta con ≥ 2 fuentes verificables"*). | Apagado por defecto; nunca altera ponderaciones oficiales ni califica la respuesta de la IA. |
| **09 · Infografías** | **OPCIONAL (solo pie 1 línea)** | Como máximo 1 micro-pregunta detonadora de origen/raíz en el pie (sin invadir la zona visual ni la síntesis). | Nunca degradar densidad ni aire visual de las 52 láminas actuales. |

---

## 5. Arquitectura Técnica (Costo \$0 en Tokens por Defecto)

### 5.1 Contrato de datos (`src/lib/editorial/student-content-model.ts`)
Campo opcional y retrocompatible a nivel de misión (`StudentMissionFraming`):

```ts
export interface GuidedRootInquiry {
  /** Título visible (ej. "Para ir a la raíz · Aprende a Preguntar") */
  heading: string;
  /** Etiqueta de carácter voluntario ("Enriquecimiento opcional · No evaluable") */
  optionalTag: string;
  /** Ejes críticos seleccionados para esta misión (2-3 de las 7 dimensiones raíz) */
  inquiryAxes: Array<
    'origen' | 'problema_inicial' | 'supuestos_limites' | 'evidencia_huecos' | 'intereses_sesgos' | 'consecuencias_criticas' | 'alternativas'
  >;
  /** Pregunta guiada contextualizada a la UAC y tema de la misión (sin resolver tareas) */
  guidedPrompt: string;
  /** Cláusula epistémica + 2 pasos de contraste con el libro y >= 2 fuentes verificables */
  criticalVerification: string[];
  /** Alternativa 100 % sin IA / sin cuenta / offline */
  offlineAlternative: string;
  /** Nota breve para 03 Planes de Clase / 04 Solucionario (solo docente) */
  teacherMediationTip?: string;
}
```

### 5.2 Motor determinista por familia epistemológica (`$0.00 USD`, 0 tokens Gemini)
- Nuevo módulo `src/lib/editorial/guided-root-inquiry-builder.ts` que combina:
  1. `getDisciplinaryAdapter(uacName)` (familia epistemológica real de las 17 áreas).
  2. Tema y conceptos reales de la misión (`cleanEditorialDiagramTopic` + `extractMissionTopicPhrases`).
  3. Selección rotada de 2–3 de las **7 dimensiones raíz** adaptadas a la disciplina:
     - *Ciencias Experimentales / Biología / Química (ej. ADN, materiales, nutrición):* origen del descubrimiento, evidencia experimental vs. evidencia faltante, consecuencias a largo plazo/salud y sesgos de financiamiento.
     - *Cultura Digital / TI:* problema técnico original, limitaciones de arquitectura, intereses económicos/privacidad y alternativas abiertas.
     - *Matemáticas / Física:* problema real que originó el modelo, supuestos donde el modelo se rompe y límites de validez.
     - *Humanidades / Ciencias Sociales / Historia:* contexto histórico de origen, intereses en disputa, voces omitidas y consecuencias no previstas.
     - *Formación Laboral / Técnica:* evolución del estándar/norma, fallas históricas que originaron el protocolo de seguridad, límites del material y alternativas más seguras/sostenibles.
- Funciona **retroactivamente** sobre planeaciones ya almacenadas en Neon sin consumir tokens de IA ni obligar a regenerar libros.

### 5.3 Bandera de despliegue y render unificado
- **Feature flag:** encendida por defecto para los libros; **rollback** con `GUIDED_AI_INQUIRY_PILOT=false`. Alcance `all` por defecto; `GUIDED_AI_INQUIRY_PILOT_SCOPE=pilot_cd1_b1` conserva el piloto acotado.
- **Render Typst (`workbook-template.typ` + espejo en `worker-editorial`) y Motor V2 DOCX (`unified-editorial-docx-renderer.ts`):** tarjeta compacta (`breakable: false`, tabla fija `10320 DXA` con `cantSplit` en DOCX), claramente diferenciada visualmente de `Aprende` y `Practica` mediante banda superior suave `OPCIONAL · PARA IR A LA RAÍZ`.

---

## 6. Hoja de Ruta Controlada (Piloto A/B + Rollback)

| Paso | Alcance | Compuerta de salida (Go / No-Go) |
|---|---|---|
| **Paso 0 · Aprobación de este Plan v2 (actual)** | Revisión del encuadre revisado por el usuario y OpenCode. **NO iniciar código de PR 4.6.1 todavía.** | Aprobación explícita para abrir PR 4.6.1. |
| **PR 4.6.1 · Piloto acotado en `06` (1 UAC / 1 bloque)** | Implementar `guided-root-inquiry-builder.ts` + render Typst/DOCX detrás de `GUIDED_AI_INQUIRY_PILOT=true` **solo en Cultura Digital I · Bloque 1** (`4` cápsulas = 1/misión). | ≤ +2 págs en Bloque 1; 0 prompts de tareas; 100 % con eje origen/raíz + advertencia epistémica ("la IA no es autoridad, exige incertidumbre y 2 fuentes") + ruta offline; auditoría humana + OpenCode `PASS`. |
| **PR 4.6.2 · Evaluación A/B real** | Comparar PDF/DOCX **con** vs. **sin** cápsula (y validación docente en aula): calidad de preguntas formuladas, ausencia de ruido visual, utilidad real para alumnos curiosos y valor de la ruta offline. | **Go** solo con mejora clara y 0 degradación visual; **Rollback instantáneo** (`GUIDED_AI_INQUIRY_PILOT=false`) si no aporta valor real. |
| **PR 4.6.3 · Extensión selectiva y opt-in docente** | Habilitar interruptor opcional en la UI para que cada docente elija activarlo; extender notas docentes en `03/04`, notas de orador en `08`, extensión opcional en `05` y criterio opcional (apagado por defecto) en `07`. Mantener `01` y `02` en 0. | Gate completo en verde (`tsc`, `eslint`, goldens `0` diffs, Vitest, `next build`). |
| **En paralelo (independiente) · PR 4.6.0** | Auditor determinista de suficiencia base (`Objetivo ↔ Contenido`) para calidad general del libro, desacoplado de las cápsulas opcionales. | Métrica diagnóstica sin romper flujos existentes. |
