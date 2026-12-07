/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * server.js — Servidor HTTP del Worker Container Typst
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 2)
 *
 * Implementa el microservicio de compilación desacoplado en Fly Machines:
 * - Scale-to-zero compatible.
 * - Invoca explícitamente `#render-student-chapter(chapter-data)` sobre `workbook-template.typ`.
 * - Resolución de rutas relativas con `--root` para evitar problemas con unidades de disco en Windows y rutas en Linux.
 * - Medición real de memoria del child process: VmHWM en /proc/[pid]/status y cgroups v2.
 * - Cero stubs de memoria: reporta null si la plataforma no soporta VmHWM.
 */

const http = require('http');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const WORKER_SECRET = process.env.EDITORIAL_WORKER_SECRET || '';
const FONTS_DIR = process.env.FONTS_DIR || path.join(__dirname, 'fonts');
/**
 * Normaliza un timeout en milisegundos garantizando un entero finito positivo.
 * Evita que `NaN`, valores vacíos o no positivos desactiven el temporizador.
 */
function resolveEffectiveCompileTimeoutMs(rawValue, fallbackMs = 180000) {
  const safeFallback =
    typeof fallbackMs === 'number' && Number.isFinite(fallbackMs) && fallbackMs > 0
      ? fallbackMs
      : 180000;
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return safeFallback;
  }
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : safeFallback;
}

const DEFAULT_COMPILE_TIMEOUT_MS = resolveEffectiveCompileTimeoutMs(
  process.env.EDITORIAL_COMPILE_TIMEOUT_MS,
  180000,
);
const MAX_REQUEST_COMPILE_TIMEOUT_MS = 240000;

/**
 * Logger estructurado para worker standalone (compatible con formato JSON en producción)
 */
const logger = {
  info(message, meta = {}) {
    process.stdout.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        service: 'sigpda-editorial-worker',
        message,
        ...meta,
      }) + '\n',
    );
  },
  warn(message, meta = {}) {
    process.stderr.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'warn',
        service: 'sigpda-editorial-worker',
        message,
        ...meta,
      }) + '\n',
    );
  },
  error(message, meta = {}) {
    process.stderr.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        service: 'sigpda-editorial-worker',
        message,
        ...meta,
      }) + '\n',
    );
  },
};

/**
 * Resuelve la ruta al binario typst en Windows, Linux y contenedores
 */
function resolveTypstBinary() {
  if (process.env.TYPST_PATH && fs.existsSync(process.env.TYPST_PATH)) {
    return process.env.TYPST_PATH;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      candidates.push(
        path.join(
          localAppData,
          'Microsoft',
          'WinGet',
          'Packages',
          'Typst.Typst_Microsoft.Winget.Source_8wekyb3d8bbwe',
          'typst-x86_64-pc-windows-msvc',
          'typst.exe',
        ),
        path.join(localAppData, 'Microsoft', 'WindowsApps', 'typst.exe'),
      );
    }
    candidates.push('typst.exe');
  } else {
    candidates.push('/usr/local/bin/typst', '/usr/bin/typst', '/opt/typst/typst', 'typst');
  }

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      try {
        execFileSync(candidate, ['--version'], { stdio: 'ignore' });
        return candidate;
      } catch {
        // Continuar buscando
      }
    }
  }

  return process.platform === 'win32' ? 'typst.exe' : 'typst';
}

const typstBinary = resolveTypstBinary();
let typstVersion = 'unknown';
try {
  typstVersion = execFileSync(typstBinary, ['--version'], { encoding: 'utf8' }).trim();
} catch {
  typstVersion = 'typst-not-found';
}

/**
 * Lee la memoria residente pico (VmHWM) de un proceso desde /proc/[pid]/status en Linux
 */
function readVmHwmKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/VmHWM:\s+(\d+)\s+kB/i);
    return match ? parseInt(match[1], 10) : 0;
  } catch {
    return 0;
  }
}

/**
 * Lee el pico de memoria desde cgroups v2 si está disponible
 */
function readCgroupMemoryPeakBytes() {
  try {
    const peakStr = fs.readFileSync('/sys/fs/cgroup/memory.peak', 'utf8').trim();
    const bytes = parseInt(peakStr, 10);
    return isNaN(bytes) ? 0 : bytes;
  } catch {
    return 0;
  }
}

/**
 * Extrae conteo de páginas de un buffer PDF
 */
