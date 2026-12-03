/**
 * editorial-v3-render-and-worker.test.ts — PR 4.7.3 Render Real v3 (Typst 0.15.1, worker-editorial, DOCX OOXML) + Retry/Timeout
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Pruebas reales (cero mocks de Typst/DOCX/HTTP):
 * 1. Compilación real en `worker-editorial/server.js` + Typst 0.15.1 sobre HTTP:
 *    - Renderiza `Caso Aplicado Resuelto` full-width en `v3` (`renderedAplicacionResueltaCount === 2`).
 *    - No renderiza caja vacía en `v2` (`renderedAplicacionResueltaCount === 0`).
 * 2. Render real DOCX Editorial V2 (`renderStudentChapterToDocx`):
 *    - `word/document.xml` contiene `Caso Aplicado Resuelto`, planteamiento, Paso 1..3, Resultado y Verificación.
 *    - Toda tabla permanece estrictamente <= 10320 DXA (sin desbordes fuera de margen).
 *    - Jamás filtra `practica[].solucion` al libro del estudiante.
 *    - En `v2` no imprime `Caso Aplicado Resuelto`.
 * 3. Resiliencia real de `worker-client.ts` (retry 502/503, fail-fast 400, aborto en timeout 504).
 */

import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionPlan } from '@/types/work-textbook';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';
import {
  StudentChapterSchema,
  type StudentChapter,
} from '@/lib/editorial/student-content-model';
import { renderStudentChapterToDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import {
  EditorialWorkerError,
  dispatchToEditorialWorker,
} from '@/lib/editorial/worker-client';
import { isTypstAvailableSync } from '@/lib/editorial/typst-compiler';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleRequest } = require('../../worker-editorial/server.js');

const HAS_TYPST = isTypstAvailableSync();
const SECRET_TEACHER_SOLUTION = 'SOLUCION_DOCENTE_CONFIDENCIAL_NO_ESTUDIANTE_9981';

function makeCanonicalV3Session(sessionNumber: number): SessionPlan {
  const adapter = getDisciplinaryAdapter('Cultura Digital I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, sessionNumber)) as {
    sessionPlans: SessionPlan[];
  };
  const plan = parsed.sessionPlans[0]!;
  // Inyectar marcador en solucion docente para probar que jamás se filtra al libro del estudiante
  if (Array.isArray(plan.practica) && plan.practica[0]) {
    plan.practica[0] = {
      ...plan.practica[0],
      solucion: [
        `${SECRET_TEACHER_SOLUTION} paso 1`,
        'Paso 2 de solución docente',
        'Paso 3 de solución docente',
      ],
    };
  }
  return plan;
}

function buildChapterFixture(contract: 'v2' | 'v3'): StudentChapter {
  const s1 = makeCanonicalV3Session(1);
  const s2 = makeCanonicalV3Session(2);
  if (contract === 'v2') {
    delete s1.contractVersion;
    delete s1.aplicacionResuelta;
    delete s2.contractVersion;
    delete s2.aplicacionResuelta;
  }

  const composed = composeStudentSessionsFromWorkbooks({
    uac_name: 'Cultura Digital I',
    workbooks_json: {
      block_0: {
        current: {
          blockName: 'Bloque 1',
          ...(contract === 'v3' ? { contractVersion: 'v3' } : {}),
          missions: [
            {
              title: 'Misión 1: Diagnóstico Digital Comunitario',
              sessionPlans: [s1, s2],
            },
          ],
        },
      },
    },
  });
  expect(composed.dropped).toEqual([]);
  expect(composed.sessions).toHaveLength(2);

  return StudentChapterSchema.parse({
    uac: 'Cultura Digital I',
    bloque: 'Bloque 1',
    editorialSubtitle: 'Alineado al MCCEMS y Proyectos Aula Escuela Comunidad (PAEC)',
    semestre: '1',
    cicloEscolar: '2026-2027',
    plantel: 'Bachillerato Oficial Puebla',
    cct: '21EBH0001X',
    zonaEscolar: 'Zona 086',
    sesiones: composed.sessions,
  });
}

