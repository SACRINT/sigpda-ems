# Changelog Visual — Catálogo de Escenas y Materiales SIGPDA-EMS

Registro cronológico de cambios al catálogo visual en producción (`public/images/escenas/` y `public/images/materiales/`).

---

## 2026-11-30 — Visual V3 (Fases 0–3): Lote 1 (12 portadas), saneamiento tipado y archivo de `_extras`

- **Autorización y origen:** Lote 1 generado con Gemini Nano Banana siguiendo el Prompt Maestro V2 (`docs/CATALOGO_VISUAL_V3_FICHAS_PRIORITARIAS.md` §2) en formato WebP panorámico `1600×900` (16:9), peso ≤ 500 KB, cero texto incrustado y espacio negativo editorial.
- **Motivo del reemplazo:** Sustituir las 12 portadas `01-portada` prioritarias de dominio con iluminación, encuadre y calidad fotorrealista unificada V2/V3 manteniendo los nombres canónicos del catálogo tipado (`EDITORIAL_SCENES_CATALOG`).
- **Correcciones técnicas aplicadas en Visual V3:**
  - `EDITORIAL_SCENES_VERTICAL_VARIANTS` y `resolveInfographicVerticalVariant` en `src/lib/visual-engine/editorial-scenes-catalog.ts` y `src/lib/visual-engine/scene-allocator.ts` para resolver explícitamente los prefijos divergentes `dep` (`actividades_fisicas_deportivas_salud`), `ser` (`formacion_laboral_servicios_gestion_turismo`) e `idi` (`lengua_extranjera_general`) en variantes `05-infografia-b` / `06-infografia-c`.
  - Gate automatizado en `src/__tests__/visual-catalog-integrity.test.ts` y auditoría reproducible en `scripts/audit-visual-catalog.ts` (`--budget`).
- **Archivo externo de `_extras`:** Se movieron los 129 archivos legados (`240.23 MB`: 68 escenas / `152.94 MB` y 61 materiales / `87.29 MB`) fuera del repositorio hacia `C:\Proyectos_SACRINT\backups\visual_extras_2026-11-30` mediante `node scripts/cleanup-visual-extras.mjs --archive`. Estado en repositorio: `0 archivos · 0.00 MB`.
- **Estado de producción tras auditoría (`npx tsx scripts/audit-visual-catalog.ts --budget`):** `105/105` escenas (`12.98 MB`), `316/316` materiales (`11.82 MB`), `0` overrides, total producción `24.80 MB / 30.00 MB`, `0` faltantes, `0` huérfanos, `0` duplicados SHA-256.

### Detalle de las 12 portadas reemplazadas (Lote 1)

| Archivo | Dominio | Resolución | Peso (bytes) | SHA-256 |
|---|---|---:|---:|---|
| `public/images/escenas/pensamiento_matematico/mat-01-portada.webp` | `pensamiento_matematico` | 1600×900 | 179,542 | `57dd0335196468dc8cca66406b1aff3b5fec506452c635aaf7b33dbc1c29514c` |
| `public/images/escenas/ciencias_fisica_ingenieria/fis-01-portada.webp` | `ciencias_fisica_ingenieria` | 1600×900 | 113,264 | `c605e242d420f040cd6442f0901f10b74493130d63790788dd7ba36c2c99c372` |
| `public/images/escenas/ciencias_quimica_biologia_ambiental/bio-01-portada.webp` | `ciencias_quimica_biologia_ambiental` | 1600×900 | 99,346 | `fbf52a978846b1041778797f08289e8e98b3493443a1a0d69b4d0d74c028de53` |
| `public/images/escenas/lengua_comunicacion_literatura/lit-01-portada.webp` | `lengua_comunicacion_literatura` | 1600×900 | 154,214 | `a95974941a811ebd77a840c2a89967a2ba15a6ab5cff341c08960a01006181a5` |
| `public/images/escenas/lengua_extranjera_ingles/eng-01-portada.webp` | `lengua_extranjera_ingles` | 1600×900 | 145,212 | `07e33257cd3f3def0e47eab3cf248a8707474f5426443f4f7c34c05d56dad594` |
| `public/images/escenas/cultura_digital_programacion_ti/tic-01-portada.webp` | `cultura_digital_programacion_ti` | 1600×900 | 123,976 | `c149f62f955f7f93b9ba9d3c86dbf396bf75f3feed9b5f63b0365ab4bdcc1a09` |
| `public/images/escenas/conciencia_historica_ciencias_sociales/his-01-portada.webp` | `conciencia_historica_ciencias_sociales` | 1600×900 | 144,966 | `7ce56ba2862b10c69f99e698874f02201e682ac6fb658829a30e12ca29d50996` |
| `public/images/escenas/humanidades_filosofia_logica_etica/fil-01-portada.webp` | `humanidades_filosofia_logica_etica` | 1600×900 | 334,114 | `fff7132462d30006e4e0b1b471ff7e21f7de403a619ef3ade9e3d68b2f13b6b3` |
| `public/images/escenas/dibujo_tecnico_diseno_arquitectura/dib-01-portada.webp` | `dibujo_tecnico_diseno_arquitectura` | 1600×900 | 127,942 | `7a628c69f3e40c97e8fe60b3f9b0ab7b2f948c7fd652c4e7d9bed041ee4e5ab0` |
| `public/images/escenas/actividades_fisicas_deportivas_salud/efd-01-portada.webp` | `actividades_fisicas_deportivas_salud` | 1600×900 | 376,866 | `eb6ba75145619d0538635dd7c9568357cc23c6972bf88c4d40baefbcaecc858b` |
| `public/images/escenas/artes_educacion_artistica_cultural/art-01-portada.webp` | `artes_educacion_artistica_cultural` | 1600×900 | 220,126 | `88df3c9deda61eee6756a926b75dd9d206e2511dafdb8475969ebf30f817eae6` |
| `public/images/escenas/formacion_laboral_servicios_gestion_turismo/srv-01-portada.webp` | `formacion_laboral_servicios_gestion_turismo` | 1600×900 | 126,724 | `d26b9a6d31e1cceda03be1be7d211daf16c61a7f8366d75d1dcd76a33366bd3c` |

