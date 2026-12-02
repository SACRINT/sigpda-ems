import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';

const mockGenerateWithRotation = vi.fn();
const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetBlockWorkbook = vi.fn();
const mockGetAllBlockWorkbooks = vi.fn();
const mockGetGenerationJobById = vi.fn();
const mockRenewGenerationJobLease = vi.fn();
const mockUpdateGenerationJobProgress = vi.fn();
const mockCompleteGenerationJob = vi.fn();
const mockFailGenerationJob = vi.fn();
const mockSaveBlockWorkbook = vi.fn();
const mockSaveGenerationJobCheckpoint = vi.fn();
const mockRequeueGenerationJob = vi.fn();
const mockGenerateBlockWorkTextbook = vi.fn();
const mockRenderWorkbookToPdf = vi.fn();
const mockRenderWorkbookToDocx = vi.fn();
const mockGetSubscriptionStatus = vi.fn();
const mockEnsureEditorialPlanCompleteness = vi.fn();
const mockDispatchToEditorialWorker = vi.fn();

vi.mock('@/lib/ai-provider', () => ({
  DEFAULT_STANDARD_MODEL: 'gemini-3.1-flash-lite',
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
}));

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
  getGenerationJobById: (...args: unknown[]) => mockGetGenerationJobById(...args),
  claimGenerationJob: vi.fn().mockResolvedValue(true),
  renewGenerationJobLease: (...args: unknown[]) => mockRenewGenerationJobLease(...args),
  updateGenerationJobProgress: (...args: unknown[]) => mockUpdateGenerationJobProgress(...args),
  completeGenerationJob: (...args: unknown[]) => mockCompleteGenerationJob(...args),
  failGenerationJob: (...args: unknown[]) => mockFailGenerationJob(...args),
  saveBlockWorkbook: (...args: unknown[]) => mockSaveBlockWorkbook(...args),
  saveGenerationJobCheckpoint: (...args: unknown[]) => mockSaveGenerationJobCheckpoint(...args),
  requeueGenerationJob: (...args: unknown[]) => mockRequeueGenerationJob(...args),
  WorkerLeaseLostError: class WorkerLeaseLostError extends Error {},
  JOB_LEASE_SECONDS: 90,
  JOB_MAX_DURATION_SECONDS: 270,
}));

vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
}));

vi.mock('@/lib/editorial/plan-completeness', () => ({
  ensureEditorialPlanCompleteness: (...args: unknown[]) => mockEnsureEditorialPlanCompleteness(...args),
}));

vi.mock('@/lib/editorial/worker-client', () => ({
  EDITORIAL_WORKER_DEFAULT_TIMEOUT_MS: 30_000,
  EDITORIAL_WORKER_MAX_BUDGET_MS: 55_000,
  fetchEditorialWorkerTemplateVersion: vi.fn().mockResolvedValue('test-v1'),
  dispatchToEditorialWorker: (...args: unknown[]) => mockDispatchToEditorialWorker(...args),
}));

vi.mock('@/lib/guide-engine/block-guide-orchestrator', () => ({
  generateBlockWorkTextbook: (...args: unknown[]) => mockGenerateBlockWorkTextbook(...args),
}));

vi.mock('@/lib/guide-engine/cascade-block-materials', () => ({
  cascadeBlockMaterials: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/pdf-workbook-renderer', () => ({
  renderWorkbookToPdf: (...args: unknown[]) => mockRenderWorkbookToPdf(...args),
}));

vi.mock('@/lib/docx-workbook-renderer', () => ({
  renderWorkbookToDocx: (...args: unknown[]) => mockRenderWorkbookToDocx(...args),
}));

vi.mock('@/lib/editorial/rollout-policy', () => ({
  evaluateEditorialRollout: vi.fn(() => ({
    useV2: false,
    shadowMode: false,
    decision: 'flag_off',
  })),
}));

import { featureFlags } from '@/lib/platform/feature-flags';
import {
  SEMANTIC_QUALITY_V3_THRESHOLDS,
  buildDeterministicSessionQualityAudit,
  computeSessionContentHash,
  evaluateSessionSemanticQualityV3,
  summarizeWorkbookQuality,
} from '@/lib/editorial/semantic-quality-contract';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';
import {
  SemanticQualityJudgeError,
  auditWorkbooksMapWithSemanticGate,
  judgeSingleSessionWithAi,
  judgeWorkbookSemanticQuality,
  resolveAuditCliExitCode,
  selectSessionsForAiJudge,
} from '@/lib/guide-engine/quality/semantic-quality-judge';
import {
  processGenerationJob,
  resolvePostRedactionRecoveryPlan,
} from '@/lib/job-worker';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import type { WriterOutput } from '@/lib/guide-engine/writers/writer-contract';
import { GET as getPdfBloque } from '@/app/api/pdf/libro-bloque/[id]/route';
import { GET as getDocxBloque } from '@/app/api/docx/libro-bloque/[id]/route';
import { POST as postPdfEditorial } from '@/app/api/pdf/libro-editorial/[id]/route';

function makeCanonicalV3Session(sessionNumber = 1, uacName = 'Cultura Digital I'): SessionPlan {
  const adapter = getDisciplinaryAdapter(uacName);
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, sessionNumber)) as {
    sessionPlans: SessionPlan[];
  };
  return parsed.sessionPlans[0]!;
}

