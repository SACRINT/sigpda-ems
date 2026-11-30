# Catálogo Visual V3 — Cierre, Integración y Expansión Gobernada (Gemini / Nano Banana)

- **Fecha:** 2026-11-30
- **Estado:** verificado contra disco y código en `dadd28bb` (2026-11-30). **Fase 0 y Fase 1 implementadas**; Fase 2/3 preparadas.
- **Alcance:** materiales e instrumentos (`public/images/materiales`) + escenas editoriales (`public/images/escenas`) + sistema visual determinista (`src/lib/visual-engine`).
- **Documentos que consolida (no los sustituye):**
  - [`CATALOGO_MAESTRO_ESCENAS_ARQUETIPO_NANOBANANA.md`](CATALOGO_MAESTRO_ESCENAS_ARQUETIPO_NANOBANANA.md) — 68 escenas arquetipo (17 dominios × 4).
  - [`CATALOGO_AMPLIADO_MATERIALES_Y_APLICACIONES_NANOBANANA.md`](CATALOGO_AMPLIADO_MATERIALES_Y_APLICACIONES_NANOBANANA.md) — 72 materiales P7, 16 reemplazos, 34 variantes verticales `05/06` y Prompt V2 realista.
  - [`CATALOGO_IMAGENES_08_09_GEMINI_NANOBANANA.md`](CATALOGO_IMAGENES_08_09_GEMINI_NANOBANANA.md) — 36 escenas piloto por paquete (legado/overrides).

---

## 1. Veredicto ejecutivo: ¿faltan imágenes?

**No en cantidad.** El catálogo ya cubre el 100 % de los dominios disciplinares y el 100 % de los slugs de materiales. Lo que falta no son más imágenes, sino **integración tipada, gobernanza, calidad dirigida y limpieza**. Generar cientos de imágenes adicionales por UAC sería caro y no aportaría proporcionalmente.

| Activo | Inventario real verificado | Estado |
|---|---:|---|
| Materiales catalogados | **316 slugs / 316 PNG** (+ `_placeholder.png`) | 100 % en disco, 0 faltantes, 0 duplicados |
| Peso materiales | 317 PNG · **11.9 MB** · promedio 38 KB · máx. 108 KB | Muy por debajo de presupuesto |
| Escenas editoriales | **105 `.webp`** (17 dominios × 6 + 3 temáticas TIC) | 100 % en disco, 0 duplicados |
| Peso escenas | **12.4 MB** · promedio 121 KB · máx. 223 KB | 0 archivos > 500 KB |
| Catálogo tipado | **71 entradas declaradas** (68 arquetipos + 3 temáticas TIC) | `listAllSceneAssets()` expone **105/105** |
| Variantes verticales `05/06` | **34 archivos** tipados | Prefijos reales: 14 dominios = arquetipo; `efd→dep`, `srv→ser`, `lex→idi` |
| Overrides por UAC | `public/images/escenas/overrides/` **vacío** | 0 cobertura específica |
| `_extras` legado | 68 JPEG escenas + 61 JPEG/JPG materiales = **~240 MB** | `gitignore` + `.dockerignore`; no producción |

### Brecha real (no es “más imágenes”)

1. ~~**34 variantes verticales no tipadas.**~~ **Resuelto:** declaradas en `EDITORIAL_SCENES_VERTICAL_VARIANTS` y expuestas por `listAllSceneAssets()` (105/105). Se corrigió el prefijo real de `dep`, `ser` e `idi`.
2. ~~**Sin gate de integridad de las 105 escenas.**~~ **Resuelto:** `src/__tests__/visual-catalog-integrity.test.ts` valida existencia, dimensiones, peso, alt, duplicados y presupuesto.
3. **0 overrides por UAC.** Los arquetipos de dominio son correctos para 400+ UACs, pero las UACs insignia/piloto merecen 1–3 escenas propias.
4. **`docs/inventario-calidad-materiales.md` desactualizado** (habla de 244; hoy son 316).
5. **Sin registro de procedencia/licencia** de los assets generados con Nano Banana.

**Conclusión:** el catálogo se termina con **4 fases (0–3)** para los 17 dominios actuales; la **fase 4 es gobernanza continua**. La generación masiva queda **congelada**; solo se generan assets con evidencia de hueco.