function extractPageCount(pdfBuffer) {
  const content = pdfBuffer.toString('binary');
  const countRegex = /\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/g;
  let match;
  let maxPages = 0;
  while ((match = countRegex.exec(content)) !== null) {
    const val = parseInt(match[1], 10);
    if (!isNaN(val) && val > maxPages) {
      maxPages = val;
    }
  }
  if (maxPages > 0) return maxPages;

  const pageMatches = content.match(/\/Type\s*\/Page\b/g);
  return pageMatches ? pageMatches.length : 0;
}

/**
 * Lee el límite efectivo de memoria RAM (en MB) del contenedor o host:
 * 1. Override explícito vía `EDITORIAL_WORKER_RAM_MB` (útil en despliegues gestionados / pruebas).
 * 2. cgroups v2 (`/sys/fs/cgroup/memory.max`) en Linux / Render / Fly / Docker.
 * 3. cgroups v1 (`/sys/fs/cgroup/memory/memory.limit_in_bytes`).
 * 4. Fallback honesto a `os.totalmem()` del sistema (VPS / desarrollo local).
 */
function readContainerMemoryLimitMb(options = {}) {
  const rawEnv = options.envRamMb !== undefined ? options.envRamMb : process.env.EDITORIAL_WORKER_RAM_MB;
  if (rawEnv !== undefined && rawEnv !== null && String(rawEnv).trim() !== '') {
    const parsedEnv = Number(rawEnv);
    if (Number.isFinite(parsedEnv) && parsedEnv > 0) {
      return Math.round(parsedEnv);
    }
  }

  const readFile = options.readFileSync || fs.readFileSync;
  const hostTotalBytes =
    typeof options.totalMemBytes === 'number' && Number.isFinite(options.totalMemBytes) && options.totalMemBytes > 0
      ? options.totalMemBytes
      : os.totalmem();
  const hostTotalMb = Math.max(1, Math.round(hostTotalBytes / (1024 * 1024)));
  const maxReasonableBytes = Math.min(1024 * 1024 * 1024 * 1024, Math.ceil(hostTotalBytes * 1.1));

  const cgroupPaths = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
  try {
    const procCgroup = String(readFile('/proc/self/cgroup', 'utf8'));
    for (const line of procCgroup.split(/\r?\n/)) {
      const m = /^0::(.+)$/.exec(line.trim());
      if (m && m[1] && m[1] !== '/') {
        const nested = path.posix.join('/sys/fs/cgroup', m[1], 'memory.max');
        if (!cgroupPaths.includes(nested)) {
          cgroupPaths.unshift(nested);
        }
      }
    }
  } catch {
    // /proc/self/cgroup no disponible en esta plataforma
  }
  for (const cgPath of cgroupPaths) {
    try {
      const raw = String(readFile(cgPath, 'utf8')).trim();
      if (!raw || raw.toLowerCase() === 'max') continue;
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0 && bytes <= maxReasonableBytes) {
        return Math.max(1, Math.round(bytes / (1024 * 1024)));
      }
    } catch {
      // Ruta de cgroup no disponible en esta plataforma
    }
  }

  return hostTotalMb;
}

/**
 * Detecta si el capítulo contiene sesiones bajo contrato editorial v3 (`contractVersion === 'v3'`
 * o presencia de `aplicacionResuelta`). Permite que el worker certifique v3 mediante Typst query
 * por defecto sin depender únicamente de que el cliente recuerde enviar `verifyRenderedQueries: true`.
 */
function chapterHasV3Sessions(chapter) {
  const sesiones = Array.isArray(chapter?.sesiones) ? chapter.sesiones : [];
  return sesiones.some(
    (s) =>
      s &&
      typeof s === 'object' &&
      (s.contractVersion === 'v3' ||
        (s.aplicacionResuelta !== null &&
          s.aplicacionResuelta !== undefined &&
          typeof s.aplicacionResuelta === 'object')),
  );
}

/**
 * Calcula de forma determinista y sin recompilar Typst los conteos exactos de
 * etiquetas editoriales a partir del modelo `chapter.sesiones`, replicando las
 * mismas condiciones de renderizado de `workbook-template.typ`.
 * Evita falsos 0s causados por timeouts de `typst query` y elimina ~30s de CPU redundante.
 */
