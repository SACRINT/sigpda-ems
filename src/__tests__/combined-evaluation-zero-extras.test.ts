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
import { computeEvaluationExtrasHash } from '@/lib/guide-engine/session-micro-instrument-builder';
import {
  selectEvaluationExtrasOrdered,
  selectExtrasForBlock,
} from '@/lib/planning-extras-for-block';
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

  it('P2/P3: compilado omite bloques legacy vacíos y ejecuta S7 real con key_index > 2 resuelto por activityIndices', async () => {
    const legacyEmptyWb0 = {
      ...makeWorkbookWithDiversifiedPlan(0),
      evaluationSection: {
        source: 'generated_fresh' as const,
        rubric: [],
        checklist: [],
        criticalThinkingQuiz: [],
        metacognitiveReflection: { prompts: [] },
      },
    };
    const b2Docs = [
      {
        extraType: 'exam',
        title: 'Evaluación Sumativa — Examen de bloque',
        contentText:
          'Instrumento sumativo de Bloque III con reactivos contextualizados en Química I y criterios observables completos para superar el mínimo requerido.'.repeat(
            2
          ),
      },
      {
        extraType: 'bitacora',
        title: 'Misión 1 — Bitácora experimental',
        contentText:
          'Bitácora de registro experimental de Bloque III con observaciones, hipótesis, procedimiento de seguridad y conclusiones verificables.'.repeat(
            2
          ),
      },
      {
        extraType: 'exit_ticket',
        title: 'Micro-Instrumentos Formativos de Sesión — Bloque III',
        contentText:
          'Compendio de tickets de salida formativos para verificar comprensión conceptual y cierre experimental de cada sesión del Bloque III.'.repeat(
            2
          ),
      },
    ];
    const b2WorkbookDiversified = {
      ...makeWorkbookWithDiversifiedPlan(2),
      missions: [
        {
          missionIndex: 1,
          title: 'Misión 1 — Análisis Químico Comunitario',
          coveredSessions: [1, 2, 3],
          sessionTopic: 'Estequiometría aplicada al análisis escolar de agua',
          sessionFocus: 'Cálculo molar y protocolo de muestreo comunitario PAEC',
          phenomenonHook: {
            story: 'Muestreo de calidad del agua en cisterna escolar comunitaria.',
            detonatingQuestion: '¿Cómo determinar la concentración molar de solutos en la muestra?',
          },
          conceptZero: {
            physicalAnalogy: 'Preparación de disolución estándar para calibración de laboratorio.',
            coreExplanation: 'La concentración molar relaciona cantidad de sustancia con volumen en litros.',
          },
          iDoSection: {
            stepByStepDemo: 'Demostración de pesaje en balanza analítica y aforo a matraz volumétrico.',
          },
          weDoSection: {
            guidedPractice: 'Medición por equipos con diluciones seriadas y registro experimental.',
            workbookElements: [],
          },
          sessionPlans: [],
        },
      ],
      evaluationSection: {
        ...makeWorkbookWithDiversifiedPlan(2).evaluationSection,
        rubric: [
          {
            criterion: 'Aplica estequiometría y análisis de muestras de agua escolar en Química I',
            weightPercent: 50,
            levels: [
              { levelName: 'Excelente' as const, points: 10, descriptor: 'Realiza cálculos molares exactos y fundamenta su interpretación con evidencias del laboratorio comunitario.' },
              { levelName: 'Bueno' as const, points: 8, descriptor: 'Realiza cálculos molares correctos con apoyo parcial en la interpretación comunitaria.' },
              { levelName: 'Suficiente' as const, points: 6, descriptor: 'Resuelve procedimientos básicos con omisiones menores de unidades.' },
              { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Presenta dificultades para plantear relaciones estequiométricas básicas.' },
            ],
          },
          {
            criterion: 'Documenta hallazgos y normas de seguridad NOM en bitácora experimental de equipo',
            weightPercent: 50,
            levels: [
              { levelName: 'Excelente' as const, points: 10, descriptor: 'Registra mediciones trazables, EPP completo y conclusiones argumentadas en equipo.' },
              { levelName: 'Bueno' as const, points: 8, descriptor: 'Registra la mayoría de las mediciones y normas de seguridad establecidas.' },
              { levelName: 'Suficiente' as const, points: 6, descriptor: 'Registra resultados elementales sin contraste completo con hipótesis.' },
              { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Registro incompleto que omite condiciones de seguridad básicas.' },
            ],
          },
        ],
        checklist: [
          { item: 'Verifica equipo de protección personal (bata, lentes y guantes) antes de manipular reactivos escolares.', category: 'Seguridad NOM' },
          { item: 'Entrega bitácora experimental de Bloque III con registros de pH, masa molar y balance de materia completo.', category: 'Evidencia de producto' },
        ],
        diversifiedPlan: {
          ...makeWorkbookWithDiversifiedPlan(2).evaluationSection.diversifiedPlan!,
          renderedExtrasHash: computeEvaluationExtrasHash(b2Docs),
        },
      },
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

    // Bloque 0 es legacy vacío (0 extras y sin diversifiedPlan -> omitido sin 422 espurio);
    // Bloque 2 tiene diversifiedPlan y sus 3 docs heredados usan key_index 4 y 5 (activityIndices [4, 5])
    const okEvalAudit = await reviewCombinedExtrasBeforeExport({
      planningId,
      planning: {
        uac_name: 'Química I',
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        content_json: contentWithLegacyActivities,
        workbooks_json: {
          block_0: { version: 1, current: legacyEmptyWb0 },
          block_2: { version: 1, current: b2WorkbookDiversified },
        },
      },
      cleanType: 'evaluation',
      isEvaluationType: true,
      blockIndex: null,
      allExtras: [
        {
          id: 'legacy-b2-sum',
          type: 'exam',
          title: b2Docs[0].title,
          key_index: 4,
          content_text: b2Docs[0].contentText,
        },
        {
          id: 'legacy-b2-m1',
          type: 'bitacora',
          title: b2Docs[1].title,
          key_index: 5,
          content_text: b2Docs[1].contentText,
        },
        {
          id: 'legacy-b2-micro',
          type: 'exit_ticket',
          title: b2Docs[2].title,
          key_index: 5,
          content_text: b2Docs[2].contentText,
        },
      ],
      getBlockWorkbook: async () => null,
    });
    expect(okEvalAudit.errors).toEqual([]);

    // Un key_index=3 (Bloque 1 via activityIndices [2,3]) NO contamina Bloque 2 aunque resolveBlockNumber(3)-1 === 2:
    // en S7 de Bloque 2 falta Misión 1 (solo llegan key_index=4 y micro=5 -> 2 de 3) -> dispara S7_MISSING_PERSISTED_MATERIAL real.
    const missingFromB2Audit = await reviewCombinedExtrasBeforeExport({
      planningId,
      planning: {
        uac_name: 'Química I',
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        content_json: contentWithLegacyActivities,
        workbooks_json: {
          block_0: { version: 1, current: legacyEmptyWb0 },
          block_2: { version: 1, current: b2WorkbookDiversified },
        },
      },
      cleanType: 'evaluation',
      isEvaluationType: true,
      blockIndex: null,
      allExtras: [
        {
          id: 'legacy-b2-sum',
          type: 'exam',
          title: b2Docs[0].title,
          key_index: 4,
          content_text: b2Docs[0].contentText,
        },
        {
          id: 'legacy-b1-other',
          type: 'bitacora',
          title: b2Docs[1].title,
          key_index: 3, // pertenece a Bloque 1 por activityIndices, no a Bloque 2
          content_text: b2Docs[1].contentText,
        },
        {
          id: 'legacy-b2-micro',
          type: 'exit_ticket',
          title: b2Docs[2].title,
          key_index: 5,
          content_text: b2Docs[2].contentText,
        },
      ],
      getBlockWorkbook: async () => null,
    });
    expect(
      missingFromB2Audit.errors.some((e) => e.code === 'S7_MISSING_PERSISTED_MATERIAL')
    ).toBe(true);
  });

  it('P1-fix: pools mixtos (canónico 0..2 + heredado > 2) no descartan extras canónicos por bloque ni en S7', async () => {
    const content6 = {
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

    // 1. Repro selectEvaluationExtrasOrdered: canon-b1 (exam, key_index=1) + legacy-rubric (rubric, key_index=5) -> B1 recibe canon-b1
    const mixedEval = selectEvaluationExtrasOrdered(
      [
        {
          id: 'canon-b1',
          type: 'exam',
          title: 'Evaluación Sumativa — Examen Bloque II',
          key_index: 1,
          content_text: 'Examen sumativo Bloque II',
        },
        {
          id: 'legacy-rubric',
          type: 'rubric',
          title: 'Rúbrica heredada Bloque III',
          key_index: 5,
          content_text: 'Rúbrica Bloque III',
        },
      ],
      content6,
      1
    );
    expect(mixedEval.map((e) => e.id)).toEqual(['canon-b1']);

    // 2. Repro selectExtrasForBlock con mismo tipo ('rubric'): rubric key=1 + rubric key=5 -> B1 recibe rubric-b1 y B2 recibe rubric-b2
    const mixedRubrics = [
      {
        id: 'rubric-b1-canon',
        type: 'rubric',
        title: 'Rúbrica canónica Bloque II',
        key_index: 1,
        content_text: 'Criterios B2',
      },
      {
        id: 'rubric-b2-legacy',
        type: 'rubric',
        title: 'Rúbrica heredada Bloque III',
        key_index: 5,
        content_text: 'Criterios B3',
      },
    ];
    expect(selectExtrasForBlock(mixedRubrics, content6, 1, 'rubric').map((e) => e.id)).toEqual([
      'rubric-b1-canon',
    ]);
    expect(selectExtrasForBlock(mixedRubrics, content6, 2, 'rubric').map((e) => e.id)).toEqual([
      'rubric-b2-legacy',
    ]);

    // 3. Auditoría S7 combinada con Bloque 1 canónico (key_index=1) + Bloque 2 heredado (key_index=4,5) sin perder Bloque 1
    const b1Docs = [
      {
        extraType: 'exam',
        title: 'Evaluación Sumativa — Examen Bloque II',
        contentText:
          'Evaluación sumativa auténtica de Bloque II con criterios observables e instrumentos completos para superar el mínimo de extensión.'.repeat(
            2
          ),
      },
      {
        extraType: 'bitacora',
        title: 'Misión 1 — Bitácora Bloque II',
        contentText:
          'Bitácora de registro de Bloque II con hipótesis, desarrollo, evidencias verificables y conclusiones completas para S7.'.repeat(
            2
          ),
      },
      {
        extraType: 'exit_ticket',
        title: 'Micro-Instrumentos Formativos de Sesión — Bloque II',
        contentText:
          'Compendio de micro-instrumentos de sesión para verificar avance conceptual y reflexión metacognitiva en cada sesión del Bloque II.'.repeat(
            2
          ),
      },
    ];
    const b2Docs = [
      {
        extraType: 'rubric',
        title: 'Evaluación Sumativa — Rúbrica Bloque III',
        contentText:
          'Rúbrica sumativa heredada de Bloque III con criterios ponderados y niveles de desempeño completos para superar validación S7.'.repeat(
            2
          ),
      },
      {
        extraType: 'checklist',
        title: 'Misión 1 — Lista de Cotejo Bloque III',
        contentText:
          'Lista de cotejo de Bloque III con indicadores observables, verificación de equipo y evidencia de desempeño del estudiante.'.repeat(
            2
          ),
      },
      {
        extraType: 'exit_ticket',
        title: 'Micro-Instrumentos Formativos de Sesión — Bloque III',
        contentText:
          'Compendio de micro-instrumentos de Bloque III con reactivos de verificación rápida al cierre de cada sesión del corte.'.repeat(
            2
          ),
      },
    ];
    const makeValidWorkbookForS7 = (
      bIdx: number,
      docs: Array<{ extraType: string; title: string; contentText: string }>
    ) => {
      const base = makeWorkbookWithDiversifiedPlan(bIdx);
      return {
        ...base,
        missions: [
          {
            missionIndex: 1,
            title: `Misión 1 — Análisis Químico Comunitario Bloque ${bIdx + 1}`,
            coveredSessions: [1, 2, 3],
            sessionTopic: 'Estequiometría aplicada al análisis escolar de agua',
            sessionFocus: 'Cálculo molar y protocolo de muestreo comunitario PAEC',
            phenomenonHook: {
              story: 'Muestreo de calidad del agua en cisterna escolar comunitaria.',
              detonatingQuestion: '¿Cómo determinar la concentración molar de solutos en la muestra?',
            },
            conceptZero: {
              physicalAnalogy: 'Preparación de disolución estándar para calibración de laboratorio.',
              coreExplanation: 'La concentración molar relaciona cantidad de sustancia con volumen en litros.',
            },
            iDoSection: {
              stepByStepDemo: 'Demostración de pesaje en balanza analítica y aforo a matraz volumétrico.',
            },
            weDoSection: {
              guidedPractice: 'Medición por equipos con diluciones seriadas y registro experimental.',
              workbookElements: [],
            },
            sessionPlans: [],
          },
        ],
        evaluationSection: {
          ...base.evaluationSection,
          rubric: [
            {
              criterion: 'Aplica estequiometría y análisis de muestras de agua escolar en Química I',
              weightPercent: 50,
              levels: [
                { levelName: 'Excelente' as const, points: 10, descriptor: 'Realiza cálculos molares exactos y fundamenta su interpretación con evidencias del laboratorio comunitario.' },
                { levelName: 'Bueno' as const, points: 8, descriptor: 'Realiza cálculos molares correctos con apoyo parcial en la interpretación comunitaria.' },
                { levelName: 'Suficiente' as const, points: 6, descriptor: 'Resuelve procedimientos básicos con omisiones menores de unidades.' },
                { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Presenta dificultades para plantear relaciones estequiométricas básicas.' },
              ],
            },
            {
              criterion: 'Documenta hallazgos y normas de seguridad NOM en bitácora experimental de equipo',
              weightPercent: 50,
              levels: [
                { levelName: 'Excelente' as const, points: 10, descriptor: 'Registra mediciones trazables, EPP completo y conclusiones argumentadas en equipo.' },
                { levelName: 'Bueno' as const, points: 8, descriptor: 'Registra la mayoría de las mediciones y normas de seguridad establecidas.' },
                { levelName: 'Suficiente' as const, points: 6, descriptor: 'Registra resultados elementales sin contraste completo con hipótesis.' },
                { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Registro incompleto que omite condiciones de seguridad básicas.' },
              ],
            },
          ],
          checklist: [
            { item: 'Verifica equipo de protección personal (bata, lentes y guantes) antes de manipular reactivos escolares.', category: 'Seguridad NOM' },
            { item: 'Entrega bitácora experimental del bloque con registros de pH, masa molar y balance de materia completo.', category: 'Evidencia de producto' },
          ],
          diversifiedPlan: {
            ...base.evaluationSection.diversifiedPlan!,
            renderedExtrasHash: computeEvaluationExtrasHash(docs),
          },
        },
      };
    };
    const wbB1 = makeValidWorkbookForS7(1, b1Docs);
    const wbB2 = makeValidWorkbookForS7(2, b2Docs);

    const mixedAudit = await reviewCombinedExtrasBeforeExport({
      planningId,
      planning: {
        uac_name: 'Química I',
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        content_json: content6,
        workbooks_json: {
          block_1: { version: 1, current: wbB1 },
          block_2: { version: 1, current: wbB2 },
        },
      },
      cleanType: 'evaluation',
      isEvaluationType: true,
      blockIndex: null,
      allExtras: [
        { id: 'b1-sum', type: 'exam', title: b1Docs[0].title, key_index: 1, content_text: b1Docs[0].contentText },
        { id: 'b1-m1', type: 'bitacora', title: b1Docs[1].title, key_index: 1, content_text: b1Docs[1].contentText },
        { id: 'b1-micro', type: 'exit_ticket', title: b1Docs[2].title, key_index: 1, content_text: b1Docs[2].contentText },
        { id: 'b2-sum', type: 'rubric', title: b2Docs[0].title, key_index: 4, content_text: b2Docs[0].contentText },
        { id: 'b2-m1', type: 'checklist', title: b2Docs[1].title, key_index: 5, content_text: b2Docs[1].contentText },
        { id: 'b2-micro', type: 'exit_ticket', title: b2Docs[2].title, key_index: 5, content_text: b2Docs[2].contentText },
      ],
      getBlockWorkbook: async () => null,
    });
    expect(mixedAudit.errors).toEqual([]);

    // Si falta el instrumento sumativo canónico (key_index=1) de Bloque 1 pero Bloque 2 (4/5) está completo, S7 debe bloquear con error real
    const missingMixedAudit = await reviewCombinedExtrasBeforeExport({
      planningId,
      planning: {
        uac_name: 'Química I',
        component: 'fundamental',
        curriculum_name: 'MCCEMS',
        content_json: content6,
        workbooks_json: {
          block_1: { version: 1, current: wbB1 },
          block_2: { version: 1, current: wbB2 },
        },
      },
      cleanType: 'evaluation',
      isEvaluationType: true,
      blockIndex: null,
      allExtras: [
        { id: 'b1-m1', type: 'bitacora', title: b1Docs[1].title, key_index: 1, content_text: b1Docs[1].contentText },
        { id: 'b1-micro', type: 'exit_ticket', title: b1Docs[2].title, key_index: 1, content_text: b1Docs[2].contentText },
        { id: 'b2-sum', type: 'rubric', title: b2Docs[0].title, key_index: 4, content_text: b2Docs[0].contentText },
        { id: 'b2-m1', type: 'checklist', title: b2Docs[1].title, key_index: 5, content_text: b2Docs[1].contentText },
        { id: 'b2-micro', type: 'exit_ticket', title: b2Docs[2].title, key_index: 5, content_text: b2Docs[2].contentText },
      ],
      getBlockWorkbook: async () => null,
    });
    expect(
      missingMixedAudit.errors.some((e) => e.code === 'S7_MISSING_PERSISTED_MATERIAL')
    ).toBe(true);
  });
});
