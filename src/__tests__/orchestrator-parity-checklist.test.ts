/**
 * orchestrator-parity-checklist.test.ts
 * 
 * Checklist de paridad de contrato Legacy <-> Orquestador para las rutas con Feature Flag (Fase D-01 / N1 Completo).
 * Compara códigos HTTP, contratos JSON y verifica la ausencia total de stubs 501 en los 5 orquestadores N1.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks globales de infraestructura ────────────────────────────────────────
const mockDb = vi.fn().mockResolvedValue([]);
vi.mock('@/lib/db', () => ({
  getTeacherByEmail: vi.fn(),
  getScheduleById: vi.fn(),
  updateSchedule: vi.fn(),
  createSchedule: vi.fn(),
  getPaecProjectById: vi.fn(),
  mapRawPaecProject: vi.fn(),
  updatePaecQualityAudit: vi.fn(),
  getProgramsCatalogForPaec: vi.fn().mockResolvedValue([]),
  markPaecProjectIncomplete: vi.fn(),
  updatePaecProjectStep: vi.fn(),
  sql: () => mockDb,
}));

vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: vi.fn().mockResolvedValue({ hasActiveSubscription: true, isAdmin: true }),
}));

vi.mock('@/lib/idempotency', () => ({
  extractIdempotencyKey: vi.fn(() => null),
  checkIdempotencyKey: vi.fn(async () => null),
  createIdempotencyKey: vi.fn(),
}));

vi.mock('@/lib/context-extractor', () => ({
  getUserLibraryContext: vi.fn(async () => ''),
}));

vi.mock('@/lib/normativa-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/normativa-context')>();
  return {
    ...actual,
    getNormativaForGenerator: vi.fn(async () => 'Marco Normativo MCCEMS Puebla'),
    getStructuredNormativaForGenerator: vi.fn(async () => [
      { orden: 1, titulo: 'Acuerdo 09/08/23 MCCEMS', articulos: ['Art. 1'], justificacion: 'Marco vigente' },
    ]),
  };
});

vi.mock('@/lib/qa/paec-pmc-semantic-qa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/qa/paec-pmc-semantic-qa')>();
  return {
    ...actual,
    auditPmcProject: vi.fn(() => ({ passed: true, fails: [], warns: [] })),
  };
});

vi.mock('@/lib/paec/export-semantic-gate', () => ({
  prepareAndAuditPaecExportWithCatalog: vi.fn(async (project: unknown) => ({
    ok: true,
    projectForExport: project,
    hardFails: [],
    warns: [],
  })),
}));

vi.mock('@/lib/cartografia-quality-gate', () => ({
  auditCartografiaProject: vi.fn(() => ({
    totalScore: 92,
    maxScore: 100,
    percentage: 92,
    status: 'APROBADO',
    recommendations: [],
  })),
}));

vi.mock('@/lib/pdf-logos', () => ({
  loadAllLogos: vi.fn(async () => ({})),
}));

vi.mock('@/lib/db/client', () => ({
  sql: () => mockDb,
}));

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(),
}));

vi.mock('@/lib/admin-unified', () => ({
  isAdmin: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: vi.fn(),
  resolveUserIsPremium: vi.fn().mockResolvedValue(true),
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/document-ingestion', () => ({
  ingestDocument: vi.fn(),
}));

vi.mock('@/lib/cartografia-parser', () => ({
  parseCartografiaMatriz: vi.fn(),
}));

vi.mock('@/lib/planeaciones-evaluator', () => ({
  evaluarPlaneacion: vi.fn(),
}));

vi.mock('@/lib/horarios/solver', () => ({
  resolverHorario: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

// Importar rutas bajo prueba (7 base + 9 rutas N1 recién conectadas + 4 endpoints Strangler N1)
import { POST as handlePmc911Post } from '@/app/api/pmc/estadistica-911/route';
import { POST as handlePmcF11Post } from '@/app/api/pmc/f11/route';
import { POST as handlePmcParsePreviousPost } from '@/app/api/pmc/parse-previous/route';
import { POST as handlePmcGenerateStepPost } from '@/app/api/pmc/[id]/generate-step/route';
import { POST as handlePmcImportPaecPost } from '@/app/api/pmc/[id]/import-paec/route';
import { GET as handlePmcDocxGet } from '@/app/api/docx/pmc/[id]/route';
import { GET as handlePmcZonaContextGet } from '@/app/api/pmc/zona-context/route';
import { POST as handlePaecParsePreviousPost } from '@/app/api/paec/parse-previous/route';
import { POST as handlePaecGenerateStepPost } from '@/app/api/paec/[id]/generate-step/route';
import { GET as handlePaecAuditGet } from '@/app/api/paec/[id]/audit/route';
import { GET as handlePaecDocxGet } from '@/app/api/docx/paec/[id]/route';
import { GET as handlePaecPdfGet } from '@/app/api/pdf/paec/[id]/route';
import { POST as handlePlaneacionesEvaluarPost } from '@/app/api/planeaciones/evaluar/route';
import { POST as handlePipsParseExcelPost } from '@/app/api/pips/parse-excel/route';
import { POST as handleCartografiaGenerateMomentoPost } from '@/app/api/pips/[id]/cartografia/generate-momento/route';
import { GET as handleCartografiaPdfGet } from '@/app/api/pdf/cartografia/[id]/route';
import { POST as handleSchedulesOptimizePost } from '@/app/api/schedules/[id]/optimize/route';
import { POST as handleSchedulesGeneratePost } from '@/app/api/schedules/generate/route';
import { POST as handleSchedulesValidatePost } from '@/app/api/schedules/validate/route';
import { GET as handleSchedulesExportGet } from '@/app/api/schedules/[id]/export/route';

// Importar servicios y orquestadores
import { auth } from '@/lib/auth';
import {
  getTeacherByEmail,
  getScheduleById,
  updateSchedule,
  getPaecProjectById,
  mapRawPaecProject,
} from '@/lib/db';
import { generateWithRotation } from '@/lib/ai-provider';
import { ingestDocument } from '@/lib/document-ingestion';
import { parseCartografiaMatriz } from '@/lib/cartografia-parser';
import { resolverHorario } from '@/lib/horarios/solver';
import { cartografiaContextProvider, CartografiaContextProviderError } from '@/lib/cartografia/context-provider';
import { evaluarPlaneacion } from '@/lib/planeaciones-evaluator';
import { planeacionesOrchestrator, PlaneacionOrchestratorError } from '@/lib/planeaciones/orchestrator';
import { horariosOrchestrator, HorariosOrchestratorError } from '@/lib/horarios/orchestrator';
import { pmcOrchestrator, PmcOrchestratorError } from '@/lib/pmc/orchestrator';
import { paecOrchestrator, PaecOrchestratorError } from '@/lib/paec/orchestrator';
import { setFeatureFlag, resetFeatureFlags } from '@/lib/platform/feature-flags';

describe('D-01 Checklist de Paridad Contractual Legacy vs Orquestadores V2 (7 Rutas)', () => {
  const mockTeacher = {
    id: '00000000-0000-0000-0000-000000000101',
    email: 'docente.test@puebla.gob.mx',
    name: 'Profesor de Prueba',
    nombre: 'Profesor de Prueba',
    role: 'director',
    cct: '21EBH0200X',
    school_cct: '21EBH0200X',
    school_name: 'Bachillerato General Héroes de la Patria',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.mockReset();
    mockDb.mockResolvedValue([]);
    resetFeatureFlags();
    vi.mocked(auth).mockResolvedValue({ user: { email: mockTeacher.email } } as never);
    vi.mocked(getTeacherByEmail).mockResolvedValue(mockTeacher as never);
  });

  afterEach(() => {
    resetFeatureFlags();
  });

  const validIngestedDoc = {
    fullText: 'Reporte oficial institucional SEMS Puebla con longitud superior a cuarenta caracteres para validación de formato.',
    markdown: 'Reporte oficial institucional SEMS Puebla con longitud superior a cuarenta caracteres para validación de formato.',
  };

  // ── RUTA 1: /api/pmc/estadistica-911 ───────────────────────────────────────
  it('Ruta 1 (/api/pmc/estadistica-911): Paridad de contrato y HTTP 200 entre legacy y orquestador', async () => {
    const ai911Json = JSON.stringify({
      cct: '21EBH0045A',
      nombre: 'Plantel de Prueba',
      turno: 'MATUTINO',
      matricula: 240,
      egresados: 196,
      aprobados: 205,
      reprobados: 35,
      bajasDefinitivas: 15,
      eficienciaTerminal: 81.6,
      abandono: 6.2,
      reprobacion: 14.5,
    });

    const createReq = () => {
      const file = new File(['buffer 911'], 'estadistica911.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const formData = new FormData();
      formData.append('file', file);
      formData.append('momento', 'inicio');
      return new NextRequest('http://localhost:3000/api/pmc/estadistica-911', { method: 'POST', body: formData });
    };

    // 1. Ejecutar Legacy (Flag OFF)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(ai911Json);
    const legacyRes = await handlePmc911Post(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Ejecutar Orquestador (Flag ON)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(ai911Json);
    const orchRes = await handlePmc911Post(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.success).toBe(true);
    expect(orchJson.filename).toBe(legacyJson.filename);
    expect(orchJson.data.matricula).toBe(legacyJson.data.matricula);
  });

  // ── RUTA 2: /api/pmc/f11 ──────────────────────────────────────────────────
  it('Ruta 2 (/api/pmc/f11): Paridad de contrato y HTTP 200 entre legacy y orquestador', async () => {
    const aiF11Json = JSON.stringify({
      schoolName: 'Bachillerato General Puebla',
      schoolCct: '21EBH0045A',
      cicloEscolar: '2025-2026',
      semestre: 'A',
      totalAlumnos: 240,
      aprobadosPorcentaje: 85.5,
      reprobadosPorcentaje: 14.5,
      promedioGeneral: 8.4,
      promediosPorAsignatura: { 'Pensamiento Matemático I': 7.8 },
      materiasMayorReprobacion: [],
    });

    const createReq = () => {
      const file = new File(['buffer f11'], 'f11_reporte.pdf', { type: 'application/pdf' });
      const formData = new FormData();
      formData.append('file', file);
      return new NextRequest('http://localhost:3000/api/pmc/f11', { method: 'POST', body: formData });
    };

    // 1. Legacy
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiF11Json);
    const legacyRes = await handlePmcF11Post(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiF11Json);
    const orchRes = await handlePmcF11Post(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.success).toBe(true);
    expect(orchJson.data.schoolCct).toBe(legacyJson.data.schoolCct);
    expect(orchJson.data.promedioGeneral).toBe(legacyJson.data.promedioGeneral);
  });

  // ── RUTA 3: /api/pmc/parse-previous ────────────────────────────────────────
  it('Ruta 3 (/api/pmc/parse-previous): Paridad de contrato y HTTP 200 entre legacy y orquestador', async () => {
    const aiPreviousJson = JSON.stringify({
      schoolName: 'Bachillerato Digital Núm. 45',
      schoolCct: '21EBH0045A',
      cicloEscolar: '2024-2025',
      directorName: 'Mtro. Director',
      staffData: [{ nombre: 'Docente Uno', cargo: 'Docente', metas_individuales: [] }],
    });

    const createReq = () => {
      const file = new File(['buffer pmc'], 'pmc_anterior.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      const formData = new FormData();
      formData.append('file', file);
      return new NextRequest('http://localhost:3000/api/pmc/parse-previous', { method: 'POST', body: formData });
    };

    // 1. Legacy
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiPreviousJson);
    const legacyRes = await handlePmcParsePreviousPost(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiPreviousJson);
    const orchRes = await handlePmcParsePreviousPost(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.success).toBe(true);
    expect(orchJson.data.schoolCct).toBe(legacyJson.data.schoolCct);
  });

  // ── RUTA 4: /api/paec/parse-previous ───────────────────────────────────────
  it('Ruta 4 (/api/paec/parse-previous): Paridad de contrato y HTTP 200 entre legacy y orquestador', async () => {
    const aiPaecJson = JSON.stringify({
      projectName: 'Proyecto Ecológico y Comunitario 2024',
      objective: 'Fomentar la sustentabilidad escolar',
      problem: 'Acumulación de residuos sólidos',
      studentContext: 'Comunidad semiurbana',
      schoolName: 'Bachillerato General Puebla',
      cct: '21EBH0045A',
      municipality: 'Puebla',
      planOperativo: [],
    });

    const createReq = () => {
      const file = new File(['buffer paec'], 'paec_anterior.pdf', { type: 'application/pdf' });
      const formData = new FormData();
      formData.append('file', file);
      return new NextRequest('http://localhost:3000/api/paec/parse-previous', { method: 'POST', body: formData });
    };

    // 1. Legacy
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', false);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiPaecJson);
    const legacyRes = await handlePaecParsePreviousPost(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', true);
    vi.mocked(ingestDocument).mockResolvedValueOnce(validIngestedDoc as never);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiPaecJson);
    const orchRes = await handlePaecParsePreviousPost(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.success).toBe(true);
    expect(orchJson.data.projectName).toBe(legacyJson.data.projectName);
  });

  // ── RUTA 5: /api/planeaciones/evaluar ──────────────────────────────────────
  it('Ruta 5 (/api/planeaciones/evaluar): Paridad de contrato { success, resultado, cached } entre legacy y orquestador', async () => {
    const mockEvalOutput = {
      rubricaUsada: 'Anexo 12 USICAMM — Semestres 1-4',
      puntajeTotal: 280,
      puntajeMaximo: 300,
      nivelCumplimiento: 'COMPLETO',
      criterios: [],
      puntosFuertes: ['Coherencia curricular'],
      areasMejora: ['Mayor contextualización comunitaria'],
      recomendaciones: ['Integrar producto integrador situado'],
    };

    const createReq = () => {
      return new NextRequest('http://localhost:3000/api/planeaciones/evaluar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          asignatura: 'Pensamiento Matemático I',
          semestre: '1',
          docenteNombre: 'Profesor Evaluado',
          textoPlanificacion: 'Planificación didáctica detallada con inicio, desarrollo y cierre.',
          textoPaecPec: 'Contexto comunitario del proyecto escolar.',
        }),
      });
    };

    // 1. Legacy
    setFeatureFlag('PLANEACION_ORCHESTRATOR_V2', false);
    vi.mocked(evaluarPlaneacion).mockResolvedValueOnce(mockEvalOutput as never);
    const legacyRes = await handlePlaneacionesEvaluarPost(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('PLANEACION_ORCHESTRATOR_V2', true);
    vi.spyOn(planeacionesOrchestrator, 'evaluate').mockResolvedValueOnce(mockEvalOutput as never);
    const orchRes = await handlePlaneacionesEvaluarPost(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(legacyJson.success).toBe(true);
    expect(orchJson.success).toBe(true);
    expect(legacyJson.cached).toBe(false);
    expect(orchJson.cached).toBe(false);
    expect(orchJson.resultado.puntajeTotal).toBe(legacyJson.resultado.puntajeTotal);
  });

  // ── RUTA 6: /api/pips/parse-excel ──────────────────────────────────────────
  it('Ruta 6 (/api/pips/parse-excel): Paridad de contrato { success, filename, momento1, momento2 } entre legacy y orquestador', async () => {
    const mockCartografiaData = {
      success: true,
      filename: 'matriz_zona.xlsx',
      momento1: { zonaEscolar: '001', escuelas: [] },
      momento2: { diagnostico: 'Prioridad media', planteles: [] },
    };

    const createReq = () => {
      const file = new File(['buffer excel'], 'matriz_zona.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const formData = new FormData();
      formData.append('file', file);
      formData.append('zonaNumero', '001');
      formData.append('cicloEscolar', '2025-2026');
      return new NextRequest('http://localhost:3000/api/pips/parse-excel', { method: 'POST', body: formData });
    };

    // 1. Legacy
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', false);
    vi.mocked(parseCartografiaMatriz).mockResolvedValueOnce(mockCartografiaData as never);
    const legacyRes = await handlePipsParseExcelPost(createReq());
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', true);
    vi.spyOn(cartografiaContextProvider, 'ingestZoneMatrix').mockResolvedValueOnce(mockCartografiaData as never);
    const orchRes = await handlePipsParseExcelPost(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(legacyJson.success).toBe(true);
    expect(orchJson.success).toBe(true);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.filename).toBe(legacyJson.filename);
  });

  // ── RUTA 7: /api/schedules/[id]/optimize ───────────────────────────────────
  it('Ruta 7 (/api/schedules/[id]/optimize): Paridad de contrato { ok, schedule, optimizations, solverResult } entre legacy y orquestador', async () => {
    const mockSchedule = {
      id: 'sched-123',
      school_name: 'Plantel Horarios',
      celdas: [],
      metricas: { huecosDocentes: 2 },
      ai_optimization_log: [],
    };
    const mockOptimizedSchedule = {
      ...mockSchedule,
      metricas: { huecosDocentes: 0 },
    };

    const createReq = () => {
      return new NextRequest('http://localhost:3000/api/schedules/sched-123/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reSolve: false, aiFeedback: false }),
      });
    };

    // Configurar schedule mock común para legacy y orquestador
    vi.mocked(getScheduleById).mockResolvedValue(mockSchedule as never);
    vi.mocked(updateSchedule).mockResolvedValue(mockOptimizedSchedule as never);

    // 1. Legacy
    setFeatureFlag('HORARIOS_ORCHESTRATOR_V2', false);
    const legacyRes = await handleSchedulesOptimizePost(createReq(), { params: Promise.resolve({ id: 'sched-123' }) });
    const legacyJson = await legacyRes.json();

    // 2. Orquestador
    setFeatureFlag('HORARIOS_ORCHESTRATOR_V2', true);
    vi.spyOn(horariosOrchestrator, 'optimizeSchedule').mockResolvedValueOnce({
      ok: true,
      schedule: mockOptimizedSchedule,
      optimizations: [],
      solverResult: null,
    } as never);
    const orchRes = await handleSchedulesOptimizePost(createReq(), { params: Promise.resolve({ id: 'sched-123' }) });
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(legacyJson.ok).toBe(true);
    expect(orchJson.ok).toBe(true);
    expect(Object.keys(legacyJson).sort()).toEqual(Object.keys(orchJson).sort());
    expect(orchJson.schedule.id).toBe(legacyJson.schedule.id);
  });

  // ── SECCIÓN 8: CIERRE TOTAL DE STUBS 501 EN LOS 5 ORQUESTADORES N1 ─────────
  it('Cierre N1 (0 stubs 501): Todos los métodos de los 5 orquestadores validan contrato real (400 en entrada vacía, jamás 501)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');

    // 1. Verificación estática: 0 lanzamientos HTTP 501 en los 5 archivos orquestadores
    const orchestratorFiles = [
      'src/lib/pmc/orchestrator.ts',
      'src/lib/paec/orchestrator.ts',
      'src/lib/cartografia/context-provider.ts',
      'src/lib/horarios/orchestrator.ts',
      'src/lib/planeaciones/orchestrator.ts',
    ];
    for (const relPath of orchestratorFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
      expect(content, `${relPath} no debe contener stubs 501`).not.toMatch(/,\s*501\s*\)/);
      expect(content, `${relPath} no debe contener mensajes "no implementado"`).not.toMatch(/no implementado/i);
    }

    // 2. Verificación en runtime: ninguno de los 15 métodos recién completados + Planeaciones devuelve 501
    // PMC (3)
    await expect(pmcOrchestrator.generate('', 'normativa')).rejects.toBeInstanceOf(PmcOrchestratorError);
    await expect(pmcOrchestrator.generate('', 'normativa')).rejects.toMatchObject({ status: 400 });
    await expect(pmcOrchestrator.importPaec('')).rejects.toMatchObject({ status: 400 });
    await expect(pmcOrchestrator.renderDOCX('')).rejects.toMatchObject({ status: 400 });

    // PAEC (4)
    await expect(paecOrchestrator.generateProject()).rejects.toBeInstanceOf(PaecOrchestratorError);
    await expect(paecOrchestrator.generateProject()).rejects.toMatchObject({ status: 400 });
    await expect(paecOrchestrator.auditProject()).rejects.toMatchObject({ status: 400 });
    await expect(paecOrchestrator.renderDOCX()).rejects.toMatchObject({ status: 400 });
    await expect(paecOrchestrator.renderPDF()).rejects.toMatchObject({ status: 400 });

    // Cartografía (4)
    await expect(cartografiaContextProvider.generateMomento()).rejects.toBeInstanceOf(CartografiaContextProviderError);
    await expect(cartografiaContextProvider.generateMomento()).rejects.toMatchObject({ status: 400 });
    await expect(cartografiaContextProvider.generatePedagogicalMemory()).rejects.toMatchObject({ status: 400 });
    await expect(cartografiaContextProvider.renderPDF()).rejects.toMatchObject({ status: 400 });
    await expect(cartografiaContextProvider.exportContextForPmc('')).rejects.toMatchObject({ status: 400 });

    // Horarios (4)
    await expect(horariosOrchestrator.generateFullSchedule()).rejects.toBeInstanceOf(HorariosOrchestratorError);
    await expect(horariosOrchestrator.generateFullSchedule()).rejects.toMatchObject({ status: 400 });
    await expect(horariosOrchestrator.exportScheduleExcel()).rejects.toMatchObject({ status: 400 });
    await expect(horariosOrchestrator.exportSchedulePdf()).rejects.toMatchObject({ status: 400 });
    await expect(horariosOrchestrator.validateTeacherAvailability()).rejects.toMatchObject({ status: 400 });

    // Planeaciones (paridad confirmada)
    await expect(planeacionesOrchestrator.renderPDF()).rejects.toBeInstanceOf(PlaneacionOrchestratorError);
    await expect(planeacionesOrchestrator.renderPDF()).rejects.toMatchObject({ status: 400 });
  });

  // ── SECCIÓN 9: PARIDAD COMPLETA EN LAS 9 RUTAS NUEVAS N1 (FLAG ON vs LEGACY) ──
  const samplePmcProject = {
    id: 'pmc-parity-1',
    teacher_id: mockTeacher.id,
    school_name: 'Bachillerato General Héroes de la Patria',
    school_cct: '21EBH0200X',
    school_zone: '086',
    municipality: 'Venustiano Carranza',
    locality: 'Lázaro Cárdenas',
    director_name: 'Mtro. Director',
    ciclo_escolar: '2026-2027',
    current_step: 2,
    diagnostico_comunidad: 'Diagnóstico comunitario del plantel en Puebla.',
    indicadores_academicos: { aprobacion_ant: 88, reprobacion_ant: 12, abandono_ant: 4, et_ant: 90 },
  };

  const samplePaecProject = {
    id: 'paec-parity-1',
    teacherId: mockTeacher.id,
    projectName: 'Cuidado del Agua y Huertos Escolares',
    problemStatement: 'Escasez hídrica estacional en la localidad.',
    cycleType: 'A' as const,
    schoolType: 'general' as const,
    currentStep: 9,
    status: 'completed' as const,
    schoolContext: {
      schoolName: 'Bachillerato General Héroes de la Patria',
      cct: '21EBH0200X',
      schoolZone: '086',
      municipality: 'Venustiano Carranza',
      locality: 'Lázaro Cárdenas',
      directorName: 'Mtro. Director',
    },
    communityContext: {
      location: 'Venustiano Carranza, Puebla',
      context: 'Comunidad semiurbana en la Sierra Norte.',
      problematics: 'Captación pluvial limitada.',
    },
    fase1Diagnostico: {
      diagnosticoComunitario: 'Diagnóstico participativo comunitario.',
      foda: { fortalezas: 'Docentes comprometidos', oportunidades: 'Alianza local', debilidades: 'Infraestructura', amenazas: 'Sequía' },
    },
    fase2Justificacion: {
      justificacion: 'Pertinencia socioambiental MCCEMS.',
      objetivoGeneral: 'Instalar sistema de captación pluvial.',
      objetivosEspecificos: ['Sensibilizar', 'Implementar prototipo'],
    },
    fase2Mapeo: [{ semester: 1, uacName: 'Lengua y Comunicación I', component: 'fundamental', topic: 'Argumentación', linking: 'Campaña hídrica' }],
    fase2Cronograma: [{ phase: 'Diagnóstico', weeks: 'Semanas 1-4', activities: 'Encuestas' }],
    fase2DetalleCurricular: [],
    fase2PlanOperativo: [],
    fase2Anexos: { instrumentosEvaluacion: ['Rúbrica'], evidenciasEsperadas: ['Bitácora'] },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const samplePipsRow = {
    id: '11111111-1111-1111-1111-111111111111',
    teacher_id: mockTeacher.id,
    zona_nombre: 'Zona Escolar 086',
    zona_clave: '21FZP0086Z',
    supervisor_name: 'Mtro. Supervisor',
    ciclo_escolar: '2026-2027',
    subsistema: 'DBEPA',
    status: 'completed',
    planteles_json: [
      {
        no: 1,
        cct: '21EBH0200X',
        nombre: 'Héroes de la Patria',
        localidad: 'Lázaro Cárdenas',
        municipio: 'Venustiano Carranza',
        turno: 'MATUTINO',
        matricula: 240,
        eficienciaTerminal: 90,
        abandono: 4,
        reprobacion: 10,
        promedioGeneral: 8.6,
      },
    ],
  };

  it('Ruta 8 (/api/pmc/[id]/generate-step): Paridad HTTP 200 y claves JSON entre legacy y PMC_ORCHESTRATOR_V2', async () => {
    const createReq = () =>
      new NextRequest('http://localhost:3000/api/pmc/pmc-parity-1/generate-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: 'normativa' }),
      });

    // Legacy (OFF)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    mockDb
      .mockResolvedValueOnce([samplePmcProject])
      .mockResolvedValueOnce([{ ...samplePmcProject, current_step: 2 }]);
    const legacyRes = await handlePmcGenerateStepPost(createReq(), { params: Promise.resolve({ id: 'pmc-parity-1' }) });
    const legacyJson = await legacyRes.json();

    // Orchestrator (ON)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    const spyGen = vi.spyOn(pmcOrchestrator, 'generate');
    mockDb
      .mockResolvedValueOnce([samplePmcProject])
      .mockResolvedValueOnce([{ ...samplePmcProject, current_step: 2 }]);
    const orchRes = await handlePmcGenerateStepPost(createReq(), { params: Promise.resolve({ id: 'pmc-parity-1' }) });
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyGen).toHaveBeenCalledTimes(1);
    expect(Object.keys(orchJson).sort()).toEqual(Object.keys(legacyJson).sort());
    expect(orchJson.step).toBe('normativa');
    spyGen.mockRestore();
  });

  it('Ruta 9 (/api/docx/pmc/[id]): Paridad HTTP 200, cabeceras DOCX y bytes PK no vacíos entre legacy y PMC_ORCHESTRATOR_V2', async () => {
    const createReq = () => new NextRequest('http://localhost:3000/api/docx/pmc/pmc-parity-1');

    // Legacy (OFF)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    mockDb.mockResolvedValueOnce([samplePmcProject]);
    const legacyRes = await handlePmcDocxGet(createReq(), { params: Promise.resolve({ id: 'pmc-parity-1' }) });
    const legacyBytes = Buffer.from(await legacyRes.arrayBuffer());

    // Orchestrator (ON)
    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    const spyDocx = vi.spyOn(pmcOrchestrator, 'renderDOCX');
    mockDb.mockResolvedValueOnce([samplePmcProject]);
    const orchRes = await handlePmcDocxGet(createReq(), { params: Promise.resolve({ id: 'pmc-parity-1' }) });
    const orchBytes = Buffer.from(await orchRes.arrayBuffer());

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyDocx).toHaveBeenCalledTimes(1);
    expect(orchRes.headers.get('Content-Type')).toBe(legacyRes.headers.get('Content-Type'));
    expect(orchRes.headers.get('Content-Disposition')).toBe(legacyRes.headers.get('Content-Disposition'));
    expect(orchRes.headers.get('X-Quality-Score')).toBe(legacyRes.headers.get('X-Quality-Score'));
    expect(legacyBytes.subarray(0, 2).toString()).toBe('PK');
    expect(orchBytes.subarray(0, 2).toString()).toBe('PK');
    expect(orchBytes.byteLength).toBeGreaterThan(2000);
    spyDocx.mockRestore();
  });

  it('Ruta 10 (/api/paec/[id]/generate-step): Paridad HTTP 200 y claves JSON entre legacy y PAEC_ORCHESTRATOR_V2', async () => {
    const incompleteRawPaec = {
      id: 'paec-parity-1',
      teacher_id: mockTeacher.id,
      cycle_type: 'A',
      project_name: '',
      problem_statement: '',
      school_context: {},
      community_context: {},
    };
    vi.mocked(getPaecProjectById).mockResolvedValue(incompleteRawPaec as never);

    const createReq = () =>
      new NextRequest('http://localhost:3000/api/paec/paec-parity-1/generate-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: 1 }),
      });

    // Legacy (OFF)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', false);
    const legacyRes = await handlePaecGenerateStepPost(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const legacyJson = await legacyRes.json();

    // Orchestrator (ON)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', true);
    const spyGen = vi.spyOn(paecOrchestrator, 'generateProject');
    const orchRes = await handlePaecGenerateStepPost(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyGen).toHaveBeenCalledTimes(1);
    expect(Object.keys(orchJson).sort()).toEqual(Object.keys(legacyJson).sort());
    expect(orchJson.needsInput).toBe(legacyJson.needsInput);
    spyGen.mockRestore();
  });

  it('Ruta 11 (/api/paec/[id]/audit): Paridad HTTP 200, claves JSON y puntaje exacto entre legacy y PAEC_ORCHESTRATOR_V2', async () => {
    vi.mocked(getPaecProjectById).mockResolvedValue({ id: 'paec-parity-1' } as never);
    vi.mocked(mapRawPaecProject).mockReturnValue(samplePaecProject as never);

    const createReq = () => new NextRequest('http://localhost:3000/api/paec/paec-parity-1/audit');

    // Legacy (OFF)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', false);
    const legacyRes = await handlePaecAuditGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const legacyJson = await legacyRes.json();

    // Orchestrator (ON)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', true);
    const spyAudit = vi.spyOn(paecOrchestrator, 'auditProject');
    const orchRes = await handlePaecAuditGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyAudit).toHaveBeenCalledTimes(1);
    expect(Object.keys(orchJson).sort()).toEqual(Object.keys(legacyJson).sort());
    expect(orchJson.audit.score).toBe(legacyJson.audit.score);
    spyAudit.mockRestore();
  });

  it('Ruta 12 (/api/docx/paec/[id]): Paridad HTTP 200, cabeceras DOCX y bytes PK entre legacy y PAEC_ORCHESTRATOR_V2', async () => {
    vi.mocked(getPaecProjectById).mockResolvedValue({ id: 'paec-parity-1' } as never);
    vi.mocked(mapRawPaecProject).mockReturnValue(samplePaecProject as never);

    const createReq = () => new NextRequest('http://localhost:3000/api/docx/paec/paec-parity-1');

    // Legacy (OFF)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', false);
    const legacyRes = await handlePaecDocxGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const legacyBytes = Buffer.from(await legacyRes.arrayBuffer());

    // Orchestrator (ON)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', true);
    const spyDocx = vi.spyOn(paecOrchestrator, 'renderDOCX');
    const orchRes = await handlePaecDocxGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const orchBytes = Buffer.from(await orchRes.arrayBuffer());

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyDocx).toHaveBeenCalledTimes(1);
    expect(orchRes.headers.get('Content-Type')).toBe(legacyRes.headers.get('Content-Type'));
    expect(orchRes.headers.get('Content-Disposition')).toBe(legacyRes.headers.get('Content-Disposition'));
    expect(legacyBytes.subarray(0, 2).toString()).toBe('PK');
    expect(orchBytes.subarray(0, 2).toString()).toBe('PK');
    expect(orchBytes.byteLength).toBeGreaterThan(2000);
    spyDocx.mockRestore();
  });

  it('Ruta 13 (/api/pdf/paec/[id]): Paridad HTTP 200, cabeceras PDF y bytes %PDF entre legacy y PAEC_ORCHESTRATOR_V2', async () => {
    vi.mocked(getPaecProjectById).mockResolvedValue({ id: 'paec-parity-1' } as never);
    vi.mocked(mapRawPaecProject).mockReturnValue(samplePaecProject as never);

    const createReq = () => new NextRequest('http://localhost:3000/api/pdf/paec/paec-parity-1');

    // Legacy (OFF)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', false);
    const legacyRes = await handlePaecPdfGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const legacyBytes = Buffer.from(await legacyRes.arrayBuffer());

    // Orchestrator (ON)
    setFeatureFlag('PAEC_ORCHESTRATOR_V2', true);
    const spyPdf = vi.spyOn(paecOrchestrator, 'renderPDF');
    const orchRes = await handlePaecPdfGet(createReq(), { params: Promise.resolve({ id: 'paec-parity-1' }) });
    const orchBytes = Buffer.from(await orchRes.arrayBuffer());

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyPdf).toHaveBeenCalledTimes(1);
    expect(orchRes.headers.get('Content-Type')).toBe('application/pdf');
    expect(orchRes.headers.get('Content-Type')).toBe(legacyRes.headers.get('Content-Type'));
    expect(orchRes.headers.get('Content-Disposition')).toBe(legacyRes.headers.get('Content-Disposition'));
    expect(legacyBytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(orchBytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(orchBytes.byteLength).toBeGreaterThan(2000);
    spyPdf.mockRestore();
  });

  it('Ruta 14 (/api/pips/[id]/cartografia/generate-momento): Paridad HTTP 200 y claves JSON en Momento 3 y Memoria entre legacy y CARTOGRAFIA_ORCHESTRATOR_V2', async () => {
    const aiMomento3 = JSON.stringify({
      descripcionTerritorial: 'Territorio Sierra Norte Zona 086.',
      comunidadesProcedencia: ['Lázaro Cárdenas'],
      movilidadTransporte: 'Transporte regional.',
      conectividadInfraestructura: 'Conectividad básica.',
      recursosAliados: [],
      mapaContextual: 'Mapa contextual de la zona.',
    });
    const aiMemoria = JSON.stringify({
      queLogramos: 'Mejora de retención escolar en Zona 086.',
      comoLoLogramos: 'Acompañamiento colegiado continuo.',
      queAprendimos: 'Articulación PAEC-PMC fortalece resultados.',
      hojaDeRutaProximoCiclo: ['Seguimiento trimestral'],
    });

    const createReq = (momento: string) =>
      new NextRequest(
        `http://localhost:3000/api/pips/${samplePipsRow.id}/cartografia/generate-momento?momento=${momento}`,
        { method: 'POST' }
      );

    // 14a. Momento 3: Legacy (OFF) vs Orchestrator (ON)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', false);
    mockDb.mockResolvedValueOnce([samplePipsRow]).mockResolvedValueOnce([]);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiMomento3);
    const legacyM3 = await handleCartografiaGenerateMomentoPost(createReq('3'), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const legacyM3Json = await legacyM3.json();

    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', true);
    const spyMomento = vi.spyOn(cartografiaContextProvider, 'generateMomento');
    mockDb.mockResolvedValueOnce([samplePipsRow]).mockResolvedValueOnce([]);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiMomento3);
    const orchM3 = await handleCartografiaGenerateMomentoPost(createReq('3'), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const orchM3Json = await orchM3.json();

    expect(legacyM3.status).toBe(200);
    expect(orchM3.status).toBe(200);
    expect(spyMomento).toHaveBeenCalledTimes(1);
    expect(Object.keys(orchM3Json).sort()).toEqual(Object.keys(legacyM3Json).sort());
    spyMomento.mockRestore();

    // 14b. Memoria Pedagógica: Legacy (OFF) vs Orchestrator (ON delegando a generatePedagogicalMemory)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', false);
    mockDb.mockResolvedValueOnce([samplePipsRow]).mockResolvedValueOnce([]);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiMemoria);
    const legacyMem = await handleCartografiaGenerateMomentoPost(createReq('memoria'), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const legacyMemJson = await legacyMem.json();

    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', true);
    const spyMem = vi.spyOn(cartografiaContextProvider, 'generatePedagogicalMemory');
    mockDb.mockResolvedValueOnce([samplePipsRow]).mockResolvedValueOnce([]);
    vi.mocked(generateWithRotation).mockResolvedValueOnce(aiMemoria);
    const orchMem = await handleCartografiaGenerateMomentoPost(createReq('memoria'), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const orchMemJson = await orchMem.json();

    expect(legacyMem.status).toBe(200);
    expect(orchMem.status).toBe(200);
    expect(spyMem).toHaveBeenCalledTimes(1);
    expect(Object.keys(orchMemJson).sort()).toEqual(Object.keys(legacyMemJson).sort());
    spyMem.mockRestore();
  });

  it('Ruta 15 (/api/pdf/cartografia/[id]): Paridad HTTP 200, cabeceras PDF y bytes %PDF entre legacy y CARTOGRAFIA_ORCHESTRATOR_V2', async () => {
    const createReq = () =>
      new NextRequest(`http://localhost:3000/api/pdf/cartografia/${samplePipsRow.id}`);

    // Legacy (OFF)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', false);
    mockDb.mockResolvedValueOnce([samplePipsRow]);
    const legacyRes = await handleCartografiaPdfGet(createReq(), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const legacyBytes = Buffer.from(await legacyRes.arrayBuffer());

    // Orchestrator (ON)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', true);
    const spyPdf = vi.spyOn(cartografiaContextProvider, 'renderPDF');
    mockDb.mockResolvedValueOnce([samplePipsRow]);
    const orchRes = await handleCartografiaPdfGet(createReq(), {
      params: Promise.resolve({ id: samplePipsRow.id }),
    });
    const orchBytes = Buffer.from(await orchRes.arrayBuffer());

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyPdf).toHaveBeenCalledTimes(1);
    expect(orchRes.headers.get('Content-Type')).toBe('application/pdf');
    expect(orchRes.headers.get('Content-Disposition')).toBe(legacyRes.headers.get('Content-Disposition'));
    expect(orchRes.headers.get('X-Quality-Score')).toBe(legacyRes.headers.get('X-Quality-Score'));
    expect(legacyBytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(orchBytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(orchBytes.byteLength).toBeGreaterThan(2000);
    spyPdf.mockRestore();
  });

  it('Ruta 16 (/api/pmc/zona-context): Paridad HTTP 200 y contexto territorial entre legacy y CARTOGRAFIA_ORCHESTRATOR_V2', async () => {
    const createReq = () =>
      new NextRequest('http://localhost:3000/api/pmc/zona-context?cct=21EBH0200X');

    // Legacy (OFF)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', false);
    mockDb.mockResolvedValueOnce([samplePipsRow]);
    const legacyRes = await handlePmcZonaContextGet(createReq());
    const legacyJson = await legacyRes.json();

    // Orchestrator (ON)
    setFeatureFlag('CARTOGRAFIA_ORCHESTRATOR_V2', true);
    const spyCtx = vi.spyOn(cartografiaContextProvider, 'exportContextForPmc');
    mockDb.mockResolvedValueOnce([samplePipsRow]);
    const orchRes = await handlePmcZonaContextGet(createReq());
    const orchJson = await orchRes.json();

    expect(legacyRes.status).toBe(200);
    expect(orchRes.status).toBe(200);
    expect(spyCtx).toHaveBeenCalledWith('21EBH0200X');
    expect(orchJson.found).toBe(true);
    expect(orchJson.found).toBe(legacyJson.found);
    expect(orchJson.zona.pipsProjectId).toBe(legacyJson.zona.pipsProjectId);
    expect(orchJson.plantel.cct).toBe(legacyJson.plantel.cct);
    spyCtx.mockRestore();
  });

  // ── SECCIÓN 10: CONMUTACIÓN STRANGLER 501↔200 EN ENDPOINTS N1 NUEVOS ────────
  it('Rutas N1 Strangler Fig (/api/pmc/[id]/import-paec y /api/schedules/{generate,validate,[id]/export}): 501 con flag OFF y 200 con flag ON', async () => {
    // 10a. POST /api/pmc/[id]/import-paec
    setFeatureFlag('PMC_ORCHESTRATOR_V2', false);
    const resImportOff = await handlePmcImportPaecPost(
      new NextRequest('http://localhost:3000/api/pmc/pmc-parity-1/import-paec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paecId: 'paec-parity-1' }),
      }),
      { params: Promise.resolve({ id: 'pmc-parity-1' }) }
    );
    expect(resImportOff.status).toBe(501);

    setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
    mockDb
      .mockResolvedValueOnce([
        {
          id: 'paec-parity-1',
          teacher_id: mockTeacher.id,
          project_name: 'Cuidado del Agua',
          problem_statement: 'Escasez hídrica',
          school_context: { schoolName: 'Héroes de la Patria', cct: '21EBH0200X' },
          community_context: { context: 'Comunidad Sierra Norte' },
        },
      ])
      .mockResolvedValueOnce([{ id: 'pmc-parity-1', diagnostico_comunidad: 'Diagnóstico base.' }])
      .mockResolvedValueOnce([]);
    const resImportOn = await handlePmcImportPaecPost(
      new NextRequest('http://localhost:3000/api/pmc/pmc-parity-1/import-paec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paecId: 'paec-parity-1' }),
      }),
      { params: Promise.resolve({ id: 'pmc-parity-1' }) }
    );
    expect(resImportOn.status).toBe(200);
    const importJson = await resImportOn.json();
    expect(importJson.success).toBe(true);
    expect(importJson.persistedToPmcId).toBe('pmc-parity-1');

    // 10b. POST /api/schedules/generate, /validate y GET /api/schedules/[id]/export (Excel + PDF)
    const sampleSchedule = {
      id: 'sched-n1-1',
      teacher_id: mockTeacher.id,
      school_name: 'Bachillerato Héroes',
      cct: '21EBH0200X',
      config: { diasLectivos: 5, horasPorDia: 6 },
      grupos: [{ id: 'g1', nombre: '1-A', semestre: 1 }],
      docentes: [{ id: 'd1', nombre: 'Prof. Juan' }],
      aulas: [{ id: 'a1', nombre: 'Salón 1', tipo: 'REGULAR' }],
      cargas: [{ id: 'c1', docenteId: 'd1', grupoId: 'g1', asignaturaId: 'asig1', uacName: 'Matemáticas I', horasSemanales: 2 }],
      celdas: [{ diaSemana: 1, periodo: 1, grupoId: 'g1', docenteId: 'd1', asignaturaId: 'asig1', aulaId: 'a1' }],
    };

    setFeatureFlag('HORARIOS_ORCHESTRATOR_V2', false);
    expect(
      (
        await handleSchedulesGeneratePost(
          new NextRequest('http://localhost:3000/api/schedules/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sampleSchedule),
          })
        )
      ).status
    ).toBe(501);
    expect(
      (
        await handleSchedulesValidatePost(
          new NextRequest('http://localhost:3000/api/schedules/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docentes: sampleSchedule.docentes, cargas: sampleSchedule.cargas }),
          })
        )
      ).status
    ).toBe(501);
    expect(
      (
        await handleSchedulesExportGet(
          new NextRequest('http://localhost:3000/api/schedules/sched-n1-1/export?format=excel'),
          { params: Promise.resolve({ id: 'sched-n1-1' }) }
        )
      ).status
    ).toBe(501);

    setFeatureFlag('HORARIOS_ORCHESTRATOR_V2', true);
    vi.mocked(resolverHorario).mockReturnValueOnce({
      exito: true,
      celdas: sampleSchedule.celdas,
      conflictos: [],
      metricas: {
        totalClasesProgramadas: 1,
        totalClasesRequeridas: 1,
        huecosDocentes: 0,
        huecosGrupos: 0,
        diasAisladosDocentes: 0,
        materiasSinDispersion: 1,
        bloquesDoblesExitosos: 0,
        softScore: 100,
        tiempoEjecucionMs: 5,
      },
    } as never);
    const resGenOn = await handleSchedulesGeneratePost(
      new NextRequest('http://localhost:3000/api/schedules/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          diasLectivos: 5,
          horasPorDia: 6,
          grupos: sampleSchedule.grupos,
          docentes: sampleSchedule.docentes,
          aulas: sampleSchedule.aulas,
          cargas: sampleSchedule.cargas,
        }),
      })
    );
    expect(resGenOn.status).toBe(200);
    expect((await resGenOn.json()).ok).toBe(true);

    const resValOn = await handleSchedulesValidatePost(
      new NextRequest('http://localhost:3000/api/schedules/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docentes: sampleSchedule.docentes,
          cargas: sampleSchedule.cargas,
          celdas: sampleSchedule.celdas,
        }),
      })
    );
    expect(resValOn.status).toBe(200);
    expect((await resValOn.json()).valid).toBe(true);

    vi.mocked(getScheduleById).mockResolvedValue(sampleSchedule as never);
    const resXlsx = await handleSchedulesExportGet(
      new NextRequest('http://localhost:3000/api/schedules/sched-n1-1/export?format=excel&vista=GRUPO'),
      { params: Promise.resolve({ id: 'sched-n1-1' }) }
    );
    expect(resXlsx.status).toBe(200);
    expect(resXlsx.headers.get('Content-Type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    const xlsxBytes = Buffer.from(await resXlsx.arrayBuffer());
    expect(xlsxBytes.subarray(0, 2).toString()).toBe('PK');
    expect(xlsxBytes.byteLength).toBeGreaterThan(2000);

    const resPdf = await handleSchedulesExportGet(
      new NextRequest('http://localhost:3000/api/schedules/sched-n1-1/export?format=pdf&vista=DOCENTE'),
      { params: Promise.resolve({ id: 'sched-n1-1' }) }
    );
    expect(resPdf.status).toBe(200);
    expect(resPdf.headers.get('Content-Type')).toBe('application/pdf');
    const pdfBytes = Buffer.from(await resPdf.arrayBuffer());
    expect(pdfBytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdfBytes.byteLength).toBeGreaterThan(1500);
  });

  // ── B-2 Seguridad: cuentas is_blocked=true rechazadas con 403 en las 3 rutas de horarios ──
  it('Observación B-2: /api/schedules/{generate,validate,[id]/export} rechazan con 403 ACCOUNT_BLOCKED a cuentas bloqueadas', async () => {
    setFeatureFlag('HORARIOS_ORCHESTRATOR_V2', true);
    vi.mocked(getTeacherByEmail).mockResolvedValue({
      ...mockTeacher,
      is_blocked: true,
    } as never);

    const resGen = await handleSchedulesGeneratePost(
      new NextRequest('http://localhost:3000/api/schedules/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    );
    expect(resGen.status).toBe(403);
    expect((await resGen.json()).code).toBe('ACCOUNT_BLOCKED');

    const resVal = await handleSchedulesValidatePost(
      new NextRequest('http://localhost:3000/api/schedules/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    );
    expect(resVal.status).toBe(403);
    expect((await resVal.json()).code).toBe('ACCOUNT_BLOCKED');

    const resExp = await handleSchedulesExportGet(
      new NextRequest('http://localhost:3000/api/schedules/sched-n1-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'sched-n1-1' }) }
    );
    expect(resExp.status).toBe(403);
    expect((await resExp.json()).code).toBe('ACCOUNT_BLOCKED');
  });
});