---

## 2. Qué NO hacer

- **No** generar 3 escenas × 400+ UACs (1,200+ imágenes). El modelo de arquetipos existe precisamente para evitarlo.
- **No** crear un cuarto catálogo paralelo. Este documento es de **cierre y gobernanza**, no un catálogo nuevo de escenas.
- **No** promover `_extras` a producción. Son legado local, sin tracking ni garantía de calidad.
- **No** reemplazar assets “por moda”. Solo por QA visual, uso real o defecto objetivo (texto, peso, proporción, estereotipo).
- **No** añadir generadores deterministas sin datos de uso (regla B-001: cero stubs silenciosos).

---

## 3. Plan de cierre: 4 fases + gobernanza continua

| Fase | Objetivo | Duración | Entregable principal | “Terminado” cuando |
|---|---|---|---|---|
| **0** | Auditoría y congelamiento | 1–2 días | `scripts/audit-visual-catalog.ts` + `docs/INVENTARIO_VISUAL_V3.md` | Inventario reproducible; 0 faltantes; 34 no tipadas documentadas |
| **1** | SSoT tipado + gates | 3–5 días | Catálogo tipado 105/105 + `visual-catalog-integrity.test.ts` | Tests verdes; disco = catálogo; 0 huérfanos |
| **2** | Limpieza y presupuesto | 1–2 días | `_extras` fuera del workspace + budgets en CI | Assets de producción ≤ presupuesto; sin legado |
| **3** | Calidad dirigida + overrides | 1–2 semanas | 12–24 covers regenerados + 12–24 overrides insignia | QA visual aprobada; overrides resueltos por el allocator |
| **4** | Gobernanza y expansión | Permanente | Proceso de solicitud, changelog, KPIs | Cada asset nuevo pasa el mismo gate |

**Tiempo total para “cerrar” el catálogo actual (fases 0–3): ~3–4 semanas de trabajo efectivo**, no continuo.

### Fase 0 — Auditoría y congelamiento (1–2 días)

**Objetivo:** una sola fuente de verdad medible y congelar la generación masiva.

**Tareas**
1. Crear `scripts/audit-visual-catalog.ts` (ejecutable con `npx tsx`) que:
   - lea `MATERIALES_CATALOG` y `EDITORIAL_SCENES_CATALOG`;
   - recorra `public/images/materiales/*.png` y `public/images/escenas/**/*.webp`;
   - valide: existencia, formato, dimensiones, relación de aspecto, peso, alt no vacío, duplicados por SHA-256, huérfanos, referencias a `_extras`, y **assets en disco no tipados**;
   - emita `docs/INVENTARIO_VISUAL_V3.md` y un `.json` para CI.
2. Actualizar `docs/inventario-calidad-materiales.md` (244 → 316) o marcarlo como superseded.
3. Congelar generación masiva: solo se aceptan assets con ficha (sección 5).

**Criterios de aceptación**
- 0 materiales faltantes; 0 escenas faltantes; 0 duplicados.
- Las 34 variantes verticales aparecen listadas como “no tipadas” con ruta exacta.
- `_placeholder.png` es el único huérfano permitido.

### Fase 1 — SSoT tipado y gates de integridad (3–5 días)

**Objetivo (cumplido en §12):** que TypeScript y los tests garanticen el 100 % del catálogo, no solo 71/105.

**Tareas**
1. En `src/lib/visual-engine/editorial-scenes-catalog.ts`:
   - declarar las variantes verticales `05-infografia-b` y `06-infografia-c` como entradas de primera clase (por dominio);
   - exponer `listAllSceneAssets(): EditorialSceneEntry[]` con las **105** entradas;
   - mantener `listAllEditorialScenes()` (68 + 3 TIC) por compatibilidad y añadir la nueva API.
2. En `src/lib/visual-engine/scene-allocator.ts`:
   - consumir las variantes tipadas en `resolveSacrintInfographicEditorialScene` en lugar de `relativePath.replace(...)`; conservar el fallback actual si el archivo no existe.
