/**
 * worker-client.ts — Cliente de Comunicación con Editorial Publisher Worker
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 2) y DocumentRenderPort
 *
 * Despacha solicitudes de compilación al worker container (`/compile` y `/compile-source`).
 * Incluye fallback transparente a ejecución local mediante `typst-compiler` cuando Typst está disponible.
 */

import { StudentChapter } from './student-content-model';
import { compileStudentChapter, compileTypstSource, isTypstAvailable } from './typst-compiler';
import { logger } from '@/lib/logger';

export const EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS = 50000;
export const EDITORIAL_WORKER_MAX_BUDGET_MS = 55000;

export interface WorkerCompileOptions {
  sourceDateEpoch?: number | string;
  timeoutMs?: number;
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
  binaryVersion: string;
  pdfBase64?: string;
  error?: string;
}

export function isRemoteEditorialWorkerConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const url = env.EDITORIAL_WORKER_URL;
  return typeof url === 'string' && url.trim().length > 0;
}

async function postToEditorialWorker(
  pathname: '/compile' | '/compile-source',
  payload: unknown,
  timeoutMs: number
): Promise<WorkerRawPdfJson> {
  const workerUrl = process.env.EDITORIAL_WORKER_URL!.replace(/\/+$/, '');
  const workerSecret = process.env.EDITORIAL_WORKER_SECRET || '';
  const endpoint = `${workerUrl}${pathname}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (workerSecret) {
    headers['x-worker-secret'] = workerSecret;
    headers['Authorization'] = `Bearer ${workerSecret}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Worker retornó status ${response.status}: ${errorText}`);
  }

  const data = (await response.json()) as WorkerRawPdfJson;
  if (!data.success || !data.pdfBase64) {
    throw new Error(data.error || 'Respuesta del worker incompleta (sin pdfBase64)');
  }
  return data;
}

/**
 * Obtiene la versión de plantilla Typst (templateVersion, sha256) que el worker
 * remotamente está ejecutando, vía GET /health. Devuelve null si no hay worker
 * configurado o si /health no responde (timeout 5s).
 */
export async function fetchEditorialWorkerTemplateVersion(timeoutMs = 5000): Promise<string | null> {
  const workerUrl = process.env.EDITORIAL_WORKER_URL;
  if (!workerUrl || workerUrl.trim().length === 0) {
    return null;
  }
  try {
    const healthUrl = `${workerUrl.replace(/\/+$/, '')}/health`;
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { templateVersion?: unknown };
    return typeof data.templateVersion === 'string' && data.templateVersion.length > 0
      ? data.templateVersion
      : null;
  } catch {
    return null;
  }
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
      const data = await postToEditorialWorker(
        '/compile',
        {
          chapter,
          options: { sourceDateEpoch: options.sourceDateEpoch ?? 0 },
        },
        options.timeoutMs ?? EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS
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
        binaryVersion: data.binaryVersion,
        pdfBuffer: Buffer.from(data.pdfBase64!, 'base64'),
        source: 'remote_worker',
      };
    } catch (workerErr) {
      logger.warn('[worker-client] Falló worker remoto, recurriendo a motor local:', {
        error: workerErr instanceof Error ? workerErr.message : String(workerErr),
      });
    }
  }

  logger.info('[worker-client] Ejecutando compilación editorial con typst-compiler local');
  const localResult = await compileStudentChapter(chapter, {
    sourceDateEpoch: options.sourceDateEpoch ?? 0,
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
        options.timeoutMs ?? EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS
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
      const localOk = await isTypstAvailable(options.binaryPath);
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
