/**
 * security-p1-hardening.test.ts
 * Suite de Aceptación P1: Cron fail-closed timing-safe (M-2), Ingesta Excel segura sin `xlsx`
 * + límites de archivo (A-4) y Rate Limiter compartido 429 + Retry-After (A-3).
 */

import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockSql = vi.fn().mockResolvedValue([]);
vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

vi.mock('@/lib/db', () => ({
  sql: () => mockSql,
  getTeacherByEmail: vi.fn(),
  createTeacherWithPassword: vi.fn(),
  ensureWelcomeSubscription: vi.fn(),
}));

const mockPruneIngest = vi.fn().mockResolvedValue(3);
vi.mock('@/lib/document-ingestion', () => ({
  pruneExpiredIngestCache: () => mockPruneIngest(),
  ingestDocument: vi.fn(),
}));

const mockCleanupIdempotency = vi.fn().mockResolvedValue(4);
vi.mock('@/lib/idempotency', () => ({
  cleanupExpiredKeys: () => mockCleanupIdempotency(),
}));

vi.mock('@/lib/db/usage-quotas', () => ({
  pruneExpiredUsageQuotaDataDb: vi.fn().mockResolvedValue({
    deletedIdempotencyKeys: 0,
    deletedRenderLocks: 0,
    deletedTelemetryRows: 0,
  }),
}));

vi.mock('@/lib/admin-auth', () => ({
  requireAdmin: vi.fn().mockResolvedValue('admin@sigpda.mx'),
  adminUnauthorized: () => new Response(JSON.stringify({ error: 'No autorizado' }), { status: 401 }),
  adminForbidden: () => new Response(JSON.stringify({ error: 'Acceso denegado' }), { status: 403 }),
}));