3. Crear `src/__tests__/visual-catalog-integrity.test.ts`:
   - `listAllSceneAssets().length === 105`;
   - cada entrada existe en disco con dimensiones y peso correctos;
   - cada `.webp` en disco está tipado (o marcado explícitamente como legado);
   - `MATERIALES_CATALOG.length === 316` y cada slug tiene PNG;
   - 0 duplicados SHA-256; alt ≥ 10 caracteres; sin referencias a `_extras`.
4. Añadir presupuesto de peso al test: `.webp ≤ 500 KB` (objetivo 250 KB), `.png ≤ 512 KB` (objetivo 120 KB).

**Criterios de aceptación**
- `visual-catalog-integrity` verde.
- Cobertura tipada **105/105**.
- `listAllEditorialScenes()` sigue devolviendo **68** para no romper goldens; `listAllSceneAssets()` devuelve **105** (68 + 3 temáticas + 34 verticales).

### Fase 2 — Limpieza y presupuesto de peso (1–2 días)

**Objetivo:** higiene del workspace y blindaje contra regresiones de peso.

**Tareas**
1. Eliminar/archivar `public/images/escenas/_extras/` y `public/images/materiales/_extras/` (~240 MB locales). Ya están en `.gitignore` y `.dockerignore`, así que **no afectan Render**; es higiene local y de cualquier empaquetado que no use Docker.
2. Verificar `.dockerignore` y `Dockerfile` (ya excluyen `_extras` y copian `public/images`).
3. Añadir budgets al test/CI: por archivo y por carpeta; fallar si un asset nuevo excede el límite.
4. Documentar el presupuesto en este archivo (sección 7).

**Criterios de aceptación**
- `public/images` de producción ≤ ~30 MB (materiales + escenas).
- Ningún asset > 500 KB (escenas) ni > 512 KB (materiales).
- `_extras` ausente del workspace o archivado fuera del repo.

### Fase 3 — Calidad dirigida y overrides prioritarios (1–2 semanas)

**Objetivo:** subir la calidad percibida sin multiplicar el catálogo.

**Tareas**
1. **QA visual de las 105 escenas** con una rúbrica de 6 criterios (sección 7). Marcar:
   - portadas con estilo caricaturesco;
   - escenas con texto/objetos ilegibles;
   - dominios con poca variedad percibida.
2. **Regenerar 12–24 covers prioritarios** con el **Prompt V2 realista** del catálogo ampliado (mismos nombres de archivo, sin cambios de código). Prioridad: PAEC/PMC/PIPS piloto y UACs de mayor uso.
3. **Crear 12–24 overrides** para UACs insignia en `public/images/escenas/overrides/`:
   - nombre: `<uac-slug>-<arquetipo>.webp` (o `.png`);
   - 1–3 piezas por UAC (portada, concepto, actividad);
   - el allocator ya los prioriza; no requiere código.
4. Registrar cada cambio en un changelog (`docs/CHANGELOG_VISUAL.md`) con: archivo, motivo, prompt usado, fecha, autor.

**Criterios de aceptación**
- 0 texto/letras/números/marcas en los nuevos assets.
- Paleta y espacio negativo respetados.
- Peso dentro de presupuesto.
- Overrides resueltos por `allocateEditorialScene` (`source: 'override'`).
- QA visual firmada (checklist de la sección 7).

### Fase 4 — Gobernanza y expansión continua (permanente)

**Objetivo:** que el catálogo no vuelva a crecer sin control.

**Reglas**
- **Tope por semestre:** ≤ 20 assets nuevos (escenas + overrides + materiales) salvo orden expresa.
- **Solo con evidencia:** hueco de dominio, UAC insignia sin distinción, material inexistente o asset defectuoso.
- **Un asset = una ficha** (sección 5) + un test.
- **Auditoría trimestral** con `scripts/audit-visual-catalog.ts`.
- **Campos obligatorios nuevos:** `provenance` (modelo/fecha) y `license` en el manifiesto.
- **Deprecación:** un asset se reemplaza, no se duplica; se conserva el nombre para no romper referencias.

**KPIs de cierre**

| KPI | Meta |
|---|---|
| Materiales con PNG en disco | 316/316 (100 %) |
| Escenas tipadas | 105/105 (100 %) |
| Duplicados SHA-256 | 0 |
| Huérfanos | 1 (`_placeholder.png`) |
| Escenas > 500 KB | 0 |
| Materiales > 512 KB | 0 |
| Overrides de UACs insignia | 12–24 |
| Cobertura de tests de integridad | 100 % del manifiesto |

