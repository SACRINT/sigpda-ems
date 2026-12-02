# Baseline Read-Only — Calidad Editorial (PR 4.7.1)

- **Generado:** 2026-12-02T01:07:57.197Z
- **Planeación objetivo:** `72c2df6d-0d4b-4acc-b829-a8fe03418aa9` (Cultura Digital I. Ciudadanía digital)
- **Modo:** 100 % solo lectura (Neon PostgreSQL `SELECT` únicamente).

## 1. Inventario Completo de Planeaciones con Libro en Neon (Restricción de Compatibilidad v2)

- Total planeaciones con `workbooks_json`: **24** (`v2`: 24, `v3`: 0).
- Compatibles en composición/exportación `v2`: **24/24** (bloqueadas: **0**).

| # | Planning ID | UAC | Bloques | Contrato | Sesiones | Compuestas v2 | Dropped | AppRes | Ej. vacíos | Prác. vacías | Fases sin inst. | Genéricos | v2 OK |
|---:|---|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|
| 1 | `72c2df6d-0d4b-4acc-b829-a8fe03418aa9` | Cultura Digital I. Ciudadanía digital | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 2 | `40e0c366-291a-408d-84e5-95a10dad9126` | Pensamiento Matemático II. Introducción al álgebra | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 3 | `f44df232-7e15-402a-9cae-5d394d91baae` | Pensamiento Filosófico y Humanidades II. Las reflexiones … | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 4 | `6a4268eb-45ff-4f84-a848-c992d7463af2` | Lengua y Comunicación II. Libertad para imaginar, poder p… | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 5 | `043a2e29-409e-4985-aeaa-f2de866f9b71` | Inglés II. These are a few of my favorite things | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 6 | `23c7b1a4-4e3a-4252-b05a-dc45b7aa489b` | Cultura Digital II. Aprendizaje individual y colaborativo | 3 | `v2` | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 7 | `2e65d4b9-33c8-44b6-a33f-908acdee3219` | Ciencias Sociales II. Organización, relaciones sociales y… | 3 | `v2` | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 8 | `ef12e277-cd93-4885-8945-48aaa9f00312` | Actividades Artísticas y Culturales | 3 | `v2` | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 9 | `3a10dcad-088f-4523-bf59-0d6c9acf603a` | Ciencias Naturales, Experimentales y Tecnología II. El po… | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 10 | `f9ef909a-557e-4e5d-99e6-49faa560017c` | Actividades Físicas y Deportivas | 3 | `v2` | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 11 | `97a20a45-5411-4efb-9455-23ae6fdb1659` | Pensamiento Matemático I. Pensamiento aritmético | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 12 | `47eb5fde-19e7-415e-b45c-c13b76fd83b8` | Pensamiento Filosófico y Humanidades I. El ejercicio de f… | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 13 | `7d59944d-939e-4f21-9cf4-386f97dfa763` | Prepara materiales en cantidad y calidad especificada par… | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 14 | `c416a62e-a247-4d9e-8749-5cb955da6714` | Pensamiento Matemático III. Pensamientos algebraico e int… | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 15 | `9fcc6660-fb0f-40ac-8601-c99279f83ed1` | Coloca elementos constructivos básicos de una vivienda | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 16 | `4a3335eb-99f3-47f8-a3d0-c83297fe488b` | Limpia muebles, tuberías y conexiones para llevar a cabo … | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 17 | `166f816d-7a66-46dc-b5b6-b1ccda273353` | Interpreta croquis de diferentes instalaciones básicas de… | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 18 | `9eac6ffc-54b8-44a3-8ab2-b207eb140fc5` | Dibujo Técnico I | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 19 | `c1c61383-0976-46cb-8999-595985044b39` | Taller de Pensamiento Variacional I | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 20 | `d944cd30-7fb6-4e3d-a7a6-db48caa78973` | Actualiza equipos de cómputo de acuerdo con especificacio… | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 21 | `7a1e4e19-efa3-40eb-b819-dd604d742cbf` | Inglés I. To Be, or Not to be, That is the Question | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 22 | `57484f68-811a-485e-817e-f68ff0c92fe8` | Ciencias sociales I. Estado, ciudadanía y relaciones de p… | 3 | `v2` | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 23 | `cc626dd9-9a8a-442a-ab25-532d485d6b36` | Ciencias Naturales, Experimentales y Tecnología I. Invita… | 3 | `v2` | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| 24 | `18016fa8-7a96-4d89-b693-47788285560e` | Lenguaje y Comunicación I. Leer y escribir para pensar ju… | 3 | `v2` | 54 | 54 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |

