/**
 * editorial-v3-contract-and-failclosed.test.ts — PR 4.7.3:
 * - `?contract=v3` -> HTTP 422 (`V3_CONTRACT_REQUIRED`) en las 5 rutas de exportación sobre libros v2.
 * - Sin `?contract=v3`, los libros v2 siguen exportando 200 sin regresión.
 * - Cero fallback silencioso a renderizadores legados (`renderWorkbookToPdf` / `renderWorkbookToDocx`)
 *   cuando falla el render editorial de un libro v3 -> HTTP 502 / 504 (`V3_RENDER_FAILED` / `V3_RENDER_TIMEOUT`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';
import type { Planning } from '@/types/planning';

const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetBlockWorkbook = vi.fn();
const mockGetAllBlockWorkbooks = vi.fn();
const mockGetSubscriptionStatus = vi.fn();
const mockEnsureEditorialPlanCompleteness = vi.fn();
const mockRenderWorkbookToPdf = vi.fn();
const mockRenderWorkbookToDocx = vi.fn();
const mockDispatchToEditorialWorker = vi.fn();
const mockRefundUsageQuota = vi.fn().mockResolvedValue(undefined);
const mockCreateEditorialBook = vi.fn().mockResolvedValue({ id: 'eb-1' });
const mockUpdateEditorialBookStatus = vi.fn().mockResolvedValue({ id: 'eb-1', status: 'failed' });

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/db', () => ({
  sql: () => vi.fn().mockResolvedValue([]),
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getBlockWorkbook: (...args: unknown[]) => mockGetBlockWorkbook(...args),
  getAllBlockWorkbooks: (...args: unknown[]) => mockGetAllBlockWorkbooks(...args),
  getLatestGenerationJob: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
}));

vi.mock('@/lib/editorial/plan-completeness', () => ({
  ensureEditorialPlanCompleteness: (...args: unknown[]) => mockEnsureEditorialPlanCompleteness(...args),
}));

vi.mock('@/lib/pdf-workbook-renderer', () => ({
  renderWorkbookToPdf: (...args: unknown[]) => mockRenderWorkbookToPdf(...args),
}));

vi.mock('@/lib/docx-workbook-renderer', () => ({
  renderWorkbookToDocx: (...args: unknown[]) => mockRenderWorkbookToDocx(...args),
}));

vi.mock('@/lib/editorial/worker-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/editorial/worker-client')>(
    '@/lib/editorial/worker-client',
  );
  return {
    ...actual,
    fetchEditorialWorkerTemplateVersion: vi.fn().mockResolvedValue('tpl:test'),
    dispatchToEditorialWorker: (...args: unknown[]) => mockDispatchToEditorialWorker(...args),
  };
});

vi.mock('@/lib/editorial/editorial-db', () => ({
  getEditorialBookByPlanningAndHash: vi.fn().mockResolvedValue(null),
  createEditorialBook: (...args: unknown[]) => mockCreateEditorialBook(...args),
  updateEditorialBookStatus: (...args: unknown[]) => mockUpdateEditorialBookStatus(...args),
  getEditorialBookById: vi.fn().mockResolvedValue(null),
  getLatestEditorialBookForPlanning: vi.fn().mockResolvedValue(null),
  getDownloadableEditorialBookForPlanning: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/editorial/rollout-policy', () => ({
  evaluateEditorialRollout: vi.fn(() => ({
    useV2: true,
    shadowMode: false,
    decision: 'flag_on',
  })),
}));

vi.mock('@/lib/platform/usage-quota-guard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform/usage-quota-guard')>(
    '@/lib/platform/usage-quota-guard',
  );
  return {
    ...actual,
    acquireEditorialConcurrencyLock: vi.fn().mockResolvedValue({ acquired: true, lockId: 'lock-test' }),
    enforceUsageQuota: vi.fn().mockResolvedValue({ allowed: true, alreadyCounted: false }),
    refundUsageQuota: (...args: unknown[]) => mockRefundUsageQuota(...args),
    releaseEditorialConcurrencyLock: vi.fn().mockResolvedValue(undefined),
    releaseEditorialLockOnAbort: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@/lib/db/usage-quotas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/usage-quotas')>();
  return {
    ...actual,
    recordEditorialEngineTelemetry: vi.fn().mockResolvedValue(undefined),
  };
});

import { featureFlags } from '@/lib/platform/feature-flags';
import {
  V3ContractUpgradeRequiredError,
  V3EditorialRenderError,
  findLegacyV2BlocksInScope,
  findLegacyV2SessionsInScope,
} from '@/lib/editorial/compose-student-sessions';
import {
  isWorkbookFullyV3,
  resolveWorkbookContractVersion,
} from '@/lib/editorial/student-content-model';
import { compileUnifiedEditorialPdf } from '@/lib/editorial/unified-editorial-compiler';
import { compileUnifiedEditorialDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { EditorialWorkerError } from '@/lib/editorial/worker-client';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import { GET as getPdfBloque } from '@/app/api/pdf/libro-bloque/[id]/route';
import { GET as getDocxBloque } from '@/app/api/docx/libro-bloque/[id]/route';
import { GET as getPdfSemestral } from '@/app/api/pdf/libro-semestral/[id]/route';
import { GET as getDocxSemestral } from '@/app/api/docx/libro-semestral/[id]/route';
import { POST as postPdfEditorial } from '@/app/api/pdf/libro-editorial/[id]/route';

function makeSession(contract: 'v2' | 'v3', sessionNumber = 1): SessionPlan {
  const adapter = getDisciplinaryAdapter('Cultura Digital I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, sessionNumber)) as {
    sessionPlans: SessionPlan[];
  };
  const plan = parsed.sessionPlans[0]!;
  if (contract === 'v2') {
    delete plan.contractVersion;
    delete plan.aplicacionResuelta;
  }
  return plan;
}

function makeWorkbook(contract: 'v2' | 'v3', blockIndex = 0): ActiveWorkTextbook {
  const session = makeSession(contract, 1);
  return {
    id: `wb-${contract}-${blockIndex}`,
    planningId: 'pl-473',
    blockIndex,
    blockName: `Bloque ${blockIndex + 1}`,
    version: 1,
    ...(contract === 'v3' ? { contractVersion: 'v3' as const } : {}),
    subsystem: 'bge',
    targetPages: 50,
    totalPages: 50,
    totalWords: 1250,
    generatedAt: '2026-12-01T20:00:00.000Z',
    qualityScore: 95,
    qualityWarning: false,
    coverData: {
      title: 'Libro de Texto',
      subtitle: 'Cultura Digital I',
      subjectName: 'Cultura Digital I',
      semester: 1,
      blockNumber: blockIndex + 1,
      teacherName: 'Mtro. Prueba',
      schoolName: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
      paecProjectName: 'Seguridad digital escolar',
    },
    tableOfContents: [],
    missions: [
      {
        missionIndex: 1,
        title: 'Misión 1',
        coveredSessions: [1],
        sessionTopic: 'Tema 1',
        sessionFocus: 'Foco 1',
        phenomenonHook: { story: 'Historia real escolar', detonatingQuestion: '¿Cómo resolverlo?' },
        conceptZero: { physicalAnalogy: 'Analogía real', coreExplanation: 'Explicación real' },
        iDoSection: { stepByStepDemo: 'Demo paso a paso' },
        weDoSection: { guidedPractice: 'Práctica guiada', workbookElements: [] },
        youDoSection: { autonomousChallenge: 'Reto autónomo', workbookElements: [] },
        troubleshooting: [],
        formativeCheckpoint: { question: '¿Qué aprendiste?', reflectionPrompts: [], criteriaChecklist: [] },
        sessionPlans: [session],
        wordCount: 1250,
      },
    ],
    projectSection: {
      artifactName: 'Manual escolar de higiene digital',
      communityUtility: 'Protege las cuentas estudiantiles del laboratorio escolar.',
      phases: [
        {
          phaseNum: 1,
          title: 'Fase 1: Diagnóstico',
          allocatedHours: 2,
          deliverables: ['Bitácora de auditoría'],
          instructions: 'Revisa las estaciones del laboratorio escolar y documenta los hallazgos.',
        },
      ],
      technicalSpecs: ['Sin contraseñas por defecto'],
      acceptanceCriteria: ['100% de estaciones verificadas'],
    },
    evaluationSection: {
      source: 'generated_fresh',
      rubric: [],
      checklist: [],
      criticalThinkingQuiz: [],
      metacognitiveReflection: { prompts: ['¿Qué aprendiste en este bloque?'] },
    },
  };
}

function makeMixedWorkbook(blockIndex = 0): ActiveWorkTextbook {
  const base = makeWorkbook('v3', blockIndex);
  const s1V3 = makeSession('v3', 1);
  const s2V2 = makeSession('v2', 2);
  return {
    ...base,
    id: `wb-mixed-${blockIndex}`,
    contractVersion: 'v3',
    missions: [
      {
        ...base.missions[0]!,
        coveredSessions: [1, 2],
        sessionPlans: [s1V3, s2V2],
      },
    ],
  };
}

function makeMultiSessionV3Workbook(sessionCount: number, blockIndex = 0): ActiveWorkTextbook {
  const base = makeWorkbook('v3', blockIndex);
  const sessions = Array.from({ length: sessionCount }, (_, idx) => makeSession('v3', idx + 1));
  return {
    ...base,
    id: `wb-v3-${sessionCount}-${blockIndex}`,
    contractVersion: 'v3',
    missions: [
      {
        ...base.missions[0]!,
        coveredSessions: sessions.map((s) => s.sessionNumber),
        sessionPlans: sessions,
      },
    ],
  };
}

const SAMPLE_PLANNING: Planning = {
  id: 'pl-473',
  teacherId: 'teacher-1',
  uacName: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculumName: 'MCCEMS',
  paecContext: 'Seguridad digital escolar',
  extractedData: null,
  contentJson: null,
  status: 'generated',
  createdAt: new Date('2026-12-01T20:00:00.000Z'),
  updatedAt: new Date('2026-12-01T20:00:00.000Z'),
};

describe('PR 4.7.3 — ?contract=v3 (422 en v2) y cero fallback silencioso ante fallo de render v3', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    featureFlags.clearAllOverrides();
    featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({
      id: 'teacher-1',
      email: 'docente@puebla.edu.mx',
      school_name: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
    });
    mockGetSubscriptionStatus.mockResolvedValue({ hasActiveSubscription: true, isAdmin: false });
    mockEnsureEditorialPlanCompleteness.mockImplementation(
      async (input: { workbooksJson: unknown }) => ({ mode: 'noop', workbooksJson: input.workbooksJson }),
    );
    mockRenderWorkbookToPdf.mockResolvedValue(Buffer.from('%PDF-legacy-fallback'));
    mockRenderWorkbookToDocx.mockResolvedValue(Buffer.from('PK-legacy-docx-fallback'));
    mockDispatchToEditorialWorker.mockResolvedValue({
      success: true,
      sha256: 'b'.repeat(64),
      pageCount: 4,
      durationMs: 120,
      typstPeakMemoryMb: null,
      nodeHeapDeltaMb: 1,
      renderedSessionCount: 1,
      renderedProductoIntegradorCount: 1,
      renderedAplicacionResueltaCount: 1,
      countsSource: 'typst_query',
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: Buffer.from('%PDF-1.7\n' + 'x'.repeat(200)),
      source: 'remote_worker',
    });
  });

  afterEach(() => {
    featureFlags.clearAllOverrides();
  });

  it('?contract=v3 devuelve HTTP 422 V3_CONTRACT_REQUIRED en las 5 rutas cuando el libro sigue en v2; sin ?contract=v3 sigue devolviendo 200', async () => {
    const v2Wb = makeWorkbook('v2', 0);
    mockGetPlanningById.mockResolvedValue({
      id: 'pl-473',
      teacher_id: 'teacher-1',
      uac_name: 'Cultura Digital I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Seguridad digital escolar',
      extracted_data: null,
      content_json: null,
      metodologia_activa: null,
      workbooks_json: { block_0: { current: v2Wb } },
      status: 'generated',
      created_at: '2026-12-01T20:00:00.000Z',
      updated_at: '2026-12-01T20:00:00.000Z',
    });
    mockGetBlockWorkbook.mockResolvedValue(v2Wb);
    mockGetAllBlockWorkbooks.mockResolvedValue({ block_0: { current: v2Wb } });

    // 1) GET /api/pdf/libro-bloque/[id]?blockIndex=0&contract=v3 -> 422
    const r1 = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-473?blockIndex=0&contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r1.status).toBe(422);
    const b1 = await r1.json();
    expect(b1.code).toBe('V3_CONTRACT_REQUIRED');
    expect(b1.currentContract).toBe('v2');
    expect(b1.legacyBlocks).toEqual(['block_0']);

    // 2) GET /api/docx/libro-bloque/[id]?blockIndex=0&contract=v3 -> 422
    const r2 = await getDocxBloque(
      new NextRequest('http://localhost/api/docx/libro-bloque/pl-473?blockIndex=0&contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r2.status).toBe(422);
    expect((await r2.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 3) GET /api/pdf/libro-semestral/[id]?contract=v3 -> 422
    const r3 = await getPdfSemestral(
      new NextRequest('http://localhost/api/pdf/libro-semestral/pl-473?contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r3.status).toBe(422);
    expect((await r3.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 4) GET /api/docx/libro-semestral/[id]?contract=v3 -> 422
    const r4 = await getDocxSemestral(
      new NextRequest('http://localhost/api/docx/libro-semestral/pl-473?contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r4.status).toBe(422);
    expect((await r4.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 5) POST /api/pdf/libro-editorial/[id]?contract=v3 -> 422
    const r5 = await postPdfEditorial(
      new NextRequest('http://localhost/api/pdf/libro-editorial/pl-473?contract=v3', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r5.status).toBe(422);
    expect((await r5.json()).code).toBe('V3_CONTRACT_REQUIRED');
    expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();

    // 6) Sin `?contract=v3`, el mismo libro v2 sigue exportando con HTTP 200 (cero regresiones v2)
    const okV2 = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-473?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(okV2.status).toBe(200);
    expect(mockDispatchToEditorialWorker).toHaveBeenCalledTimes(1);
  });

  it('elimina fallback silencioso a legado en fallo de render PDF v3: lanza V3EditorialRenderError (502/504) y ruta HTTP devuelve 502/504 sin llamar a renderWorkbookToPdf', async () => {
    const v3Wb = makeWorkbook('v3', 0);
    mockGetPlanningById.mockResolvedValue({
      id: 'pl-473',
      teacher_id: 'teacher-1',
      uac_name: 'Cultura Digital I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Seguridad digital escolar',
      extracted_data: null,
      content_json: null,
      metodologia_activa: null,
      workbooks_json: { block_0: { current: v3Wb } },
      status: 'generated',
      created_at: '2026-12-01T20:00:00.000Z',
      updated_at: '2026-12-01T20:00:00.000Z',
    });
    mockGetBlockWorkbook.mockResolvedValue(v3Wb);

    // 1) Error 502 del worker en libro v3 -> V3_RENDER_FAILED (502), 0 llamadas a jsPDF legado
    mockDispatchToEditorialWorker.mockRejectedValueOnce(
      new EditorialWorkerError('Worker retornó status 502: Bad Gateway', {
        statusCode: 502,
        isTimeout: false,
        isTransient: true,
        attempts: 3,
      }),
    );

    const res502 = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-473?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(res502.status).toBe(502);
    const body502 = await res502.json();
    expect(body502.code).toBe('V3_RENDER_FAILED');
    expect(body502.format).toBe('pdf');
    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
    expect(mockRefundUsageQuota).toHaveBeenCalledTimes(1);

    // 1b) POST /api/pdf/libro-editorial/[id] con timeout del worker -> 504 V3_RENDER_TIMEOUT
    mockDispatchToEditorialWorker.mockRejectedValueOnce(
      new EditorialWorkerError('Timeout agotado en worker', {
        statusCode: 504,
        isTimeout: true,
        isTransient: true,
        attempts: 1,
      }),
    );
    const editorialTimeout = await postPdfEditorial(
      new NextRequest('http://localhost/api/pdf/libro-editorial/pl-473', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(editorialTimeout.status).toBe(504);
    expect((await editorialTimeout.json()).code).toBe('V3_RENDER_TIMEOUT');

    // 2) Timeout del worker en libro v3 -> V3_RENDER_TIMEOUT (504), 0 llamadas a jsPDF legado
    mockDispatchToEditorialWorker.mockRejectedValueOnce(
      new EditorialWorkerError('Presupuesto agotado (timeout)', {
        statusCode: 504,
        isTimeout: true,
        isTransient: true,
        attempts: 1,
      }),
    );
    await expect(
      compileUnifiedEditorialPdf({
        planningId: 'pl-473',
        planning: SAMPLE_PLANNING,
        blockIndex: 0,
        workbooksMap: { block_0: { current: v3Wb } },
        fallbackWorkbook: v3Wb,
        skipCache: true,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof V3EditorialRenderError &&
        err.statusCode === 504 &&
        err.code === 'V3_RENDER_TIMEOUT'
      );
    });
    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();

    // 3) En contraste, un libro v2 legado ante fallo de worker SÍ conserva su fallback a jsPDF
    const v2Wb = makeWorkbook('v2', 0);
    mockDispatchToEditorialWorker.mockRejectedValueOnce(new Error('Worker 502 temporal'));
    const fallbackV2 = await compileUnifiedEditorialPdf({
      planningId: 'pl-473',
      planning: SAMPLE_PLANNING,
      blockIndex: 0,
      workbooksMap: { block_0: { current: v2Wb } },
      fallbackWorkbook: v2Wb,
      skipCache: true,
    });
    expect(fallbackV2.engine).toBe('jspdf_fallback');
    expect(mockRenderWorkbookToPdf).toHaveBeenCalledTimes(1);
  });

  it('elimina fallback silencioso a legado en fallo de render DOCX v3 y conserva fallback solo para v2', async () => {
    const v3Wb = makeWorkbook('v3', 0);

    await expect(
      compileUnifiedEditorialDocx({
        planningId: 'pl-473',
        planning: SAMPLE_PLANNING,
        blockIndex: 0,
        workbooksMap: { block_0: { current: v3Wb } },
        fallbackWorkbook: v3Wb,
        renderChapterOverride: async () => {
          throw new Error('Error de empaquetado OOXML');
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof V3EditorialRenderError &&
        err.statusCode === 502 &&
        err.code === 'V3_RENDER_FAILED' &&
        err.format === 'docx'
      );
    });
    expect(mockRenderWorkbookToDocx).not.toHaveBeenCalled();

    // En compendio mixto (block_0 v3 + block_1 v2) con ?contract=v3 -> 422 V3_CONTRACT_REQUIRED indicando block_1
    const v2Wb = makeWorkbook('v2', 1);
    await expect(
      compileUnifiedEditorialDocx({
        planningId: 'pl-473',
        planning: SAMPLE_PLANNING,
        workbooksMap: { block_0: { current: v3Wb }, block_1: { current: v2Wb } },
        fallbackWorkbook: v3Wb,
        requiredContract: 'v3',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof V3ContractUpgradeRequiredError &&
        err.statusCode === 422 &&
        err.legacyBlocks.length === 1 &&
        err.legacyBlocks[0] === 'block_1'
      );
    });
  });

  it('P1 fail-closed: si el worker devuelve renderedAplicacionResueltaCount 0, undefined o parcial en v3, falla con 502 V3_RENDER_FAILED, marca editorial_books=failed y no usa fallback legado', async () => {
    const v3TwoSessions = makeMultiSessionV3Workbook(2, 0);
    mockGetPlanningById.mockResolvedValue({
      id: 'pl-473',
      teacher_id: 'teacher-1',
      uac_name: 'Cultura Digital I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Seguridad digital escolar',
      extracted_data: null,
      content_json: null,
      metodologia_activa: null,
      workbooks_json: { block_0: { current: v3TwoSessions } },
      status: 'generated',
      created_at: '2026-12-01T20:00:00.000Z',
      updated_at: '2026-12-01T20:00:00.000Z',
    });
    mockGetBlockWorkbook.mockResolvedValue(v3TwoSessions);

    const basePdf = Buffer.from('%PDF-1.7\n' + 'x'.repeat(200));

    // A) compileUnifiedEditorialPdf + /api/pdf/libro-bloque con renderedAplicacionResueltaCount = 0
    mockDispatchToEditorialWorker.mockResolvedValueOnce({
      success: true,
      sha256: 'c'.repeat(64),
      pageCount: 4,
      durationMs: 110,
      typstPeakMemoryMb: null,
      nodeHeapDeltaMb: 1,
      renderedSessionCount: 2,
      renderedProductoIntegradorCount: 2,
      renderedAplicacionResueltaCount: 0,
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: basePdf,
      source: 'remote_worker',
    });
    const resBloqueZero = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-473?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(resBloqueZero.status).toBe(502);
    expect((await resBloqueZero.json()).code).toBe('V3_RENDER_FAILED');
    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
    expect(mockUpdateEditorialBookStatus).toHaveBeenCalledWith(
      'eb-1',
      'failed',
      expect.objectContaining({ errorMessage: expect.stringContaining('renderedAplicacionResueltaCount=0') }),
    );
    expect(mockRefundUsageQuota).toHaveBeenCalledTimes(1);

    // B) compileUnifiedEditorialPdf con renderedAplicacionResueltaCount = undefined
    mockUpdateEditorialBookStatus.mockClear();
    mockDispatchToEditorialWorker.mockResolvedValueOnce({
      success: true,
      sha256: 'd'.repeat(64),
      pageCount: 4,
      durationMs: 110,
      typstPeakMemoryMb: null,
      nodeHeapDeltaMb: 1,
      renderedSessionCount: 2,
      renderedProductoIntegradorCount: 2,
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: basePdf,
      source: 'remote_worker',
    });
    await expect(
      compileUnifiedEditorialPdf({
        planningId: 'pl-473',
        planning: SAMPLE_PLANNING,
        blockIndex: 0,
        workbooksMap: { block_0: { current: v3TwoSessions } },
        fallbackWorkbook: v3TwoSessions,
        skipCache: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof V3EditorialRenderError &&
        err.statusCode === 502 &&
        err.code === 'V3_RENDER_FAILED',
    );
    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
    expect(mockUpdateEditorialBookStatus).toHaveBeenCalledWith(
      'eb-1',
      'failed',
      expect.objectContaining({ errorMessage: expect.stringContaining('renderedAplicacionResueltaCount=undefined') }),
    );

    // C) compileUnifiedEditorialPdf con conteo parcial (1 < 2 sesiones v3)
    mockDispatchToEditorialWorker.mockResolvedValueOnce({
      success: true,
      sha256: 'e'.repeat(64),
      pageCount: 4,
      durationMs: 110,
      typstPeakMemoryMb: null,
      nodeHeapDeltaMb: 1,
      renderedSessionCount: 2,
      renderedProductoIntegradorCount: 2,
      renderedAplicacionResueltaCount: 1,
      binaryVersion: 'typst 0.15.1',
      pdfBuffer: basePdf,
      source: 'remote_worker',
    });
    await expect(
      compileUnifiedEditorialPdf({
        planningId: 'pl-473',
        planning: SAMPLE_PLANNING,
        blockIndex: 0,
        workbooksMap: { block_0: { current: v3TwoSessions } },
        fallbackWorkbook: v3TwoSessions,
        skipCache: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof V3EditorialRenderError &&
        err.statusCode === 502 &&
        err.code === 'V3_RENDER_FAILED',
    );

    // D) POST /api/pdf/libro-editorial/[id] con worker devolviendo 0 y undefined -> 502 V3_RENDER_FAILED + editorial_books=failed
    for (const badCount of [0, undefined] as const) {
      mockUpdateEditorialBookStatus.mockClear();
      mockDispatchToEditorialWorker.mockResolvedValueOnce({
        success: true,
        sha256: 'f'.repeat(64),
        pageCount: 4,
        durationMs: 110,
        typstPeakMemoryMb: null,
        nodeHeapDeltaMb: 1,
        renderedSessionCount: 2,
        renderedProductoIntegradorCount: 2,
        ...(badCount !== undefined ? { renderedAplicacionResueltaCount: badCount } : {}),
        binaryVersion: 'typst 0.15.1',
        pdfBuffer: basePdf,
        source: 'remote_worker',
      });
      const resEditorial = await postPdfEditorial(
        new NextRequest('http://localhost/api/pdf/libro-editorial/pl-473', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        { params: Promise.resolve({ id: 'pl-473' }) },
      );
      expect(resEditorial.status).toBe(502);
      const bodyEditorial = await resEditorial.json();
      expect(bodyEditorial.code).toBe('V3_RENDER_FAILED');
      expect(mockUpdateEditorialBookStatus).toHaveBeenCalledWith(
        'eb-1',
        'failed',
        expect.objectContaining({ errorMessage: expect.stringContaining('Caso Aplicado Resuelto') }),
      );
      expect(mockUpdateEditorialBookStatus).not.toHaveBeenCalledWith('eb-1', 'completed', expect.anything());
    }
  });

  it('P2 estricto: un bloque mixto (1 sesión v3 + 1 sesión v2) se rechaza con 422 V3_CONTRACT_REQUIRED en las 5 rutas bajo ?contract=v3 sin alterar resolveWorkbookContractVersion global', async () => {
    const mixedWb = makeMixedWorkbook(0);

    // Global fail-closed se conserva ('v3'), pero el validador estricto exige TODAS las sesiones en v3
    expect(resolveWorkbookContractVersion(mixedWb)).toBe('v3');
    expect(isWorkbookFullyV3(mixedWb)).toBe(false);
    expect(findLegacyV2BlocksInScope({ block_0: { current: mixedWb } })).toEqual(['block_0']);
    expect(findLegacyV2SessionsInScope({ block_0: { current: mixedWb } })).toEqual([
      { blockKey: 'block_0', sessionNumber: 2 },
    ]);

    mockGetPlanningById.mockResolvedValue({
      id: 'pl-473',
      teacher_id: 'teacher-1',
      uac_name: 'Cultura Digital I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Seguridad digital escolar',
      extracted_data: null,
      content_json: null,
      metodologia_activa: null,
      workbooks_json: { block_0: { current: mixedWb } },
      status: 'generated',
      created_at: '2026-12-01T20:00:00.000Z',
      updated_at: '2026-12-01T20:00:00.000Z',
    });
    mockGetBlockWorkbook.mockResolvedValue(mixedWb);
    mockGetAllBlockWorkbooks.mockResolvedValue({ block_0: { current: mixedWb } });

    // 1) GET /api/pdf/libro-bloque/[id]?blockIndex=0&contract=v3 -> 422
    const r1 = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-473?blockIndex=0&contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r1.status).toBe(422);
    const b1 = await r1.json();
    expect(b1.code).toBe('V3_CONTRACT_REQUIRED');
    expect(b1.legacyBlocks).toEqual(['block_0']);

    // 2) GET /api/docx/libro-bloque/[id]?blockIndex=0&contract=v3 -> 422
    const r2 = await getDocxBloque(
      new NextRequest('http://localhost/api/docx/libro-bloque/pl-473?blockIndex=0&contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r2.status).toBe(422);
    expect((await r2.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 3) GET /api/pdf/libro-semestral/[id]?contract=v3 -> 422
    const r3 = await getPdfSemestral(
      new NextRequest('http://localhost/api/pdf/libro-semestral/pl-473?contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r3.status).toBe(422);
    expect((await r3.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 4) GET /api/docx/libro-semestral/[id]?contract=v3 -> 422
    const r4 = await getDocxSemestral(
      new NextRequest('http://localhost/api/docx/libro-semestral/pl-473?contract=v3'),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r4.status).toBe(422);
    expect((await r4.json()).code).toBe('V3_CONTRACT_REQUIRED');

    // 5) POST /api/pdf/libro-editorial/[id]?contract=v3 -> 422
    const r5 = await postPdfEditorial(
      new NextRequest('http://localhost/api/pdf/libro-editorial/pl-473?contract=v3', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: 'pl-473' }) },
    );
    expect(r5.status).toBe(422);
    expect((await r5.json()).code).toBe('V3_CONTRACT_REQUIRED');
    expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();
  });
});
