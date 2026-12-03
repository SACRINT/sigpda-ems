import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';
import type { Planning } from '@/types/planning';

const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetBlockWorkbook = vi.fn();
const mockGetAllBlockWorkbooks = vi.fn();
const mockRenderWorkbookToPdf = vi.fn();
const mockRenderWorkbookToDocx = vi.fn();

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getBlockWorkbook: (...args: unknown[]) => mockGetBlockWorkbook(...args),
  getAllBlockWorkbooks: (...args: unknown[]) => mockGetAllBlockWorkbooks(...args),
  getPlanningExtras: vi.fn().mockResolvedValue([]),
  getPlanningExtrasByBlock: vi.fn().mockResolvedValue([]),
  getPlanningExtrasByIds: vi.fn().mockResolvedValue([]),
  getLatestGenerationJob: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/platform/usage-quota-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/usage-quota-guard')>();
  return {
    ...actual,
    acquireEditorialConcurrencyLock: vi.fn().mockResolvedValue({ acquired: true, lockId: 'lock-test' }),
    enforceUsageQuota: vi.fn().mockResolvedValue({ allowed: true, used: 1, limit: 100 }),
    releaseEditorialConcurrencyLock: vi.fn().mockResolvedValue(undefined),
    releaseEditorialLockOnAbort: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@/lib/pdf-workbook-renderer', () => ({
  renderWorkbookToPdf: (...args: unknown[]) => mockRenderWorkbookToPdf(...args),
}));

vi.mock('@/lib/docx-workbook-renderer', () => ({
  renderWorkbookToDocx: (...args: unknown[]) => mockRenderWorkbookToDocx(...args),
}));

vi.mock('@/lib/editorial/rollout-policy', () => ({
  evaluateEditorialRollout: vi.fn(({ forceV2 }: { forceV2?: boolean }) => ({
    useV2: Boolean(forceV2),
    shadowMode: false,
    decision: forceV2 ? 'force_v2' : 'flag_off',
  })),
}));