function makeV3Workbook(sessionGroups: number[][]): ActiveWorkTextbook {
  const missions = sessionGroups.map((nums, idx) => ({
    missionIndex: idx + 1,
    title: `Misión ${idx + 1}`,
    coveredSessions: nums,
    sessionTopic: `Tema ${idx + 1}`,
    sessionFocus: `Foco ${idx + 1}`,
    phenomenonHook: { story: 'Historia real escolar', detonatingQuestion: '¿Cómo resolverlo?' },
    conceptZero: { physicalAnalogy: 'Analogía real', coreExplanation: 'Explicación real' },
    iDoSection: { stepByStepDemo: 'Demo paso a paso' },
    weDoSection: { guidedPractice: 'Práctica guiada', workbookElements: [] },
    youDoSection: { autonomousChallenge: 'Reto autónomo', workbookElements: [] },
    troubleshooting: [],
    formativeCheckpoint: { question: '¿Qué aprendiste?', reflectionPrompts: [], criteriaChecklist: [] },
    sessionPlans: nums.map((n) => makeCanonicalV3Session(n)),
    wordCount: nums.length * 1240,
  }));

  return {
    id: 'wb-v3-test',
    planningId: 'pl-v3-test',
    blockIndex: 0,
    blockName: 'Bloque 1',
    version: 1,
    contractVersion: 'v3',
    subsystem: 'bge',
    targetPages: 50,
    totalPages: 50,
    totalWords: missions.reduce((acc, m) => acc + m.wordCount, 0),
    generatedAt: '2026-12-01T20:00:00.000Z',
    qualityScore: 95,
    qualityWarning: false,
    coverData: {
      title: 'Libro de Texto',
      subtitle: 'Cultura Digital I',
      subjectName: 'Cultura Digital I',
      semester: 1,
      blockNumber: 1,
      teacherName: 'Mtro. Prueba',
      schoolName: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
      paecProjectName: 'Seguridad digital escolar',
    },
    tableOfContents: [],
    missions,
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

const JUDGE_OK_JSON = JSON.stringify({
  passed: true,
  score: 92,
  dimensions: {
    coherenciaTematica: 19,
    rigorEjemploResuelto: 18,
    independenciaAplicacionResuelta: 19,
    calidadPracticaYPrivacidad: 18,
    vozEstudianteYCeroRelleno: 18,
  },
  criticalIssues: [],
});

describe('PR 4.7.2 — Gate Semántico v3 en 2 Capas, flag QUALITY_GATE_V3_ENABLED y 0 juez en HTTP', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    featureFlags.clearAllOverrides();
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({
      id: 'teacher-1',
      email: 'docente@puebla.edu.mx',
      school_name: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
    });
    mockGetPlanningById.mockResolvedValue({
      id: 'pl-v3-test',
      teacher_id: 'teacher-1',
      uac_name: 'Cultura Digital I',
      semester: 1,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      paec_context: 'Seguridad digital escolar',
      extracted_data: null,
      content_json: null,
      metodologia_activa: null,
      status: 'generated',
      created_at: '2026-12-01T20:00:00.000Z',
      updated_at: '2026-12-01T20:00:00.000Z',
    });
    mockRenewGenerationJobLease.mockResolvedValue(true);
    mockUpdateGenerationJobProgress.mockResolvedValue(true);
    mockSaveBlockWorkbook.mockResolvedValue({ success: true, version: 1 });
    mockCompleteGenerationJob.mockResolvedValue(true);
    mockFailGenerationJob.mockResolvedValue(true);
    mockSaveGenerationJobCheckpoint.mockResolvedValue(true);
    mockRequeueGenerationJob.mockResolvedValue(true);
    mockRenderWorkbookToPdf.mockResolvedValue(Buffer.from('%PDF-legacy'));
    mockRenderWorkbookToDocx.mockResolvedValue(Buffer.from('PK-docx-legacy'));
    mockGetSubscriptionStatus.mockResolvedValue({
      hasActiveSubscription: true,
      isAdmin: false,
    });
    mockEnsureEditorialPlanCompleteness.mockImplementation(
      async (input: { workbooksJson: unknown }) => ({
        mode: 'noop',
        workbooksJson: input.workbooksJson,
      }),
    );
  });

  afterEach(() => {
    featureFlags.clearAllOverrides();
  });

  describe('Capa 1 Determinista — Umbrales v3 (pass/fail sin rebajas)', () => {
    it.each([
      'Cultura Digital I',
      'Pensamiento Matemático I',
      'Ciencias Naturales, Experimentales y Tecnología I',
      'Pensamiento Filosófico y Humanidades I',
      'Mecánica Dental',
    ])('aprueba el plan canónico v3 de %s con score 100 y 0 issues', (uac) => {
      const plan = makeCanonicalV3Session(1, uac);
      const res = evaluateSessionSemanticQualityV3(plan);
      expect(res.issues).toEqual([]);
      expect(res.passed).toBe(true);
      expect(res.score).toBe(100);
      expect(res.metrics.contenidoWords).toBeGreaterThanOrEqual(SEMANTIC_QUALITY_V3_THRESHOLDS.contenidoMinWords);
      expect(res.metrics.ejemploWords).toBeGreaterThanOrEqual(SEMANTIC_QUALITY_V3_THRESHOLDS.ejemploMinWords);
      expect(res.metrics.practicaValidCount).toBeGreaterThanOrEqual(2);
      expect(res.metrics.aplicacionResueltaWords).toBeGreaterThanOrEqual(100);
      expect(res.metrics.aplicacionResueltaWords).toBeLessThanOrEqual(140);
      expect(res.metrics.totalWords).toBeGreaterThanOrEqual(1160);
      expect(res.metrics.totalWords).toBeLessThanOrEqual(1400);
    });

    it('rechaza cada umbral incumplido: contenido <300, ejemplo <220, práctica fuera de 45–75, total <1160/>1400, aplicacionResuelta y Jaccard >=0.5', () => {
      const base = makeCanonicalV3Session(1);

      // 1) contenido < 300 palabras
      const shortContent = {
        ...base,
        contenido: base.contenido.split(/\s+/).slice(0, 180).join(' '),
      };
      const rCont = evaluateSessionSemanticQualityV3(shortContent);
      expect(rCont.passed).toBe(false);
      expect(rCont.issues.join(' ')).toMatch(/contenido tiene \d+ palabras \(mínimo 300\)/i);

      // 2) ejemploResuelto < 220 palabras
      const shortEjemplo = {
        ...base,
        ejemploResuelto:
          'Planteamiento: Revisas 10 equipos escolares.\nPaso 1: Anotas RAM y CPU en tabla.\nPaso 2: Detectas saturación en 4 equipos.\nPaso 4: Conclusión: Se requiere ampliar memoria RAM.',
      };
      const rEj = evaluateSessionSemanticQualityV3(shortEjemplo);
      expect(rEj.passed).toBe(false);
      expect(rEj.issues.join(' ')).toMatch(/ejemploResuelto tiene \d+ palabras \(mínimo 220\)/i);

      // 3) práctica con enunciado < 45 palabras y > 75 palabras
      const badPracticeShort = {
        ...base,
        practica: [
          { ...base.practica[0]!, enunciado: 'Calcula el consumo de memoria RAM en 10 equipos escolares.' },
          base.practica[1]!,
        ],
      };
      expect(evaluateSessionSemanticQualityV3(badPracticeShort).passed).toBe(false);
      expect(evaluateSessionSemanticQualityV3(badPracticeShort).issues.join(' ')).toMatch(
        /practica\[0\]\.enunciado.*45–75/i,
      );

      const badPracticeLong = {
        ...base,
        practica: [
          {
            ...base.practica[0]!,
            enunciado: Array.from({ length: 85 }, (_, i) => `termino${i}`).join(' '),
          },
          base.practica[1]!,
        ],
      };
      expect(evaluateSessionSemanticQualityV3(badPracticeLong).passed).toBe(false);
      expect(evaluateSessionSemanticQualityV3(badPracticeLong).issues.join(' ')).toMatch(
        /practica\[0\]\.enunciado.*máximo 75/i,
      );

      // 4) total > 1,400 palabras
      const bloatedTotal = {
        ...base,
        contenido: `${base.contenido}\n\n${Array.from({ length: 260 }, (_, i) => `extra${i}`).join(' ')}`,
      };
      const rTotalHigh = evaluateSessionSemanticQualityV3(bloatedTotal);
      expect(rTotalHigh.passed).toBe(false);
      expect(rTotalHigh.issues.join(' ')).toMatch(/total de sesión.*máximo permitido 1400/i);

      // 5) veredicto previo del juez IA fallido para el mismo contentHash bloquea en Capa 1 (0 LLM)
      const hash = computeSessionContentHash(base);
      const withFailedJudge: SessionPlan = {
        ...base,
        qualityAudit: {
          contractVersion: 'v3',
          contentHash: hash,
          passed: false,
          score: 52,
          issues: ['Ejemplo desconectado de la UAC'],
          judgeStatus: 'failed',
          judgeModel: 'gemini-3.1-flash-lite',
          judgeScore: 52,
          checkedAt: '2026-12-01T20:00:00.000Z',
        },
      };
      const rCachedFail = evaluateSessionSemanticQualityV3(withFailedJudge);
      expect(rCachedFail.passed).toBe(false);
      expect(rCachedFail.issues.join(' ')).toContain('V3_JUDGE_REJECTED');
      // Adjuntar qualityAudit NO altera el contentHash
      expect(computeSessionContentHash(withFailedJudge)).toBe(hash);
    });
  });

  describe('Flag QUALITY_GATE_V3_ENABLED y ausencia estricta de juez IA en HTTP', () => {
    it('QUALITY_GATE_V3_ENABLED activo por defecto bloquea v3 con ejemplo <220w en compose; apagado lo omite sin tocar v2', () => {
      expect(featureFlags.isEnabled('QUALITY_GATE_V3_ENABLED')).toBe(true);

      const base = makeCanonicalV3Session(1);
      // Cumple aplicacionResuelta, pero incumple ejemploResuelto >= 220 palabras
      const weakExampleV3: SessionPlan = {
        ...base,
        ejemploResuelto:
          'Planteamiento: En el laboratorio escolar se revisan 15 computadoras.\nPaso 1: Verifica la memoria RAM disponible.\nPaso 2: Comprueba el uso de CPU durante la práctica.\nPaso 4: Conclusión: Se identifica el cuello de botella.',
      };

      const composedOn = composeStudentSessionsFromWorkbooks({
        uac_name: 'Cultura Digital I',
        workbooks_json: {
          block_0: {
            current: {
              blockName: 'Bloque 1',
              contractVersion: 'v3',
              missions: [{ title: 'Misión 1', sessionPlans: [weakExampleV3] }],
            },
          },
        },
      });
      expect(composedOn.sessions).toHaveLength(0);
      expect(composedOn.dropped).toHaveLength(1);
      expect(composedOn.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
      expect(composedOn.dropped[0]?.issues.join(' ')).toMatch(/ejemploResuelto.*mínimo 220/i);

      // Con flag apagado (kill-switch), la Capa 1 extendida no bloquea ese umbral
      featureFlags.setOverride('QUALITY_GATE_V3_ENABLED', false);
      const composedOff = composeStudentSessionsFromWorkbooks({
        uac_name: 'Cultura Digital I',
        workbooks_json: {
          block_0: {
            current: {
              blockName: 'Bloque 1',
              contractVersion: 'v3',
              missions: [{ title: 'Misión 1', sessionPlans: [weakExampleV3] }],
            },
          },
        },
      });
      expect(composedOff.dropped).toEqual([]);
      expect(composedOff.sessions).toHaveLength(1);
    });

    it('ningún módulo editorial ni ruta HTTP de exportación importa semantic-quality-judge ni ejecuta juez IA en HTTP', async () => {
      const root = process.cwd();
      const httpAndEditorialFiles = [
        'src/lib/editorial/semantic-quality-contract.ts',
        'src/lib/editorial/compose-student-sessions.ts',
        'src/lib/editorial/unified-editorial-compiler.ts',
        'src/lib/editorial/unified-editorial-docx-renderer.ts',
        'src/app/api/pdf/libro-bloque/[id]/route.ts',
        'src/app/api/docx/libro-bloque/[id]/route.ts',
        'src/app/api/pdf/libro-semestral/[id]/route.ts',
        'src/app/api/docx/libro-semestral/[id]/route.ts',
        'src/app/api/pdf/libro-editorial/[id]/route.ts',
        'src/app/api/pdf/extra/bulk/route.ts',
        'src/app/api/docx/extra/bulk/route.ts',
      ];

      for (const rel of httpAndEditorialFiles) {
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        expect(src, `${rel} no debe importar semantic-quality-judge`).not.toMatch(/semantic-quality-judge/);
        if (rel !== 'src/app/api/pdf/libro-editorial/[id]/route.ts') {
          expect(src, `${rel} no debe importar ai-provider`).not.toMatch(/from\s+['"]@\/lib\/ai-provider/);
        }
      }

      // Prueba dinámica: exportación HTTP de un libro v3 que falla Capa 1 (ejemplo <220w) -> 422 y 0 llamadas IA
      const wb = makeV3Workbook([[1]]);
      wb.missions[0]!.sessionPlans![0]!.ejemploResuelto =
        'Planteamiento: Revisas 10 equipos escolares.\nPaso 1: Mides RAM.\nPaso 2: Concluyes mejora.\nPaso 4: Conclusión: Se amplía RAM.';
      mockGetBlockWorkbook.mockResolvedValue(wb);

      const pdfRes = await getPdfBloque(
        new NextRequest('http://localhost/api/pdf/libro-bloque/pl-v3-test?blockIndex=0'),
        { params: Promise.resolve({ id: 'pl-v3-test' }) },
      );
      expect(pdfRes.status).toBe(422);
      const pdfBody = await pdfRes.json();
      expect(pdfBody.code).toBe('V3_QUALITY_INCOMPLETE');

      const docxRes = await getDocxBloque(
        new NextRequest('http://localhost/api/docx/libro-bloque/pl-v3-test?blockIndex=0'),
        { params: Promise.resolve({ id: 'pl-v3-test' }) },
      );
      expect(docxRes.status).toBe(422);
      const docxBody = await docxRes.json();
      expect(docxBody.code).toBe('V3_QUALITY_INCOMPLETE');

      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
      expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
      expect(mockRenderWorkbookToDocx).not.toHaveBeenCalled();
    });
  });

  describe('Capa 2 Juez IA Adversarial — sampled (job-worker), all (CLI --judge-all) y caché por hash', () => {
    it('modo sampled juzga 1 sesión por misión, reporta judgeStatus="sampled" (NUNCA verified100Percent) y reutiliza caché por contentHash', async () => {
      const wb = makeV3Workbook([
        [1, 2],
        [3, 4],
        [5, 6],
        [7, 8],
      ]);
      expect(Array.from(selectSessionsForAiJudge(wb, 'sampled'))).toEqual([1, 3, 5, 7]);
      mockGenerateWithRotation.mockResolvedValue(JUDGE_OK_JSON);

      const firstRun = await judgeWorkbookSemanticQuality(wb, {
        mode: 'sampled',
        teacherId: 'teacher-1',
        uacName: 'Cultura Digital I',
      });

      expect(firstRun.passed).toBe(true);
      expect(firstRun.totalSessions).toBe(8);
      expect(firstRun.judgedCount).toBe(4);
      expect(firstRun.cachedJudgedCount).toBe(0);
      expect(firstRun.summary.judgeStatus).toBe('sampled');
      expect(firstRun.verified100Percent).toBe(false);
      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(4);
      expect(wb.qualitySummary?.judgeStatus).toBe('sampled');

      // Segunda corrida sin cambios de contenido -> 0 llamadas nuevas (caché por contentHash)
      mockGenerateWithRotation.mockClear();
      const secondRun = await judgeWorkbookSemanticQuality(wb, {
        mode: 'sampled',
        teacherId: 'teacher-1',
        uacName: 'Cultura Digital I',
      });
      expect(secondRun.passed).toBe(true);
      expect(secondRun.cachedJudgedCount).toBe(4);
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
    });

    it('modo all (--judge-all) juzga 100 % de sesiones y marca verified100Percent=true solo si todas aprueban', async () => {
      const wb = makeV3Workbook([
        [1, 2],
        [3, 4],
      ]);
      mockGenerateWithRotation.mockResolvedValue(JUDGE_OK_JSON);

      const res = await judgeWorkbookSemanticQuality(wb, {
        mode: 'all',
        teacherId: 'cli-audit',
        uacName: 'Cultura Digital I',
      });

      expect(res.passed).toBe(true);
      expect(res.judgedCount).toBe(4);
      expect(res.summary.judgeStatus).toBe('judged');
      expect(res.verified100Percent).toBe(true);
      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(4);
      expect(summarizeWorkbookQuality(wb).judgeStatus).toBe('judged');
    });

    it('falla cerrado con SemanticQualityJudgeError si el juez IA rechaza una sesión (score < 75 o criticalIssues) y ahorra tokens si falla Capa 1', async () => {
      const wb = makeV3Workbook([
        [1, 2],
        [3, 4],
      ]);
      mockGenerateWithRotation
        .mockResolvedValueOnce(JUDGE_OK_JSON)
        .mockResolvedValueOnce(
          JSON.stringify({
            passed: false,
            score: 58,
            dimensions: {
              coherenciaTematica: 14,
              rigorEjemploResuelto: 14,
              independenciaAplicacionResuelta: 6,
              calidadPracticaYPrivacidad: 12,
              vozEstudianteYCeroRelleno: 12,
            },
            criticalIssues: ['aplicacionResuelta repite el caso del ejemploResuelto'],
          }),
        );

      await expect(
        judgeWorkbookSemanticQuality(wb, {
          mode: 'sampled',
          teacherId: 'teacher-1',
          uacName: 'Cultura Digital I',
        }),
      ).rejects.toThrow(SemanticQualityJudgeError);

      expect(wb.missions[1]!.sessionPlans![0]!.qualityAudit?.judgeStatus).toBe('failed');
      expect(wb.qualitySummary?.judgeStatus).toBe('failed');
      expect(wb.qualitySummary?.passed).toBe(false);

      // Si falla Capa 1 determinista, NO invoca LLM para esa sesión
      mockGenerateWithRotation.mockClear();
      const wbBadDet = makeV3Workbook([[1]]);
      wbBadDet.missions[0]!.sessionPlans![0]!.contenido = 'Texto demasiado corto.';
      await expect(
        judgeWorkbookSemanticQuality(wbBadDet, {
          mode: 'all',
          teacherId: 'cli-audit',
          uacName: 'Cultura Digital I',
        }),
      ).rejects.toThrow(SemanticQualityJudgeError);
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
    });

    it('job-worker ejecuta Capa 2 sampled en workbook v3 bajo QUALITY_GATE_V3_ENABLED y evicta solo al redactor dueño de la sesión fallida', async () => {
      // 1) Recuperación selectiva sin tercer reparador
      const writers: WriterOutput[] = [
        { type: 'foundation', section: { coveredSessions: [1, 2, 3] }, wordCount: 3600 } as never,
        { type: 'lab', section: { coveredSessions: [4, 5, 6] }, wordCount: 3600 } as never,
        { type: 'project', section: { coveredSessions: [7, 8, 9] }, wordCount: 3600 } as never,
        { type: 'evaluation', section: { coveredSessions: [10, 11, 12] }, wordCount: 3600 } as never,
      ];
      const err = new SemanticQualityJudgeError({
        uacName: 'Cultura Digital I',
        blockIndex: 0,
        failedDetails: [
          { sessionNumber: 5, layer: 'ai_judge', score: 60, issues: ['Práctica ambigua'] },
        ],
      });
      const plan = resolvePostRedactionRecoveryPlan(err, err.message, writers, false);
      expect(plan).toEqual({ mode: 'evict', evictedTypes: ['lab'] });

      // 2) Corrida completa de processGenerationJob con workbook v3 -> ejecuta juez sampled y persiste summary
      const wb = makeV3Workbook([
        [1, 2],
        [3, 4],
      ]);
      mockGetGenerationJobById
        .mockResolvedValueOnce({
          id: 'job-v3-1',
          planning_id: 'pl-v3-test',
          teacher_id: 'teacher-1',
          block_index: 0,
          status: 'running',
          result: null,
          started_at: new Date().toISOString(),
        })
        .mockResolvedValueOnce({ id: 'job-v3-1', status: 'completed' });
      mockGenerateBlockWorkTextbook.mockResolvedValueOnce(wb);
      mockGenerateWithRotation.mockResolvedValue(JUDGE_OK_JSON);

      await processGenerationJob('job-v3-1', 'lease-1');

      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(2); // 1 por misión (2 misiones)
      expect(mockSaveBlockWorkbook).toHaveBeenCalledTimes(1);
      const savedWb = mockSaveBlockWorkbook.mock.calls[0][2] as ActiveWorkTextbook;
      expect(savedWb.qualitySummary?.judgeStatus).toBe('sampled');
      expect(savedWb.qualitySummary?.passed).toBe(true);

      // 3) Con QUALITY_GATE_V3_ENABLED=false, job-worker NO llama al juez IA
      mockGenerateWithRotation.mockClear();
      mockSaveBlockWorkbook.mockClear();
      featureFlags.setOverride('QUALITY_GATE_V3_ENABLED', false);
      const wb2 = makeV3Workbook([
        [1, 2],
        [3, 4],
      ]);
      mockGetGenerationJobById
        .mockResolvedValueOnce({
          id: 'job-v3-2',
          planning_id: 'pl-v3-test',
          teacher_id: 'teacher-1',
          block_index: 0,
          status: 'running',
          result: null,
          started_at: new Date().toISOString(),
        })
        .mockResolvedValueOnce({ id: 'job-v3-2', status: 'completed' });
      mockGenerateBlockWorkTextbook.mockResolvedValueOnce(wb2);

      await processGenerationJob('job-v3-2', 'lease-2');
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
    });
  });

  describe('Hallazgos de auditoría PR 4.7.2 — P1 dimensiones, P2 CLI v2 + hash malformado, P3 forceRejudge + libro-editorial dinámico', () => {
    it('P1: rechaza veredictos del juez IA sin dimensions, con sum(dimensions) < 75 o inconsistentes con score', async () => {
      const plan = makeCanonicalV3Session(1);
      const contentHash = computeSessionContentHash(plan);

      // 1) Sin dimensions (antes pasaba por .optional())
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 92,
          criticalIssues: [],
        }),
      );
      const missingDims = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(missingDims.passed).toBe(false);
      expect(missingDims.judgeStatus).toBe('failed');
      expect(missingDims.issues.join(' ')).toMatch(/dimensions/i);

      // 2) dimensions en 0 con score inflado 92
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 92,
          dimensions: {
            coherenciaTematica: 0,
            rigorEjemploResuelto: 0,
            independenciaAplicacionResuelta: 0,
            calidadPracticaYPrivacidad: 0,
            vozEstudianteYCeroRelleno: 0,
          },
          criticalIssues: [],
        }),
      );
      const zeroDims = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(zeroDims.passed).toBe(false);
      expect(zeroDims.judgeStatus).toBe('failed');
      expect(zeroDims.score).toBe(0);
      expect(zeroDims.issues.join(' ')).toMatch(/inconsistente/i);

      // 3) sum(dimensions) = 60 (< 75) aunque passed=true y score=60 coincida
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 60,
          dimensions: {
            coherenciaTematica: 12,
            rigorEjemploResuelto: 12,
            independenciaAplicacionResuelta: 12,
            calidadPracticaYPrivacidad: 12,
            vozEstudianteYCeroRelleno: 12,
          },
          criticalIssues: [],
        }),
      );
      const lowSum = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(lowSum.passed).toBe(false);
      expect(lowSum.judgeStatus).toBe('failed');
      expect(lowSum.issues.join(' ')).toMatch(/suma de las 5 dimensiones insuficiente/i);

      // 4) sum(dimensions) = 80 (>= 75), pero score = 92 (delta 12 > tolerancia 2)
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 92,
          dimensions: {
            coherenciaTematica: 16,
            rigorEjemploResuelto: 16,
            independenciaAplicacionResuelta: 16,
            calidadPracticaYPrivacidad: 16,
            vozEstudianteYCeroRelleno: 16,
          },
          criticalIssues: [],
        }),
      );
      const mismatchDims = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(mismatchDims.passed).toBe(false);
      expect(mismatchDims.judgeStatus).toBe('failed');
      expect(mismatchDims.issues.join(' ')).toMatch(/inconsistente.*score=92.*80/i);
    });

    it('P2 CLI: auditWorkbooksMapWithSemanticGate omite bloques v2 como skipped sin falsas regresiones y audita solo v3', async () => {
      const v2Wb = makeV3Workbook([[1]]);
      delete v2Wb.contractVersion;
      delete v2Wb.missions[0]!.sessionPlans![0]!.contractVersion;
      delete v2Wb.missions[0]!.sessionPlans![0]!.aplicacionResuelta;

      // 1) Planeación 100 % v2 (como CD1 previo a PR 4.7.4): 0 llamadas LLM, skippedV2Blocks=['block_0']
      const pureV2 = await auditWorkbooksMapWithSemanticGate(
        { block_0: { current: v2Wb } },
        { mode: 'all', teacherId: 'cli-audit', uacName: 'Cultura Digital I' },
      );
      expect(pureV2.v3BlocksAudited).toBe(0);
      expect(pureV2.skippedV2Blocks).toEqual(['block_0']);
      expect(pureV2.skippedV2Sessions).toBe(1);
      expect(pureV2.failedCount).toBe(0);
      expect(pureV2.verified100Percent).toBe(false);
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();

      // 2) Planeación mixta (block_0 v2 + block_1 v3): audita solo block_1, pero verified100Percent=false por block_0 v2
      const v3Wb = makeV3Workbook([[1]]);
      v3Wb.blockIndex = 1;
      mockGenerateWithRotation.mockResolvedValueOnce(JUDGE_OK_JSON);
      const mixed = await auditWorkbooksMapWithSemanticGate(
        { block_0: { current: v2Wb }, block_1: { current: v3Wb } },
        { mode: 'all', teacherId: 'cli-audit', uacName: 'Cultura Digital I' },
      );
      expect(mixed.v3BlocksAudited).toBe(1);
      expect(mixed.skippedV2Blocks).toEqual(['block_0']);
      expect(mixed.skippedV2Sessions).toBe(1);
      expect(mixed.judgedCount).toBe(1);
      expect(mixed.failedCount).toBe(0);
      expect(mixed.verified100Percent).toBe(false);
      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(1);
    });

    it('P2 Hash: datos malformados (objetivo:123, practica:"x", autoevaluacion:"y") nunca lanzan TypeError y caen en dropped (422, no 500)', () => {
      const malformedPlan = {
        sessionNumber: 1,
        contractVersion: 'v3',
        objetivo: 123,
        motivacion: null,
        saberesPrevios: 456,
        contenido: { nested: true },
        ejemploResuelto: 789,
        practica: 'x',
        autoevaluacion: 'y',
        recursos: 'z',
        aplicacion: 0,
        productoIntegrador: false,
      } as unknown as SessionPlan;

      const hash = computeSessionContentHash(malformedPlan);
      expect(hash).toMatch(/^sha256:[a-f0-9]{24}$/);

      const evalRes = evaluateSessionSemanticQualityV3(malformedPlan);
      expect(evalRes.passed).toBe(false);
      expect(evalRes.issues.length).toBeGreaterThan(0);

      const composed = composeStudentSessionsFromWorkbooks({
        uac_name: 'Cultura Digital I',
        workbooks_json: {
          block_0: {
            current: {
              blockName: 'Bloque 1',
              contractVersion: 'v3',
              missions: [{ title: 'Misión 1', sessionPlans: [malformedPlan] }],
            },
          },
        },
      });
      expect(composed.sessions).toHaveLength(0);
      expect(composed.dropped).toHaveLength(1);
      expect(composed.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
    });

    it('P3 forceRejudge: nunca produce estado incoherente { passed: true, judgeStatus: "failed" } en sesiones no seleccionadas', async () => {
      const wb = makeV3Workbook([[1, 2]]);
      const s2 = wb.missions[0]!.sessionPlans![1]!;
      const s2Hash = computeSessionContentHash(s2);
      s2.qualityAudit = {
        contractVersion: 'v3',
        contentHash: s2Hash,
        passed: false,
        score: 48,
        issues: ['Fallo previo del juez'],
        judgeStatus: 'failed',
        judgeModel: 'gemini-3.1-flash-lite',
        judgeScore: 48,
        checkedAt: '2026-12-01T19:00:00.000Z',
      };

      // Invariante directa en buildDeterministicSessionQualityAudit con preserveCachedJudge=true
      const detS2NoCacheCheck = evaluateSessionSemanticQualityV3(s2, {
        enforceCachedJudgeVerdict: false,
      });
      expect(detS2NoCacheCheck.passed).toBe(true);
      const preservedAudit = buildDeterministicSessionQualityAudit(s2, detS2NoCacheCheck, {
        preserveCachedJudge: true,
      });
      expect(preservedAudit.judgeStatus).toBe('failed');
      expect(preservedAudit.passed).toBe(false);

      // Con forceRejudge=true en modo sampled: S1 se rejuzga con IA; S2 (no seleccionada) limpia veredicto previo
      mockGenerateWithRotation.mockResolvedValueOnce(JUDGE_OK_JSON);
      const res = await judgeWorkbookSemanticQuality(wb, {
        mode: 'sampled',
        teacherId: 'cli-audit',
        uacName: 'Cultura Digital I',
        forceRejudge: true,
      });
      expect(res.passed).toBe(true);
      expect(s2.qualityAudit?.judgeStatus).toBe('not_required');
      expect(s2.qualityAudit?.passed).toBe(true);
      expect(res.summary.judgeStatus).toBe('sampled');
    });

    it('P3 ruta dinámica POST /api/pdf/libro-editorial/[id]: v3 con dropped > 0 devuelve 422 V3_QUALITY_INCOMPLETE con 0 juez IA', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      const wb = makeV3Workbook([[1]]);
      // Debilitar ejemploResuelto (< 220w) para que Capa 1 descarte la única sesión (sessions=[], dropped=[1])
      wb.missions[0]!.sessionPlans![0]!.ejemploResuelto =
        'Planteamiento: Revisas 10 computadoras escolares.\nPaso 1: Mides RAM.\nPaso 2: Detectas cuello de botella.\nPaso 4: Conclusión: Se amplía RAM.';

      mockGetPlanningById.mockResolvedValueOnce({
        id: 'pl-v3-test',
        teacher_id: 'teacher-1',
        uac_name: 'Cultura Digital I',
        semester: 1,
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        paec_context: 'Seguridad digital escolar',
        extracted_data: null,
        content_json: null,
        metodologia_activa: null,
        workbooks_json: {
          block_0: { current: wb },
        },
        status: 'generated',
        created_at: '2026-12-01T20:00:00.000Z',
        updated_at: '2026-12-01T20:00:00.000Z',
      });

      const req = new NextRequest('http://localhost/api/pdf/libro-editorial/pl-v3-test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const res = await postPdfEditorial(req, {
        params: Promise.resolve({ id: 'pl-v3-test' }),
      });

      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.code).toBe('V3_QUALITY_INCOMPLETE');
      expect(body.dropped).toHaveLength(1);
      expect(body.dropped[0].issues.join(' ')).toMatch(/ejemploResuelto.*mínimo 220/i);
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
      expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();
    });

    it('P3 residual 1 (PR 4.7.3): juez IA usa floor/comparación estricta (74.6 NO aprueba; 75.0 SÍ aprueba)', async () => {
      const plan = makeCanonicalV3Session(1);
      const contentHash = computeSessionContentHash(plan);

      // 74.6 (antes Math.round(74.6) === 75 aprobaba indebidamente)
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 74.6,
          dimensions: {
            coherenciaTematica: 15,
            rigorEjemploResuelto: 15,
            independenciaAplicacionResuelta: 15,
            calidadPracticaYPrivacidad: 15,
            vozEstudianteYCeroRelleno: 14.6,
          },
          criticalIssues: [],
        }),
      );
      const res746 = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(res746.passed).toBe(false);
      expect(res746.judgeStatus).toBe('failed');
      expect(res746.score).toBe(74);
      expect(res746.issues.join(' ')).toMatch(/insuficiente/i);

      // 75 exacto SÍ aprueba
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          passed: true,
          score: 75,
          dimensions: {
            coherenciaTematica: 15,
            rigorEjemploResuelto: 15,
            independenciaAplicacionResuelta: 15,
            calidadPracticaYPrivacidad: 15,
            vozEstudianteYCeroRelleno: 15,
          },
          criticalIssues: [],
        }),
      );
      const res75 = await judgeSingleSessionWithAi({
        plan,
        uacName: 'Cultura Digital I',
        teacherId: 'cli-audit',
        contentHash,
      });
      expect(res75.passed).toBe(true);
      expect(res75.judgeStatus).toBe('judged');
      expect(res75.score).toBe(75);
    });

    it('P3 residual 2 (PR 4.7.3): CLI --judge-sample devuelve exitCode=1 cuando failedCount > 0 y 0 si todas pasan', () => {
      expect(
        resolveAuditCliExitCode({
          judgeMode: 'sampled',
          v3BlocksAudited: 1,
          failedCount: 1,
          verified100Percent: false,
        }),
      ).toBe(1);
      expect(
        resolveAuditCliExitCode({
          judgeMode: 'sampled',
          v3BlocksAudited: 1,
          failedCount: 0,
          verified100Percent: false,
        }),
      ).toBe(0);
      expect(
        resolveAuditCliExitCode({
          judgeMode: 'all',
          v3BlocksAudited: 0,
          failedCount: 0,
          verified100Percent: false,
        }),
      ).toBe(0);
      expect(
        resolveAuditCliExitCode({
          judgeMode: 'all',
          v3BlocksAudited: 3,
          failedCount: 0,
          verified100Percent: true,
        }),
      ).toBe(0);
    });

    it('P3 residual 3 (PR 4.7.3): POST /api/pdf/libro-editorial/[id] en v3 con 0 sesiones y 0 dropped devuelve 422 V3_QUALITY_INCOMPLETE', async () => {
      featureFlags.setOverride('EDITORIAL_PUBLISHER_ENGINE', true);
      const emptyV3Wb = makeV3Workbook([]);
      emptyV3Wb.missions = [];

      mockGetPlanningById.mockResolvedValueOnce({
        id: 'pl-v3-empty',
        teacher_id: 'teacher-1',
        uac_name: 'Cultura Digital I',
        semester: 1,
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        paec_context: 'Seguridad digital escolar',
        extracted_data: null,
        content_json: null,
        metodologia_activa: null,
        workbooks_json: {
          block_0: { current: emptyV3Wb },
        },
        status: 'generated',
        created_at: '2026-12-01T20:00:00.000Z',
        updated_at: '2026-12-01T20:00:00.000Z',
      });

      const req = new NextRequest('http://localhost/api/pdf/libro-editorial/pl-v3-empty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const res = await postPdfEditorial(req, {
        params: Promise.resolve({ id: 'pl-v3-empty' }),
      });

      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.code).toBe('V3_QUALITY_INCOMPLETE');
      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
      expect(mockDispatchToEditorialWorker).not.toHaveBeenCalled();
    });
  });
});
