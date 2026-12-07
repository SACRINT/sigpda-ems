/**
 * route.ts — Route Handler para Editorial Publisher Engine
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 2)
 *
 * Ruta: /api/pdf/libro-editorial/[id]
 *
 * Reglas de Arquitectura y Seguridad:
 * 1. Feature Flag: Controlado por EDITORIAL_PUBLISHER_ENGINE (default false).
 * 2. Subscription Gate: Verifica getSubscriptionStatus(); 403 Forbidden para usuarios sin suscripción activa.
 * 3. Desacoplamiento de Datos: Persiste en la tabla dedicada `editorial_books` (cero toque a ActiveWorkTextbook).
 * 4. Persistencia Blob: Almacena el PDF en Vercel Blob Storage (@vercel/blob ^2.4.1).
 * 5. Deduplicación por Content Hash: Si el hash del capítulo ya fue compilado, devuelve el registro existente (costo 0).
 * 6. Preservación Legacy: Cero modificaciones a /api/pdf/libro-bloque ni /api/pdf/libro-semestral.
 */

import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { auth } from '@/lib/auth';
import {
  EDITORIAL_TEMPLATE_VERSION_FALLBACK,
  resolveEditorialTemplateVersion,
} from '@/lib/editorial/template-version';
import { getTeacherByEmail, getPlanningById, sql } from '@/lib/db';
import { getSubscriptionStatus } from '@/lib/subscription-gate';
import { featureFlags } from '@/lib/platform/feature-flags';
import { verifyCronBearerToken } from '@/lib/security/cron-auth';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import {
  createEditorialBook,
  getDownloadableEditorialBookForPlanning,
  getEditorialBookByPlanningAndHash,
  getEditorialBookById,
  getLatestEditorialBookForPlanning,
  updateEditorialBookStatus,
} from '@/lib/editorial/editorial-db';
import * as workerClient from '@/lib/editorial/worker-client';
import {
  dispatchToEditorialWorker,
  EditorialWorkerError,
  fetchEditorialWorkerTemplateVersion,
  EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS,
  EDITORIAL_WORKER_MAX_BUDGET_MS,
  type EditorialWorkerCapabilities,
} from '@/lib/editorial/worker-client';
import {
  compileChapterWithOptionalChunking,
  EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EditorialWorkerCapabilitiesUnavailableError,
  isCachedEditorialRecordV3Verified,
  resolveSemestralCompileMode,
} from '@/lib/editorial/semestral-chunker';
import { isEditorialPdfStorageAvailable, uploadEditorialPdfToBlob } from '@/lib/editorial/blob-storage';
import {
  StudentChapter,
  StudentChapterSchema,
  isWorkbooksScopeV3,
} from '@/lib/editorial/student-content-model';
import {
  composeStudentSessionsFromWorkbooks,
  findLegacyV2BlocksInScope,
  V3ContractUpgradeRequiredError,
} from '@/lib/editorial/compose-student-sessions';
import { resolveEditorialDisciplinaryUi } from '@/lib/editorial/disciplinary-ui';
import { enrichEditorialSessionsV2 } from '@/lib/editorial/editorial-v2-enricher';
import { allocateEditorialSceneOnDisk } from '@/lib/visual-engine/scene-allocator';
import { createNodeSceneFileExists } from '@/lib/visual-engine/scene-allocator-node';
import { ensureEditorialPlanCompleteness } from '@/lib/editorial/plan-completeness';
import { sanitizeDocFilename } from '@/lib/document-branding';
import {
  resolveSchoolIdentity,
  PLANTEL_NO_REGISTRADO,
  CCT_NO_REGISTRADO,
  type SchoolIdentitySource,
} from '@/lib/school-identity';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const maxDuration = 300; // Permite 72 sesiones por bloques (chunked <= 512 MB) con verificación Typst v3

/**
 * Presupuesto de la auto-sanación con IA antes de componer (24 s). Para capítulos <= 24 sesiones
 * conserva presupuesto de 55 s; para compendios multi-bloque (> 24 sesiones) usa presupuesto
 * extendido (280 s dentro de maxDuration=300 s) con compilación secuencial por bloques.
 */
const EDITORIAL_REPAIR_DEADLINE_MS = 24_000;
const EDITORIAL_SINGLE_BLOCK_V3_MAX_BUDGET_MS = 115_000;
const EDITORIAL_MULTI_BLOCK_MAX_BUDGET_MS = 280_000;

export { EDITORIAL_TEMPLATE_VERSION_FALLBACK, resolveEditorialTemplateVersion };

/**
 * Normaliza la zona escolar para portada e índice del libro.
 * '086' → 'Zona 086' · 'Zona 086' → 'Zona 086' · vacío → respaldo de identidad
 * (catálogo del plantel) → 'Zona no registrada'. NUNCA un default fijo tipo 004:
 * ese hardcode pintó "Zona 004" en portadas de docentes de la zona 086.
 */