### Fase 5 (opcional, paralela) — Sistema visual determinista

No es Nano Banana ni catálogo de imágenes: es código. Solo se abre si los datos de uso muestran un hueco real (p. ej., una disciplina sin diagrama seguro). Límite recomendado: **6–10 generadores nuevos**, cada uno con test y sin stubs. No mezclar con la producción de imágenes.

---

## 4. Árbol de decisión: “¿qué hago si aún falta X?”

| Situación | Qué hacer | Dónde | Prompt | Registro |
|---|---|---|---|---|
| Falta una escena de un dominio existente | Generar el arquetipo faltante (`01`–`04`) o vertical (`05/06`) | `public/images/escenas/<domain_id>/` | Prompt V2 realista (sección 6.1) | Tipar en `editorial-scenes-catalog.ts` + test |
| Una UAC insignia se ve genérica | 1–3 overrides específicos | `public/images/escenas/overrides/` | Prompt V2 + contexto de la UAC (sección 6.3) | Nada de código; el allocator los prioriza |
| Falta un material/instrumento | PNG 512×512 aislado | `public/images/materiales/<slug>.png` | Prompt Parte A (sección 6.2) | Registrar en `materials-catalog.ts` + aliases + test |
| Falta una foto documental hiperespecífica | Foto CC (Openverse) | Capa 4 del catálogo maestro | — | Registrar procedencia/licencia |
| Falta un diagrama/gráfica/tabla | Generador determinista (código) | `src/lib/visual-engine/generators/` | — | Test + registro en `visual-dispatcher` |
| Se agrega un dominio nuevo | 6 escenas (4 + 2 verticales) | Nueva carpeta de dominio | Prompt V2 realista | `DisciplinaryDomainId` + catálogo tipado (TypeScript lo exige) |

**Regla de oro:** si el hueco se cubre con un arquetipo existente y la UAC no es insignia, **no se genera nada**.

---

## 5. Encargo a antigravity (copiar y pegar)

> **Meta-prompt para solicitar las fichas de producción**
>
> Actúa como director de arte editorial de SIGPDA-EMS. Con base en `docs/CATALOGO_VISUAL_V3_CIERRE_Y_EXPANSION_NANOBANANA.md`, el catálogo maestro de escenas y el catálogo ampliado de materiales, genera **solo los assets que falten** según el árbol de decisión. Para cada asset entrega una ficha con este formato exacto:
>
> | Campo | Contenido |
> |---|---|
> | `tipo` | `escena` \| `override` \| `material` \| `generador` |
> | `dominio` | `DisciplinaryDomainId` |
> | `uac` | Nombre de la UAC (solo overrides) |
> | `rol` | `portada` \| `concepto` \| `practica` \| `comunidad` \| `infografia_b` \| `infografia_c` |
> | `archivo` | Ruta destino exacta |
> | `formato` | `16:9 1600×900` \| `4:5 1200×1500` \| `1:1 512×512` |
> | `peso_max` | 250 KB (escenas) / 120 KB (materiales) |
> | `alt` | Texto alternativo en español (≥ 10 caracteres) |
> | `prompt` | Prompt completo listo para Nano Banana |
> | `criterios` | Checklist de aceptación |
> | `test` | Test o actualización de catálogo requerida |
>
> Reglas: no inventes más de 20 assets; no dupliques arquetipos; no propongas texto dentro de la imagen; respeta la paleta institucional (`#123B5D`, `#1F7A5A`, `#D9772A`, `#F7F4EE`, `#2E3440`); entrega la tabla completa y los prompts en bloques de código. No modifiques código hasta que el usuario apruebe las fichas.

### 5.1 Prompt Maestro V2 — Escenas realistas de aplicación (Nano Banana)

