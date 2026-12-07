/**
 * analytics-pipeline.test.ts
 * Tests unitarios para el Pipeline de Analítica y Agregaciones (PR 5.3a · Analytics P0)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 */

import { vi, describe, it, expect, beforeEach, beforeAll } from 'vitest';

const mockSqlExecute = vi.fn();
const mockSql = Object.assign(
  vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => mockSqlExecute(strings, ...values)),
  {
    transaction: vi.fn(async (cb: (sql: unknown) => unknown) => cb(mockSql)),
  }
);

vi.mock('@/lib/db', () => ({
  sql: () => mockSql,
  getTeacherByEmail: vi.fn(),
  getPlanningById: vi.fn(),
}));

vi.mock('@/lib/zone-sync-service', () => ({
  getZoneSupervisorDashboard: vi.fn(async () => ({
    zona: {
      id: 'z-004',
      nombre: 'Zona Escolar 004 — Puebla',
      supervisorName: 'Supervisor Test',
    },
    resumen: {
      totalPlanteles: 1,
      totalDocentes: 3,
      totalPlaneaciones: 5,
      pmcCompletados: 1,
      paecCompletados: 1,
      promedioCalidad: 86.4,
    },
    planteles: [
      {
        id: 'school-1',
        cct: '21EBH0001A',
        nombre: 'Plantel Puebla Oriente',
        municipio: 'Puebla',
        subsistema: 'BGE',
        directorNombre: 'Director 1',
        directorEmail: 'dir1@escuela.mx',
        docentes: 3,
        planeaciones: 5,
        pmc: { status: 'completed' },
        paec: { status: 'completed' },
        alertas: [],
      },
    ],
  })),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  PLANNING_QUALITY_COLUMNS,
  computePlanningQualityContentHash,
  ensurePlanningQualityColumns,
  ingestPlanningQuality,
  mapDbRowToQualityPlanning,
  resetPlanningQualitySchemaCache,
  triggerPlanningQualityIngestion,
} from '@/lib/analytics/pipeline';
import {
  getZoneAnalytics,
  getZoneTrendData,
} from '@/lib/analytics/aggregations';
import { emitDomainEvent, getRecentDomainEvents } from '@/lib/analytics/events';

const BASE_MOCK_PLANNING_ROW = {
  id: 'plan-test-1',
  teacher_id: 'teacher-uuid-1',
  uac_name: 'Pensamiento Matemático II',
  semester: 2,
  component: 'fundamental',
  curriculum_name: 'MCCEMS 2026',
  metodologia_activa: 'abproblemas',
  extracted_data: { totalHours: 54 },
  paec_context: 'Abastecimiento de agua en Tepeaca, Puebla',
  content_json: {
    sectionI: {
      uacName: 'Pensamiento Matemático II',
      schoolName: 'Plantel Tepeaca',
      totalHours: 54,
      metodologiaActiva: 'abproblemas',
    },
    sectionII: {
      retoSituado: {
        titulo: 'Reto Pluvial',
        verboInfinitivo: 'Diseñar',
        contextoLocal: 'en Tepeaca, Puebla',
        problematicaReal: 'para mitigar el desabasto y contaminación del agua potable',
        propositoCurricular:
          'aplicando los modelos matemáticos de cálculo de volúmenes de Pensamiento Matemático II',
        retoCompleto:
          'Diseñar un sistema de captación pluvial en Tepeaca, Puebla para mitigar el desabasto de agua aplicando Pensamiento Matemático II.',
      },
    },
    sectionIV: {
      activities: [
        {
          name: 'Bloque 1',
          order: 1,
          hours: 18,
          methodology: 'abproblemas',
          apertura: { activities: 'Problema detonante e indagación', processes: 'Análisis', materials: 'Guía' },
          ejecucion: { activities: 'Deliberación y propuesta de solución', processes: 'Cálculo', materials: 'Software' },
          conclusion: { activities: 'Socialización de resultados', processes: 'Evaluación', materials: 'Rúbrica' },
          saberes: {
            saber: 'Conceptos de volumen y área',
            saberHacer: 'Cálculo de captación pluvial',
            saberSer: 'Colaboración y responsabilidad ambiental',
          },
        },
        {
          name: 'Bloque 2',
          order: 2,
          hours: 18,
          methodology: 'abproblemas',
          apertura: { activities: 'Indagación comunitaria', processes: 'Análisis', materials: 'Guía' },
          ejecucion: { activities: 'Modelado de propuesta de solución', processes: 'Cálculo', materials: 'Software' },
          conclusion: { activities: 'Revisión entre pares', processes: 'Evaluación', materials: 'Rúbrica' },
          saberes: {
            saber: 'Funciones y proporciones',
            saberHacer: 'Prototipado de modelo',
            saberSer: 'Ética comunitaria',
          },
        },
        {
          name: 'Bloque 3',
          order: 3,
          hours: 18,
          methodology: 'abproblemas',
          apertura: { activities: 'Verificación de hipótesis', processes: 'Análisis', materials: 'Guía' },
          ejecucion: { activities: 'Validación técnica', processes: 'Cálculo', materials: 'Software' },
          conclusion: { activities: 'Presentación comunitaria', processes: 'Evaluación', materials: 'Rúbrica' },
          saberes: {
            saber: 'Interpretación de datos',
            saberHacer: 'Informe técnico final',
            saberSer: 'Trabajo en equipo',
          },
        },
      ],
    },
  },
  sequence_json: {},
  quality_score: null as number | null,
  quality_status: null as string | null,
  quality_checks: null as Record<string, unknown> | null,
  quality_content_hash: null as string | null,
  quality_evaluated_at: null as string | null,
};

describe('Fase 5 — Analytics Pipeline & Event Bus (PR 5.3a)', () => {
  beforeAll(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/sigpda_test');
  });

  beforeEach(() => {
    mockSqlExecute.mockReset();
    mockSqlExecute.mockResolvedValue([]);
    resetPlanningQualitySchemaCache();
    vi.clearAllMocks();
  });

  describe('1. ensurePlanningQualityColumns — Verificación solo lectura (0 DDL en runtime)', () => {
    it('consulta information_schema.columns sin ejecutar ALTER TABLE ni CREATE INDEX', async () => {
      mockSqlExecute.mockResolvedValueOnce(
        PLANNING_QUALITY_COLUMNS.map((column_name) => ({ column_name }))
      );

      const ready = await ensurePlanningQualityColumns();
      expect(ready).toBe(true);
      expect(mockSqlExecute).toHaveBeenCalledTimes(1);

      const [strings] = mockSqlExecute.mock.calls[0];
      const query = Array.isArray(strings) ? strings.join('') : String(strings);
      expect(query).toContain('information_schema.columns');
      expect(query.toUpperCase()).not.toContain('ALTER TABLE');
      expect(query.toUpperCase()).not.toContain('CREATE INDEX');
    });

    it('retorna false si faltan columnas migradas en BD', async () => {
      mockSqlExecute.mockResolvedValueOnce([{ column_name: 'quality_score' }]);
      const ready = await ensurePlanningQualityColumns();
      expect(ready).toBe(false);
    });
  });

  describe('2. Event Bus y domain_events (GAP-004)', () => {
    it('persiste un evento de dominio transaccionalmente en la base de datos', async () => {
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        if (q.includes('INSERT INTO domain_events')) {
          return Promise.resolve([
            {
              id: 'ev-123',
              event_type: 'planeacion_evaluated',
              aggregate_id: 'plan-abc-001',
              aggregate_type: 'planning',
              payload: { score: 92, status: 'excelente' },
              created_at: new Date().toISOString(),
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await emitDomainEvent({
        eventType: 'planeacion_evaluated',
        aggregateType: 'planning',
        aggregateId: 'plan-abc-001',
        payload: { score: 92, status: 'excelente' },
      });

      expect(result).not.toBeNull();
      expect(result?.id).toBe('ev-123');
      expect(result?.eventType).toBe('planeacion_evaluated');
    });

    it('recupera eventos de dominio históricos filtrados por aggregateType y aggregateId', async () => {
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        if (q.includes('SELECT id, event_type')) {
          return Promise.resolve([
            {
              id: 'ev-1',
              event_type: 'planeacion_evaluated',
              aggregate_id: 'plan-abc',
              aggregate_type: 'planning',
              payload: { score: 88 },
              created_at: new Date().toISOString(),
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const events = await getRecentDomainEvents({
        aggregateType: 'planning',
        aggregateId: 'plan-abc',
        limit: 10,
      });

      expect(events.length).toBe(1);
      expect(events[0].eventType).toBe('planeacion_evaluated');
      expect(events[0].payload).toEqual({ score: 88 });
    });
  });

  describe('3. Ingesta idempotente por quality_content_hash sin tocar updated_at (PR 5.3a)', () => {
    it('evalúa la planeación, persiste quality_content_hash y quality_evaluated_at, y NUNCA escribe updated_at', async () => {
      const executedQueries: string[] = [];
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM plannings') && q.includes('WHERE id =')) {
          return Promise.resolve([BASE_MOCK_PLANNING_ROW]);
        }
        return Promise.resolve([]);
      });

      const result = await ingestPlanningQuality('plan-test-1');

      expect(result).not.toBeNull();
      expect(result?.score).toBeGreaterThanOrEqual(0);
      expect(result?.score).toBeLessThanOrEqual(100);
      expect(result?.status).toBeDefined();
      expect(result?.skipped).toBe(false);
      expect(result?.contentHash).toMatch(/^[a-f0-9]{64}$/);

      const updateQuery = executedQueries.find((q) => q.includes('UPDATE plannings'));
      expect(updateQuery).toBeDefined();
      expect(updateQuery).toContain('quality_score =');
      expect(updateQuery).toContain('quality_status =');
      expect(updateQuery).toContain('quality_checks =');
      expect(updateQuery).toContain('quality_content_hash =');
      expect(updateQuery).toContain('quality_evaluated_at = NOW()');
      expect(updateQuery).not.toContain('updated_at');
      expect(executedQueries.some((q) => q.toUpperCase().includes('ALTER TABLE'))).toBe(false);
    });

    it('es idempotente respaldada en BD: si quality_content_hash coincide ejecuta 0 UPDATEs', async () => {
      const expectedHash = computePlanningQualityContentHash(
        mapDbRowToQualityPlanning(BASE_MOCK_PLANNING_ROW)
      );

      const alreadyEvaluatedRow = {
        ...BASE_MOCK_PLANNING_ROW,
        quality_score: 92,
        quality_status: 'excelente',
        quality_checks: {
          retoSituado: { score: 4 },
          tresSaberes: { coverageScore: 3 },
          coherenciaMetodologica: { isValid: true },
          horasPorCorte: { isValid: true },
        },
        quality_content_hash: expectedHash,
        quality_evaluated_at: '2026-12-03T12:00:00.000Z',
      };

      const executedQueries: string[] = [];
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM plannings')) {
          return Promise.resolve([alreadyEvaluatedRow]);
        }
        return Promise.resolve([]);
      });

      const result = await ingestPlanningQuality('plan-test-1');

      expect(result).not.toBeNull();
      expect(result?.skipped).toBe(true);
      expect(result?.score).toBe(92);
      expect(result?.contentHash).toBe(expectedHash);
      expect(executedQueries.filter((q) => q.includes('UPDATE plannings'))).toHaveLength(0);
      expect(executedQueries.filter((q) => q.includes('INSERT INTO domain_events'))).toHaveLength(0);
    });

    it('recalcula y actualiza cuando cambia el contenido pedagógico (nuevo hash)', async () => {
      const oldHash = '0'.repeat(64);
      const changedRow = {
        ...BASE_MOCK_PLANNING_ROW,
        quality_score: 50,
        quality_status: 'requiere_ajustes',
        quality_content_hash: oldHash,
        quality_evaluated_at: '2026-12-01T12:00:00.000Z',
      };

      const executedQueries: string[] = [];
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        executedQueries.push(q);
        if (q.includes('FROM plannings')) {
          return Promise.resolve([changedRow]);
        }
        return Promise.resolve([]);
      });

      const result = await ingestPlanningQuality('plan-test-1');

      expect(result?.skipped).toBe(false);
      expect(result?.contentHash).not.toBe(oldHash);
      expect(executedQueries.filter((q) => q.includes('UPDATE plannings'))).toHaveLength(1);
    });

    it('omite por completo lecturas y escrituras cuando isAutosave es true', async () => {
      const directResult = await ingestPlanningQuality('plan-test-1', undefined, {
        isAutosave: true,
      });
      const hookResult = await triggerPlanningQualityIngestion('plan-test-1', {
        isAutosave: true,
      });

      expect(directResult).toBeNull();
      expect(hookResult).toBeNull();
      expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('produce el mismo quality_content_hash ignorando orden de claves y auditorías volátiles', () => {
      const a = mapDbRowToQualityPlanning({
        ...BASE_MOCK_PLANNING_ROW,
        content_json: {
          ...BASE_MOCK_PLANNING_ROW.content_json,
          anexo12Audit: { score: 80 },
          dbepaAudit: { score: 90 },
        },
        sequence_json: {
          0: { blockIndex: 0, blockName: 'B1', hours: 18, sessions: [], updatedAt: '2026-12-01T00:00:00Z' },
        },
      });
      const b = mapDbRowToQualityPlanning({
        ...BASE_MOCK_PLANNING_ROW,
        content_json: {
          sectionIV: BASE_MOCK_PLANNING_ROW.content_json.sectionIV,
          sectionII: BASE_MOCK_PLANNING_ROW.content_json.sectionII,
          sectionI: BASE_MOCK_PLANNING_ROW.content_json.sectionI,
          anexo12Audit: { score: 99 },
        },
        sequence_json: {
          0: { blockIndex: 0, blockName: 'B1', hours: 18, sessions: [], updatedAt: '2026-12-03T18:00:00Z' },
        },
      });

      expect(computePlanningQualityContentHash(a)).toBe(computePlanningQualityContentHash(b));
    });

    it('falla abierto (retorna null sin lanzar) si las columnas quality_* aún no están migradas (42703)', async () => {
      const pgError = Object.assign(new Error('column "quality_content_hash" does not exist'), {
        code: '42703',
      });
      mockSqlExecute.mockRejectedValueOnce(pgError);

      await expect(ingestPlanningQuality('plan-test-1')).resolves.toBeNull();
    });

    it('retorna null si la planeación no existe en la base de datos', async () => {
      mockSqlExecute.mockResolvedValue([]);
      const result = await ingestPlanningQuality('plan-inexistente');
      expect(result).toBeNull();
    });
  });

  describe('4. Agregaciones Multinivel Zonales y Plantel (GAP-002)', () => {
    it('calcula métricas agregadas zonales a partir de registros consolidados', async () => {
      mockSqlExecute.mockImplementation((strings: TemplateStringsArray) => {
        const q = Array.isArray(strings) ? strings.join('') : String(strings);
        if (q.includes('FROM plannings p')) {
          return Promise.resolve([
            {
              id: 'plan-1',
              teacher_id: 't-1',
              quality_score: 86,
              quality_status: 'excelente',
              quality_checks: {
                retoSituado: { score: 4 },
                tresSaberes: { coverageScore: 3 },
                horasPorCorte: { isValid: true },
              },
              cct: '21EBH0001A',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const zoneMetrics = await getZoneAnalytics('sup-001');

      expect(zoneMetrics.zoneId).toBe('sup-001');
      expect(zoneMetrics.totalSchools).toBe(1);
      expect(zoneMetrics.totalPlannings).toBe(1);
      expect(zoneMetrics.avgQualityScore).toBe(86);
      expect(zoneMetrics.schools.length).toBe(1);
      expect(zoneMetrics.schools[0].cct).toBe('21EBH0001A');
    });

    it('genera tendencias cronológicas para visualización en Recharts', async () => {
      const trends = await getZoneTrendData('sup-001', 30);

      expect(Array.isArray(trends)).toBe(true);
      expect(trends.length).toBeGreaterThan(0);
      const sample = trends[0];
      expect(sample).toHaveProperty('date');
      expect(sample).toHaveProperty('qualityScore');
      expect(sample).toHaveProperty('coberturaPct');
    });

    it('relanza errores SQL en getZoneAnalytics (fail-loud) en lugar de devolver ceros en silencio', async () => {
      const pgError = Object.assign(new Error('column "quality_score" does not exist'), {
        code: '42703',
      });
      mockSqlExecute.mockRejectedValueOnce(pgError);

      await expect(getZoneAnalytics('sup-001')).rejects.toThrow('column "quality_score" does not exist');
    });
  });
});
