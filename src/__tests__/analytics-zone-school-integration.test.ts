/**
 * analytics-zone-school-integration.test.ts
 * Pruebas de integración reales (sin mockear aggregations.ts) para:
 * - GET /api/analytics/v1/zone/[zoneId]
 * - GET /api/analytics/v1/school/[schoolId]
 * - Hooks de ingesta de calidad en PUT /api/plannings/[id], POST /api/planeaciones/evaluar
 *   y PUT /api/planeaciones/[id]/secuencia (incluyendo omisión en autosave)
 * - Guardas fail-closed del CLI scripts/backfill-planning-quality.ts
 *
 * SIGPDA-EMS · PR 5.3a (Analytics P0)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockSqlExecute = vi.fn();
const mockSql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) =>
  mockSqlExecute(strings, ...values)
);

const mockUpdatePlanningContent = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockAuth = vi.fn();
const mockIsAdmin = vi.fn();
const mockGetSubscriptionStatus = vi.fn();
const mockEvaluarPlaneacion = vi.fn();
const mockRecordPlanningVersion = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerError = vi.fn();

vi.mock('@/lib/db', () => ({
  sql: () => mockSql,
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: vi.fn(),
  deletePlanning: vi.fn(),
  updatePlanningContent: (...args: unknown[]) => mockUpdatePlanningContent(...args),
}));

vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/admin-unified', () => ({
  isAdmin: (...args: unknown[]) => mockIsAdmin(...args),
}));

vi.mock('@/lib/subscription-gate', () => ({
  getSubscriptionStatus: (...args: unknown[]) => mockGetSubscriptionStatus(...args),
}));

vi.mock('@/lib/planeaciones-evaluator', () => ({
  evaluarPlaneacion: (...args: unknown[]) => mockEvaluarPlaneacion(...args),
}));

vi.mock('@/lib/planning/planning-versions', () => ({
  recordPlanningVersion: (...args: unknown[]) => mockRecordPlanningVersion(...args),
}));

vi.mock('@/lib/zone-sync-service', () => ({
  getZoneSupervisorDashboard: vi.fn(async (supervisorId: string) => ({
    zona: {
      id: supervisorId,
      nombre: 'Zona Escolar 004 — Puebla',
      supervisorName: 'Supervisora Integración',
    },
    resumen: {
      totalPlanteles: 2,
      totalDocentes: 4,
      totalPlaneaciones: 3,
      pmcCompletados: 2,
      paecCompletados: 1,
      promedioCalidad: 0,
    },
    planteles: [
      {
        id: 'school-a',
        cct: '21EBH0200X',
        nombre: 'BGE Héroes de la Patria',
        municipio: 'Venustiano Carranza',
        subsistema: 'BGE',
        directorNombre: 'Dir A',
        directorEmail: 'dira@sep.gob.mx',
        pmc: { status: 'completed' },
        paec: { status: 'completed' },
        alertas: [],
      },
      {
        id: 'school-b',
        cct: '21EBH0201W',
        nombre: 'BGE Sierra Norte',
        municipio: 'Xicotepec',
        subsistema: 'BGE',
        directorNombre: 'Dir B',
        directorEmail: 'dirb@sep.gob.mx',
        pmc: { status: 'completed' },
        paec: { status: 'draft' },
        alertas: ['Falta firma PAEC'],
      },
    ],
  })),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
    debug: vi.fn(),
  },
}));

import { GET as getZoneHandler } from '@/app/api/analytics/v1/zone/[zoneId]/route';
import { GET as getSchoolHandler } from '@/app/api/analytics/v1/school/[schoolId]/route';
import { PUT as putPlanningHandler } from '@/app/api/plannings/[id]/route';
import { POST as postEvaluarHandler } from '@/app/api/planeaciones/evaluar/route';
import { PUT as putSecuenciaHandler } from '@/app/api/planeaciones/[id]/secuencia/route';
import {
  assertBackfillApplyAuthorized,
  assertBackfillSchemaReady,
  parseBackfillArgs,
  runBackfillPlanningQuality,
  type BackfillSchemaStatus,
} from '../../scripts/backfill-planning-quality';

const SAMPLE_PLANNING_ID = '11111111-2222-3333-4444-555555555555';

const SAMPLE_PLANNING_DB_ROW = {
  id: SAMPLE_PLANNING_ID,
  teacher_id: 'teacher-1',
  teacher_name: 'Docente Test',
  teacher_email: 'docente@sep.gob.mx',
  uac_name: 'Cultura Digital I',
  semester: 1,
  component: 'fundamental',
  curriculum_name: 'MCCEMS 2026',
  metodologia_activa: 'abp',
  extracted_data: { totalHours: 54 },
  paec_context: 'Brecha digital comunitaria en Venustiano Carranza, Puebla',
  content_json: {
    sectionI: {
      uacName: 'Cultura Digital I',
      schoolName: 'BGE Héroes de la Patria',
      schoolMunicipality: 'Venustiano Carranza',
      totalHours: 54,
      metodologiaActiva: 'abp',
    },
    sectionII: {
      retoSituado: {
        titulo: 'Reto Digital Comunitario',
        verboInfinitivo: 'Diseñar',
        contextoLocal: 'en Venustiano Carranza, Puebla',
        problematicaReal: 'para reducir la brecha digital y desinformación comunitaria',
        propositoCurricular: 'aplicando ciudadanía digital y herramientas de Cultura Digital I',
        retoCompleto:
          'Diseñar una guía digital interactiva en Venustiano Carranza, Puebla para reducir la brecha digital y desinformación comunitaria aplicando Cultura Digital I.',
      },
    },
    sectionIV: {
      activities: [1, 2, 3].map((order) => ({
        name: `Bloque ${order}`,
        order,
        hours: 18,
        methodology: 'abp',
        apertura: { activities: 'Problema comunitario e indagación', processes: 'Análisis', materials: 'Guía' },
        ejecucion: { activities: 'Desarrollo de prototipo y solución del proyecto', processes: 'Práctica', materials: 'Equipo' },
        conclusion: { activities: 'Difusión del producto integrador', processes: 'Evaluación', materials: 'Rúbrica' },
        saberes: {
          saber: 'Ciudadanía digital y normativa de datos',
          saberHacer: 'Diseño de material digital accesible',
          saberSer: 'Ética digital y colaboración',
        },
      })),
    },
  },
  sequence_json: {},
  evaluation_json: null,
  quality_score: null,
  quality_status: null,
  quality_checks: null,
  quality_content_hash: null,
  quality_evaluated_at: null,
};

describe('PR 5.3a — Integración Analytics Zone/School, Hooks de Rutas Reales y Backfill Fail-Closed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSqlExecute.mockReset();
    mockSqlExecute.mockResolvedValue([]);
    mockRecordPlanningVersion.mockResolvedValue({
      id: 'ver-1',
      version_number: 1,
      sha256_hash: 'hash-v1',
    });
  });

  describe('1. GET /api/analytics/v1/zone/[zoneId] y /school/[schoolId] (sin mockear aggregations)', () => {
    it('devuelve métricas reales de zona (avgQualityScore, retoSituado y tresSaberes) sin errores SQL silenciados', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'supervisor@seppuebla.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'sup-04', role: 'supervisor' });
      mockIsAdmin.mockResolvedValueOnce(false);

      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        if (q.includes('FROM plannings p') && q.includes('JOIN teachers t')) {
          return Promise.resolve([
            {
              id: 'p-1',
              teacher_id: 't-1',
              quality_score: 92,
              quality_status: 'excelente',
              quality_checks: {
                retoSituado: { score: 4 },
                tresSaberes: { coverageScore: 3 },
                horasPorCorte: { isValid: true },
              },
              cct: '21EBH0200X',
            },
            {
              id: 'p-2',
              teacher_id: 't-2',
              quality_score: 80,
              quality_status: 'aprobada',
              quality_checks: {
                retoSituado: { score: 4 },
                tresSaberes: { coverageScore: 3 },
                horasPorCorte: { isValid: true },
              },
              cct: '21EBH0200X',
            },
            {
              id: 'p-3',
              teacher_id: 't-3',
              quality_score: 68,
              quality_status: 'requiere_ajustes',
              quality_checks: {
                retoSituado: { score: 2 },
                tresSaberes: { coverageScore: 2 },
                horasPorCorte: { isValid: false },
              },
              cct: '21EBH0201W',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const req = new NextRequest('http://localhost:3000/api/analytics/v1/zone/current?days=30');
      const res = await getZoneHandler(req, { params: Promise.resolve({ zoneId: 'current' }) });

      expect(res.status).toBe(200);
      const body = await res.json();

      // Cero warnings silenciados por columnas faltantes
      expect(mockLoggerWarn).not.toHaveBeenCalled();

      // Métricas zonales reales calculadas por aggregations.ts
      expect(body.zone.totalPlannings).toBe(3);
      expect(body.zone.avgQualityScore).toBe(80); // (92 + 80 + 68) / 3 = 80
      expect(body.zone.retoSituadoCumplimientoPct).toBe(67); // 2/3
      expect(body.zone.tresSaberesCoberturaPct).toBe(67); // 2/3
      expect(body.zone.horasCorteBalancePct).toBe(67); // 2/3

      const schoolA = body.zone.schools.find((s: { cct: string }) => s.cct === '21EBH0200X');
      expect(schoolA.totalPlannings).toBe(2);
      expect(schoolA.avgQualityScore).toBe(86);
      expect(schoolA.retoSituadoPct).toBe(100);
      expect(schoolA.tresSaberesPct).toBe(100);
    });

    it('devuelve desglose y resumen real en /api/analytics/v1/school/[schoolId]', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'admin-1', role: 'administrador' });
      mockIsAdmin.mockResolvedValueOnce(true);

      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        if (q.includes('FROM plannings p')) {
          return Promise.resolve([
            {
              id: 'p-1',
              uac_name: 'Cultura Digital I',
              semester: 1,
              component: 'fundamental',
              quality_score: 94,
              quality_status: 'excelente',
              quality_checks: {
                retoSituado: { score: 4 },
                tresSaberes: { coverageScore: 3 },
                horasPorCorte: { isValid: true },
              },
              quality_evaluated_at: '2026-12-03T12:00:00.000Z',
              created_at: '2026-11-01T00:00:00.000Z',
              updated_at: '2026-12-01T00:00:00.000Z',
              teacher_id: 't-1',
              teacher_name: 'Docente A',
              teacher_email: 'a@sep.gob.mx',
            },
            {
              id: 'p-2',
              uac_name: 'Pensamiento Matemático I',
              semester: 1,
              component: 'fundamental',
              quality_score: 76,
              quality_status: 'aprobada',
              quality_checks: {
                retoSituado: { score: 3 },
                tresSaberes: { coverageScore: 3 },
                horasPorCorte: { isValid: true },
              },
              quality_evaluated_at: '2026-12-03T12:05:00.000Z',
              created_at: '2026-11-02T00:00:00.000Z',
              updated_at: '2026-12-01T00:00:00.000Z',
              teacher_id: 't-2',
              teacher_name: 'Docente B',
              teacher_email: 'b@sep.gob.mx',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const req = new NextRequest('http://localhost:3000/api/analytics/v1/school/21EBH0200X');
      const res = await getSchoolHandler(req, { params: Promise.resolve({ schoolId: '21EBH0200X' }) });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.cct).toBe('21EBH0200X');
      expect(body.planningsCount).toBe(2);
      expect(body.summary).toEqual({
        scoredPlanningsCount: 2,
        avgQualityScore: 85,
        retoSituadoApproved: 1,
        tresSaberesApproved: 2,
        balancedHoursCount: 2,
      });
    });

    it('camino de error (fail-loud): /api/analytics/v1/zone/[zoneId] retorna HTTP 500 y logger.error si falla SQL en lugar de ceros', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'supervisor@seppuebla.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'sup-04', role: 'supervisor' });
      mockIsAdmin.mockResolvedValueOnce(false);

      const pgError = Object.assign(new Error('column p.quality_score does not exist'), {
        code: '42703',
      });
      mockSqlExecute.mockRejectedValueOnce(pgError);

      const req = new NextRequest('http://localhost:3000/api/analytics/v1/zone/current?days=30');
      const res = await getZoneHandler(req, { params: Promise.resolve({ zoneId: 'current' }) });

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toContain('quality_score');
      expect(mockLoggerError).toHaveBeenCalled();
    });

    it('camino de error (fail-loud): /api/analytics/v1/school/[schoolId] retorna HTTP 500 y logger.error si falla SQL', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'admin-1', role: 'administrador' });
      mockIsAdmin.mockResolvedValueOnce(true);

      const pgError = Object.assign(new Error('column p.quality_evaluated_at does not exist'), {
        code: '42703',
      });
      mockSqlExecute.mockRejectedValueOnce(pgError);

      const req = new NextRequest('http://localhost:3000/api/analytics/v1/school/21EBH0200X');
      const res = await getSchoolHandler(req, { params: Promise.resolve({ schoolId: '21EBH0200X' }) });

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toContain('quality_evaluated_at');
      expect(mockLoggerError).toHaveBeenCalled();
    });
  });

  describe('2. Hooks en rutas reales (PUT /api/plannings/[id], /evaluar, /secuencia)', () => {
    it('PUT /api/plannings/[id] dispara ingesta en guardado explícito y la omite en isAutosave=true', async () => {
      const executedQueries: string[] = [];
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM plannings') && q.includes('quality_content_hash')) {
          return Promise.resolve([SAMPLE_PLANNING_DB_ROW]);
        }
        return Promise.resolve([]);
      });

      mockAuth.mockResolvedValue({ user: { email: 'docente@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({ id: 'teacher-1', email: 'docente@sep.gob.mx' });
      mockGetSubscriptionStatus.mockResolvedValue({ isAdmin: false, hasActiveSubscription: true });
      mockUpdatePlanningContent.mockResolvedValue({ id: SAMPLE_PLANNING_ID });

      // 1) Autosave parcial: NO dispara SELECT/UPDATE de calidad
      const autosaveReq = new NextRequest(`http://localhost:3000/api/plannings/${SAMPLE_PLANNING_ID}`, {
        method: 'PUT',
        body: JSON.stringify({
          content_json: SAMPLE_PLANNING_DB_ROW.content_json,
          isAutosave: true,
        }),
      });
      const autosaveRes = await putPlanningHandler(autosaveReq, {
        params: Promise.resolve({ id: SAMPLE_PLANNING_ID }),
      });
      expect(autosaveRes.status).toBe(200);
      expect(executedQueries.filter((q) => q.includes('quality_content_hash'))).toHaveLength(0);

      // 2) Guardado explícito: SÍ dispara ingesta sin tocar updated_at
      const explicitReq = new NextRequest(`http://localhost:3000/api/plannings/${SAMPLE_PLANNING_ID}`, {
        method: 'PUT',
        body: JSON.stringify({
          content_json: SAMPLE_PLANNING_DB_ROW.content_json,
          isAutosave: false,
        }),
      });
      const explicitRes = await putPlanningHandler(explicitReq, {
        params: Promise.resolve({ id: SAMPLE_PLANNING_ID }),
      });
      expect(explicitRes.status).toBe(200);
      const qualityUpdates = executedQueries.filter(
        (q) => q.includes('UPDATE plannings') && q.includes('quality_content_hash =')
      );
      expect(qualityUpdates).toHaveLength(1);
      expect(qualityUpdates[0]).not.toContain('updated_at');
    });

    it('POST /api/planeaciones/evaluar dispara ingesta de calidad tras persistir evaluation_json', async () => {
      const executedQueries: string[] = [];
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@sep.gob.mx', name: 'Docente Test' } });
      mockIsAdmin.mockResolvedValueOnce(false);
      mockEvaluarPlaneacion.mockResolvedValueOnce({
        puntajeTotal: 290,
        puntajeMaximo: 300,
        nivelCumplimiento: 'COMPLETO',
      });

      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM teachers t')) {
          return Promise.resolve([
            { id: 'teacher-1', name: 'Docente Test', role: 'docente', sub_status: 'active' },
          ]);
        }
        if (q.includes('FROM plannings p') && q.includes('JOIN teachers t')) {
          return Promise.resolve([SAMPLE_PLANNING_DB_ROW]);
        }
        if (q.includes('FROM plannings') && q.includes('quality_content_hash')) {
          return Promise.resolve([SAMPLE_PLANNING_DB_ROW]);
        }
        return Promise.resolve([]);
      });

      const req = new Request('http://localhost:3000/api/planeaciones/evaluar', {
        method: 'POST',
        body: JSON.stringify({
          planningId: SAMPLE_PLANNING_ID,
          textoPlanificacion:
            'Texto completo de la planeación didáctica con más de cincuenta caracteres para evaluación oficial.',
        }),
      });

      const res = await postEvaluarHandler(req);
      expect(res.status).toBe(200);

      const qualityUpdates = executedQueries.filter(
        (q) => q.includes('UPDATE plannings') && q.includes('quality_content_hash =')
      );
      expect(qualityUpdates).toHaveLength(1);
      expect(qualityUpdates[0]).not.toContain('updated_at');
    });

    it('PUT /api/planeaciones/[id]/secuencia dispara ingesta de calidad tras persistir sequence_json', async () => {
      const executedQueries: string[] = [];
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@sep.gob.mx' } });
      mockIsAdmin.mockResolvedValueOnce(false);

      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM plannings p') && q.includes('LEFT JOIN teachers')) {
          return Promise.resolve([SAMPLE_PLANNING_DB_ROW]);
        }
        if (q.includes('FROM plannings') && q.includes('quality_content_hash')) {
          return Promise.resolve([SAMPLE_PLANNING_DB_ROW]);
        }
        return Promise.resolve([]);
      });

      const req = new NextRequest(
        `http://localhost:3000/api/planeaciones/${SAMPLE_PLANNING_ID}/secuencia`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            blockIndex: 0,
            sessions: [
              {
                sessionNum: 1,
                totalSessions: 1,
                phase: 'Apertura',
                title: 'Sesión 1',
                teachingActivity: 'Encuadre contextualizado',
                learningActivity: 'Diagnóstico situado',
                evidence: 'Ficha diagnóstica',
                evaluation: 'Lista de cotejo',
              },
            ],
          }),
        }
      );

      const res = await putSecuenciaHandler(req, {
        params: Promise.resolve({ id: SAMPLE_PLANNING_ID }),
      });
      expect(res.status).toBe(200);

      const qualityUpdates = executedQueries.filter(
        (q) => q.includes('UPDATE plannings') && q.includes('quality_content_hash =')
      );
      expect(qualityUpdates).toHaveLength(1);
      expect(qualityUpdates[0]).not.toContain('updated_at');
    });
  });

  describe('3. Guardas fail-closed de scripts/backfill-planning-quality.ts', () => {
    it('por defecto usa dry-run y rechaza --apply sin --confirm-write', () => {
      const defaultOpts = parseBackfillArgs([]);
      expect(defaultOpts.mode).toBe('dry-run');
      expect(() => assertBackfillApplyAuthorized(defaultOpts)).not.toThrow();

      const applyWithoutConfirm = parseBackfillArgs(['--apply']);
      expect(applyWithoutConfirm.mode).toBe('apply');
      expect(() => assertBackfillApplyAuthorized(applyWithoutConfirm)).toThrow(/--confirm-write/);

      const applyWithConfirm = parseBackfillArgs(['--apply', '--confirm-write', '--limit', '10']);
      expect(applyWithConfirm.limit).toBe(10);
      expect(() => assertBackfillApplyAuthorized(applyWithConfirm)).not.toThrow();
    });

    it('rechaza combinación inválida --dry-run + --apply y falla cerrado si falta trigger seguro o columnas', () => {
      expect(() => parseBackfillArgs(['--dry-run', '--apply'])).toThrow(/No se puede combinar/);

      expect(() =>
        assertBackfillSchemaReady({
          presentColumns: ['quality_score'],
          missingColumns: ['quality_status', 'quality_checks', 'quality_content_hash', 'quality_evaluated_at'],
          allQualityColumnsPresent: false,
          triggerFunctionName: 'update_updated_at',
          safeUpdatedAtTriggerPresent: false,
        })
      ).toThrow(/faltan columnas/);

      expect(() =>
        assertBackfillSchemaReady({
          presentColumns: [
            'quality_checks',
            'quality_content_hash',
            'quality_evaluated_at',
            'quality_score',
            'quality_status',
          ],
          missingColumns: [],
          allQualityColumnsPresent: true,
          triggerFunctionName: 'update_updated_at',
          safeUpdatedAtTriggerPresent: false,
        })
      ).toThrow(/update_plannings_updated_at/);
    });

    it('ejecuta el camino --apply --confirm-write: 1ra pasada escribe sin mutar updated_at y 2da pasada es 100 % idempotente', async () => {
      const readySchema: BackfillSchemaStatus = {
        presentColumns: [
          'quality_checks',
          'quality_content_hash',
          'quality_evaluated_at',
          'quality_score',
          'quality_status',
        ],
        missingColumns: [],
        allQualityColumnsPresent: true,
        triggerFunctionName: 'update_plannings_updated_at',
        safeUpdatedAtTriggerPresent: true,
      };

      const rows = [
        { ...SAMPLE_PLANNING_DB_ROW, id: 'p-apply-1', updated_at: '2026-12-01T10:00:00.000Z' },
        { ...SAMPLE_PLANNING_DB_ROW, id: 'p-apply-2', updated_at: '2026-12-02T10:00:00.000Z' },
      ];
      const persistedIds = new Set<string>();

      const makeDeps = (mutateUpdatedAt = false) => ({
        inspectSchemaStatus: vi.fn(async () => readySchema),
        fetchPlanningRows: vi.fn(async () => rows),
        fetchUpdatedAtByIds: vi.fn(async () =>
          rows.map((r, idx) => ({
            id: r.id,
            updated_at:
              mutateUpdatedAt && idx === 0 ? '2026-12-03T18:00:00.000Z' : r.updated_at,
          }))
        ),
        ingestPlanning: vi.fn(async (planningId: string) => {
          const alreadyWritten = persistedIds.has(planningId);
          persistedIds.add(planningId);
          return {
            score: 92,
            status: 'excelente' as const,
            retoSituadoOk: true,
            tresSaberesOk: true,
            coherenciaOk: true,
            horasOk: true,
            evaluatedAt: '2026-12-03T18:00:00.000Z',
            contentHash: 'a'.repeat(64),
            skipped: alreadyWritten,
          };
        }),
      });

      // 1ra pasada --apply --confirm-write: escribe 2 filas, 0 mutaciones de updated_at
      const pass1 = await runBackfillPlanningQuality(
        parseBackfillArgs(['--apply', '--confirm-write']),
        makeDeps(false)
      );
      expect(pass1.mode).toBe('apply');
      expect(pass1.writesToNeon).toBe(2);
      expect(pass1.updatedCount).toBe(2);
      expect(pass1.skippedByHashCount).toBe(0);
      expect(pass1.updatedAtMutatedCount).toBe(0);
      expect(pass1.errorCount).toBe(0);

      // 2da pasada --apply --confirm-write: 100 % idempotente (0 escrituras, 2 skipped)
      const pass2 = await runBackfillPlanningQuality(
        parseBackfillArgs(['--apply', '--confirm-write']),
        makeDeps(false)
      );
      expect(pass2.writesToNeon).toBe(0);
      expect(pass2.updatedCount).toBe(0);
      expect(pass2.skippedByHashCount).toBe(2);
      expect(pass2.updatedAtMutatedCount).toBe(0);

      // Regresión: si un trigger defectuoso muta updated_at, updatedAtMutatedCount lo detecta
      const brokenTriggerRun = await runBackfillPlanningQuality(
        parseBackfillArgs(['--apply', '--confirm-write']),
        makeDeps(true)
      );
      expect(brokenTriggerRun.updatedAtMutatedCount).toBe(1);
    });
  });
});
