/**
 * semestral-chunker.ts — Compilación Semestral por Bloques (<= 512 MB RAM) + Modo Automático
 * SIGPDA-EMS · Motor Editorial Unificado (Typst 0.15.1)
 *
 * Resuelve la restricción de RAM/CPU de instancias gratuitas (ej. Render Free 512 MB / 0.1 vCPU)
 * sin sacrificar rendimiento cuando la plataforma migre a hosting de paga (>= 2 GB RAM):
 *
 * - `EDITORIAL_SEMESTRAL_COMPILE_MODE=auto` (default):
 *   Consulta `memoryLimitMb` del worker (`/health`). Si `< 1200 MB` o desconocido, divide el
 *   compendio semestral en bloques (`<= 24` sesiones, pico ~285-291 MB RAM c/u) con paginación
 *   corrida continua, portada única, mapa semestral completo y fusión PDF vía `pdf-lib`
 *   conservando `Producer: Typst ...`. Cuando el host tenga `>= 1200 MB` (ej. VPS 4 GB,
 *   Fly 2 GB o Render Standard 2 GB), conmuta automáticamente a compilación de una sola pasada
 *   sin reconstruir código ni cambiar variables de entorno.
 * - `EDITORIAL_SEMESTRAL_COMPILE_MODE=chunked`: fuerza siempre compilación por bloques.
 * - `EDITORIAL_SEMESTRAL_COMPILE_MODE=single`: fuerza siempre compilación de una sola pasada.
 */

import * as crypto from 'crypto';
import * as os from 'os';
import { PDFDocument } from 'pdf-lib';
import { logger } from '@/lib/logger';
import type { StudentChapter } from './student-content-model';

export const EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB = 1200;
export const EDITORIAL_SEMESTRAL_DEFAULT_CHUNK_SIZE = 24;
/** Presupuesto de tiempo para `/api/pdf/libro-bloque/[id]` (`maxDuration = 120`, deja holgura para /health + auth + Blob). */
export const EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS = 80000;
/** Presupuesto de tiempo para `/api/pdf/libro-semestral/[id]` (`maxDuration = 300`, cubre /health <= 27s + 3 chunks v3). */
export const EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS = 240000;
/** Presupuesto acotado para semestral dentro de `/api/pdf/extra/bulk` (`maxDuration = 300`, corre en paralelo con extras). */
export const EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS = 180000;
const EDITORIAL_SEMESTRAL_MIN_CHUNK_SIZE = 8;
const EDITORIAL_SEMESTRAL_MAX_CHUNK_SIZE = 36;

export type SemestralCompileModeSetting = 'auto' | 'chunked' | 'single';
export type ResolvedSemestralCompileMode = 'chunked' | 'single';

export class EditorialWorkerCapabilitiesUnavailableError extends Error {
  readonly code = 'WORKER_CAPABILITIES_UNAVAILABLE' as const;
  readonly statusCode = 503 as const;
  readonly retryAfterSeconds = 10 as const;

  constructor(message?: string) {
    super(
      message ||
        'WORKER_CAPABILITIES_UNAVAILABLE: No se pudo consultar /health del worker editorial remoto para verificar memoria y soporte de compilación por bloques. Intenta de nuevo en unos segundos.',
    );
    this.name = 'EditorialWorkerCapabilitiesUnavailableError';
  }
}

export interface SemestralCompileModeResolution {
  mode: ResolvedSemestralCompileMode;
  setting: SemestralCompileModeSetting;
  reason: string;
  maxSessionsPerChunk: number;
  minSinglePassRamMb: number;
  effectiveMemoryLimitMb: number | null;
  /**
   * True cuando no se pudo consultar `/health` de un worker remoto para un compendio
   * multi-bloque (> maxSessionsPerChunk o chunked forzado). El llamador DEBE devolver
   * 503 WORKER_CAPABILITIES_UNAVAILABLE en lugar de degradar silenciosamente a single (riesgo OOM).
   */
  capabilitiesUnavailable?: boolean;
}

/**
 * Certifica de forma estricta que un registro cacheado en `editorial_books` pasó realmente por
 * verificación no-tautológica de Typst (`countsSource === 'typst_query'` Y `v3Verified === true`)
 * para libros bajo contrato `v3`. Rechaza `countsSource: undefined` o `'deterministic_input'`.
 */