describe('PR 4.7.3 — Render Real v3 (Typst 0.15.1 + worker-editorial + DOCX OOXML) y Worker Retry/Timeout', () => {
  describe('DOCX Editorial V2 — Caso Aplicado Resuelto full-width, <= 10320 DXA y privacidad docente', () => {
    it('renderiza Caso Aplicado Resuelto completo en DOCX v3, mantiene tablas <= 10320 DXA y nunca filtra solucion docente', async () => {
      const chapterV3 = buildChapterFixture('v3');
      const docxBuffer = await renderStudentChapterToDocx(chapterV3, {
        teacherName: 'Mtro. Prueba',
        paecProjectName: 'Higiene Digital Escolar',
        subsystem: 'bge',
      });

      expect(Buffer.isBuffer(docxBuffer)).toBe(true);
      expect(docxBuffer.length).toBeGreaterThan(5000);

      const zip = await JSZip.loadAsync(docxBuffer);
      const docXml = await zip.file('word/document.xml')?.async('string');
      expect(docXml).toBeDefined();

      // 1) Renderiza "Caso Aplicado Resuelto" + planteamiento + Paso 1..3 + Resultado + Verificación
      expect(docXml).toContain('Caso Aplicado Resuelto');
      expect(docXml).toContain(chapterV3.sesiones[0]!.aplicacionResuelta!.planteamiento.slice(0, 40));
      expect(docXml).toContain('Paso 1:');
      expect(docXml).toContain('Paso 2:');
      expect(docXml).toContain('Paso 3:');
      expect(docXml).toContain('Resultado:');
      expect(docXml).toContain('Verificación:');
      expect(docXml).not.toMatch(/Paso\s*1:\s*Paso\s*1:/i);

      // 2) Cero fuga de la solución de práctica (exclusiva del solucionario docente)
      expect(docXml).not.toContain(SECRET_TEACHER_SOLUTION);

      // 3) Invariante OOXML: toda tabla (incluyendo la caja full-width) tiene suma de columnas <= 10320 DXA
      const tblGrids = docXml!.match(/<w:tblGrid>[\s\S]*?<\/w:tblGrid>/g) ?? [];
      expect(tblGrids.length).toBeGreaterThan(0);
      for (const grid of tblGrids) {
        const colWidths = Array.from(grid.matchAll(/w:w="(\d+)"/g)).map((m) => Number(m[1]));
        const sum = colWidths.reduce((a, b) => a + b, 0);
        expect(sum).toBeLessThanOrEqual(10320);
      }
    });

    it('en DOCX v2 (sin aplicacionResuelta) NO imprime cajas vacías de Caso Aplicado Resuelto', async () => {
      const chapterV2 = buildChapterFixture('v2');
      const docxBuffer = await renderStudentChapterToDocx(chapterV2, {
        teacherName: 'Mtro. Prueba',
        subsystem: 'bge',
      });
      const zip = await JSZip.loadAsync(docxBuffer);
      const docXml = await zip.file('word/document.xml')?.async('string');
      expect(docXml).toBeDefined();
      expect(docXml).not.toContain('Caso Aplicado Resuelto');
      expect(docXml).not.toContain(SECRET_TEACHER_SOLUTION);
    });
  });

  describe.skipIf(!HAS_TYPST)('Typst 0.15.1 + worker-editorial/server.js real sobre HTTP', () => {
    let server: http.Server;
    let baseUrl: string;
    const prevUrl = process.env.EDITORIAL_WORKER_URL;
    const prevSecret = process.env.EDITORIAL_WORKER_SECRET;
    const secret = 'pr-473-worker-secret';

    beforeAll(async () => {
      await new Promise<void>((resolve, reject) => {
        server = http.createServer(handleRequest);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (!addr || typeof addr === 'string') return reject(new Error('No addr'));
          baseUrl = `http://127.0.0.1:${addr.port}`;
          process.env.EDITORIAL_WORKER_URL = baseUrl;
          process.env.EDITORIAL_WORKER_SECRET = secret;
          resolve();
        });
      });
    });

    afterAll(async () => {
      if (prevUrl !== undefined) process.env.EDITORIAL_WORKER_URL = prevUrl;
      else delete process.env.EDITORIAL_WORKER_URL;
      if (prevSecret !== undefined) process.env.EDITORIAL_WORKER_SECRET = prevSecret;
      else delete process.env.EDITORIAL_WORKER_SECRET;
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    it('compila capítulo v3 en worker-editorial real y certifica renderedAplicacionResueltaCount === 2 (y 0 en v2)', async () => {
      const chapterV3 = buildChapterFixture('v3');
      const resV3 = await dispatchToEditorialWorker(chapterV3, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
      });

      expect(resV3.source).toBe('remote_worker');
      expect(resV3.success).toBe(true);
      expect(resV3.pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(resV3.renderedSessionCount).toBe(2);
      expect(resV3.renderedAplicacionResueltaCount).toBe(2);
      expect(resV3.pageCount).toBeGreaterThanOrEqual(3);

      const chapterV2 = buildChapterFixture('v2');
      const resV2 = await dispatchToEditorialWorker(chapterV2, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
      });
      expect(resV2.source).toBe('remote_worker');
      expect(resV2.renderedSessionCount).toBe(2);
      expect(resV2.renderedAplicacionResueltaCount).toBe(0);
    }, 30_000);
  });

  describe('Worker Client — Resiliencia de retry (502/503), fail-fast (400) y timeout (504)', () => {
    const prevUrl = process.env.EDITORIAL_WORKER_URL;
    const prevSecret = process.env.EDITORIAL_WORKER_SECRET;

    afterAll(() => {
      if (prevUrl !== undefined) process.env.EDITORIAL_WORKER_URL = prevUrl;
      else delete process.env.EDITORIAL_WORKER_URL;
      if (prevSecret !== undefined) process.env.EDITORIAL_WORKER_SECRET = prevSecret;
      else delete process.env.EDITORIAL_WORKER_SECRET;
    });

    it('reintenta ante 502/503 transitorios y recupera en el 3er intento respetando el presupuesto', async () => {
      let hits = 0;
      const fakePdf = Buffer.from('%PDF-1.7\n' + '0'.repeat(200)).toString('base64');
      const flakyServer = http.createServer((_req, res) => {
        hits++;
        res.setHeader('Content-Type', 'application/json');
        if (hits <= 2) {
          res.writeHead(hits === 1 ? 502 : 503);
          res.end(JSON.stringify({ error: 'Render cold start' }));
          return;
        }
        res.writeHead(200);
        res.end(
          JSON.stringify({
            success: true,
            sha256: 'a'.repeat(64),
            pageCount: 3,
            durationMs: 42,
            nodeHeapDeltaMb: 1,
            renderedSessionCount: 2,
            renderedProductoIntegradorCount: 2,
            renderedAplicacionResueltaCount: 2,
            binaryVersion: 'typst 0.15.1',
            pdfBase64: fakePdf,
          }),
        );
      });

      await new Promise<void>((resolve) => flakyServer.listen(0, '127.0.0.1', resolve));
      const addr = flakyServer.address();
      if (!addr || typeof addr === 'string') throw new Error('No addr');
      process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${addr.port}`;
      process.env.EDITORIAL_WORKER_SECRET = 'test-secret';

      try {
        const chapter = buildChapterFixture('v3');
        const res = await dispatchToEditorialWorker(chapter, {
          timeoutMs: 10_000,
          maxRetries: 2,
          retryDelayMs: 10,
          allowLocalFallback: false,
        });
        expect(hits).toBe(3);
        expect(res.source).toBe('remote_worker');
        expect(res.renderedAplicacionResueltaCount).toBe(2);
      } finally {
        await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
      }
    });

    it('falla rápido sin reintentar en 400 (error no transitorio) y aborta con timeout 504 si el worker se cuelga', async () => {
      let badReqHits = 0;
      const badServer = http.createServer((_req, res) => {
        badReqHits++;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload inválido' }));
      });
      await new Promise<void>((resolve) => badServer.listen(0, '127.0.0.1', resolve));
      const badAddr = badServer.address();
      if (!badAddr || typeof badAddr === 'string') throw new Error('No badAddr');
      process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${badAddr.port}`;
      process.env.EDITORIAL_WORKER_SECRET = 'test-secret';

      const chapter = buildChapterFixture('v3');
      try {
        await expect(
          dispatchToEditorialWorker(chapter, {
            timeoutMs: 5_000,
            maxRetries: 2,
            retryDelayMs: 10,
            allowLocalFallback: false,
          }),
        ).rejects.toSatisfy((err: unknown) => {
          return (
            err instanceof EditorialWorkerError &&
            err.statusCode === 400 &&
            err.attempts === 1 &&
            err.isTransient === false
          );
        });
        expect(badReqHits).toBe(1);
      } finally {
        await new Promise<void>((resolve) => badServer.close(() => resolve()));
      }

      // Ahora probar timeout real (servidor que nunca responde dentro del budget)
      let slowHits = 0;
      const slowTimers: Array<ReturnType<typeof setTimeout>> = [];
      const slowServer = http.createServer((_req, res) => {
        slowHits++;
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('{}');
          }
        }, 3000);
        slowTimers.push(t);
      });
      await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
      const slowAddr = slowServer.address();
      if (!slowAddr || typeof slowAddr === 'string') throw new Error('No slowAddr');
      process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${slowAddr.port}`;

      try {
        await expect(
          dispatchToEditorialWorker(chapter, {
            timeoutMs: 250,
            maxRetries: 2,
            retryDelayMs: 10,
            allowLocalFallback: false,
          }),
        ).rejects.toSatisfy((err: unknown) => {
          return (
            err instanceof EditorialWorkerError &&
            err.isTimeout === true &&
            err.statusCode === 504
          );
        });
        expect(slowHits).toBe(1);
      } finally {
        slowTimers.forEach(clearTimeout);
        await new Promise<void>((resolve) => slowServer.close(() => resolve()));
      }
    });

    it('P3: propaga errores no transitorios (400/401/403/422) sin enmascararlos con fallback local aunque Typst exista', async () => {
      const chapter = buildChapterFixture('v3');
      for (const statusCode of [400, 401, 403, 422]) {
        const errServer = http.createServer((_req, res) => {
          res.writeHead(statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rejected with ${statusCode}` }));
        });
        await new Promise<void>((resolve) => errServer.listen(0, '127.0.0.1', resolve));
        const addr = errServer.address();
        if (!addr || typeof addr === 'string') throw new Error('No addr');
        process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${addr.port}`;
        process.env.EDITORIAL_WORKER_SECRET = 'test-secret';

        try {
          await expect(
            dispatchToEditorialWorker(chapter, {
              timeoutMs: 5_000,
              maxRetries: 2,
              retryDelayMs: 10,
              allowLocalFallback: true,
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof EditorialWorkerError &&
              err.statusCode === statusCode &&
              err.isTransient === false,
          );
        } finally {
          await new Promise<void>((resolve) => errServer.close(() => resolve()));
        }
      }
    });
  });

  describe('P3: Preflight editorial:health falla con exit != 0 ante templateMatches=false', () => {
    const execFileAsync = promisify(execFile);
    const scriptPath = path.resolve(process.cwd(), 'scripts', 'check-editorial-worker.mjs');

    it('devuelve exit code 2 cuando templateVersion remoto difiere del local y 0 cuando coincide', async () => {
      let servedTemplateVersion = 'tpl:stale00000000000';
      const healthServer = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'ok',
              typstVersion: 'typst 0.15.1 (test)',
              templateVersion: servedTemplateVersion,
              fontsLoaded: ['Inter', 'Merriweather'],
              uptimeSec: 12,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
      const addr = healthServer.address();
      if (!addr || typeof addr === 'string') throw new Error('No addr');
      const healthBaseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1) templateVersion desfasado -> falla con exit != 0 y reporta templateMatches: false
        let failedCode: number | undefined;
        let failedStdout = '';
        let failedStderr = '';
        try {
          await execFileAsync(process.execPath, [scriptPath], {
            env: { ...process.env, EDITORIAL_WORKER_URL: healthBaseUrl },
          });
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string };
          failedCode = e.code;
          failedStdout = e.stdout || '';
          failedStderr = e.stderr || '';
        }
        expect(failedCode).toBe(2);
        expect(failedStdout).toContain('"templateMatches": false');
        expect(failedStderr).toContain('templateVersion remoto');

        // Extraer localTemplateVersion del JSON para probar paridad exacta -> exit 0
        const match = /"localTemplateVersion":\s*"([^"]+)"/.exec(failedStdout);
        expect(match?.[1]).toMatch(/^tpl:[0-9a-f]{16}$/);
        servedTemplateVersion = match![1]!;

        const okRun = await execFileAsync(process.execPath, [scriptPath], {
          env: { ...process.env, EDITORIAL_WORKER_URL: healthBaseUrl },
        });
        expect(okRun.stdout).toContain('"templateMatches": true');
      } finally {
        await new Promise<void>((resolve) => healthServer.close(() => resolve()));
      }
    });
  });
});
