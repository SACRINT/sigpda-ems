/**
 * editorial-v3-bulk-routes.test.ts — PR 4.7.3 (P3):
 * Cobertura directa de `/api/pdf/extra/bulk` y `/api/docx/extra/bulk` para:
 * - `?contract=v3` -> HTTP 422 `V3_CONTRACT_REQUIRED` (bloques v2 y bloques mixtos v2/v3).
 * - Fallo de render editorial v3 -> HTTP 502 `V3_RENDER_FAILED` y 504 `V3_RENDER_TIMEOUT`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetPlanningExtras = vi.fn();
const mockGetBlockWorkbook = vi.fn();
const mockGetAllBlockWorkbooks = vi.fn();
const mockCompileSemestralWorkbook = vi.fn();

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getPlanningExtras: (...args: unknown[]) => mockGetPlanningExtras(...args),
  getPlanningExtrasByBlock: vi.fn().mockResolvedValue([]),
  getPlanningExtrasByIds: vi.fn().mockResolvedValue([]),
  getBlockWorkbook: (...args: unknown[]) => mockGetBlockWorkbook(...args),
  getAllBlockWorkbooks: (...args: unknown[]) => mockGetAllBlockWorkbooks(...args),
}));

vi.mock('@/lib/master-workbook-compiler', () => ({
  compileSemestralWorkbook: (...args: unknown[]) => mockCompileSemestralWorkbook(...args),
}));

vi.mock('@/lib/platform/usage-quota-guard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform/usage-quota-guard')>(
    '@/lib/platform/usage-quota-guard',
  );
  return {
    ...actual,
    acquireEditorialConcurrencyLock: vi.fn().mockResolvedValue({ acquired: true, lockId: 'lock-bulk' }),
    enforceUsageQuota: vi.fn().mockResolvedValue({ allowed: true, alreadyCounted: false }),
    releaseEditorialConcurrencyLock: vi.fn().mockResolvedValue(undefined),
    releaseEditorialLockOnAbort: vi.fn().mockResolvedValue(undefined),
  };
});

import {
  V3ContractUpgradeRequiredError,
  V3EditorialRenderError,
} from '@/lib/editorial/compose-student-sessions';
import { GET as getBulkPdf, POST as postBulkPdf } from '@/app/api/pdf/extra/bulk/route';
import { GET as getBulkDocx, POST as postBulkDocx } from '@/app/api/docx/extra/bulk/route';

const MOCK_PLANNING = {
  id: 'pl-bulk-473',
  teacher_id: 'teacher-1',
  uac_name: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculum_name: 'MCCEMS',
  paec_context: 'Seguridad digital escolar',
  extracted_data: null,
  content_json: null,
  workbooks_json: {},
  status: 'generated',
  created_at: '2026-12-01T20:00:00.000Z',
  updated_at: '2026-12-01T20:00:00.000Z',
};

describe('PR 4.7.3 — Rutas bulk PDF/DOCX: propagación fail-closed de V3_CONTRACT_REQUIRED y V3_RENDER_FAILED', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({ id: 'teacher-1', email: 'docente@puebla.edu.mx' });
    mockGetPlanningById.mockResolvedValue(MOCK_PLANNING);
    mockGetPlanningExtras.mockResolvedValue([]);
    mockGetBlockWorkbook.mockResolvedValue(null);
    mockGetAllBlockWorkbooks.mockResolvedValue({});
  });

  it('/api/pdf/extra/bulk propaga 422 V3_CONTRACT_REQUIRED y pasa requiredContract=v3 a compileSemestralWorkbook', async () => {
    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new V3ContractUpgradeRequiredError({ legacyBlocks: ['block_0'] }),
    );

    const res = await getBulkPdf(
      new NextRequest(
        'http://localhost/api/pdf/extra/bulk?planningId=pl-bulk-473&includeSemestral=1&contract=v3',
      ),
    );
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe('V3_CONTRACT_REQUIRED');
    expect(body.legacyBlocks).toEqual(['block_0']);
    expect(mockCompileSemestralWorkbook).toHaveBeenCalledWith(
      'pl-bulk-473',
      expect.anything(),
      expect.objectContaining({ format: 'pdf', requiredContract: 'v3' }),
    );
  });

  it('/api/pdf/extra/bulk propaga 502 V3_RENDER_FAILED y 504 V3_RENDER_TIMEOUT ante fallo de render v3', async () => {
    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new V3EditorialRenderError({
        format: 'pdf',
        reason: 'renderedAplicacionResueltaCount=0 (esperado >= 2)',
        isTimeout: false,
      }),
    );

    const res502 = await postBulkPdf(
      new NextRequest(
        'http://localhost/api/pdf/extra/bulk?includeSemestral=1',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ planningId: 'pl-bulk-473', contract: 'v3' }),
        },
      ),
    );
    expect(res502.status).toBe(502);
    const body502 = await res502.json();
    expect(body502.code).toBe('V3_RENDER_FAILED');
    expect(body502.format).toBe('pdf');

    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new V3EditorialRenderError({
        format: 'pdf',
        reason: 'Timeout agotado en worker',
        isTimeout: true,
      }),
    );
    const res504 = await getBulkPdf(
      new NextRequest(
        'http://localhost/api/pdf/extra/bulk?planningId=pl-bulk-473&includeSemestral=1',
      ),
    );
    expect(res504.status).toBe(504);
    expect((await res504.json()).code).toBe('V3_RENDER_TIMEOUT');
  });

  it('/api/docx/extra/bulk propaga 422 V3_CONTRACT_REQUIRED y 502 V3_RENDER_FAILED', async () => {
    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new V3ContractUpgradeRequiredError({ legacyBlocks: ['block_0', 'block_1'] }),
    );

    const res422 = await getBulkDocx(
      new NextRequest('http://localhost/api/docx/extra/bulk?planningId=pl-bulk-473&contract=v3'),
    );
    expect(res422.status).toBe(422);
    const body422 = await res422.json();
    expect(body422.code).toBe('V3_CONTRACT_REQUIRED');
    expect(body422.legacyBlocks).toEqual(['block_0', 'block_1']);
    expect(mockCompileSemestralWorkbook).toHaveBeenCalledWith(
      'pl-bulk-473',
      expect.anything(),
      expect.objectContaining({ format: 'docx', requiredContract: 'v3' }),
    );

    mockCompileSemestralWorkbook.mockRejectedValueOnce(
      new V3EditorialRenderError({
        format: 'docx',
        reason: 'Error OOXML en libro v3',
        isTimeout: false,
      }),
    );

    const res502 = await postBulkDocx(
      new NextRequest('http://localhost/api/docx/extra/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ planningId: 'pl-bulk-473', contract: 'v3' }),
      }),
    );
    expect(res502.status).toBe(502);
    const body502 = await res502.json();
    expect(body502.code).toBe('V3_RENDER_FAILED');
    expect(body502.format).toBe('docx');
  });
});