export function isCachedEditorialRecordV3Verified(
  metadata: Record<string, unknown> | null | undefined,
  expectedAplicacionResueltaCount: number,
): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.countsSource !== 'typst_query') return false;
  if (metadata.v3Verified !== true) return false;
  const rendered = Number(metadata.renderedAplicacionResueltaCount);
  return Number.isFinite(rendered) && rendered >= Math.max(1, expectedAplicacionResueltaCount);
}

export interface ChunkSessionRange {
  startIndex: number;
  endIndex: number;
}

export function parseSemestralCompileModeSetting(raw?: string | null): SemestralCompileModeSetting {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'chunked' || normalized === 'single' || normalized === 'auto') {
    return normalized;
  }
  return 'auto';
}

function parsePositiveIntInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

/**
 * Decide automáticamente entre compilación de una pasada (`single`) y compilación por bloques
 * (`chunked`) con base en el alcance, número de sesiones, variable de entorno y RAM real del worker.
 */
export function resolveSemestralCompileMode(params: {
  isSingleBlock: boolean;
  sessionCount: number;
  workerMemoryLimitMb: number | null;
  isRemoteWorker: boolean;
  /**
   * True cuando GET /health del worker remoto respondió HTTP 200; false si falló o expiró.
   * Distingue "worker viejo sin chunkRender" de "worker inaccesible / cold start".
   */
  workerHealthReachable?: boolean;
  /**
   * Indica si el worker remoto anunció soporte de `chunkRender` en `/health`.
   * - `true`: soporta chunkRender.
   * - `false`: worker viejo respondió 200 sin chunkRender -> no enviar chunks (anti deploy-skew).
   * - `null`: `/health` no pudo consultarse -> no degradar silenciosamente a single 72s.
   */
  workerSupportsChunkRender?: boolean | null;
  localTotalMemoryMb?: number;
  env?: Record<string, string | undefined>;
}): SemestralCompileModeResolution {
  const env = params.env ?? process.env;
  const setting = parseSemestralCompileModeSetting(env.EDITORIAL_SEMESTRAL_COMPILE_MODE);
  const minSinglePassRamMb = parsePositiveIntInRange(
    env.EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB,
    EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB,
    512,
    65536,
  );
  const maxSessionsPerChunk = parsePositiveIntInRange(
    env.EDITORIAL_SEMESTRAL_CHUNK_MAX_SESSIONS,
    EDITORIAL_SEMESTRAL_DEFAULT_CHUNK_SIZE,
    EDITORIAL_SEMESTRAL_MIN_CHUNK_SIZE,
    EDITORIAL_SEMESTRAL_MAX_CHUNK_SIZE,
  );

  const effectiveMemoryLimitMb = params.isRemoteWorker
    ? params.workerMemoryLimitMb
    : (params.localTotalMemoryMb ?? Math.round(os.totalmem() / (1024 * 1024)));

  if (params.isSingleBlock) {
    return {
      mode: 'single',
      setting,
      reason: 'single_block_scope',
      maxSessionsPerChunk,
      minSinglePassRamMb,
      effectiveMemoryLimitMb,
      capabilitiesUnavailable: false,
    };
  }

  // Override explícito `single` (operador asume que el host tiene RAM suficiente)
  if (setting === 'single') {
    return {
      mode: 'single',
      setting,
      reason: 'env_forced_single',
      maxSessionsPerChunk,
      minSinglePassRamMb,
      effectiveMemoryLimitMb,
      capabilitiesUnavailable: false,
    };
  }

  const needsRemoteCapabilityCheck =
    params.isRemoteWorker && (setting === 'chunked' || params.sessionCount > maxSessionsPerChunk);

  if (needsRemoteCapabilityCheck) {
    // Caso 1: /health no pudo consultarse (cold start / error transitorio) -> 503 explícito, NO single silencioso
    if (params.workerHealthReachable === false || params.workerSupportsChunkRender === null) {
      return {
        mode: 'single',
        setting,
        reason: 'worker_health_unreachable',
        maxSessionsPerChunk,
        minSinglePassRamMb,
        effectiveMemoryLimitMb,
        capabilitiesUnavailable: true,
      };
    }

    // Caso 2: /health respondió 200 pero el worker es viejo (sin supportsChunkRender) -> anti deploy-skew
    if (params.workerSupportsChunkRender === false) {
      return {
        mode: 'single',
        setting,
        reason: 'worker_missing_chunk_render_capability',
        maxSessionsPerChunk,
        minSinglePassRamMb,
        effectiveMemoryLimitMb,
        capabilitiesUnavailable: false,
      };
    }
  }

  // Override explícito `chunked` respetado estrictamente (incluso con <= 24 sesiones)
  if (setting === 'chunked') {
    return {
      mode: 'chunked',
      setting,
      reason: 'env_forced_chunked',
      maxSessionsPerChunk,
      minSinglePassRamMb,
      effectiveMemoryLimitMb,
      capabilitiesUnavailable: false,
    };
  }

  if (params.sessionCount <= maxSessionsPerChunk) {
    return {
      mode: 'single',
      setting,
      reason: 'within_single_chunk_threshold',
      maxSessionsPerChunk,
      minSinglePassRamMb,
      effectiveMemoryLimitMb,
      capabilitiesUnavailable: false,
    };
  }

  // Modo `auto`: fail-safe a `chunked` cuando la RAM del worker es < 1200 MB o desconocida
  if (effectiveMemoryLimitMb !== null && effectiveMemoryLimitMb >= minSinglePassRamMb) {
    return {
      mode: 'single',
      setting,
      reason: `auto_ram_sufficient:${effectiveMemoryLimitMb}MB>=${minSinglePassRamMb}MB`,
      maxSessionsPerChunk,
      minSinglePassRamMb,
      effectiveMemoryLimitMb,
      capabilitiesUnavailable: false,
    };
  }

  return {
    mode: 'chunked',
    setting,
    reason:
      effectiveMemoryLimitMb === null
        ? 'auto_ram_unknown_failsafe_chunked'
        : `auto_ram_constrained:${effectiveMemoryLimitMb}MB<${minSinglePassRamMb}MB`,
    maxSessionsPerChunk,
    minSinglePassRamMb,
    effectiveMemoryLimitMb,
    capabilitiesUnavailable: false,
  };
}