```text
Fotografía editorial documental de alta gama para libro de texto de bachillerato
(estándar Pearson / Oxford / National Geographic Education).

ESCENA: {{ESCENA}}
FORMATO Y PROPORCIÓN: {{FORMATO}}
ESTILO: fotografía real full-frame (50 mm f/2.8), iluminación natural lateral suave,
texturas auténticas (madera, acero, papel, vidrio, cerámica, concreto), profundidad de
campo editorial limpia, colorimetría sobria (cálidos naturales, azul marino, verde bosque,
grafito).
COMPOSICIÓN: sujeto principal nítido mostrando aplicación práctica del conocimiento en
aula, laboratorio, taller o comunidad mexicana contemporánea; 25–35 % de espacio negativo
despejado arriba o a la izquierda para tipografía.
PERSONAS (si aplica): manos reales trabajando o personas a media distancia/de espaldas,
naturales; nunca caricaturas ni poses artificiales de stock.
PROHIBIDO: CERO estilo cómic, CERO contornos negros dibujados, CERO dibujos animados,
CERO texto, letras, números, fórmulas, logotipos, marcas, agua o firmas, CERO filtros neón.
ALT: {{ALT}}
```

### 5.2 Prompt Maestro — Materiales e instrumentos (Nano Banana)

```text
Actúa como ilustrador técnico de enciclopedias y libros de texto de bachillerato.
Genera UNA sola ilustración técnica aislada de un objeto didáctico real.

OBJETO: {{OBJETO}}
FORMATO: cuadrado 1:1 (512x512 px), objeto centrado con margen blanco del 12 %.
ESTILO: ilustración técnica vectorial limpia, vista tres cuartos ligeramente elevada,
líneas nítidas azul grafito #1E2F47, sombreado suave con volumen realista, sombra elíptica
gris clara en la base.
PALETA: fondo blanco puro #FFFFFF; acero, blanco roto, azul marino técnico #2B4C7E,
acentos discretos en latón #C9A24D o color real sobrio; sin neón.
PROHIBIDO: CERO texto, letras, números, marcas, logotipos, personas, manos, estética
infantil, collage, fondo decorado.
ALT: {{ALT}}
```

### 5.3 Prompt Maestro — Override por UAC (Nano Banana)

```text
Usa el Prompt Maestro V2 de escenas, sustituyendo:
ESCENA: escena específica de la UAC "{{UAC}}" que muestre su aplicación real y la
distinga de los demás temas del dominio {{DOMINIO}}.
FORMATO: {{FORMATO}}
ALT: {{ALT}}
RESTRICCIÓN: debe ser claramente distinta de la escena arquetipo del dominio; sin texto.
```

---

## 6. Convenciones de archivo y registro

### Escenas
- Ruta: `public/images/escenas/<domain_id>/<prefijo>-<NN>-<arquetipo>.webp`.
- Arquetipos: `01-portada` (16:9), `02-concepto` (16:9), `03-practica` (4:5), `04-comunidad` (16:9).
- Variantes verticales: `05-infografia-b` y `06-infografia-c` (4:5).
- Temáticas TIC: `tic-07-software-datos`, `tic-08-ciudadania-seguridad`, `tic-09-redes-flujos`.
- Overrides: `public/images/escenas/overrides/<uac-slug>-<arquetipo>.webp`.
- Alt obligatorio en el catálogo tipado.

### Materiales
- Ruta: `public/images/materiales/<slug>.png` (512×512, fondo blanco).
- Registrar en `src/lib/materials/materials-catalog.ts` con `slug`, `altText`, `aliases` y `priority`.
- Añadir alias solo si el tokenizador debe reconocer sinónimos; evitar colisiones.

### Prohibiciones
- No guardar assets en `_extras` como si fueran producción.
- No reutilizar una imagen de instrumento como escena de actividad.
- No cambiar el nombre de un asset existente; reemplazar el contenido.

---

## 7. Criterios de aceptación (gate único)

Un asset se acepta solo si cumple **todo**:

1. **Cero texto, letras, números, fórmulas, logos, marcas, firmas o agua.**
2. Formato y proporción exactos (`16:9 1600×900`, `4:5 1200×1500` o `1:1 512×512`).
3. Peso: escenas ≤ 250 KB (duro ≤ 500 KB); materiales ≤ 120 KB (duro ≤ 512 KB).
4. Paleta institucional y luz natural; sin neón ni fondos negros.
5. Espacio negativo 25–35 % en la zona de tipografía (portadas/escenas).
6. Personas genéricas, diversas, sin rasgos reconocibles ni estereotipos.
7. `alt` en español, descriptivo, ≥ 10 caracteres, sin describir texto inexistente.
8. Sin duplicados SHA-256 con otro asset.
9. Declarado en el catálogo tipado (o en `materials-catalog.ts`).
10. Test de integridad verde (`visual-catalog-integrity`).

