# Catálogo Visual V3 — Fichas Prioritarias de Producción (Nano Banana)

- **Fecha:** 2026-11-30
- **Estado:** fichas listas para generar. **No se han añadido imágenes nuevas al repositorio.**
- **Base:** [`CATALOGO_VISUAL_V3_CIERRE_Y_EXPANSION_NANOBANANA.md`](CATALOGO_VISUAL_V3_CIERRE_Y_EXPANSION_NANOBANANA.md) y [`INVENTARIO_VISUAL_V3.md`](INVENTARIO_VISUAL_V3.md).
- **Alcance:** 12 covers de dominio (Fase 3, lote 1) + 12 overrides de UAC insignia (plantilla).
- **Regla:** no se genera nada que ya exista. Estas fichas **reemplazan contenido**, no crean rutas nuevas.

---

## 1. Por qué este lote (y no 1,200 imágenes)

El catálogo ya tiene **105/105 escenas tipadas** y **316/316 materiales** con 0 faltantes. La Fase 3 no busca cantidad: busca **calidad percibida** en los dominios de mayor uso y en las UACs piloto. El lote se limita a **12 covers + 12 overrides** para mantener el presupuesto (≤ 30 MB) y evitar proliferación.

Prioridad:
1. Dominios con mayor volumen de planeaciones (matemáticas, físico-matemáticas, ciencias, comunicación, inglés, TIC).
2. Dominios con más riesgo de verse genéricos (historia, filosofía, dibujo técnico, educación física, artes, servicios).
3. UACs piloto reales (se llenan en la sección 3 cuando el piloto las seleccione).

---

## 2. Lote 1 — 12 covers de dominio (16:9, 1600×900)

Cada archivo **reemplaza** el existente con el mismo nombre. No cambies rutas ni nombres.

| # | Dominio | Archivo destino | Alt (≥ 10 caracteres) |
|---:|---|---|---|
| 1 | `pensamiento_matematico` | `public/images/escenas/pensamiento_matematico/mat-01-portada.webp` | Estudiantes aplicando medición geométrica en el patio escolar |
| 2 | `ciencias_fisica_ingenieria` | `public/images/escenas/ciencias_fisica_ingenieria/fis-01-portada.webp` | Estudiantes experimentando con plano inclinado y poleas en el laboratorio |
| 3 | `ciencias_quimica_biologia_ambiental` | `public/images/escenas/ciencias_quimica_biologia_ambiental/bio-01-portada.webp` | Estudiantes analizando muestras en el laboratorio de biología |
| 4 | `lengua_comunicacion_literatura` | `public/images/escenas/lengua_comunicacion_literatura/lit-01-portada.webp` | Estudiantes dialogando en un círculo de lectura escolar |
| 5 | `lengua_extranjera_ingles` | `public/images/escenas/lengua_extranjera_ingles/eng-01-portada.webp` | Estudiantes practicando conversación en lengua extranjera con apoyo multimedia |
| 6 | `cultura_digital_programacion_ti` | `public/images/escenas/cultura_digital_programacion_ti/tic-01-portada.webp` | Estudiantes diseñando algoritmos y soluciones digitales en el aula |
| 7 | `conciencia_historica_ciencias_sociales` | `public/images/escenas/conciencia_historica_ciencias_sociales/his-01-portada.webp` | Estudiantes analizando fuentes cartográficas y documentales |
| 8 | `humanidades_filosofia_logica_etica` | `public/images/escenas/humanidades_filosofia_logica_etica/fil-01-portada.webp` | Círculo de diálogo filosófico entre estudiantes al aire libre |
| 9 | `dibujo_tecnico_diseno_arquitectura` | `public/images/escenas/dibujo_tecnico_diseno_arquitectura/dib-01-portada.webp` | Estudiante elaborando un trazo geométrico en restirador técnico |
| 10 | `actividades_fisicas_deportivas_salud` | `public/images/escenas/actividades_fisicas_deportivas_salud/efd-01-portada.webp` | Estudiantes realizando calentamiento guiado en la cancha escolar |
| 11 | `artes_educacion_artistica_cultural` | `public/images/escenas/artes_educacion_artistica_cultural/art-01-portada.webp` | Estudiantes creando una obra artística en el taller escolar |
| 12 | `formacion_laboral_servicios_gestion_turismo` | `public/images/escenas/formacion_laboral_servicios_gestion_turismo/srv-01-portada.webp` | Estudiantes gestionando procesos administrativos y de servicios |