### 1.1 Excepción Explícita de Compatibilidad Legacy `v2` (Auditable)

- **Alcance:** Exclusivamente libros heredados `v2` ya persistidos en Neon (`LegacyV2StudentSessionSchema` / `LegacyV2EjemploResueltoSchema`). Los esquemas globales `EjemploResueltoSchema` y `StudentSessionSchema` conservan `.min(2)` pasos sin relajación, y la excepción está prohibida en cualquier sesión o bloque `v3`.
- **Evidencia en Neon (5 libros / 12 sesiones):** Al eliminar el relleno sintético de pasos en `parseEjemploResuelto`, se auditaron 12 sesiones reales con `< 2` pasos en 5 planeaciones `v2` existentes: **11 sesiones de 1 paso real** (`23c7b1a4` Cultura Digital II: 2; `2e65d4b9` Ciencias Sociales II: 1; `57484f68` Ciencias Sociales I: 2; `ef12e277` Actividades Artísticas y Culturales: 4; `f9ef909a` Actividades Físicas y Deportivas: 2) + **1 sesión narrativa de 0 pasos** (`ef12e277` Actividades Artísticas y Culturales `block_1` S6: 59 palabras / 401 caracteres).
- **Trazabilidad (warning):** Cada vez que `composeStudentSessionsFromWorkbooks` aplica esta excepción emite `logger.warn` (`[editorial/compose] Excepción explícita legacy v2 aplicada en ejemploResuelto`) con `blockKey`, `sessionNumber` y `pasosCount`.
- **Criterio de bloqueo:** Solo se excusa el error `too_small` en `ejemploResuelto.pasos` cuando `effectiveContractVersion === "v2"`. Si `pasos = []`, el enunciado narrativo **debe tener al menos 40 palabras y 200 caracteres**; de lo contrario se bloquea fail-closed. Cualquier otro defecto de esquema o cualquier libro `v3` con `< 2` pasos se rechaza sin excepción.

## 2. Baseline Detallado del Objetivo — Cultura Digital I. Ciudadanía digital

| Métrica | Resultado Baseline |
|---|---:|
| Sesiones auditadas | 54 |
| Composición v2 exitosa / descartadas | 54 / 0 |
| Ejemplos con `Paso 4` | 54/54 |
| Ejemplos con datos o números | 54/54 |
| Ejemplos con anclaje local/escolar explícito | 30/54 |
| Aplicaciones con `aplicacionResuelta` completa | 0/54 |
| Prácticas con 2 ítems | 54/54 |
| Prácticas con solución docente ≥ 3 pasos en ambos ítems | 53/54 |
| Firmas genéricas conocidas (`findGenericContent`) | 0 |
| Palabras `contenido` (mín / media / máx) | 321 / 358 / 408 |
| Palabras `ejemploResuelto` (mín / media / máx) | 222 / 244 / 294 |
| Palabras `aplicacion` (mín / media / máx) | 33 / 44 / 64 |
| Palabras totales por sesión (incl. síntesis y solucionario) | 1119 / 1210 / 1332 |

## 3. Detalle por Sesión (54 filas)