---

## 8. Comandos de referencia

```powershell
# Auditoría completa (Fase 0)
npx tsx scripts/audit-visual-catalog.ts

# Gates de integridad (Fase 1)
npx vitest run src/__tests__/visual-catalog-integrity.test.ts src/__tests__/materials-catalog.test.ts src/__tests__/editorial-phase2-scenes.test.ts

# Verificación editorial ya existente (no tocar)
npm run verify:paec

# Presupuesto de peso (Fase 2)
npx tsx scripts/audit-visual-catalog.ts --budget
```

---

## 9. Anexo A — Inventario por dominio (17 dominios)

| Dominio | Prefijo | WebP en disco | Tipadas |
|---|---|---:|---:|
| `pensamiento_matematico` | mat | 6 | 6 |
| `ciencias_fisica_ingenieria` | fis | 6 | 6 |
| `ciencias_quimica_biologia_ambiental` | bio | 6 | 6 |
| `lengua_comunicacion_literatura` | lit | 6 | 6 |
| `lengua_extranjera_ingles` | eng | 6 | 6 |
| `lengua_extranjera_general` | lex | 6 | 6 |
| `conciencia_historica_ciencias_sociales` | his | 6 | 6 |
| `humanidades_filosofia_logica_etica` | fil | 6 | 6 |
| `cultura_digital_programacion_ti` | tic | 9 | 9 |
| `dibujo_tecnico_diseno_arquitectura` | dib | 6 | 6 |
| `actividades_fisicas_deportivas_salud` | efd | 6 | 6 |
| `artes_educacion_artistica_cultural` | art | 6 | 6 |
| `socioemocional_tutoria_educacion_integral` | soc | 6 | 6 |
| `formacion_laboral_servicios_gestion_turismo` | srv | 6 | 6 |
| `formacion_laboral_salud_clinica` | sal | 6 | 6 |
| `formacion_laboral_industrial_agro_salud` | ind | 6 | 6 |
| `indagacion_interdisciplinaria_general` | gen | 6 | 6 |
| **Total** | — | **105** | **105** |

> Las 34 variantes verticales `05-infografia-b` y `06-infografia-c` (17 × 2) ya están tipadas; por eso la cobertura pasó de 71 a **105/105**.

## 10. Anexo B — Materiales por categoría (316)

| Categoría | Slugs | Categoría | Slugs |
|---|---:|---|---:|
| arte | 44 | laboratorio_bio | 11 |
| matematicas | 33 | deportivo | 10 |
| computo | 29 | servicios | 9 |
| medicion | 26 | alimentos | 9 |
| laboratorio_quimica | 24 | industrial | 9 |
| salud | 20 | construccion | 7 |
| fisica | 18 | seguridad_epp | 7 |
| herramientas | 17 | energia | 6 |
| ofimatica | 15 | logistica | 6 |
| agro | 15 | virtual | 1 |

## 11. Anexo C — Relación con documentos previos

- **Este documento manda para el cierre y la gobernanza.**
- `CATALOGO_MAESTRO_ESCENAS_ARQUETIPO_NANOBANANA.md` sigue siendo la fuente de las 68 escenas y sus prompts.
- `CATALOGO_AMPLIADO_MATERIALES_Y_APLICACIONES_NANOBANANA.md` sigue siendo la fuente de los 72 materiales, los 16 reemplazos, las 34 variantes verticales y el Prompt V2 realista.
- `CATALOGO_IMAGENES_08_09_GEMINI_NANOBANANA.md` queda como referencia de las 36 escenas piloto por paquete (candidatas a `overrides/`), no como plan de producción masiva.
- `docs/inventario-calidad-materiales.md` debe actualizarse a 316 o marcarse como histórico.

---

## 12. Estado de implementación (2026-11-30)

### Fase 0 — Auditoría y congelamiento

