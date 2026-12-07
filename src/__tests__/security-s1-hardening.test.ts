/**
 * security-s1-hardening.test.ts
 * Suite de Pruebas Negativas y de Aceptación de Seguridad S1 (A1..A15)
 * SIGPDA-EMS · Hardening Pre-Canary & Pre-Producción
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks de infraestructura (0 llamadas reales a DB/Stripe/IA/DNS externo) ──
const mockSql = vi.fn();
const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetPaecProjectById = vi.fn();
const mockUpdateTeacherKey = vi.fn();
const mockCreateNotification = vi.fn();
const mockSendNotification = vi.fn();
const mockLoadPaecContext = vi.fn();
const mockGetSubscriptionStatus = vi.fn();
const mockGetEditorialBookById = vi.fn();
const mockGetEditorialBookByPlanningAndHash = vi.fn();
const mockGetLatestEditorialBookForPlanning = vi.fn();
const mockGetDownloadableEditorialBookForPlanning = vi.fn();
const mockStripeConstructEvent = vi.fn();
const mockHeadersGet = vi.fn();
const mockClaimNextPendingJob = vi.fn();
const mockProcessGenerationJob = vi.fn();
const mockGenerateWithRotation = vi.fn();
const mockCreateTeacherWithPassword = vi.fn();
const mockVerifyAndResetPassword = vi.fn();
const mockDnsLookup = vi.fn();

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: (...args: unknown[]) => mockDnsLookup(...args),
  },
  lookup: (...args: unknown[]) => mockDnsLookup(...args),
}));

vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

vi.mock('@/lib/db', () => ({
  sql: () => mockSql,
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getPaecProjectById: (...args: unknown[]) => mockGetPaecProjectById(...args),
  mapRawPaecProject: vi.fn((p: unknown) => p),
  updateTeacherKey: (...args: unknown[]) => mockUpdateTeacherKey(...args),
  createNotification: (...args: unknown[]) => mockCreateNotification(...args),
  getNotifications: vi.fn().mockResolvedValue([]),
  getUnreadNotificationsCount: vi.fn().mockResolvedValue(0),
  markNotificationAsRead: vi.fn(),
  markAllNotificationsAsRead: vi.fn(),
  deleteNotification: vi.fn(),
  createTeacherWithPassword: (...args: unknown[]) => mockCreateTeacherWithPassword(...args),
  ensureWelcomeSubscription: vi.fn().mockResolvedValue({ created: true, subscription: { status: 'active' } }),
  verifyAndResetPassword: (...args: unknown[]) => mockVerifyAndResetPassword(...args),
  claimNextPendingJob: (...args: unknown[]) => mockClaimNextPendingJob(...args),
  claimGenerationJob: vi.fn(),
  JOB_LEASE_SECONDS: 300,
}));

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/notifications', () => ({
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

vi.mock('@/lib/paec-context', () => ({
  loadPaecContext: (...args: unknown[]) => mockLoadPaecContext(...args),
}));

vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
}));

vi.mock('@/lib/editorial/editorial-db', () => ({
  initEditorialBooksTable: vi.fn().mockResolvedValue(undefined),
  createEditorialBook: vi.fn(),
  getEditorialBookById: (...args: unknown[]) => mockGetEditorialBookById(...args),
  getEditorialBookByPlanningAndHash: (...args: unknown[]) => mockGetEditorialBookByPlanningAndHash(...args),
  getLatestEditorialBookForPlanning: (...args: unknown[]) => mockGetLatestEditorialBookForPlanning(...args),
  getDownloadableEditorialBookForPlanning: (...args: unknown[]) => mockGetDownloadableEditorialBookForPlanning(...args),
  updateEditorialBookStatus: vi.fn(),
}));

vi.mock('@/lib/editorial/blob-storage', () => ({
  isEditorialPdfStorageAvailable: vi.fn().mockResolvedValue(true),
  uploadEditorialPdfToBlob: vi.fn(),
}));

vi.mock('@/lib/stripe', () => ({
  getStripe: () => ({
    webhooks: { constructEvent: (...args: unknown[]) => mockStripeConstructEvent(...args) },
  }),
  createStripePortalSession: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => mockHeadersGet(name),
  }),
}));

vi.mock('@/lib/job-worker', () => ({
  processGenerationJob: (...args: unknown[]) => mockProcessGenerationJob(...args),
}));

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
}));

vi.mock('@/lib/paec/export-semantic-gate', () => ({
  prepareAndAuditPaecExportWithCatalog: vi.fn(async (p: unknown) => ({
    ok: true,
    projectForExport: p,
    hardFails: [],
    warns: [],
  })),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ── Imports reales bajo prueba ────────────────────────────────────────────────
import { featureFlags } from '@/lib/platform/feature-flags';
import {
  escapeHtml,
  extractFirstSvgBlock,
  sanitizeCssColor,
  sanitizeMarkdownToSafeHtml,
  sanitizeSvgMarkup,
} from '@/lib/security/html-sanitizer';
import { assertSafeZipArchive, UnsafeZipError } from '@/lib/security/zip-guard';
import { buildExcelBufferSafe, readExcelSheetsSafe, UnsafeExcelError } from '@/lib/security/safe-excel';
import { parseDocxDocument } from '@/lib/document-ingestion/parsers/docx-parser';
import {
  clearImageDownloaderCacheForTests,
  downloadAndProcessImage,
  isPrivateOrReservedIp,
  validateRemoteImageUrl,
} from '@/lib/visual-engine/image-downloader';
import {
  extractClientIp,
  resetRateLimitStoreForTests,
} from '@/lib/security/rate-limiter';
import { validateAuthSecret } from '@/lib/security/auth-secret';
import { encryptKey, decryptKey } from '@/lib/ai-provider/key-rotator';
import { buscarPlantelPorNombre } from '@/lib/catalogo-escuelas';

import { GET as getEditorialBook } from '@/app/api/pdf/libro-editorial/[id]/route';
import { GET as downloadEditorialBook } from '@/app/api/pdf/libro-editorial/[id]/download/route';
import { GET as getPaecContext } from '@/app/api/paec/context/route';
import { PUT as putTeacherKey } from '@/app/api/teacher-key/route';
import { POST as postNotification } from '@/app/api/notifications/route';
import { POST as postNotificationSend } from '@/app/api/notifications/send/route';
import { POST as postSignature } from '@/app/api/signatures/route';
import { POST as postUserDocument } from '@/app/api/user-documents/route';
import { POST as postAssistantChat } from '@/app/api/assistant/chat/route';
import { POST as postBundleGenerate } from '@/app/api/bundles/generate/route';
import { POST as postPlaneacionesGenerate } from '@/app/api/planeaciones/generate/route';
import { POST as postPaecGenerateStep } from '@/app/api/paec/[id]/generate-step/route';
import { GET as getPaecPdf } from '@/app/api/pdf/paec/[id]/route';
import { GET as getPaecDocx } from '@/app/api/docx/paec/[id]/route';
import { POST as postStripePortal } from '@/app/api/stripe/portal/route';
import { POST as postWelcomeSub } from '@/app/api/subscription/welcome/route';
import { POST as postStripeWebhook } from '@/app/api/stripe/webhook/route';
import * as jobsProcessRoute from '@/app/api/jobs/process/route';
import { POST as postRegister } from '@/app/api/auth/register/route';
import { POST as postResetPassword } from '@/app/api/auth/reset-password/route';

const UUID_TEACHER_A = '11111111-1111-4111-8111-111111111111';
const UUID_TEACHER_B = '22222222-2222-4222-8222-222222222222';
const UUID_PLANNING_A = '33333333-3333-4333-8333-333333333333';
const UUID_PLANNING_B = '44444444-4444-4444-8444-444444444444';
const UUID_BOOK_B = '55555555-5555-4555-8555-555555555555';

/**
 * Construye un contenedor ZIP sintético con un Central Directory válido
 * y tamaños arbitrarios declarados (sin alocar gigabytes en memoria).
 */