function computeExpectedRenderedCounts(chapter) {
  const sesiones = Array.isArray(chapter?.sesiones) ? chapter.sesiones : [];
  let renderedProductoIntegradorCount = 0;
  let renderedAplicacionResueltaCount = 0;

  for (const s of sesiones) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.productoIntegrador === 'string' && s.productoIntegrador.length > 0) {
      renderedProductoIntegradorCount++;
    }
    if (
      s.aplicacionResuelta !== null &&
      s.aplicacionResuelta !== undefined &&
      typeof s.aplicacionResuelta === 'object'
    ) {
      renderedAplicacionResueltaCount++;
    }
  }

  return {
    renderedSessionCount: sesiones.length,
    renderedProductoIntegradorCount,
    renderedAplicacionResueltaCount,
  };
}

/**
 * Verificación no-tautológica opcional con UNA sola consulta combinada de Typst
 * (`typst eval` con fallback a `typst query`, incluyendo `--font-path` y timeout holgado).
 * Reservada para CI, auditorías o invocaciones explícitas con `verifyRenderedQueries: true`.
 * Jamás devuelve 0 silenciosamente si la consulta falla o expira.
 */
function verifyRenderedCountsWithTypst(typstBin, runnerTypPath, rootDir, options = {}) {
  const selectorExpr =
    'selector(<rendered-session>).or(<rendered-producto-integrador>).or(<rendered-aplicacion-resuelta>)';
  const queryTimeoutMs = resolveEffectiveCompileTimeoutMs(options.timeoutMs, 60000);
  const fontArgs = fs.existsSync(FONTS_DIR) ? ['--font-path', FONTS_DIR] : [];
  const execOpts = {
    encoding: 'utf8',
    timeout: queryTimeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  };

  let items = null;
  let lastErr = null;
  try {
    const evalOut = execFileSync(
      typstBin,
      ['eval', `query(${selectorExpr})`, '--in', runnerTypPath, '--root', rootDir, ...fontArgs],
      execOpts,
    );
    const parsed = JSON.parse(evalOut);
    if (Array.isArray(parsed)) {
      items = parsed;
    }
  } catch (err) {
    lastErr = err;
  }

  if (items === null) {
    try {
      const queryOut = execFileSync(
        typstBin,
        ['query', runnerTypPath, selectorExpr, '--root', rootDir, ...fontArgs],
        execOpts,
      );
      const parsed = JSON.parse(queryOut);
      if (Array.isArray(parsed)) {
        items = parsed;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (!Array.isArray(items)) {
    throw new Error(
      `Verificación Typst query falló (timeout=${queryTimeoutMs}ms): ${
        lastErr instanceof Error ? lastErr.message : String(lastErr || 'respuesta inválida')
      }`,
    );
  }

  let renderedSessionCount = 0;
  let renderedProductoIntegradorCount = 0;
  let renderedAplicacionResueltaCount = 0;
  for (const item of items) {
    const label = item && typeof item.label === 'string' ? item.label : '';
    if (label === '<rendered-session>') renderedSessionCount++;
    else if (label === '<rendered-producto-integrador>') renderedProductoIntegradorCount++;
    else if (label === '<rendered-aplicacion-resuelta>') renderedAplicacionResueltaCount++;
  }

  return {
    renderedSessionCount,
    renderedProductoIntegradorCount,
    renderedAplicacionResueltaCount,
  };
}

/**
 * Localiza la plantilla workbook-template.typ en el entorno local o en contenedor
 */
function resolveTemplatePath() {
  const templatesDir = process.env.TEMPLATES_DIR;
  const candidates = [
    process.env.TEMPLATE_PATH,
    templatesDir ? path.join(templatesDir, 'editorial', 'workbook-template.typ') : null,
    templatesDir ? path.join(templatesDir, 'workbook-template.typ') : null,
    path.join(__dirname, 'templates', 'editorial', 'workbook-template.typ'),
    path.join(__dirname, 'templates', 'workbook-template.typ'),
    path.join(__dirname, '..', 'templates', 'editorial', 'workbook-template.typ'),
    path.join(process.cwd(), 'templates', 'editorial', 'workbook-template.typ'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return path.resolve(c);
    }
  }

  throw new Error(`Plantilla de Typst 'workbook-template.typ' no encontrada en ninguna de las rutas esperadas.`);
}

/**
 * Hash SHA-256 (16 hex) de la plantilla workbook-template.typ en uso.
 * Permite verificar en /health qué versión de plantilla corre el worker
 * (diagnóstico de deploys con plantilla vieja / carrera de despliegues).
 * Se memoiza en el primer cálculo.
 */
let cachedTemplateVersion = null;
function listTypFilesRecursive(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTypFilesRecursive(full, base));
    } else if (entry.isFile() && entry.name.endsWith('.typ')) {
      results.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

function getTemplateVersion() {
  if (cachedTemplateVersion !== null) {
    return cachedTemplateVersion;
  }
  try {
    const tplPath = resolveTemplatePath();
    const tplDir = path.dirname(tplPath);
    const typFiles = listTypFilesRecursive(tplDir);
    const hash = crypto.createHash('sha256');
    for (const rel of typFiles) {
      hash.update(rel);
      const normalized = fs.readFileSync(path.join(tplDir, rel), 'utf8').replace(/\r\n/g, '\n');
      hash.update(normalized, 'utf8');
    }
    cachedTemplateVersion = `tpl:${hash.digest('hex').slice(0, 16)}`;
  } catch {
    cachedTemplateVersion = 'tpl:unavailable';
  }
  return cachedTemplateVersion;
}

/**
 * Localiza el directorio de assets estáticos (/public)
 */
function resolvePublicDir() {
  const candidates = [
    process.env.PUBLIC_DIR,
    path.join(__dirname, 'public'),
    path.join(__dirname, '..', 'public'),
    path.join(process.cwd(), 'public'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return path.resolve(c);
    }
  }

  return path.resolve(process.cwd());
}

/**
 * Valida que las rutas de escenas embebidas en `chapter` existan en `publicDir` del contenedor.
 * Previene errores 500 de Typst ante desfase temporal de despliegue (deploy skew) entre Vercel y Render:
 * si un activo nuevo aún no existe en el contenedor, degrada determinísticamente a la portada del dominio
 * o al respaldo general, y solo omite la escena si ninguno existe en disco.
 */
function sanitizeChapterScenePaths(chapter, publicDir) {
  const resolveValidScene = (scene) => {
    if (!scene || typeof scene !== 'object' || typeof scene.relativePath !== 'string') {
      return scene;
    }
    const rel = scene.relativePath.replace(/^\/+/, '');
    if (fs.existsSync(path.join(publicDir, rel))) {
      return scene;
    }
    const domainDir = path.dirname(path.join(publicDir, rel));
    if (fs.existsSync(domainDir)) {
      const files = fs.readdirSync(domainDir);
      const fallbackFile =
        files.filter((f) => /-0[78]-.*\.webp$/i.test(f)).sort()[0] ||
        files.filter((f) => /-01-portada\.webp$/i.test(f)).sort()[0];
      if (fallbackFile) {
        const fallbackRel = `/${path.relative(publicDir, path.join(domainDir, fallbackFile)).replace(/\\/g, '/')}`;
        logger.warn('Escena faltante en worker (posible deploy skew); degradando a portada de dominio', {
          requested: scene.relativePath,
          fallback: fallbackRel,
        });
        return { ...scene, relativePath: fallbackRel };
      }
    }
    logger.warn('Escena faltante en worker y sin respaldo en dominio; omitiendo imagen para preservar compilación', {
      requested: scene.relativePath,
    });
    return undefined;
  };

  const sanitized = { ...chapter };
  if (sanitized.coverScene) {
    const validCover = resolveValidScene(sanitized.coverScene);
    if (validCover) sanitized.coverScene = validCover;
    else delete sanitized.coverScene;
  }
  if (Array.isArray(sanitized.missions)) {
    sanitized.missions = sanitized.missions.map((m) => {
      if (!m || !m.scene) return m;
      const validScene = resolveValidScene(m.scene);
      if (validScene) return { ...m, scene: validScene };
      const copy = { ...m };
      delete copy.scene;
      return copy;
    });
  }
  return sanitized;
}

/**
 * Ejecuta la compilación con Typst midiendo la RAM real del proceso hijo
 */
async function compileWithTypstChildProcess(inputPath, outputPath, options = {}) {
  const sourceDateEpoch = String(options.sourceDateEpoch ?? 0);
  const args = ['compile', inputPath, outputPath];

  if (options.rootDir) {
    args.push('--root', options.rootDir);
  }

  // Fuentes canónicas abiertas (Liberation Sans / Inter)
  if (fs.existsSync(FONTS_DIR)) {
    args.push('--font-path', FONTS_DIR);
  }

  const env = {
    ...process.env,
    SOURCE_DATE_EPOCH: sourceDateEpoch,
  };

  const startTime = Date.now();
  const cgroupBefore = readCgroupMemoryPeakBytes();
  const memBeforeParent = process.memoryUsage();
  const safeDefaultTimeoutMs = resolveEffectiveCompileTimeoutMs(
    process.env.EDITORIAL_COMPILE_TIMEOUT_MS,
    DEFAULT_COMPILE_TIMEOUT_MS,
  );
  const timeoutMs = resolveEffectiveCompileTimeoutMs(options.timeoutMs, safeDefaultTimeoutMs);

  return new Promise((resolve, reject) => {
    const child = spawn(typstBinary, args, {
      env,
      cwd: options.workDir || path.dirname(inputPath),
    });

    let settled = false;
    let peakVmHwmKb = 0;
    let stdoutData = '';
    let stderrData = '';

    // Intervalo de muestreo rápido para capturar VmHWM antes de que termine el proceso en Linux
    const sampler = setInterval(() => {
      if (child.pid) {
        const currentHwm = readVmHwmKb(child.pid);
        if (currentHwm > peakVmHwmKb) {
          peakVmHwmKb = currentHwm;
        }
      }
    }, 10);

    let killTimer = null;
    const cleanup = () => {
      clearInterval(sampler);
      if (killTimer) clearTimeout(killTimer);
    };

    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          child.kill('SIGKILL');
        } catch {
          // El proceso hijo ya finalizó
        }
        reject(new Error(`Typst excedió el límite de tiempo (${timeoutMs}ms) y fue terminado con SIGKILL.`));
      }, timeoutMs);
    }

    child.stdout.on('data', (d) => {
      stdoutData += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderrData += d.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startTime;
      const memAfterParent = process.memoryUsage();
      const nodeHeapDeltaMb = Number(
        Math.max(0, (memAfterParent.heapUsed - memBeforeParent.heapUsed) / (1024 * 1024)).toFixed(2),
      );

      if (code !== 0) {
        return reject(new Error(`Typst falló con código ${code}: ${stderrData || stdoutData}`));
      }

      // Medición de memoria pico del child process (P2-1: cero stubs numéricos)
      let typstPeakMemoryMb = null;
      if (peakVmHwmKb > 0) {
        typstPeakMemoryMb = Number((peakVmHwmKb / 1024).toFixed(2));
      } else {
        const cgroupAfter = readCgroupMemoryPeakBytes();
        if (cgroupAfter > cgroupBefore) {
          typstPeakMemoryMb = Number(((cgroupAfter - cgroupBefore) / (1024 * 1024)).toFixed(2));
        } else {
          // En entornos sin VmHWM ni cgroups (ej. Windows local), reportar null honesto
          typstPeakMemoryMb = null;
        }
      }

      resolve({
        durationMs,
        nodeHeapDeltaMb,
        typstPeakMemoryMb,
        stdout: stdoutData,
        stderr: stderrData,
      });
    });
  });
}