| # | Bloque | S# | Cont(w) | Ej(w) | P4 | Local | Prác | Sol3 | App(w) | AppRes | Tot(w) | Gen | Objetivo | Producto Integrador |
|---:|---|---:|---:|---:|:---:|:---:|---:|---:|---:|:---:|---:|---:|---|---|
| 1 | `block_0` | 1 | 347 | 241 | ✓ | · | 2 | 2 | 40 | ✗ | 1222 | 0 | Identificas los componentes físicos y lógicos de tu entorno digi… | Elabora un mapa conceptual que integre los conceptos de har… |
| 2 | `block_0` | 2 | 359 | 236 | ✓ | ✓ | 2 | 2 | 45 | ✗ | 1211 | 0 | Analizas la historia crítica del desarrollo tecnológico, compren… | Entrega un reporte de análisis conceptual donde expliques l… |
| 3 | `block_0` | 3 | 358 | 232 | ✓ | · | 2 | 2 | 46 | ✗ | 1191 | 0 | Diseñas un procedimiento técnico para la configuración de entorn… | Presenta una memoria técnica que incluya el procedimiento p… |
| 4 | `block_0` | 4 | 384 | 230 | ✓ | ✓ | 2 | 2 | 41 | ✗ | 1206 | 0 | Analizas la historia crítica de la tecnología digital para ident… | Elaboras un reporte de caso que incluya la tabla comparativ… |
| 5 | `block_0` | 5 | 377 | 231 | ✓ | ✓ | 2 | 2 | 44 | ✗ | 1291 | 0 | Representas de forma gráfica y tabular los componentes de hardwa… | Entregas una lámina gráfica que contenga la tabla de invent… |
| 6 | `block_0` | 6 | 368 | 230 | ✓ | ✓ | 2 | 2 | 43 | ✗ | 1264 | 0 | Socializas tus hallazgos sobre la historia y el estado de la tec… | Presentas tu matriz de estudio de caso completa, incluyendo… |
| 7 | `block_0` | 7 | 372 | 263 | ✓ | ✓ | 2 | 2 | 51 | ✗ | 1332 | 0 | Analizas la importancia de la Licencia Pública General (GPL) en … | Elaboras un mapa conceptual que integre las cuatro libertad… |
| 8 | `block_0` | 8 | 365 | 243 | ✓ | ✓ | 2 | 2 | 55 | ✗ | 1264 | 0 | Identificas y aplicas las licencias Creative Commons para proteg… | Generas un reporte de análisis donde clasifiques tres recur… |
| 9 | `block_0` | 9 | 362 | 241 | ✓ | · | 2 | 2 | 52 | ✗ | 1275 | 0 | Comprendes el funcionamiento técnico de los navegadores web, ana… | Elaboras una memoria técnica que describa el procedimiento … |
| 10 | `block_0` | 10 | 324 | 251 | ✓ | ✓ | 2 | 2 | 64 | ✗ | 1202 | 0 | Analizas la arquitectura de sistemas operativos para identificar… | Elaboras un reporte de casos contextualizados donde analice… |
| 11 | `block_0` | 11 | 351 | 234 | ✓ | ✓ | 2 | 2 | 56 | ✗ | 1183 | 0 | Evalúas las ventajas de la licencia GPL en el acceso equitativo … | Elaboras una lámina gráfica que compare las características… |
| 12 | `block_0` | 12 | 346 | 232 | ✓ | ✓ | 2 | 2 | 57 | ✗ | 1164 | 0 | Socializas los hallazgos de tu investigación sobre licencias Cre… | Presentas una evidencia integradora que consiste en un port… |
| 13 | `block_0` | 13 | 347 | 273 | ✓ | ✓ | 2 | 2 | 44 | ✗ | 1252 | 0 | Identificas el impacto de las corporaciones de innovación en tu … | Tu producto consiste en un cuestionario diagnóstico aplicad… |
| 14 | `block_0` | 14 | 350 | 249 | ✓ | · | 2 | 2 | 39 | ✗ | 1213 | 0 | Analizas el fenómeno del colonialismo de datos, comprendes cómo … | Tu producto es un reporte de análisis conceptual sobre el c… |
| 15 | `block_0` | 15 | 341 | 253 | ✓ | ✓ | 2 | 2 | 36 | ✗ | 1199 | 0 | Modelas el impacto de la desigualdad digital en tu comunidad, ap… | Tu producto es una memoria de cálculo sobre la brecha digit… |
| 16 | `block_0` | 16 | 350 | 233 | ✓ | · | 2 | 2 | 44 | ✗ | 1163 | 0 | Analizas el impacto de las corporaciones de innovación en tu ent… | Reporte de casos contextualizados resueltos que incluye la … |
| 17 | `block_0` | 17 | 370 | 234 | ✓ | ✓ | 2 | 2 | 46 | ✗ | 1163 | 0 | Representas gráficamente el fenómeno del colonialismo de datos, … | Lámina gráfica que incluye la tabla comparativa de acceso d… |
| 18 | `block_0` | 18 | 375 | 232 | ✓ | ✓ | 2 | 2 | 40 | ✗ | 1260 | 0 | Socializas tus hallazgos sobre la desigualdad digital y defiende… | Presentación de resultados y evidencia integradora del prop… |
| 19 | `block_1` | 1 | 408 | 247 | ✓ | · | 2 | 2 | 49 | ✗ | 1257 | 0 | Exploras los fundamentos de la ciudadanía digital mediante el an… | Elaboras un cuestionario diagnóstico sobre tus hábitos de u… |
| 20 | `block_1` | 2 | 402 | 239 | ✓ | · | 2 | 2 | 48 | ✗ | 1215 | 0 | Analizas la arquitectura y beneficios de GNU/Linux como sistema … | Presentas un reporte de análisis conceptual sobre la arquit… |
| 21 | `block_1` | 3 | 394 | 240 | ✓ | · | 2 | 2 | 46 | ✗ | 1230 | 0 | Dominas el uso de procesadores de texto libres para la creación … | Entregas una memoria técnica que documente el procedimiento… |
| 22 | `block_1` | 4 | 353 | 237 | ✓ | ✓ | 2 | 2 | 42 | ✗ | 1178 | 0 | Aprendes a utilizar hojas de cálculo para organizar y analizar d… | Entrega un reporte técnico que contenga la tabla de datos, … |
| 23 | `block_1` | 5 | 335 | 238 | ✓ | · | 2 | 2 | 39 | ✗ | 1119 | 0 | Comprendes las cuatro libertades del software libre y aplicas re… | Entrega una lámina gráfica o bitácora de práctica que compa… |
| 24 | `block_1` | 6 | 345 | 225 | ✓ | ✓ | 2 | 2 | 42 | ✗ | 1217 | 0 | Socializas los hallazgos de tu investigación sobre herramientas … | Entrega la matriz de validación de prototipo concluida y la… |
| 25 | `block_1` | 7 | 361 | 236 | ✓ | ✓ | 2 | 2 | 42 | ✗ | 1221 | 0 | Analizas los riesgos de privacidad en entornos digitales mediant… | Entrega un cuestionario diagnóstico resuelto y un mapa conc… |
| 26 | `block_1` | 8 | 377 | 232 | ✓ | · | 2 | 2 | 44 | ✗ | 1248 | 0 | Fundamentas la importancia de la seguridad digital mediante el a… | Entrega un reporte de análisis conceptual que incluya tu au… |
| 27 | `block_1` | 9 | 374 | 231 | ✓ | · | 2 | 2 | 41 | ✗ | 1224 | 0 | Modelas procedimientos técnicos para la protección de datos pers… | Entrega una memoria de cálculo o procedimiento paso a paso … |
| 28 | `block_1` | 10 | 348 | 244 | ✓ | ✓ | 2 | 2 | 42 | ✗ | 1217 | 0 | Analizas situaciones de riesgo digital en tu entorno, identifica… | Elaboras un reporte de auditoría de privacidad que incluya … |
| 29 | `block_1` | 11 | 373 | 237 | ✓ | ✓ | 2 | 2 | 43 | ✗ | 1227 | 0 | Representas gráficamente los riesgos de seguridad digital median… | Elaboras una lámina gráfica que contenga la tabulación comp… |
| 30 | `block_1` | 12 | 358 | 242 | ✓ | ✓ | 2 | 2 | 46 | ✗ | 1212 | 0 | Socializas tus hallazgos sobre protección de datos, defendiendo … | Presentas los resultados de tu investigación y la defensa d… |
| 31 | `block_1` | 13 | 382 | 278 | ✓ | ✓ | 2 | 2 | 44 | ✗ | 1247 | 0 | Analizas los conceptos fundamentales de la ciudadanía digital me… | Entregas un cuestionario diagnóstico resuelto y un mapa con… |
| 32 | `block_1` | 14 | 378 | 265 | ✓ | · | 2 | 2 | 42 | ✗ | 1216 | 0 | Fundamentas la importancia de la gestión segura de credenciales … | Entregas un reporte de análisis de tus credenciales actuale… |
| 33 | `block_1` | 15 | 352 | 268 | ✓ | · | 2 | 2 | 35 | ✗ | 1199 | 0 | Modelas un procedimiento técnico para reducir la contaminación d… | Entregas una memoria de cálculo de tu limpieza digital y un… |
| 34 | `block_1` | 16 | 368 | 223 | ✓ | ✓ | 2 | 2 | 47 | ✗ | 1222 | 0 | Evalúas tu identidad digital y aplicas medidas de protección de … | Entrega un reporte de casos contextualizados donde analices… |
| 35 | `block_1` | 17 | 370 | 225 | ✓ | · | 2 | 2 | 46 | ✗ | 1223 | 0 | Representas gráficamente la gestión de tus credenciales de acces… | Entrega una lámina gráfica o tabla comparativa que muestre … |
| 36 | `block_1` | 18 | 364 | 294 | ✓ | · | 2 | 2 | 47 | ✗ | 1281 | 0 | Socializas tus hallazgos sobre la contaminación digital y defien… | Presenta tu proyecto final que incluya la infografía de red… |
| 37 | `block_2` | 1 | 348 | 240 | ✓ | · | 2 | 2 | 36 | ✗ | 1205 | 0 | Identificas los pasos fundamentales para solucionar problemas me… | Elaboras un cuestionario diagnóstico sobre tus hábitos de v… |
| 38 | `block_2` | 2 | 326 | 224 | ✓ | · | 2 | 2 | 44 | ✗ | 1148 | 0 | Diseñas diagramas de flujo para representar procesos de toma de … | Entregas una matriz de contextualización que prioriza los r… |
| 39 | `block_2` | 3 | 356 | 263 | ✓ | ✓ | 2 | 2 | 39 | ✗ | 1211 | 0 | Analizas las variables de tu problemática comunitaria mediante f… | Presentas un reporte de análisis conceptual que incluye la … |
| 40 | `block_2` | 4 | 352 | 274 | ✓ | · | 2 | 2 | 42 | ✗ | 1258 | 0 | Aprenderás a modelar procesos mediante diagramas de flujo, ident… | Incluye en tu portafolio una lámina técnica que contenga el… |
| 41 | `block_2` | 5 | 337 | 270 | ✓ | ✓ | 2 | 2 | 33 | ✗ | 1161 | 0 | Aplicarás los pasos fundamentales para la resolución de problema… | Entrega un reporte de casos contextualizados donde apliques… |
| 42 | `block_2` | 6 | 353 | 281 | ✓ | ✓ | 2 | 2 | 34 | ✗ | 1217 | 0 | Representarás información mediante herramientas gráficas y tabul… | Presenta una lámina gráfica que incluya la tabla comparativ… |
| 43 | `block_2` | 7 | 357 | 231 | ✓ | ✓ | 2 | 2 | 49 | ✗ | 1224 | 0 | Comparas distintos métodos de resolución de problemas mediante u… | Entrega una matriz de comprobación completa que contraste d… |
| 44 | `block_2` | 8 | 355 | 236 | ✓ | ✓ | 2 | 0 | 44 | ✗ | 1288 | 0 | Presentas los resultados de tu proyecto mediante diagramas de fl… | Entrega tu presentación final, el diagrama de flujo corregi… |
| 45 | `block_2` | 9 | 345 | 251 | ✓ | ✓ | 2 | 2 | 45 | ✗ | 1161 | 0 | Evalúas tu desempeño mediante una bitácora de reflexión metacogn… | Entrega tu bitácora de reflexión metacognitiva completa, qu… |
| 46 | `block_2` | 10 | 322 | 250 | ✓ | ✓ | 2 | 2 | 46 | ✗ | 1194 | 0 | Identificas los fundamentos de la recolección de datos y problem… | Entrega un cuestionario diagnóstico diseñado y un mapa conc… |
| 47 | `block_2` | 11 | 325 | 239 | ✓ | ✓ | 2 | 2 | 50 | ✗ | 1153 | 0 | Recuperas saberes previos sobre el procesamiento de información … | Incorpora a tu portafolio una matriz de contextualización d… |
| 48 | `block_2` | 12 | 336 | 230 | ✓ | · | 2 | 2 | 46 | ✗ | 1137 | 0 | Analizas las variables de tu proyecto mediante el uso de operado… | Entrega un reporte de análisis conceptual que incluya las r… |
| 49 | `block_2` | 13 | 376 | 229 | ✓ | · | 2 | 2 | 37 | ✗ | 1198 | 0 | Aprenderás a estructurar algoritmos mediante condiciones lógicas… | Entrega una memoria de cálculo detallada que incluya la def… |
| 50 | `block_2` | 14 | 358 | 264 | ✓ | · | 2 | 2 | 39 | ✗ | 1174 | 0 | Aplicarás estructuras de datos y lógica condicional para resolve… | Entrega un problemario que contenga al menos tres casos ana… |
| 51 | `block_2` | 15 | 349 | 232 | ✓ | ✓ | 2 | 2 | 35 | ✗ | 1135 | 0 | Representarás gráficamente el comportamiento de variables clave … | Entrega una lámina gráfica que incluya una tabla comparativ… |
| 52 | `block_2` | 16 | 324 | 241 | ✓ | · | 2 | 2 | 40 | ✗ | 1133 | 0 | Analizas y contrastas diversos métodos de resolución de problema… | Entrega una matriz de comprobación que contenga al menos ci… |
| 53 | `block_2` | 17 | 382 | 222 | ✓ | · | 2 | 2 | 36 | ✗ | 1152 | 0 | Socializas los hallazgos de tu investigación mediante el uso de … | Presenta una escala estimativa colaborativa donde tus compa… |
| 54 | `block_2` | 18 | 321 | 267 | ✓ | · | 2 | 2 | 34 | ✗ | 1188 | 0 | Realizas una evaluación formativa de tu proyecto integrador, sin… | Entrega tu bitácora de reflexión metacognitiva y tu proyect… |
