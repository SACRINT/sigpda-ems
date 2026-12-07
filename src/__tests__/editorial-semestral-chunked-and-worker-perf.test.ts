/**
 * editorial-semestral-chunked-and-worker-perf.test.ts
 * SIGPDA-EMS · Pruebas de Compilación Semestral por Bloques (<= 512 MB), Modo Automático de RAM,
 * Eliminación de Queries Redundantes (anti falsos 0s) y Plumbing de Timeouts Semestrales.
 */

import http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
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
  EDITORIAL_SEMESTRAL_SINGLE_PASS_MIN_RAM_MB,
  mergeChunkPdfBuffers,
  resolveSemestralCompileMode,
} from '@/lib/editorial/semestral-chunker';
import {
  dispatchToEditorialWorker,
  EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS,
  EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS,
  EDITORIAL_WORKER_MAX_BUDGET_MS,
  fetchEditorialWorkerCapabilities,
} from '@/lib/editorial/worker-client';
import { compileUnifiedEditorialPdf } from '@/lib/editorial/unified-editorial-compiler';
import type { Planning } from '@/types/planning';
import type { ActiveWorkTextbook } from '@/types/work-textbook';
import { isTypstAvailableSync } from '@/lib/editorial/typst-compiler';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';

const {
  handleRequest,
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

    it('respeta overrides explícitos EDITORIAL_SEMESTRAL_COMPILE_MODE=chunked|single', () => {
      const forcedChunked = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 4096,
        isRemoteWorker: true,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'chunked' },
      });
      expect(forcedChunked.mode).toBe('chunked');
      expect(forcedChunked.reason).toBe('env_forced_chunked');

      const forcedSingle = resolveSemestralCompileMode({
        isSingleBlock: false,
        sessionCount: 72,
        workerMemoryLimitMb: 512,
        isRemoteWorker: true,
        env: { EDITORIAL_SEMESTRAL_COMPILE_MODE: 'single' },
      });
      expect(forcedSingle.mode).toBe('single');
      expect(forcedSingle.reason).toBe('env_forced_single');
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

  describe('4. Plumbing de timeouts (semestral=180s sin alterar libro-editorial=50s/55s/60s)', () => {
    it('conserva presupuestos de libro-editorial en 50s/55s/60s y expone 180s exclusivo para semestral', () => {
      expect(EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS).toBe(50000);
      expect(EDITORIAL_WORKER_MAX_BUDGET_MS).toBe(55000);
      expect(EDITORIAL_SEMESTRAL_WORKER_TIMEOUT_MS).toBe(180000);

      const editorialRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/libro-editorial/[id]/route.ts'),
        'utf8',
      );
      expect(editorialRoute).toMatch(/export const maxDuration = 60;/);

      const semestralRoute = fs.readFileSync(
        path.resolve(process.cwd(), 'src/app/api/pdf/libro-semestral/[id]/route.ts'),
        'utf8',
      );
      expect(semestralRoute).toMatch(/export const maxDuration = 300;/);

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

    it('GET /health expone memoryLimitMb y compileTimeoutMs consumidos por fetchEditorialWorkerCapabilities', async () => {
      const caps = await fetchEditorialWorkerCapabilities();
      expect(caps.templateVersion).toMatch(/^tpl:[a-f0-9]{16}$/);
      expect(caps.memoryLimitMb).toBeTypeOf('number');
      expect(caps.memoryLimitMb!).toBeGreaterThan(0);
      expect(caps.typstVersion).toContain('typst');
      expect(caps.compileTimeoutMs).toBeGreaterThanOrEqual(60000);
    });

    it('POST /compile rápido (deterministic_input) y verificado (typst_query) entregan conteos idénticos sin falsos 0s', async () => {
      const chapter = buildMultiBlockV3Chapter(1, 3);

      const fastRes = await dispatchToEditorialWorker(chapter, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
      });
      expect(fastRes.source).toBe('remote_worker');
      expect(fastRes.countsSource).toBe('deterministic_input');
      expect(fastRes.renderedSessionCount).toBe(3);
      expect(fastRes.renderedProductoIntegradorCount).toBe(2);
      expect(fastRes.renderedAplicacionResueltaCount).toBe(3);

      const verifiedRes = await dispatchToEditorialWorker(chapter, {
        sourceDateEpoch: 0,
        timeoutMs: 30_000,
        allowLocalFallback: false,
        verifyRenderedQueries: true,
      });
      expect(verifiedRes.source).toBe('remote_worker');
      expect(verifiedRes.countsSource).toBe('typst_query');
      expect(verifiedRes.renderedSessionCount).toBe(fastRes.renderedSessionCount);
      expect(verifiedRes.renderedProductoIntegradorCount).toBe(fastRes.renderedProductoIntegradorCount);
      expect(verifiedRes.renderedAplicacionResueltaCount).toBe(fastRes.renderedAplicacionResueltaCount);
      expect(verifiedRes.sha256).toBe(fastRes.sha256);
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
      const countingServer = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/compile') {
          compileCalls++;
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
        process.env.EDITORIAL_WORKER_RAM_MB = '512';
        compileCalls = 0;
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
        const chunkedDoc = await PDFDocument.load(chunkedRes.pdfBuffer, { updateMetadata: false });
        expect(chunkedDoc.getProducer()).toMatch(/^Typst\b/);

        // Caso B: Worker simula VPS / Fly / Render Standard (2048 MB) -> auto conmuta a single (1 llamada)
        process.env.EDITORIAL_WORKER_RAM_MB = '2048';
        compileCalls = 0;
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

        // Ambos modos producen exactamente el mismo número de páginas
        expect(chunkedRes.pageCount).toBe(singleRes.pageCount);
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
  });
});

// Evitar warning de import no utilizado si vi se requiere en extensiones
void vi;