function buildSyntheticZip(entries: Array<{ name: string; compressedSize: number; uncompressedSize: number }>): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true);
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);
    localChunks.push(localHeader);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory header signature
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(20, entry.compressedSize >>> 0, true);
    cv.setUint32(24, entry.uncompressedSize >>> 0, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, localOffset >>> 0, true);
    cdHeader.set(nameBytes, 46);
    cdChunks.push(cdHeader);

    localOffset += localHeader.length;
  }

  const cdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, localOffset, true);

  const totalLength = localOffset + cdSize + eocd.length;
  const result = new Uint8Array(totalLength);
  let pos = 0;
  for (const c of localChunks) {
    result.set(c, pos);
    pos += c.length;
  }
  for (const c of cdChunks) {
    result.set(c, pos);
    pos += c.length;
  }
  result.set(eocd, pos);
  return result;
}

describe('Seguridad S1 — Hardening Integral Pre-Canary (A1..A15)', () => {
  const originalCronSecret = process.env.CRON_SECRET;
  const originalEncKey = process.env.ADMIN_ENCRYPTION_KEY;
  const originalStripeSecret = process.env.STRIPE_WEBHOOK_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitStoreForTests();
    clearImageDownloaderCacheForTests();
    featureFlags.clearAllOverrides();
    mockSql.mockResolvedValue([]);
    mockGetSubscriptionStatus.mockResolvedValue({
      hasActiveSubscription: true,
      isAdmin: false,
    });
    process.env.ADMIN_ENCRYPTION_KEY = '12345678901234567890123456789012';
  });

  afterEach(() => {
    featureFlags.clearAllOverrides();
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
    if (originalEncKey === undefined) delete process.env.ADMIN_ENCRYPTION_KEY;
    else process.env.ADMIN_ENCRYPTION_KEY = originalEncKey;
    if (originalStripeSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = originalStripeSecret;
  });

  // ── A1: IDOR Editorial ──────────────────────────────────────────────────────
  describe('A1 · Anti-IDOR en /api/pdf/libro-editorial/[id] y /download', () => {
    it('rechaza con 403 cuando Docente B consulta GET /api/pdf/libro-editorial/[planningA]', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      mockAuth.mockResolvedValue({ user: { email: 'docente.b@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_B,
        email: 'docente.b@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockGetPlanningById.mockResolvedValue({
        id: UUID_PLANNING_A,
        teacher_id: UUID_TEACHER_A,
      });

      const req = new NextRequest(`http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}`);
      const res = await getEditorialBook(req, { params: Promise.resolve({ id: UUID_PLANNING_A }) });

      expect(res.status).toBe(403);
      expect(mockGetLatestEditorialBookForPlanning).not.toHaveBeenCalled();
    });

    it('rechaza con 403 cuando Docente A pide ?bookId perteneciente a otra planeación (cross-planning bookId)', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      mockAuth.mockResolvedValue({ user: { email: 'docente.a@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente.a@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockGetPlanningById.mockResolvedValue({
        id: UUID_PLANNING_A,
        teacher_id: UUID_TEACHER_A,
      });
      mockGetEditorialBookById.mockResolvedValue({
        id: UUID_BOOK_B,
        planning_id: UUID_PLANNING_B,
        status: 'completed',
        pdf_storage_path: 'https://demo.public.blob.vercel-storage.com/ajeno.pdf',
      });

      const req = new NextRequest(
        `http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}?bookId=${UUID_BOOK_B}`
      );
      const res = await getEditorialBook(req, { params: Promise.resolve({ id: UUID_PLANNING_A }) });

      expect(res.status).toBe(403);
    });

    it('rechaza con 403 en /download para docente ajeno y para cross-planning bookId (sin existence oracle)', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      mockAuth.mockResolvedValue({ user: { email: 'docente.b@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_B,
        email: 'docente.b@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockGetPlanningById.mockResolvedValue({
        id: UUID_PLANNING_A,
        teacher_id: UUID_TEACHER_A,
      });

      const req = new NextRequest(`http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}/download`);
      const res = await downloadEditorialBook(req, { params: Promise.resolve({ id: UUID_PLANNING_A }) });

      expect(res.status).toBe(403);
      expect(mockGetDownloadableEditorialBookForPlanning).not.toHaveBeenCalled();

      // Ahora Docente A con bookId de planning B
      mockAuth.mockResolvedValue({ user: { email: 'docente.a@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente.a@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockGetEditorialBookById.mockResolvedValue({
        id: UUID_BOOK_B,
        planning_id: UUID_PLANNING_B,
        status: 'completed',
        pdf_storage_path: 'https://demo.public.blob.vercel-storage.com/ajeno.pdf',
      });

      const reqCross = new NextRequest(
        `http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}/download?bookId=${UUID_BOOK_B}`
      );
      const resCross = await downloadEditorialBook(reqCross, {
        params: Promise.resolve({ id: UUID_PLANNING_A }),
      });
      expect(resCross.status).toBe(403);
    });

    it('rechaza cuenta bloqueada con 403 y exige CRON_SECRET timing-safe en libro-editorial', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      mockAuth.mockResolvedValue({ user: { email: 'blocked@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'blocked@puebla.edu.mx',
        role: 'docente',
        is_blocked: true,
      });

      const blockedRes = await getEditorialBook(
        new NextRequest(`http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}`),
        { params: Promise.resolve({ id: UUID_PLANNING_A }) }
      );
      expect(blockedRes.status).toBe(403);

      // Sin sesión y con CRON_SECRET incorrecto → 401
      process.env.CRON_SECRET = 'super-cron-secret-value-1234567890';
      mockAuth.mockResolvedValue(null);
      const badCronRes = await getEditorialBook(
        new NextRequest(`http://localhost/api/pdf/libro-editorial/${UUID_PLANNING_A}`, {
          headers: { authorization: 'Bearer wrong-token' },
        }),
        { params: Promise.resolve({ id: UUID_PLANNING_A }) }
      );
      expect(badCronRes.status).toBe(401);
    });
  });

  // ── A2: XSS Sanitization ───────────────────────────────────────────────────
  describe('A2 · Prevención de XSS en MarkdownWithMermaid y ExtraPreviewModal', () => {
    it('escapa payloads <img onerror>, <script> y <svg onload> en Markdown y corrige encabezados ###', () => {
      const payload = [
        '### Título Seguro',
        '<img src=x onerror=alert(1)>',
        '<script>alert("xss")</script>',
        '<svg onload=alert(2)>',
      ].join('\n');

      const html = sanitizeMarkdownToSafeHtml(payload);

      expect(html).toContain('Título Seguro</h3>');
      expect(html).not.toContain('\\$1');
      expect(html).not.toMatch(/<img\b/i);
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toMatch(/<svg\b/i);
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).toContain('&lt;script&gt;');
    });

    it('sanitiza SVG eliminando <script>, <foreignObject>, on*, javascript: y href externo, preservando gráficos válidos', () => {
      const hostileSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" onload="alert(1)">',
        '  <script>alert("boom")</script>',
        '  <foreignObject width="100" height="100"><iframe src="javascript:alert(2)"></iframe></foreignObject>',
        '  <a href="javascript:alert(3)"><text x="10" y="20">Click</text></a>',
        '  <rect x="5" y="5" width="90" height="40" fill="#2563eb" onclick="alert(4)"/>',
        '  <use href="https://evil.example/payload.svg#x"/>',
        '  <use href="#localGrad"/>',
        '  <text x="10" y="60" font-size="14">Energía Cinética</text>',
        '</svg>',
      ].join('\n');

      const clean = sanitizeSvgMarkup(hostileSvg);

      expect(clean).toContain('<svg');
      expect(clean).toContain('<rect');
      expect(clean).toContain('fill="#2563eb"');
      expect(clean).toContain('Energía Cinética');
      expect(clean).toContain('href="#localGrad"');
      expect(clean).not.toMatch(/<script/i);
      expect(clean).not.toMatch(/<foreignObject/i);
      expect(clean).not.toMatch(/<iframe/i);
      expect(clean).not.toMatch(/\bonload\s*=/i);
      expect(clean).not.toMatch(/\bonclick\s*=/i);
      expect(clean).not.toMatch(/javascript:/i);
      expect(clean).not.toContain('evil.example');
    });

    it('extractFirstSvgBlock descarta HTML inyectado antes de <svg> y sanitizeCssColor bloquea inyección de atributos', () => {
      const extracted = extractFirstSvgBlock('<img src=x onerror=alert(1)><svg viewBox="0 0 10 10"><rect/></svg>');
      expect(extracted).toBe('<svg viewBox="0 0 10 10"><rect/></svg>');
      expect(sanitizeCssColor('red" onload="alert(1)')).toBe('#1e293b');
      expect(sanitizeCssColor('#1d4ed8')).toBe('#1d4ed8');
      expect(escapeHtml('<>"\'&')).toBe('&lt;&gt;&quot;&#39;&amp;');
    });
  });

  // ── A3: Revocación de cuentas bloqueadas ───────────────────────────────────
  describe('A3 · Bloqueo efectivo de is_blocked=true en rutas mutantes y sensibles', () => {
    it('responde 403 en todas las rutas críticas cuando teacher.is_blocked === true', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'bloqueado@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'bloqueado@puebla.edu.mx',
        role: 'docente',
        cct: '21EBH0200X',
        cct_verified: true,
        is_blocked: true,
      });

      const responses = await Promise.all([
        putTeacherKey(
          new NextRequest('http://localhost/api/teacher-key', {
            method: 'PUT',
            body: JSON.stringify({ customApiKey: 'test', customApiProvider: 'gemini' }),
          })
        ),
        postNotification(
          new NextRequest('http://localhost/api/notifications', {
            method: 'POST',
            body: JSON.stringify({ title: 'Hola', message: 'Test', type: 'info' }),
          })
        ),
        postNotificationSend(
          new NextRequest('http://localhost/api/notifications/send', {
            method: 'POST',
            body: JSON.stringify({ title: 'Hola', message: 'Test' }),
          })
        ),
        postSignature(
          new NextRequest('http://localhost/api/signatures', {
            method: 'POST',
            body: JSON.stringify({ planningId: UUID_PLANNING_A }),
          })
        ),
        postUserDocument(
          new NextRequest('http://localhost/api/user-documents', {
            method: 'POST',
            body: JSON.stringify({ docType: 'prog', label: 'A', extractedJson: {} }),
          })
        ),
        postAssistantChat(
          new Request('http://localhost/api/assistant/chat', {
            method: 'POST',
            body: JSON.stringify({ mensaje: 'Ayuda' }),
          })
        ),
        postBundleGenerate(
          new NextRequest('http://localhost/api/bundles/generate', {
            method: 'POST',
            body: JSON.stringify({ planningId: UUID_PLANNING_A }),
          })
        ),
        postPlaneacionesGenerate(
          new NextRequest('http://localhost/api/planeaciones/generate', {
            method: 'POST',
            body: JSON.stringify({}),
          })
        ),
        postPaecGenerateStep(
          new NextRequest(`http://localhost/api/paec/${UUID_PLANNING_A}/generate-step`, {
            method: 'POST',
            body: JSON.stringify({ step: 1 }),
          }),
          { params: Promise.resolve({ id: UUID_PLANNING_A }) }
        ),
        getPaecContext(new NextRequest('http://localhost/api/paec/context?cct=21EBH0200X')),
        getPaecPdf(new NextRequest(`http://localhost/api/pdf/paec/${UUID_PLANNING_A}`), {
          params: Promise.resolve({ id: UUID_PLANNING_A }),
        }),
        getPaecDocx(new NextRequest(`http://localhost/api/docx/paec/${UUID_PLANNING_A}`), {
          params: Promise.resolve({ id: UUID_PLANNING_A }),
        }),
        postStripePortal(),
        postWelcomeSub(),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(403);
      }
    });
  });

  // ── A4: Rate Limits en IA y Exportaciones ──────────────────────────────────
  describe('A4 · Rate limit 429 en rutas de IA y exportación PDF/DOCX', () => {
    it('bloquea con 429 + Retry-After en /api/assistant/chat tras superar 30 req/ventana', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });

      for (let i = 0; i < 30; i++) {
        const res = await postAssistantChat(
          new Request('http://localhost/api/assistant/chat', {
            method: 'POST',
            headers: { 'x-real-ip': '203.0.113.10' },
            body: JSON.stringify({ mensaje: '' }), // 400 rápido, consume bucket ai_generation
          })
        );
        expect(res.status).toBe(400);
      }

      const limited = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          headers: { 'x-real-ip': '203.0.113.10' },
          body: JSON.stringify({ mensaje: 'Hola' }),
        })
      );
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    });

    it('bloquea con 429 + Retry-After en /api/pdf/paec/[id] tras superar 30 req/ventana', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_B,
        email: 'docente@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockGetPaecProjectById.mockResolvedValue(null);

      for (let i = 0; i < 30; i++) {
        const res = await getPaecPdf(
          new NextRequest(`http://localhost/api/pdf/paec/${UUID_PLANNING_A}`, {
            headers: { 'x-real-ip': '203.0.113.11' },
          }),
          { params: Promise.resolve({ id: UUID_PLANNING_A }) }
        );
        expect(res.status).toBe(404);
      }

      const limited = await getPaecPdf(
        new NextRequest(`http://localhost/api/pdf/paec/${UUID_PLANNING_A}`, {
          headers: { 'x-real-ip': '203.0.113.11' },
        }),
        { params: Promise.resolve({ id: UUID_PLANNING_A }) }
      );
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    });
  });

  // ── A5: Scoping en /api/paec/context ───────────────────────────────────────
  describe('A5 · Scoping multi-tenant por CCT en GET /api/paec/context', () => {
    it('rechaza con 403 cuando un docente solicita un CCT distinto al suyo', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente@puebla.edu.mx',
        role: 'docente',
        cct: '21EBH0200X',
        cct_verified: true,
        is_blocked: false,
      });

      const res = await getPaecContext(
        new NextRequest('http://localhost/api/paec/context?cct=21EBH0201W')
      );
      expect(res.status).toBe(403);
      expect(mockLoadPaecContext).not.toHaveBeenCalled();
    });

    it('rechaza con 403 CCT_PENDING_VERIFICATION cuando el CCT del docente aún no está verificado', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'pendiente@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'pendiente@puebla.edu.mx',
        role: 'docente',
        cct: '21EBH9999Z',
        cct_verified: false,
        is_blocked: false,
      });

      const res = await getPaecContext(
        new NextRequest('http://localhost/api/paec/context?cct=21EBH9999Z')
      );
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.code).toBe('CCT_PENDING_VERIFICATION');
    });

    it('permite consultar el propio CCT verificado del docente', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente@puebla.edu.mx',
        role: 'docente',
        cct: '21EBH0200X',
        cct_verified: true,
        is_blocked: false,
      });
      mockLoadPaecContext.mockResolvedValue({ found: true, cct: '21EBH0200X', projectName: 'PEC Agua' });

      const res = await getPaecContext(
        new NextRequest('http://localhost/api/paec/context?cct=21EBH0200X')
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.found).toBe(true);
      expect(mockLoadPaecContext).toHaveBeenCalledWith(
        '21EBH0200X',
        expect.objectContaining({ teacherId: UUID_TEACHER_A })
      );
    });
  });

  // ── A6: Protección contra Zip-Bomb / Zip-Slip ──────────────────────────────
  describe('A6 · Protección contra Zip-Bomb y Zip-Slip en ExcelJS y Mammoth', () => {
    it('rechaza zip-bomb por tamaño descomprimido > 50 MB antes de inflar en Excel y DOCX', async () => {
      const bombZip = buildSyntheticZip([
        {
          name: 'xl/worksheets/sheet1.xml',
          compressedSize: 20_000,
          uncompressedSize: 80 * 1024 * 1024, // 80 MB
        },
      ]);

      expect(() => assertSafeZipArchive(bombZip)).toThrow(UnsafeZipError);

      await expect(
        readExcelSheetsSafe(bombZip, { filename: 'bomb.xlsx' })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof UnsafeExcelError && err.code === 'ZIP_BOMB_DETECTED' && err.status === 413
      );

      await expect(parseDocxDocument(Buffer.from(bombZip))).rejects.toThrow(UnsafeZipError);
    });

    it('rechaza zip-bomb por tasa de compresión > 100:1 y rutas Zip-Slip (..)', () => {
      const highRatioZip = buildSyntheticZip([
        {
          name: 'word/document.xml',
          compressedSize: 10_000, // 10 KB
          uncompressedSize: 5 * 1024 * 1024, // 5 MB (524:1)
        },
      ]);
      expect(() => assertSafeZipArchive(highRatioZip)).toThrow(/compresión/i);

      const zipSlip = buildSyntheticZip([
        {
          name: '../../etc/passwd',
          compressedSize: 50,
          uncompressedSize: 50,
        },
      ]);
      expect(() => assertSafeZipArchive(zipSlip)).toThrow(/path traversal/i);
    });

    it('acepta un libro .xlsx legítimo generado con buildExcelBufferSafe', async () => {
      const validXlsx = await buildExcelBufferSafe([
        { name: 'Datos', rows: [['CCT', 'Alumnos'], ['21EBH0200X', 120]] },
      ]);
      const report = assertSafeZipArchive(validXlsx);
      expect(report.entryCount).toBeGreaterThan(0);

      const parsed = await readExcelSheetsSafe(validXlsx, { filename: 'datos.xlsx' });
      expect(parsed.sheets[0]?.records[0]).toEqual({ CCT: '21EBH0200X', Alumnos: 120 });
    });
  });

  // ── A7: Anti-SSRF en ImageDownloader ───────────────────────────────────────
  describe('A7 · Blindaje Anti-SSRF en image-downloader', () => {
    it('bloquea protocolos inseguros, metadatos cloud, IPs privadas y hosts fuera de allowlist', () => {
      expect(validateRemoteImageUrl('http://upload.wikimedia.org/pic.jpg').ok).toBe(false);
      expect(validateRemoteImageUrl('https://169.254.169.254/latest/meta-data/').ok).toBe(false);
      expect(validateRemoteImageUrl('https://127.0.0.1/internal.png').ok).toBe(false);
      expect(validateRemoteImageUrl('https://[::1]/internal.png').ok).toBe(false);
      expect(validateRemoteImageUrl('https://attacker.example.com/pic.jpg').ok).toBe(false);
      expect(validateRemoteImageUrl('https://upload.wikimedia.org:8443/pic.jpg').ok).toBe(false);
      expect(validateRemoteImageUrl('https://upload.wikimedia.org/wikipedia/commons/a.jpg').ok).toBe(true);

      for (const privateIp of [
        '127.0.0.1',
        '10.0.0.5',
        '172.16.4.1',
        '192.168.1.10',
        '169.254.169.254',
        '0.0.0.0',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        'fc00::1',
        'fe80::1',
      ]) {
        expect(isPrivateOrReservedIp(privateIp)).toBe(true);
      }
      expect(isPrivateOrReservedIp('91.198.174.192')).toBe(false);
    });

    it('bloquea DNS rebinding a IP privada, redirección a host ajeno y respuestas SVG', async () => {
      const originalFetch = global.fetch;
      const fetchMock = vi.fn();
      global.fetch = fetchMock as unknown as typeof fetch;

      try {
        // 1. DNS resuelve a IP privada → bloqueado sin llamar fetch
        mockDnsLookup.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
        expect(
          await downloadAndProcessImage('https://upload.wikimedia.org/rebind.jpg')
        ).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        // 2. Redirección 302 a host fuera de allowlist → bloqueado
        mockDnsLookup.mockResolvedValueOnce([{ address: '91.198.174.192', family: 4 }]);
        fetchMock.mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/secret.jpg' },
          })
        );
        expect(
          await downloadAndProcessImage('https://upload.wikimedia.org/redir.jpg')
        ).toBeNull();

        // 3. Respuesta image/svg+xml → bloqueado
        mockDnsLookup.mockResolvedValueOnce([{ address: '91.198.174.192', family: 4 }]);
        fetchMock.mockResolvedValueOnce(
          new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
            status: 200,
            headers: { 'content-type': 'image/svg+xml' },
          })
        );
        expect(
          await downloadAndProcessImage('https://upload.wikimedia.org/vector.svg')
        ).toBeNull();
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  // ── A8: Stripe Webhook payment_status y async_payment_succeeded ────────────
  describe('A8 · Webhook Stripe: exigir payment_status pagado y soportar pagos asíncronos', () => {
    it('ignora checkout.session.completed con payment_status="unpaid" sin activar suscripción', async () => {
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_s1';
      mockHeadersGet.mockReturnValue('t=123,v1=sig');
      mockSql.mockResolvedValue([{ event_id: 'evt_unpaid_1' }]);
      mockStripeConstructEvent.mockReturnValue({
        id: 'evt_unpaid_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_unpaid_1',
            mode: 'subscription',
            payment_status: 'unpaid',
            customer: 'cus_unpaid',
            subscription: 'sub_unpaid',
            metadata: { teacher_id: UUID_TEACHER_A, plan_id: 'basico' },
          },
        },
      });

      const res = await postStripeWebhook(
        new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' })
      );
      expect(res.status).toBe(200);

      // Solo se llamó al claim de idempotencia; NUNCA a INSERT/UPDATE subscriptions
      const subMutations = mockSql.mock.calls.filter((call) =>
        String(call[0]?.join?.('') || '').includes('subscriptions')
      );
      expect(subMutations.length).toBe(0);
    });

    it('activa suscripción en checkout.session.async_payment_succeeded', async () => {
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_s1';
      mockHeadersGet.mockReturnValue('t=123,v1=sig');
      mockSql
        .mockResolvedValueOnce([{ event_id: 'evt_async_paid_1' }]) // idempotency claim
        .mockResolvedValueOnce([]) // SELECT existing subscription
        .mockResolvedValueOnce([]); // INSERT subscriptions
      mockStripeConstructEvent.mockReturnValue({
        id: 'evt_async_paid_1',
        type: 'checkout.session.async_payment_succeeded',
        data: {
          object: {
            id: 'cs_async_1',
            mode: 'subscription',
            payment_status: 'paid',
            customer: 'cus_async',
            subscription: 'sub_async',
            metadata: { teacher_id: UUID_TEACHER_A, plan_id: 'basico' },
          },
        },
      });

      const res = await postStripeWebhook(
        new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' })
      );
      expect(res.status).toBe(200);

      const subInserts = mockSql.mock.calls.filter((call) =>
        String(call[0]?.join?.('') || '').includes('INSERT INTO subscriptions')
      );
      expect(subInserts.length).toBe(1);
    });
  });

  // ── A9: /api/jobs/process POST-only + timing-safe auth sin bypass test ─────
  describe('A9 · /api/jobs/process solo POST, timing-safe y sin bypass NODE_ENV=test', () => {
    it('no expone handler GET y rechaza POST sin autorización incluso en NODE_ENV=test', async () => {
      expect('GET' in jobsProcessRoute).toBe(false);
      process.env.CRON_SECRET = 'cron-secret-s1-abcdef0123456789';
      mockAuth.mockResolvedValue(null);

      const unauthRes = await jobsProcessRoute.POST(
        new NextRequest('http://localhost/api/jobs/process', { method: 'POST' })
      );
      expect(unauthRes.status).toBe(401);

      const wrongTokenRes = await jobsProcessRoute.POST(
        new NextRequest('http://localhost/api/jobs/process', {
          method: 'POST',
          headers: { authorization: 'Bearer wrong-secret' },
        })
      );
      expect(wrongTokenRes.status).toBe(401);

      // Admin bloqueado tampoco puede ejecutar
      mockAuth.mockResolvedValue({ user: { email: 'admin.blocked@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'admin.blocked@puebla.edu.mx',
        role: 'administrador',
        is_blocked: true,
      });
      const blockedAdminRes = await jobsProcessRoute.POST(
        new NextRequest('http://localhost/api/jobs/process', { method: 'POST' })
      );
      expect(blockedAdminRes.status).toBe(401);

      // Token CRON válido → 200
      mockClaimNextPendingJob.mockResolvedValueOnce(null);
      const validCronRes = await jobsProcessRoute.POST(
        new NextRequest('http://localhost/api/jobs/process', {
          method: 'POST',
          headers: { authorization: 'Bearer cron-secret-s1-abcdef0123456789' },
        })
      );
      expect(validCronRes.status).toBe(200);
    });
  });

  // ── A10: Cabeceras HTTP de Seguridad en next.config.ts ─────────────────────
  describe('A10 · Cabeceras HTTP de seguridad en next.config.ts', () => {
    it('declara poweredByHeader: false y las 6 cabeceras defensivas globales', () => {
      const cfgPath = path.resolve(process.cwd(), 'next.config.ts');
      const source = fs.readFileSync(cfgPath, 'utf8');

      expect(source).toContain('poweredByHeader: false');
      expect(source).toContain('X-Frame-Options');
      expect(source).toContain('DENY');
      expect(source).toContain('X-Content-Type-Options');
      expect(source).toContain('nosniff');
      expect(source).toContain('Referrer-Policy');
      expect(source).toContain('Strict-Transport-Security');
      expect(source).toContain('Permissions-Policy');
      expect(source).toContain('Content-Security-Policy-Report-Only');
    });
  });

  // ── A11: Validación de entropía de AUTH_SECRET ─────────────────────────────
  describe('A11 · Validación de longitud mínima de AUTH_SECRET en producción', () => {
    it('rechaza secretos vacíos, débiles o < 32 bytes en producción y acepta >= 32 bytes', () => {
      expect(() => validateAuthSecret(undefined, 'production')).toThrow();
      expect(() => validateAuthSecret('short-secret', 'production')).toThrow(/32 bytes/i);
      expect(() => validateAuthSecret('changeme', 'production')).toThrow(/32 bytes/i);
      const strong = 'a'.repeat(32);
      expect(validateAuthSecret(strong, 'production')).toBe(strong);
    });
  });

  // ── A12: AES-256-GCM autenticado + retrocompatibilidad CBC ─────────────────
  describe('A12 · Cifrado AES-256-GCM autenticado con retrocompatibilidad AES-256-CBC', () => {
    it('cifra en formato gcm:<iv>:<tag>:<cipher>, detecta manipulación y descifra llaves CBC legadas', () => {
      const plain = 'mock-gemini-key-for-gcm-test-12345';
      const encrypted = encryptKey(plain);

      expect(encrypted.startsWith('gcm:')).toBe(true);
      expect(decryptKey(encrypted)).toBe(plain);

      // Alterar 1 carácter del authTag debe fallar cerrado (throw)
      const parts = encrypted.split(':');
      const tamperedTag = (parts[2][0] === '0' ? '1' : '0') + parts[2].slice(1);
      const tampered = `${parts[0]}:${parts[1]}:${tamperedTag}:${parts[3]}`;
      expect(() => decryptKey(tampered)).toThrow();

      // Llave legada AES-256-CBC sigue descifrándose sin romper BD existente
      const keyBuf = Buffer.from(process.env.ADMIN_ENCRYPTION_KEY!, 'utf8');
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, iv);
      let cbcHex = cipher.update('legacy-gemini-key-999', 'utf8', 'hex');
      cbcHex += cipher.final('hex');
      const legacyPayload = `${iv.toString('hex')}:${cbcHex}`;

      expect(decryptKey(legacyPayload)).toBe('legacy-gemini-key-999');
    });
  });

  // ── A13: Extracción confiable de IP ────────────────────────────────────────
  describe('A13 · Extracción confiable de IP en rate-limiter', () => {
    it('prioriza x-vercel-forwarded-for / x-real-ip y toma el salto derecho de x-forwarded-for', () => {
      const reqVercel = new Request('http://localhost/api/test', {
        headers: {
          'x-forwarded-for': '1.1.1.1, 2.2.2.2',
          'x-vercel-forwarded-for': '198.51.100.10',
        },
      });
      expect(extractClientIp(reqVercel)).toBe('198.51.100.10');

      const reqReal = new Request('http://localhost/api/test', {
        headers: {
          'x-forwarded-for': '1.1.1.1, 2.2.2.2',
          'x-real-ip': '198.51.100.20',
        },
      });
      expect(extractClientIp(reqReal)).toBe('198.51.100.20');

      // Sin headers del edge: ignora IP spoofeada a la izquierda y toma el proxy rightmost
      const reqSpoofed = new Request('http://localhost/api/test', {
        headers: {
          'x-forwarded-for': '9.9.9.9, 198.51.100.30',
        },
      });
      expect(extractClientIp(reqSpoofed)).toBe('198.51.100.30');
    });
  });

  // ── A14: Notificaciones self-only ──────────────────────────────────────────
  describe('A14 · POST /api/notifications impide envío arbitrario a otros usuarios', () => {
    it('rechaza con 403 cuando un docente especifica user_id de otro usuario y permite self', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente.a@puebla.edu.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: UUID_TEACHER_A,
        email: 'docente.a@puebla.edu.mx',
        role: 'docente',
        is_blocked: false,
      });

      const forgedRes = await postNotification(
        new NextRequest('http://localhost/api/notifications', {
          method: 'POST',
          body: JSON.stringify({
            user_id: UUID_TEACHER_B,
            type: 'system',
            title: 'Phishing',
            message: 'Haz clic aquí',
          }),
        })
      );
      expect(forgedRes.status).toBe(403);
      expect(mockCreateNotification).not.toHaveBeenCalled();

      mockCreateNotification.mockResolvedValueOnce({ id: 'n-1', user_id: UUID_TEACHER_A });
      const selfRes = await postNotification(
        new NextRequest('http://localhost/api/notifications', {
          method: 'POST',
          body: JSON.stringify({
            type: 'info',
            title: 'Recordatorio',
            message: 'Planeación guardada',
          }),
        })
      );
      expect(selfRes.status).toBe(200);
      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: UUID_TEACHER_A })
      );
    });
  });

  // ── A15: Contraseñas >= 8 caracteres y errores genéricos ──────────────────
  describe('A15 · Política de contraseñas >= 8 caracteres y mensajes de error genéricos', () => {
    it('rechaza contraseñas menores a 8 caracteres en register y reset-password y no filtra errores SQL en 500', async () => {
      const regShort = await postRegister(
        new NextRequest('http://localhost/api/auth/register', {
          method: 'POST',
          headers: { 'x-real-ip': '203.0.113.50' },
          body: JSON.stringify({
            name: 'Docente Prueba',
            email: 'nuevo@puebla.edu.mx',
            password: '1234567',
          }),
        })
      );
      expect(regShort.status).toBe(400);

      const resetShort = await postResetPassword(
        new NextRequest('http://localhost/api/auth/reset-password', {
          method: 'POST',
          headers: { 'x-real-ip': '203.0.113.51' },
          body: JSON.stringify({
            token: 'tok_123',
            newPassword: '1234567',
          }),
        })
      );
      expect(resetShort.status).toBe(400);

      // Error interno en register no debe filtrar detalles SQL
      mockGetTeacherByEmail.mockRejectedValueOnce(
        new Error('relation "teachers" violates constraint pg_secret_detail')
      );
      const regErr = await postRegister(
        new NextRequest('http://localhost/api/auth/register', {
          method: 'POST',
          headers: { 'x-real-ip': '203.0.113.52' },
          body: JSON.stringify({
            name: 'Docente Prueba',
            email: 'err@puebla.edu.mx',
            password: 'PasswordSeguro123!',
          }),
        })
      );
      expect(regErr.status).toBe(500);
      const errBody = await regErr.json();
      expect(errBody.error).not.toContain('pg_secret_detail');
    });

    it('buscarPlantelPorNombre rechaza nombres homónimos/genéricos para no sobrescribir CCT ajenos', () => {
      expect(buscarPlantelPorNombre('Héroes de la Patria')?.cct).toBe('21EBH0200X');
      expect(buscarPlantelPorNombre('Bachillerato General Oficial')).toBeNull();
      expect(buscarPlantelPorNombre('Bachillerato General Oficial Lic. Benito Juárez')).toBeNull();
      expect(buscarPlantelPorNombre('BACHILLERATO GENERAL ESTATAL JUAN DE PALAFOX')).toBeNull();
    });
  });
});
