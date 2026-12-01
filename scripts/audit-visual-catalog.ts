#!/usr/bin/env node
/**
 * audit-visual-catalog.ts — Auditoría reproducible del Catálogo Visual V3
 * SIGPDA-EMS · Fase 0 (inventario) y Fase 2 (presupuesto)
 *
 * Uso:
 *   npx tsx scripts/audit-visual-catalog.ts            # inventario + integridad
 *   npx tsx scripts/audit-visual-catalog.ts --budget   # además falla si excede presupuesto
 *   npx tsx scripts/audit-visual-catalog.ts --no-write # solo consola (CI rápida)
 *
 * Genera:
 *   docs/INVENTARIO_VISUAL_V3.md
 *   docs/inventario-visual-v3.json
 *
 * No modifica assets. Solo lee disco y catálogos tipados.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import sharp from 'sharp';
import {
  MATERIALES_CATALOG,
  type MaterialCategory,
} from '../src/lib/materials/materials-catalog';
import {
  listAllEditorialScenes,
  listAllSceneAssets,
  listAllThematicSceneAssets,
  listAllVerticalSceneAssets,
  type EditorialSceneEntry,
} from '../src/lib/visual-engine/editorial-scenes-catalog';

const ROOT = path.resolve(process.cwd());
const PUBLIC_DIR = path.join(ROOT, 'public');
const SCENES_DIR = path.join(PUBLIC_DIR, 'images', 'escenas');
const MATERIALS_DIR = path.join(PUBLIC_DIR, 'images', 'materiales');
const OVERRIDES_DIR = path.join(SCENES_DIR, 'overrides');
const DOCS_DIR = path.join(ROOT, 'docs');
const MD_PATH = path.join(DOCS_DIR, 'INVENTARIO_VISUAL_V3.md');
const JSON_PATH = path.join(DOCS_DIR, 'inventario-visual-v3.json');

const SCENE_MAX_BYTES = 500 * 1024;
const SCENE_TARGET_BYTES = 250 * 1024;
const MATERIAL_MAX_BYTES = 512 * 1024;
const MATERIAL_TARGET_BYTES = 120 * 1024;
const PRODUCTION_MAX_BYTES = 30 * 1024 * 1024;

const args = new Set(process.argv.slice(2));
const budgetMode = args.has('--budget');
const noWrite = args.has('--no-write');

function shortCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return 'desconocido';
  }
}

function relFromPublic(absolutePath: string): string {
  return `/${path.relative(PUBLIC_DIR, absolutePath).replace(/\\/g, '/')}`;
}

function absFromPublic(relativePath: string): string {
  return path.join(PUBLIC_DIR, relativePath.replace(/^\/+/, ''));
}

function bytesOf(filePath: string): number {
  return fs.statSync(filePath).size;
}

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function listDiskScenes(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'overrides' || entry.name === '_extras') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.webp')) out.push(relFromPublic(full));
    }
  };
  walk(SCENES_DIR);
  return out.sort();
}

function listOverrides(): string[] {
  if (!fs.existsSync(OVERRIDES_DIR)) return [];
  return fs
    .readdirSync(OVERRIDES_DIR)
    .filter((file) => /\.(webp|png)$/i.test(file))
    .sort();
}

function listExtras(dir: string): { count: number; bytes: number } {
  if (!fs.existsSync(dir)) return { count: 0, bytes: 0 };
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dir);
  return { count: files.length, bytes: files.reduce((sum, file) => sum + bytesOf(file), 0) };
}

interface ImageInfo {
  width?: number;
  height?: number;
  format?: string;
  bytes: number;
  sha256: string;
}

async function imageInfo(filePath: string): Promise<ImageInfo> {
  const metadata = await sharp(filePath).metadata();
  return {
    width: metadata.width,
    height: metadata.height,
    format: metadata.format,
    bytes: bytesOf(filePath),
    sha256: sha256(filePath),
  };
}

interface MaterialReport {
  slug: string;
  category: MaterialCategory;
  relativePath: string;
  exists: boolean;
  info?: ImageInfo;
}

interface SceneReport {
  id: string;
  domainId: string;
  relativePath: string;
  exists: boolean;
  info?: ImageInfo;
  verticalVariant?: string;
}

async function main(): Promise<void> {
  if (!fs.existsSync(SCENES_DIR) || !fs.existsSync(MATERIALS_DIR)) {
    throw new Error('No se encontraron public/images/escenas o public/images/materiales.');
  }

  const sceneAssets = listAllSceneAssets();
  const diskScenePaths = listDiskScenes();
  const typedScenePaths = sceneAssets.map((entry) => entry.relativePath).sort();

  const materialDiskSlugs = fs
    .readdirSync(MATERIALS_DIR)
    .filter((file) => file.endsWith('.png') && file !== '_placeholder.png')
    .map((file) => file.replace(/\.png$/, ''))
    .sort();
  const catalogSlugs = MATERIALES_CATALOG.map((item) => item.slug).sort();

  const missingScenes = typedScenePaths.filter((relativePath) => !fs.existsSync(absFromPublic(relativePath)));
  const orphanScenes = diskScenePaths.filter((relativePath) => !typedScenePaths.includes(relativePath));
  const missingMaterials = catalogSlugs.filter(
    (slug) => !fs.existsSync(path.join(MATERIALS_DIR, `${slug}.png`)),
  );
  const orphanMaterials = materialDiskSlugs.filter((slug) => !catalogSlugs.includes(slug));

  const sceneReports: SceneReport[] = await Promise.all(
    sceneAssets.map(async (entry: EditorialSceneEntry) => {
      const absolute = absFromPublic(entry.relativePath);
      const exists = fs.existsSync(absolute);
      return {
        id: entry.id,
        domainId: entry.domainId,
        relativePath: entry.relativePath,
        exists,
        info: exists ? await imageInfo(absolute) : undefined,
        ...('verticalVariant' in entry ? { verticalVariant: entry.verticalVariant } : {}),
      };
    }),
  );

  const materialReports: MaterialReport[] = await Promise.all(
    MATERIALES_CATALOG.map(async (item) => {
      const relativePath = `/images/materiales/${item.slug}.png`;
      const absolute = absFromPublic(relativePath);
      const exists = fs.existsSync(absolute);
      return {
        slug: item.slug,
        category: item.category,
        relativePath,
        exists,
        info: exists ? await imageInfo(absolute) : undefined,
      };
    }),
  );

  const overrides = listOverrides();
  const overrideReports = await Promise.all(
    overrides.map(async (file) => {
      const absolute = path.join(OVERRIDES_DIR, file);
      return { file, relativePath: relFromPublic(absolute), info: await imageInfo(absolute) };
    }),
  );

  const sceneExtras = listExtras(path.join(SCENES_DIR, '_extras'));
  const materialExtras = listExtras(path.join(MATERIALS_DIR, '_extras'));

  const sceneBytes = sceneReports.reduce((sum, report) => sum + (report.info?.bytes ?? 0), 0);
  const materialBytes = materialReports.reduce((sum, report) => sum + (report.info?.bytes ?? 0), 0);
  const overrideBytes = overrideReports.reduce((sum, report) => sum + report.info.bytes, 0);
  const productionBytes = sceneBytes + overrideBytes + materialBytes;

  const hashOwners = new Map<string, string>();
  const duplicates: string[] = [];
  for (const report of [...sceneReports, ...materialReports]) {
    if (!report.info) continue;
    const previous = hashOwners.get(report.info.sha256);
    if (previous) duplicates.push(`${report.relativePath} == ${previous}`);
    else hashOwners.set(report.info.sha256, report.relativePath);
  }
  for (const report of overrideReports) {
    const previous = hashOwners.get(report.info.sha256);
    if (previous) duplicates.push(`${report.relativePath} == ${previous}`);
    else hashOwners.set(report.info.sha256, report.relativePath);
  }

  const budgetViolations: string[] = [];
  for (const report of sceneReports) {
    if (!report.info) continue;
    if (report.info.bytes > SCENE_MAX_BYTES) {
      budgetViolations.push(`${report.relativePath}: ${kb(report.info.bytes)} > ${kb(SCENE_MAX_BYTES)}`);
    }
  }
  for (const report of overrideReports) {
    if (report.info.bytes > SCENE_MAX_BYTES) {
      budgetViolations.push(`${report.relativePath}: ${kb(report.info.bytes)} > ${kb(SCENE_MAX_BYTES)}`);
    }
  }
  for (const report of materialReports) {
    if (!report.info) continue;
    if (report.info.bytes > MATERIAL_MAX_BYTES) {
      budgetViolations.push(`${report.relativePath}: ${kb(report.info.bytes)} > ${kb(MATERIAL_MAX_BYTES)}`);
    }
  }
  if (productionBytes > PRODUCTION_MAX_BYTES) {
    budgetViolations.push(`producción total: ${mb(productionBytes)} > ${mb(PRODUCTION_MAX_BYTES)}`);
  }

  const categories = new Map<string, number>();
  for (const report of materialReports) {
    categories.set(report.category, (categories.get(report.category) ?? 0) + 1);
  }

  const domains = new Map<
    string,
    { disk: number; typed: number; bytes: number; missing: number }
  >();
  for (const relativePath of diskScenePaths) {
    const domainId = relativePath.split('/')[3] ?? 'desconocido';
    const current = domains.get(domainId) ?? { disk: 0, typed: 0, bytes: 0, missing: 0 };
    current.disk += 1;
    current.bytes += bytesOf(absFromPublic(relativePath));
    domains.set(domainId, current);
  }
  for (const report of sceneReports) {
    const current = domains.get(report.domainId) ?? { disk: 0, typed: 0, bytes: 0, missing: 0 };
    current.typed += 1;
    if (!report.exists) current.missing += 1;
    domains.set(report.domainId, current);
  }

  const integrityErrors = [
    ...missingScenes.map((relativePath) => `escena faltante: ${relativePath}`),
    ...orphanScenes.map((relativePath) => `escena huérfana: ${relativePath}`),
    ...missingMaterials.map((slug) => `material faltante: ${slug}`),
    ...orphanMaterials.map((slug) => `material huérfano: ${slug}`),
    ...duplicates.map((duplicate) => `duplicado SHA-256: ${duplicate}`),
  ];

  const commit = shortCommit();
  const generatedAt = new Date().toISOString();
  const verticalAssets = listAllVerticalSceneAssets();
  const thematicAssets = listAllThematicSceneAssets();

  const summaryRows = [
    ['Escenas tipadas', `${sceneAssets.length}`, `${diskScenePaths.length} en disco`, `${missingScenes.length} faltantes`, `${orphanScenes.length} huérfanas`, mb(sceneBytes)],
    ['Materiales', `${MATERIALES_CATALOG.length}`, `${materialDiskSlugs.length} en disco`, `${missingMaterials.length} faltantes`, `${orphanMaterials.length} huérfanos`, mb(materialBytes)],
    ['Overrides', `${overrideReports.length}`, `${overrides.length} archivos`, '—', '—', mb(overrideBytes)],
    ['Producción total', `${sceneAssets.length} escenas + ${overrideReports.length} overrides + ${MATERIALES_CATALOG.length} materiales`, '—', '—', '—', mb(productionBytes)],
  ];

  const md: string[] = [];
  md.push('# Inventario Visual V3 — Materiales y Escenas');
  md.push('');
  md.push(`- **Generado:** ${generatedAt}`);
  md.push(`- **Commit:** \`${commit}\``);
  md.push(`- **Comando:** \`npx tsx scripts/audit-visual-catalog.ts${budgetMode ? ' --budget' : ''}\``);
  md.push('- **Fuente de verdad:** `MATERIALES_CATALOG`, `listAllSceneAssets()` y disco bajo `public/images`.');
  md.push('');
  md.push('## 1. Resumen ejecutivo');
  md.push('');
  md.push('| Activo | Tipado | Disco | Faltantes | Huérfanos | Peso |');
  md.push('|---|---:|---:|---:|---:|---:|');
  for (const row of summaryRows) md.push(`| ${row.join(' | ')} |`);
  md.push('');
  md.push('## 2. Integridad');
  md.push('');
  if (integrityErrors.length === 0) {
    md.push('- ✅ 0 faltantes, 0 huérfanos y 0 duplicados SHA-256.');
  } else {
    for (const error of integrityErrors) md.push(`- ❌ ${error}`);
  }
  md.push('');
  md.push('### Presupuesto');
  md.push('');
  md.push(`- Escenas: objetivo ${kb(SCENE_TARGET_BYTES)}, duro ${kb(SCENE_MAX_BYTES)}.`);
  md.push(`- Materiales: objetivo ${kb(MATERIAL_TARGET_BYTES)}, duro ${kb(MATERIAL_MAX_BYTES)}.`);
  md.push(`- Producción total: ${mb(productionBytes)} / ${mb(PRODUCTION_MAX_BYTES)}.`);
  if (budgetViolations.length === 0) {
    md.push('- ✅ Ningún asset excede el presupuesto duro.');
  } else {
    for (const violation of budgetViolations) md.push(`- ❌ ${violation}`);
  }
  md.push('');
  md.push('## 3. Escenas por dominio');
  md.push('');
  md.push('| Dominio | En disco | Tipadas | Faltantes | Peso |');
  md.push('|---|---:|---:|---:|---:|');
  for (const [domainId, stats] of [...domains.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    md.push(`| \`${domainId}\` | ${stats.disk} | ${stats.typed} | ${stats.missing} | ${mb(stats.bytes)} |`);
  }
  md.push('');
  md.push(`- Arquetipos listados por \`listAllEditorialScenes()\`: ${listAllEditorialScenes().length} (compatibilidad de goldens).`);
  md.push(`- Temáticas TIC: ${thematicAssets.length}.`);
  md.push(`- Variantes verticales: ${verticalAssets.length}.`);
  md.push(`- **Total \`listAllSceneAssets()\`: ${sceneAssets.length}.**`);
  md.push('');
  md.push('## 4. Variantes verticales 4:5');
  md.push('');
  md.push('| Dominio | Variante B | Variante C |');
  md.push('|---|---|---|');
  for (const domainId of [...new Set(verticalAssets.map((entry) => entry.domainId))].sort()) {
    const entries = verticalAssets.filter((entry) => entry.domainId === domainId);
    md.push(`| \`${domainId}\` | \`${entries[0]?.id ?? '—'}\` | \`${entries[1]?.id ?? '—'}\` |`);
  }
  md.push('');
  md.push('## 5. Materiales por categoría');
  md.push('');
  md.push('| Categoría | Slugs |');
  md.push('|---|---:|');
  for (const [category, count] of [...categories.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    md.push(`| \`${category}\` | ${count} |`);
  }
  md.push('');
  md.push('## 6. Overrides');
  md.push('');
  if (overrideReports.length === 0) {
    md.push('- Sin overrides por UAC (el allocator seguirá usando arquetipos de dominio).');
  } else {
    md.push('| Archivo | Dimensiones | Peso |');
    md.push('|---|---|---:|');
    for (const report of overrideReports) {
      md.push(
        `| \`${report.relativePath}\` | ${report.info.width ?? '?'}×${report.info.height ?? '?'} | ${kb(report.info.bytes)} |`,
      );
    }
  }
  md.push('');
  md.push('## 7. `_extras` legado (no producción)');
  md.push('');
  md.push(`- Escenas: ${sceneExtras.count} archivos · ${mb(sceneExtras.bytes)}.`);
  md.push(`- Materiales: ${materialExtras.count} archivos · ${mb(materialExtras.bytes)}.`);
  md.push('- Excluidos por `.gitignore` y `.dockerignore`; no entran al contenedor de Render.');
  md.push('');
  md.push('## 8. Comandos');
  md.push('');
  md.push('```powershell');
  md.push('npx tsx scripts/audit-visual-catalog.ts');
  md.push('npx tsx scripts/audit-visual-catalog.ts --budget');
  md.push('npx vitest run src/__tests__/visual-catalog-integrity.test.ts');
  md.push('node scripts/cleanup-visual-extras.mjs --dry-run');
  md.push('```');
  md.push('');

  const json = {
    generatedAt,
    commit,
    budgetMode,
    counts: {
      scenesTyped: sceneAssets.length,
      scenesOnDisk: diskScenePaths.length,
      scenesBase: listAllEditorialScenes().length,
      scenesThematic: thematicAssets.length,
      scenesVertical: verticalAssets.length,
      materialsCatalog: MATERIALES_CATALOG.length,
      materialsOnDisk: materialDiskSlugs.length,
      overrides: overrideReports.length,
    },
    bytes: {
      scenes: sceneBytes,
      overrides: overrideBytes,
      materials: materialBytes,
      production: productionBytes,
    },
    missingScenes,
    orphanScenes,
    missingMaterials,
    orphanMaterials,
    duplicates,
    budgetViolations,
    categories: Object.fromEntries([...categories.entries()].sort()),
    domains: Object.fromEntries([...domains.entries()].sort()),
    extras: { scenes: sceneExtras, materials: materialExtras },
    overrides: overrideReports.map((report) => ({
      relativePath: report.relativePath,
      width: report.info.width,
      height: report.info.height,
      bytes: report.info.bytes,
    })),
    integrityErrors,
  };

  if (!noWrite) {
    fs.mkdirSync(DOCS_DIR, { recursive: true });
    fs.writeFileSync(MD_PATH, `${md.join('\n')}\n`, 'utf8');
    fs.writeFileSync(JSON_PATH, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  }

  console.log(`[visual:audit] commit=${commit}`);
  console.log(
    `[visual:audit] escenas=${sceneAssets.length} (disco ${diskScenePaths.length}, faltan ${missingScenes.length}, huérfanas ${orphanScenes.length})`,
  );
  console.log(
    `[visual:audit] materiales=${MATERIALES_CATALOG.length} (disco ${materialDiskSlugs.length}, faltan ${missingMaterials.length}, huérfanos ${orphanMaterials.length})`,
  );
  console.log(`[visual:audit] overrides=${overrideReports.length} · duplicados=${duplicates.length}`);
  console.log(`[visual:audit] producción=${mb(productionBytes)}`);
  if (!noWrite) {
    console.log(`[visual:audit] reporte: ${path.relative(ROOT, MD_PATH)}`);
    console.log(`[visual:audit] json: ${path.relative(ROOT, JSON_PATH)}`);
  }

  if (integrityErrors.length > 0) {
    for (const error of integrityErrors) console.error(`[visual:audit] ❌ ${error}`);
    process.exitCode = 1;
  }
  if (budgetMode && budgetViolations.length > 0) {
    for (const violation of budgetViolations) console.error(`[visual:audit] ❌ presupuesto: ${violation}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('[visual:audit] Fallo:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
