#!/usr/bin/env node
/**
 * check-editorial-worker.mjs — Verifica salud, versión Typst >= 0.15.1, fuentes
 * cargadas y paridad de templateVersion del worker editorial en Render.
 *
 * Uso:
 *   npm run editorial:health
 *   EDITORIAL_WORKER_URL=https://sigpda-editorial-worker.onrender.com npm run editorial:health
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

const DEFAULT_RENDER_URL = 'https://sigpda-editorial-worker.onrender.com';
const baseUrl = (process.env.EDITORIAL_WORKER_URL || DEFAULT_RENDER_URL).replace(/\/+$/, '');
const healthUrl = `${baseUrl}/health`;

function computeLocalTemplateVersion() {
  const templateDir = path.join(REPO_ROOT, 'templates', 'editorial');
  const collect = (dir, base = dir) => {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collect(full, base));
      else if (entry.isFile() && entry.name.endsWith('.typ')) {
        out.push(path.relative(base, full).replace(/\\/g, '/'));
      }
    }
    return out.sort();
  };
  const files = collect(templateDir);
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    const normalized = fs.readFileSync(path.join(templateDir, rel), 'utf8').replace(/\r\n/g, '\n');
    hash.update(normalized, 'utf8');
  }
  return `tpl:${hash.digest('hex').slice(0, 16)}`;
}

async function main() {
  const localVersion = computeLocalTemplateVersion();
  console.log(`[editorial:health] Consultando ${healthUrl} (local=${localVersion})...`);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 65_000);
  let res;
  try {
    res = await fetch(healthUrl, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
  if (!res.ok) {
    console.error(`[editorial:health] ERROR HTTP ${res.status}`);
    process.exitCode = 1;
    return;
  }
  const data = await res.json();
  const fontsCount = Array.isArray(data.fontsLoaded)
    ? data.fontsLoaded.length
    : Number(data.fontsCount ?? data.fontsLoaded ?? 0);
  console.log(JSON.stringify({
    url: healthUrl,
    status: data.status,
    typstVersion: data.typstVersion,
    templateVersion: data.templateVersion,
    localTemplateVersion: localVersion,
    templateMatches: data.templateVersion === localVersion,
    supportsChunkRender: data.supportsChunkRender === true || data.capabilities?.chunkRender === true,
    memoryLimitMb: data.memoryLimitMb ?? null,
    compileTimeoutMs: data.compileTimeoutMs ?? null,
    fontsCount,
    uptimeSec: data.uptimeSec ?? data.uptimeSeconds ?? null,
  }, null, 2));

  const versionMatch = /typst\s+(\d+)\.(\d+)\.(\d+)/i.exec(String(data.typstVersion || ''));
  const isWebpCapable =
    versionMatch &&
    (Number(versionMatch[1]) > 0 ||
      Number(versionMatch[2]) > 15 ||
      (Number(versionMatch[2]) === 15 && Number(versionMatch[3]) >= 1));

  if (!isWebpCapable) {
    console.error('[editorial:health] ERROR: Typst debe ser >= 0.15.1 para soporte nativo WebP.');
    process.exitCode = 1;
    return;
  }
  if (!Number.isFinite(fontsCount) || fontsCount <= 0) {
    console.error('[editorial:health] ERROR: fontsCount debe ser > 0.');
    process.exitCode = 1;
    return;
  }
  if (data.templateVersion !== localVersion) {
    console.error(
      `[editorial:health] ERROR: templateVersion remoto (${data.templateVersion}) difiere del local (${localVersion}). Despliega worker-editorial antes de exportar o certificar v3.`
    );
    process.exitCode = 2;
    return;
  }
}

main().catch((err) => {
  console.error('[editorial:health] Fallo consultando worker:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