/**
 * Lee un cuerpo JSON acotado a `maxBytes`, pausa el stream y espera el flush
 * del HTTP 413 antes de destruir el socket, y captura throws síncronos de `onBody`.
 */
function withJsonRequestBody(req, res, maxBytes, onBody) {
  const chunks = [];
  let receivedBytes = 0;
  let stopped = false;

  req.on('data', (chunk) => {
    if (stopped) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    receivedBytes += buf.length;
    if (receivedBytes > maxBytes) {
      stopped = true;
      req.pause();
      const destroyTimer = setTimeout(() => {
        if (!req.destroyed) req.destroy();
      }, 2000);
      if (typeof destroyTimer.unref === 'function') destroyTimer.unref();
      const cleanupReq = () => {
        clearTimeout(destroyTimer);
        if (!req.destroyed) req.destroy();
      };
      res.once('finish', cleanupReq);
      res.once('close', cleanupReq);
      if (!res.headersSent) {
        res.writeHead(413);
        res.end(JSON.stringify({ error: 'Payload demasiado grande' }));
      } else {
        cleanupReq();
      }
      return;
    }
    chunks.push(buf);
  });

  req.on('aborted', () => {
    stopped = true;
  });

  req.on('error', (err) => {
    if (stopped) return;
    stopped = true;
    logger.warn('Error leyendo stream de petición en worker', {
      error: err instanceof Error ? err.message : String(err),
    });
    if (!res.headersSent) {
      res.writeHead(400);
      res.end(JSON.stringify({ success: false, error: 'Error leyendo el cuerpo de la petición' }));
    }
  });

  req.on('end', () => {
    if (stopped) return;
    const bodyRaw = Buffer.concat(chunks).toString('utf8');
    Promise.resolve()
      .then(() => onBody(bodyRaw))
      .catch((err) => {
        logger.error('Error inesperado manejando cuerpo de petición en worker', {
          error: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent) {
          res.writeHead(500);
          res.end(JSON.stringify({ success: false, error: 'Error interno en worker' }));
        }
      });
  });
}

/**
 * Handler HTTP principal del Worker
 *
 * Arquitectura de Filesystem (AUD-01 / AUD-R2):
 * - En Linux (Fly Machines / Docker), todo el sistema de archivos reside bajo la raíz unificada `/`.
 * - En Windows (entorno de desarrollo local), `os.tmpdir()` y el repositorio de código deben
 *   coexistir en el mismo volumen/unidad de disco para que `--root` englobe tanto el scratch
 *   de compilación como los assets públicos en `/public/images/materiales`.
 */
function handleRequest(req, res) {
  res.setHeader('Content-Type', 'application/json');

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Endpoint 1: Health check público para Fly Machines / orquestadores (GET y HEAD)
  if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/health' || url.pathname === '/')) {
    res.writeHead(200);
    if (req.method === 'HEAD') {
      return res.end();
    }
    let fontsLoaded = [];
    try {
      if (fs.existsSync(FONTS_DIR)) {
        fontsLoaded = fs
          .readdirSync(FONTS_DIR)
          .filter((f) => /\.(ttf|otf)$/i.test(f))
          .sort();
      }
    } catch {
      fontsLoaded = [];
    }
    return res.end(
      JSON.stringify({
        status: 'ok',
        service: 'sigpda-editorial-worker',
        typstVersion,
        templateVersion: getTemplateVersion(),
        supportsChunkRender: true,
        capabilities: {
          chunkRender: true,
          combinedQueryVerify: true,
        },
        memoryLimitMb: readContainerMemoryLimitMb(),
        compileTimeoutMs: resolveEffectiveCompileTimeoutMs(
          process.env.EDITORIAL_COMPILE_TIMEOUT_MS,
          DEFAULT_COMPILE_TIMEOUT_MS,
        ),
        fontsDir: FONTS_DIR,
        fontsCount: fontsLoaded.length,
        fontsLoaded,
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      }),
    );
  }

  // Autenticación de seguridad para endpoints operacionales (/compile)
  const effectiveSecret = process.env.EDITORIAL_WORKER_SECRET || WORKER_SECRET;
  const isProduction = process.env.NODE_ENV === 'production';

  // P2-B: Fail-closed en producción si no se ha configurado secret
  if (isProduction && !effectiveSecret) {
    logger.error('EDITORIAL_WORKER_SECRET no configurado en entorno de producción. Endpoint bloqueado por seguridad (fail-closed).', {
      securityEvent: 'FAIL_CLOSED_NO_SECRET',
      code: 'UNCONFIGURED_SECRET',
    });
    res.writeHead(500);
    return res.end(
      JSON.stringify({
        error: 'Error de configuración de seguridad: EDITORIAL_WORKER_SECRET es obligatorio en entorno de producción.',
      }),
    );
  }

  if (effectiveSecret) {
    const authHeader = req.headers['authorization'] || '';
    const secretHeader = req.headers['x-worker-secret'] || '';
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();

    if (bearer !== effectiveSecret && secretHeader !== effectiveSecret) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: 'No autorizado' }));
    }
  }

  // Endpoint 2: Compilación de capítulo
  if (req.method === 'POST' && url.pathname === '/compile') {
    withJsonRequestBody(req, res, 50 * 1024 * 1024, async (bodyRaw) => {
      const scratchDir = path.join(
        os.tmpdir(),
        `sigpda_worker_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      );

      try {
        const payload = JSON.parse(bodyRaw);
        const chapter = payload.chapter;
        if (!chapter || !Array.isArray(chapter.sesiones)) {
          res.writeHead(400);
          return res.end(JSON.stringify({ error: 'Estructura StudentChapter inválida: falta sesiones[]' }));
        }

        await fs.promises.mkdir(scratchDir, { recursive: true });

        // Resolver template y assets
        const templatePath = resolveTemplatePath();
        const publicDir = resolvePublicDir();

        // AUD-01 + Fase 3: Copiar plantilla y sus componentes modulares a scratchDir
        const localTemplatePath = path.join(scratchDir, 'workbook-template.typ');
        await fs.promises.copyFile(templatePath, localTemplatePath);
        const componentsSrcDir = path.join(path.dirname(templatePath), 'components');
        if (fs.existsSync(componentsSrcDir)) {
          const componentsDestDir = path.join(scratchDir, 'components');
          await fs.promises.mkdir(componentsDestDir, { recursive: true });
          for (const file of await fs.promises.readdir(componentsSrcDir)) {
            if (file.endsWith('.typ')) {
              await fs.promises.copyFile(
                path.join(componentsSrcDir, file),
                path.join(componentsDestDir, file),
              );
            }
          }
        }

        // Raíz efectiva de Typst para resolución de assets estáticos (AUD-01 / AUD-R2).
        // En Linux/Fly Machines /app y /tmp residen bajo /. En Windows dev local,
        // presupone que scratchDir y publicDir residen en el mismo volumen de disco.
        const effectiveRootDir = path.parse(publicDir).root;

        const jsonPath = path.join(scratchDir, 'chapter.json');
        const runnerTypPath = path.join(scratchDir, 'entry.typ');
        const pdfOutputPath = path.join(scratchDir, 'output.pdf');

        const assetsRoot = '/' + path.relative(effectiveRootDir, publicDir).replace(/\\/g, '/');

        // Serializar capítulo con assetsRoot y rutas de escenas verificadas en disco (anti deploy-skew)
        const safeChapter = sanitizeChapterScenePaths(chapter, publicDir);
        const serializedChapter = JSON.stringify({ ...safeChapter, assetsRoot }, null, 2);
        await fs.promises.writeFile(jsonPath, serializedChapter, 'utf8');

        // Invocación explícita de render-student-chapter con importación local autocontenida
        const entryTypSource = `
#import "workbook-template.typ": render-student-chapter

#let chapter-data = json("chapter.json")
#render-student-chapter(chapter-data)
`.trim();

        await fs.promises.writeFile(runnerTypPath, entryTypSource, 'utf8');

        const requestedTimeoutMs =
          typeof payload.options?.timeoutMs === 'number' &&
          Number.isFinite(payload.options.timeoutMs) &&
          payload.options.timeoutMs > 0
            ? Math.min(MAX_REQUEST_COMPILE_TIMEOUT_MS, Math.max(1000, Math.round(payload.options.timeoutMs)))
            : undefined;

        // Compilar UNA sola vez con Typst usando effectiveRootDir
        const compileMetrics = await compileWithTypstChildProcess(runnerTypPath, pdfOutputPath, {
          workDir: scratchDir,
          rootDir: effectiveRootDir,
          sourceDateEpoch: payload.options?.sourceDateEpoch ?? 0,
          timeoutMs: requestedTimeoutMs,
        });

        const pdfBuffer = await fs.promises.readFile(pdfOutputPath);
        const sha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
        const pageCount = extractPageCount(pdfBuffer);

        // Garantía no-tautológica v3 por defecto en el worker:
        // - En capítulos v3 (`contractVersion==='v3'` o `aplicacionResuelta`), ejecuta SIEMPRE una sola
        //   consulta combinada Typst (`countsSource='typst_query'`), salvo opt-out explícito `verifyRenderedQueries: false`.
        // - En capítulos v2, compila una sola vez y calcula conteos deterministas (`0ms` extra, cero falsos 0s),
        //   salvo solicitud explícita `verifyRenderedQueries: true` o `EDITORIAL_WORKER_VERIFY_QUERIES=true`.
        const isV3Chapter = chapterHasV3Sessions(safeChapter);
        const explicitVerifyOption = payload.options?.verifyRenderedQueries;
        const verifyRenderedQueries =
          explicitVerifyOption === true ||
          process.env.EDITORIAL_WORKER_VERIFY_QUERIES === 'true' ||
          (explicitVerifyOption !== false && isV3Chapter);

        let counts;
        let queryVerifyMs = 0;
        if (verifyRenderedQueries) {
          const queryStartedAt = Date.now();
          counts = verifyRenderedCountsWithTypst(typstBinary, runnerTypPath, effectiveRootDir, {
            timeoutMs: Math.min(60000, requestedTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS),
          });
          queryVerifyMs = Date.now() - queryStartedAt;
        } else {
          counts = computeExpectedRenderedCounts(safeChapter);
        }

        logger.info('Compilación de capítulo completada en worker', {
          sessions: safeChapter.sesiones.length,
          pageCount,
          durationMs: compileMetrics.durationMs,
          queryVerifyMs,
          countsSource: verifyRenderedQueries ? 'typst_query' : 'deterministic_input',
          typstPeakMemoryMb: compileMetrics.typstPeakMemoryMb,
          chunkIndex: safeChapter.chunkRender?.chunkIndex ?? null,
          totalChunks: safeChapter.chunkRender?.totalChunks ?? null,
        });

        res.writeHead(200);
        res.end(
          JSON.stringify({
            success: true,
            sha256,
            pageCount,
            durationMs: compileMetrics.durationMs,
            typstPeakMemoryMb: compileMetrics.typstPeakMemoryMb,
            nodeHeapDeltaMb: compileMetrics.nodeHeapDeltaMb,
            renderedSessionCount: counts.renderedSessionCount,
            renderedProductoIntegradorCount: counts.renderedProductoIntegradorCount,
            renderedAplicacionResueltaCount: counts.renderedAplicacionResueltaCount,
            countsSource: verifyRenderedQueries ? 'typst_query' : 'deterministic_input',
            binaryVersion: typstVersion,
            pdfBase64: pdfBuffer.toString('base64'),
          }),
        );
      } catch (err) {
        logger.error('Error durante compilación de capítulo en worker', {
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        res.writeHead(500);
        res.end(
          JSON.stringify({
            success: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      }
    });
    return;
  }

  // Endpoint 3: Compilación genérica de fuente Typst autocontenida (DocumentRenderPort: PAEC/PMC/PIPS)
  if (req.method === 'POST' && url.pathname === '/compile-source') {
    withJsonRequestBody(req, res, 15 * 1024 * 1024, async (bodyRaw) => {
      let payload;
      try {
        payload = JSON.parse(bodyRaw);
      } catch {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, error: 'JSON inválido en /compile-source' }));
      }

      const typstSource = payload?.typstSource;
      if (typeof typstSource !== 'string' || typstSource.trim().length === 0) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, error: 'Estructura inválida: falta typstSource no vacío' }));
      }

      const scratchDir = path.join(
        os.tmpdir(),
        `sigpda_worker_src_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      );

      try {
        await fs.promises.mkdir(scratchDir, { recursive: true });
        const entryTypPath = path.join(scratchDir, 'document.typ');
        const pdfOutputPath = path.join(scratchDir, 'output.pdf');
        await fs.promises.writeFile(entryTypPath, typstSource, 'utf8');

        const requestedTimeoutMs =
          typeof payload.options?.timeoutMs === 'number' &&
          Number.isFinite(payload.options.timeoutMs) &&
          payload.options.timeoutMs > 0
            ? Math.min(MAX_REQUEST_COMPILE_TIMEOUT_MS, Math.max(1000, Math.round(payload.options.timeoutMs)))
            : undefined;

        const compileMetrics = await compileWithTypstChildProcess(entryTypPath, pdfOutputPath, {
          workDir: scratchDir,
          sourceDateEpoch: payload.options?.sourceDateEpoch ?? 0,
          timeoutMs: requestedTimeoutMs,
        });

        const pdfBuffer = await fs.promises.readFile(pdfOutputPath);
        const sha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
        const pageCount = extractPageCount(pdfBuffer);

        res.writeHead(200);
        res.end(
          JSON.stringify({
            success: true,
            sha256,
            pageCount,
            durationMs: compileMetrics.durationMs,
            typstPeakMemoryMb: compileMetrics.typstPeakMemoryMb,
            nodeHeapDeltaMb: compileMetrics.nodeHeapDeltaMb,
            binaryVersion: typstVersion,
            pdfBase64: pdfBuffer.toString('base64'),
          }),
        );
      } catch (err) {
        logger.error('Error durante compilación /compile-source en worker', {
          error: err instanceof Error ? err.message : String(err),
        });
        res.writeHead(500);
        res.end(
          JSON.stringify({
            success: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      }
    });
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Ruta no encontrada' }));
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  server.listen(PORT, () => {
    logger.info(`Escuchando en http://0.0.0.0:${PORT}`, { typstVersion, port: PORT });
  });
}

module.exports = {
  server,
  handleRequest,
  compileWithTypstChildProcess,
  withJsonRequestBody,
  resolveEffectiveCompileTimeoutMs,
  readContainerMemoryLimitMb,
  chapterHasV3Sessions,
  computeExpectedRenderedCounts,
  verifyRenderedCountsWithTypst,
  readVmHwmKb,
  resolveTypstBinary,
  resolveTemplatePath,
  logger,
};
