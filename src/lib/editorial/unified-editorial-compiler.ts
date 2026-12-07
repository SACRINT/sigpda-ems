/**
 * unified-editorial-compiler.ts — Motor Editorial Unificado (Fase 4 · PR 4.1)
 * SIGPDA-EMS · Render Typst 0.15.1 + Caché Blob por `content_hash` + Fallback Clásico
 *
 * Punto único de compilación PDF para:
 * - `/api/pdf/libro-semestral/[id]` (vía `master-workbook-compiler.ts`)
 * - `/api/pdf/extra/bulk` (`06_Libro_Semestral_*.pdf`, vía `master-workbook-compiler.ts`)
 * - `/api/pdf/libro-bloque/[id]` (libro individual de bloque)
 *
 * Reglas de seguridad y costo:
 * 1. Detrás de `PUBLISHING_ENGINE_V2` (default false): si está apagado, mantiene jsPDF sin cambios.
 * 2. Caché primero: calcula `content_hash` anclado al `templateVersion` de Render y lee el PDF
 *    desde Vercel Blob / `local://` si ya existe (0 compilaciones extra, 0 costo Render).
 * 3. Resiliencia total: si Render duerme/falla, excede presupuesto o hay sesiones incompatibles,
 *    hace fallback automático al generador clásico (`renderWorkbookToPdf`) para que nunca falle
 *    una descarga del usuario.
 */

import * as crypto from 'crypto';
import type { Planning } from '@/types/planning';
import type { ActiveWorkTextbook } from '@/types/work-textbook';
import { renderWorkbookToPdf } from '@/lib/pdf-workbook-renderer';
import {
  composeStudentSessionsFromWorkbooks,
  findLegacyV2BlocksInScope,
  V3ContractUpgradeRequiredError,
  V3EditorialRenderError,
  V3ExportBlockedError,
} from './compose-student-sessions';
import { enrichEditorialSessionsV2 } from './editorial-v2-enricher';
import { resolveEditorialDisciplinaryUi } from './disciplinary-ui';
import {
  StudentChapterSchema,
  isWorkbooksScopeV3,
  type PrintEditionConfig,
} from './student-content-model';
import {
  evaluateEditorialRollout,
  type EditorialRolloutDecision,
} from './rollout-policy';
import { resolveEditorialTemplateVersion } from './template-version';
import * as workerClient from './worker-client';
import {
  dispatchToEditorialWorker,
  EditorialWorkerError,
  fetchEditorialWorkerTemplateVersion,
  EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS,
  type EditorialWorkerCapabilities,
  type WorkerCompileResponse,
} from './worker-client';
import {
  buildChunkChapter,
  computeChunkSessionRanges,
  EditorialWorkerCapabilitiesUnavailableError,
  isCachedEditorialRecordV3Verified,
  mergeChunkPdfBuffers,
  resolveSemestralCompileMode,
  type ResolvedSemestralCompileMode,
} from './semestral-chunker';
import {
  createEditorialBook,
  getEditorialBookByPlanningAndHash,
  updateEditorialBookStatus,
} from './editorial-db';
import {
  readEditorialPdfFromStorage,
  uploadEditorialPdfToBlob,
} from './blob-storage';
import {
  allocateEditorialSceneOnDisk,
  extractMissionPrimaryTopicForScene,
} from '@/lib/visual-engine/scene-allocator';
import { createNodeSceneFileExists } from '@/lib/visual-engine/scene-allocator-node';
import {
  resolveSchoolIdentity,
  PLANTEL_NO_REGISTRADO,
  CCT_NO_REGISTRADO,
  type SchoolIdentitySource,
} from '@/lib/school-identity';
import { sanitizeDocFilename } from '@/lib/document-branding';
import {
  acquireEditorialConcurrencyLock,
  enforceUsageQuota,
  QuotaExceededError,
  refundUsageQuota,
  releaseEditorialConcurrencyLock,
  releaseEditorialLockOnAbort,
  type QuotaCheckResult,
} from '@/lib/platform/usage-quota-guard';
import { recordEditorialEngineTelemetry } from '@/lib/db/usage-quotas';
import { logger } from '@/lib/logger';

export type UnifiedPdfEngine = 'typst' | 'typst_cached' | 'jspdf_legacy' | 'jspdf_fallback';