> **Ojo con los prefijos:** los covers usan `efd`, `srv` y `lex`; las variantes verticales `05/06` de esos dominios usan `dep`, `ser` e `idi`. No mezcles prefijos.

### 2.1 Escenas específicas para el prompt

Sustituye `{{ESCENA}}` en el Prompt Maestro V2 (sección 4) por una de estas descripciones:

1. **mat:** Estudiantes de bachillerato midiendo ángulos y distancias con cinta métrica y un teodolito casero en el patio escolar; pizarrón con trazos geométricos al fondo.
2. **fis:** Laboratorio escolar con plano inclinado, poleas, carrito y cronómetro; estudiantes registrando tiempos y fuerzas.
3. **bio:** Laboratorio de biología con microscopios, muestras de agua y cuaderno de campo; estudiantes observando y anotando.
4. **lit:** Círculo de lectura en biblioteca escolar con libros abiertos; estudiantes dialogando y tomando notas.
5. **eng:** Aula de idiomas con estudiantes en práctica de conversación y recursos multimedia; ambiente intercultural.
6. **tic:** Aula de cómputo con estudiantes diseñando algoritmos y probando un prototipo digital.
7. **his:** Estudiantes analizando mapas históricos y documentos en una mesa de trabajo; luz natural lateral.
8. **fil:** Círculo de diálogo filosófico al aire libre; estudiantes reflexionando y escuchando.
9. **dib:** Taller de dibujo técnico con restirador, escuadras y una maqueta arquitectónica básica.
10. **efd:** Cancha escolar con estudiantes en calentamiento guiado y material deportivo; movimiento natural.
11. **art:** Taller de artes con caballetes, materiales y estudiantes creando una pieza.
12. **srv:** Taller de servicios y turismo con estudiantes gestionando atención al cliente y procesos administrativos.

---

## 3. Lote 2 — 12 overrides de UAC insignia (plantilla)

Los overrides se guardan en `public/images/escenas/overrides/` y el allocator los prioriza automáticamente (`source: 'override'`). **No requieren código.**

Formato: `<uac-slug>-<arquetipo>.webp` (o `.png`).
- `uac-slug`: minúsculas, sin acentos, guiones (`slugifyUacForOverride`).
- `arquetipo`: `portada` | `concepto` | `practica` | `comunidad` | `infografia-b` | `infografia-c`.
- Proporción: `1600×900` (16:9) o `1200×1500` (4:5). Peso ≤ 500 KB.

| # | Dominio | UAC (llenar con la UAC piloto) | Rol | Archivo destino |
|---:|---|---|---|---|
| 1 | `pensamiento_matematico` | `{{uac_slug}}` | portada | `overrides/{{uac_slug}}-portada.webp` |
| 2 | `ciencias_fisica_ingenieria` | `{{uac_slug}}` | portada | `overrides/{{uac_slug}}-portada.webp` |
| 3 | `ciencias_quimica_biologia_ambiental` | `{{uac_slug}}` | practica | `overrides/{{uac_slug}}-practica.webp` |
| 4 | `lengua_comunicacion_literatura` | `{{uac_slug}}` | concepto | `overrides/{{uac_slug}}-concepto.webp` |
| 5 | `lengua_extranjera_ingles` | `{{uac_slug}}` | comunidad | `overrides/{{uac_slug}}-comunidad.webp` |
| 6 | `cultura_digital_programacion_ti` | `{{uac_slug}}` | practica | `overrides/{{uac_slug}}-practica.webp` |
| 7 | `conciencia_historica_ciencias_sociales` | `{{uac_slug}}` | concepto | `overrides/{{uac_slug}}-concepto.webp` |
| 8 | `humanidades_filosofia_logica_etica` | `{{uac_slug}}` | portada | `overrides/{{uac_slug}}-portada.webp` |
| 9 | `dibujo_tecnico_diseno_arquitectura` | `{{uac_slug}}` | practica | `overrides/{{uac_slug}}-practica.webp` |
| 10 | `actividades_fisicas_deportivas_salud` | `{{uac_slug}}` | comunidad | `overrides/{{uac_slug}}-comunidad.webp` |
| 11 | `artes_educacion_artistica_cultural` | `{{uac_slug}}` | portada | `overrides/{{uac_slug}}-portada.webp` |
| 12 | `formacion_laboral_servicios_gestion_turismo` | `{{uac_slug}}` | concepto | `overrides/{{uac_slug}}-concepto.webp` |

