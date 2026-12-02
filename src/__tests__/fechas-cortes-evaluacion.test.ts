import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FECHAS_CORTES,
  DEFAULT_PERIOD_SEMESTRE_A,
  DEFAULT_PERIOD_SEMESTRE_B,
  FECHAS_CORTES_SEMESTRE_A,
  FECHAS_CORTES_SEMESTRE_B,
  resolveCicloSemestre,
  getDefaultFechasCortes,
  getDefaultApplicationPeriod,
  reconcileFechasCortesForSemester,
  reconcileApplicationPeriodForSemester,
  resolveFechasCortes,
  buildFechasCortesPromptBlock,
} from '@/lib/fechas-cortes';
import { buildUserPrompt } from '@/lib/prompts/build-prompt';
import type { ExtractedPdfData, TeacherContext } from '@/types/planning';

const extractedData: ExtractedPdfData = {
  uacName: 'Dibujo Técnico I',
  learningOutcome: 'Representar objetos mediante proyecciones normalizadas.',
  totalHours: 54,
  activities: [],
  evidences: [],
  parseConfidence: 'high',
};

function makeContext(
  fechasCortes?: TeacherContext['fechasCortes'],
  applicationPeriod?: string
): TeacherContext {
  return {
    teacherName: 'Docente de Prueba',
    schoolName: 'Héroes de la Patria',
    cct: '21EBH0200X',
    municipality: 'Venustiano Carranza',
    state: 'Puebla',
    region: 'CORDE',
    subsystem: 'bge',
    groupInfo: '5°A',
    applicationPeriod,
    paecProblem: 'Manejo inadecuado de residuos en la comunidad.',
    studentContext: 'Estudiantes de bachillerato.',
    fechasCortes,
  };
}

