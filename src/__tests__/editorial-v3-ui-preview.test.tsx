/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Planning } from '@/types/planning';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import WorkbookPreviewModal, {
  countSessionsWithAplicacionResuelta,
  isWorkbookContractV3,
  isWorkbookFullyV3,
} from '@/components/planeacion/WorkbookPreviewModal';
import PlanningTabDocumento from '@/components/planeacion/tabs/PlanningTabDocumento';

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), {
    loading: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

vi.mock('@/hooks/useEditorialBook', () => ({
  useEditorialBook: () => ({
    status: 'idle',
    downloadUrl: null,
    pageCount: null,
    spineWidthMm: null,
    errorMessage: null,
    isPremiumRequired: false,
    pollAttempts: 0,
    generateBook: vi.fn().mockResolvedValue(true),
    pollBookStatus: vi.fn(),
    hydrateStatus: vi.fn(),
    reset: vi.fn(),
  }),
}));

vi.mock('@/hooks/useBlockMaterialReviews', () => ({
  useBlockMaterialReviews: () => ({}),
  summarizeMaterialReviewStatus: () => ({ status: 'ok', label: 'Listo' }),
}));

vi.mock('@/components/planeacion/PlanningDownloadsHub', () => ({
  default: () => <div data-testid="mock-downloads-hub" />,
}));

vi.mock('@/components/planeacion/DUAAdjustmentsCard', () => ({
  default: () => <div data-testid="mock-dua-card" />,
}));

const SECRET_TEACHER_SOLUTION = 'SOLUCION_EXCLUSIVA_DOCENTE_UI_7744';

function makeWorkbook(contract: 'v2' | 'v3', blockIndex = 0): ActiveWorkTextbook {
  const adapter = getDisciplinaryAdapter('Cultura Digital I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as {
    sessionPlans: SessionPlan[];
  };
  const session = parsed.sessionPlans[0]!;
  if (session.practica?.[0]) {
    session.practica[0] = {
      ...session.practica[0],
      solucion: [`${SECRET_TEACHER_SOLUTION} paso 1`, 'Paso 2', 'Paso 3'],
    };
  }
  if (contract === 'v2') {
    delete session.contractVersion;
    delete session.aplicacionResuelta;
  }

  return {
    id: `wb-ui-${contract}-${blockIndex}`,
    planningId: 'pl-ui-473',
    blockIndex,
    blockName: `Bloque ${blockIndex + 1}`,
    version: 1,
    ...(contract === 'v3' ? { contractVersion: 'v3' as const } : {}),
    subsystem: 'bge',
    targetPages: 50,
    totalPages: 50,
    totalWords: 1250,
    generatedAt: '2026-12-01T20:00:00.000Z',
    qualityScore: 94,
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
      paecProjectName: 'Seguridad digital escolar',
    },
    tableOfContents: [],
    missions: [
      {
        missionIndex: 1,
        title: 'Misión 1: Higiene Digital',
        coveredSessions: [1],
        sessionTopic: 'Tema 1',
        sessionFocus: 'Foco 1',
        phenomenonHook: { story: 'Historia', detonatingQuestion: 'Pregunta' },
        conceptZero: { physicalAnalogy: 'Analogía', coreExplanation: 'Explicación' },
        iDoSection: { stepByStepDemo: 'Demo' },
        weDoSection: { guidedPractice: 'Práctica', workbookElements: [] },
        youDoSection: { autonomousChallenge: 'Reto', workbookElements: [] },
        troubleshooting: [],
        formativeCheckpoint: { question: 'Pregunta', reflectionPrompts: [], criteriaChecklist: [] },
        sessionPlans: [session],
        wordCount: 1250,
      },
    ],
    projectSection: {
      artifactName: 'Manual de seguridad',
      communityUtility: 'Protege cuentas del plantel.',
      phases: [
        {
          phaseNum: 1,
          title: 'Fase 1',
          allocatedHours: 2,
          deliverables: ['Bitácora'],
          instructions: 'Ejecuta el diagnóstico en laboratorio.',
        },
      ],
      technicalSpecs: ['Sin claves por defecto'],
      acceptanceCriteria: ['100% revisado'],
    },
    evaluationSection: {
      source: 'generated_fresh',
      rubric: [],
      checklist: [],
      criticalThinkingQuiz: [],
      metacognitiveReflection: { prompts: ['¿Qué aprendiste?'] },
    },
  };
}

const SAMPLE_PLANNING: Planning = {
  id: 'pl-ui-473',
  teacherId: 'teacher-1',
  uacName: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculumName: 'MCCEMS',
  paecContext: 'Seguridad digital escolar',
  extractedData: null,
  contentJson: {
    sectionI: {
      teacherName: 'Mtro. Prueba',
      uacName: 'Cultura Digital I',
      semester: 1,
      groups: '1A',
      totalHours: 54,
      subsystem: 'BGE',
      component: 'fundamental',
    },
    sectionII: {
      purpose: 'Desarrollar ciudadanía digital responsable.',
      learningOutcomes: ['Bloque 1', 'Bloque 2'],
      paecConnection: 'Seguridad digital comunitaria',
      activities: [
        { name: 'Actividad 1', corte: 'Corte 1', hours: 18 },
        { name: 'Actividad 2', corte: 'Corte 2', hours: 18 },
      ],
    },
  } as unknown as Planning['contentJson'],
  status: 'generated',
  createdAt: new Date('2026-12-01T20:00:00.000Z'),
  updatedAt: new Date('2026-12-01T20:00:00.000Z'),
};