export interface UnifiedEditorialCompileParams {
  planningId: string;
  planning: Planning;
  /** Si se indica (0, 1 o 2), compila solo ese bloque; omitido = compendio semestral completo. */
  blockIndex?: number;
  /** Mapa `block_N -> { current: ActiveWorkTextbook }` disponible en BD. */
  workbooksMap: Record<string, { current?: ActiveWorkTextbook } | undefined>;
  /** Libro ya armado para fallback transparente a jsPDF clásico si Typst no aplica o falla. */
  fallbackWorkbook: ActiveWorkTextbook;
  /** Override explícito para pruebas unitarias (por defecto lee política Shadow/Canary/Flag PR 4.4). */
  forceV2?: boolean;
  /** Override explícito para ejecutar en modo sombra sin tocar env (pruebas PR 4.4). */
  forceShadow?: boolean;
  /** Si true, espera la validación en sombra antes de retornar (solo pruebas deterministas). */
  awaitShadowForTests?: boolean;
  /** Activa Edición Imprenta PR 4.4 (`bleed: 3mm`, marcas de corte, lomo/CCT y colofón técnico). */
  printEdition?: boolean | Partial<PrintEditionConfig>;
  /** PR 4.6.1 («Para ir a la raíz»): encendido por defecto; rollback con `GUIDED_AI_INQUIRY_PILOT=false`. */
  guidedRootInquiryPilot?: boolean;
  /** Alcance de PR 4.6.1 (`'all'` por defecto; `'pilot_cd1_b1'` para el piloto acotado). */
  guidedRootInquiryScope?: 'pilot_cd1_b1' | 'all';
  /** Deshabilita lectura/escritura en Neon/Blob (útil en tests aislados). */
  skipCache?: boolean;
  /** Presupuesto de tiempo para compilar en Render (default 50s). */
  timeoutMs?: number;
  /** Datos escolares del perfil docente como respaldo si sectionI no los contiene. */
  teacherIdentity?: {
    schoolName?: string | null;
    cct?: string | null;
    schoolZone?: string | null;
  };
  /** Contexto opcional de cuotas/concurrencia PR 4.2 (en cache-hit nunca descuenta cuota). */
  quotaContext?: {
    teacherId: string;
    teacherEmail?: string;
    idempotencyKey?: string;
  };
  /**
   * Contrato mínimo exigido por el llamador (ej. `?contract=v3` en PR 4.7.3).
   * Si es `'v3'` y algún bloque del alcance sigue en `v2`, aborta fail-closed con
   * `V3ContractUpgradeRequiredError` (HTTP 422) antes de compilar.
   */
  requiredContract?: 'v2' | 'v3';
}

export interface UnifiedEditorialCompileResult {
  pdfBuffer: Buffer;
  engine: UnifiedPdfEngine;
  cached: boolean;
  contentHash?: string;
  pageCount?: number;
  source?: 'remote_worker' | 'local_fallback';
  compileMode?: ResolvedSemestralCompileMode;
  chunkCount?: number;
  typstPeakMemoryMb?: number | null;
  fallbackReason?: string;
  rolloutDecision?: EditorialRolloutDecision;
  shadowValidated?: boolean;
  printEdition?: boolean;
}

const HOT_EDITORIAL_CACHE_MAX = 200;
const hotEditorialCache = new Map<
  string,
  { pdfStoragePath: string; pageCount?: number; v3Verified?: boolean }
>();

function rememberHotEditorialCache(
  key: string,
  entry: { pdfStoragePath: string; pageCount?: number; v3Verified?: boolean },
): void {
  if (hotEditorialCache.size >= HOT_EDITORIAL_CACHE_MAX) {
    const oldestKey = hotEditorialCache.keys().next().value;
    if (oldestKey) hotEditorialCache.delete(oldestKey);
  }
  hotEditorialCache.set(key, entry);
}

export function clearHotEditorialCacheForTests(): void {
  hotEditorialCache.clear();
}

function formatZonaEscolar(raw?: string | null): string {
  const v = (raw ?? '').trim();
  if (!v) return 'Zona no registrada';
  if (/^zona\b/i.test(v)) return v;
  if (/^\d{2,4}$/.test(v)) return `Zona ${v}`;
  return v;
}

/**
 * Compila un libro PDF (bloque individual o compendio semestral) con el motor editorial
 * unificado Typst V2 + caché por `content_hash` y fallback automático al motor clásico.
 */