describe('Fechas oficiales de cortes de evaluación (Plan Anual 2026-2027)', () => {
  it('mantiene los defaults oficiales 2026-2027 de Semestre A y Semestre B', () => {
    expect(DEFAULT_FECHAS_CORTES).toEqual(FECHAS_CORTES_SEMESTRE_A);
    expect(FECHAS_CORTES_SEMESTRE_A).toEqual({
      corte1: 'Del 12 al 16 de octubre de 2026',
      corte2: 'Del 23 al 27 de noviembre de 2026',
      corte3: 'Del 25 al 29 de enero de 2027',
    });
    expect(FECHAS_CORTES_SEMESTRE_B).toEqual({
      corte1: 'Del 5 al 9 de abril de 2027',
      corte2: 'Del 17 al 21 de mayo de 2027',
      corte3: 'Del 28 de junio al 2 de julio de 2027',
    });
    expect(DEFAULT_PERIOD_SEMESTRE_A).toBe('Agosto 2026 – Enero 2027');
    expect(DEFAULT_PERIOD_SEMESTRE_B).toBe('Febrero 2027 – Julio 2027');
  });

  it('detecta Semestre A (1°, 3°, 5°) y Semestre B (2°, 4°, 6°) desde número, texto o período', () => {
    for (const semA of [1, 3, 5, '1°', '3er semestre', '5.°']) {
      expect(resolveCicloSemestre(semA)).toBe('A');
      expect(getDefaultFechasCortes(semA)).toEqual(FECHAS_CORTES_SEMESTRE_A);
      expect(getDefaultApplicationPeriod(semA)).toBe(DEFAULT_PERIOD_SEMESTRE_A);
    }

    for (const semB of [2, 4, 6, '2°', '4to semestre', '6.°']) {
      expect(resolveCicloSemestre(semB)).toBe('B');
      expect(getDefaultFechasCortes(semB)).toEqual(FECHAS_CORTES_SEMESTRE_B);
      expect(getDefaultApplicationPeriod(semB)).toBe(DEFAULT_PERIOD_SEMESTRE_B);
    }

    expect(resolveCicloSemestre({ applicationPeriod: 'Febrero 2027 - Julio 2027' })).toBe('B');
    expect(resolveCicloSemestre({ applicationPeriod: 'Agosto 2026 - Enero 2027' })).toBe('A');
    // El semestre explícito tiene precedencia sobre un período arrastrado del ciclo opuesto
    expect(
      resolveCicloSemestre({ semester: 4, applicationPeriod: 'Agosto 2026 – Enero 2027' })
    ).toBe('B');
  });

  it('rellena huecos vacíos con el default y respeta los overrides', () => {
    const fechas = resolveFechasCortes({
      corte1: '  1 al 5 de octubre de 2026  ',
      corte2: '',
      corte3: undefined,
    });
    expect(fechas.corte1).toBe('1 al 5 de octubre de 2026');
    expect(fechas.corte2).toBe(DEFAULT_FECHAS_CORTES.corte2);
    expect(fechas.corte3).toBe(DEFAULT_FECHAS_CORTES.corte3);

    const fechasB = resolveFechasCortes(
      { corte1: '  6 al 10 de abril de 2027  ', corte2: '', corte3: undefined },
      { semester: 4 }
    );
    expect(fechasB.corte1).toBe('6 al 10 de abril de 2027');
    expect(fechasB.corte2).toBe(FECHAS_CORTES_SEMESTRE_B.corte2);
    expect(fechasB.corte3).toBe(FECHAS_CORTES_SEMESTRE_B.corte3);
  });

  it('reconcilia fechas heredadas del ciclo opuesto sin sobreescribir fechas personalizadas', () => {
    // Fechas default de Semestre A en una UAC de 4° semestre → corrige a Semestre B
    expect(reconcileFechasCortesForSemester(FECHAS_CORTES_SEMESTRE_A, { semester: 4 })).toEqual(
      FECHAS_CORTES_SEMESTRE_B
    );
    // Fechas default de Semestre B en una UAC de 3° semestre → corrige a Semestre A
    expect(reconcileFechasCortesForSemester(FECHAS_CORTES_SEMESTRE_B, { semester: 3 })).toEqual(
      FECHAS_CORTES_SEMESTRE_A
    );
    // Fechas personalizadas del docente en 2° semestre → se preservan
    const customB = {
      corte1: 'Del 7 al 11 de abril de 2027',
      corte2: 'Del 19 al 23 de mayo de 2027',
      corte3: 'Del 30 de junio al 4 de julio de 2027',
    };
    expect(reconcileFechasCortesForSemester(customB, { semester: 2 })).toEqual(customB);
  });

  it('reconcilia el período de aplicación según el semestre sin borrar períodos personalizados', () => {
    expect(reconcileApplicationPeriodForSemester('', { semester: 2 })).toBe(
      DEFAULT_PERIOD_SEMESTRE_B
    );
    expect(reconcileApplicationPeriodForSemester('', { semester: 1 })).toBe(
      DEFAULT_PERIOD_SEMESTRE_A
    );
    expect(
      reconcileApplicationPeriodForSemester('Agosto 2026 – Enero 2027', { semester: 4 })
    ).toBe(DEFAULT_PERIOD_SEMESTRE_B);
    expect(
      reconcileApplicationPeriodForSemester('Febrero 2027 - Julio 2027', { semester: 5 })
    ).toBe(DEFAULT_PERIOD_SEMESTRE_A);
    expect(
      reconcileApplicationPeriodForSemester('Febrero - Junio 2027 (Especial)', { semester: 4 })
    ).toBe('Febrero - Junio 2027 (Especial)');
  });

  it('genera el bloque de prompt con las tres fechas', () => {
    const block = buildFechasCortesPromptBlock({
      corte1: 'A',
      corte2: 'B',
      corte3: 'C',
    });
    expect(block).toContain('Corte 1: A');
    expect(block).toContain('Corte 2: B');
    expect(block).toContain('Corte 3: C');

    const blockSemB = buildFechasCortesPromptBlock(null, { semester: 6 });
    expect(blockSemB).toContain(`Corte 1: ${FECHAS_CORTES_SEMESTRE_B.corte1}`);
    expect(blockSemB).toContain(`Corte 2: ${FECHAS_CORTES_SEMESTRE_B.corte2}`);
    expect(blockSemB).toContain(`Corte 3: ${FECHAS_CORTES_SEMESTRE_B.corte3}`);
  });

  it('inyecta las fechas por defecto de Semestre A en el prompt para 1°, 3° y 5° semestre', () => {
    for (const sem of [1, 3, 5]) {
      const prompt = buildUserPrompt(extractedData, makeContext(), sem, 'fundamental');
      expect(prompt).toContain(`Período de aplicación: ${DEFAULT_PERIOD_SEMESTRE_A}`);
      expect(prompt).toContain(`Corte 1: ${FECHAS_CORTES_SEMESTRE_A.corte1}`);
      expect(prompt).toContain(`Corte 2: ${FECHAS_CORTES_SEMESTRE_A.corte2}`);
      expect(prompt).toContain(`Corte 3: ${FECHAS_CORTES_SEMESTRE_A.corte3}`);
    }
  });

  it('inyecta las fechas por defecto de Semestre B en el prompt para 2°, 4° y 6° semestre (incluso si llegan defaults heredados de Semestre A)', () => {
    for (const sem of [2, 4, 6]) {
      const prompt = buildUserPrompt(
        extractedData,
        makeContext(FECHAS_CORTES_SEMESTRE_A, DEFAULT_PERIOD_SEMESTRE_A),
        sem,
        'fundamental'
      );
      expect(prompt).toContain(`Período de aplicación: ${DEFAULT_PERIOD_SEMESTRE_B}`);
      expect(prompt).toContain(`Corte 1: ${FECHAS_CORTES_SEMESTRE_B.corte1}`);
      expect(prompt).toContain(`Corte 2: ${FECHAS_CORTES_SEMESTRE_B.corte2}`);
      expect(prompt).toContain(`Corte 3: ${FECHAS_CORTES_SEMESTRE_B.corte3}`);
    }
  });

  it('respeta fechas personalizadas por el docente en el prompt', () => {
    const prompt = buildUserPrompt(
      extractedData,
      makeContext({
        corte1: 'Del 5 al 9 de octubre de 2026',
        corte2: 'Del 16 al 20 de noviembre de 2026',
        corte3: 'Del 18 al 22 de enero de 2027',
      }),
      5,
      'fundamental'
    );
    expect(prompt).toContain('Corte 1: Del 5 al 9 de octubre de 2026');
    expect(prompt).toContain('Corte 2: Del 16 al 20 de noviembre de 2026');
    expect(prompt).toContain('Corte 3: Del 18 al 22 de enero de 2027');
  });
});
