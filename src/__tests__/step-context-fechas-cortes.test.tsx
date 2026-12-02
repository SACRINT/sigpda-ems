// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import StepContext from '@/components/planeacion/StepContext';
import {
  DEFAULT_PERIOD_SEMESTRE_A,
  DEFAULT_PERIOD_SEMESTRE_B,
  FECHAS_CORTES_SEMESTRE_A,
  FECHAS_CORTES_SEMESTRE_B,
} from '@/lib/fechas-cortes';
import type { ExtractedPdfData, TeacherContext } from '@/types/planning';

const baseExtracted: ExtractedPdfData = {
  uacName: 'Pensamiento Matemático IV',
  learningOutcome: 'Modelar fenómenos mediante funciones trigonométricas.',
  totalHours: 54,
  activities: [],
  evidences: [],
  parseConfidence: 'high',
};

describe('StepContext — detección automática de fechas Semestre A y B', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({}),
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('precarga fechas oficiales y período del Semestre B para 2.°, 4.° y 6.° semestre', () => {
    for (const semester of [2, 4, 6]) {
      render(
        <StepContext
          extractedData={{ ...baseExtracted, uacName: `Asignatura Sem ${semester}` }}
          semester={semester}
          component="fundamental"
          onNext={vi.fn()}
          onBack={vi.fn()}
        />
      );

      expect(screen.getByTestId('ciclo-semestre-badge').textContent).toContain('Semestre B');
      expect((screen.getByLabelText('Fechas del Corte 1') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_B.corte1
      );
      expect((screen.getByLabelText('Fechas del Corte 2') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_B.corte2
      );
      expect((screen.getByLabelText('Fechas del Corte 3') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_B.corte3
      );
      expect(
        (screen.getByPlaceholderText(`Ej: ${DEFAULT_PERIOD_SEMESTRE_B}`) as HTMLInputElement).value
      ).toBe(DEFAULT_PERIOD_SEMESTRE_B);

      cleanup();
    }
  });

  it('precarga fechas oficiales y período del Semestre A para 1.°, 3.° y 5.° semestre', () => {
    for (const semester of [1, 3, 5]) {
      render(
        <StepContext
          extractedData={{ ...baseExtracted, uacName: `Asignatura Sem ${semester}` }}
          semester={semester}
          component="fundamental"
          onNext={vi.fn()}
          onBack={vi.fn()}
        />
      );

      expect(screen.getByTestId('ciclo-semestre-badge').textContent).toContain('Semestre A');
      expect((screen.getByLabelText('Fechas del Corte 1') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_A.corte1
      );
      expect((screen.getByLabelText('Fechas del Corte 2') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_A.corte2
      );
      expect((screen.getByLabelText('Fechas del Corte 3') as HTMLInputElement).value).toBe(
        FECHAS_CORTES_SEMESTRE_A.corte3
      );
      expect(
        (screen.getByPlaceholderText(`Ej: ${DEFAULT_PERIOD_SEMESTRE_A}`) as HTMLInputElement).value
      ).toBe(DEFAULT_PERIOD_SEMESTRE_A);

      cleanup();
    }
  });

  it('reconcilia automáticamente fechas heredadas de Semestre A cuando se abre una UAC de 4.° semestre', () => {
    const staleSemAContext: TeacherContext = {
      teacherName: 'Docente Prueba',
      schoolName: 'BGE Prueba',
      cct: '21EBH0285D',
      municipality: 'Puebla',
      state: 'Puebla',
      region: 'CORDE',
      subsystem: 'bge',
      groupInfo: '4°A (25 estudiantes)',
      applicationPeriod: 'Febrero 2027 - Julio 2027',
      fechasCortes: { ...FECHAS_CORTES_SEMESTRE_A },
      paecProblem: 'Cuidado del agua',
      studentContext: 'Estudiantes de cuarto semestre',
    };

    render(
      <StepContext
        extractedData={baseExtracted}
        semester={4}
        component="fundamental"
        initialContext={staleSemAContext}
        onNext={vi.fn()}
        onBack={vi.fn()}
      />
    );

    expect((screen.getByLabelText('Fechas del Corte 1') as HTMLInputElement).value).toBe(
      FECHAS_CORTES_SEMESTRE_B.corte1
    );
    expect((screen.getByLabelText('Fechas del Corte 2') as HTMLInputElement).value).toBe(
      FECHAS_CORTES_SEMESTRE_B.corte2
    );
    expect((screen.getByLabelText('Fechas del Corte 3') as HTMLInputElement).value).toBe(
      FECHAS_CORTES_SEMESTRE_B.corte3
    );
  });

  it('permite restaurar fechas oficiales del Semestre B tras una edición manual', () => {
    render(
      <StepContext
        extractedData={baseExtracted}
        semester={6}
        component="fundamental"
        onNext={vi.fn()}
        onBack={vi.fn()}
      />
    );

    const corte1Input = screen.getByLabelText('Fechas del Corte 1') as HTMLInputElement;
    fireEvent.change(corte1Input, { target: { value: 'Del 7 al 11 de abril de 2027' } });
    expect(corte1Input.value).toBe('Del 7 al 11 de abril de 2027');

    fireEvent.click(screen.getByRole('button', { name: /Restaurar oficiales/i }));
    expect(corte1Input.value).toBe(FECHAS_CORTES_SEMESTRE_B.corte1);
  });
});