export async function compileUnifiedEditorialPdf(
  params: UnifiedEditorialCompileParams,
): Promise<UnifiedEditorialCompileResult> {
  const startedAt = Date.now();
  const rollout = evaluateEditorialRollout({
    seed: params.quotaContext?.teacherId || params.planningId,
    teacherId: params.quotaContext?.teacherId,
    teacherEmail: params.quotaContext?.teacherEmail,
    forceV2: params.forceV2,
    forceShadow: params.forceShadow,
  });
  const printEditionNormalized: PrintEditionConfig | undefined =
    params.printEdition === true
      ? { enabled: true, bleedMm: 3, cropMarks: true, includeColophonSpine: true }
      : params.printEdition && typeof params.printEdition === 'object' && params.printEdition.enabled
        ? {
            enabled: true,
            bleedMm: params.printEdition.bleedMm ?? 3,
            cropMarks: params.printEdition.cropMarks ?? true,
            spineLabel: params.printEdition.spineLabel,
            includeColophonSpine: params.printEdition.includeColophonSpine ?? true,
          }
        : undefined;
  const scopeLabel =
    typeof params.blockIndex === 'number' && Number.isInteger(params.blockIndex)
      ? `v2-block-${params.blockIndex}${printEditionNormalized ? '-print' : ''}`
      : `v2-semestral${printEditionNormalized ? '-print' : ''}`;

  const isSingleBlock = typeof params.blockIndex === 'number' && Number.isInteger(params.blockIndex);
  const scopedWorkbooks: Record<string, { current?: ActiveWorkTextbook }> = {};
  if (isSingleBlock) {
    const key = `block_${params.blockIndex}`;
    const existing = params.workbooksMap[key]?.current ?? params.fallbackWorkbook;
    scopedWorkbooks[key] = { current: existing };
  } else {
    for (const [k, v] of Object.entries(params.workbooksMap)) {
      if (/^block_\d+$/.test(k) && v?.current) {
        scopedWorkbooks[k] = { current: v.current };
      }
    }
  }
  // Contrato v3 (PR 4.7.1/4.7.3):
  // 1) Si el llamador exige explícitamente `?contract=v3`, cualquier bloque aún en `v2`
  //    aborta con HTTP 422 (`V3_CONTRACT_REQUIRED`) sin generar PDF.
  // 2) Los libros v3 (declarados o inferidos por presencia de `aplicacionResuelta`) NUNCA
  //    toman atajos al renderizador legado ni degradan a 200 con jsPDF clásico.
  if (params.requiredContract === 'v3') {
    const legacyBlocks = findLegacyV2BlocksInScope(scopedWorkbooks, params.fallbackWorkbook);
    if (legacyBlocks.length > 0) {
      throw new V3ContractUpgradeRequiredError({ legacyBlocks });
    }
  }
  const scopeIsV3 = isWorkbooksScopeV3(scopedWorkbooks, params.fallbackWorkbook);

  if (!rollout.useV2 && !scopeIsV3) {
    const pdfBuffer = await renderWorkbookToPdf(params.fallbackWorkbook, params.planning);
    let shadowValidated: boolean | undefined;

    if (rollout.shadowMode) {
      const shadowTask = (async (): Promise<boolean> => {
        try {
          const sceneFileExists = createNodeSceneFileExists();
          const composed = composeStudentSessionsFromWorkbooks(
            { uac_name: params.planning.uacName, workbooks_json: scopedWorkbooks },
            { sceneFileExists },
          );
          const ok = composed.sessions.length > 0 && composed.dropped.length === 0;
          await recordEditorialEngineTelemetry({
            teacherId: params.quotaContext?.teacherId,
            planningId: params.planningId,
            scope: `${scopeLabel}:shadow`,
            engine: ok ? 'typst_shadow_ok' : 'typst_shadow_error',
            cached: false,
            durationMs: Date.now() - startedAt,
          });
          return ok;
        } catch (shadowErr) {
          logger.warn('[unified-editorial-compiler] Shadow V2 check falló (no bloqueante):', {
            planningId: params.planningId,
            error: shadowErr instanceof Error ? shadowErr.message : String(shadowErr),
          });
          await recordEditorialEngineTelemetry({
            teacherId: params.quotaContext?.teacherId,
            planningId: params.planningId,
            scope: `${scopeLabel}:shadow`,
            engine: 'typst_shadow_error',
            cached: false,
            durationMs: Date.now() - startedAt,
          });
          return false;
        }
      })();
      if (params.awaitShadowForTests) {
        shadowValidated = await shadowTask;
      } else {
        void shadowTask;
      }
    }

    return {
      pdfBuffer,
      engine: 'jspdf_legacy',
      cached: false,
      rolloutDecision: rollout.decision,
      ...(shadowValidated !== undefined ? { shadowValidated } : {}),
    };
  }

  let lockId: string | undefined;
  let finalEngine: UnifiedPdfEngine = 'jspdf_fallback';
  let abortedByQuota = false;
  let consumedQuota: QuotaCheckResult | null = null;

  try {
    const sceneFileExists = createNodeSceneFileExists();
    const composed = composeStudentSessionsFromWorkbooks(
      {
        uac_name: params.planning.uacName,
        workbooks_json: scopedWorkbooks,
        project_backbone_json:
          params.planning.projectBackboneJson ??
          (params.planning as { project_backbone_json?: unknown }).project_backbone_json,
      },
      { sceneFileExists },
    );

    if (composed.sessions.length === 0 || composed.dropped.length > 0) {
      const reason =
        composed.sessions.length === 0
          ? 'no_student_sessions'
          : `dropped_sessions:${composed.dropped.length}`;
      if (scopeIsV3) {
        logger.error('[unified-editorial-compiler] Exportación v3 bloqueada fail-closed (sin fallback legado):', {
          planningId: params.planningId,
          blockIndex: params.blockIndex,
          reason,
          droppedCount: composed.dropped.length,
        });
        throw new V3ExportBlockedError({
          reason,
          dropped: composed.dropped,
        });
      }
      logger.warn('[unified-editorial-compiler] Fallback a jsPDF clásico tras composición:', {
        planningId: params.planningId,
        blockIndex: params.blockIndex,
        reason,
      });
      const pdfBuffer = await renderWorkbookToPdf(params.fallbackWorkbook, params.planning);
      return {
        pdfBuffer,
        engine: 'jspdf_fallback',
        cached: false,
        fallbackReason: reason,
      };
    }

    const sectionI = (params.planning.contentJson?.sectionI ?? undefined) as
      | SchoolIdentitySource
      | undefined;
    const schoolIdentity = resolveSchoolIdentity({
      sectionI,
      teacher: {
        schoolName: params.teacherIdentity?.schoolName ?? params.fallbackWorkbook.coverData?.schoolName,
        cct: params.teacherIdentity?.cct ?? params.fallbackWorkbook.coverData?.cct,
        schoolZone: params.teacherIdentity?.schoolZone,
      },
    });
    const plantel =
      schoolIdentity.schoolName !== PLANTEL_NO_REGISTRADO
        ? schoolIdentity.schoolName
        : 'Educación Media Superior Puebla';
    const cct =
      schoolIdentity.cct !== CCT_NO_REGISTRADO ? schoolIdentity.cct : '21EBH0001X';

    const firstBlock = isSingleBlock ? params.blockIndex! : (composed.blocksPresent[0] ?? 0);
    const bloqueEtiqueta = isSingleBlock
      ? `Bloque ${firstBlock + 1}`
      : composed.blocksPresent.length > 1
        ? `Bloques ${composed.blocksPresent.map((n) => n + 1).join(', ')}`
        : `Bloque ${firstBlock + 1}`;

    const resolvedUacName = params.planning.uacName || 'Unidad de Aprendizaje Curricular';
    const coverTopicHint = composed.missions
      .filter((m) => !isSingleBlock || m.blockNumber === firstBlock + 1)
      .map((m) => extractMissionPrimaryTopicForScene({ title: m.title }))
      .filter(Boolean)
      .join(' ');
    const coverScene = allocateEditorialSceneOnDisk({
      uacName: resolvedUacName,
      blockNumber: firstBlock + 1,
      role: 'block_cover',
      topicText: coverTopicHint || bloqueEtiqueta,
      preferPortadaV2: true,
      fileExists: sceneFileExists,
    });

    const enrichedSessions = await enrichEditorialSessionsV2({
      uacName: resolvedUacName,
      sessions: composed.sessions,
      missions: composed.missions,
      guidedRootInquiryPilot: params.guidedRootInquiryPilot,
      guidedRootInquiryScope: params.guidedRootInquiryScope,
    });

    const chapter = StudentChapterSchema.parse({
      uac: resolvedUacName,
      bloque: bloqueEtiqueta,
      editorialSubtitle: 'Alineado al MCCEMS y Proyectos Aula Escuela Comunidad (PAEC)',
      semestre: String(params.planning.semester || '2'),
      cicloEscolar: '2026-2027',
      plantel,
      cct,
      zonaEscolar: formatZonaEscolar(schoolIdentity.schoolZone),
      disciplinaUi: resolveEditorialDisciplinaryUi(resolvedUacName),
      ...(coverScene ? { coverScene } : {}),
      ...(composed.missions.length > 0 ? { missions: composed.missions } : {}),
      ...(composed.projectSections.length > 0 ? { projectSections: composed.projectSections } : {}),
      ...(composed.evaluationSections.length > 0
        ? { evaluationSections: composed.evaluationSections }
        : {}),
      ...(composed.projectMaps && composed.projectMaps.length > 0
        ? { projectMaps: composed.projectMaps }
        : {}),
      ...(printEditionNormalized ? { printEdition: printEditionNormalized } : {}),
      sesiones: enrichedSessions,
    });

    // Garantía no-tautológica v3: cuando el alcance es v3 o el llamador exige ?contract=v3,
    // el worker DEBE certificar conteos reales con UNA consulta combinada Typst por compilación/chunk.
    const verifyRenderedQueries = params.requiredContract === 'v3' || scopeIsV3;
    const expectedAplicacionResueltaCount = scopeIsV3
      ? Math.max(1, chapter.sesiones.filter((s) => Boolean(s.aplicacionResuelta)).length)
      : 0;

    // Anclar content_hash a la versión real de plantilla en Render y leer RAM/capacidades en una sola llamada /health
    // (con reintentos acotados para dar margen a cold starts de Render en compendios semestrales).
    const workerCapabilities: EditorialWorkerCapabilities =
      typeof workerClient.fetchEditorialWorkerCapabilities === 'function'
        ? await workerClient.fetchEditorialWorkerCapabilities(
            isSingleBlock
              ? { timeoutMs: 5000, maxRetries: 1, retryDelayMs: 500 }
              : { timeoutMs: 12000, maxRetries: 2, retryDelayMs: 1500 },
          )
        : {
            reachable: true,
            templateVersion: await fetchEditorialWorkerTemplateVersion(),
            memoryLimitMb: null,
            typstVersion: null,
            compileTimeoutMs: null,
            supportsChunkRender: false,
          };
    const templateVersion = workerCapabilities.templateVersion ?? resolveEditorialTemplateVersion();
    const effectiveTimeoutMs = params.timeoutMs ?? EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS;
    const hasRemoteWorker =
      typeof workerClient.isRemoteEditorialWorkerConfigured === 'function'
        ? workerClient.isRemoteEditorialWorkerConfigured()
        : Boolean(process.env.EDITORIAL_WORKER_URL?.trim());
    const compileModeResolution = resolveSemestralCompileMode({
      isSingleBlock,
      sessionCount: chapter.sesiones.length,
      workerMemoryLimitMb: workerCapabilities.memoryLimitMb,
      isRemoteWorker: hasRemoteWorker,
      workerHealthReachable: workerCapabilities.reachable,
      workerSupportsChunkRender: workerCapabilities.supportsChunkRender,
    });
    if (compileModeResolution.reason === 'worker_missing_chunk_render_capability') {
      logger.warn(
        '[unified-editorial-compiler] Worker remoto aún no anuncia supportsChunkRender en /health (posible deploy skew); usando single-pass para evitar corrupción de paginación/portada:',
        {
          planningId: params.planningId,
          scopeKey: scopeLabel,
          templateVersion,
        },
      );
    }
    const scopeKey = scopeLabel;
    const contentHashBuilder = crypto
      .createHash('sha256')
      .update(scopeKey)
      .update(templateVersion);
    // Namespace dedicado para v3 verificado: impide colisiones con PDFs v3 cacheados antes de la verificación obligatoria
    if (verifyRenderedQueries) {
      contentHashBuilder.update('v3-typst-verified');
    }
    const contentHash = contentHashBuilder
      .update(JSON.stringify(chapter))
      .digest('hex');

    // 1. Revisar caché por content_hash antes de invocar Render/Typst (0 costo de compilación).
    // Para libros v3, exige además certificación explícita en metadata (`v3Verified`/`typst_query`)
    // para que un cache-hit jamás se salte el guard v3.
    const hotKey = `${params.planningId}:${contentHash}`;
    if (!params.skipCache) {
      let cachedStoragePath: string | null = null;
      let cachedPageCount: number | undefined;
      try {
        const existing = await getEditorialBookByPlanningAndHash(params.planningId, contentHash);
        const existingV3Valid =
          !scopeIsV3 ||
          isCachedEditorialRecordV3Verified(existing?.metadata, expectedAplicacionResueltaCount);
        if (existing?.status === 'completed' && existing.pdf_storage_path && existingV3Valid) {
          cachedStoragePath = existing.pdf_storage_path;
          cachedPageCount = existing.page_count ?? undefined;
          rememberHotEditorialCache(hotKey, {
            pdfStoragePath: cachedStoragePath,
            pageCount: cachedPageCount,
            v3Verified: scopeIsV3,
          });
        } else if (existing?.status === 'completed' && existing.pdf_storage_path && !existingV3Valid) {
          logger.warn('[unified-editorial-compiler] Registro v3 en caché sin certificación typst_query; se recompila:', {
            planningId: params.planningId,
            scopeKey,
            editorialBookId: existing.id,
          });
        }
      } catch (cacheLookupErr) {
        const hotHit = hotEditorialCache.get(hotKey);
        const hotHitValid = Boolean(hotHit && (!scopeIsV3 || hotHit.v3Verified === true));
        if (hotHit && hotHitValid) {
          cachedStoragePath = hotHit.pdfStoragePath;
          cachedPageCount = hotHit.pageCount;
        }
        logger.warn('[unified-editorial-compiler] Neon no disponible al consultar caché editorial:', {
          planningId: params.planningId,
          recoveredFromHotCache: hotHitValid,
          error: cacheLookupErr instanceof Error ? cacheLookupErr.message : String(cacheLookupErr),
        });
      }

      if (cachedStoragePath) {
        try {
          const cachedBuffer = await readEditorialPdfFromStorage(cachedStoragePath);
          if (cachedBuffer) {
            logger.info('[unified-editorial-compiler] Cache HIT (0 costo compilación):', {
              planningId: params.planningId,
              scopeKey,
              contentHash: contentHash.slice(0, 12),
              bytes: cachedBuffer.length,
            });
            finalEngine = 'typst_cached';
            if (params.quotaContext) {
              await recordEditorialEngineTelemetry({
                teacherId: params.quotaContext.teacherId,
                planningId: params.planningId,
                scope: scopeKey,
                engine: 'typst_cached',
                cached: true,
                durationMs: Date.now() - startedAt,
              });
            }
            return {
              pdfBuffer: cachedBuffer,
              engine: 'typst_cached',
              cached: true,
              contentHash,
              pageCount: cachedPageCount,
              rolloutDecision: rollout.decision,
              printEdition: Boolean(printEditionNormalized),
            };
          }
        } catch (blobReadErr) {
          logger.warn('[unified-editorial-compiler] Falló lectura de caché Blob (se continúa compilando):', {
            planningId: params.planningId,
            error: blobReadErr instanceof Error ? blobReadErr.message : String(blobReadErr),
          });
        }
      }
    }

    // 1a-bis. Si /health del worker remoto no fue alcanzable tras reintentos en un compendio semestral
    // (> 24 sesiones), abortar con 503 explícito ANTES de consumir cuota o disparar un single-pass OOM.
    if (compileModeResolution.capabilitiesUnavailable) {
      logger.error(
        '[unified-editorial-compiler] /health del worker remoto inaccesible tras reintentos; abortando con 503 WORKER_CAPABILITIES_UNAVAILABLE para evitar single-pass OOM:',
        {
          planningId: params.planningId,
          scopeKey,
          sessions: chapter.sesiones.length,
        },
      );
      throw new EditorialWorkerCapabilitiesUnavailableError();
    }

    // 1b. PR 4.2.1/4.2.2: En cache-miss real, aplicar lock de concurrencia ANTES de cuota con idempotencia
    if (params.quotaContext) {
      const lock = await acquireEditorialConcurrencyLock({
        teacherId: params.quotaContext.teacherId,
        teacherEmail: params.quotaContext.teacherEmail,
        scope: 'pdf_compile',
        resourceId: `${params.planningId}:${scopeKey}`,
        ttlSeconds: Math.max(180, Math.ceil(effectiveTimeoutMs / 1000) + 30),
      });
      if (!lock.acquired) {
        throw new QuotaExceededError({
          message: lock.message || 'Ya existe una compilación PDF activa para tu cuenta.',
          statusCode: lock.statusCode || 409,
          code: lock.code || 'CONCURRENCY_LIMIT',
          retryAfterSeconds: lock.retryAfterSeconds,
        });
      }
      lockId = lock.lockId;

      const quota = await enforceUsageQuota({
        teacherId: params.quotaContext.teacherId,
        teacherEmail: params.quotaContext.teacherEmail,
        metric: 'pdf_compile',
        idempotencyKey: params.quotaContext.idempotencyKey || `${scopeKey}:${contentHash.slice(0, 24)}`,
      });
      if (!quota.allowed) {
        await releaseEditorialLockOnAbort(lockId);
        lockId = undefined;
        throw new QuotaExceededError({
          message: quota.message || 'Has alcanzado el límite de compilaciones PDF de tu plan.',
          statusCode: quota.statusCode || 403,
          code: quota.code || 'QUOTA_EXCEEDED',
          retryAfterSeconds: quota.retryAfterSeconds,
        });
      }
      consumedQuota = quota;
    }

    // 2. Compilar en Render (o typst.exe local en desarrollo):
    // - En modo `auto`, si es compendio semestral (>24 sesiones) y el worker reporta < 1200 MB RAM
    //   (ej. Render Free/Starter 512 MB), compila secuencialmente por bloques (pico ~290 MB c/u)
    //   y une los PDFs preservando paginación corrida y Producer=Typst.
    // - Cuando el hosting tiene >= 1200 MB RAM (ej. VPS 4 GB, Fly 2 GB, Render Standard 2 GB),
    //   conmuta automáticamente a compilación de una sola pasada (`single`).
    let workerResponse: WorkerCompileResponse;
    let chunkCount = 1;

    if (compileModeResolution.mode === 'chunked') {
      const chunkRanges = computeChunkSessionRanges(
        chapter,
        compileModeResolution.maxSessionsPerChunk,
        { splitOnBlockBoundariesWhenSmall: compileModeResolution.setting === 'chunked' },
      );
      chunkCount = chunkRanges.length;
      const chunkBuffers: Buffer[] = [];
      const chunkDeadline = Date.now() + effectiveTimeoutMs;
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

      logger.info('[unified-editorial-compiler] Iniciando compilación semestral por bloques (chunked):', {
        planningId: params.planningId,
        scopeKey,
        sessions: chapter.sesiones.length,
        chunkCount,
        reason: compileModeResolution.reason,
        workerMemoryLimitMb: compileModeResolution.effectiveMemoryLimitMb,
        timeoutMs: effectiveTimeoutMs,
        verifyRenderedQueries,
      });

      for (let chunkIdx = 0; chunkIdx < chunkRanges.length; chunkIdx++) {
        const range = chunkRanges[chunkIdx]!;
        const remainingMs = chunkDeadline - Date.now();
        if (remainingMs < 5000) {
          throw new EditorialWorkerError(
            `Presupuesto de tiempo agotado (${effectiveTimeoutMs}ms) antes de compilar bloque ${chunkIdx + 1}/${chunkRanges.length}`,
            { statusCode: 504, isTimeout: true, isTransient: true, attempts: 1 },
          );
        }

        const chunkChapter = buildChunkChapter(chapter, {
          startIndex: range.startIndex,
          endIndex: range.endIndex,
          chunkIndex: chunkIdx,
          totalChunks: chunkRanges.length,
          startPageNumber: currentPageNumber,
        });

        const chunkRes = await dispatchToEditorialWorker(chunkChapter, {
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

      workerResponse = {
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
      };
    } else {
      workerResponse = await dispatchToEditorialWorker(chapter, {
        timeoutMs: effectiveTimeoutMs,
        sourceDateEpoch: 0,
        ...(verifyRenderedQueries ? { verifyRenderedQueries: true } : {}),
      });
    }

    if (
      !workerResponse.success ||
      !workerResponse.pdfBuffer ||
      workerResponse.pdfBuffer.length < 100 ||
      !workerResponse.pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
    ) {
      throw new Error('Buffer PDF inválido devuelto por el worker editorial');
    }

    // PR 4.7.3 (P1 fail-closed): en libros v3, el worker DEBE certificar el conteo real
    // de bloques "Caso Aplicado Resuelto" renderizados vía verificación Typst (jamás tautológica ni 0/parcial).
    if (scopeIsV3) {
      const renderedAplicacionResueltaCount = workerResponse.renderedAplicacionResueltaCount;
      const tautologicalDeterministicCounts =
        verifyRenderedQueries && workerResponse.countsSource === 'deterministic_input';
      if (
        tautologicalDeterministicCounts ||
        typeof renderedAplicacionResueltaCount !== 'number' ||
        !Number.isFinite(renderedAplicacionResueltaCount) ||
        renderedAplicacionResueltaCount <= 0 ||
        renderedAplicacionResueltaCount < expectedAplicacionResueltaCount
      ) {
        const reason = tautologicalDeterministicCounts
          ? 'Render editorial v3 rechazado: el worker devolvió conteos deterministas sin verificación Typst real (countsSource=deterministic_input)'
          : `Render editorial v3 sin bloque Caso Aplicado Resuelto completo: ` +
            `renderedAplicacionResueltaCount=${String(renderedAplicacionResueltaCount)} ` +
            `(esperado >= ${expectedAplicacionResueltaCount})`;
        logger.error('[unified-editorial-compiler] ' + reason, {
          planningId: params.planningId,
          blockIndex: params.blockIndex,
          scopeKey,
          renderedAplicacionResueltaCount: renderedAplicacionResueltaCount ?? null,
          expectedAplicacionResueltaCount,
          source: workerResponse.source,
        });
        try {
          const failedRecord = await createEditorialBook({
            planningId: params.planningId,
            workbookId: `${scopeKey}_${params.planningId}_${Date.now()}`,
            contentHash,
            metadata: {
              uac: chapter.uac,
              bloque: chapter.bloque,
              scopeKey,
              sessionCount: chapter.sesiones.length,
              renderedAplicacionResueltaCount: renderedAplicacionResueltaCount ?? null,
              expectedAplicacionResueltaCount,
              binaryVersion: workerResponse.binaryVersion,
              source: workerResponse.source,
            },
          });
          if (failedRecord?.id) {
            await updateEditorialBookStatus(failedRecord.id, 'failed', {
              errorMessage: reason,
            });
          }
        } catch (markErr) {
          logger.warn('[unified-editorial-compiler] No se pudo registrar editorial_books=failed:', {
            planningId: params.planningId,
            error: markErr instanceof Error ? markErr.message : String(markErr),
          });
        }
        if (params.quotaContext && consumedQuota && !consumedQuota.alreadyCounted) {
          await refundUsageQuota({
            teacherId: params.quotaContext.teacherId,
            quota: consumedQuota,
          });
        }
        throw new V3EditorialRenderError({
          format: 'pdf',
          reason,
          isTimeout: false,
        });
      }
    }

    // 3. Persistir en caché (Vercel Blob + editorial_books) en modo best-effort
    if (!params.skipCache) {
      try {
        const bookRecord = await createEditorialBook({
          planningId: params.planningId,
          workbookId: `${scopeKey}_${params.planningId}_${Date.now()}`,
          contentHash,
          metadata: {
            uac: chapter.uac,
            bloque: chapter.bloque,
            scopeKey,
            sessionCount: chapter.sesiones.length,
            renderedAplicacionResueltaCount: workerResponse.renderedAplicacionResueltaCount ?? null,
            countsSource: workerResponse.countsSource ?? null,
            v3Verified: scopeIsV3 ? workerResponse.countsSource !== 'deterministic_input' : false,
            compileMode: compileModeResolution.mode,
            chunkCount,
            workerMemoryLimitMb: compileModeResolution.effectiveMemoryLimitMb,
            typstPeakMemoryMb: workerResponse.typstPeakMemoryMb ?? null,
            durationMs: workerResponse.durationMs,
            binaryVersion: workerResponse.binaryVersion,
            source: workerResponse.source,
          },
        });
        const uacSlug = sanitizeDocFilename(chapter.uac, 48);
        const bloqueSlug = sanitizeDocFilename(chapter.bloque, 20);
        const safeName = `${[uacSlug, bloqueSlug].filter(Boolean).join('_') || params.planningId}_${contentHash.slice(0, 8)}.pdf`;
        const upload = await uploadEditorialPdfToBlob(workerResponse.pdfBuffer, safeName);
        rememberHotEditorialCache(hotKey, {
          pdfStoragePath: upload.url,
          pageCount: workerResponse.pageCount,
          v3Verified: scopeIsV3 ? workerResponse.countsSource !== 'deterministic_input' : false,
        });
        await updateEditorialBookStatus(bookRecord.id, 'completed', {
          pdfStoragePath: upload.url,
          pageCount: workerResponse.pageCount,
        });
      } catch (persistErr) {
        logger.warn('[unified-editorial-compiler] PDF compilado OK, pero falló persistencia en caché:', {
          planningId: params.planningId,
          scopeKey,
          error: persistErr instanceof Error ? persistErr.message : String(persistErr),
        });
      }
    }

    finalEngine = 'typst';
    logger.info('[unified-editorial-compiler] Compilación editorial Typst completada:', {
      planningId: params.planningId,
      scopeKey,
      engine: finalEngine,
      compileMode: compileModeResolution.mode,
      compileModeReason: compileModeResolution.reason,
      chunkCount,
      pageCount: workerResponse.pageCount,
      durationMs: Date.now() - startedAt,
      workerCompileMs: workerResponse.durationMs,
      typstPeakMemoryMb: workerResponse.typstPeakMemoryMb ?? null,
      workerMemoryLimitMb: compileModeResolution.effectiveMemoryLimitMb,
      source: workerResponse.source,
    });
    return {
      pdfBuffer: workerResponse.pdfBuffer,
      engine: 'typst',
      cached: false,
      contentHash,
      pageCount: workerResponse.pageCount,
      source: workerResponse.source,
      compileMode: compileModeResolution.mode,
      chunkCount,
      typstPeakMemoryMb: workerResponse.typstPeakMemoryMb ?? null,
      rolloutDecision: rollout.decision,
      printEdition: Boolean(printEditionNormalized),
    };
  } catch (err) {
    if (
      err instanceof QuotaExceededError ||
      err instanceof V3ExportBlockedError ||
      err instanceof V3ContractUpgradeRequiredError ||
      err instanceof V3EditorialRenderError ||
      err instanceof EditorialWorkerCapabilitiesUnavailableError
    ) {
      abortedByQuota = true;
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    // PR 4.2.2: Si Render falló después de descontar cuota `pdf_compile`, reembolsar automáticamente
    if (params.quotaContext && consumedQuota && !consumedQuota.alreadyCounted) {
      await refundUsageQuota({
        teacherId: params.quotaContext.teacherId,
        quota: consumedQuota,
      });
    }
    // PR 4.7.3: Prohibido el fallback silencioso a jsPDF clásico en libros v3.
    if (scopeIsV3) {
      const isTimeout =
        (err instanceof EditorialWorkerError && err.isTimeout) ||
        /timeout|timed?\s*out|aborted|504/i.test(reason);
      logger.error('[unified-editorial-compiler] Falló render editorial v3 (sin fallback silencioso a legado):', {
        planningId: params.planningId,
        blockIndex: params.blockIndex,
        isTimeout,
        quotaRefunded: Boolean(params.quotaContext && consumedQuota && !consumedQuota.alreadyCounted),
        reason,
      });
      abortedByQuota = true;
      throw new V3EditorialRenderError({
        format: 'pdf',
        reason,
        isTimeout,
      });
    }
    logger.warn('[unified-editorial-compiler] Falló Typst/Render; activando fallback automático a jsPDF clásico:', {
      planningId: params.planningId,
      blockIndex: params.blockIndex,
      quotaRefunded: Boolean(params.quotaContext && consumedQuota && !consumedQuota.alreadyCounted),
      reason,
    });
    finalEngine = 'jspdf_fallback';
    const pdfBuffer = await renderWorkbookToPdf(params.fallbackWorkbook, params.planning);
    return {
      pdfBuffer,
      engine: 'jspdf_fallback',
      cached: false,
      fallbackReason: reason,
    };
  } finally {
    if (!abortedByQuota && (lockId || (params.quotaContext && finalEngine !== 'typst_cached'))) {
      await releaseEditorialConcurrencyLock({
        lockId,
        teacherId: params.quotaContext?.teacherId,
        planningId: params.planningId,
        scope: scopeLabel,
        engine: finalEngine,
        cached: false,
        durationMs: Date.now() - startedAt,
      });
    } else if (abortedByQuota && lockId) {
      await releaseEditorialLockOnAbort(lockId);
    }
  }
}
