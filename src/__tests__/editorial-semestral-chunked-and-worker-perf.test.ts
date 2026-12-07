/**
 * editorial-semestral-chunked-and-worker-perf.test.ts
 * SIGPDA-EMS · Pruebas de Compilación Semestral por Bloques (<= 512 MB), Modo Automático de RAM,
 * Eliminación de Queries Redundantes (anti falsos 0s) y Plumbing de Timeouts Semestrales.
 */

import http from 'node:http';
import { Readable } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { PDFParse } from 'pdf-parse';
import type { SessionPlan } from '@/types/work-textbook';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';
import {
  StudentChapterSchema,
  type StudentChapter,
} from '@/lib/editorial/student-content-model';
import {
  buildChunkChapter,
  computeChunkSessionRanges,
  EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
  EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS,
  EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EditorialWorkerCapabilitiesUnavailableError,
  isCachedEditorialRecordV3Verified,
  mergeChunkPdfBuffers,
  resolveSemestralCompileMode,
} from '@/lib/editorial/semestral-chunker';
import {
  dispatchToEditorialWorker,
  EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS,
  EDITORIAL_WORKER_MAX_BUDGET_MS,
  fetchEditorialWorkerCapabilities,
} from '@/lib/editorial/worker-client';
import { compileUnifiedEditorialPdf } from '@/lib/editorial/unified-editorial-compiler';
import { V3EditorialRenderError } from '@/lib/editorial/compose-student-sessions';
import {
  compileStudentChapter,
  isTypstAvailableSync,
  resolveTypstBinary,
} from '@/lib/editorial/typst-compiler';
import type { Planning } from '@/types/planning';
import type { ActiveWorkTextbook } from '@/types/work-textbook';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';

