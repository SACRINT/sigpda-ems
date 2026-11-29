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
    getProgramsCatalogForPaec: dbMocks.getProgramsCatalogForPaec,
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

import { auth } from '@/lib/auth';
import {
  PaecPaso3Schema,
  PaecPaso5Schema,
  PlanOperativoRowSchema,
} from '@/lib/ai-schemas';
import { POST } from '@/app/api/paec/[id]/generate-step/route';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import { handlePaecSteps6To7 } from '@/lib/paec/step-handlers/steps-6-7';
import { buildStableUacId } from '@/lib/paec/transversality-and-coverage';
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
});
