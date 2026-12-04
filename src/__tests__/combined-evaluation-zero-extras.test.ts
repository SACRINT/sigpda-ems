/**
 * Regresión Bloqueante #3 PR 5.1:
 * Las rutas combinadas PDF y DOCX (`type=evaluation`) deben auditar S7 y devolver HTTP 422
 * con `S7_MISSING_PERSISTED_MATERIAL` cuando un bloque tenga `diversifiedPlan` y 0 extras persistidos,
 * tanto en descarga por bloque (`blockIndex=1`) como en compilado semestral (`blockIndex` omitido).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuth = vi.fn();
vi.mock('@/lib/auth', () => ({ auth: () => mockAuth() }));

const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetPlanningExtras = vi.fn();
const mockGetPlanningExtrasByType = vi.fn();
const mockGetBlockWorkbook = vi.fn();

vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (e: string) => mockGetTeacherByEmail(e),
  getPlanningById: (id: string, tId: string) => mockGetPlanningById(id, tId),
  getPlanningExtras: (id: string, tId: string) => mockGetPlanningExtras(id, tId),
  getPlanningExtrasByType: (id: string, tId: string, type: string) =>
    mockGetPlanningExtrasByType(id, tId, type),
  getBlockWorkbook: (id: string, bIdx: number) => mockGetBlockWorkbook(id, bIdx),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET as GET_COMBINED_PDF } from '@/app/api/pdf/extra/combined/route';
import { GET as GET_COMBINED_DOCX } from '@/app/api/docx/extra/combined/route';
import { reviewCombinedExtrasBeforeExport } from '@/lib/guide-engine/combined-extras-review';
import type { GeneratedPlanningContent } from '@/types/planning';

const planningId = '11111111-1111-4111-8111-111111111111';
const teacherId = '22222222-2222-4222-8222-222222222222';

function makeWorkbookWithDiversifiedPlan(blockIndex: number) {
  return {
    id: `wtb-b${blockIndex}`,
    planningId,
    blockIndex,
    blockName: `Bloque ${blockIndex + 1}`,
    version: 1,
    subsystem: 'bge',
    targetPages: 30,
    totalPages: 30,
    totalWords: 12000,
    generatedAt: '2026-12-01T00:00:00.000Z',
    qualityScore: 95,
    qualityWarning: false,
    coverData: {
      title: `Bloque ${blockIndex + 1}`,
      subtitle: 'Subtítulo',
      subjectName: 'Química I',
      semester: 2,
      blockNumber: blockIndex + 1,
      teacherName: 'Docente Demo',
      schoolName: 'Plantel Centro',
    },
    tableOfContents: [],
    missions: [],
    projectSection: {
      artifactName: 'Prototipo escolar',
      communityUtility: 'Medición comunitaria',
      phases: [],
      technicalSpecs: [],
      acceptanceCriteria: [],
    },
    evaluationSection: {
      source: 'generated_fresh',
      rubric: [],
      checklist: [],
      criticalThinkingQuiz: [],
      metacognitiveReflection: { prompts: [] },
      diversifiedPlan: {
        version: 'diversified_v1',
        blockIndex,
        sessionsPerBlock: 12,
        distinctFamiliesCount: 3,
        hasNonRubricNonChecklistInstrument: true,
        blockSummative: {
          scope: 'block_summative',
          instrumentId: 'prueba_objetiva_mixta',
          extraType: 'exam',
          title: 'Evaluación Sumativa — Examen de bloque',
          focusSummary: 'Reactivos y rúbrica',
        },
        missionInstruments: [
          {
            scope: 'mission',
            missionIndex: 1,
            instrumentId: 'bitacora_registro_experimental',
            extraType: 'bitacora',
            title: 'Misión 1 — Bitácora experimental',
            focusSummary: 'Registro experimental',
          },
        ],
        sessionMicroInstruments: [],
        renderedExtrasHash: 'sha256-expected-hash-block',
        generatedAt: '2026-12-01T00:00:00.000Z',
      },
    },
  };
}

describe('Combined PDF/DOCX evaluation S7 fail-closed para bloques con 0 extras', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { email: 'docente@sems.gob.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({ id: teacherId, email: 'docente@sems.gob.mx' });
    mockGetPlanningExtrasByType.mockResolvedValue([]);
  });

  it('retorna HTTP 422 S7_MISSING_PERSISTED_MATERIAL en PDF y DOCX cuando blockIndex=1 tiene diversifiedPlan y 0 extras', async () => {
    const wb1 = makeWorkbookWithDiversifiedPlan(1);
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Química I',
      semester: 2,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      extracted_data: null,
      content_json: null,
      sequence_json: {},
      workbooks_json: { block_1: { version: 1, current: wb1 } },
    });
    mockGetPlanningExtras.mockResolvedValue([]);
    mockGetBlockWorkbook.mockImplementation(async (_id: string, idx: number) => (idx === 1 ? wb1 : null));

    const pdfRes = await GET_COMBINED_PDF(
      new NextRequest(`http://localhost/api/pdf/extra/combined?planningId=${planningId}&type=evaluation&blockIndex=1`)
    );
    expect(pdfRes.status).toBe(422);
    const pdfBody = (await pdfRes.json()) as { issues: Array<{ code: string }> };
    expect(pdfBody.issues.some((i) => i.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(true);

    const docxRes = await GET_COMBINED_DOCX(
      new NextRequest(`http://localhost/api/docx/extra/combined?planningId=${planningId}&type=evaluation&blockIndex=1`)
    );
    expect(docxRes.status).toBe(422);
    const docxBody = (await docxRes.json()) as { issues: Array<{ code: string }> };
    expect(docxBody.issues.some((i) => i.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(true);
  });

  it('retorna HTTP 422 en compilado semestral (sin blockIndex) si Bloque 0 tiene extras y Bloque 1 tiene diversifiedPlan con 0 extras', async () => {
    const wb1 = makeWorkbookWithDiversifiedPlan(1);
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Química I',
      semester: 2,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      extracted_data: null,
      content_json: null,
      sequence_json: {},
      workbooks_json: { block_1: { version: 1, current: wb1 } },
    });
    mockGetPlanningExtras.mockResolvedValue([
      {
        id: 'b0-eval-1',
        planning_id: planningId,
        type: 'rubric',
        title: 'Evaluación Sumativa — Rúbrica Bloque I',
        key_index: 0,
        content_text: 'Criterios completos del bloque 1 con extensión suficiente para superar cualquier umbral mínimo.',
        created_at: new Date('2026-12-01T00:00:00.000Z'),
      },
    ]);
    mockGetBlockWorkbook.mockImplementation(async (_id: string, idx: number) => (idx === 1 ? wb1 : null));

    const pdfRes = await GET_COMBINED_PDF(
      new NextRequest(`http://localhost/api/pdf/extra/combined?planningId=${planningId}&type=evaluation`)
    );
    expect(pdfRes.status).toBe(422);
    const pdfBody = (await pdfRes.json()) as { issues: Array<{ code: string }> };
    expect(pdfBody.issues.some((i) => i.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(true);

    const docxRes = await GET_COMBINED_DOCX(
      new NextRequest(`http://localhost/api/docx/extra/combined?planningId=${planningId}&type=evaluation`)
    );
    expect(docxRes.status).toBe(422);
    const docxBody = (await docxRes.json()) as { issues: Array<{ code: string }> };
    expect(docxBody.issues.some((i) => i.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(true);
  });

  it('preserva HTTP 404 para planeaciones legacy sin diversifiedPlan ni extras (con y sin workbook)', async () => {
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Química I',
      semester: 2,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      extracted_data: null,
      content_json: null,
      sequence_json: {},
      workbooks_json: {},
    });
    mockGetPlanningExtras.mockResolvedValue([]);
    mockGetBlockWorkbook.mockResolvedValue(null);

    const pdfRes = await GET_COMBINED_PDF(
      new NextRequest(`http://localhost/api/pdf/extra/combined?planningId=${planningId}&type=evaluation`)
    );
    expect(pdfRes.status).toBe(404);

    const docxRes = await GET_COMBINED_DOCX(
      new NextRequest(`http://localhost/api/docx/extra/combined?planningId=${planningId}&type=evaluation`)
    );
    expect(docxRes.status).toBe(404);

    // P2: Con workbook legacy SIN diversifiedPlan y SIN extras también debe responder 404 (no 422 espurio)
    const baseWb = makeWorkbookWithDiversifiedPlan(0);
    const legacyWorkbookWithoutDiversifiedPlan = {
      ...baseWb,
      evaluationSection: {
        source: 'generated_fresh' as const,
        rubric: [],
        checklist: [],
        criticalThinkingQuiz: [],
        metacognitiveReflection: { prompts: [] },
      },
    };
    mockGetPlanningById.mockResolvedValue({
      id: planningId,
      teacher_id: teacherId,
      uac_name: 'Química I',
      semester: 2,
      component: 'fundamental',
      curriculum_name: 'MCCEMS',
      extracted_data: null,
      content_json: null,
      sequence_json: {},
      workbooks_json: { block_0: { version: 1, current: legacyWorkbookWithoutDiversifiedPlan } },
    });
    mockGetBlockWorkbook.mockImplementation(async (_id: string, idx: number) =>
      idx === 0 ? legacyWorkbookWithoutDiversifiedPlan : null
    );

    const legacyPdfRes = await GET_COMBINED_PDF(
      new NextRequest(`http://localhost/api/pdf/extra/combined?planningId=${planningId}&type=evaluation&blockIndex=0`)
    );
    expect(legacyPdfRes.status).toBe(404);

    const legacyDocxRes = await GET_COMBINED_DOCX(
      new NextRequest(`http://localhost/api/docx/extra/combined?planningId=${planningId}&type=evaluation`)
    );
    expect(legacyDocxRes.status).toBe(404);
  });

  it('P2: compilado omite bloques legacy sin extras ni diversifiedPlan y resuelve key_index > 2 por activityIndices', async () => {
    const legacyWb1 = {
      ...makeWorkbookWithDiversifiedPlan(1),
      evaluationSection: {
        source: 'generated_fresh' as const,
        rubric: [],
        checklist: [],
        criticalThinkingQuiz: [],
        metacognitiveReflection: { prompts: [] },
      },
    };
    const wb0Clean = {
      ...makeWorkbookWithDiversifiedPlan(0),
      missions: [],
      evaluationSection: {
        source: 'generated_fresh' as const,
        rubric: [
          {
            criterion: 'Rúbrica Química I',
            weightPercent: 100,
            levels: [
              { levelName: 'Excelente' as const, points: 10, descriptor: 'Excelente' },
              { levelName: 'Bueno' as const, points: 8, descriptor: 'Bueno' },
              { levelName: 'Suficiente' as const, points: 6, descriptor: 'Suficiente' },
              { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Apoyo' },
            ],
          },
        ],
        checklist: [{ item: 'Cumple práctica', category: 'General' }],
        criticalThinkingQuiz: [],
        metacognitiveReflection: { prompts: ['Reflexión'] },
      },
    };
    const legacyWb2WithRubric = {
      ...wb0Clean,
      id: 'wtb-b2',
      blockIndex: 2,
      blockName: 'Bloque III',
    };

    const contentWithLegacyActivities = {
      sectionIV: {
        activities: [
          { name: 'Progresión 1' },
          { name: 'Progresión 2' },
          { name: 'Progresión 3' },
          { name: 'Progresión 4' },
          { name: 'Progresión 5' },
          { name: 'Progresión 6' },
        ],
      },
    } as unknown as GeneratedPlanningContent;

    const auditRes = await reviewCombinedExtrasBeforeExport({
      planningId,
      planning: {
        uac_name: 'Química I',
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        content_json: contentWithLegacyActivities,
        workbooks_json: {
          block_1: { version: 1, current: legacyWb1 },
          block_2: { version: 1, current: legacyWb2WithRubric },
        },
      },
      cleanType: 'lesson_plan',
      isEvaluationType: false,
      blockIndex: null,
      allExtras: [
        {
          id: 'legacy-lp-b2',
          type: 'lesson_plan',
          title: 'Sesión 1: Enlace químico',
          key_index: 5, // key_index heredado > 2 mapeado por activityIndices al Bloque 2
          content_text:
            'Fase de Apertura: encuadre de Química I. Fase de Desarrollo: análisis experimental guiado. Fase de Cierre: recapitulación con producto esperado y evaluación formativa completa para cumplir el mínimo de caracteres requerido por el revisor.'.repeat(2),
        },
      ],
      getBlockWorkbook: async () => null,
    });

    // Bloque 1 legacy (sin extras y sin diversifiedPlan) no provoca 422 espurio; key_index=5 cae al Bloque 2 sin falso S7
    expect(auditRes.errors.filter((e) => e.code === 'S7_MISSING_PERSISTED_MATERIAL')).toEqual([]);
  });
});
