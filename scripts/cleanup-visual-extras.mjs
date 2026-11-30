#!/usr/bin/env node
/**
 * cleanup-visual-extras.mjs — Higiene local del legado visual (`_extras`)
 * SIGPDA-EMS · Fase 2 del cierre visual
 *
 * Uso:
 *   node scripts/cleanup-visual-extras.mjs                 # dry-run (seguro, por defecto)
 *   node scripts/cleanup-visual-extras.mjs --dry-run       # explícito
 *   node scripts/cleanup-visual-extras.mjs --apply         # elimina los _extras del workspace
 *   node scripts/cleanup-visual-extras.mjs --archive C:\ruta\fuera\del\repo
 *
 * Seguridad:
 * - Solo actúa sobre `public/images/{escenas,materiales}/_extras`.
 * - Sin `--apply` o `--archive` no borra ni mueve nada.
 * - `_extras` ya está en `.gitignore` y `.dockerignore`; no afecta a Render.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const PUBLIC_IMAGES = path.join(REPO_ROOT, 'public', 'images');

const TARGETS = [
  { key: 'escenas', dir: path.join(PUBLIC_IMAGES, 'escenas', '_extras') },
  { key: 'materiales', dir: path.join(PUBLIC_IMAGES, 'materiales', '_extras') },
];

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const archiveIndex = args.indexOf('--archive');
const archivePath = archiveIndex >= 0 ? args[archiveIndex + 1] : null;
const dryRun = !apply && !archivePath;

if (archiveIndex >= 0 && (!archivePath || archivePath.startsWith('--'))) {
  console.error('[visual:cleanup] Falta la ruta después de --archive.');
  process.exit(1);
}
if (apply && archivePath) {
  console.error('[visual:cleanup] Usa --apply o --archive, no ambos.');
  process.exit(1);
}

function assertSafeTarget(target) {
  const resolved = path.resolve(target.dir);
  const expectedParent = path.resolve(PUBLIC_IMAGES);
  if (path.basename(resolved) !== '_extras') {
    throw new Error(`Objetivo inseguro (no es _extras): ${resolved}`);
  }
  if (!resolved.startsWith(`${expectedParent}${path.sep}`)) {
    throw new Error(`Objetivo fuera de public/images: ${resolved}`);
  }
  return resolved;
}

function summarize(dir) {
  if (!fs.existsSync(dir)) return { exists: false, count: 0, bytes: 0, files: [] };
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dir);
  return {
    exists: true,
    count: files.length,
    bytes: files.reduce((sum, file) => sum + fs.statSync(file).size, 0),
    files,
  };
}

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function moveAcrossDevices(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      fs.cpSync(source, destination, { recursive: true });
      fs.rmSync(source, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

let totalFiles = 0;
let totalBytes = 0;
let acted = 0;

console.log(`[visual:cleanup] Modo: ${dryRun ? 'dry-run' : apply ? 'apply' : 'archive'}`);
if (archivePath) console.log(`[visual:cleanup] Destino de archivo: ${path.resolve(archivePath)}`);

for (const target of TARGETS) {
  const dir = assertSafeTarget(target);
  const summary = summarize(dir);
  totalFiles += summary.count;
  totalBytes += summary.bytes;

  if (!summary.exists) {
    console.log(`[visual:cleanup] ${target.key}: no existe (nada que hacer).`);
    continue;
  }

  console.log(
    `[visual:cleanup] ${target.key}: ${summary.count} archivos · ${mb(summary.bytes)} → ${path.relative(REPO_ROOT, dir)}`,
  );

  if (dryRun) continue;

  if (apply) {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`[visual:cleanup] ${target.key}: eliminado.`);
    acted += 1;
    continue;
  }

  const destination = path.join(path.resolve(archivePath), `${target.key}_extras`);
  if (fs.existsSync(destination)) {
    throw new Error(`El destino ya existe, evita sobrescribir: ${destination}`);
  }
  moveAcrossDevices(dir, destination);
  console.log(`[visual:cleanup] ${target.key}: archivado en ${destination}`);
  acted += 1;
}

console.log(`[visual:cleanup] Total detectado: ${totalFiles} archivos · ${mb(totalBytes)}.`);
if (dryRun) {
  console.log(
    '[visual:cleanup] Dry-run: no se borró nada. Usa --apply o --archive <ruta> para ejecutar.',
  );
} else {
  console.log(`[visual:cleanup] Listo: ${acted} carpeta(s) procesada(s).`);
}
