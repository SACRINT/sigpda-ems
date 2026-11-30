/**
 * editorial-worker-real.test.ts — Test de Integración End-to-End con el Worker Container Real
 * SIGPDA-EMS · Motor Editorial de Alta Gama (Fase 2)
 *
 * Ejercita directamente el microservicio HTTP de server.js:
 * - Levanta el servidor en puerto efímero (listen 0).
 * - Configura EDITORIAL_WORKER_URL y EDITORIAL_WORKER_SECRET.
 * - Despacha el fixture canónico a través del cliente oficial (dispatchToEditorialWorker).
 * - Verifica que source === 'remote_worker' (cero fallback local).
 * - Verifica contenido real del PDF: pageCount >= 16, pdfBuffer > 50KB.
 * - Verifica que renderedSessionCount y renderedProductoIntegradorCount provengan
 *   de consultas reales con `typst query` dentro del worker.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import rawFixture from './fixtures/editorial/student-workbook-chapter.fixture.json';
import {
  dispatchToEditorialWorker,
  dispatchTypstSourceToWorker,
} from '@/lib/editorial/worker-client';
import { StudentChapter } from '@/lib/editorial/student-content-model';
import { createDocumentRenderer, modelToTypstSource, type DocumentModel } from '@/lib/document-render';

// Importar el handler real del worker
const {
  handleRequest,
  compileWithTypstChildProcess,
  withJsonRequestBody,
  resolveEffectiveCompileTimeoutMs,
// eslint-disable-next-line @typescript-eslint/no-require-imports
} = require('../../worker-editorial/server.js');

describe('Worker Container Typst — Integración Real sobre HTTP (P1-2)', () => {
  let testServer: http.Server;
  let workerBaseUrl: string;
  const TEST_SECRET = 'sigpda-adversarial-secret-2026';
  const originalEnvUrl = process.env.EDITORIAL_WORKER_URL;
  const originalEnvSecret = process.env.EDITORIAL_WORKER_SECRET;

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      testServer = http.createServer(handleRequest);
      testServer.listen(0, '127.0.0.1', () => {
        const addr = testServer.address();
        if (!addr || typeof addr === 'string') {
          return reject(new Error('No se pudo obtener dirección del servidor'));
        }
        workerBaseUrl = `http://127.0.0.1:${addr.port}`;
        process.env.EDITORIAL_WORKER_URL = workerBaseUrl;
        process.env.EDITORIAL_WORKER_SECRET = TEST_SECRET;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (originalEnvUrl !== undefined) {
      process.env.EDITORIAL_WORKER_URL = originalEnvUrl;
    } else {
      delete process.env.EDITORIAL_WORKER_URL;
    }

    if (originalEnvSecret !== undefined) {
      process.env.EDITORIAL_WORKER_SECRET = originalEnvSecret;
    } else {
      delete process.env.EDITORIAL_WORKER_SECRET;
    }

    await new Promise<void>((resolve, reject) => {
      testServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('debe responder al health check del worker en /health con 200 y versión de Typst', async () => {
    const res = await fetch(`${workerBaseUrl}/health`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.service).toBe('sigpda-editorial-worker');
    expect(data.typstVersion).toContain('typst');
  });

  it('debe responder al health check con método HEAD con 200 sin cuerpo', async () => {
    const res = await fetch(`${workerBaseUrl}/health`, { method: 'HEAD' });
    expect(res.status).toBe(200);
  });

  it('debe rechazar solicitudes con 401 si no se provee el secret de autenticación', async () => {
    const res = await fetch(`${workerBaseUrl}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: rawFixture }),
    });
    expect(res.status).toBe(401);
  });

  it('debe compilar el fixture canónico a través del worker real sobre HTTP sin caer en fallback local', async () => {
    const result = await dispatchToEditorialWorker(rawFixture as unknown as StudentChapter, {
      sourceDateEpoch: 0,
      timeoutMs: 30000,
    });

    // 1. Verificación crucial: el origen DEBE ser el worker remoto
    expect(result.source).toBe('remote_worker');
    expect(result.success).toBe(true);

    // 2. Integridad del buffer PDF generado por el worker
    expect(result.pdfBuffer).toBeDefined();
    expect(Buffer.isBuffer(result.pdfBuffer)).toBe(true);
    expect(result.pdfBuffer.length).toBeGreaterThan(50000);

    // 3. Paginación real y determinista (14 sesiones × 1 pág. + portada + preliminar = 16)
    expect(result.pageCount).toBeGreaterThanOrEqual(16);
    expect(result.pageCount).toBeLessThanOrEqual(30);

    // 4. Conteo de sesiones renderizadas reales (no tautológico, obtenido vía typst query en worker)
    expect(result.renderedSessionCount).toBe(14);

    // 5. Conteo de productos integradores renderizados reales (vía typst query en worker)
    expect(result.renderedProductoIntegradorCount).toBe(3);

    // 6. Hash SHA-256 válido
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);

    // 7. Métrica de latencia positiva
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result.binaryVersion).toContain('typst');
  }, 25000);

  it('debe rechazar con 400 si el payload del capítulo es inválido', async () => {
    const res = await fetch(`${workerBaseUrl}/compile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify({ chapter: { titulo: 'Sin sesiones' } }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('sesiones[]');
  });

  it('debe rechazar con 500 (fail-closed) en NODE_ENV=production si no hay secret configurado (P2-B)', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSecret = process.env.EDITORIAL_WORKER_SECRET;
    const envMutable = process.env as Record<string, string | undefined>;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      envMutable['NODE_ENV'] = 'production';
      delete process.env.EDITORIAL_WORKER_SECRET;

      const res = await fetch(`${workerBaseUrl}/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapter: rawFixture }),
      });

      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.error).toContain('EDITORIAL_WORKER_SECRET es obligatorio');
    } finally {
      stderrSpy.mockRestore();
      envMutable['NODE_ENV'] = prevNodeEnv;
      process.env.EDITORIAL_WORKER_SECRET = prevSecret;
    }
  });

  it('debe compilar exitosamente cuando PUBLIC_DIR apunta a un directorio con la imagen requerida por materialSpot', async () => {
    const testPublicDir = path.join(os.tmpdir(), `sigpda_test_public_${Date.now()}`);
    const materialesDir = path.join(testPublicDir, 'images', 'materiales');
    await fs.promises.mkdir(materialesDir, { recursive: true });

    const sourceMateriales = path.resolve(process.cwd(), 'public', 'images', 'materiales');
    await fs.promises.cp(sourceMateriales, materialesDir, { recursive: true });

    const prevPublicDir = process.env.PUBLIC_DIR;
    process.env.PUBLIC_DIR = testPublicDir;

    try {
      const res = await fetch(`${workerBaseUrl}/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_SECRET}`,
        },
        body: JSON.stringify({ chapter: rawFixture }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.pageCount).toBeGreaterThanOrEqual(16);
    } finally {
      if (prevPublicDir !== undefined) {
        process.env.PUBLIC_DIR = prevPublicDir;
      } else {
        delete process.env.PUBLIC_DIR;
      }
      await fs.promises.rm(testPublicDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 25000);

  it('debe fallar con 500 controlado cuando la imagen de materialSpot no existe en PUBLIC_DIR', async () => {
    const emptyPublicDir = path.join(os.tmpdir(), `sigpda_test_empty_public_${Date.now()}`);
    await fs.promises.mkdir(emptyPublicDir, { recursive: true });

    const prevPublicDir = process.env.PUBLIC_DIR;
    process.env.PUBLIC_DIR = emptyPublicDir;
    // El fallo de imagen es el comportamiento esperado de esta prueba negativa.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const res = await fetch(`${workerBaseUrl}/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_SECRET}`,
        },
        body: JSON.stringify({ chapter: rawFixture }),
      });

      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.success).toBe(false);
      expect(data.error).toContain('file not found');
    } finally {
      consoleErrorSpy.mockRestore();
      stderrSpy.mockRestore();
      if (prevPublicDir !== undefined) {
        process.env.PUBLIC_DIR = prevPublicDir;
      } else {
        delete process.env.PUBLIC_DIR;
      }
      await fs.promises.rm(emptyPublicDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 25000);

  it('debe rechazar con 401 y 400 las peticiones inválidas a /compile-source', async () => {
    const unauth = await fetch(`${workerBaseUrl}/compile-source`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ typstSource: '= Hola' }),
    });
    expect(unauth.status).toBe(401);

    const invalid = await fetch(`${workerBaseUrl}/compile-source`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify({ typstSource: '   ' }),
    });
    expect(invalid.status).toBe(400);
    const data = (await invalid.json()) as { error: string };
    expect(data.error).toContain('typstSource');
  });

  it('debe compilar fuente Typst genérica vía /compile-source y TypstPdfRenderAdapter usando worker remoto', async () => {
    const model: DocumentModel = {
      schemaVersion: 1,
      kind: 'generic',
      title: 'Prueba Remota Worker Typst',
      locale: 'es-MX',
      metadata: {},
      sections: [
        {
          id: 's1',
          orientation: 'portrait',
          blocks: [
            { type: 'heading', level: 1, text: 'Validación /compile-source' },
            {
              type: 'table',
              id: 't1',
              columns: [
                { header: 'Indicador', widthPct: 50 },
                { header: 'Valor', widthPct: 50 },
              ],
              rows: [{ cells: ['Aprobación', '95%'] }],
            },
          ],
        },
      ],
    };

    const source = modelToTypstSource(model);
    const compiled = await dispatchTypstSourceToWorker(source, { sourceDateEpoch: 0, timeoutMs: 25000 });
    expect(compiled.success).toBe(true);
    expect(compiled.source).toBe('remote_worker');
    expect(compiled.pageCount).toBeGreaterThanOrEqual(1);
    expect(compiled.pdfBuffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const rendered = await createDocumentRenderer('pdf-typst').render(model);
    expect(rendered.executionSource).toBe('remote_worker');
    expect(rendered.sha256).toBe(compiled.sha256);
  }, 25000);

  it('debe terminar Typst con SIGKILL cuando excede timeoutMs y aceptar UTF-8 multibyte en /compile-source', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sigpda_timeout_test_'));
    try {
      const typPath = path.join(tmpDir, 'doc.typ');
      const pdfPath = path.join(tmpDir, 'out.pdf');
      await fs.promises.writeFile(typPath, '#set page(paper: "us-letter")\n= Prueba timeout\n', 'utf8');
      await expect(
        compileWithTypstChildProcess(typPath, pdfPath, { workDir: tmpDir, timeoutMs: 1 })
      ).rejects.toThrow(/SIGKILL/i);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    const multiByteRes = await fetch(`${workerBaseUrl}/compile-source`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify({
        typstSource: '#set page(paper: "us-letter")\n= Evaluación Diagnóstica Ññ üáéíóú — Símbolos ✓\n',
        options: { sourceDateEpoch: 0 },
      }),
    });
    expect(multiByteRes.status).toBe(200);
    const json = (await multiByteRes.json()) as { success: boolean; pageCount: number };
    expect(json.success).toBe(true);
    expect(json.pageCount).toBeGreaterThanOrEqual(1);
  }, 25000);

  it('resuelve timeout seguro ante valores NaN/no positivos y maneja 413/throw síncrono en withJsonRequestBody (P3)', async () => {
    expect(resolveEffectiveCompileTimeoutMs('NaN', 60000)).toBe(60000);
    expect(resolveEffectiveCompileTimeoutMs('invalido', 60000)).toBe(60000);
    expect(resolveEffectiveCompileTimeoutMs(0, 60000)).toBe(60000);
    expect(resolveEffectiveCompileTimeoutMs(-50, 60000)).toBe(60000);
    expect(resolveEffectiveCompileTimeoutMs('', 60000)).toBe(60000);
    expect(resolveEffectiveCompileTimeoutMs('45000', 60000)).toBe(45000);

    const miniServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      withJsonRequestBody(req, res, 64, () => {
        throw new Error('fallo síncrono simulado');
      });
    });

    await new Promise<void>((resolve) => miniServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = miniServer.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Dirección inválida');
      }
      const base = `http://127.0.0.1:${addr.port}`;

      // 1) Throw síncrono dentro de onBody -> 500 JSON capturado limpiamente
      const resThrow = await fetch(base, {
        method: 'POST',
        body: JSON.stringify({ ok: true }),
      });
      expect(resThrow.status).toBe(500);
      const bodyThrow = (await resThrow.json()) as { success: boolean; error: string };
      expect(bodyThrow.success).toBe(false);

      // 2) Exceso de maxBytes -> HTTP 413 con JSON íntegro recibido por el cliente antes de destruir socket
      const res413 = await fetch(base, {
        method: 'POST',
        body: 'x'.repeat(256),
      });
      expect(res413.status).toBe(413);
      const body413 = (await res413.json()) as { error: string };
      expect(body413.error).toContain('demasiado grande');
    } finally {
      await new Promise<void>((resolve, reject) => {
        miniServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
