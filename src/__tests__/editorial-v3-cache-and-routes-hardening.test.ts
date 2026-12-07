/**
 * editorial-v3-cache-and-routes-hardening.test.ts
 * Verifica los 4 puntos de la auditoría final de PR #10:
 * 1. POST /api/pdf/libro-editorial/[id]: envía verifyRenderedQueries=true en v3, rechaza fail-closed
 *    countsSource='deterministic_input' y persiste v3Verified/countsSource en metadata.
 * 2. Guard de caché v3 en libro-editorial y unified-editorial-compiler: un registro cacheado sin
 *    certificación typst_query jamás se sirve con 200; fuerza recompilación verificada.
 * 3. GET /api/pdf/libro-bloque/[id]: propaga timeoutMs=85000 (EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS).
 * 4. GET /api/pdf/libro-semestral/[id]: devuelve HTTP 503 WORKER_CAPABILITIES_UNAVAILABLE con Retry-After
 *    cuando /health del worker remoto es inaccesible.
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Planning } from '@/types/planning';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import { PDFDocument } from 'pdf-lib';
import {
  EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EditorialWorkerCapabilitiesUnavailableError,
} from '@/lib/editorial/semestral-chunker';

const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetBlockWorkbook = vi.fn();
const mockGetAllBlockWorkbooks = vi.fn();
const mockGetSubscriptionStatus = vi.fn();
const mockEnforceRateLimit = vi.fn();
const mockGuardActivePrincipal = vi.fn();
const mockIsFeatureEnabled = vi.fn();
const mockDispatchToEditorialWorker = vi.fn();
const mockFetchWorkerTemplateVersion = vi.fn();
const mockFetchWorkerCapabilities = vi.fn();
const mockGetEditorialBookByPlanningAndHash = vi.fn();
const mockCreateEditorialBook = vi.fn();
const mockUpdateEditorialBookStatus = vi.fn();
const mockUploadEditorialPdfToBlob = vi.fn();
const mockReadEditorialPdfFromStorage = vi.fn();
const mockIsEditorialPdfStorageAvailable = vi.fn();
const mockEnsureEditorialPlanCompleteness = vi.fn();
const mockCompileUnifiedEditorialPdf = vi.fn();
const mockCompileSemestralWorkbook = vi.fn();

vi.mock('@/lib/auth', () => ({ auth: () => mockAuth() }));
vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getBlockWorkbook: (...args: unknown[]) => mockGetBlockWorkbook(...args),
  getAllBlockWorkbooks: (...args: unknown[]) => mockGetAllBlockWorkbooks(...args),
  sql: () => vi.fn().mockResolvedValue([]),
}));
vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
}));
vi.mock('@/lib/security/rate-limiter', () => ({
  enforceRateLimit: (...args: unknown[]) => mockEnforceRateLimit(...args),
}));
vi.mock('@/lib/security/tenant-authz', () => ({
  guardActivePrincipal: () => mockGuardActivePrincipal(),
}));
vi.mock('@/lib/platform/feature-flags', () => ({
  featureFlags: {
    isEnabled: (flag: string) => mockIsFeatureEnabled(flag),
  },
}));
vi.mock('@/lib/editorial/worker-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/editorial/worker-client')>(
    '@/lib/editorial/worker-client',
  );
  return {
    ...actual,
    dispatchToEditorialWorker: (...args: unknown[]) => mockDispatchToEditorialWorker(...args),
    fetchEditorialWorkerTemplateVersion: (...args: unknown[]) => mockFetchWorkerTemplateVersion(...args),
    fetchEditorialWorkerCapabilities: (...args: unknown[]) => mockFetchWorkerCapabilities(...args),
  };
});
vi.mock('@/lib/editorial/editorial-db', () => ({
  getEditorialBookByPlanningAndHash: (...args: unknown[]) => mockGetEditorialBookByPlanningAndHash(...args),
  createEditorialBook: (...args: unknown[]) => mockCreateEditorialBook(...args),
  updateEditorialBookStatus: (...args: unknown[]) => mockUpdateEditorialBookStatus(...args),
  getDownloadableEditorialBookForPlanning: vi.fn().mockResolvedValue(null),
  getEditorialBookById: vi.fn().mockResolvedValue(null),
  getLatestEditorialBookForPlanning: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/editorial/blob-storage', () => ({
  uploadEditorialPdfToBlob: (...args: unknown[]) => mockUploadEditorialPdfToBlob(...args),
  readEditorialPdfFromStorage: (...args: unknown[]) => mockReadEditorialPdfFromStorage(...args),
  isEditorialPdfStorageAvailable: (...args: unknown[]) => mockIsEditorialPdfStorageAvailable(...args),
}));
vi.mock('@/lib/editorial/plan-completeness', () => ({
  ensureEditorialPlanCompleteness: (...args: unknown[]) => mockEnsureEditorialPlanCompleteness(...args),
}));
vi.mock('@/lib/editorial/unified-editorial-compiler', async () => {
  const actual = await vi.importActual<typeof import('@/lib/editorial/unified-editorial-compiler')>(
    '@/lib/editorial/unified-editorial-compiler',
  );
  return {
    ...actual,
    compileUnifiedEditorialPdf: (...args: unknown[]) => mockCompileUnifiedEditorialPdf(...args),
  };
});
vi.mock('@/lib/master-workbook-compiler', () => ({
  compileSemestralWorkbook: (...args: unknown[]) => mockCompileSemestralWorkbook(...args),
}));

import { POST as postLibroEditorial } from '@/app/api/pdf/libro-editorial/[id]/route';
import { GET as getLibroBloque } from '@/app/api/pdf/libro-bloque/[id]/route';
import { GET as getLibroSemestral } from '@/app/api/pdf/libro-semestral/[id]/route';

function makeV3Session(num: number): SessionPlan {
  const adapter = getDisciplinaryAdapter('Pensamiento Matemático I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, num)) as {
    sessionPlans: SessionPlan[];
  };
  return parsed.sessionPlans[0]!;
}

function makeV3Workbook(): ActiveWorkTextbook {
  const s1 = makeV3Session(1);
  const s2 = makeV3Session(2);
  return {
    id: 'wb-v3-block-0',
    planningId: '11111111-1111-4111-8111-111111111111',
    blockIndex: 0,
    blockName: 'Bloque 1',
    version: 2,
    contractVersion: 'v3',
    subsystem: 'bge',
    targetPages: 50,
    totalPages: 50,
    totalWords: 32000,
    generatedAt: '2026-12-07T00:00:00.000Z',
    qualityScore: 99,
    qualityWarning: false,
    coverData: {
      title: 'Pensamiento Matemático I',
      subtitle: 'Cuaderno',
      subjectName: 'Pensamiento Matemático I',
      semester: 1,
      blockNumber: 1,
      teacherName: 'Mtro. Prueba',
      schoolName: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
    },
    tableOfContents: [],
    missions: [
      {
        missionIndex: 1,
        title: 'Misión 1: Lógica Matemática',
        coveredSessions: [1, 2],
        wordCount: 3000,
        sessionPlans: [s1, s2],
      } as unknown as ActiveWorkTextbook['missions'][number],
    ],
  } as unknown as ActiveWorkTextbook;
}

describe('Hardening PR #10: libro-editorial v3, caché v3 verificado, timeout libro-bloque 85s y 503 health caído', () => {
  const planningId = '11111111-1111-4111-8111-111111111111';
  const teacherId = '22222222-2222-4222-8222-222222222222';
  const validPdf = Buffer.from('%PDF-1.7\n' + '0'.repeat(200));

  beforeEach(() => {
    vi.resetAllMocks();
    mockIsFeatureEnabled.mockReturnValue(true);
    mockEnforceRateLimit.mockResolvedValue(null);
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({
      id: teacherId,
      email: 'docente@puebla.edu.mx',
      role: 'teacher',
      is_blocked: false,
      school_name: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
      school_zone: '086',
    });
    mockGetSubscriptionStatus.mockResolvedValue({
      hasActiveSubscription: true,
      isAdmin: false,
      tier: 'pro',
    });
    mockGuardActivePrincipal.mockResolvedValue({
      ok: true,
      principal: {
        email: 'docente@puebla.edu.mx',
        teacher: {
          id: teacherId,
          school_name: 'Bachillerato Oficial Puebla',
          cct: '21EBH0001X',
        },
      },
    });
    mockFetchWorkerTemplateVersion.mockResolvedValue('tpl:eb8153ab9fc6c3a6');
    mockFetchWorkerCapabilities.mockResolvedValue({
      reachable: true,
      templateVersion: 'tpl:eb8153ab9fc6c3a6',
      memoryLimitMb: 512,
      typstVersion: 'typst 0.15.1',
      compileTimeoutMs: 180000,
      supportsChunkRender: true,
    });
    mockEnsureEditorialPlanCompleteness.mockResolvedValue({
      workbooksJson: { block_0: { current: makeV3Workbook() } },
      repairedCount: 0,
    });
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Pensamiento Matemático I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Comunidad escolar',
      extracted_data: {},
      content_json: {},
      workbooks_json: { block_0: { current: makeV3Workbook() } },
      status: 'ready',
      created_at: '2026-12-07T00:00:00.000Z',
      updated_at: '2026-12-07T00:00:00.000Z',
    });
    mockCreateEditorialBook.mockResolvedValue({ id: 'book-v3-1', status: 'pending' });
    mockUpdateEditorialBookStatus.mockImplementation(
      async (id: string, status: string, data?: Record<string, unknown>) => ({
        id,
        status,
        pdf_storage_path: data?.pdfStoragePath ?? null,
        page_count: data?.pageCount ?? null,
        spine_width_mm: data?.spineWidthMm ?? null,
        metadata: data?.metadata ?? {},
      }),
    );
    mockUploadEditorialPdfToBlob.mockResolvedValue({
      url: 'https://blob.vercel-storage.com/editorial-books/v3.pdf',
      provider: 'vercel_blob',
    });
    mockIsEditorialPdfStorageAvailable.mockResolvedValue(true);
  });

  it('POST /api/pdf/libro-editorial/[id] envía verifyRenderedQueries=true en v3 y rechaza fail-closed (502) ante countsSource=deterministic_input o undefined', async () => {
    for (const badCountsSource of ['deterministic_input', undefined] as const) {
      mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce(null);
      mockDispatchToEditorialWorker.mockResolvedValueOnce({
        success: true,
        sha256: 'a'.repeat(64),
        pageCount: 10,
        durationMs: 400,
        typstPeakMemoryMb: 280,
        nodeHeapDeltaMb: 2,
        renderedSessionCount: 2,
        renderedProductoIntegradorCount: 2,
        renderedAplicacionResueltaCount: 2,
        ...(badCountsSource ? { countsSource: badCountsSource } : {}),
        binaryVersion: 'typst 0.15.1',
        pdfBuffer: validPdf,
        source: 'remote_worker',
      });

      const req = new NextRequest(`http://localhost:3000/api/pdf/libro-editorial/${planningId}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const res = await postLibroEditorial(req, { params: Promise.resolve({ id: planningId }) });
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.code).toBe('V3_RENDER_FAILED');
      expect(body.error).toContain("esperado='typst_query'");
    }
    expect(mockDispatchToEditorialWorker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ verifyRenderedQueries: true }),
    );
  });

  it('POST /api/pdf/libro-editorial/[id] compila 72 sesiones (3 bloques × 24) en modo chunked con presupuesto extendido (240s/300s) y rechaza con 503 si /health cae', async () => {
    const makeBlock24 = (blockIdx: number): ActiveWorkTextbook => {
      const plans: SessionPlan[] = [];
      for (let s = 1; s <= 24; s++) plans.push(makeV3Session(s));
      return {
        ...makeV3Workbook(),
        id: `wb-72-${blockIdx}`,
        blockIndex: blockIdx,
        blockName: `Bloque ${blockIdx + 1}`,
        missions: [
          {
            missionIndex: blockIdx + 1,
            title: `Misión ${blockIdx + 1}: Reto Semestral`,
            coveredSessions: Array.from({ length: 24 }, (_, i) => i + 1),
            wordCount: 30000,
            sessionPlans: plans,
          } as unknown as ActiveWorkTextbook['missions'][number],
        ],
      };
    };
    const workbooks72 = {
      block_0: { current: makeBlock24(0) },
      block_1: { current: makeBlock24(1) },
      block_2: { current: makeBlock24(2) },
    };
    mockEnsureEditorialPlanCompleteness.mockResolvedValue({
      workbooksJson: workbooks72,
      repairedCount: 0,
    });
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Pensamiento Matemático I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Comunidad escolar',
      extracted_data: {},
      content_json: {},
      workbooks_json: workbooks72,
      status: 'ready',
      created_at: '2026-12-07T00:00:00.000Z',
      updated_at: '2026-12-07T00:00:00.000Z',
    });

    const prevWorkerUrl = process.env.EDITORIAL_WORKER_URL;
    process.env.EDITORIAL_WORKER_URL = 'https://sigpda-editorial-worker.example.test';
    try {
      // Construir un PDF real válido de 20 págs por chunk para probar la fusión real de 3 chunks
      const makeRealPdfBytes = async (pages: number) => {
        const doc = await PDFDocument.create({ updateMetadata: false });
        for (let i = 0; i < pages; i++) doc.addPage();
        return Buffer.from(await doc.save());
      };
      const chunkPdf = await makeRealPdfBytes(20);

      mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce(null);
      mockDispatchToEditorialWorker.mockImplementation(async (ch: { sesiones: unknown[] }) => ({
        success: true,
        sha256: 'f'.repeat(64),
        pageCount: 20,
        durationMs: 18000,
        typstPeakMemoryMb: 288,
        nodeHeapDeltaMb: 2,
        renderedSessionCount: ch.sesiones.length,
        renderedProductoIntegradorCount: ch.sesiones.length,
        renderedAplicacionResueltaCount: ch.sesiones.length,
        countsSource: 'typst_query',
        binaryVersion: 'typst 0.15.1',
        pdfBuffer: chunkPdf,
        source: 'remote_worker',
      }));

      const req72 = new NextRequest(`http://localhost:3000/api/pdf/libro-editorial/${planningId}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const res72 = await postLibroEditorial(req72, { params: Promise.resolve({ id: planningId }) });
      const body72 = await res72.json();

      expect(res72.status).toBe(200);
      expect(body72.pageCount).toBe(60);
      expect(body72.compileMode).toBe('chunked');
      expect(body72.chunkCount).toBe(3);
      expect(res72.headers.get('X-Editorial-Compile-Mode')).toBe('chunked');
      expect(res72.headers.get('X-Editorial-Chunk-Count')).toBe('3');
      // 3 chunks de 24 sesiones, NO 1 llamada single-pass de 72 sesiones
      expect(mockDispatchToEditorialWorker).toHaveBeenCalledTimes(3);
      const firstCallOpts = mockDispatchToEditorialWorker.mock.calls[0]![1] as {
        timeoutMs: number;
        verifyRenderedQueries: boolean;
      };
      expect(firstCallOpts.verifyRenderedQueries).toBe(true);
      expect(firstCallOpts.timeoutMs).toBeGreaterThan(180000);
      expect(firstCallOpts.timeoutMs).toBeLessThanOrEqual(EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS);
      expect(mockUpdateEditorialBookStatus).toHaveBeenCalledWith(
        'book-v3-1',
        'completed',
        expect.objectContaining({
          metadata: expect.objectContaining({
            compileMode: 'chunked',
            chunkCount: 3,
            countsSource: 'typst_query',
            v3Verified: true,
          }),
        }),
      );

      // Si /health no responde en 72 sesiones -> 503 WORKER_CAPABILITIES_UNAVAILABLE (0 llamadas a /compile)
      mockDispatchToEditorialWorker.mockClear();
      mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce(null);
      mockFetchWorkerCapabilities.mockResolvedValueOnce({
        reachable: false,
        templateVersion: null,
        memoryLimitMb: null,
        typstVersion: null,
        compileTimeoutMs: null,
        supportsChunkRender: null,
      });
      const req503 = new NextRequest(`http://localhost:3000/api/pdf/libro-editorial/${planningId}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const res503 = await postLibroEditorial(req503, { params: Promise.resolve({ id: planningId }) });
      const body503 = await res503.json();
      expect(res503.status).toBe(503);
      expect(body503.code).toBe('WORKER_CAPABILITIES_UNAVAILABLE');
      expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();
    } finally {
      if (prevWorkerUrl !== undefined) process.env.EDITORIAL_WORKER_URL = prevWorkerUrl;
      else delete process.env.EDITORIAL_WORKER_URL;
    }
  });

  it('POST /api/pdf/libro-editorial/[id] ignora caché v3 sin certificación typst_query y recompila; sirve caché solo si v3Verified=true', async () => {
    // 1) Caché envenenada/sin metadata verificada -> NO sirve caché, recompila con verifyRenderedQueries=true
    mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce({
      id: 'unverified-v3-cache',
      planning_id: planningId,
      workbook_id: 'old_wb',
      content_hash: 'some-hash',
      metadata: { countsSource: 'deterministic_input', renderedAplicacionResueltaCount: 2 },
      pdf_storage_path: 'https://blob.vercel-storage.com/editorial-books/unverified.pdf',
      page_count: 10,
      spine_width_mm: 0.45,
      status: 'completed',
    });
    mockDispatchToEditorialWorker.mockResolvedValueOnce({
      success: true,
      sha256: 'b'.repeat(64),
      pageCount: 10,
      durationMs: 420,
      typstPeakMemoryMb: 280,
      nodeHeapDeltaMb: 2,
      renderedSessionCount: 2,
      renderedProductoIntegradorCount: 2,
      renderedAplicacionResueltaCount: 2,
      countsSource: 'typst_query',
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: validPdf,
      source: 'remote_worker',
    });

    const req1 = new NextRequest(`http://localhost:3000/api/pdf/libro-editorial/${planningId}`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const res1 = await postLibroEditorial(req1, { params: Promise.resolve({ id: planningId }) });
    const body1 = await res1.json();
    expect(res1.status).toBe(200);
    expect(body1.cached).toBe(false);
    expect(mockDispatchToEditorialWorker).toHaveBeenCalledTimes(1);
    expect(mockUpdateEditorialBookStatus).toHaveBeenCalledWith(
      'book-v3-1',
      'completed',
      expect.objectContaining({
        metadata: expect.objectContaining({
          countsSource: 'typst_query',
          v3Verified: true,
        }),
      }),
    );

    // 2) Caché certificada con typst_query + v3Verified=true -> devuelve cached=true sin recompilar
    mockDispatchToEditorialWorker.mockClear();
    mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce({
      id: 'verified-v3-cache',
      planning_id: planningId,
      workbook_id: 'verified_wb',
      content_hash: 'some-hash',
      metadata: {
        countsSource: 'typst_query',
        v3Verified: true,
        renderedAplicacionResueltaCount: 2,
      },
      pdf_storage_path: 'https://blob.vercel-storage.com/editorial-books/verified.pdf',
      page_count: 10,
      spine_width_mm: 0.45,
      status: 'completed',
    });

    const req2 = new NextRequest(`http://localhost:3000/api/pdf/libro-editorial/${planningId}`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const res2 = await postLibroEditorial(req2, { params: Promise.resolve({ id: planningId }) });
    const body2 = await res2.json();
    expect(res2.status).toBe(200);
    expect(body2.cached).toBe(true);
    expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();
  });

  it('unified-editorial-compiler rechaza cache-hit v3 sin certificación typst_query y recompila', async () => {
    const { compileUnifiedEditorialPdf: realCompileUnified } = await vi.importActual<
      typeof import('@/lib/editorial/unified-editorial-compiler')
    >('@/lib/editorial/unified-editorial-compiler');

    mockGetEditorialBookByPlanningAndHash.mockResolvedValueOnce({
      id: 'stale-unverified-v3',
      planning_id: planningId,
      workbook_id: 'v2-block-0',
      content_hash: 'h',
      // v3Verified:true SIN countsSource:'typst_query' (countsSource:undefined) DEBE rechazarse
      metadata: { v3Verified: true, renderedAplicacionResueltaCount: 2 },
      pdf_storage_path: 'https://blob.vercel-storage.com/editorial-books/unverified-block.pdf',
      page_count: 10,
      status: 'completed',
    });
    mockDispatchToEditorialWorker.mockResolvedValueOnce({
      success: true,
      sha256: 'c'.repeat(64),
      pageCount: 10,
      durationMs: 390,
      typstPeakMemoryMb: 275,
      nodeHeapDeltaMb: 1,
      renderedSessionCount: 2,
      renderedProductoIntegradorCount: 2,
      renderedAplicacionResueltaCount: 2,
      countsSource: 'typst_query',
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: validPdf,
      source: 'remote_worker',
    });

    const wb = makeV3Workbook();
    const res = await realCompileUnified({
      planningId,
      planning: {
        id: planningId,
        teacherId,
        uacName: 'Pensamiento Matemático I',
        semester: 1,
        component: 'fundamental',
        curriculumName: 'MCCEMS',
        paecContext: 'Comunidad escolar',
        status: 'ready',
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      } as unknown as Planning,
      blockIndex: 0,
      workbooksMap: { block_0: { current: wb } },
      fallbackWorkbook: wb,
      forceV2: true,
      timeoutMs: EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
    });

    expect(res.cached).toBe(false);
    expect(res.engine).toBe('typst');
    expect(mockReadEditorialPdfFromStorage).not.toHaveBeenCalled();
      expect(mockDispatchToEditorialWorker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        timeoutMs: 80000,
        verifyRenderedQueries: true,
      }),
    );
  });

  it('GET /api/pdf/libro-bloque/[id] propaga timeoutMs=80000 (EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS dentro de maxDuration=120)', async () => {
    mockGetBlockWorkbook.mockResolvedValueOnce(makeV3Workbook());
    mockCompileUnifiedEditorialPdf.mockResolvedValueOnce({
      pdfBuffer: validPdf,
      engine: 'typst',
      cached: false,
      rolloutDecision: 'v2_allowlist',
    });

    const req = new NextRequest(`http://localhost:3000/api/pdf/libro-bloque/${planningId}?blockIndex=0`);
    const res = await getLibroBloque(req, { params: Promise.resolve({ id: planningId }) });

    expect(res.status).toBe(200);
    expect(EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS).toBe(80000);
    expect(mockCompileUnifiedEditorialPdf).toHaveBeenCalledWith(
      expect.objectContaining({
        planningId,
        blockIndex: 0,
        timeoutMs: 80000,
      }),
    );
  });

  it('GET /api/pdf/libro-semestral/[id] devuelve HTTP 503 WORKER_CAPABILITIES_UNAVAILABLE con Retry-After cuando /health falla', async () => {
    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new EditorialWorkerCapabilitiesUnavailableError(),
    );

    const req = new NextRequest(`http://localhost:3000/api/pdf/libro-semestral/${planningId}`);
    const res = await getLibroSemestral(req, { params: Promise.resolve({ id: planningId }) });
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('10');
    expect(body.code).toBe('WORKER_CAPABILITIES_UNAVAILABLE');
  });
});