vi.mock('@/lib/api-auth', () => ({
  requireActiveTeacher: vi.fn().mockResolvedValue({
    teacher: { id: '11111111-1111-4111-8111-111111111111', email: 'docente@puebla.mx' },
    session: { user: { email: 'docente@puebla.mx' } },
    error: null,
  }),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { GET as pruneCronGet } from '@/app/api/cron/prune-ingest-cache/route';
import { GET as cleanupCronGet } from '@/app/api/cron/cleanup-idempotency/route';
import { POST as registerPost } from '@/app/api/auth/register/route';
import { POST as parsePaecPost } from '@/app/api/pdf/parse-paec/route';
import { POST as extractProgramPost } from '@/app/api/admin/programs/extract/route';
import {
  MAX_PDF_UPLOAD_BYTES,
  UnsafeExcelError,
  readExcelSheetsSafe,
} from '@/lib/security/safe-excel';
import {
  checkRateLimit,
  enforceRateLimit,
  resetRateLimitStoreForTests,
} from '@/lib/security/rate-limiter';

describe('Seguridad P1 — Cron Fail-Closed (M-2), Excel Seguro / Upload Caps (A-4) y Rate Limit (A-3)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitStoreForTests();
    process.env = { ...originalEnv };
    mockSql.mockResolvedValue([]);
  });

  // ── M-2: Cron fail-closed + timing-safe ───────────────────────────────────
  describe('M-2 · Rutas Cron fail-closed cuando falta o difiere CRON_SECRET', () => {
    it('rechaza con 401 ambas rutas cron cuando CRON_SECRET no está definido', async () => {
      delete process.env.CRON_SECRET;

      const r1 = await pruneCronGet(new NextRequest('http://localhost/api/cron/prune-ingest-cache'));
      const r2 = await cleanupCronGet(new NextRequest('http://localhost/api/cron/cleanup-idempotency'));

      expect(r1.status).toBe(401);
      expect(r2.status).toBe(401);
      expect(mockPruneIngest).not.toHaveBeenCalled();
      expect(mockCleanupIdempotency).not.toHaveBeenCalled();
    });

    it('rechaza con 401 si el token Bearer es incorrecto y permite 200 solo con secreto exacto', async () => {
      process.env.CRON_SECRET = 'super-secret-cron-token-2026';

      const bad = await pruneCronGet(
        new NextRequest('http://localhost/api/cron/prune-ingest-cache', {
          headers: { authorization: 'Bearer wrong-token' },
        })
      );
      expect(bad.status).toBe(401);

      const good1 = await pruneCronGet(
        new NextRequest('http://localhost/api/cron/prune-ingest-cache', {
          headers: { authorization: 'Bearer super-secret-cron-token-2026' },
        })
      );
      expect(good1.status).toBe(200);

      const good2 = await cleanupCronGet(
        new NextRequest('http://localhost/api/cron/cleanup-idempotency', {
          headers: { authorization: 'Bearer super-secret-cron-token-2026' },
        })
      );
      expect(good2.status).toBe(200);
    });
  });

  // ── A-4: Excel seguro via exceljs + límites de carga ─────────────────────
  describe('A-4 · Eliminación de xlsx, lectura segura con exceljs y límites de carga', () => {
    it('verificación estática: 0 imports de "xlsx" en src/lib/', () => {
      const libDir = path.resolve(process.cwd(), 'src/lib');
      const offenders: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name)) {
            const content = fs.readFileSync(full, 'utf8');
            if (/from\s+['"]xlsx['"]|require\(\s*['"]xlsx['"]\s*\)/.test(content)) {
              offenders.push(full);
            }
          }
        }
      };
      walk(libDir);
      expect(offenders).toEqual([]);
    });

    it('rechaza archivos con extensión de macros (.xlsm), ZIP con vbaProject.bin y binario legado .xls', async () => {
      await expect(
        readExcelSheetsSafe(Buffer.from('dummy'), { filename: 'horarios.xlsm' })
      ).rejects.toMatchObject({ code: 'MACRO_NOT_ALLOWED' });

      // ZIP header (PK\x03\x04) con marca vbaProject.bin embebida
      const fakeZipWithMacro = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('xl/vbaProject.bin'),
      ]);
      await expect(
        readExcelSheetsSafe(fakeZipWithMacro, { filename: 'disfrazado.xlsx' })
      ).rejects.toMatchObject({ code: 'MACRO_NOT_ALLOWED' });

      // Magic header binario OLE2 (.xls legado)
      const ole2Header = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      await expect(
        readExcelSheetsSafe(ole2Header, { filename: 'legado.xls' })
      ).rejects.toMatchObject({ code: 'LEGACY_XLS_UNSUPPORTED' });
    });

    it('bloquea prototype pollution (__proto__/constructor) al convertir filas de Excel a registros', async () => {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Datos');
      ws.addRow(['__proto__', 'constructor', 'CCT', 'Nombre']);
      ws.addRow(['{"polluted":true}', 'bad', '21EBH0200X', 'Plantel Seguro']);
      const buf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      const result = await readExcelSheetsSafe(buf, { filename: 'seguro.xlsx' });
      expect(result.sheets).toHaveLength(1);
      expect(result.sheets[0].records).toHaveLength(1);
      const rec = result.sheets[0].records[0];
      expect(rec['CCT']).toBe('21EBH0200X');
      expect(rec['__proto__']).toBeUndefined();
      expect(rec['constructor']).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('aplica límite de hojas y filas en readExcelSheetsSafe', async () => {
      const wb = new ExcelJS.Workbook();
      wb.addWorksheet('S1').addRow(['A']);
      wb.addWorksheet('S2').addRow(['B']);
      wb.addWorksheet('S3').addRow(['C']);
      const buf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      await expect(
        readExcelSheetsSafe(buf, { filename: 'many.xlsx', maxSheets: 2 })
      ).rejects.toBeInstanceOf(UnsafeExcelError);
    });

    it('funciona en navegador sin global Buffer (ExcelUploadZone cliente) al leer ArrayBuffer .xlsx', async () => {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('911');
      ws.addRow(['CCT', 'PLANTEL', 'MATRICULA']);
      ws.addRow(['21EBH0200X', 'Héroes de la Patria', 180]);
      const raw: unknown = await wb.xlsx.writeBuffer();
      const arrayBuf: ArrayBuffer = raw instanceof Uint8Array
        ? (raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer)
        : (raw as ArrayBuffer);

      // Cargar el bundle browser oficial de exceljs (el que Next.js empaca para ExcelUploadZone)
      const { createRequire } = await import('node:module');
      const localRequire = createRequire(import.meta.url);
      const BrowserExcelJS = localRequire('exceljs/dist/exceljs.min.js') as typeof ExcelJS;

      const originalBuffer = globalThis.Buffer;
      try {
        (globalThis as unknown as { Buffer: undefined }).Buffer = undefined;
        const parsed = await readExcelSheetsSafe(arrayBuf, {
          filename: 'zona-browser.xlsx',
          createWorkbook: () => new BrowserExcelJS.Workbook(),
        });
        expect(parsed.sheets).toHaveLength(1);
        expect(parsed.sheets[0].records[0]['CCT']).toBe('21EBH0200X');
        expect(parsed.sheets[0].records[0]['MATRICULA']).toBe(180);

        // También valida ruta CSV pura sin Buffer global
        const csvBytes = new TextEncoder().encode('CCT,MATRICULA\n21EBH0200X,180\n');
        const csvParsed = await readExcelSheetsSafe(csvBytes.buffer, { filename: 'zona.csv' });
        expect(csvParsed.sheets[0].records[0]['CCT']).toBe('21EBH0200X');
      } finally {
        (globalThis as unknown as { Buffer: typeof Buffer }).Buffer = originalBuffer;
      }
    });

    it('rechaza con HTTP 413 cargas sobredimensionadas en /api/pdf/parse-paec y /api/admin/programs/extract', async () => {
      const oversizedFile = {
        name: 'enorme.pdf',
        type: 'application/pdf',
        size: MAX_PDF_UPLOAD_BYTES + 1024,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as File;

      const reqPaec = {
        headers: new Headers({ 'x-forwarded-for': '203.0.113.10' }),
        formData: async () => ({
          get: (key: string) => (key === 'pdf' ? oversizedFile : null),
        }),
      } as unknown as NextRequest;

      const resPaec = await parsePaecPost(reqPaec);
      expect(resPaec.status).toBe(413);

      const reqExtract = {
        headers: new Headers({ 'x-forwarded-for': '203.0.113.11' }),
        formData: async () => ({
          get: (key: string) => (key === 'file' ? oversizedFile : null),
        }),
      } as unknown as NextRequest;

      const resExtract = await extractProgramPost(reqExtract);
      expect(resExtract.status).toBe(413);
    });
  });

  // ── A-3: Rate Limiting compartido (429 + Retry-After) ────────────────────
  describe('A-3 · Rate limiting HTTP 429 con Retry-After', () => {
    it('emite HTTP 429 con Retry-After y X-RateLimit-* al superar el umbral en memoria', async () => {
      const policy = { maxRequests: 2, windowSeconds: 60 };
      const req = new Request('http://localhost/api/test', {
        headers: { 'x-forwarded-for': '198.51.100.42' },
      });

      expect(await enforceRateLimit(req, 'auth_login', { policyOverride: policy })).toBeNull();
      expect(await enforceRateLimit(req, 'auth_login', { policyOverride: policy })).toBeNull();

      const blocked = await enforceRateLimit(req, 'auth_login', { policyOverride: policy });
      expect(blocked).not.toBeNull();
      expect(blocked!.status).toBe(429);
      expect(Number(blocked!.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(blocked!.headers.get('X-RateLimit-Limit')).toBe('2');
      expect(blocked!.headers.get('X-RateLimit-Remaining')).toBe('0');
    });

    it('soporta almacén compartido PostgreSQL (Neon) sin dependencias externas', async () => {
      const fakeDb = vi.fn().mockResolvedValueOnce([
        { hit_count: 9, reset_epoch: Math.floor(Date.now() / 1000) + 120 },
      ]);

      const res = await checkRateLimit({
        policyName: 'auth_register',
        identifier: '198.51.100.77',
        dbClient: fakeDb as never,
      });

      expect(res.store).toBe('postgres');
      expect(res.allowed).toBe(false);
      expect(res.retryAfterSeconds).toBeGreaterThan(0);
      expect(fakeDb).toHaveBeenCalledTimes(1);
    });

    it('/api/auth/register responde 429 + Retry-After tras superar el límite por IP', async () => {
      // auth_register permite 8 intentos; el 9.º debe ser bloqueado con 429
      for (let i = 0; i < 8; i++) {
        const req = new NextRequest('http://localhost/api/auth/register', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': '198.51.100.99',
          },
          body: JSON.stringify({}), // 400 rápido, pero consume cuota del rate limiter
        });
        const res = await registerPost(req);
        expect(res.status).toBe(400);
      }

      const blockedReq = new NextRequest('http://localhost/api/auth/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '198.51.100.99',
        },
        body: JSON.stringify({}),
      });
      const blockedRes = await registerPost(blockedReq);
      expect(blockedRes.status).toBe(429);
      expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThan(0);
    });
  });
});