function formatZonaEscolar(raw?: string | null, fallbackCatalogo?: string | null): string {
  const v = (raw ?? '').trim();
  if (!v) {
    const f = (fallbackCatalogo ?? '').trim();
    if (!f) return 'Zona no registrada';
    if (/^zona\b/i.test(f)) return f;
    if (/^\d{2,4}$/.test(f)) return `Zona ${f}`;
    return f;
  }
  if (/^zona\b/i.test(v)) return v;
  if (/^\d{2,4}$/.test(v)) return `Zona ${v}`;
  return v;
}

/**
 * Helper para validar autenticación y suscripción Premium
 */
async function authorizeRequest(request: NextRequest): Promise<{
  authorized: boolean;
  teacherId?: string;
  teacherEmail?: string;
  isAdmin?: boolean;
  teacherSchoolName?: string | null;
  teacherCct?: string | null;
  teacherZone?: string | null;
  errorResponse?: NextResponse;
}> {
  // 1. Verificación de Feature Flag
  if (!featureFlags.isEnabled('EDITORIAL_PUBLISHER_ENGINE')) {
    logger.warn('[api/pdf/libro-editorial] Acceso denegado: EDITORIAL_PUBLISHER_ENGINE está desactivado');
    return {
      authorized: false,
      errorResponse: NextResponse.json(
        {
          error: 'El Motor Editorial de Alta Gama se encuentra inactivo o en fase experimental cerrada.',
          code: 'FEATURE_DISABLED',
        },
        { status: 403 },
      ),
    };
  }

  // 2. Autenticación de Sesión de Docente
  let teacherEmail: string | undefined;
  let teacherId: string | undefined;
  let isSuperAdmin = false;
  let teacherSchoolName: string | null = null;
  let teacherCct: string | null = null;
  let teacherZone: string | null = null;

  const session = await auth();
  if (session?.user?.is_blocked) {
    return {
      authorized: false,
      errorResponse: NextResponse.json(
        { error: 'Cuenta bloqueada', code: 'ACCOUNT_BLOCKED' },
        { status: 403 },
      ),
    };
  }
  if (session?.user?.email) {
    teacherEmail = session.user.email;
    const teacher = await getTeacherByEmail(teacherEmail);
    if (teacher?.is_blocked) {
      return {
        authorized: false,
        errorResponse: NextResponse.json(
          { error: 'Cuenta bloqueada', code: 'ACCOUNT_BLOCKED' },
          { status: 403 },
        ),
      };
    }
    if (teacher) {
      teacherId = teacher.id;
      isSuperAdmin = teacher.role === 'administrador' || teacher.role === 'admin';
      teacherSchoolName = teacher.school_name ?? null;
      teacherCct = teacher.cct ?? null;
      // Zona escolar REAL del docente: Wizard de Configuración → horario_config
      // (con copia de respaldo en teachers.custom_preferences). Nunca hardcodeada.
      try {
        const cfgRows = await sql()`
          SELECT zona_escolar FROM horario_config
          WHERE teacher_id = ${teacher.id}::uuid
          LIMIT 1
        `;
        const cfgZone = cfgRows[0]?.zona_escolar;
        if (typeof cfgZone === 'string' && cfgZone.trim().length > 0) {
          teacherZone = cfgZone;
        } else {
          const prefRows = await sql()`
            SELECT custom_preferences FROM teachers WHERE id = ${teacher.id}::uuid
          `;
          const prefs = (prefRows[0]?.custom_preferences ?? null) as {
            zonaEscolar?: string;
            zona?: string;
          } | null;
          teacherZone = prefs?.zonaEscolar || prefs?.zona || null;
        }
      } catch (error) {
        logger.warn('[api/pdf/libro-editorial] No fue posible leer la zona escolar del docente; se usará el default.', {
          teacherId: teacher.id,
          error: error instanceof Error ? error.message : String(error),
        });
        teacherZone = null;
      }
    }
  }

  // Fallback de autorización para pruebas y cron triggers autorizados (timing-safe, fail-closed)
  const authHeader = request.headers.get('authorization');
  if (!teacherId && verifyCronBearerToken(authHeader)) {
    return { authorized: true, isAdmin: true };
  }

  if (!teacherId || !teacherEmail) {
    return {
      authorized: false,
      errorResponse: NextResponse.json(
        { error: 'No autorizado: sesión requerida', code: 'UNAUTHORIZED' },
        { status: 401 },
      ),
    };
  }

  // 3. Subscription Gate (MUT-EDIT-2)
  const subscriptionStatus = await getSubscriptionStatus(teacherId, teacherEmail);
  const hasAccess = subscriptionStatus.hasActiveSubscription || subscriptionStatus.isAdmin || isSuperAdmin;

  if (!hasAccess) {
    logger.warn('[api/pdf/libro-editorial] Intento de acceso sin suscripción Premium activa:', { teacherId });
    return {
      authorized: false,
      errorResponse: NextResponse.json(
        {
          error: 'Acceso restringido: Se requiere una suscripción Premium activa para el Motor Editorial de Alta Gama.',
          code: 'PREMIUM_REQUIRED',
          planRequired: 'editorial_premium',
        },
        { status: 403 },
      ),
    };
  }

  return {
    authorized: true,
    teacherId,
    teacherEmail,
    isAdmin: subscriptionStatus.isAdmin || isSuperAdmin,
    teacherSchoolName,
    teacherCct,
    teacherZone,
  };
}

