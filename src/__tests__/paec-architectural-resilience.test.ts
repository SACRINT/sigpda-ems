/**
 * paec-architectural-resilience.test.ts
 *
 * Pruebas unitarias y de integración arquitectónica para todo el flujo PAEC (Pasos 1–7):
 * 1. Coerción robusta de semestres string ("2°", "Semestre 4", "6°") en ai-schemas.ts
 * 2. Paso 3 chunked: preservación de `component` desde `uniqueUacsList`, retry transitorio y reparación quirúrgica
 * 3. Paso 5 chunked (escenario real d7a33944): reanudación parcial 53/54 + reparación quirúrgica única
 * 4. Pasos 1, 3 y 5 single-shot vía POST /api/paec/[id]/generate-step: retry JSON + cobertura + componente
 * 5. Paso 7 chunked: anclaje greedy de UACs homónimas multi-semestre + reparación quirúrgica de omitidas
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const dbMocks = vi.hoisted(() => ({
  getTeacherByEmail: vi.fn(),
  getPaecProjectById: vi.fn(),
  updatePaecProjectStep: vi.fn(),
  markPaecProjectIncomplete: vi.fn(),
  updatePaecQualityAudit: vi.fn(),
  applyPaecNormalizedFields: vi.fn(),
  getProgramsCatalogForPaec: vi.fn(),
  sql: vi.fn(),
}));

const aiMocks = vi.hoisted(() => ({
  generateWithRotation: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    getTeacherByEmail: dbMocks.getTeacherByEmail,
    getPaecProjectById: dbMocks.getPaecProjectById,
    updatePaecProjectStep: dbMocks.updatePaecProjectStep,
    markPaecProjectIncomplete: dbMocks.markPaecProjectIncomplete,
    updatePaecQualityAudit: dbMocks.updatePaecQualityAudit,
    applyPaecNormalizedFields: dbMocks.applyPaecNormalizedFields,
    getProgramsCatalogForPaec: dbMocks.getProgramsCatalogForPaec,
    getProgramsCatalogCached: dbMocks.getProgramsCatalogForPaec,
    sql: dbMocks.sql,
  };
});

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: aiMocks.generateWithRotation,
  logActivity: aiMocks.logActivity,
}));

vi.mock('@/lib/idempotency', () => ({
  extractIdempotencyKey: vi.fn(() => null),
  checkIdempotencyKey: vi.fn(async () => null),
  createIdempotencyKey: vi.fn(),
}));

vi.mock('@/lib/context-extractor', () => ({
  getUserLibraryContext: vi.fn(async () => ''),
}));

vi.mock('@/lib/institutional-context', () => ({
  getInstitutionalContext: vi.fn(async () => ''),
}));

vi.mock('@/lib/paec/step-handlers/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paec/step-handlers/types')>();
  return {
    ...actual,
    sleep: vi.fn().mockResolvedValue(undefined),
  };
});

import React from 'react';
import { renderToString } from 'react-dom/server';
import { auth } from '@/lib/auth';
import {
  PaecPaso3Schema,
  PaecPaso5Schema,
  PlanOperativoRowSchema,
} from '@/lib/ai-schemas';
import { POST } from '@/app/api/paec/[id]/generate-step/route';
import { GET as getPaecProjectRoute, PUT as putPaecProjectRoute } from '@/app/api/paec/[id]/route';
import { POST as normalizePaecProjectRoute } from '@/app/api/paec/[id]/normalize/route';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import { handlePaecSteps6To7 } from '@/lib/paec/step-handlers/steps-6-7';
import { handlePaecSteps8To9 } from '@/lib/paec/step-handlers/steps-8-9';
import {
  buildStableUacId,
  deliverableMatchesInput,
  stemSpanishArtifactToken,
} from '@/lib/paec/transversality-and-coverage';
import {
  extractCleanTopicFromCatalog,
  formatUacCurricularContent,
  isGenericPaecTopic,
} from '@/lib/paec-curricular-helper';
import {
  distillPaecProgression,
  hasCurriculumTemplateBracket,
  normalizePaecStrategyLabel,
  rebalanceOperationalPlanWeeks,
  sanitizePaecMccemsText,
} from '@/lib/paec/plan-operativo-postprocessor';
import {
  inspectPaecProjectCleanliness,
  normalizePaecProject,
} from '@/lib/paec/normalize-project';
import { prepareAndAuditPaecExport } from '@/lib/paec/export-semantic-gate';
import { auditPaecPlan } from '@/lib/qa/paec-pmc-semantic-qa';
import PaecStep8Implementacion from '@/app/[locale]/paec/nuevo/steps/PaecStep8Implementacion';
import PaecStep9GobernanzaSupervision from '@/app/[locale]/paec/nuevo/steps/PaecStep9GobernanzaSupervision';
import { PaecTransversalChainsPanel } from '@/components/paec/PaecTransversalChainsPanel';
import type {
  CronogramaRow,
  DetalleCurricularRow,
  MapeoRow,
  PaecProject,
  UniqueUacItem,
} from '@/types/paec';

const MOCK_TEACHER = {
  id: 'teacher-arch-1',
  email: 'docente.arch@puebla.gob.mx',
  name: 'Mtra. Laura Domínguez',
};

function build54ActiveUacsLikeTecomate(): UniqueUacItem[] {
  const base54: UniqueUacItem[] = [];
  for (let s = 1; s <= 6; s++) {
    const suffix = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'][s];
    base54.push({ semester: s, uacName: `Pensamiento Matemático ${suffix}`, component: 'fundamental' });
    base54.push({
      semester: s,
      uacName: s % 2 === 1 ? `Lengua y Comunicación ${suffix}` : `Lenguaje y Comunicación ${suffix}`,
      component: 'fundamental',
    });
    base54.push({ semester: s, uacName: `Cultura Digital ${suffix}`, component: 'fundamental' });
    base54.push({ semester: s, uacName: `Humanidades ${suffix}`, component: 'fundamental' });
    base54.push({ semester: s, uacName: `Inglés ${suffix}`, component: 'fundamental' });
    base54.push({
      semester: s,
      uacName: s === 4 || s === 6 ? 'Educación para la Salud' : `Formación Socioemocional ${suffix}`,
      component: 'socioemocional',
    });
    base54.push({
      semester: s,
      uacName: s <= 2 ? 'Ciencias Sociales I' : `Conciencia Histórica ${suffix}`,
      component: 'fundamental',
    });
    base54.push({
      semester: s,
      uacName: s % 2 === 0 ? 'Conservación de la Materia y sus Interacciones con la Energía' : 'La Materia y sus Interacciones',
      component: 'fundamental',
    });
    if (s >= 2) {
      base54.push({
        semester: s,
        uacName: `Taller de Habilidades del Pensamiento ${s === 2 ? 'I' : 'II'}`,
        component: 'ffe',
      });
    } else {
      base54.push({
        semester: 1,
        uacName: 'Taller de Cultura Digital',
        component: 'ffe',
      });
    }
  }
  return base54;
}

const TECO_CRONOGRAMA: CronogramaRow[] = [
  {
    phase: 'Fase 1: Diagnóstico Colectivo',
    objective: 'Relevar estado de la microcuenca El Tecomate.',
    macroActivities: 'Recorrido de campo y encuesta vecinal.',
    responsibleSubjects: 'Lenguaje y Comunicación, Pensamiento Matemático',
    semesterInvolved: '1° a 6°',
  },
  {
    phase: 'Fase 2: Gestión y Saneamiento',
    objective: 'Diseñar plan de acopio y remediación.',
    macroActivities: 'Campaña comunitaria y muestreo hídrico.',
    responsibleSubjects: 'Conservación de la Materia, Educación para la Salud',
    semesterInvolved: '1° a 6°',
  },
];

function createProjectShell(overrides: Partial<PaecProject> = {}): PaecProject {
  const active54 = build54ActiveUacsLikeTecomate();
  const base = {
    id: 'd7a33944-1f38-4851-afe8-332a54ccb311',
    teacherId: MOCK_TEACHER.id,
    teacher_id: MOCK_TEACHER.id,
    projectName: 'Eco-Cuenca El Tecomate',
    project_name: 'Eco-Cuenca El Tecomate',
    problemStatement: 'Contaminación por residuos sólidos y estancamiento de aguas del arroyo El Tecomate.',
    problem_statement: 'Contaminación por residuos sólidos y estancamiento de aguas del arroyo El Tecomate.',
    cycleType: 'annual' as const,
    cycle_type: 'annual',
    currentStep: 4,
    current_step: 4,
    status: 'in_progress' as const,
    communityContext: { location: 'El Tecomate, Puebla', environment: 'Arroyo comunitario' },
    community_context: { location: 'El Tecomate, Puebla', environment: 'Arroyo comunitario' },
    schoolContext: {
      schoolName: 'Bachillerato Comunitario El Tecomate',
      cct: '21EBH9999X',
      uniqueUacsList: active54,
      comite: {
        directivo: 'Mtro. José Luis N.',
        docentes: 'Mtra. Laura Domínguez',
        estudiantes: 'Brigada El Tecomate',
        padres: 'Comité de Padres',
      },
    },
    school_context: {
      schoolName: 'Bachillerato Comunitario El Tecomate',
      cct: '21EBH9999X',
      uniqueUacsList: active54,
      comite: {
        directivo: 'Mtro. José Luis N.',
        docentes: 'Mtra. Laura Domínguez',
        estudiantes: 'Brigada El Tecomate',
        padres: 'Comité de Padres',
      },
    },
    fase1Diagnostico: {
      tabla1: [{ col1: 'Ubicación', col2: 'Comunidad de El Tecomate junto al arroyo.' }],
      tabla2: [{ col1: 'Matrícula', col2: '180 estudiantes de 1° a 6° semestre.' }],
      tabla3: [{ aspect: 'Fortaleza', analysis: 'Participación vecinal organizada.' }],
      tabla4: [{ col1: 'Etapa 1', col2: 'Diagnóstico participativo.' }],
    },
    fase1_diagnostico: {
      tabla1: [{ col1: 'Ubicación', col2: 'Comunidad de El Tecomate junto al arroyo.' }],
      tabla2: [{ col1: 'Matrícula', col2: '180 estudiantes de 1° a 6° semestre.' }],
      tabla3: [{ aspect: 'Fortaleza', analysis: 'Participación vecinal organizada.' }],
      tabla4: [{ col1: 'Etapa 1', col2: 'Diagnóstico participativo.' }],
    },
    fase2Justificacion: {
      projectName: 'Eco-Cuenca El Tecomate',
      introduction: 'Recuperación socioambiental del arroyo El Tecomate.',
      pilares: ['Diagnóstico técnico', 'Saneamiento comunitario'],
      proposito: { educativo: 'Aprender con rigor', social: 'Sanear el entorno', funcional: 'Operar acopio' },
      alcance: { metas: ['Limpiar 2 km'], participantes: ['Docentes'], recursos: ['Báscula'] },
    },
    fase2_justificacion: {
      projectName: 'Eco-Cuenca El Tecomate',
      introduction: 'Recuperación socioambiental del arroyo El Tecomate.',
      pilares: ['Diagnóstico técnico', 'Saneamiento comunitario'],
      proposito: { educativo: 'Aprender con rigor', social: 'Sanear el entorno', funcional: 'Operar acopio' },
      alcance: { metas: ['Limpiar 2 km'], participantes: ['Docentes'], recursos: ['Báscula'] },
    },
    fase2Mapeo: null,
    fase2_mapeo: null,
    fase2Cronograma: TECO_CRONOGRAMA,
    fase2_cronograma: TECO_CRONOGRAMA,
    fase2DetalleCurricular: null,
    fase2_detalle_curricular: null,
    fase2PlanOperativo: null,
    fase2_plan_operativo: null,
    fase2Anexos: null,
    fase2_anexos: null,
    fase3PlanOperativoA: null,
    fase3_plan_operativo_a: null,
    fase3PlanOperativoB: null,
    fase3_plan_operativo_b: null,
    fase3Implementacion: null,
    fase3_implementacion: null,
    fase4Gobernanza: null,
    fase4_gobernanza: null,
    fase4InformeSupervision: null,
    fase4_informe_supervision: null,
    qualityAudit: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return { ...base, ...overrides } as PaecProject;
}

describe('PAEC Architectural Resilience (Pasos 1–7 & Schemas)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { email: MOCK_TEACHER.email } } as never);
    dbMocks.getTeacherByEmail.mockResolvedValue(MOCK_TEACHER);
    dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
    dbMocks.updatePaecProjectStep.mockResolvedValue({});
    dbMocks.markPaecProjectIncomplete.mockResolvedValue({});
  });

  // ── 1. COERCIÓN DE SEMESTRES EN SCHEMAS ────────────────────────────────────
  it('1. Coerciona semestres en string ("2°", "Semestre 4", "6°") y campos opcionales en Mapeo, Detalle y PlanOperativo', () => {
    const mapeoList = PaecPaso3Schema.parse([
      {
        semestre: '2°',
        asignatura: 'Lenguaje y Comunicación II',
        tema: 'Reseña crítica comunitaria',
        vinculacion: 'Propósito Formativo 2: Produce textos argumentativos sobre la microcuenca.',
      },
    ]);
    expect(mapeoList[0].semester).toBe(2);
    expect(mapeoList[0].uacName).toBe('Lenguaje y Comunicación II');

    const detalleList = PaecPaso5Schema.parse([
      {
        semester: 'Semestre 4',
        uacName: 'Educación para la Salud',
        progressionsOrPurposes: 'Propósito Formativo 3: Analiza riesgos sanitarios del agua estancada.',
        projectPhases: 'Fase 1 y Fase 2',
        curricularJustification: 'Vincula la prevención de enfermedades vectoriales con el saneamiento.',
        uacId: 's4:socioemocional:educacion_para_la_salud',
      },
    ]);
    expect(detalleList[0].semester).toBe(4);
    expect((detalleList[0] as DetalleCurricularRow).uacId).toBe('s4:socioemocional:educacion_para_la_salud');

    const planRow = PlanOperativoRowSchema.parse({
      fase: 'Fase 2',
      actividad: 'Muestreo de calidad biológica del arroyo El Tecomate',
      uac: 'Educación para la Salud',
      progresion: 'Propósito Formativo 4: Evalúa indicadores epidemiológicos locales.',
      estrategia: 'Trabajo de campo en brigadas estudiantiles',
      semana: 'Semana 5',
      responsables: 'Docente titular y brigada ambiental',
      evaluationInstrument: 'Lista de cotejo de campo',
      semestre: '6°',
      chainId: 'ninguno',
    });
    expect(planRow.semester).toBe(6);
    expect(planRow.chainId).toBeUndefined();
  });

  // ── 2. PASO 3 CHUNKED: RETRY + COMPONENTE + REPARACIÓN QUIRÚRGICA ─────────
  it('2. Paso 3 chunked preserva component de uniqueUacsList, reintenta fallo transitorio y repara 1 UAC omitida', async () => {
    const sample18: UniqueUacItem[] = build54ActiveUacsLikeTecomate().slice(0, 18);
    const project = createProjectShell({
      schoolContext: { schoolName: 'CBT El Tecomate', uniqueUacsList: sample18 },
      school_context: { schoolName: 'CBT El Tecomate', uniqueUacsList: sample18 },
    });

    // Chunk size Paso 3 = 12 => Bloque 1 (12 items), Bloque 2 (6 items)
    const block1 = sample18.slice(0, 12).map((u) => ({
      semester: `${u.semester}°`,
      uacName: u.uacName,
      topic: 'Diagnóstico del arroyo',
      linking: `Propósito Formativo 1: Análisis en ${u.uacName}.`,
    }));

    // Bloque 2 omite adrede el último elemento (sample18[17]) y omite `component`
    const omittedItem = sample18[17];
    const block2Partial = sample18.slice(12, 17).map((u) => ({
      semester: u.semester,
      uacName: u.uacName,
      topic: 'Saneamiento escolar',
      linking: `Propósito Formativo 2: Intervención en ${u.uacName}.`,
    }));

    const surgicalRepair = [
      {
        semester: omittedItem.semester,
        uacName: omittedItem.uacName,
        topic: 'Conservación ambiental',
        linking: `Propósito Formativo 3: Medición fisicoquímica en ${omittedItem.uacName}.`,
      },
    ];

    aiMocks.generateWithRotation
      .mockRejectedValueOnce(new Error('503 Transient Upstream Error'))
      .mockResolvedValueOnce(JSON.stringify(block1))
      .mockResolvedValueOnce(JSON.stringify(block2Partial))
      .mockResolvedValueOnce(JSON.stringify(surgicalRepair));

    const res = await handlePaecSteps1To5({
      id: project.id,
      step: 3,
      project,
      teacherId: MOCK_TEACHER.id,
      stepSystemPrompt: 'SYS',
      libraryContext: null,
    });

    expect(res.errorResponse).toBeUndefined();
    const rows = res.stepResultData as MapeoRow[];
    expect(rows).toHaveLength(18);

    // Ninguna UAC queda con component = undefined ni sin uacId
    for (const r of rows) {
      expect(r.component).toBeTruthy();
      expect(r.uacId).toBeTruthy();
    }
    const ffeRow = rows.find((r) => r.uacName === 'Taller de Cultura Digital' && r.semester === 1);
    expect(ffeRow?.component).toBe('ffe');
  });

  // ── 3. PASO 5 CHUNKED: ESCENARIO REAL d7a33944 (53/54 CHECKPOINT + 1 CALL) ─
  it('3. Paso 5 chunked reanuda proyecto d7a33944 incomplete (53/54 guardados) completando Lenguaje y Comunicación II (2°) en 1 sola llamada', async () => {
    const active54 = build54ActiveUacsLikeTecomate();
    const mapeo54: MapeoRow[] = active54.map((u) => ({
      semester: u.semester,
      uacName: u.uacName,
      component: u.component,
      topic: `Tema situado ${u.uacName}`,
      linking: `Vinculación ${u.uacName} (${u.semester}°)`,
      uacId: buildStableUacId(u.semester, u.uacName, u.component),
    }));

    const missingTarget = mapeo54.find(
      (m) => m.semester === 2 && m.uacName === 'Lenguaje y Comunicación II'
    )!;
    expect(missingTarget).toBeDefined();

    // 53 de 54 filas ya persistidas en Neon (`status = 'incomplete'`)
    const saved53: DetalleCurricularRow[] = mapeo54
      .filter((m) => !(m.semester === 2 && m.uacName === 'Lenguaje y Comunicación II'))
      .map((m) => ({
        semester: m.semester,
        uacName: m.uacName,
        uacId: m.uacId,
        progressionsOrPurposes:
          m.semester >= 5
            ? `Progresión de Aprendizaje 1: Aplicación práctica en ${m.uacName}.`
            : `Propósito Formativo 1: Análisis comunitario en ${m.uacName}.`,
        projectPhases: 'Fase 1 y Fase 2',
        curricularJustification: 'Resolución situada del saneamiento comunitario.',
      }));

    const project = createProjectShell({
      status: 'incomplete',
      currentStep: 5,
      current_step: 5,
      fase2Mapeo: mapeo54,
      fase2_mapeo: mapeo54,
      fase2DetalleCurricular: saved53,
      fase2_detalle_curricular: saved53,
    });

    aiMocks.generateWithRotation.mockResolvedValueOnce(
      JSON.stringify([
        {
          semester: '2°',
          uacName: 'Lenguaje y Comunicación II',
          progressionsOrPurposes:
            'Propósito Formativo 2: Argumenta hallazgos del muestreo comunitario en el arroyo El Tecomate.',
          projectPhases: 'Fase 1 y Fase 2',
          curricularJustification: 'Elabora reportes vecinales técnicos.',
        },
      ])
    );

    const res = await handlePaecSteps1To5({
      id: project.id,
      step: 5,
      project,
      teacherId: MOCK_TEACHER.id,
      stepSystemPrompt: 'SYS',
      libraryContext: null,
    });

    expect(res.errorResponse).toBeUndefined();
    // Únicamente 1 llamada a IA para la UAC faltante (no regeneró los otros 53)
    expect(aiMocks.generateWithRotation).toHaveBeenCalledTimes(1);

    const finalRows = res.stepResultData as DetalleCurricularRow[];
    expect(finalRows).toHaveLength(54);
    const recovered = finalRows.find(
      (r) => Number(r.semester) === 2 && r.uacName === 'Lenguaje y Comunicación II'
    );
    expect(recovered).toBeDefined();
    expect(recovered?.uacId).toBe(missingTarget.uacId);
    expect(recovered?.progressionsOrPurposes).toContain('Propósito Formativo 2');

    // Se preservan ambas Educación para la Salud (4° y 6°)
    const saludRows = finalRows.filter((r) => r.uacName === 'Educación para la Salud');
    expect(saludRows.map((r) => r.semester).sort()).toEqual([4, 6]);
  });

  // ── 4. SINGLE-SHOT STEPS VIA ROUTE HANDLER (RETRY JSON + SMALL SCHOOL 3/5) ──
  it('4. POST /generate-step reintenta JSON malformado en Paso 1 y aplica reparación quirúrgica en Paso 3 y Paso 5 single-shot', async () => {
    // 4A: Paso 1 con JSON corrupto en 1er intento -> retry automático exitoso
    const p1 = createProjectShell({ currentStep: 1, current_step: 1 });
    dbMocks.getPaecProjectById.mockResolvedValueOnce(p1);
    aiMocks.generateWithRotation
      .mockResolvedValueOnce('{broken json...')
      .mockResolvedValueOnce(JSON.stringify(p1.fase1Diagnostico));

    const reqStep1 = new NextRequest(`http://localhost:3000/api/paec/${p1.id}/generate-step`, {
      method: 'POST',
      body: JSON.stringify({ step: 1 }),
    });
    const resStep1 = await POST(reqStep1, { params: Promise.resolve({ id: p1.id }) });
    expect(resStep1.status).toBe(200);
    expect(aiMocks.generateWithRotation).toHaveBeenCalledTimes(2);

    // 4B: Paso 3 single-shot (4 UACs <= 16) omite 1 UAC y omite `component` -> reparación quirúrgica + preserva `component`
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { email: MOCK_TEACHER.email } } as never);
    dbMocks.getTeacherByEmail.mockResolvedValue(MOCK_TEACHER);
    dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
    dbMocks.updatePaecProjectStep.mockResolvedValue({});

    const small4: UniqueUacItem[] = [
      { semester: 1, uacName: 'Lengua y Comunicación I', component: 'fundamental' },
      { semester: 1, uacName: 'Taller de Cultura Digital', component: 'ffe' },
      { semester: 2, uacName: 'Administración I', component: 'laboral' },
      { semester: 4, uacName: 'Educación para la Salud', component: 'socioemocional' },
    ];
    const p3 = createProjectShell({
      currentStep: 3,
      current_step: 3,
      schoolContext: { ...p1.schoolContext, uniqueUacsList: small4 },
      school_context: { ...p1.schoolContext, uniqueUacsList: small4 },
    });
    dbMocks.getPaecProjectById.mockResolvedValueOnce(p3);

    aiMocks.generateWithRotation
      .mockResolvedValueOnce(
        JSON.stringify([
          { semester: '1°', uacName: 'Lengua y Comunicación I', topic: 'Diagnóstico', linking: 'Propósito Formativo 1' },
          { semester: 2, uacName: 'Administración I', topic: 'Gestión', linking: 'Actividad Clave 1' },
          { semester: 4, uacName: 'Educación para la Salud', topic: 'Higiene', linking: 'Propósito Formativo 2' },
        ])
      )
      .mockResolvedValueOnce(
        JSON.stringify([
          { semester: 1, uacName: 'Taller de Cultura Digital', topic: 'Mapas', linking: 'Propósito Formativo 1' },
        ])
      );

    const reqStep3 = new NextRequest(`http://localhost:3000/api/paec/${p3.id}/generate-step`, {
      method: 'POST',
      body: JSON.stringify({ step: 3 }),
    });
    const resStep3 = await POST(reqStep3, { params: Promise.resolve({ id: p3.id }) });
    expect(resStep3.status).toBe(200);
    const body3 = await resStep3.json();
    expect(body3.data).toHaveLength(4);
    expect(body3.data.find((r: MapeoRow) => r.uacName === 'Administración I')?.component).toBe('laboral');
    expect(body3.data.find((r: MapeoRow) => r.uacName === 'Taller de Cultura Digital')?.component).toBe('ffe');

    // 4C: Paso 5 single-shot (4 UACs <= 10) omite 1 UAC -> reparación quirúrgica completa 4/4
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { email: MOCK_TEACHER.email } } as never);
    dbMocks.getTeacherByEmail.mockResolvedValue(MOCK_TEACHER);
    dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
    dbMocks.updatePaecProjectStep.mockResolvedValue({});

    const p5 = createProjectShell({
      currentStep: 5,
      current_step: 5,
      fase2Mapeo: body3.data,
      fase2_mapeo: body3.data,
    });
    dbMocks.getPaecProjectById.mockResolvedValueOnce(p5);

    aiMocks.generateWithRotation
      .mockResolvedValueOnce(
        JSON.stringify([
          { semester: 1, uacName: 'Lengua y Comunicación I', progressionsOrPurposes: 'Propósito Formativo 1', projectPhases: 'Fase 1', curricularJustification: 'Encuestas.' },
          { semester: 1, uacName: 'Taller de Cultura Digital', progressionsOrPurposes: 'Propósito Formativo 1', projectPhases: 'Fase 1', curricularJustification: 'Mapeo digital.' },
          { semester: 2, uacName: 'Administración I', progressionsOrPurposes: 'Actividad Clave 1', projectPhases: 'Fase 2', curricularJustification: 'Logística.' },
        ])
      )
      .mockResolvedValueOnce(
        JSON.stringify([
          { semester: 4, uacName: 'Educación para la Salud', progressionsOrPurposes: 'Propósito Formativo 2', projectPhases: 'Fase 2', curricularJustification: 'Prevención sanitaria.' },
        ])
      );

    const reqStep5 = new NextRequest(`http://localhost:3000/api/paec/${p5.id}/generate-step`, {
      method: 'POST',
      body: JSON.stringify({ step: 5 }),
    });
    const resStep5 = await POST(reqStep5, { params: Promise.resolve({ id: p5.id }) });
    expect(resStep5.status).toBe(200);
    const body5 = await resStep5.json();
    expect(body5.data).toHaveLength(4);
    expect(body5.data.some((r: DetalleCurricularRow) => r.uacName === 'Educación para la Salud' && r.semester === 4)).toBe(true);
  });

  // ── 5. PASO 7 CHUNKED: REPARACIÓN QUIRÚRGICA + ANCLAJE HOMÓNIMO GREEDY ─────
  it('5. Paso 7 repara UAC independiente omitida y ancla correctamente UAC homónima en 4° y 6° semestre en un mismo bloque', async () => {
    const activeEven: UniqueUacItem[] = [
      { semester: 2, uacName: 'Lenguaje y Comunicación II', component: 'fundamental' },
      { semester: 2, uacName: 'Pensamiento Matemático II', component: 'fundamental' },
      { semester: 4, uacName: 'Cultura Digital IV', component: 'fundamental' },
      { semester: 4, uacName: 'Educación para la Salud', component: 'socioemocional' },
      { semester: 6, uacName: 'Educación para la Salud', component: 'socioemocional' },
      { semester: 6, uacName: 'Taller de Habilidades del Pensamiento II', component: 'ffe' },
    ];

    const mapeoEven: MapeoRow[] = activeEven.map((u) => ({
      semester: u.semester,
      uacName: u.uacName,
      component: u.component,
      topic: 'Cuenca',
      linking: 'Vinculación situada',
      uacId: buildStableUacId(u.semester, u.uacName, u.component),
    }));

    const detalleEven: DetalleCurricularRow[] = activeEven.map((u) => ({
      semester: u.semester,
      uacName: u.uacName,
      uacId: buildStableUacId(u.semester, u.uacName, u.component),
      progressionsOrPurposes:
        u.semester >= 5
          ? `Progresión de Aprendizaje 1: Análisis en ${u.uacName}`
          : `Propósito Formativo 1: Intervención en ${u.uacName}`,
      projectPhases: 'Fase 1 y Fase 2',
      curricularJustification: 'Vinculación con saneamiento de la microcuenca.',
    }));

    const project = createProjectShell({
      cycleType: 'B',
      cycle_type: 'B',
      currentStep: 7,
      current_step: 7,
      schoolContext: { schoolName: 'Plantel Test', uniqueUacsList: activeEven },
      school_context: { schoolName: 'Plantel Test', uniqueUacsList: activeEven },
      fase2Mapeo: mapeoEven,
      fase2_mapeo: mapeoEven,
      fase2DetalleCurricular: detalleEven,
      fase2_detalle_curricular: detalleEven,
      fase3PlanOperativoA: [],
      fase3_plan_operativo_a: [],
    });

    // Bloque 1/1 (6 UACs): genera 5 UACs incluyendo AMBAS "Educación para la Salud" (4° y 6°),
    // pero OMITE "Taller de Habilidades del Pensamiento II (6°)".
    // Las primeras 3 forman una cadena válida de 3 UACs distintas; las demás son aisladas justificadas.
    const blockPartial = [
      {
        phase: 'Fase 1',
        week: 'Semana 1',
        semester: 2,
        uac: 'Lenguaje y Comunicación II',
        progression: 'Propósito Formativo 1: Diseña encuesta vecinal',
        activity: 'Aplicar encuesta sobre basura en el arroyo',
        strategy: 'Trabajo de campo',
        responsibles: 'Docente de Lenguaje II',
        evaluationInstrument: 'Guía de observación',
        chainId: 'CADENA-SANEAMIENTO-B1',
        fromUac: 'Diagnóstico Comunitario',
        input: 'Mapa preliminar del arroyo',
        deliverable: 'Tabulado de 50 encuestas vecinales',
        toUac: 'Pensamiento Matemático II',
      },
      {
        phase: 'Fase 2',
        week: 'Semana 2',
        semester: 2,
        uac: 'Pensamiento Matemático II',
        progression: 'Propósito Formativo 2: Modela frecuencias de residuos',
        activity: 'Tabular porcentajes de residuos por zona',
        strategy: 'Análisis cuantitativo',
        responsibles: 'Docente de Matemáticas II',
        evaluationInstrument: 'Lista de cotejo',
        chainId: 'CADENA-SANEAMIENTO-B1',
        fromUac: 'Lenguaje y Comunicación II',
        input: 'Tabulado de 50 encuestas vecinales',
        deliverable: 'Gráfica de focos críticos de contaminación',
        toUac: 'Cultura Digital IV',
      },
      {
        phase: 'Fase 2',
        week: 'Semana 3',
        semester: 4,
        uac: 'Cultura Digital IV',
        progression: 'Propósito Formativo 3: Cartografía digital de puntos críticos',
        activity: 'Publicar mapa interactivo con los focos críticos',
        strategy: 'ABP digital',
        responsibles: 'Docente de Cultura Digital IV',
        evaluationInstrument: 'Rúbrica de mapa digital',
        chainId: 'CADENA-SANEAMIENTO-B1',
        fromUac: 'Pensamiento Matemático II',
        input: 'Gráfica de focos críticos de contaminación',
        deliverable: 'Mapa georreferenciado del arroyo',
        toUac: 'Cierre de cadena',
      },
      // Mismo nombre sin semestre explícito: el anclaje greedy debe asignar una a 4° y la otra a 6°
      {
        phase: 'Fase 3',
        week: 'Semana 5',
        uac: 'Educación para la Salud',
        progression: 'Propósito Formativo 2: Riesgos hídricos',
        activity: 'Realizar taller preventivo de higiene en agua',
        strategy: 'Taller demostrativo',
        responsibles: 'Docente 4°',
        evaluationInstrument: 'Rúbrica',
        isolationJustification: 'Intervención sanitaria focalizada en 4° semestre',
      },
      {
        phase: 'Fase 4',
        week: 'Semana 6',
        uac: 'Educación para la Salud',
        progression: 'Propósito Formativo 2: Campaña preventiva comunitaria',
        activity: 'Organizar brigada de salud pública con padres de familia',
        strategy: 'Aprendizaje servicio',
        responsibles: 'Docente 6°',
        evaluationInstrument: 'Lista de cotejo',
        isolationJustification: 'Brigada sanitaria autónoma de 6° semestre',
      },
    ];

    const surgicalMissing = [
      {
        phase: 'Fase 6',
        week: 'Semana 16',
        semester: 6,
        uac: 'Taller de Habilidades del Pensamiento II',
        progression: 'Propósito Formativo 3: Sistematización crítica final',
        activity: 'Presentar conclusiones metodológicas en la feria comunitaria',
        strategy: 'Exposición reflexiva',
        responsibles: 'Docente Taller II',
        evaluationInstrument: 'Rúbrica final',
        isolationJustification: 'Cierre reflexivo de Semana 16 en feria escolar',
      },
    ];

    aiMocks.generateWithRotation
      .mockResolvedValueOnce(JSON.stringify(blockPartial))
      .mockResolvedValueOnce(JSON.stringify(surgicalMissing));

    const res = await handlePaecSteps6To7({
      id: project.id,
      step: 7,
      project,
      teacherId: MOCK_TEACHER.id,
      stepSystemPrompt: 'SYS',
      libraryContext: null,
    });

    expect(res.errorResponse).toBeUndefined();
    const planB = res.stepResultData as Array<{ semester?: number; uac: string; uacId?: string }>;
    const saludSems = planB
      .filter((r) => r.uac === 'Educación para la Salud')
      .map((r) => Number(r.semester))
      .sort();
    expect(saludSems).toEqual([4, 6]);
    expect(
      planB.some((r) => r.uac === 'Taller de Habilidades del Pensamiento II' && Number(r.semester) === 6)
    ).toBe(true);
  });

  // ── 6. HALLAZGOS PROCESO_HP / NEON: ORDER=1, TEMAS, PROPÓSITO 0, [1], STCAM, MUESTRARIO ──
  it('6. Elimina Propósito/Progresión 0 desde catálogo Neon (order/temas) y en destilado + exportación', () => {
    const formattedOrder = formatUacCurricularContent({
      uac_name: 'Educación Integral en Sexualidad y Género',
      semester: 4,
      component: 'ampliado',
      model_type: 'propositos_contenidos',
      contenidos_formativos: [
        { order: 1, temas: ['Autoconocimiento'], saberes: { saber: 'Ejerce una ciudadanía sexual crítica.' } },
      ],
    });
    expect(formattedOrder).not.toContain('Propósito 0:');
    expect(formattedOrder).toContain('* Propósito 1: Ejerce una ciudadanía sexual crítica.');
    expect(formattedOrder).toContain('[Contenidos: Autoconocimiento]');

    expect(
      sanitizePaecMccemsText('Propósito Formativo 0: Analiza dilemas éticos.', {
        semester: 4,
        component: 'fundamental',
      })
    ).toBe('Propósito Formativo: Analiza dilemas éticos.');

    expect(
      sanitizePaecMccemsText('Vinculación curricular situada: Cita el Propósito Formativo [1] de salud.', {
        semester: 3,
        component: 'fundamental',
        ensurePrefix: false,
      })
    ).toBe('Vinculación curricular situada: Cita el Propósito Formativo 1 de salud.');

    expect(
      distillPaecProgression('Progresiórc / Progresiórc: Examina las transformaciones de la energía.', {
        semester: 5,
        component: 'fundamental',
        cicloEscolar: '2026-2027',
      })
    ).toBe('Progresión: Examina las transformaciones de la energía.');

    expect(
      distillPaecProgression('Examina las transformaciones de la energía mecánica en el arroyo.', {
        semester: 5,
        component: 'fundamental',
        cicloEscolar: '2026-2027',
      })
    ).toBe('Progresión: Examina las transformaciones de la energía mecánica en el arroyo.');

    expect(normalizePaecStrategyLabel('STCAM')).toBe('STEAM');

    // Plurales español en artefactos de cadena + nominalización "Muestrario" / "Reflexión" / "Problematización"
    expect(deliverableMatchesInput('Tabulados y gráficas de encuestas vecinales', 'Gráfica de encuesta vecinal procesada')).toBe(true);
    const qa = auditPaecPlan(
      [
        {
          phase: 'Fase 3',
          week: 'Semana 16',
          semester: 3,
          uac: 'Elabora bocetos gráficos',
          progression: 'Actividad Clave 2: Elabora bocetos para identidad del proyecto comunitario.',
          activity: 'Muestrario final de bocetos gráficos y manual de identidad preventiva.',
          strategy: 'STEAM',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
        },
      ],
      [{ uacName: 'Elabora bocetos gráficos', semester: 3, component: 'laboral' }],
      { parity: 1, strict: false }
    );
    expect(qa.warns.some((w) => w.includes('sin verbo o nominalización'))).toBe(false);
  });

  // ── 7. REBALANCEO SEGURO DE SEMANAS VACÍAS Y LIMPIEZA EN EXPORTACIÓN ──────
  it('7. Export gate limpia Propósito 0/Contenido formativo/STCAM y rebalancea semanas vacías preservando cronología de cadena', () => {
    const planWithGap = Array.from({ length: 16 }, (_, idx) => {
      const i = idx + 1;
      const inChain = i <= 3;
      const week = inChain ? (i === 1 ? 'Semana 5' : i === 2 ? 'Semana 5' : 'Semana 7') : i === 16 ? 'Semana 16' : `Semana ${Math.max(4, Math.min(15, i))}`;
      return {
        phase: 'Fase 4',
        week,
        semester: 4,
        uac: `UAC ${i}`,
        progression: i === 4 ? 'Propósito Formativo 0: Ejerce ciudadanía responsable comunitaria.' : 'Propósito Formativo 1: Aplica análisis situado comunitario.',
        activity: `Diseña propuesta operativa ${i} para bienestar del entorno comunitario y escolar.`,
        strategy: i === 2 ? 'STCAM' : 'ABPC',
        responsibles: 'Docente titular',
        evaluationInstrument: 'Rúbrica analítica',
        ...(inChain
          ? {
              chainId: 'C1',
              fromUac: i === 1 ? 'Inicio' : `UAC ${i - 1}`,
              input: i === 1 ? 'Diagnóstico previo' : `Informe técnico UAC ${i - 1}`,
              deliverable: `Informe técnico UAC ${i}`,
              toUac: i === 3 ? 'Cierre' : `UAC ${i + 1}`,
            }
          : { isolationJustification: 'Actividad disciplinaria autónoma' }),
      };
    });

    const reb = rebalanceOperationalPlanWeeks(planWithGap, 0);
    const weeksCovered = new Set(reb.rows.map((r) => r.week));
    expect(weeksCovered.has('Semana 1')).toBe(true);
    expect(weeksCovered.has('Semana 2')).toBe(true);
    expect(weeksCovered.has('Semana 3')).toBe(true);

    const dirtyProject = createProjectShell({
      fase2Mapeo: [
        {
          semester: 3,
          uacName: 'Elabora bocetos',
          topic: 'Contenido formativo',
          linking: 'Vinculación situada: Cita la Actividad Clave [1] con retículas.',
          component: 'laboral',
        },
      ],
      fase2DetalleCurricular: [
        {
          semester: 4,
          uacName: 'Humanidades IV',
          progressionsOrPurposes: 'Propósito Formativo 0: Analiza dilemas éticos comunitarios.',
          projectPhases: 'Fase 1',
          curricularJustification: 'Marco ético del proyecto.',
        },
      ],
      fase3PlanOperativoB: planWithGap,
    });

    const exportedWithCatalog = prepareAndAuditPaecExport(dirtyProject, '2026-2027', [
      {
        uac_name: 'Elabora bocetos',
        semester: 3,
        component: 'laboral',
        contenidos_formativos: [
          {
            orden: 1,
            temas: ['Identifica formas de comunicación gráfica y retículas espaciales'],
          },
        ],
      },
    ]);
    expect(exportedWithCatalog.projectForExport.fase2Mapeo?.[0].topic).toBe(
      'Identifica formas de comunicación gráfica y retículas espaciales'
    );
    expect(exportedWithCatalog.projectForExport.fase2Mapeo?.[0].topic).not.toContain('Saberes contextualizados de');
    expect(exportedWithCatalog.projectForExport.fase2Mapeo?.[0].linking).toContain('Actividad Clave 1');
    expect(exportedWithCatalog.projectForExport.fase2DetalleCurricular?.[0].progressionsOrPurposes).toBe(
      'Propósito Formativo: Analiza dilemas éticos comunitarios.'
    );
    expect(exportedWithCatalog.projectForExport.fase3PlanOperativoB?.[1].strategy).toBe('STEAM');
    expect(exportedWithCatalog.projectForExport.fase3PlanOperativoB?.[3].progression).not.toContain('Propósito Formativo 0:');
  });

  // ── 8. PASO 9: REPARACIÓN QUIRÚRGICA C21 A 4/4 + INYECCIÓN MÉTRICAS REALES ─
  it('8. Paso 9 repara quirúrgicamente calendario de 3 a 4 niveles (C21=4/4) e inyecta conteo exacto de UACs al Informe', async () => {
    const projectStep9 = createProjectShell({
      currentStep: 9,
      current_step: 9,
      fase3Implementacion: {
        cartaInvitacion: {
          asunto: 'Convocatoria',
          fecha: '2026-09-01',
          destinatarios: 'Comunidad',
          cuerpo: 'Asamblea de inicio',
          fechaReunion: '2026-09-05',
          hora: '10:00',
          lugar: 'Auditorio',
          objetivos: ['Presentar PEC'],
          firmante: 'Dirección',
          cargo: 'Director',
        },
        minutaArranque: { cct: '21EBH9999X', fecha: '2026-09-05', tipoReunion: 'Instalación', acuerdos: [], firmas: [] },
        oficiosAliados: [],
      },
      fase3_implementacion: {
        cartaInvitacion: {
          asunto: 'Convocatoria',
          fecha: '2026-09-01',
          destinatarios: 'Comunidad',
          cuerpo: 'Asamblea de inicio',
          fechaReunion: '2026-09-05',
          hora: '10:00',
          lugar: 'Auditorio',
          objetivos: ['Presentar PEC'],
          firmante: 'Dirección',
          cargo: 'Director',
        },
        minutaArranque: { cct: '21EBH9999X', fecha: '2026-09-05', tipoReunion: 'Instalación', acuerdos: [], firmas: [] },
        oficiosAliados: [],
      },
    });

    const partialGob3 = {
      gobernanza: {
        calendario: [
          { tipo: 'Directivo', frecuencia: 'Mensual', participantes: 'Director y Supervisión', objetivo: 'Seguimiento', evidencia: 'Minuta' },
          { tipo: 'Colegiado', frecuencia: 'Mensual', participantes: 'Docentes CTE', objetivo: 'Articulación', evidencia: 'Acta' },
          { tipo: 'Comunidad', frecuencia: 'Bimestral', participantes: 'Padres de familia', objetivo: 'Contraloría', evidencia: 'Acta' },
        ],
        metodologiaEvaluacion: {
          ambitos: ['Formativo', 'Comunitario'],
          preguntasGuiaNem: {
            dondeEstamos: 'Diagnóstico base sólido sobre el arroyo El Tecomate.',
            haciaDondeVamos: 'Consolidación sostenible de la microcuenca comunitaria.',
            comoSuperamos: 'Trabajo colegiado interdisciplinar en las 6 fases del PEC.',
          },
        },
      },
    };
    const repairedGob4 = {
      gobernanza: {
        calendario: [
          ...partialGob3.gobernanza.calendario,
          { tipo: 'Brigadas de Aula', frecuencia: 'Semanal', participantes: 'Estudiantes en aula', objetivo: 'Bitácoras', evidencia: 'Lista' },
        ],
        metodologiaEvaluacion: partialGob3.gobernanza.metodologiaEvaluacion,
      },
    };
    const validInf = {
      informeSupervision: {
        resumenEjecutivo: 'Se articularon 54 UACs del plantel con 0 rupturas.',
        metasVsLogros: [
          { meta: 'M1', indicador: 'I1', programado: '100%', alcanzado: '100%', porcentaje: 100, estatus: 'Cumplido' },
          { meta: 'M2', indicador: 'I2', programado: '100%', alcanzado: '100%', porcentaje: 100, estatus: 'Cumplido' },
          { meta: 'M3', indicador: 'I3', programado: '100%', alcanzado: '100%', porcentaje: 100, estatus: 'Cumplido' },
        ],
        analisisPrePost: {
          participacionTotal: '180 alumnos',
          alcanceComunitario: '300 familias',
          cambioConocimientos: '45%',
          desarrolloCompetencias: 'Logro óptimo',
        },
        evidencias: ['Actas'],
        obstaculos: [{ dificultad: 'Lluvia', solucion: 'Reprogramación' }],
        sostenibilidad: [
          'Continuidad permanente en el Programa de Mejora Continua del plantel.',
          'Custodia del arroyo por comités de padres y brigadas estudiantiles.',
          'Transferencia anual del manual técnico al nuevo ciclo escolar.',
        ],
      },
    };

    // Bloque 1 devuelve 3 sesiones en 3 intentos (1 inicial + 2 retries), luego reparación quirúrgica devuelve 4/4, luego Bloque 2
    aiMocks.generateWithRotation
      .mockResolvedValueOnce(JSON.stringify(partialGob3))
      .mockResolvedValueOnce(JSON.stringify(partialGob3))
      .mockResolvedValueOnce(JSON.stringify(partialGob3))
      .mockResolvedValueOnce(JSON.stringify(repairedGob4))
      .mockResolvedValueOnce(JSON.stringify(validInf));

    const res9 = await handlePaecSteps8To9({
      id: projectStep9.id,
      step: 9,
      project: projectStep9,
      teacherId: MOCK_TEACHER.id,
      stepSystemPrompt: 'SYS',
      libraryContext: null,
    });

    expect(res9.errorResponse).toBeUndefined();
    const out = res9.stepResultData as { gobernanza?: { calendario?: unknown[] } };
    expect(out.gobernanza?.calendario).toHaveLength(4);
    const b2PromptCall = aiMocks.generateWithRotation.mock.calls[4]?.[1] as string;
    expect(b2PromptCall).toContain('"totalUacsActivas":54');
  });

  // ── 9. UI: ANEXO 1 Y 3 SIN JSON CRUDO, CADENAS EN PASO 6 Y 24 CRITERIOS/96 PTS ─
  it('9. UI renderiza Anexo 1 y Anexo 3 en tablas/tarjetas sin JSON crudo, cadenas en Paso 6 y 96 pts en Paso 9', () => {
    const uiProject = createProjectShell({
      fase2Anexos: {
        anexo1Minuta: {
          cct: '21EBH0200X',
          fecha: '2026-09-02',
          tipoReunion: 'Instalación Comité PAEC',
          acuerdos: [{ no: 1, acuerdo: 'Validar línea base', responsable: 'Comité', fechaLimite: '2026-10-15', estatus: 'En proceso' }],
          firmas: [{ cargo: 'Directivo', nombre: 'Mtro. Roberto Méndez' }],
        },
        anexo3ReporteMensual: {
          periodo: 'Octubre 2026',
          resumenEjecutivo: 'Avance sólido en jornadas comunitarias.',
          logros: ['Comité instalado'],
          dificultades: ['Lluvias'],
          accionesAjuste: ['Reagendar campo'],
        },
      },
    });

    const htmlAnexo1 = renderToString(
      React.createElement(PaecStep8Implementacion, {
        project: uiProject,
        collapsedCarta: false,
        setCollapsedCarta: () => {},
        collapsedMinuta: false,
        setCollapsedMinuta: () => {},
        collapsedOficios: false,
        setCollapsedOficios: () => {},
        activeAnexoTab: 1,
        setActiveAnexoTab: () => {},
      })
    );
    expect(htmlAnexo1).toContain('Validar línea base');
    expect(htmlAnexo1).not.toContain('&quot;cct&quot;:');
    expect(htmlAnexo1).not.toContain('"acuerdos": [');

    const htmlAnexo3 = renderToString(
      React.createElement(PaecStep8Implementacion, {
        project: uiProject,
        collapsedCarta: true,
        setCollapsedCarta: () => {},
        collapsedMinuta: true,
        setCollapsedMinuta: () => {},
        collapsedOficios: true,
        setCollapsedOficios: () => {},
        activeAnexoTab: 3,
        setActiveAnexoTab: () => {},
      })
    );
    expect(htmlAnexo3).toContain('Octubre 2026');
    expect(htmlAnexo3).toContain('Comité instalado');
    expect(htmlAnexo3).not.toContain('"resumenEjecutivo"');

    const htmlChains = renderToString(
      React.createElement(PaecTransversalChainsPanel, {
        scope: 'A',
        rows: [
          {
            phase: 'Fase 1', week: 'Semana 1', uac: 'Lengua I', activity: 'Aplicar encuesta comunitaria en el arroyo', progression: 'Propósito 1', strategy: 'ABPC', responsibles: 'Docente', evaluationInstrument: 'Rúbrica',
            chainId: 'C1', fromUac: 'Diagnóstico', input: 'Contexto', deliverable: 'Encuesta tabulada', toUac: 'Matemáticas I',
          },
          {
            phase: 'Fase 1', week: 'Semana 2', uac: 'Matemáticas I', activity: 'Tabular y graficar resultados vecinales', progression: 'Propósito 2', strategy: 'ABPC', responsibles: 'Docente', evaluationInstrument: 'Rúbrica',
            chainId: 'C1', fromUac: 'Lengua I', input: 'Encuesta tabulada', deliverable: 'Gráfica estadística', toUac: 'Cultura Digital I',
          },
          {
            phase: 'Fase 2', week: 'Semana 3', uac: 'Cultura Digital I', activity: 'Publicar mapa georreferenciado del arroyo', progression: 'Propósito 3', strategy: 'ABPC', responsibles: 'Docente', evaluationInstrument: 'Rúbrica',
            chainId: 'C1', fromUac: 'Matemáticas I', input: 'Gráfica estadística', deliverable: 'Mapa web comunitario', toUac: 'Cierre',
          },
        ],
      })
    );
    expect(htmlChains).toContain('Cadenas de Valor Transversal');
    expect(htmlChains).toContain('C1');

    const criteria24 = Array.from({ length: 24 }, (_, idx) => ({
      id: idx + 1,
      name: `C${idx + 1}`,
      dimension: 'Dim',
      expectedLevel: 'Excelente (4)',
      score: 4,
      status: 'pass' as const,
      feedback: 'OK',
      evidenceFound: 'OK',
    }));
    const htmlStep9 = renderToString(
      React.createElement(PaecStep9GobernanzaSupervision, {
        project: uiProject,
        projectId: uiProject.id,
        collapsedGobernanza: true,
        setCollapsedGobernanza: () => {},
        collapsedInforme: true,
        setCollapsedInforme: () => {},
        auditResult: {
          totalScore: 94,
          percentage: 98,
          status: 'aprobado_excelente',
          criteria: criteria24,
          summary: { passedCount: 24, warningCount: 0, failedCount: 0 },
        },
        loadingAudit: false,
        auditError: null,
        fetchAudit: () => {},
        auditFilter: 'all',
        setAuditFilter: () => {},
        showAuditDetails: false,
        setShowAuditDetails: () => {},
      })
    );
    const cleanHtmlStep9 = htmlStep9.replace(/<!--\s*-->/g, '');
    expect(cleanHtmlStep9).toContain('24 Criterios MCCEMS/NEM');
    expect(cleanHtmlStep9).toContain('(94 / 96 pts)');
  });

  // ── 10. H5: CORCHETES SEGUROS PARA CITAS Y CORPUS DE LEMATIZACIÓN EN ESPAÑOL ─
  it('10. Sanitizer preserva citas bibliográficas [2020]/[12] y corpus de entregables valida stemmer español', () => {
    expect(
      sanitizePaecMccemsText('Diagnóstico territorial según INEGI [2020] y Lineamiento SEMS [12] aplicando Propósito Formativo [2]: salud.', {
        semester: 1,
        component: 'fundamental',
        ensurePrefix: false,
      })
    ).toBe('Diagnóstico territorial según INEGI [2020] y Lineamiento SEMS [12] aplicando Propósito Formativo 2: salud.');

    expect(
      sanitizePaecMccemsText('Progresión 6 y 7: Principio de Arquímedes y gasto de fluidos.', {
        semester: 5,
        component: 'fundamental',
        ensurePrefix: false,
      })
    ).toBe('Progresión 6 y 7: Principio de Arquímedes y gasto de fluidos.');

    expect(
      sanitizePaecMccemsText('Actividad Clave 1 y 2: El estudiantado aplica protocolos de desensamble.', {
        semester: 3,
        component: 'laboral',
        ensurePrefix: false,
      })
    ).toBe('Actividad Clave 1 y 2: El estudiantado aplica protocolos de desensamble.');

    expect(stemSpanishArtifactToken('matrices')).toBe('matriz');
    expect(stemSpanishArtifactToken('mediciones')).toBe('medicion');
    expect(stemSpanishArtifactToken('análisis')).toBe('analisis');

    const positivePairs: Array<[string, string]> = [
      ['Matrices de evaluación y encuestas comunitarias', 'Matriz de evaluación de encuesta comunitaria'],
      ['Mediciones hidráulicas e infografías digitales', 'Medición hidráulica para infografía digital'],
      ['Gráficas de análisis descriptivo vecinal', 'Gráfica de análisis descriptivo escolar'],
      ['Lápices y mapas de riesgos comunitarios', 'Mapa de riesgo y análisis territorial'],
    ];
    for (const [deliverable, input] of positivePairs) {
      expect(deliverableMatchesInput(deliverable, input)).toBe(true);
    }

    const negativePairs: Array<[string, string]> = [
      ['Cartel de sensibilización ecológica', 'Censo estadístico de calificaciones escolares'],
      ['Prototipo de biodigestor doméstico', 'Guion teatral en lengua extranjera'],
    ];
    for (const [deliverable, input] of negativePairs) {
      expect(deliverableMatchesInput(deliverable, input)).toBe(false);
    }
  });

  // ── 11. P4 + P1: UNIFICACIÓN DISPLAY/PERSIST + API POST /normalize ──────────
  it('11. normalizePaecProject unifica display sin mover semanas y POST /api/paec/[id]/normalize soporta preview y apply', async () => {
    const legacyDirty = createProjectShell({
      status: 'completed',
      currentStep: 9,
      fase2Mapeo: [
        {
          semester: 3,
          uacName: 'Conserva frutas',
          topic: 'Contenido formativo',
          linking: 'Aplica Actividad Clave [2] en higiene alimentaria.',
          component: 'laboral',
        },
      ],
      fase2DetalleCurricular: [
        {
          semester: 3,
          uacName: 'Conserva frutas',
          progressionsOrPurposes: 'Propósito Formativo 0: Clasifica métodos de conservación.',
          projectPhases: 'Fase 3',
          curricularJustification: 'Base técnica alimentaria.',
        },
      ],
      fase3PlanOperativoB: [
        {
          phase: 'Fase 4',
          week: 'Semana 5',
          semester: 4,
          uac: 'Humanidades IV',
          progression: 'Propósito Formativo 0: Analiza consumo responsable.',
          activity: 'Diseña campaña ética comunitaria en el plantel.',
          strategy: 'STCAM',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
        },
      ],
    });

    const realCat = [
      {
        uac_name: 'Conserva frutas',
        semester: 3,
        component: 'laboral',
        contenidos_formativos: [
          {
            orden: 1,
            temas: ['Dispone Normas de Seguridad e higiene en la preparación de frutas'],
          },
        ],
      },
    ];

    expect(inspectPaecProjectCleanliness(legacyDirty).length).toBeGreaterThanOrEqual(4);

    // En modo display limpia textos pero NO mueve semanas
    const displayRes = normalizePaecProject(legacyDirty, {
      mode: 'display',
      catalog: realCat,
    });
    expect(displayRes.project.fase2Mapeo?.[0].topic).toBe(
      'Dispone Normas de Seguridad e higiene en la preparación de frutas'
    );
    expect(displayRes.project.fase2Mapeo?.[0].linking).toContain('Actividad Clave 2');
    expect(displayRes.project.fase2DetalleCurricular?.[0].progressionsOrPurposes).toBe(
      'Actividad Clave: Clasifica métodos de conservación.'
    );
    expect(displayRes.project.fase3PlanOperativoB?.[0].strategy).toBe('STEAM');
    expect(displayRes.project.fase3PlanOperativoB?.[0].week).toBe('Semana 5');

    // Preview vs Apply en /api/paec/[id]/normalize
    dbMocks.getPaecProjectById.mockResolvedValue(legacyDirty);
    dbMocks.getProgramsCatalogForPaec.mockResolvedValue(realCat);
    dbMocks.applyPaecNormalizedFields.mockResolvedValue(displayRes.project);

    const reqPreview = new NextRequest('http://localhost:3000/api/paec/paec-arch-1/normalize', {
      method: 'POST',
      body: JSON.stringify({ apply: false }),
    });
    const resPreview = await normalizePaecProjectRoute(reqPreview, {
      params: Promise.resolve({ id: 'paec-arch-1' }),
    });
    expect(resPreview.status).toBe(200);
    const previewJson = await resPreview.json();
    expect(previewJson.preview).toBe(true);
    expect(previewJson.applied).toBe(false);
    expect(previewJson.changesCount).toBeGreaterThanOrEqual(4);
    expect(previewJson.issueCountAfter).toBe(0);
    expect(dbMocks.applyPaecNormalizedFields).not.toHaveBeenCalled();

    const reqApply = new NextRequest('http://localhost:3000/api/paec/paec-arch-1/normalize', {
      method: 'POST',
      body: JSON.stringify({ apply: true }),
    });
    const resApply = await normalizePaecProjectRoute(reqApply, {
      params: Promise.resolve({ id: 'paec-arch-1' }),
    });
    expect(resApply.status).toBe(200);
    const applyJson = await resApply.json();
    expect(applyJson.applied).toBe(true);
    expect(dbMocks.applyPaecNormalizedFields).toHaveBeenCalledTimes(1);
    expect(aiMocks.logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'normalize_paec_project', entityId: 'paec-arch-1' })
    );
  });

  // ── 12. GET/PUT /api/paec/[id]: DISPLAY LIMPIO + BLOQUEO C24 EN EDICIÓN ──────
  it('12. GET /api/paec/[id] devuelve proyecto limpio con cleanlinessIssues y PUT bloquea cadena rota (422)', async () => {
    const dirtyStored = createProjectShell({
      fase2Mapeo: [
        {
          semester: 1,
          uacName: 'Lengua y Comunicación I',
          topic: 'Contenido formativo',
          linking: 'Cita Propósito [1] en textos locales.',
          component: 'fundamental',
        },
      ],
    });
    dbMocks.getPaecProjectById.mockResolvedValue(dirtyStored);
    dbMocks.getProgramsCatalogForPaec.mockResolvedValue([
      {
        uac_name: 'Lengua y Comunicación I',
        semester: 1,
        component: 'fundamental',
        contenidos_formativos: [{ orden: 1, temas: ['Lectura crítica de textos informativos'] }],
      },
    ]);

    const resGet = await getPaecProjectRoute(
      new NextRequest('http://localhost:3000/api/paec/paec-arch-1'),
      { params: Promise.resolve({ id: 'paec-arch-1' }) }
    );
    expect(resGet.status).toBe(200);
    const getJson = await resGet.json();
    expect(getJson.cleanlinessIssueCount).toBeGreaterThanOrEqual(2);
    expect(getJson.project.fase2Mapeo[0].topic).toBe('Lectura crítica de textos informativos');
    expect(getJson.project.fase2Mapeo[0].linking).toContain('Propósito 1');

    // Edición manual con ruptura de cadena transversal debe devolver HTTP 422 sin persistir
    const brokenRows = [
      {
        phase: 'Fase 1',
        week: 'Semana 1',
        semester: 1,
        uac: 'Lengua y Comunicación I',
        progression: 'Propósito Formativo 1: Análisis comunitario.',
        activity: 'Aplicar encuesta.',
        strategy: 'ABPC',
        responsibles: 'Docente',
        evaluationInstrument: 'Rúbrica',
        chainId: 'CAD-A1',
        fromUac: 'Inicio',
        input: 'Diagnóstico',
        deliverable: 'Encuestas codificadas',
        toUac: 'Pensamiento Matemático I',
      },
      {
        phase: 'Fase 1',
        week: 'Semana 2',
        semester: 1,
        uac: 'Pensamiento Matemático I',
        progression: 'Propósito Formativo 2: Gráficas.',
        activity: 'Elaborar gráficas.',
        strategy: 'ABPC',
        responsibles: 'Docente',
        evaluationInstrument: 'Rúbrica',
        chainId: 'CAD-A1',
        fromUac: 'Otra UAC Incorrecta',
        input: 'Dataset de satélite climático',
        deliverable: 'Gráfica comparativa',
        toUac: 'Cultura Digital I',
      },
    ];
    const resPutBroken = await putPaecProjectRoute(
      new NextRequest('http://localhost:3000/api/paec/paec-arch-1', {
        method: 'PUT',
        body: JSON.stringify({
          fieldName: 'fase3_plan_operativo_a',
          stepData: brokenRows,
          step: 6,
        }),
      }),
      { params: Promise.resolve({ id: 'paec-arch-1' }) }
    );
    expect(resPutBroken.status).toBe(422);
    const putErrJson = await resPutBroken.json();
    expect(putErrJson.code).toBe('PAEC_TRANSVERSAL_CHAIN_BROKEN');
    expect(dbMocks.updatePaecProjectStep).not.toHaveBeenCalled();
  });

  // ── 13. EDITOR INLINE DE CADENAS CON VALIDACIÓN EN VIVO C24 ──────────────────
  it('13. PaecTransversalChainsPanel en modo edición renderiza inputs inline y alerta C24 ante ruptura', () => {
    const htmlEditBroken = renderToString(
      React.createElement(PaecTransversalChainsPanel, {
        scope: 'A',
        isEditing: true,
        onChangeRows: () => {},
        rows: [
          {
            phase: 'Fase 1',
            week: 'Semana 1',
            semester: 1,
            uac: 'Lengua y Comunicación I',
            progression: 'Propósito 1',
            activity: 'Encuesta',
            strategy: 'ABPC',
            responsibles: 'Docente',
            evaluationInstrument: 'Rúbrica',
            chainId: 'CAD-A1',
            fromUac: 'Inicio',
            input: 'Contexto',
            deliverable: 'Encuestas tabuladas',
            toUac: 'Matemáticas I',
          },
          {
            phase: 'Fase 1',
            week: 'Semana 2',
            semester: 1,
            uac: 'Matemáticas I',
            progression: 'Propósito 2',
            activity: 'Gráficas',
            strategy: 'ABPC',
            responsibles: 'Docente',
            evaluationInstrument: 'Rúbrica',
            chainId: 'CAD-A1',
            fromUac: 'UAC Errónea',
            input: 'Otro insumo',
            deliverable: 'Gráficas',
            toUac: 'Cierre',
          },
        ],
      })
    );
    expect(htmlEditBroken).toContain('Validación en vivo C24');
    expect(htmlEditBroken).toContain('Recibe (Insumo)');
    expect(htmlEditBroken).toContain('Entrega (Entregable)');
  });

  // ── 14. P0+P1 REGRESIÓN: CORCHETES COMPUESTOS, DETECTOR SSoT Y FALLBACK GENÉRICO ─
  it('14. P0/P1 normaliza rangos compuestos ([1], [2] y [3]) sin dejar [N] ni falso limpio y detecta fallback genérico', () => {
    const compoundInput =
      'Actividad Clave [1], [2] y [3]: Dispone normas de seguridad e higiene y conserva frutas.';
    const cleanedCompound = sanitizePaecMccemsText(compoundInput, {
      semester: 3,
      component: 'laboral',
    });
    expect(cleanedCompound).toBe(
      'Actividad Clave 1, 2 y 3: Dispone normas de seguridad e higiene y conserva frutas.'
    );
    expect(cleanedCompound).not.toMatch(/\[\d{1,2}\]/);
    expect(hasCurriculumTemplateBracket(cleanedCompound)).toBe(false);

    // También repara salidas previamente corrompidas ("Actividad Clave 1: , [2] y [3]:")
    const alreadyBroken =
      'Actividad Clave 1: , [2] y [3]: Identifica formas de comunicación gráfica.';
    expect(hasCurriculumTemplateBracket(alreadyBroken)).toBe(true);
    const healed = sanitizePaecMccemsText(alreadyBroken, {
      semester: 3,
      component: 'laboral',
    });
    expect(healed).toBe(
      'Actividad Clave 1, 2 y 3: Identifica formas de comunicación gráfica.'
    );
    expect(healed).not.toMatch(/\[\d{1,2}\]/);

    // Rangos con Propósito Formativo y Progresión, conservando citas [2020] / NOM-MCCEMS [3]
    expect(
      sanitizePaecMccemsText('Propósito Formativo [1] y [2]: Analiza INEGI [2020] y NOM-MCCEMS [3].', {
        semester: 2,
        component: 'fundamental',
      })
    ).toBe('Propósito Formativo 1 y 2: Analiza INEGI [2020] y NOM-MCCEMS [3].');

    expect(
      sanitizePaecMccemsText('Progresión [1] al [3] - Evalúa impactos en el arroyo.', {
        semester: 5,
        component: 'fundamental',
      })
    ).toBe('Progresión 1 al 3: Evalúa impactos en el arroyo.');

    // Gate SSoT sobre proyecto real equivalente al de Héroes de la Patria
    const projCompound = createProjectShell({
      fase2Mapeo: [
        {
          semester: 3,
          uacName: 'Conserva frutas, verduras y legumbres',
          topic: 'Contenidos contextualizados de Conserva frutas, verduras y legumbres',
          linking: 'Actividad Clave [1], [2] y [3]: Dispone normas de seguridad e higiene.',
          component: 'laboral',
        },
      ],
      fase2DetalleCurricular: [
        {
          semester: 3,
          uacName: 'Conserva frutas, verduras y legumbres',
          progressionsOrPurposes: compoundInput,
          projectPhases: 'Fase 3 y Fase 4',
          curricularJustification: 'Sustento técnico.',
        },
      ],
    });
    const issuesBefore = inspectPaecProjectCleanliness(projCompound);
    expect(issuesBefore.some((i) => i.type === 'template_bracket')).toBe(true);
    expect(issuesBefore.some((i) => i.type === 'generic_topic')).toBe(true);

    const normalizedCompound = normalizePaecProject(projCompound, {
      mode: 'export',
      catalog: [
        {
          uac_name: 'Conserva frutas, verduras y legumbres',
          semester: 3,
          component: 'laboral',
          contenidos_formativos: [
            { orden: 1, temas: ['Dispone normas de seguridad e higiene alimentaria'] },
          ],
        },
      ],
    }).project;

    expect(inspectPaecProjectCleanliness(normalizedCompound)).toEqual([]);
    expect(normalizedCompound.fase2Mapeo?.[0].topic).toBe('Dispone normas de seguridad e higiene alimentaria');
    expect(normalizedCompound.fase2Mapeo?.[0].linking).toBe(
      'Actividad Clave 1, 2 y 3: Dispone normas de seguridad e higiene.'
    );
    expect(normalizedCompound.fase2DetalleCurricular?.[0].progressionsOrPurposes).toBe(
      'Actividad Clave 1, 2 y 3: Dispone normas de seguridad e higiene y conserva frutas.'
    );
    expect(normalizedCompound.fase2DetalleCurricular?.[0].progressionsOrPurposes).not.toMatch(/\[\d{1,2}\]/);

    // P1: isGenericPaecTopic cubre ambos prefijos de fallback
    expect(isGenericPaecTopic('Contenido formativo')).toBe(true);
    expect(isGenericPaecTopic('Saberes contextualizados de Informática')).toBe(true);
    expect(isGenericPaecTopic('Contenidos contextualizados de Informática')).toBe(true);
    expect(isGenericPaecTopic('Dispone normas de seguridad e higiene alimentaria')).toBe(false);
  });

  // ── 15. NOTA OPENCODE: CITAS TRAS DELIMITADOR NO SE RECORTAN ────────────────
  it('15. Citas "Fuente: [3]" / "Referencia: [12]" se preservan y los índices de plantilla tras ":" se limpian', () => {
    for (const cited of [
      'Fuente: [3] Lineamientos SEMS 2025.',
      'Según el análisis. Referencia: [12] Programa de estudio.',
      'Ver: [2] Anexo técnico.',
    ]) {
      expect(sanitizePaecMccemsText(cited, { ensurePrefix: false })).toBe(cited);
      expect(hasCurriculumTemplateBracket(cited)).toBe(false);
    }
    // Índice de plantilla genuino tras delimitador sigue limpiándose
    expect(sanitizePaecMccemsText('Vinculación: [2] Analiza el arroyo.', { ensurePrefix: false })).toBe(
      'Vinculación: 2 Analiza el arroyo.'
    );
    // Espacios finales provenientes del catálogo se recortan
    expect(
      extractCleanTopicFromCatalog(
        {
          uac_name: 'X',
          semester: 3,
          component: 'laboral',
          contenidos_formativos: [{ orden: 1, temas: ['Postura objetiva y humanista '] }],
        },
        'X'
      )
    ).toBe('Postura objetiva y humanista');
  });
});