> Si una UAC no es insignia o su escena de dominio ya comunica bien, **no generes override**. La regla de oro sigue vigente.

---

## 4. Prompt Maestro V2 — Escenas realistas (copiar y pegar)

```text
Fotografía editorial documental de alta gama para libro de texto de bachillerato
(estándar Pearson / Oxford / National Geographic Education).

ESCENA: {{ESCENA}}
FORMATO Y PROPORCIÓN: {{FORMATO}} (16:9 1600×900 o 4:5 1200×1500)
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

### 4.1 Variante para override por UAC

```text
Usa el Prompt Maestro V2, sustituyendo:
ESCENA: escena específica de la UAC "{{UAC}}" que muestre su aplicación real y la
distinga de los demás temas del dominio {{DOMINIO}}.
FORMATO: {{FORMATO}}
ALT: {{ALT}}
RESTRICCIÓN: debe ser claramente distinta de la escena arquetipo del dominio; sin texto.
```

---

## 5. Criterios de aceptación (gate único)

Un asset se acepta solo si cumple **todo**:

1. Cero texto, letras, números, fórmulas, logos, marcas, firmas o agua.
2. Formato y proporción exactos (16:9 1600×900 o 4:5 1200×1500).
3. Peso ≤ 500 KB (objetivo 250 KB).
4. Paleta institucional y luz natural; sin neón ni fondos negros.
5. Espacio negativo 25–35 % en la zona de tipografía.
6. Personas genéricas, diversas, sin rasgos reconocibles ni estereotipos.
7. `alt` en español, descriptivo, ≥ 10 caracteres.
8. Sin duplicados SHA-256 con otro asset.
9. Declarado en el catálogo tipado (covers) o con nombre válido de override.
10. Gate de integridad verde.

---

## 6. Flujo de trabajo recomendado

1. Generar los 12 covers con Nano Banana usando la tabla 2.1 y el Prompt Maestro V2.
2. Exportar a `.webp` con las dimensiones exactas y **sobrescribir** los archivos existentes.
3. Ejecutar el gate:
   ```powershell
   npx vitest run src/__tests__/visual-catalog-integrity.test.ts
   npx tsx scripts/audit-visual-catalog.ts --budget
   ```
4. Seleccionar las 12 UACs piloto, llenar la tabla de la sección 3 y generar los overrides.
5. Validar que el allocator los resuelve con `source: 'override'` (el test 9 del gate revisa formato/peso de los overrides presentes).
6. Registrar cada reemplazo en `docs/CHANGELOG_VISUAL.md` (archivo, motivo, prompt, fecha, autor).

---

## 7. Presupuesto y gobernanza

- Producción actual: **24.25 MB** (12.43 MB escenas + 11.82 MB materiales). Tope: **30 MB**.
- Este lote reemplaza archivos existentes; no aumenta el conteo.
- Tope por semestre: **≤ 20 assets nuevos** (covers + overrides + materiales) salvo orden expresa.
- Un asset = una ficha + gate verde. Sin excepciones.