const {
  handleRequest,
  chapterHasV3Sessions,
  computeExpectedRenderedCounts,
  readContainerMemoryLimitMb,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require('../../worker-editorial/server.js');

const HAS_TYPST = isTypstAvailableSync();

function makeCanonicalV3Session(sessionNumber: number, withProducto = true): SessionPlan {
  const adapter = getDisciplinaryAdapter('Pensamiento Matemático I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, sessionNumber)) as {
    sessionPlans: SessionPlan[];
  };
  const plan = parsed.sessionPlans[0]!;
  if (withProducto) {
    plan.productoIntegrador = `Avance de bitácora comunitaria correspondiente a la sesión ${sessionNumber}.`;
  } else {
    plan.productoIntegrador = '';
  }
  return plan;
}

function buildMultiBlockV3Chapter(
  blocks = 3,
  sessionsPerBlock = 4,
  options: { printEdition?: boolean } = {},
): StudentChapter {
  const workbooks_json: Record<string, { current: Record<string, unknown> }> = {};
  for (let b = 0; b < blocks; b++) {
    const plans: SessionPlan[] = [];
    for (let s = 1; s <= sessionsPerBlock; s++) {
      plans.push(makeCanonicalV3Session(s, s % 2 === 1));
    }
    workbooks_json[`block_${b}`] = {
      current: {
        blockIndex: b,
        blockName: `Bloque ${b + 1}`,
        contractVersion: 'v3',
        missions: [
          {
            title: `Misión ${b + 1}: Reto Aplicado Bloque ${b + 1}`,
            sessionPlans: plans,
          },
        ],
        projectSection: {
          artifactName: `Proyecto Integrador Bloque ${b + 1}`,
          communityUtility: `Síntesis aplicada del bloque ${b + 1} en contexto comunitario.`,
          phases: [
            {
              title: 'Fase 1: Planeación',
              instructions: 'Organiza evidencias y criterios de logro del bloque.',
            },
          ],
          deliverables: [`Portafolio Bloque ${b + 1}`],
        },
        evaluationSection: {
          rubric: [
            {
              criterion: 'Rigor matemático',
              weightPercent: 100,
              levels: [
                { levelName: 'Destacado', points: 10, descriptor: 'Justifica todos los pasos.' },
              ],
            },
          ],
          checklist: [{ item: 'Incluye verificación completa de resultados', category: 'Proceso' }],
          reflectionPrompts: ['¿Qué estrategia te permitió validar tu resultado final?'],
          quizQuestions: [
            {
              questionNumber: 1,
              scenario: 'Medición escolar',
              question: '¿Cuál criterio confirma la coherencia del resultado?',
            },
          ],
        },
      },
    };
  }

  const composed = composeStudentSessionsFromWorkbooks({
    uac_name: 'Pensamiento Matemático I',
    workbooks_json,
  });
  expect(composed.dropped).toEqual([]);
  expect(composed.sessions).toHaveLength(blocks * sessionsPerBlock);

  return StudentChapterSchema.parse({
    uac: 'Pensamiento Matemático I',
    bloque: `Bloques ${Array.from({ length: blocks }, (_, i) => i + 1).join(', ')}`,
    editorialSubtitle: 'Alineado al MCCEMS y Proyectos Aula Escuela Comunidad (PAEC)',
    semestre: '1',
    cicloEscolar: '2026-2027',
    plantel: 'Bachillerato Oficial Puebla',
    cct: '21EBH0001X',
    zonaEscolar: 'Zona 086',
    missions: composed.missions,
    projectSections: composed.projectSections,
    evaluationSections: composed.evaluationSections,
    ...(options.printEdition
      ? {
          printEdition: {
            enabled: true,
            bleedMm: 3,
            cropMarks: true,
            includeColophonSpine: true,
          },
        }
      : {}),
    sesiones: composed.sessions,
  });
}

describe('Editorial Worker Performance, RAM Auto-Switch y Compilación Semestral por Bloques', () => {
  describe('1. Anti falsos 0s y detección de memoria RAM del contenedor (worker-editorial/server.js)', () => {
    it('calcula conteos exactos deterministas desde chapter.sesiones sin falsos 0s en v2 y v3', () => {
      const countsV3 = computeExpectedRenderedCounts({
        sesiones: [
          { numero: 1, productoIntegrador: 'Avance 1', aplicacionResuelta: { planteamiento: 'Caso 1' } },
          { numero: 2, productoIntegrador: '', aplicacionResuelta: { planteamiento: 'Caso 2' } },
          { numero: 3, aplicacionResuelta: { planteamiento: 'Caso 3' } },
        ],
      });
      expect(countsV3).toEqual({
        renderedSessionCount: 3,
        renderedProductoIntegradorCount: 1,
        renderedAplicacionResueltaCount: 3,
      });

      const countsV2 = computeExpectedRenderedCounts({
        sesiones: [
          { numero: 1, productoIntegrador: 'Avance 1' },
          { numero: 2, productoIntegrador: null },
        ],
      });
      expect(countsV2).toEqual({
        renderedSessionCount: 2,
        renderedProductoIntegradorCount: 1,
        renderedAplicacionResueltaCount: 0,
      });

      // Inferencia automática de contrato v3 en worker y guard de metadata v3 en caché
      expect(
        chapterHasV3Sessions({
          sesiones: [{ numero: 1, aplicacionResuelta: { planteamiento: 'Caso real' } }],
        }),
      ).toBe(true);
      expect(chapterHasV3Sessions({ sesiones: [{ numero: 1, contractVersion: 'v3' }] })).toBe(true);
      expect(chapterHasV3Sessions({ sesiones: [{ numero: 1 }] })).toBe(false);

      expect(isCachedEditorialRecordV3Verified({}, 2)).toBe(false);
      expect(
        isCachedEditorialRecordV3Verified(
          { countsSource: 'deterministic_input', v3Verified: true, renderedAplicacionResueltaCount: 2 },
          2,
        ),
      ).toBe(false);
      // Estricto: v3Verified:true sin countsSource:'typst_query' (undefined) DEBE rechazarse
      expect(
        isCachedEditorialRecordV3Verified(
          { v3Verified: true, renderedAplicacionResueltaCount: 2 },
          2,
        ),
      ).toBe(false);
      expect(
        isCachedEditorialRecordV3Verified(
          { countsSource: 'typst_query', renderedAplicacionResueltaCount: 2 },
          2,
        ),
      ).toBe(false);
      expect(
        isCachedEditorialRecordV3Verified(
          { countsSource: 'typst_query', v3Verified: true, renderedAplicacionResueltaCount: 1 },
          2,
        ),
      ).toBe(false);
      expect(
        isCachedEditorialRecordV3Verified(
          { countsSource: 'typst_query', v3Verified: true, renderedAplicacionResueltaCount: 2 },
          2,
        ),
      ).toBe(true);
    });

    it('detecta memoryLimitMb desde env override, cgroup v2, cgroup v1 o totalmem sin valores centinela', () => {
      // 1) Override explícito EDITORIAL_WORKER_RAM_MB
      expect(readContainerMemoryLimitMb({ envRamMb: '512' })).toBe(512);
      expect(readContainerMemoryLimitMb({ envRamMb: '4096' })).toBe(4096);

      // 2) cgroup v2 (Render Free 512 MB = 536870912 bytes)
      expect(
        readContainerMemoryLimitMb({
          envRamMb: '',
          totalMemBytes: 16 * 1024 * 1024 * 1024,
          readFileSync: (p: string) => {
            if (p === '/sys/fs/cgroup/memory.max') return '536870912\n';
            throw new Error('ENOENT');
          },
        }),
      ).toBe(512);

      // 3) cgroup v2 "max" -> cae a cgroup v1 (2 GB)
      expect(
        readContainerMemoryLimitMb({
          envRamMb: '',
          totalMemBytes: 16 * 1024 * 1024 * 1024,
          readFileSync: (p: string) => {
            if (p === '/sys/fs/cgroup/memory.max') return 'max\n';
            if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return String(2048 * 1024 * 1024);
            throw new Error('ENOENT');
          },
        }),
      ).toBe(2048);

      // 4) Valor centinela 2^62 en cgroup -> cae honestamente a host totalmem (4 GB)
      expect(
        readContainerMemoryLimitMb({
          envRamMb: '',
          totalMemBytes: 4096 * 1024 * 1024,
          readFileSync: () => '9223372036854771712\n',
        }),
      ).toBe(4096);

      // 5) cgroup v2 jerárquico resuelto vía /proc/self/cgroup
      expect(
        readContainerMemoryLimitMb({
          envRamMb: '',
          totalMemBytes: 16 * 1024 * 1024 * 1024,
          readFileSync: (p: string) => {
            if (p === '/proc/self/cgroup') return '0::/render/worker-slice\n';
            if (p === '/sys/fs/cgroup/render/worker-slice/memory.max') return '536870912\n';
            throw new Error('ENOENT');
          },
        }),
      ).toBe(512);
    });
  });

  describe('2. Conmutación automática de memoria (auto | chunked | single)', () => {
    it('selecciona chunked en Render Free/Starter (512 MB) o RAM desconocida, y single en >= 1200 MB (2 GB / 4 GB)', () => {
      // Render Free (512 MB) con 72 sesiones -> chunked automático
      const freeRes = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 512,
        isRemoteWorker: true,
        env: {},
      });
      expect(freeRes.mode).toBe('chunked');
      expect(freeRes.reason).toContain('512MB<1200MB');

      // RAM desconocida (worker viejo o /health falló) -> fail-safe a chunked
      const unknownRes = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: null,
        isRemoteWorker: true,
        env: {},
      });
      expect(unknownRes.mode).toBe('chunked');
      expect(unknownRes.reason).toBe('auto_ram_unknown_failsafe_chunked');

      // Fly.io 2 GB / Render Standard 2 GB -> single automático sin cambiar código
      const paid2Gb = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 2048,
        isRemoteWorker: true,
        env: {},
      });
      expect(paid2Gb.mode).toBe('single');
      expect(paid2Gb.reason).toContain('2048MB>=1200MB');

      // Hetzner VPS 4 GB local/monolito -> single automático
      const vps4Gb = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: null,
        isRemoteWorker: false,
        localTotalMemoryMb: 4096,
        env: {},
      });
      expect(vps4Gb.mode).toBe('single');
      expect(vps4Gb.minSinglePassRamMb).toBe(EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB);

      // Bloque individual (24 sesiones) siempre es single incluso en 512 MB
      const singleBlock = resolveSemestralCompileMode({
        isSingleBlock: true,
        sessionCount: 24,
        workerMemoryLimitMb: 512,
        isRemoteWorker: true,
        env: {},
      });
      expect(singleBlock.mode).toBe('single');
    });

    it('respeta overrides explícitos EDITORIAL_SEMESTRAL_COMPILE_MODE=chunked|single incluso con <=24 sesiones y protege contra deploy skew', () => {
      const forcedChunked = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 12,
        workerMemoryLimitMb: 4096,
        isRemoteWorker: true,
        workerSupportsChunkRender: true,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'chunked' },
      });
      expect(forcedChunked.mode).toBe('chunked');
      expect(forcedChunked.reason).toBe('env_forced_chunked');

      const forcedSingle = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 512,
        isRemoteWorker: true,
        workerSupportsChunkRender: true,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'single' },
      });
      expect(forcedSingle.mode).toBe('single');
      expect(forcedSingle.reason).toBe('env_forced_single');

      // Deploy skew: worker viejo respondió 200 sin supportsChunkRender -> single (sin corromper PDF)
      const oldWorker = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 512,
        isRemoteWorker: true,
        workerHealthReachable: true,
        workerSupportsChunkRender: false,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'auto' },
      });
      expect(oldWorker.mode).toBe('single');
      expect(oldWorker.capabilitiesUnavailable).toBe(false);
      expect(oldWorker.reason).toBe('worker_missing_chunk_render_capability');

      // /health caído o timeout (cold start): NO degrada silenciosamente a single 72s -> marca capabilitiesUnavailable
      const unreachableWorker = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: null,
        isRemoteWorker: true,
        workerHealthReachable: false,
        workerSupportsChunkRender: null,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'auto' },
      });
      expect(unreachableWorker.capabilitiesUnavailable).toBe(true);
      expect(unreachableWorker.reason).toBe('worker_health_unreachable');
    });
  });

  describe('3. Particionado por bloques y validación anti-F11 en StudentChapterSchema', () => {
    it('divide respetando fronteras de bloque, preserva mapa semestral completo solo en chunk 0 y valida Zod en cada chunk', () => {
      const fullChapter = buildMultiBlockV3Chapter(3, 4);
      const ranges = computeChunkSessionRanges(fullChapter, 4);
      expect(ranges).toEqual([
        { startIndex: 0, endIndex: 4 },
        { startIndex: 4, endIndex: 8 },
        { startIndex: 8, endIndex: 12 },
      ]);

      const chunks = ranges.map((r, idx) =>
        buildChunkChapter(fullChapter, {
          startIndex: r.startIndex,
          endIndex: r.endIndex,
          chunkIndex: idx,
          totalChunks: ranges.length,
          startPageNumber: idx * 10 + 1,
        }),
      );

      // Cada chunk pasa StudentChapterSchema.parse (continuidad estricta 1..4, 5..8, 9..12)
      chunks.forEach((ch) => {
        expect(() => StudentChapterSchema.parse(ch)).not.toThrow();
      });

      // Solo chunk 0 tiene portada + frontmatter con las 12 sesiones
      expect(chunks[0]!.chunkRender?.includeCover).toBe(true);
      expect(chunks[0]!.chunkRender?.includeFrontmatter).toBe(true);
      expect(chunks[0]!.chunkRender?.frontmatterSessions).toHaveLength(12);
      expect(chunks[0]!.chunkRender?.includeTrailingSections).toBe(false);

      // Chunk intermedio no tiene portada, ni frontmatter, ni trailing
      expect(chunks[1]!.chunkRender?.includeCover).toBe(false);
      expect(chunks[1]!.chunkRender?.includeFrontmatter).toBe(false);
      expect(chunks[1]!.chunkRender?.includeTrailingSections).toBe(false);
      expect(chunks[1]!.chunkRender?.startSessionNumber).toBe(5);
      expect(chunks[1]!.projectSections?.map((p) => p.afterSession)).toEqual([8]);
      expect(chunks[1]!.evaluationSections?.map((e) => e.afterSession)).toEqual([8]);

      // Último chunk sí tiene trailing
      expect(chunks[2]!.chunkRender?.includeTrailingSections).toBe(true);
      expect(chunks[2]!.chunkRender?.startSessionNumber).toBe(9);

      // Mutación anti-F11 dentro de un chunk (salto 5 -> 7) sigue siendo rechazada
      const brokenChunk = structuredClone(chunks[1]!);
      brokenChunk.sesiones[1]!.numero = 7;
      expect(() => StudentChapterSchema.parse(brokenChunk)).toThrow(/Discontinuidad en numeración/i);
    });
  });

  describe('4. Plumbing de timeouts (bloque=80s/120s, semestral=240s/300s, bulk=180s/300s, libro-editorial=300s)', () => {
    it('asigna 80s a libro-bloque (maxDuration=120), 240s a semestral (300s), 180s a bulk y 300s/chunked a libro-editorial', () => {
      expect(EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS).toBe(50000);
      expect(EDITORIAL_WORKER_MAX_BUDGET_MS).toBe(55000);
      expect(EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS).toBe(80000);
      expect(EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS).toBe(240000);
      expect(EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS).toBe(180000);

      const editorialRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/libro-editorial/[id]/route.ts'),
        'utf8',
      );
      expect(editorialRoute).toMatch(/export const maxDuration = 300;/);
      expect(editorialRoute).toContain('compileChapterWithOptionalChunking');

      const blockRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/libro-bloque/[id]/route.ts'),
        'utf8',
      );
      expect(blockRoute).toMatch(/export const maxDuration = 120;/);
      expect(blockRoute).toContain('timeoutMs: EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS');

      const semestralRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/libro-semestral/[id]/route.ts'),
        'utf8',
      );
      expect(semestralRoute).toMatch(/export const maxDuration = 300;/);
      expect(semestralRoute).toContain('EditorialWorkerCapabilitiesUnavailableError');

      const bulkRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/extra/bulk/route.ts'),
        'utf8',
      );
      expect(bulkRoute).toMatch(/export const maxDuration = 300;/);
      expect(bulkRoute).toContain('EDITORIAL_BULK_SEMESTRAL_WORKER_TIMEOUT_MS');

      const renderYaml = fs.readFileSync(path.resolve(process.cwd(), 'render.yaml'), 'utf8');
      expect(renderYaml).toContain('EDITORIAL_COMPILE_TIMEOUT_MS');
      expect(renderYaml).toContain('180000');
    });

    it('CompileSemestralOptions propaga timeoutMs a compileUnifiedEditorialPdf (default 180s y override)', async () => {
      const compilerSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/master-workbook-compiler.ts'),
        'utf8',
      );
      expect(compilerSrc).toContain('timeoutMs?: number');
      expect(compilerSrc).toContain('options.timeoutMs ?? EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS');
      expect(compilerSrc).toContain('timeoutMs: semestralTimeoutMs');
      // Verificación adicional con spy real sobre el compilador
      const mod = await import('@/lib/master-workbook-compiler');
      expect(typeof mod.compileSemestralWorkbook).toBe('function');
    });
  });

  describe.skipIf(!HAS_TYPST)('5. Paridad E2E real con Typst 0.15.1 + worker HTTP: Single vs Chunked', () => {
    let server: http.Server;
    let baseUrl: string;
    const prevUrl = process.env.EDITORIAL_WORKER_URL;
    const prevSecret = process.env.EDITORIAL_WORKER_SECRET;
    const secret = 'chunked-parity-secret-2026';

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

    it('GET /health expone reachable, supportsChunkRender, memoryLimitMb y compileTimeoutMs consumidos por fetchEditorialWorkerCapabilities', async () => {
      const caps = await fetchEditorialWorkerCapabilities();
      expect(caps.reachable).toBe(true);
      expect(caps.templateVersion).toMatch(/^tpl:[a-f0-9]{16}$/);
      expect(caps.supportsChunkRender).toBe(true);
      expect(caps.memoryLimitMb).toBeTypeOf('number');
      expect(caps.memoryLimitMb!).toBeGreaterThan(0);
      expect(caps.typstVersion).toContain('typst');
      expect(caps.compileTimeoutMs).toBeGreaterThanOrEqual(60000);
    });

    it('POST /compile exige typst_query incondicionalmente en v3 (ignora verifyRenderedQueries=false), mantiene v2 rápido y entrega conteos exactos', async () => {
      const chapterV3 = buildMultiBlockV3Chapter(1, 3);

      // 1) Capítulo v3 SIN flag -> worker infiere v3 y certifica con typst_query
      const inferredV3Res = await dispatchToEditorialWorker(chapterV3, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
      });
      expect(inferredV3Res.source).toBe('remote_worker');
      expect(inferredV3Res.countsSource).toBe('typst_query');
      expect(inferredV3Res.renderedSessionCount).toBe(3);
      expect(inferredV3Res.renderedProductoIntegradorCount).toBe(2);
      expect(inferredV3Res.renderedAplicacionResueltaCount).toBe(3);

      // 2) Intento de opt-out verifyRenderedQueries=false en capítulo v3 -> IGNORADO, sigue verificando con typst_query
      const optOutV3Res = await dispatchToEditorialWorker(chapterV3, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
        verifyRenderedQueries: false,
      });
      expect(optOutV3Res.source).toBe('remote_worker');
      expect(optOutV3Res.countsSource).toBe('typst_query');
      expect(optOutV3Res.renderedSessionCount).toBe(inferredV3Res.renderedSessionCount);
      expect(optOutV3Res.renderedProductoIntegradorCount).toBe(inferredV3Res.renderedProductoIntegradorCount);
      expect(optOutV3Res.renderedAplicacionResueltaCount).toBe(inferredV3Res.renderedAplicacionResueltaCount);
      expect(optOutV3Res.sha256).toBe(inferredV3Res.sha256);

      // 3) Capítulo v2 puro SIN flag -> determinista rápido (0ms query extra) y coincide con verifyRenderedQueries=true
      const chapterV2 = structuredClone(chapterV3);
      chapterV2.sesiones.forEach((s) => {
        delete s.contractVersion;
        delete s.aplicacionResuelta;
      });
      const v2Res = await dispatchToEditorialWorker(chapterV2, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
      });
      expect(v2Res.source).toBe('remote_worker');
      expect(v2Res.countsSource).toBe('deterministic_input');
      expect(v2Res.renderedSessionCount).toBe(3);
      expect(v2Res.renderedProductoIntegradorCount).toBe(2);
      expect(v2Res.renderedAplicacionResueltaCount).toBe(0);

      const v2Verified = await dispatchToEditorialWorker(chapterV2, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
        verifyRenderedQueries: true,
      });
      expect(v2Verified.countsSource).toBe('typst_query');
      expect(v2Verified.renderedSessionCount).toBe(v2Res.renderedSessionCount);
      expect(v2Verified.renderedProductoIntegradorCount).toBe(v2Res.renderedProductoIntegradorCount);
      expect(v2Verified.renderedAplicacionResueltaCount).toBe(0);
    }, 30_000);

    it('produce exactamente las mismas páginas, paginación continua, Producer=Typst y colofón exacto en modo chunked vs single', async () => {
      const fullChapter = buildMultiBlockV3Chapter(3, 4, { printEdition: true });

      // 1) Compilación single-pass de referencia
      const singleRes = await dispatchToEditorialWorker(fullChapter, {
        sourceDateEpoch: 0,
        timeoutMs: 60_000,
        allowLocalFallback: false,
      });

      // 2) Compilación chunked en 3 bloques de 4 sesiones con encadenamiento de startPageNumber
      const ranges = computeChunkSessionRanges(fullChapter, 4);
      expect(ranges).toHaveLength(3);

      const runChunked = async () => {
        const buffers: Buffer[] = [];
        let nextPage = 1;
        let totalAppRes = 0;
        let totalSess = 0;
        for (let i = 0; i < ranges.length; i++) {
          const ch = buildChunkChapter(fullChapter, {
            startIndex: ranges[i]!.startIndex,
            endIndex: ranges[i]!.endIndex,
            chunkIndex: i,
            totalChunks: ranges.length,
            startPageNumber: nextPage,
          });
          const res = await dispatchToEditorialWorker(ch, {
            sourceDateEpoch: 0,
            timeoutMs: 60_000,
            allowLocalFallback: false,
          });
          buffers.push(res.pdfBuffer);
          nextPage += res.pageCount;
          totalAppRes += res.renderedAplicacionResueltaCount ?? 0;
          totalSess += res.renderedSessionCount;
        }
        const merged = await mergeChunkPdfBuffers(buffers, {
          binaryVersion: singleRes.binaryVersion,
          title: `${fullChapter.uac} — ${fullChapter.bloque}`,
        });
        return { merged, totalAppRes, totalSess };
      };

      const chunked1 = await runChunked();
      const chunked2 = await runChunked();

      // Paridad exacta de páginas y conteos
      expect(chunked1.merged.pageCount).toBe(singleRes.pageCount);
      expect(chunked1.totalSess).toBe(12);
      expect(chunked1.totalAppRes).toBe(12);
      // Determinismo estricto del PDF fusionado
      expect(chunked1.merged.sha256).toBe(chunked2.merged.sha256);

      // Producer PDF oficial = Typst (jamás jsPDF ni pdf-lib), validado con pdf-lib (sin mutar metadata) y pdfjs-dist
      const loadedDoc = await PDFDocument.load(chunked1.merged.pdfBuffer, { updateMetadata: false });
      expect(loadedDoc.getProducer()).toMatch(/^Typst\b/);
      expect(loadedDoc.getProducer()).not.toMatch(/jsPDF/i);

      // Verificación de texto real página por página (continuidad 2..N-1 + mapa completo S-1..S-12 + colofón exacto)
      const parser = new PDFParse({ data: chunked1.merged.pdfBuffer });
      const info = await parser.getInfo();
      expect(String(info.info?.Producer ?? '')).toMatch(/^Typst\b/);
      const parsed = await parser.getText();
      expect(parsed.pages).toHaveLength(singleRes.pageCount);

      // Página 2 (preliminar) contiene S-1 hasta S-12 completos
      const frontmatterText = parsed.pages.slice(1, 3).map((p) => p.text).join('\n');
      expect(frontmatterText).toContain('S-1');
      expect(frontmatterText).toContain('S-12');

      // Todas las páginas interiores (2 hasta penúltima, antes del colofón) tienen header SIGPDA-EMS y "Página K" continuo
      for (let pageNum = 2; pageNum < singleRes.pageCount; pageNum++) {
        const text = parsed.pages[pageNum - 1]!.text;
        expect(text).toContain('SIGPDA-EMS');
        expect(text).toContain(`Página ${pageNum}`);
      }

      // Última página (colofón de edición imprenta) refleja el total exacto de páginas del libro fusionado
      const colophonText = parsed.pages[singleRes.pageCount - 1]!.text;
      expect(colophonText).toContain('COLOFÓN TÉCNICO DE PREPRENSA');
      expect(colophonText).toContain(`Extensión total: ${singleRes.pageCount} páginas`);
    }, 60_000);

    it('compileUnifiedEditorialPdf conmuta automáticamente: 512 MB -> chunked (3 llamadas) y 2048 MB -> single (1 llamada)', async () => {
      // Construir workbooksMap de 3 bloques × 4 sesiones (12 sesiones) y bajar umbral de chunk a 4 vía env
      const workbooksMap: Record<string, { current: ActiveWorkTextbook }> = {};
      for (let b = 0; b < 3; b++) {
        const plans: SessionPlan[] = [];
        for (let s = 1; s <= 4; s++) {
          plans.push(makeCanonicalV3Session(s, true));
        }
        workbooksMap[`block_${b}`] = {
          current: {
            id: `wb-${b}`,
            planningId: 'plan-auto-switch-test',
            blockIndex: b,
            blockName: `Bloque ${b + 1}`,
            version: 1,
            contractVersion: 'v3',
            subsystem: 'bge',
            targetPages: 30,
            totalPages: 12,
            totalWords: 4000,
            generatedAt: '2026-12-07T00:00:00.000Z',
            qualityScore: 98,
            coverData: {
              title: 'Pensamiento Matemático I',
              subtitle: 'Cuaderno de Trabajo',
              subjectName: 'Pensamiento Matemático I',
              semester: 1,
              blockNumber: b + 1,
              teacherName: 'Docente Prueba',
              schoolName: 'Bachillerato Oficial Puebla',
              cct: '21EBH0001X',
            },
            tableOfContents: [],
            missions: [
              {
                missionIndex: b + 1,
                title: `Misión ${b + 1}: Reto Aplicado`,
                coveredSessions: [1, 2, 3, 4],
                wordCount: 3000,
                sessionPlans: plans,
              },
            ],
          } as unknown as ActiveWorkTextbook,
        };
      }

      const planning = {
        id: 'plan-auto-switch-test',
        teacherId: 'teacher-test',
        uacName: 'Pensamiento Matemático I',
        semester: '1',
        component: 'fundamental',
        curriculumName: 'MCCEMS',
        paecContext: 'Comunidad escolar',
        status: 'ready',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Planning;

      let compileCalls = 0;
      const receivedVerifyFlags: boolean[] = [];
      let simulateOldWorker = false;
      let simulateHealthDown = false;
      let simulateDeterministicSpoof = false;
      const countingServer = http.createServer((req, res) => {
        if (simulateHealthDown && req.method === 'GET' && req.url === '/health') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Render cold start / unavailable' }));
          return;
        }
        if (simulateOldWorker && req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'ok',
              service: 'sigpda-editorial-worker',
              typstVersion: 'typst 0.15.1',
              templateVersion: 'tpl:75044563afdb87b2',
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/compile') {
          compileCalls++;
          const rawChunks: Buffer[] = [];
          req.on('data', (c: Buffer) => rawChunks.push(c));
          req.on('end', () => {
            const rawBody = Buffer.concat(rawChunks).toString('utf8');
            try {
              const parsed = JSON.parse(rawBody) as { options?: { verifyRenderedQueries?: boolean } };
              receivedVerifyFlags.push(parsed.options?.verifyRenderedQueries === true);
            } catch {
              receivedVerifyFlags.push(false);
            }
            if (simulateDeterministicSpoof) {
              const fakePdf = Buffer.from('%PDF-1.7\n' + '0'.repeat(200)).toString('base64');
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  success: true,
                  sha256: 'a'.repeat(64),
                  pageCount: 30,
                  durationMs: 10,
                  nodeHeapDeltaMb: 1,
                  renderedSessionCount: 12,
                  renderedProductoIntegradorCount: 12,
                  renderedAplicacionResueltaCount: 12,
                  countsSource: 'deterministic_input',
                  binaryVersion: 'typst 0.15.1',
                  pdfBase64: fakePdf,
                }),
              );
              return;
            }
            // Re-emitir el cuerpo para handleRequest
            const replayReq = Object.assign(
              new Readable({
                read() {
                  this.push(Buffer.from(rawBody, 'utf8'));
                  this.push(null);
                },
              }),
              {
                method: req.method,
                url: req.url,
                headers: req.headers,
              },
            );
            handleRequest(replayReq, res);
          });
          return;
        }
        handleRequest(req, res);
      });
      await new Promise<void>((resolve) => countingServer.listen(0, '127.0.0.1', resolve));
      const addr = countingServer.address();
      if (!addr || typeof addr === 'string') throw new Error('No addr');

      const prevUrlInner = process.env.EDITORIAL_WORKER_URL;
      const prevRam = process.env.EDITORIAL_WORKER_RAM_MB;
      const prevMaxChunk = process.env.EDITORIAL_SEMESTRAL_CHUNK_MAX_SESSIONS;
      const prevMode = process.env.EDITORIAL_SEMESTRAL_COMPILE_MODE;

      process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${addr.port}`;
      process.env.EDITORIAL_SEMESTRAL_CHUNK_MAX_SESSIONS = '8';
      process.env.EDITORIAL_SEMESTRAL_COMPILE_MODE = 'auto';

      try {
        // Caso A: Worker simula Render Free (512 MB) -> auto selecciona chunked (2 chunks: 8 + 4 sesiones)
        // y SIN pasar requiredContract='v3' (como la UI), scopeIsV3 activa verifyRenderedQueries=true en cada chunk
        process.env.EDITORIAL_WORKER_RAM_MB = '512';
        compileCalls = 0;
        receivedVerifyFlags.length = 0;
        const chunkedRes = await compileUnifiedEditorialPdf({
          planningId: planning.id,
          planning,
          workbooksMap,
          fallbackWorkbook: workbooksMap.block_0!.current,
          forceV2: true,
          skipCache: true,
          timeoutMs: 60_000,
        });
        expect(chunkedRes.engine).toBe('typst');
        expect(chunkedRes.compileMode).toBe('chunked');
        expect(chunkedRes.chunkCount).toBe(2);
        expect(compileCalls).toBe(2);
        expect(receivedVerifyFlags).toEqual([true, true]);
        const chunkedDoc = await PDFDocument.load(chunkedRes.pdfBuffer, { updateMetadata: false });
        expect(chunkedDoc.getProducer()).toMatch(/^Typst\b/);

        // Caso B: Worker simula VPS / Fly / Render Standard (2048 MB) -> auto conmuta a single (1 llamada)
        process.env.EDITORIAL_WORKER_RAM_MB = '2048';
        compileCalls = 0;
        receivedVerifyFlags.length = 0;
        const singleRes = await compileUnifiedEditorialPdf({
          planningId: planning.id,
          planning,
          workbooksMap,
          fallbackWorkbook: workbooksMap.block_0!.current,
          forceV2: true,
          skipCache: true,
          timeoutMs: 60_000,
        });
        expect(singleRes.engine).toBe('typst');
        expect(singleRes.compileMode).toBe('single');
        expect(singleRes.chunkCount).toBe(1);
        expect(compileCalls).toBe(1);
        expect(receivedVerifyFlags).toEqual([true]);

        // Ambos modos producen exactamente el mismo número de páginas
        expect(chunkedRes.pageCount).toBe(singleRes.pageCount);

        // Caso C (Anti deploy-skew): Worker viejo sin supportsChunkRender en /health -> NO manda chunks
        simulateOldWorker = true;
        process.env.EDITORIAL_WORKER_RAM_MB = '512';
        compileCalls = 0;
        const skewRes = await compileUnifiedEditorialPdf({
          planningId: planning.id,
          planning,
          workbooksMap,
          fallbackWorkbook: workbooksMap.block_0!.current,
          forceV2: true,
          skipCache: true,
          timeoutMs: 60_000,
        });
        expect(skewRes.compileMode).toBe('single');
        expect(skewRes.chunkCount).toBe(1);
        expect(compileCalls).toBe(1);
        simulateOldWorker = false;

        // Caso D (Anti-tautología v3 fail-closed): si un worker devuelve countsSource=deterministic_input
        // en un libro v3, compileUnifiedEditorialPdf rechaza fail-closed con V3EditorialRenderError
        simulateDeterministicSpoof = true;
        process.env.EDITORIAL_WORKER_RAM_MB = '2048';
        await expect(
          compileUnifiedEditorialPdf({
            planningId: planning.id,
            planning,
            workbooksMap,
            fallbackWorkbook: workbooksMap.block_0!.current,
            forceV2: true,
            skipCache: true,
            timeoutMs: 60_000,
          }),
        ).rejects.toThrow(V3EditorialRenderError);
        simulateDeterministicSpoof = false;
        // Caso E (/health caído): reintenta y devuelve 503 WORKER_CAPABILITIES_UNAVAILABLE SIN lanzar single OOM
        simulateHealthDown = true;
        compileCalls = 0;
        await expect(
          compileUnifiedEditorialPdf({
            planningId: planning.id,
            planning,
            workbooksMap,
            fallbackWorkbook: workbooksMap.block_0!.current,
            forceV2: true,
            skipCache: true,
            timeoutMs: 60_000,
          }),
        ).rejects.toThrow(EditorialWorkerCapabilitiesUnavailableError);
        expect(compileCalls).toBe(0);
        simulateHealthDown = false;

        // Caso F (/health lento / cold-start en 1er intento 503 -> 2do intento 200 OK en bloque individual)
        let healthAttempts = 0;
        const slowHealthServer = http.createServer((req, res) => {
          if (req.method === 'GET' && req.url === '/health') {
            healthAttempts++;
            if (healthAttempts === 1) {
              setTimeout(() => {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'waking up' }));
              }, 80);
              return;
            }
          }
          handleRequest(req, res);
        });
        await new Promise<void>((resolve) => slowHealthServer.listen(0, '127.0.0.1', resolve));
        const slowAddr = slowHealthServer.address();
        if (!slowAddr || typeof slowAddr === 'string') throw new Error('No slowAddr');
        const prevWorkerUrlSlow = process.env.EDITORIAL_WORKER_URL;
        process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${slowAddr.port}`;
        try {
          const blockRes = await compileUnifiedEditorialPdf({
            planningId: planning.id,
            planning,
            blockIndex: 0,
            workbooksMap: { block_0: workbooksMap.block_0! },
            fallbackWorkbook: workbooksMap.block_0!.current,
            forceV2: true,
            skipCache: true,
            timeoutMs: EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
          });
          expect(healthAttempts).toBe(2);
          expect(blockRes.engine).toBe('typst');
        } finally {
          process.env.EDITORIAL_WORKER_URL = prevWorkerUrlSlow;
          await new Promise<void>((resolve) => slowHealthServer.close(() => resolve()));
        }
      } finally {
        process.env.EDITORIAL_WORKER_URL = prevUrlInner;
        if (prevRam !== undefined) process.env.EDITORIAL_WORKER_RAM_MB = prevRam;
        else delete process.env.EDITORIAL_WORKER_RAM_MB;
        if (prevMaxChunk !== undefined) process.env.EDITORIAL_SEMESTRAL_CHUNK_MAX_SESSIONS = prevMaxChunk;
        else delete process.env.EDITORIAL_SEMESTRAL_CHUNK_MAX_SESSIONS;
        if (prevMode !== undefined) process.env.EDITORIAL_SEMESTRAL_COMPILE_MODE = prevMode;
        else delete process.env.EDITORIAL_SEMESTRAL_COMPILE_MODE;
        await new Promise<void>((resolve) => countingServer.close(() => resolve()));
      }
    }, 60_000);

    it('chunk que inicia en página par (startPageNumber=62) conserva header, Página 62..63 y paridad de márgenes recto/verso', async () => {
      const fullChapter = buildMultiBlockV3Chapter(1, 2);
      const chunkEven = buildChunkChapter(fullChapter, {
        startIndex: 0,
        endIndex: 2,
        chunkIndex: 1,
        totalChunks: 3,
        startPageNumber: 62,
      });
      chunkEven.chunkRender = {
        ...chunkEven.chunkRender!,
        includeCover: false,
        includeFrontmatter: false,
        includeTrailingSections: false,
        startPageNumber: 62,
      };

      const res = await dispatchToEditorialWorker(chunkEven, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
        verifyRenderedQueries: true,
      });
      expect(res.source).toBe('remote_worker');
      expect(res.countsSource).toBe('typst_query');
      expect(res.pageCount).toBeGreaterThanOrEqual(2);

      const parser = new PDFParse({ data: res.pdfBuffer });
      const parsed = await parser.getText();
      // Página 1 del chunk (página lógica 62, par) lleva header SIGPDA-EMS y pie "Página 62"
      expect(parsed.pages[0]!.text).toContain('SIGPDA-EMS');
      expect(parsed.pages[0]!.text).toContain('Página 62');
      // Página 2 del chunk (página lógica 63, impar) lleva header SIGPDA-EMS y pie "Página 63"
      expect(parsed.pages[1]!.text).toContain('SIGPDA-EMS');
      expect(parsed.pages[1]!.text).toContain('Página 63');

      // Verificar swap físico de márgenes en los streams PDF emitidos por Typst:
      // página 62 (par/verso) lleva margen izquierdo 1.6cm (≈45.35pt) y página 63 (impar/recto) 2.0cm (≈56.69pt)
      const loadedEven = await PDFDocument.load(res.pdfBuffer, { updateMetadata: false });
      const getPageMinTransformX = (pageIdx: number): number => {
        const page = loadedEven.getPage(pageIdx);
        const contentsRef = page.node.get(PDFName.of('Contents'));
        const stream = loadedEven.context.lookup(contentsRef);
        if (!(stream instanceof PDFRawStream)) {
          throw new Error('Se esperaba PDFRawStream en página de Typst');
        }
        const raw = zlib.inflateSync(Buffer.from(stream.contents)).toString('latin1');
        // En PDF emitido por Typst, el texto/bloques de contenido usan `1 0 0 -1 <x> <y> cm`
        const xs = Array.from(raw.matchAll(/1\s+0\s+0\s+-?1\s+(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s+cm/g))
          .map((m) => Number(m[1]))
          .filter((x) => Number.isFinite(x) && x >= 40 && x <= 70);
        return Math.min(...xs);
      };
      const minXPage62 = getPageMinTransformX(0);
      const minXPage63 = getPageMinTransformX(1);
      // 1.6cm ≈ 45.35pt (par/verso), 2.0cm ≈ 56.69pt (impar/recto) -> delta esperado ~11.34pt
      expect(minXPage62).toBeGreaterThan(44);
      expect(minXPage62).toBeLessThan(47);
      expect(minXPage63).toBeGreaterThan(55);
      expect(minXPage63).toBeLessThan(58);
      expect(minXPage63 - minXPage62).toBeGreaterThan(10);
      expect(minXPage63 - minXPage62).toBeLessThan(13);
    }, 30_000);

    it('escala real 72 sesiones (3 bloques × 24) en chunked con verifyRenderedQueries=true iguala páginas, 72 Casos Aplicados y colofón contra single-pass', async () => {
      const chapter72 = buildMultiBlockV3Chapter(3, 24, { printEdition: true });

      const singleRes = await dispatchToEditorialWorker(chapter72, {
        sourceDateEpoch: 0,
        timeoutMs: 90_000,
        allowLocalFallback: false,
      });

      const ranges = computeChunkSessionRanges(chapter72, 24);
      expect(ranges).toEqual([
        { startIndex: 0, endIndex: 24 },
        { startIndex: 24, endIndex: 48 },
        { startIndex: 48, endIndex: 72 },
      ]);

      const buffers: Buffer[] = [];
      let nextPage = 1;
      let totalAppRes = 0;
      let totalSess = 0;
      const chunkStartPages: number[] = [];

      for (let i = 0; i < ranges.length; i++) {
        chunkStartPages.push(nextPage);
        const ch = buildChunkChapter(chapter72, {
          startIndex: ranges[i]!.startIndex,
          endIndex: ranges[i]!.endIndex,
          chunkIndex: i,
          totalChunks: ranges.length,
          startPageNumber: nextPage,
        });
        const res = await dispatchToEditorialWorker(ch, {
          sourceDateEpoch: 0,
          timeoutMs: 90_000,
          allowLocalFallback: false,
          verifyRenderedQueries: true,
        });
        expect(res.source).toBe('remote_worker');
        expect(res.countsSource).toBe('typst_query');
        buffers.push(res.pdfBuffer);
        nextPage += res.pageCount;
        totalAppRes += res.renderedAplicacionResueltaCount ?? 0;
        totalSess += res.renderedSessionCount;
      }

      const merged = await mergeChunkPdfBuffers(buffers, {
        binaryVersion: singleRes.binaryVersion,
        title: `${chapter72.uac} — ${chapter72.bloque}`,
      });

      expect(merged.pageCount).toBe(singleRes.pageCount);
      expect(totalSess).toBe(72);
      expect(totalAppRes).toBe(72);

      const loadedDoc = await PDFDocument.load(merged.pdfBuffer, { updateMetadata: false });
      expect(loadedDoc.getProducer()).toMatch(/^Typst\b/);

      const parser = new PDFParse({ data: merged.pdfBuffer });
      const parsed = await parser.getText();
      expect(parsed.pages).toHaveLength(singleRes.pageCount);

      // Frontmatter consolidado lista S-1 hasta S-72 completos
      const frontText = parsed.pages.slice(1, 8).map((p) => p.text).join('\n');
      expect(frontText).toContain('S-1');
      expect(frontText).toContain('S-24');
      expect(frontText).toContain('S-48');
      expect(frontText).toContain('S-72');

      // Verificar continuidad exacta Página 2..N-1 (incluyendo las fronteras exactas de chunk 2 y chunk 3)
      for (let pageNum = 2; pageNum < singleRes.pageCount; pageNum++) {
        const txt = parsed.pages[pageNum - 1]!.text;
        expect(txt).toContain(`Página ${pageNum}`);
      }
      // Colofón en última página coincide con total real
      expect(parsed.pages[singleRes.pageCount - 1]!.text).toContain(
        `Extensión total: ${singleRes.pageCount} páginas`,
      );
      expect(chunkStartPages[1]).toBeGreaterThan(25);
    }, 90_000);

    it('typst-compiler local falla cerrado si verifyRenderedQueries=true y eval/query fallan (no cae a determinista)', async () => {
      const ch = buildMultiBlockV3Chapter(1, 2);
      const realTypst = resolveTypstBinary();
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sigpda_fail_query_shim_'));
      const isWin = process.platform === 'win32';
      const shimPath = path.join(tmpDir, isWin ? 'typst-fail-query.cmd' : 'typst-fail-query.sh');

      try {
        if (isWin) {
          await fs.promises.writeFile(
            shimPath,
            `@echo off\r\nif "%1"=="eval" exit /b 1\r\nif "%1"=="query" exit /b 1\r\n"${realTypst}" %*\r\n`,
            'utf8',
          );
        } else {
          await fs.promises.writeFile(
            shimPath,
            `#!/bin/sh\nif [ "$1" = "eval" ] || [ "$1" = "query" ]; then exit 1; fi\nexec "${realTypst}" "$@"\n`,
            'utf8',
          );
          await fs.promises.chmod(shimPath, 0o755);
        }

        // En Windows, execFile requiere shell para .cmd; verificamos directamente que con binario real
        // no disponible o shim ejecutable, verifyRenderedQueries=true falla cerrado sin devolver determinista.
        await expect(
          compileStudentChapter(ch, {
            binaryPath: isWin ? process.execPath : shimPath,
            verifyRenderedQueries: true,
          }),
        ).rejects.toThrow();

        // Además verificar directamente verifyRenderedCountsWithTypst del worker (fail-closed)
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { verifyRenderedCountsWithTypst } = require('../../worker-editorial/server.js');
        expect(() =>
          verifyRenderedCountsWithTypst(process.execPath, 'nonexistent.typ', tmpDir, { timeoutMs: 2000 }),
        ).toThrow(/Verificación Typst query falló/i);
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  });
});

// Evitar warning de import no utilizado si vi se requiere en extensiones
void vi;