describe('PR 4.7.3 — Preview de Libro (Caso Aplicado Resuelto full-width) y UX actualización v2 -> v3', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('WorkbookPreviewModal renderiza Caso Aplicado Resuelto en v3 y jamás expone practica[].solucion', () => {
    const v3Wb = makeWorkbook('v3', 0);
    expect(isWorkbookContractV3(v3Wb)).toBe(true);

    render(
      <WorkbookPreviewModal
        isOpen={true}
        onClose={vi.fn()}
        workbook={v3Wb}
        blockNumber={1}
        uacName="Cultura Digital I"
      />,
    );

    expect(screen.getByTestId('preview-contract-badge').textContent).toContain('Calidad Editorial v3');
    const card = screen.getByTestId('preview-caso-aplicado-resuelto');
    expect(card.textContent).toContain('Caso Aplicado Resuelto');
    expect(card.textContent).toContain('Paso 1:');
    expect(card.textContent).toContain('Paso 2:');
    expect(card.textContent).toContain('Paso 3:');
    expect(card.textContent).toContain('Resultado:');
    expect(card.textContent).toContain('Verificación:');
    expect(document.body.textContent).not.toContain(SECRET_TEACHER_SOLUTION);
  });

  it('PlanningTabDocumento muestra aviso y botón "Actualizar a v3" en bloques v2, insignia "Calidad v3" en v3 y abre vista previa', () => {
    const v2Wb = makeWorkbook('v2', 0);
    const v3Wb = makeWorkbook('v3', 1);
    const handleGenerateWorkbook = vi.fn().mockResolvedValue(undefined);

    render(
      <PlanningTabDocumento
        planning={SAMPLE_PLANNING}
        generatedWorkbookCount={2}
        totalWorkbookBlocks={2}
        semestralReady={true}
        handleGenerateWorkbook={handleGenerateWorkbook}
        blockWorkbooks={{
          0: { loaded: true, generating: false, workbook: v2Wb, version: 1, progress: null, error: null },
          1: { loaded: true, generating: false, workbook: v3Wb, version: 2, progress: null, error: null },
        }}
      />,
    );

    // Bloque 0 (v2): muestra insignia v2 + banner + botón Actualizar a v3
    expect(screen.getByTestId('block-contract-badge-0').textContent).toBe('Versión v2');
    expect(screen.getByTestId('banner-upgrade-v3-block-0')).toBeTruthy();
    fireEvent.click(screen.getByTestId('btn-upgrade-v3-block-0'));
    expect(handleGenerateWorkbook).toHaveBeenCalledWith(0);

    // Bloque 1 (v3): muestra insignia Calidad v3 y NO muestra banner de actualización v2
    expect(screen.getByTestId('block-contract-badge-1').textContent).toBe('Calidad v3');
    expect(screen.queryByTestId('banner-upgrade-v3-block-1')).toBeNull();

    // Banner semestral refleja 1 bloque pendiente de actualizar a v3
    expect(screen.getByTestId('semestral-contract-badge').textContent).toContain('1 bloque por actualizar a v3');

    // Clic en "Vista Previa" del bloque 1 (v3) abre modal con Caso Aplicado Resuelto
    fireEvent.click(screen.getByTestId('btn-preview-workbook-block-1'));
    expect(screen.getByTestId('workbook-preview-modal')).toBeTruthy();
    expect(screen.getByTestId('preview-caso-aplicado-resuelto')).toBeTruthy();
  });

  it('P2 UI estricto: un bloque mixto (1 sesión v3 + 1 sesión v2) JAMÁS recibe insignia Calidad v3 y muestra guía de actualización', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const s1V3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    const s2V2 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 2)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    delete s2V2.contractVersion;
    delete s2V2.aplicacionResuelta;

    const mixedWb: ActiveWorkTextbook = {
      ...makeWorkbook('v3', 0),
      id: 'wb-ui-mixed-0',
      contractVersion: 'v3',
      missions: [
        {
          ...makeWorkbook('v3', 0).missions[0]!,
          coveredSessions: [1, 2],
          sessionPlans: [s1V3, s2V2],
        },
      ],
    };

    expect(isWorkbookFullyV3(mixedWb)).toBe(false);
    expect(isWorkbookContractV3(mixedWb)).toBe(false);
    expect(countSessionsWithAplicacionResuelta(mixedWb)).toEqual({
      total: 2,
      withAplicacionResuelta: 1,
    });

    const onUpgrade = vi.fn();
    render(
      <WorkbookPreviewModal
        isOpen={true}
        onClose={vi.fn()}
        workbook={mixedWb}
        blockNumber={1}
        uacName="Cultura Digital I"
        onRequestUpgradeToV3={onUpgrade}
      />,
    );
    const modalBadge = screen.getByTestId('preview-contract-badge').textContent || '';
    expect(modalBadge).not.toContain('Calidad Editorial v3');
    expect(modalBadge).toContain('Mixto v2/v3');
    expect(modalBadge).toContain('1/2');
    expect(screen.getByTestId('preview-btn-upgrade-v3')).toBeTruthy();

    cleanup();

    const handleGenerateWorkbook = vi.fn().mockResolvedValue(undefined);
    render(
      <PlanningTabDocumento
        planning={SAMPLE_PLANNING}
        generatedWorkbookCount={1}
        totalWorkbookBlocks={1}
        semestralReady={true}
        handleGenerateWorkbook={handleGenerateWorkbook}
        blockWorkbooks={{
          0: { loaded: true, generating: false, workbook: mixedWb, version: 1, progress: null, error: null },
        }}
      />,
    );
    const cardBadge = screen.getByTestId('block-contract-badge-0').textContent || '';
    expect(cardBadge).not.toBe('Calidad v3');
    expect(cardBadge).toContain('Mixto v2/v3');
    expect(screen.getByTestId('banner-upgrade-v3-block-0')).toBeTruthy();
    expect(screen.getByTestId('semestral-contract-badge').textContent).toContain('1 bloque por actualizar a v3');
  });
});