/**
 * Calcula los rangos contiguos de sesiones para compilación por bloques respetando
 * fronteras naturales de bloque (`afterSession` de proyectos/evaluaciones y `firstSession`
 * de mapas de proyecto) y subdividiendo cualquier segmento que exceda `maxSessionsPerChunk`.
 */
export function computeChunkSessionRanges(
  chapter: StudentChapter,
  maxSessionsPerChunk = EDITORIAL_SEMESTRAL_DEFAULT_CHUNK_SIZE,
  options: { splitOnBlockBoundariesWhenSmall?: boolean } = {},
): ChunkSessionRange[] {
  const total = chapter.sesiones.length;
  const safeMax = Math.max(1, Math.floor(maxSessionsPerChunk));
  if (total === 0) return [];
  if (total <= safeMax && !options.splitOnBlockBoundariesWhenSmall) {
    return [{ startIndex: 0, endIndex: total }];
  }

  const sessionNumberToIndex = new Map<number, number>();
  chapter.sesiones.forEach((s, idx) => {
    sessionNumberToIndex.set(s.numero, idx);
  });

  const boundarySet = new Set<number>();
  for (const proj of chapter.projectSections ?? []) {
    if (typeof proj.afterSession === 'number') {
      const idx = sessionNumberToIndex.get(proj.afterSession);
      if (idx !== undefined && idx + 1 > 0 && idx + 1 < total) {
        boundarySet.add(idx + 1);
      }
    }
  }
  for (const ev of chapter.evaluationSections ?? []) {
    if (typeof ev.afterSession === 'number') {
      const idx = sessionNumberToIndex.get(ev.afterSession);
      if (idx !== undefined && idx + 1 > 0 && idx + 1 < total) {
        boundarySet.add(idx + 1);
      }
    }
  }
  for (const pm of chapter.projectMaps ?? []) {
    const idx = sessionNumberToIndex.get(pm.firstSession);
    if (idx !== undefined && idx > 0 && idx < total) {
      boundarySet.add(idx);
    }
  }

  const orderedBoundaries = [0, ...Array.from(boundarySet).sort((a, b) => a - b), total];
  const ranges: ChunkSessionRange[] = [];

  for (let i = 0; i < orderedBoundaries.length - 1; i++) {
    let segStart = orderedBoundaries[i]!;
    const segEnd = orderedBoundaries[i + 1]!;
    while (segStart < segEnd) {
      const nextEnd = Math.min(segStart + safeMax, segEnd);
      ranges.push({ startIndex: segStart, endIndex: nextEnd });
      segStart = nextEnd;
    }
  }

  return ranges;
}