/**
 * POST /api/pdf/libro-editorial/[id]
 * Encola o procesa la compilación editorial del libro del estudiante para la planeación indicada.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const requestStartTime = Date.now();
    const authResult = await authorizeRequest(request);
    if (!authResult.authorized || authResult.errorResponse) {
      return authResult.errorResponse!;
    }

    const rateLimited = await enforceRateLimit(request, 'pdf_export', {
      userIdentifier: authResult.teacherId ?? 'cron-admin',
    });
    if (rateLimited) return rateLimited;

    const { id: planningId } = await params;
    const rawPlanning = await getPlanningById(planningId);

    if (!rawPlanning) {
      return NextResponse.json(
        { error: 'Planeación no encontrada', code: 'NOT_FOUND' },
        { status: 404 },
      );
    }

    // Verificar que el docente sea dueño de la planeación o administrador
    if (authResult.teacherId && rawPlanning.teacher_id !== authResult.teacherId && !authResult.isAdmin) {
      return NextResponse.json(
        { error: 'No tienes permiso para generar el libro de esta planeación', code: 'FORBIDDEN' },
        { status: 403 },
      );
    }

    // Parsear payload de capítulo (y/o contrato exigido) si fue proporcionado
    const requestUrl = new URL(request.url);
    let requiredContract: 'v2' | 'v3' | undefined =
      requestUrl.searchParams.get('contract') === 'v3' ? 'v3' : undefined;
    let parsedBody: { chapter?: unknown; contract?: unknown } | null = null;
    try {
      parsedBody = (await request.json()) as { chapter?: unknown; contract?: unknown };
      if (!requiredContract && parsedBody?.contract === 'v3') {
        requiredContract = 'v3';
      }
    } catch {
      parsedBody = null;
    }

    let chapter: StudentChapter;
    let scopeIsV3 = requiredContract === 'v3';
    if (parsedBody?.chapter) {
      chapter = StudentChapterSchema.parse(parsedBody.chapter);
      const allChapterSessionsV3 =
        chapter.sesiones.length > 0 &&
        chapter.sesiones.every(
          (s) => s.contractVersion === 'v3' || Boolean(s.aplicacionResuelta),
        );
      if (requiredContract === 'v3' && !allChapterSessionsV3) {
        const err = new V3ContractUpgradeRequiredError({ legacyBlocks: ['chapter'] });
        return NextResponse.json(
          {
            error: err.message,
            code: err.code,
            currentContract: err.currentContract,
            requiredContract: err.requiredContract,
            legacyBlocks: err.legacyBlocks,
          },
          { status: 422 },
        );
      }
      scopeIsV3 =
        scopeIsV3 ||
        chapter.sesiones.some(
          (s) => s.contractVersion === 'v3' || Boolean(s.aplicacionResuelta),
        );
    } else {
      // Contrato v3 explícito (?contract=v3): abortar con 422 si persisten bloques o sesiones heredadas v2
      if (requiredContract === 'v3') {
        const legacyBlocks = findLegacyV2BlocksInScope(
          rawPlanning.workbooks_json as Record<string, { current?: { contractVersion?: string; missions?: Array<{ sessionPlans?: Array<{ contractVersion?: string; aplicacionResuelta?: unknown }> }> } } | undefined>,
        );
        if (legacyBlocks.length > 0) {
          const err = new V3ContractUpgradeRequiredError({ legacyBlocks });
          return NextResponse.json(
            {
              error: err.message,
              code: err.code,
              currentContract: err.currentContract,
              requiredContract: err.requiredContract,
              legacyBlocks: err.legacyBlocks,
            },
            { status: 422 },
          );
        }
      }

      // Sin chapter explícito en el body: componer desde los libros de bloque persistidos.
      // ANTES: auto-sanación de integridad con IA (recurso/evaluación faltantes) + red
      // determinista, para que el libro salga SIEMPRE completo (72/72 sesiones).
      const repair = await ensureEditorialPlanCompleteness({
        workbooksJson: (rawPlanning.workbooks_json ?? {}) as never,
        planningId,
        uacName: rawPlanning.uac_name,
        teacherId: authResult.teacherId,
        deadlineMs: EDITORIAL_REPAIR_DEADLINE_MS,
      });
      if (repair.mode !== 'noop') {
        rawPlanning.workbooks_json = repair.workbooksJson as typeof rawPlanning.workbooks_json;
      }

      const sceneFileExists = createNodeSceneFileExists();
      const composed = composeStudentSessionsFromWorkbooks(rawPlanning, { sceneFileExists });
      scopeIsV3 =
        scopeIsV3 ||
        isWorkbooksScopeV3(
          rawPlanning.workbooks_json as Record<string, { current?: { contractVersion?: string; missions?: Array<{ sessionPlans?: Array<{ contractVersion?: string; aplicacionResuelta?: unknown }> }> } } | undefined>,
        );

      // Nunca se publica un libro parcial ni se oculta un fallo v3 como NO_SESSIONS:
      // si hay sesiones o fases descartadas, se aborta siempre con HTTP 422.
      if (composed.dropped.length > 0) {
        const hasV3Issue =
          scopeIsV3 ||
          composed.dropped.some((d) =>
            d.issues.some((issue) => issue.includes('V3_QUALITY_INCOMPLETE')),
          );
        logger.error('[api/pdf/libro-editorial] EXPORT_ABORTED: sesiones con contenido duramente inválido', {
          planningId,
          code: hasV3Issue ? 'V3_QUALITY_INCOMPLETE' : 'EDITORIAL_SESSION_INVALID',
          dropped: composed.dropped,
        });
        return NextResponse.json(
          {
            error: `El libro editorial no se pudo generar: ${composed.dropped.length} sesión(es) tienen contenido inválido en workbooks_json. Regenera los libros de bloque afectados (botón Regenerar) y vuelve a exportar. Sesiones: ${composed.dropped
              .map((d) => `${d.blockKey}#${d.sessionNumber}`)
              .join(', ')}`,
            code: hasV3Issue ? 'V3_QUALITY_INCOMPLETE' : 'EDITORIAL_SESSION_INVALID',
            dropped: composed.dropped,
          },
          { status: 422 },
        );
      }

      if (composed.sessions.length === 0) {
        logger.warn('[api/pdf/libro-editorial] NO_SESSIONS: la planeación no tiene libros de bloque con sesiones de estudiante', {
          planningId,
        });
        return NextResponse.json(
          {
            error:
              'Esta planeación aún no tiene libros de bloque generados (PC1–PC3). Genera primero los libros de bloque desde la pestaña Documento y vuelve a exportar el Libro Editorial.',
            code: scopeIsV3 ? 'V3_QUALITY_INCOMPLETE' : 'NO_SESSIONS',
          },
          { status: scopeIsV3 ? 422 : 400 },
        );
      }

      const planningSectionI = ((rawPlanning.content_json ?? {}) as {
        sectionI?: SchoolIdentitySource;
      }).sectionI;
      const schoolIdentity = resolveSchoolIdentity({
        sectionI: planningSectionI,
        teacher: {
          schoolName: authResult.teacherSchoolName,
          cct: authResult.teacherCct,
          schoolZone: authResult.teacherZone,
        },
      });
      const plantel =
        schoolIdentity.schoolName !== PLANTEL_NO_REGISTRADO
          ? schoolIdentity.schoolName
          : 'Educación Media Superior Puebla';
      const cct =
        schoolIdentity.cct !== CCT_NO_REGISTRADO ? schoolIdentity.cct : '21EBH0001X';
      const firstBlock = composed.blocksPresent[0] ?? 0;
      const bloqueEtiqueta =
        composed.blocksPresent.length > 1
          ? `Bloques ${composed.blocksPresent.map((n) => n + 1).join(', ')}`
          : `Bloque ${firstBlock + 1}`;

      const resolvedUacName = rawPlanning.uac_name || 'Pensamiento Matemático';
      const coverScene = allocateEditorialSceneOnDisk({
        uacName: resolvedUacName,
        blockNumber: firstBlock + 1,
        role: 'block_cover',
        fileExists: sceneFileExists,
      });
      const isPublishingV2 = featureFlags.isEnabled('PUBLISHING_ENGINE_V2');
      const finalSessions = isPublishingV2
        ? await enrichEditorialSessionsV2({
            uacName: resolvedUacName,
            sessions: composed.sessions,
            missions: composed.missions,
          })
        : composed.sessions;

      chapter = StudentChapterSchema.parse({
        uac: resolvedUacName,
        bloque: bloqueEtiqueta,
        editorialSubtitle: 'Alineado al MCCEMS y Proyectos Aula Escuela Comunidad (PAEC)',
        semestre: String(rawPlanning.semester || '2'),
        cicloEscolar: '2026-2027',
        plantel,
        cct,
        zonaEscolar: formatZonaEscolar(schoolIdentity.schoolZone),
        disciplinaUi: resolveEditorialDisciplinaryUi(resolvedUacName),
        ...(coverScene ? { coverScene } : {}),
        ...(isPublishingV2 && composed.missions.length > 0 ? { missions: composed.missions } : {}),
        ...(isPublishingV2 && composed.projectSections.length > 0
          ? { projectSections: composed.projectSections }
          : {}),
        ...(isPublishingV2 && composed.evaluationSections.length > 0
          ? { evaluationSections: composed.evaluationSections }
          : {}),
        ...(isPublishingV2 && composed.projectMaps && composed.projectMaps.length > 0
          ? { projectMaps: composed.projectMaps }
          : {}),
        sesiones: finalSessions,
      });
    }

    const effectiveScopeIsV3 =
      scopeIsV3 ||
      chapter.sesiones.some((s) => s.contractVersion === 'v3' || Boolean(s.aplicacionResuelta));
    const expectedAplicacionResueltaCount = effectiveScopeIsV3
      ? Math.max(1, chapter.sesiones.filter((s) => Boolean(s.aplicacionResuelta)).length)
      : 0;

    // Cálculo del content_hash del capítulo para deduplicación estricta.
    // El hash se ancla a la versión REAL de la plantilla Typst que el WORKER usará
    // al compilar (GET /health → templateVersion), no a la copia local de Vercel.
    // Para libros v3 usa el prefijo 'v3-verify' para impedir que PDFs cacheados
    // sin certificación Typst real colisionen con la caché verificada.
    const isMultiBlock = chapter.sesiones.length > 24;
    const fetchCapsFn = Object.keys(workerClient).includes('fetchEditorialWorkerCapabilities')
      ? workerClient.fetchEditorialWorkerCapabilities
      : undefined;
    const workerCapabilities: EditorialWorkerCapabilities =
      typeof fetchCapsFn === 'function'
        ? await fetchCapsFn(
            isMultiBlock
              ? { timeoutMs: 8000, maxRetries: 2, retryDelayMs: 1000 }
              : { timeoutMs: 5000, maxRetries: 1, retryDelayMs: 500 },
          )
        : {
            reachable: true,
            templateVersion: await fetchEditorialWorkerTemplateVersion(),
            memoryLimitMb: null,
            typstVersion: null,
            compileTimeoutMs: null,
            supportsChunkRender: false,
          };
    const workerTemplateVersion = workerCapabilities.templateVersion;
    const templateVersion = workerTemplateVersion ?? resolveEditorialTemplateVersion();
    if (!workerTemplateVersion) {
      logger.warn('[api/pdf/libro-editorial] /health del worker no disponible; usando versión local de plantilla para el hash', {
        localTemplateVersion: resolveEditorialTemplateVersion(),
      });
    }
    const isRemoteCfgFn = Object.keys(workerClient).includes('isRemoteEditorialWorkerConfigured')
      ? workerClient.isRemoteEditorialWorkerConfigured
      : undefined;
    const hasRemoteWorker =
      typeof isRemoteCfgFn === 'function'
        ? isRemoteCfgFn()
        : Boolean(process.env.EDITORIAL_WORKER_URL?.trim());
    const compileModeResolution = resolveSemestralCompileMode({
      isSingleBlock: !isMultiBlock,
      sessionCount: chapter.sesiones.length,
      workerMemoryLimitMb: workerCapabilities.memoryLimitMb,
      isRemoteWorker: hasRemoteWorker,
      workerHealthReachable: workerCapabilities.reachable,
      workerSupportsChunkRender: workerCapabilities.supportsChunkRender,
    });
    const contentHash = crypto
      .createHash('sha256')
      .update(effectiveScopeIsV3 ? 'v3-verify' : 'v2')
      .update(templateVersion)
      .update(JSON.stringify(chapter))
      .digest('hex');
    logger.info(
      `[api/pdf/libro-editorial] templateVersion=${templateVersion} (source=${workerTemplateVersion ? 'worker' : 'local'}) contentHash=${contentHash}`,
    );

    // Revisar si ya existe un libro editorial completado con exactamente este content_hash.
    // Solo cuenta como caché si el PDF puede leerse desde este entorno Y, en libros v3,
    // si la metadata certifica verificación real con Typst (`typst_query` / `v3Verified`).
    const existing = await getEditorialBookByPlanningAndHash(planningId, contentHash);
    const existingServable =
      existing && existing.status === 'completed'
        ? await isEditorialPdfStorageAvailable(existing.pdf_storage_path)
        : false;
    const existingV3Verified =
      !effectiveScopeIsV3 ||
      isCachedEditorialRecordV3Verified(existing?.metadata, expectedAplicacionResueltaCount);

    if (
      existing &&
      existing.status === 'completed' &&
      existing.pdf_storage_path &&
      existingServable &&
      existingV3Verified
    ) {
      logger.info(`[api/pdf/libro-editorial] Libro en caché detectado para hash ${contentHash}`);
      const cachedMeta = (existing.metadata && typeof existing.metadata === 'object'
        ? existing.metadata
        : {}) as Record<string, unknown>;
      const cachedCompileMode =
        typeof cachedMeta.compileMode === 'string' ? cachedMeta.compileMode : compileModeResolution.mode;
      const cachedChunkCount =
        typeof cachedMeta.chunkCount === 'number' && Number.isFinite(cachedMeta.chunkCount)
          ? cachedMeta.chunkCount
          : 1;
      return NextResponse.json(
        {
          success: true,
          cached: true,
          editorialBookId: existing.id,
          status: 'completed',
          downloadUrl: existing.pdf_storage_path,
          pageCount: existing.page_count,
          spineWidthMm: existing.spine_width_mm,
          compileMode: cachedCompileMode,
          chunkCount: cachedChunkCount,
          contentHash,
        },
        {
          headers: {
            'X-Editorial-Compile-Mode': cachedCompileMode,
            'X-Editorial-Chunk-Count': String(cachedChunkCount),
          },
        },
      );
    }

    if (existing && existing.status === 'completed' && !existingServable) {
      logger.warn('[api/pdf/libro-editorial] Registro en caché no descargable; se recompila:', {
        contentHash,
        pdfStoragePath: existing.pdf_storage_path,
      });
    } else if (existing && existing.status === 'completed' && existingServable && !existingV3Verified) {
      logger.warn('[api/pdf/libro-editorial] Registro v3 en caché sin certificación typst_query; se recompila:', {
        contentHash,
        editorialBookId: existing.id,
      });
    }

    if (compileModeResolution.capabilitiesUnavailable) {
      const capErr = new EditorialWorkerCapabilitiesUnavailableError();
      logger.error(
        '[api/pdf/libro-editorial] /health del worker remoto inaccesible tras reintentos en libro multi-bloque; abortando con 503 WORKER_CAPABILITIES_UNAVAILABLE:',
        {
          planningId,
          sessions: chapter.sesiones.length,
        },
      );
      return NextResponse.json(
        {
          error: capErr.message,
          code: capErr.code,
        },
        {
          status: capErr.statusCode,
          headers: { 'Retry-After': String(capErr.retryAfterSeconds) },
        },
      );
    }

    // Crear registro en estado 'pending' en la tabla editorial_books
    const bookRecord = await createEditorialBook({
      planningId,
      workbookId: `editorial_${planningId}_${Date.now()}`,
      contentHash,
      metadata: {
        uac: chapter.uac,
        bloque: chapter.bloque,
        sessionCount: chapter.sesiones.length,
        compileMode: compileModeResolution.mode,
      },
    });

    // Marcar como 'processing'
    await updateEditorialBookStatus(bookRecord.id, 'processing');

    // Despachar compilación al worker container de Typst (en bloques <= 24 sesiones si > 24 y <= 512 MB).
    // Nota de presupuestos (un solo bloque <= 24 sesiones):
    // - v3 (`effectiveScopeIsV3`): usa 115 s max / 80 s worker (paridad con libro-bloque para typst query).
    // - v2 legado (`effectiveScopeIsV3 === false`): conserva EDITORIAL_WORKER_MAX_BUDGET_MS (55 s) /
    //   EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS (50 s) porque compila sin `typst query` (~17 s en Render)
    //   y preserva fail-fast 504 de AUD-R3 (`editorial-job-queue.test.ts`); además ?contract=v2 no se expone.
    const elapsedMs = Date.now() - requestStartTime;
    const effectiveMaxBudgetMs = isMultiBlock
      ? EDITORIAL_MULTI_BLOCK_MAX_BUDGET_MS
      : effectiveScopeIsV3
        ? EDITORIAL_SINGLE_BLOCK_V3_MAX_BUDGET_MS
        : EDITORIAL_WORKER_MAX_BUDGET_MS;
    const remainingBudgetMs = effectiveMaxBudgetMs - elapsedMs;
    const MIN_REQUIRED_BUDGET_MS = 13000;

    if (remainingBudgetMs < MIN_REQUIRED_BUDGET_MS) {
      logger.warn('[api/pdf/libro-editorial] Presupuesto de tiempo insuficiente antes de despachar al worker:', {
        elapsedMs,
        remainingBudgetMs,
        isMultiBlock,
      });
      await updateEditorialBookStatus(bookRecord.id, 'failed', {
        errorMessage: 'Presupuesto de ejecución agotado antes del despacho al compilador',
      });
      return NextResponse.json(
        {
          error: 'Tiempo de ejecución insuficiente para completar la compilación editorial. Intente nuevamente.',
          code: 'TIMEOUT_BUDGET_EXCEEDED',
        },
        { status: 504, headers: { 'Retry-After': '5' } },
      );
    }

    // Reservar margen para subida a Vercel Blob y persistencia en BD
    const reserveForUploadMs = isMultiBlock ? 10000 : 5000;
    const workerTimeoutCapMs = isMultiBlock
      ? EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS
      : effectiveScopeIsV3
        ? EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS
        : EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS;
    const dynamicTimeoutMs = Math.min(workerTimeoutCapMs, remainingBudgetMs - reserveForUploadMs);

    logger.info(
      `[api/pdf/libro-editorial] Despachando compilación a worker para book ${bookRecord.id} (timeout: ${dynamicTimeoutMs}ms, mode: ${compileModeResolution.mode})...`,
    );
    let workerResponse;
    let chunkCount = 1;
    try {
      const compiled = await compileChapterWithOptionalChunking({
        chapter,
        compileModeResolution,
        timeoutMs: dynamicTimeoutMs,
        verifyRenderedQueries: effectiveScopeIsV3,
        dispatch: (targetChapter, dispatchOpts) => dispatchToEditorialWorker(targetChapter, dispatchOpts),
        createTimeoutError: (message) =>
          new EditorialWorkerError(message, {
            statusCode: 504,
            isTimeout: true,
            isTransient: true,
            attempts: 1,
          }),
        logContext: { planningId, scopeKey: 'libro-editorial' },
      });
      workerResponse = compiled.workerResponse;
      chunkCount = compiled.chunkCount;
    } catch (workerErr) {
      const errMsg = workerErr instanceof Error ? workerErr.message : String(workerErr);
      const isTimeout =
        (workerErr instanceof EditorialWorkerError && workerErr.isTimeout) ||
        /timeout|timed?\s*out|aborted|504/i.test(errMsg);
      await updateEditorialBookStatus(bookRecord.id, 'failed', {
        errorMessage: errMsg,
      });
      return NextResponse.json(
        {
          error: errMsg,
          code: isTimeout ? 'V3_RENDER_TIMEOUT' : 'V3_RENDER_FAILED',
        },
        {
          status: isTimeout ? 504 : 502,
          headers: isTimeout ? { 'Retry-After': '5' } : undefined,
        },
      );
    }

    if (!workerResponse.success || !workerResponse.pdfBuffer) {
      await updateEditorialBookStatus(bookRecord.id, 'failed', {
        errorMessage: 'El compilador de Typst no devolvió un buffer de PDF válido',
      });
      if (scopeIsV3) {
        return NextResponse.json(
          {
            error: 'El compilador editorial v3 no devolvió un buffer de PDF válido',
            code: 'V3_RENDER_FAILED',
          },
          { status: 502 },
        );
      }
      return NextResponse.json(
        { error: 'Error durante la compilación editorial con Typst', code: 'COMPILE_FAILED' },
        { status: 500 },
      );
    }

    // PR 4.7.3 (P1 fail-closed estricto): en libros v3, el worker DEBE certificar conteo completo
    // Y `countsSource === 'typst_query'` (jamás aceptar deterministic_input, undefined, 0 o parcial).
    if (effectiveScopeIsV3) {
      const renderedAplicacionResueltaCount = workerResponse.renderedAplicacionResueltaCount;
      const missingOrPartialCount =
        typeof renderedAplicacionResueltaCount !== 'number' ||
        !Number.isFinite(renderedAplicacionResueltaCount) ||
        renderedAplicacionResueltaCount <= 0 ||
        renderedAplicacionResueltaCount < expectedAplicacionResueltaCount;
      const missingTypstQueryProof = workerResponse.countsSource !== 'typst_query';
      if (missingOrPartialCount || missingTypstQueryProof) {
        const errMsg = missingOrPartialCount
          ? `Render editorial v3 sin bloque Caso Aplicado Resuelto completo: ` +
            `renderedAplicacionResueltaCount=${String(renderedAplicacionResueltaCount)} ` +
            `(esperado >= ${expectedAplicacionResueltaCount})`
          : `Render editorial v3 rechazado: se exige verificación Typst real (countsSource=${String(workerResponse.countsSource ?? 'undefined')}, esperado='typst_query')`;
        logger.error('[api/pdf/libro-editorial] ' + errMsg, {
          planningId,
          editorialBookId: bookRecord.id,
          renderedAplicacionResueltaCount: renderedAplicacionResueltaCount ?? null,
          expectedAplicacionResueltaCount,
          source: workerResponse.source,
        });
        await updateEditorialBookStatus(bookRecord.id, 'failed', {
          errorMessage: errMsg,
        });
        return NextResponse.json(
          {
            error: errMsg,
            code: 'V3_RENDER_FAILED',
            renderedAplicacionResueltaCount: renderedAplicacionResueltaCount ?? null,
            expectedAplicacionResueltaCount,
          },
          { status: 502 },
        );
      }
    }

    // Persistir PDF en Vercel Blob Storage.
    // Nombre de archivo legible para el docente (UAC + bloque) en lugar del
    // UUID de la planeación, conservando un sufijo corto de hash para que el
    // path del blob sea único por contenido (evita que una reexportación
    // sobrescriba el PDF de un registro editorial anterior que referencie la
    // misma URL).
    const uacSlug = sanitizeDocFilename(chapter.uac, 48);
    const bloqueSlug = sanitizeDocFilename(chapter.bloque, 20);
    const friendlyBase = [uacSlug, bloqueSlug].filter(Boolean).join('_');
    const filename = `${friendlyBase || planningId}_editorial_${contentHash.slice(0, 10)}.pdf`;
    const uploadResult = await uploadEditorialPdfToBlob(workerResponse.pdfBuffer, filename);

    // Calcular lomo paramétrico (calibre papel estándar 0.09 mm)
    const spineWidthMm = Number(((workerResponse.pageCount / 2) * 0.09).toFixed(2));

    // Actualizar registro editorial a 'completed'
    const completedRecord = await updateEditorialBookStatus(bookRecord.id, 'completed', {
      pdfStoragePath: uploadResult.url,
      pageCount: workerResponse.pageCount,
      spineWidthMm,
      metadata: {
        sha256: workerResponse.sha256,
        durationMs: workerResponse.durationMs,
        typstPeakMemoryMb: workerResponse.typstPeakMemoryMb,
        nodeHeapDeltaMb: workerResponse.nodeHeapDeltaMb,
        renderedSessionCount: workerResponse.renderedSessionCount,
        renderedProductoIntegradorCount: workerResponse.renderedProductoIntegradorCount,
        renderedAplicacionResueltaCount: workerResponse.renderedAplicacionResueltaCount ?? null,
        countsSource: workerResponse.countsSource ?? null,
        v3Verified: effectiveScopeIsV3 ? workerResponse.countsSource === 'typst_query' : false,
        compileMode: compileModeResolution.mode,
        chunkCount,
        binaryVersion: workerResponse.binaryVersion,
        storageProvider: uploadResult.provider,
      },
    });

    return NextResponse.json(
      {
        success: true,
        cached: false,
        editorialBookId: bookRecord.id,
        status: 'completed',
        downloadUrl: uploadResult.url,
        pageCount: workerResponse.pageCount,
        spineWidthMm,
        compileMode: compileModeResolution.mode,
        chunkCount,
        typstPeakMemoryMb: workerResponse.typstPeakMemoryMb,
        sha256: workerResponse.sha256,
        editorialBook: completedRecord,
      },
      {
        headers: {
          'X-Editorial-Compile-Mode': compileModeResolution.mode,
          'X-Editorial-Chunk-Count': String(chunkCount),
        },
      },
    );
  } catch (error) {
    logger.error('[api/pdf/libro-editorial] Excepción no controlada:', { error });
    return NextResponse.json(
      { success: false, error: 'Error interno en el pipeline editorial', code: 'INTERNAL_ERROR' },
      { status: 500 },
    );
  }
}

/**
 * GET /api/pdf/libro-editorial/[id]
 * Consulta el estado y enlace de descarga del libro editorial de una planeación.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const authResult = await authorizeRequest(request);
    if (!authResult.authorized || authResult.errorResponse) {
      return authResult.errorResponse!;
    }

    const { id: planningId } = await params;

    // A1: Validar propiedad de la planeación ANTES de consultar editorial_books (anti-IDOR)
    if (!authResult.isAdmin) {
      const planning = await getPlanningById(planningId);
      if (!planning) {
        return NextResponse.json(
          { error: 'Planeación no encontrada', code: 'NOT_FOUND' },
          { status: 404 },
        );
      }
      if (!authResult.teacherId || planning.teacher_id !== authResult.teacherId) {
        return NextResponse.json(
          { error: 'No tienes permiso para consultar el libro de esta planeación', code: 'FORBIDDEN' },
          { status: 403 },
        );
      }
    }

    const url = new URL(request.url);
    const contentHash = url.searchParams.get('contentHash');
    const bookId = url.searchParams.get('bookId');

    let book = null;
    if (bookId) {
      book = await getEditorialBookById(bookId);
      if (book && book.planning_id !== planningId) {
        return NextResponse.json(
          { error: 'No tienes permiso para consultar este libro editorial', code: 'FORBIDDEN' },
          { status: 403 },
        );
      }
    } else if (contentHash) {
      book = await getEditorialBookByPlanningAndHash(planningId, contentHash);
    } else {
      book = await getLatestEditorialBookForPlanning(planningId);
    }

    if (!book) {
      return NextResponse.json({
        success: true,
        status: 'idle',
        downloadUrl: null,
        editorialBook: null,
      });
    }

    // El registro más reciente puede ser un `local://` huérfano (escrito en otra instancia
    // contra la BD compartida) ilegible desde aquí. Sin filtro explícito, buscar la copia
    // servible del mismo contenido vigente; si no existe, 404 honesto para re-exportar.
    if (book.status === 'completed' && !(await isEditorialPdfStorageAvailable(book.pdf_storage_path))) {
      if (!bookId && !contentHash) {
        const servable = await getDownloadableEditorialBookForPlanning(planningId);
        if (servable) book = servable;
      }

      if (!(await isEditorialPdfStorageAvailable(book.pdf_storage_path))) {
        logger.warn('[api/pdf/libro-editorial] Libro completado sin PDF descargable:', {
          planningId,
          bookId: book.id,
          pdfStoragePath: book.pdf_storage_path,
        });
        return NextResponse.json(
          {
            error: 'El PDF generado ya no está disponible. Vuelve a exportar el libro.',
            code: 'STORAGE_UNAVAILABLE',
          },
          { status: 404 },
        );
      }
    }

    return NextResponse.json({
      success: true,
      editorialBook: book,
      status: book.status,
      downloadUrl: book.pdf_storage_path,
      pageCount: book.page_count,
      spineWidthMm: book.spine_width_mm,
    });
  } catch (error) {
    logger.error('[api/pdf/libro-editorial] Error en GET:', { error });
    return NextResponse.json(
      { success: false, error: 'Error consultando libro editorial' },
      { status: 500 },
    );
  }
}
