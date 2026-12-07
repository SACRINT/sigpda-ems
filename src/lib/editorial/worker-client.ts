/**
 * worker-client.ts — Cliente de Comunicación con Editorial Publisher Worker
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 2) y DocumentRenderPort
 *
 * Despacha solicitudes de compilación al worker container (`/compile` y `/compile-source`).
 * Incluye fallback transparente a ejecución local mediante `typst-compiler` cuando Typst está disponible.
 */

import { StudentChapter } from './student-content-model';
import { compileStudentChapter, compileTypstSource, isTypstAvailable } from './typst-compiler';
import {
  EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
  EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EditorialWorkerCapabilitiesUnavailableError,
} from './semestral-chunker';
import { logger } from '@/lib/logger';

export {
  EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
  EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EditorialWorkerCapabilitiesUnavailableError,
};

export const EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS = 50000;
export const EDITORIAL_WORKER_MAX_BUDGET_MS = 55000;
export const EDITORIAL_WORKER_DEFAULT_MAX_RETRIES = 2;
export const EDITORIAL_WORKER_DEFAULT_RETRY_DELAY_MS = 600;
const EDITORIAL_WORKER_MAX_RETRY_DELAY_MS = 2500;
const EDITORIAL_WORKER_MIN_RETRY_BUDGET_MS = 2500;

export class EditorialWorkerError extends Error {
  readonly statusCode?: number;
  readonly isTimeout: boolean;
  readonly isTransient: boolean;
  readonly attempts: number;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      isTimeout?: boolean;
      isTransient?: boolean;
      attempts?: number;
    } = {},
  ) {
    super(message);
    this.name = 'EditorialWorkerError';
    this.statusCode = options.statusCode;
    this.isTimeout = Boolean(options.isTimeout);
    this.isTransient = Boolean(options.isTransient);
    this.attempts = options.attempts ?? 1;
  }
}

export interface WorkerCompileOptions {
  sourceDateEpoch?: number | string;
  timeoutMs?: number;
  /** Reintentos ante fallos transitorios del worker (502/503/504 o red). Default: 2 (máx 3 intentos). */
  maxRetries?: number;
  /** Espera base entre reintentos en ms (backoff exponencial acotado). Default: 600ms. */
  retryDelayMs?: number;
  /** Permite fallback a `typst` local en desarrollo cuando existe el binario. Default: true. */
  allowLocalFallback?: boolean;
  /**
   * Activa la verificación no-tautológica mediante `typst eval/query` en el worker.
   * Default: false en producción (compila una sola vez y calcula conteos deterministas desde el modelo).
   */
  verifyRenderedQueries?: boolean;
}

export interface EditorialWorkerCapabilities {
  /** True cuando GET /health respondió HTTP 200 con JSON válido. */
  reachable: boolean;
  templateVersion: string | null;
  memoryLimitMb: number | null;
  typstVersion: string | null;
  compileTimeoutMs: number | null;
  /**
   * `true` si el worker anunció `chunkRender`, `false` si respondió 200 sin anunciarlo (worker viejo),
   * `null` si `/health` no pudo consultarse (timeout, cold start o error de red).
   */
  supportsChunkRender: boolean | null;
}

export interface FetchWorkerCapabilitiesOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface TypstSourceCompileOptions extends WorkerCompileOptions {
  binaryPath?: string;
}

export interface WorkerCompileResponse {
  success: boolean;
  sha256: string;
  pageCount: number;
  durationMs: number;
  typstPeakMemoryMb: number | null;
  nodeHeapDeltaMb: number;
  renderedSessionCount: number;
  renderedProductoIntegradorCount: number;
  renderedAplicacionResueltaCount?: number;
  countsSource?: 'typst_query' | 'deterministic_input';
  binaryVersion: string;
  pdfBuffer: Buffer;
  source: 'remote_worker' | 'local_fallback';
}

export interface TypstSourceCompileResponse {
  success: boolean;
  sha256: string;
  pageCount: number;
  durationMs: number;
  typstPeakMemoryMb: number | null;
  nodeHeapDeltaMb: number;
  binaryVersion: string;
  pdfBuffer: Buffer;
  source: 'remote_worker' | 'local_fallback';
}

interface WorkerRawPdfJson {
  success?: boolean;
  sha256: string;
  pageCount: number;
  durationMs: number;
  typstPeakMemoryMb?: unknown;
  nodeHeapDeltaMb: number;
  renderedSessionCount?: number;
  renderedProductoIntegradorCount?: number;
  renderedAplicacionResueltaCount?: number;
  countsSource?: 'typst_query' | 'deterministic_input';
  binaryVersion: string;
  pdfBase64?: string;
  error?: string;
}

export function isRemoteEditorialWorkerConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const url = env.EDITORIAL_WORKER_URL;
  return typeof url === 'string' && url.trim().length > 0;
}

function isRetryableWorkerHttpStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 429;
}

function isNonTransientClientWorkerError(err: unknown): boolean {
  return (
    err instanceof EditorialWorkerError &&
    !err.isTransient &&
    typeof err.statusCode === 'number' &&
    (err.statusCode === 400 ||
      err.statusCode === 401 ||
      err.statusCode === 403 ||
      err.statusCode === 422)
  );
}

function isTimeoutLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /timeout|timed?\s*out|aborted/i.test(err.message);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postToEditorialWorker(
  pathname: '/compile' | '/compile-source',
  payload: unknown,
  options: {
    timeoutMs: number;
    maxRetries?: number;
    retryDelayMs?: number;
  },
): Promise<WorkerRawPdfJson> {
  const workerUrl = process.env.EDITORIAL_WORKER_URL!.replace(/\/+$/, '');
  const workerSecret = process.env.EDITORIAL_WORKER_SECRET || '';
  const endpoint = `${workerUrl}${pathname}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (workerSecret) {
    headers['x-worker-secret'] = workerSecret;
    headers['Authorization'] = `Bearer ${workerSecret}`;
  }

  const totalTimeoutMs = Math.max(100, options.timeoutMs);
  const maxRetries = Math.max(0, options.maxRetries ?? EDITORIAL_WORKER_DEFAULT_MAX_RETRIES);
  const baseRetryDelayMs = Math.max(0, options.retryDelayMs ?? EDITORIAL_WORKER_DEFAULT_RETRY_DELAY_MS);
  const deadline = Date.now() + totalTimeoutMs;
  const serializedBody = JSON.stringify(payload);

  let lastError: EditorialWorkerError | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw (
        lastError ??
        new EditorialWorkerError(
          `Presupuesto de tiempo agotado (${totalTimeoutMs}ms) comunicando con ${pathname}`,
          { statusCode: 504, isTimeout: true, isTransient: true, attempts: attempt + 1 },
        )
      );
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(remainingMs),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        const transient = isRetryableWorkerHttpStatus(response.status);
        const isTimeout = response.status === 504;
        const httpErr = new EditorialWorkerError(
          `Worker retornó status ${response.status}: ${errorText || response.statusText}`,
          {
            statusCode: response.status,
            isTimeout,
            isTransient: transient,
            attempts: attempt + 1,
          },
        );
        if (!transient || attempt >= maxRetries) {
          throw httpErr;
        }
        lastError = httpErr;
      } else {
        const data = (await response.json()) as WorkerRawPdfJson;
        if (!data.success || !data.pdfBase64) {
          throw new EditorialWorkerError(
            data.error || 'Respuesta del worker incompleta (sin pdfBase64)',
            { statusCode: 502, isTimeout: false, isTransient: false, attempts: attempt + 1 },
          );
        }
        return data;
      }
    } catch (err) {
      if (err instanceof EditorialWorkerError && !err.isTransient) {
        throw err;
      }
      const timedOut = err instanceof EditorialWorkerError ? err.isTimeout : isTimeoutLikeError(err);
      const workerErr =
        err instanceof EditorialWorkerError
          ? err
          : new EditorialWorkerError(
              err instanceof Error ? err.message : String(err),
              {
                statusCode: timedOut ? 504 : 502,
                isTimeout: timedOut,
                isTransient: !timedOut,
                attempts: attempt + 1,
              },
            );

      // Si el timeout global ya se agotó o no quedan reintentos, abortar de inmediato
      if (timedOut || attempt >= maxRetries) {
        throw workerErr;
      }
      lastError = workerErr;
    }

    const remainingBeforeWait = deadline - Date.now();
    const backoffMs = Math.min(
      EDITORIAL_WORKER_MAX_RETRY_DELAY_MS,
      baseRetryDelayMs * Math.pow(2, attempt),
    );
    const minNeededAfterWait = Math.min(EDITORIAL_WORKER_MIN_RETRY_BUDGET_MS, Math.floor(totalTimeoutMs * 0.25));
    if (remainingBeforeWait - backoffMs <= minNeededAfterWait) {
      throw lastError;
    }

    logger.warn(`[worker-client] Error transitorio en ${pathname} (intento ${attempt + 1}/${maxRetries + 1}); reintentando en ${backoffMs}ms:`, {
      statusCode: lastError.statusCode,
      error: lastError.message,
    });
    if (backoffMs > 0) {
      await sleepMs(backoffMs);
    }
  }

  throw (
    lastError ??
    new EditorialWorkerError(`Fallo comunicando con worker editorial en ${pathname}`, {
      statusCode: 502,
      isTimeout: false,
      isTransient: true,
      attempts: maxRetries + 1,
    })
  );
}

/**
 * Consulta GET /health del worker editorial remoto para obtener versión de plantilla,
 * límite real de memoria del contenedor (`memoryLimitMb`), versión de Typst y timeout configurado.
 */
export async function fetchEditorialWorkerCapabilities(
  options: number | FetchWorkerCapabilitiesOptions = 5000,
): Promise<EditorialWorkerCapabilities> {
  const timeoutMs = typeof options === 'number' ? options : (options.timeoutMs ?? 5000);
  const maxRetries = typeof options === 'number' ? 1 : Math.max(0, options.maxRetries ?? 1);
  const retryDelayMs = typeof options === 'number' ? 500 : Math.max(0, options.retryDelayMs ?? 1000);

  const unreachable: EditorialWorkerCapabilities = {
    reachable: false,
    templateVersion: null,
    memoryLimitMb: null,
    typstVersion: null,
    compileTimeoutMs: null,
    supportsChunkRender: null,
  };
  const workerUrl = process.env.EDITORIAL_WORKER_URL;
  if (!workerUrl || workerUrl.trim().length === 0) {
    return unreachable;
  }

  const healthUrl = `${workerUrl.replace(/\/+$/, '')}/health`;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const data = (await response.json()) as {
          templateVersion?: unknown;
          memoryLimitMb?: unknown;
          typstVersion?: unknown;
          compileTimeoutMs?: unknown;
          supportsChunkRender?: unknown;
          capabilities?: { chunkRender?: unknown };
        };
        return {
          reachable: true,
          templateVersion:
            typeof data.templateVersion === 'string' && data.templateVersion.length > 0
              ? data.templateVersion
              : null,
          memoryLimitMb:
            typeof data.memoryLimitMb === 'number' && Number.isFinite(data.memoryLimitMb) && data.memoryLimitMb > 0
              ? Math.round(data.memoryLimitMb)
              : null,
          typstVersion:
            typeof data.typstVersion === 'string' && data.typstVersion.length > 0
              ? data.typstVersion
              : null,
          compileTimeoutMs:
            typeof data.compileTimeoutMs === 'number' && Number.isFinite(data.compileTimeoutMs) && data.compileTimeoutMs > 0
              ? Math.round(data.compileTimeoutMs)
              : null,
          supportsChunkRender:
            data.supportsChunkRender === true || data.capabilities?.chunkRender === true,
        };
      }
      // Errores 4xx no transitorios en /health no necesitan reintento
      if (response.status >= 400 && response.status < 500) {
        return unreachable;
      }
    } catch {
      // Reintentar en fallos transitorios / cold start
    }
    if (attempt < maxRetries && retryDelayMs > 0) {
      await sleepMs(retryDelayMs * (attempt + 1));
    }
  }
  return unreachable;
}

/**
 * Obtiene la versión de plantilla Typst (templateVersion, sha256) que el worker
 * remotamente está ejecutando, vía GET /health. Devuelve null si no hay worker
 * configurado o si /health no responde (timeout 5s).
 */
export async function fetchEditorialWorkerTemplateVersion(timeoutMs = 5000): Promise<string | null> {
  const caps = await fetchEditorialWorkerCapabilities(timeoutMs);
  return caps.templateVersion;
}

/**
 * Despacha la compilación de un capítulo escolar al worker de Typst o al motor local.
 */
export async function dispatchToEditorialWorker(
  chapter: StudentChapter,
  options: WorkerCompileOptions = {}
): Promise<WorkerCompileResponse> {
  if (isRemoteEditorialWorkerConfigured()) {
    try {
      logger.info(`[worker-client] Despachando capítulo a worker remoto: ${process.env.EDITORIAL_WORKER_URL}`);
      const effectiveTimeoutMs = options.timeoutMs ?? EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS;
      const data = await postToEditorialWorker(
        '/compile',
        {
          chapter,
          options: {
            sourceDateEpoch: options.sourceDateEpoch ?? 0,
            timeoutMs: effectiveTimeoutMs,
            ...(typeof options.verifyRenderedQueries === 'boolean'
              ? { verifyRenderedQueries: options.verifyRenderedQueries }
              : {}),
          },
        },
        {
          timeoutMs: effectiveTimeoutMs,
          maxRetries: options.maxRetries,
          retryDelayMs: options.retryDelayMs,
        },
      );

      return {
        success: true,
        sha256: data.sha256,
        pageCount: data.pageCount,
        durationMs: data.durationMs,
        typstPeakMemoryMb: typeof data.typstPeakMemoryMb === 'number' ? data.typstPeakMemoryMb : null,
        nodeHeapDeltaMb: data.nodeHeapDeltaMb,
        renderedSessionCount: data.renderedSessionCount ?? chapter.sesiones.length,
        renderedProductoIntegradorCount: data.renderedProductoIntegradorCount ?? 0,
        ...(typeof data.renderedAplicacionResueltaCount === 'number'
          ? { renderedAplicacionResueltaCount: data.renderedAplicacionResueltaCount }
          : {}),
        ...(data.countsSource ? { countsSource: data.countsSource } : {}),
        binaryVersion: data.binaryVersion,
        pdfBuffer: Buffer.from(data.pdfBase64!, 'base64'),
        source: 'remote_worker',
      };
    } catch (workerErr) {
      if (isNonTransientClientWorkerError(workerErr)) {
        throw workerErr;
      }
      const allowLocal = options.allowLocalFallback !== false;
      const localOk = allowLocal ? await isTypstAvailable() : false;
      if (!localOk) {
        throw workerErr;
      }
      logger.warn('[worker-client] Falló worker remoto, recurriendo a motor local:', {
        error: workerErr instanceof Error ? workerErr.message : String(workerErr),
      });
    }
  }

  logger.info('[worker-client] Ejecutando compilación editorial con typst-compiler local');
  const localResult = await compileStudentChapter(chapter, {
    sourceDateEpoch: options.sourceDateEpoch ?? 0,
    verifyRenderedQueries: options.verifyRenderedQueries,
  });

  return {
    success: localResult.success,
    sha256: localResult.sha256,
    pageCount: localResult.pageCount,
    durationMs: localResult.durationMs,
    typstPeakMemoryMb: null,
    nodeHeapDeltaMb: localResult.nodeHeapDeltaMb,
    renderedSessionCount: localResult.renderedSessionCount ?? chapter.sesiones.length,
    renderedProductoIntegradorCount: localResult.renderedProductoIntegradorCount ?? 0,
    ...(typeof localResult.renderedAplicacionResueltaCount === 'number'
      ? { renderedAplicacionResueltaCount: localResult.renderedAplicacionResueltaCount }
      : {}),
    ...(localResult.countsSource ? { countsSource: localResult.countsSource } : {}),
    binaryVersion: localResult.binaryVersion,
    pdfBuffer: localResult.pdfBuffer,
    source: 'local_fallback',
  };
}

/**
 * Despacha un fuente Typst autocontenido (`/compile-source`) al worker remoto cuando
 * `EDITORIAL_WORKER_URL` está definido, o compila localmente con `compileTypstSource`.
 */
export async function dispatchTypstSourceToWorker(
  typstSource: string,
  options: TypstSourceCompileOptions = {}
): Promise<TypstSourceCompileResponse> {
  if (isRemoteEditorialWorkerConfigured()) {
    try {
      logger.info('[worker-client] Despachando fuente Typst a /compile-source remoto');
      const data = await postToEditorialWorker(
        '/compile-source',
        {
          typstSource,
          options: { sourceDateEpoch: options.sourceDateEpoch ?? 0 },
        },
        {
          timeoutMs: options.timeoutMs ?? EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS,
          maxRetries: options.maxRetries,
          retryDelayMs: options.retryDelayMs,
        },
      );
      return {
        success: true,
        sha256: data.sha256,
        pageCount: data.pageCount,
        durationMs: data.durationMs,
        typstPeakMemoryMb: typeof data.typstPeakMemoryMb === 'number' ? data.typstPeakMemoryMb : null,
        nodeHeapDeltaMb: data.nodeHeapDeltaMb,
        binaryVersion: data.binaryVersion,
        pdfBuffer: Buffer.from(data.pdfBase64!, 'base64'),
        source: 'remote_worker',
      };
    } catch (workerErr) {
      if (isNonTransientClientWorkerError(workerErr)) {
        throw workerErr;
      }
      const allowLocal = options.allowLocalFallback !== false;
      const localOk = allowLocal ? await isTypstAvailable(options.binaryPath) : false;
      if (!localOk) {
        throw workerErr;
      }
      logger.warn('[worker-client] Falló /compile-source remoto; compilando localmente:', {
        error: workerErr instanceof Error ? workerErr.message : String(workerErr),
      });
    }
  }

  const localResult = await compileTypstSource(typstSource, undefined, {
    binaryPath: options.binaryPath,
    sourceDateEpoch: options.sourceDateEpoch ?? 0,
  });
  return {
    success: localResult.success,
    sha256: localResult.sha256,
    pageCount: localResult.pageCount,
    durationMs: localResult.durationMs,
    typstPeakMemoryMb: null,
    nodeHeapDeltaMb: localResult.nodeHeapDeltaMb,
    binaryVersion: localResult.binaryVersion,
    pdfBuffer: localResult.pdfBuffer,
    source: 'local_fallback',
  };
}