/**
 * Construye un sub-capítulo autocontenido para compilar un bloque del compendio semestral,
 * preservando portada y mapa completo de sesiones solo en el primer chunk, secciones finales/colofón
 * solo en el último chunk y paginación corrida continua vía `chunkRender.startPageNumber`.
 */
export function buildChunkChapter(
  fullChapter: StudentChapter,
  params: {
    startIndex: number;
    endIndex: number;
    chunkIndex: number;
    totalChunks: number;
    startPageNumber: number;
  },
): StudentChapter {
  const chunkSessions = fullChapter.sesiones.slice(params.startIndex, params.endIndex);
  if (chunkSessions.length === 0) {
    throw new Error(
      `Rango de chunk vacío [${params.startIndex}, ${params.endIndex}) en chunk ${params.chunkIndex}/${params.totalChunks}`,
    );
  }

  const sessionNums = new Set(chunkSessions.map((s) => s.numero));
  const isFirst = params.chunkIndex === 0;
  const isLast = params.chunkIndex === params.totalChunks - 1;

  const missions = fullChapter.missions?.filter((m) => sessionNums.has(m.startSession));
  const projectMaps = fullChapter.projectMaps?.filter((pm) => sessionNums.has(pm.firstSession));
  const projectSections = fullChapter.projectSections?.filter((proj) =>
    typeof proj.afterSession === 'number' ? sessionNums.has(proj.afterSession) : isLast,
  );
  const evaluationSections = fullChapter.evaluationSections?.filter((ev) =>
    typeof ev.afterSession === 'number' ? sessionNums.has(ev.afterSession) : isLast,
  );

  return {
    uac: fullChapter.uac,
    bloque: fullChapter.bloque,
    semestre: fullChapter.semestre,
    cicloEscolar: fullChapter.cicloEscolar,
    plantel: fullChapter.plantel,
    cct: fullChapter.cct,
    zonaEscolar: fullChapter.zonaEscolar,
    ...(fullChapter.subsecretaria ? { subsecretaria: fullChapter.subsecretaria } : {}),
    ...(fullChapter.editorialSubtitle ? { editorialSubtitle: fullChapter.editorialSubtitle } : {}),
    ...(fullChapter.disciplinaUi ? { disciplinaUi: fullChapter.disciplinaUi } : {}),
    ...(isFirst && fullChapter.coverScene ? { coverScene: fullChapter.coverScene } : {}),
    ...(missions && missions.length > 0 ? { missions } : {}),
    ...(projectMaps && projectMaps.length > 0 ? { projectMaps } : {}),
    ...(projectSections && projectSections.length > 0 ? { projectSections } : {}),
    ...(evaluationSections && evaluationSections.length > 0 ? { evaluationSections } : {}),
    ...(fullChapter.printEdition ? { printEdition: fullChapter.printEdition } : {}),
    chunkRender: {
      includeCover: isFirst,
      includeFrontmatter: isFirst,
      includeTrailingSections: isLast,
      startPageNumber: params.startPageNumber,
      startSessionNumber: chunkSessions[0]!.numero,
      ...(isFirst
        ? {
            frontmatterSessions: fullChapter.sesiones.map((s) => ({
              numero: s.numero,
              titulo: s.titulo,
              objetivo: s.objetivo,
            })),
          }
        : {}),
      chunkIndex: params.chunkIndex,
      totalChunks: params.totalChunks,
    },
    sesiones: chunkSessions,
  };
}

function formatTypstProducerLabel(binaryVersion?: string): string {
  const raw = (binaryVersion ?? '').trim();
  if (!raw || !/typst/i.test(raw)) {
    return 'Typst 0.15.1 (SIGPDA-EMS Editorial)';
  }
  const normalized = raw.replace(/^typst\b/i, 'Typst');
  return `${normalized} (SIGPDA-EMS Editorial)`;
}