import { V3ExportBlockedError } from '@/lib/editorial/compose-student-sessions';
import { compileUnifiedEditorialPdf } from '@/lib/editorial/unified-editorial-compiler';
import { compileUnifiedEditorialDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { GET as getPdfBloque } from '@/app/api/pdf/libro-bloque/[id]/route';
import { GET as getDocxBloque } from '@/app/api/docx/libro-bloque/[id]/route';
import { GET as getPdfSemestral } from '@/app/api/pdf/libro-semestral/[id]/route';
import { GET as getDocxSemestral } from '@/app/api/docx/libro-semestral/[id]/route';
import { GET as getBulkPdf } from '@/app/api/pdf/extra/bulk/route';
import { GET as getBulkDocx } from '@/app/api/docx/extra/bulk/route';

function makeValidV2Session(sessionNumber = 1): SessionPlan {
  return {
    sessionNumber,
    objetivo: `Identificar hardware y software en el laboratorio escolar (sesión ${sessionNumber}).`,
    motivacion:
      'En el laboratorio de cómputo del plantel un equipo dejó de responder justo antes de entregar una práctica.',
    saberesPrevios: 'Ya reconoces componentes básicos de una computadora de escritorio.',
    contenido:
      'El hardware comprende los circuitos, memorias y periféricos tangibles del sistema. El software integra el sistema operativo y las aplicaciones que coordinan dichos recursos.',
    ejemploResuelto:
      'Planteamiento: Una computadora del laboratorio tarda 90 segundos en iniciar.\nPaso 1: Abre el monitor del sistema y mide que el disco duro está al 100 % mientras la CPU marca 15 %.\nPaso 2: Concluye que el cuello de botella está en el almacenamiento mecánico y propone migrar a SSD.',
    practica: [
      {
        enunciado:
          'Clasifica cinco componentes del laboratorio en hardware o software y explica su función principal.',
        pista: 'Distingue entre elementos físicos tangibles y programas ejecutables.',
      },
      {
        enunciado:
          'Analiza un equipo con 4 GB de RAM al 95 % de uso y determina qué recurso limita el rendimiento.',
        pista: 'Compara el porcentaje de uso de memoria frente al procesador.',
      },
    ],
    aplicacion:
      'Elabora el inventario de una estación del laboratorio clasificando hardware, sistema operativo y aplicaciones.',
    autoevaluacion: [
      '¿Puedo distinguir hardware de software en un diagnóstico real?',
      '¿Identifico cuándo un fallo proviene de un componente físico o lógico?',
    ],
    recursos: [
      {
        titulo: 'Arquitectura de computadoras en Khan Academy',
        url: 'https://es.khanacademy.org/computing/computers-and-internet',
        tipo: 'lectura',
      },
    ],
    productoIntegrador: 'Inventario clasificado de una estación escolar.',
  };
}

function makeWorkbook(params: {
  blockIndex?: number;
  contractVersion?: 'v2' | 'v3';
  sessionPlans: SessionPlan[];
  projectPhases?: ActiveWorkTextbook['projectSection']['phases'];
}): ActiveWorkTextbook {
  const blockIndex = params.blockIndex ?? 0;
  return {
    id: `wb-${blockIndex}`,
    planningId: 'pl-export-test',
    blockIndex,
    blockName: `Bloque ${blockIndex + 1}`,
    version: 1,
    ...(params.contractVersion ? { contractVersion: params.contractVersion } : {}),
    subsystem: 'bge',
    targetPages: 45,
    totalPages: 45,
    totalWords: 20500,
    generatedAt: '2026-12-01T18:00:00.000Z',
    qualityScore: 92,
    qualityWarning: false,
    coverData: {
      title: 'Libro de Texto',
      subtitle: 'Cultura Digital I',
      subjectName: 'Cultura Digital I',
      semester: 1,
      blockNumber: blockIndex + 1,
      teacherName: 'Mtro. Prueba',
      schoolName: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
      paecProjectName: 'Seguridad digital comunitaria',
    },
    tableOfContents: [],
    missions: [
      {
        missionIndex: 1,
        title: 'Misión 1: Diagnóstico digital',
        coveredSessions: params.sessionPlans.map((s) => s.sessionNumber),
        sessionTopic: 'Hardware y software',
        sessionFocus: 'Diagnóstico',
        phenomenonHook: { story: 'Historia escolar real', detonatingQuestion: '¿Cómo diagnosticar?' },
        conceptZero: { physicalAnalogy: 'Analogía real', coreExplanation: 'Explicación real' },
        iDoSection: { stepByStepDemo: 'Demostración paso a paso' },
        weDoSection: { guidedPractice: 'Práctica guiada', workbookElements: [] },
        youDoSection: { autonomousChallenge: 'Reto autónomo', workbookElements: [] },
        troubleshooting: [],
        formativeCheckpoint: { question: '¿Qué aprendiste?', reflectionPrompts: [], criteriaChecklist: [] },
        sessionPlans: params.sessionPlans,
        wordCount: 5000,
      },
    ],
    projectSection: {
      artifactName: 'Manual de seguridad escolar',
      communityUtility: 'Protege las cuentas estudiantiles del laboratorio de cómputo.',
      phases: params.projectPhases ?? [
        {
          phaseNum: 1,
          title: 'Fase 1: Diagnóstico',
          allocatedHours: 2,
          deliverables: ['Bitácora de auditoría'],
          instructions: 'Revisa las estaciones del laboratorio y documenta permisos y cuentas.',
        },
      ],
      technicalSpecs: ['Sin contraseñas por defecto'],
      acceptanceCriteria: ['100% de cuentas verificadas'],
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

const samplePlanning: Planning = {
  id: 'pl-export-test',
  teacherId: 'teacher-1',
  uacName: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculumName: 'MCCEMS',
  paecContext: 'Seguridad digital escolar',
  extractedData: null,
  contentJson: null,
  status: 'generated',
  createdAt: new Date('2026-12-01T18:00:00.000Z'),
  updatedAt: new Date('2026-12-01T18:00:00.000Z'),
};

const rawPlanningRow = {
  id: 'pl-export-test',
  teacher_id: 'teacher-1',
  uac_name: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculum_name: 'MCCEMS',
  paec_context: 'Seguridad digital escolar',
  extracted_data: null,
  content_json: null,
  metodologia_activa: null,
  status: 'completed',
  created_at: '2026-12-01T18:00:00.000Z',
  updated_at: '2026-12-01T18:00:00.000Z',
};

describe('PR 4.7.1 — Fail-closed V3ExportBlockedError en compiladores unificados y rutas libro-bloque / libro-semestral', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({
      id: 'teacher-1',
      email: 'docente@puebla.edu.mx',
      school_name: 'Bachillerato Oficial Puebla',
      cct: '21EBH0001X',
    });
    mockGetPlanningById.mockResolvedValue(rawPlanningRow);
    mockRenderWorkbookToPdf.mockResolvedValue(Buffer.from('%PDF-legacy-mock'));
    mockRenderWorkbookToDocx.mockResolvedValue(Buffer.from('PK-docx-legacy-mock'));
  });

  it('compileUnifiedEditorialPdf bloquea workbook v3 inválido con V3ExportBlockedError incluso cuando rollout.useV2 es false (sin fallback legado)', async () => {
    const brokenV3 = makeWorkbook({
      contractVersion: 'v3',
      sessionPlans: [makeValidV2Session(1)], // falta aplicacionResuelta en v3
    });

    await expect(
      compileUnifiedEditorialPdf({
        planningId: 'pl-export-test',
        planning: samplePlanning,
        blockIndex: 0,
        workbooksMap: { block_0: { current: brokenV3 } },
        fallbackWorkbook: brokenV3,
        forceV2: false, // rollout.useV2 = false
      })
    ).rejects.toThrow(V3ExportBlockedError);

    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
  });

  it('compileUnifiedEditorialPdf infiere v3 desde aplicacionResuelta sin contractVersion y bloquea fail-closed', async () => {
    const inferredV3Broken = makeWorkbook({
      // Sin contractVersion en el workbook ni en el plan, pero con aplicacionResuelta inválida
      sessionPlans: [
        {
          ...makeValidV2Session(1),
          aplicacionResuelta: {
            planteamiento: 'Corto.',
            pasos: ['Paso uno largo', 'Solo dos pasos'],
            resultado: 'Resultado',
            verificacion: 'Verificación',
          },
        },
      ],
    });

    await expect(
      compileUnifiedEditorialPdf({
        planningId: 'pl-export-test',
        planning: samplePlanning,
        blockIndex: 0,
        workbooksMap: { block_0: { current: inferredV3Broken } },
        fallbackWorkbook: inferredV3Broken,
        forceV2: false,
      })
    ).rejects.toThrow(V3ExportBlockedError);

    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
  });

  it('compileUnifiedEditorialDocx bloquea workbook v3 inválido (aplicacionResuelta o fase sin instructions) sin fallback a renderWorkbookToDocx', async () => {
    const brokenPhaseV3 = makeWorkbook({
      contractVersion: 'v3',
      sessionPlans: [makeValidV2Session(1)],
      projectPhases: [
        {
          phaseNum: 1,
          title: 'Fase rota',
          allocatedHours: 2,
          deliverables: ['Bitácora'],
          instructions: '',
        },
      ],
    });

    await expect(
      compileUnifiedEditorialDocx({
        planningId: 'pl-export-test',
        planning: samplePlanning,
        blockIndex: 0,
        workbooksMap: { block_0: { current: brokenPhaseV3 } },
        fallbackWorkbook: brokenPhaseV3,
      })
    ).rejects.toThrow(V3ExportBlockedError);

    expect(mockRenderWorkbookToDocx).not.toHaveBeenCalled();
  });

  it('las 4 rutas HTTP (libro-bloque PDF/DOCX y libro-semestral PDF/DOCX) devuelven 422 V3_QUALITY_INCOMPLETE y nunca 200 legado', async () => {
    const brokenV3 = makeWorkbook({
      blockIndex: 0,
      contractVersion: 'v3',
      sessionPlans: [makeValidV2Session(1)],
    });
    const validV2Block = makeWorkbook({
      blockIndex: 1,
      sessionPlans: [makeValidV2Session(1)],
    });

    mockGetBlockWorkbook.mockResolvedValue(brokenV3);
    mockGetAllBlockWorkbooks.mockResolvedValue({
      block_0: { current: brokenV3 },
      block_1: { current: validV2Block },
    });

    // 1) /api/pdf/libro-bloque/[id]
    const pdfBloqueRes = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-export-test?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-export-test' }) }
    );
    expect(pdfBloqueRes.status).toBe(422);
    const pdfBloqueBody = await pdfBloqueRes.json();
    expect(pdfBloqueBody.code).toBe('V3_QUALITY_INCOMPLETE');
    expect(pdfBloqueBody.dropped.length).toBeGreaterThan(0);

    // 2) /api/docx/libro-bloque/[id]
    const docxBloqueRes = await getDocxBloque(
      new NextRequest('http://localhost/api/docx/libro-bloque/pl-export-test?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-export-test' }) }
    );
    expect(docxBloqueRes.status).toBe(422);
    const docxBloqueBody = await docxBloqueRes.json();
    expect(docxBloqueBody.code).toBe('V3_QUALITY_INCOMPLETE');
    expect(docxBloqueBody.dropped.length).toBeGreaterThan(0);

    // 3) /api/pdf/libro-semestral/[id]
    const pdfSemRes = await getPdfSemestral(
      new NextRequest('http://localhost/api/pdf/libro-semestral/pl-export-test'),
      { params: Promise.resolve({ id: 'pl-export-test' }) }
    );
    expect(pdfSemRes.status).toBe(422);
    const pdfSemBody = await pdfSemRes.json();
    expect(pdfSemBody.code).toBe('V3_QUALITY_INCOMPLETE');

    // 4) /api/docx/libro-semestral/[id]
    const docxSemRes = await getDocxSemestral(
      new NextRequest('http://localhost/api/docx/libro-semestral/pl-export-test'),
      { params: Promise.resolve({ id: 'pl-export-test' }) }
    );
    expect(docxSemRes.status).toBe(422);
    const docxSemBody = await docxSemRes.json();
    expect(docxSemBody.code).toBe('V3_QUALITY_INCOMPLETE');

    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
    expect(mockRenderWorkbookToDocx).not.toHaveBeenCalled();
  });

  it('compatibilidad v2 preservada: libro-bloque PDF devuelve 200 con legado cuando rollout.useV2 es false en un libro v2 puro', async () => {
    const pureV2 = makeWorkbook({
      blockIndex: 0,
      sessionPlans: [makeValidV2Session(1)],
    });
    mockGetBlockWorkbook.mockResolvedValue(pureV2);

    const res = await getPdfBloque(
      new NextRequest('http://localhost/api/pdf/libro-bloque/pl-export-test?blockIndex=0'),
      { params: Promise.resolve({ id: 'pl-export-test' }) }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Editorial-Engine')).toBe('jspdf_legacy');
    expect(mockRenderWorkbookToPdf).toHaveBeenCalledTimes(1);
  });

  it('rutas bulk ZIP (/api/pdf/extra/bulk y /api/docx/extra/bulk) devuelven 422 V3_QUALITY_INCOMPLETE ante libro v3 inválido y 200 en libro v2 válido', async () => {
    const brokenV3 = makeWorkbook({
      blockIndex: 0,
      contractVersion: 'v3',
      sessionPlans: [makeValidV2Session(1)], // falta aplicacionResuelta
    });
    const pureV2 = makeWorkbook({
      blockIndex: 0,
      sessionPlans: [makeValidV2Session(1)],
    });

    // 1) Caso v3 inválido -> 422 abort en ambos endpoints bulk ZIP
    mockGetAllBlockWorkbooks.mockResolvedValue({
      block_0: { current: brokenV3 },
    });

    const bulkPdfV3Res = await getBulkPdf(
      new NextRequest('http://localhost/api/pdf/extra/bulk?planningId=pl-export-test&includeSemestral=1')
    );
    expect(bulkPdfV3Res.status).toBe(422);
    const bulkPdfV3Body = await bulkPdfV3Res.json();
    expect(bulkPdfV3Body.code).toBe('V3_QUALITY_INCOMPLETE');
    expect(bulkPdfV3Body.dropped.length).toBeGreaterThan(0);

    const bulkDocxV3Res = await getBulkDocx(
      new NextRequest('http://localhost/api/docx/extra/bulk?planningId=pl-export-test')
    );
    expect(bulkDocxV3Res.status).toBe(422);
    const bulkDocxV3Body = await bulkDocxV3Res.json();
    expect(bulkDocxV3Body.code).toBe('V3_QUALITY_INCOMPLETE');
    expect(bulkDocxV3Body.dropped.length).toBeGreaterThan(0);

    expect(mockRenderWorkbookToPdf).not.toHaveBeenCalled();
    expect(mockRenderWorkbookToDocx).not.toHaveBeenCalled();

    // 2) Caso v2 válido -> 200 ZIP en ambos endpoints bulk
    mockGetAllBlockWorkbooks.mockResolvedValue({
      block_0: { current: pureV2 },
    });

    const bulkPdfV2Res = await getBulkPdf(
      new NextRequest('http://localhost/api/pdf/extra/bulk?planningId=pl-export-test&includeSemestral=1')
    );
    expect(bulkPdfV2Res.status).toBe(200);
    expect(bulkPdfV2Res.headers.get('Content-Type')).toBe('application/zip');
    expect((await bulkPdfV2Res.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const bulkDocxV2Res = await getBulkDocx(
      new NextRequest('http://localhost/api/docx/extra/bulk?planningId=pl-export-test')
    );
    expect(bulkDocxV2Res.status).toBe(200);
    expect(bulkDocxV2Res.headers.get('Content-Type')).toBe('application/zip');
    expect((await bulkDocxV2Res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }, 30000);
});
