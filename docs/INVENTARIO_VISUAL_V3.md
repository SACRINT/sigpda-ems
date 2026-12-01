# Inventario Visual V3 — Materiales y Escenas

- **Generado:** 2026-12-01T02:24:53.805Z
- **Commit:** `e2017470`
- **Comando:** `npx tsx scripts/audit-visual-catalog.ts --budget`
- **Fuente de verdad:** `MATERIALES_CATALOG`, `listAllSceneAssets()` y disco bajo `public/images`.

## 1. Resumen ejecutivo

| Activo | Tipado | Disco | Faltantes | Huérfanos | Peso |
|---|---:|---:|---:|---:|---:|
| Escenas tipadas | 105 | 105 en disco | 0 faltantes | 0 huérfanas | 12.98 MB |
| Materiales | 316 | 316 en disco | 0 faltantes | 0 huérfanos | 11.82 MB |
| Overrides | 6 | 6 archivos | — | — | 0.99 MB |
| Producción total | 105 escenas + 6 overrides + 316 materiales | — | — | — | 25.79 MB |

## 2. Integridad

- ✅ 0 faltantes, 0 huérfanos y 0 duplicados SHA-256.

### Presupuesto

- Escenas: objetivo 250.0 KB, duro 500.0 KB.
- Materiales: objetivo 120.0 KB, duro 512.0 KB.
- Producción total: 25.79 MB / 30.00 MB.
- ✅ Ningún asset excede el presupuesto duro.

## 3. Escenas por dominio

| Dominio | En disco | Tipadas | Faltantes | Peso |
|---|---:|---:|---:|---:|
| `actividades_fisicas_deportivas_salud` | 6 | 6 | 0 | 1.02 MB |
| `artes_educacion_artistica_cultural` | 6 | 6 | 0 | 0.91 MB |
| `ciencias_fisica_ingenieria` | 6 | 6 | 0 | 0.54 MB |
| `ciencias_quimica_biologia_ambiental` | 6 | 6 | 0 | 0.67 MB |
| `conciencia_historica_ciencias_sociales` | 6 | 6 | 0 | 0.88 MB |
| `cultura_digital_programacion_ti` | 9 | 9 | 0 | 1.05 MB |
| `dibujo_tecnico_diseno_arquitectura` | 6 | 6 | 0 | 0.63 MB |
| `formacion_laboral_industrial_agro_salud` | 6 | 6 | 0 | 0.77 MB |
| `formacion_laboral_salud_clinica` | 6 | 6 | 0 | 0.54 MB |
| `formacion_laboral_servicios_gestion_turismo` | 6 | 6 | 0 | 0.71 MB |
| `humanidades_filosofia_logica_etica` | 6 | 6 | 0 | 0.85 MB |
| `indagacion_interdisciplinaria_general` | 6 | 6 | 0 | 0.78 MB |
| `lengua_comunicacion_literatura` | 6 | 6 | 0 | 0.74 MB |
| `lengua_extranjera_general` | 6 | 6 | 0 | 0.72 MB |
| `lengua_extranjera_ingles` | 6 | 6 | 0 | 0.67 MB |
| `pensamiento_matematico` | 6 | 6 | 0 | 0.81 MB |
| `socioemocional_tutoria_educacion_integral` | 6 | 6 | 0 | 0.71 MB |

- Arquetipos listados por `listAllEditorialScenes()`: 68 (compatibilidad de goldens).
- Temáticas TIC: 3.
- Variantes verticales: 34.
- **Total `listAllSceneAssets()`: 105.**

## 4. Variantes verticales 4:5

| Dominio | Variante B | Variante C |
|---|---|---|
| `actividades_fisicas_deportivas_salud` | `dep-05-infografia-b` | `dep-06-infografia-c` |
| `artes_educacion_artistica_cultural` | `art-05-infografia-b` | `art-06-infografia-c` |
| `ciencias_fisica_ingenieria` | `fis-05-infografia-b` | `fis-06-infografia-c` |
| `ciencias_quimica_biologia_ambiental` | `bio-05-infografia-b` | `bio-06-infografia-c` |
| `conciencia_historica_ciencias_sociales` | `his-05-infografia-b` | `his-06-infografia-c` |
| `cultura_digital_programacion_ti` | `tic-05-infografia-b` | `tic-06-infografia-c` |
| `dibujo_tecnico_diseno_arquitectura` | `dib-05-infografia-b` | `dib-06-infografia-c` |
| `formacion_laboral_industrial_agro_salud` | `ind-05-infografia-b` | `ind-06-infografia-c` |
| `formacion_laboral_salud_clinica` | `sal-05-infografia-b` | `sal-06-infografia-c` |
| `formacion_laboral_servicios_gestion_turismo` | `ser-05-infografia-b` | `ser-06-infografia-c` |
| `humanidades_filosofia_logica_etica` | `fil-05-infografia-b` | `fil-06-infografia-c` |
| `indagacion_interdisciplinaria_general` | `gen-05-infografia-b` | `gen-06-infografia-c` |
| `lengua_comunicacion_literatura` | `lit-05-infografia-b` | `lit-06-infografia-c` |
| `lengua_extranjera_general` | `idi-05-infografia-b` | `idi-06-infografia-c` |
| `lengua_extranjera_ingles` | `eng-05-infografia-b` | `eng-06-infografia-c` |
| `pensamiento_matematico` | `mat-05-infografia-b` | `mat-06-infografia-c` |
| `socioemocional_tutoria_educacion_integral` | `soc-05-infografia-b` | `soc-06-infografia-c` |

## 5. Materiales por categoría

| Categoría | Slugs |
|---|---:|
| `agro` | 15 |
| `alimentos` | 9 |
| `arte` | 44 |
| `computo` | 29 |
| `construccion` | 7 |
| `deportivo` | 10 |
| `energia` | 6 |
| `fisica` | 18 |
| `herramientas` | 17 |
| `industrial` | 9 |
| `laboratorio_bio` | 11 |
| `laboratorio_quimica` | 24 |
| `logistica` | 6 |
| `matematicas` | 33 |
| `medicion` | 26 |
| `ofimatica` | 15 |
| `salud` | 20 |
| `seguridad_epp` | 7 |
| `servicios` | 9 |
| `virtual` | 1 |

## 6. Overrides

| Archivo | Dimensiones | Peso |
|---|---|---:|
| `/images/escenas/overrides/ciencias-naturales-experimentales-y-tecnologia-i-portada.webp` | 1600×900 | 109.5 KB |
| `/images/escenas/overrides/ciencias-sociales-i-portada.webp` | 1600×900 | 160.6 KB |
| `/images/escenas/overrides/cultura-digital-i-portada.webp` | 1600×900 | 150.7 KB |
| `/images/escenas/overrides/humanidades-i-portada.webp` | 1600×900 | 342.9 KB |
| `/images/escenas/overrides/lengua-y-comunicacion-i-portada.webp` | 1600×900 | 129.5 KB |
| `/images/escenas/overrides/pensamiento-matematico-i-portada.webp` | 1600×900 | 122.7 KB |

## 7. `_extras` legado (no producción)

- Escenas: 0 archivos · 0.00 MB.
- Materiales: 0 archivos · 0.00 MB.
- Excluidos por `.gitignore` y `.dockerignore`; no entran al contenedor de Render.

## 8. Comandos

```powershell
npx tsx scripts/audit-visual-catalog.ts
npx tsx scripts/audit-visual-catalog.ts --budget
npx vitest run src/__tests__/visual-catalog-integrity.test.ts
node scripts/cleanup-visual-extras.mjs --dry-run
```