/**
 * Une los buffers PDF compilados por bloque en un único PDF continuo preservando
 * metadatos deterministas y el Producer oficial de Typst.
 */
export async function mergeChunkPdfBuffers(
  chunkBuffers: Buffer[],
  metadata: {
    binaryVersion?: string;
    title: string;
    author?: string;
  },
): Promise<{
  pdfBuffer: Buffer;
  pageCount: number;
  sha256: string;
}> {
  if (chunkBuffers.length === 0) {
    throw new Error('No se recibieron buffers PDF de chunks para fusionar');
  }

  // updateMetadata: false evita que pdf-lib sobrescriba /Producer con "pdf-lib (...)" y preserva determinismo
  const merged = await PDFDocument.create({ updateMetadata: false });
  for (const buf of chunkBuffers) {
    const src = await PDFDocument.load(buf);
    const copiedPages = await merged.copyPages(src, src.getPageIndices());
    for (const page of copiedPages) {
      merged.addPage(page);
    }
  }

  const producerLabel = formatTypstProducerLabel(metadata.binaryVersion);
  const creatorLabel = (metadata.binaryVersion ?? 'Typst 0.15.1').trim().replace(/^typst\b/i, 'Typst');
  merged.setProducer(producerLabel);
  merged.setCreator(creatorLabel);
  merged.setTitle(metadata.title);
  merged.setAuthor(metadata.author || 'SIGPDA-EMS · SEP Puebla · DBEPA');
  merged.setCreationDate(new Date(0));
  merged.setModificationDate(new Date(0));

  const mergedBytes = await merged.save();
  const pdfBuffer = Buffer.from(mergedBytes);
  const pageCount = merged.getPageCount();
  const sha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');

  return { pdfBuffer, pageCount, sha256 };
}