---

## 2026-11-30 (Lote 2) — 6 portadas override por UAC piloto en `overrides/`

- **Autorización y origen:** 6 portadas específicas de UACs piloto generadas con Nano Banana (WebP 16:9 `1600×900`, `112–351 KB`).
- **Normalización y soporte en allocator (`src/lib/visual-engine/scene-allocator.ts`):**
  - Se renombraron de `*-01-portada.webp` a `*-portada.webp` dentro de `public/images/escenas/overrides/` para coincidir con el resolver canónico (`findOverrideScene`) y la compuerta `visual-catalog-integrity.test.ts`.
  - Se añadió resolución de prefijo base de UAC (`Cultura Digital I. Ciudadanía digital` → `cultura-digital-i`), prioridad explícita del override `-portada` en `block_cover` B1 aun en dominios temáticos, y respeto estricto de `avoidSceneIds` para evitar repetir el override entre portada y portadillas separadoras de bloque.
- **Estado de producción tras auditoría (`npx tsx scripts/audit-visual-catalog.ts --budget`):** `105/105` escenas (`12.98 MB`), `6` overrides (`0.99 MB`), `316/316` materiales (`11.82 MB`), total producción **`25.79 MB / 30.00 MB`**, `0` faltantes, `0` huérfanos y `0` duplicados SHA-256.

### Detalle de los 6 overrides piloto (Lote 2)

| Archivo | UAC objetivo | Resolución | Peso (bytes) | SHA-256 |
|---|---|---:|---:|---|
| `public/images/escenas/overrides/cultura-digital-i-portada.webp` | `Cultura Digital I` | 1600×900 | 154,354 | `049a08596c8ac5fdef9465d675f9c98813ce28e7eeed9a558276cfffa5595071` |
| `public/images/escenas/overrides/pensamiento-matematico-i-portada.webp` | `Pensamiento Matemático I` | 1600×900 | 125,660 | `017bb0cfa98aa43bf689d1a0bff8100f9e3c750bb2d21ee63b107b5bfffab5ee` |
| `public/images/escenas/overrides/lengua-y-comunicacion-i-portada.webp` | `Lengua y Comunicación I` | 1600×900 | 132,584 | `5de39eac0d4497081b523a4745582db68e14c0067afa7dded1fb0f0e64f657ce` |
| `public/images/escenas/overrides/ciencias-naturales-experimentales-y-tecnologia-i-portada.webp` | `Ciencias Naturales, Experimentales y Tecnología I` | 1600×900 | 112,140 | `ea1ca6bd1d5b7ab11397d78775251c0e20728f72333ede278e8dd1ad75e8a07c` |
| `public/images/escenas/overrides/ciencias-sociales-i-portada.webp` | `Ciencias Sociales I` | 1600×900 | 164,438 | `5e971185be876ec69ab2a31abef533894c39924adeddac6f571fea1636b404be` |
| `public/images/escenas/overrides/humanidades-i-portada.webp` | `Humanidades I` | 1600×900 | 351,086 | `bdfa676fb9cfdde42718e70aaf846bb8672fd3bc0934fe48d3e819ef4ee10273` |