- `scripts/audit-visual-catalog.ts` (nuevo): inventario reproducible de materiales, escenas, overrides, `_extras`, duplicados SHA-256 y presupuesto.
- `docs/INVENTARIO_VISUAL_V3.md` y `docs/inventario-visual-v3.json` (generados): **105 escenas / 316 materiales**, 0 faltantes, 0 huérfanos, 0 duplicados, **24.25 MB** de producción.
- `docs/inventario-calidad-materiales.md`: marcado como histórico y remitido al inventario V3.

### Fase 1 — SSoT tipado y gates

- `src/lib/visual-engine/editorial-scenes-catalog.ts`: nuevas `EditorialSceneVariantEntry`, `EDITORIAL_SCENES_VERTICAL_VARIANTS` (34), `listAllThematicSceneAssets()`, `listAllVerticalSceneAssets()`, `listAllSceneAssets()` (105) y `getEditorialSceneVerticalVariant()`.
- **Corrección real de prefijos:** `efd → dep`, `srv → ser`, `lex → idi`; antes el reemplazo de string generaba rutas inexistentes y esas 6 variantes nunca se usaban.
- `src/lib/visual-engine/scene-allocator.ts`: `resolveInfographicVerticalVariant()` tipado; `resolveSacrintInfographicEditorialScene()` ya no usa `relativePath.replace(...)`.
- `src/lib/visual-engine/scene-allocator-node.ts`: `hydrateInfographicEditorialSceneViaUrl()` usa el mismo resolver tipado.
- `src/__tests__/visual-catalog-integrity.test.ts` (nuevo, 9 pruebas): 105/105, disco = catálogo, WebP 1600×900/1200×1500, alt, ≤ 500 KB, 316 materiales, 0 duplicados y resolución de `dep/ser/idi`.

### Fase 2 — Limpieza y presupuesto

- Presupuesto duro en el gate: escenas ≤ 500 KB, materiales ≤ 512 KB, producción total ≤ 30 MB.
- `scripts/cleanup-visual-extras.mjs` (nuevo): **dry-run por defecto**; `--apply` elimina y `--archive <ruta>` mueve. `_extras` (~240 MB) sigue en el workspace porque es local y ya está en `.gitignore` + `.dockerignore`; no afecta a Render.
- Gate que verifica que `.dockerignore` excluye ambas carpetas `_extras`.

### Fase 3 — Calidad dirigida y overrides

- `docs/CATALOGO_VISUAL_V3_FICHAS_PRIORITARIAS.md` (nuevo): 12 covers priorizadas con prompt V2 listo para Nano Banana + plantilla de overrides por UAC.
- **Pendiente de generación de imágenes** (Nano Banana / usuario): las fichas están listas; el repositorio no incluye imágenes nuevas.

### Verificación ejecutada

| Comando | Resultado |
|---|---|
| `npx tsx scripts/audit-visual-catalog.ts` | 105/316 · 0 faltantes · 0 duplicados · 24.25 MB |
| `npx vitest run src/__tests__/visual-catalog-integrity.test.ts` | 9/9 PASS |
| `npx vitest run editorial-phase2-scenes + materials-catalog + visual-catalog-integrity` | 25/25 PASS |
| `npm run verify:paec` | 38 archivos / 337 pruebas + tsc + goldens |
| Suites adicionales | 61 archivos / 612 passed / 3 skipped |
| `npm run build` | OK (Next.js 16.2.9) |

### Pendientes operativos

1. Revisar y commitear los cambios de esta sesión (no se ha hecho commit).
2. Decidir si se archiva `_extras` con `node scripts/cleanup-visual-extras.mjs --archive <ruta>` (recomendado fuera del repo).
3. Generar con Nano Banana el lote de 12 covers + overrides de la Fase 3 y validar con el gate.
4. Ejecutar el piloto documentado en la sección 5 y activar `UNIFIED_DOC_ENGINE_ENABLED` solo tras validar `unified-strict`.

## 13. Siguiente paso recomendado

1. Revisar el inventario V3 y el gate `visual-catalog-integrity` en CI.
2. Archivar `_extras` fuera del workspace (opcional) y mantener el presupuesto de 30 MB.
3. Generar el lote Fase 3 con Nano Banana usando las fichas priorizadas; recién entonces evaluar un nuevo lote con evidencia visual, no por volumen.