export interface ChunkableCompileResult {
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

/**
 * Ejecuta la compilación de un capítulo editorial en modo `single` o `chunked` (secuencial por
 * bloques <= 24 sesiones con paginación corrida continua y fusión PDF vía `pdf-lib`),
 * compartida por `unified-editorial-compiler.ts` y `POST /api/pdf/libro-editorial/[id]`.
 */
export async function compileChapterWithOptionalChunking(params: {
  chapter: StudentChapter;
  compileModeResolution: SemestralCompileModeResolution;
  timeoutMs: number;
  verifyRenderedQueries: boolean;
  dispatch: (
    chapter: StudentChapter,
    options: {
      timeoutMs: number;
      sourceDateEpoch: number;
      verifyRenderedQueries?: boolean;
    },
  ) => Promise<ChunkableCompileResult>;
  createTimeoutError: (message: string) => Error;
  logContext?: { planningId: string; scopeKey: string };
}): Promise<{ workerResponse: ChunkableCompileResult; chunkCount: number }> {
  const {
    chapter,
    compileModeResolution,
    timeoutMs,
    verifyRenderedQueries,
    dispatch,
    createTimeoutError,
    logContext,
  } = params;

  if (compileModeResolution.mode !== 'chunked') {
    const workerResponse = await dispatch(chapter, {
      timeoutMs,
      sourceDateEpoch: 0,
      ...(verifyRenderedQueries ? { verifyRenderedQueries: true } : {}),
    });
    return { workerResponse, chunkCount: 1 };
  }

  const chunkRanges = computeChunkSessionRanges(
    chapter,
    compileModeResolution.maxSessionsPerChunk,
    { splitOnBlockBoundariesWhenSmall: compileModeResolution.setting === 'chunked' },
  );
  const chunkCount = chunkRanges.length;
  const chunkBuffers: Buffer[] = [];
  const chunkDeadline = Date.now() + timeoutMs;
  let currentPageNumber = 1;
  let totalCompileDurationMs = 0;
  let maxTypstPeakMemoryMb: number | null = null;
  let totalNodeHeapDeltaMb = 0;
  let totalRenderedSessions = 0;
  let totalRenderedProductos = 0;
  let totalRenderedAplicaciones = 0;
  let allChunksTypstVerified = true;
  let anyChunkDeterministic = false;
  let lastBinaryVersion = 'typst 0.15.1';
  let lastSource: 'remote_worker' | 'local_fallback' = 'remote_worker';

  logger.info('[editorial-chunker] Iniciando compilación semestral por bloques (chunked):', {
    planningId: logContext?.planningId ?? null,
    scopeKey: logContext?.scopeKey ?? null,
    sessions: chapter.sesiones.length,
    chunkCount,
    reason: compileModeResolution.reason,
    workerMemoryLimitMb: compileModeResolution.effectiveMemoryLimitMb,
    timeoutMs,
    verifyRenderedQueries,
  });

  for (let chunkIdx = 0; chunkIdx < chunkRanges.length; chunkIdx++) {
    const range = chunkRanges[chunkIdx]!;
    const remainingMs = chunkDeadline - Date.now();
    if (remainingMs < 5000) {
      throw createTimeoutError(
        `Presupuesto de tiempo agotado (${timeoutMs}ms) antes de compilar bloque ${chunkIdx + 1}/${chunkRanges.length}`,
      );
    }

    const chunkChapter = buildChunkChapter(chapter, {
      startIndex: range.startIndex,
      endIndex: range.endIndex,
      chunkIndex: chunkIdx,
      totalChunks: chunkRanges.length,
      startPageNumber: currentPageNumber,
    });

    const chunkRes = await dispatch(chunkChapter, {
      timeoutMs: remainingMs,
      sourceDateEpoch: 0,
      ...(verifyRenderedQueries ? { verifyRenderedQueries: true } : {}),
    });

    if (
      !chunkRes.success ||
      !chunkRes.pdfBuffer ||
      chunkRes.pdfBuffer.length < 100 ||
      !chunkRes.pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
    ) {
      throw new Error(
        `Buffer PDF inválido devuelto por el worker editorial en chunk ${chunkIdx + 1}/${chunkRanges.length}`,
      );
    }

    chunkBuffers.push(chunkRes.pdfBuffer);
    currentPageNumber += chunkRes.pageCount;
    totalCompileDurationMs += chunkRes.durationMs;
    totalNodeHeapDeltaMb += chunkRes.nodeHeapDeltaMb;
    totalRenderedSessions += chunkRes.renderedSessionCount;
    totalRenderedProductos += chunkRes.renderedProductoIntegradorCount;
    if (typeof chunkRes.renderedAplicacionResueltaCount === 'number') {
      totalRenderedAplicaciones += chunkRes.renderedAplicacionResueltaCount;
    }
    if (chunkRes.countsSource === 'deterministic_input') {
      anyChunkDeterministic = true;
      allChunksTypstVerified = false;
    } else if (chunkRes.countsSource !== 'typst_query') {
      allChunksTypstVerified = false;
    }
    if (
      typeof chunkRes.typstPeakMemoryMb === 'number' &&
      Number.isFinite(chunkRes.typstPeakMemoryMb)
    ) {
      maxTypstPeakMemoryMb =
        maxTypstPeakMemoryMb === null
          ? chunkRes.typstPeakMemoryMb
          : Math.max(maxTypstPeakMemoryMb, chunkRes.typstPeakMemoryMb);
    }
    lastBinaryVersion = chunkRes.binaryVersion || lastBinaryVersion;
    lastSource = chunkRes.source;
  }

  const merged = await mergeChunkPdfBuffers(chunkBuffers, {
    binaryVersion: lastBinaryVersion,
    title: `${chapter.uac} — ${chapter.bloque}`,
  });

  return {
    chunkCount,
    workerResponse: {
      success: true,
      sha256: merged.sha256,
      pageCount: merged.pageCount,
      durationMs: totalCompileDurationMs,
      typstPeakMemoryMb: maxTypstPeakMemoryMb,
      nodeHeapDeltaMb: Number(totalNodeHeapDeltaMb.toFixed(2)),
      renderedSessionCount: totalRenderedSessions,
      renderedProductoIntegradorCount: totalRenderedProductos,
      renderedAplicacionResueltaCount: totalRenderedAplicaciones,
      ...(allChunksTypstVerified
        ? { countsSource: 'typst_query' as const }
        : anyChunkDeterministic
          ? { countsSource: 'deterministic_input' as const }
          : {}),
      binaryVersion: lastBinaryVersion,
      pdfBuffer: merged.pdfBuffer,
      source: lastSource,
    },
  };
}
