/**
 * paec-db-status-constraint.test.ts
 * Verifica que `ensurePaecStatusConstraint` y `markPaecProjectIncomplete` sincronicen
 * y auto-reparen el CHECK constraint `paec_projects_status_check` ante entornos desactualizados
 * que arrojen SQLSTATE `violates check constraint "paec_projects_status_check"`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSql = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

import {
  PAEC_PROJECT_STATUSES,
  ensurePaecStatusConstraint,
  markPaecProjectIncomplete,
} from '@/lib/db/paec';

describe('paec_projects_status_check — Contrato DB y auto-reparación idempotente', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('expone exactamente los 4 estados canónicos incluyendo incomplete e in_progress', () => {
    expect(PAEC_PROJECT_STATUSES).toEqual(['draft', 'in_progress', 'incomplete', 'completed']);
  });

  it('auto-repara constraint legado y reintenta markPaecProjectIncomplete cuando PostgreSQL falla con paec_projects_status_check', async () => {
    let callIdx = 0;
    mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
      const q = Array.from(strings).join(' ');
      callIdx++;
      // 1) ensurePaecStatusConstraint initial probe -> simula constraint vigente cacheado,
      //    luego UPDATE falla simulando réplica/entorno legado con constraint viejo
      if (q.includes('pg_get_constraintdef')) {
        return [{ def: "CHECK ((status = ANY (ARRAY['draft'::text, 'completed'::text])))" }];
      }
      if (q.includes('DROP CONSTRAINT') || q.includes('ADD CONSTRAINT')) {
        return [];
      }
      if (q.includes("status = 'incomplete'")) {
        // Primera llamada UPDATE falla con el error exacto reportado en producción
        if (callIdx <= 4) {
          throw new Error('new row for relation "paec_projects" violates check constraint "paec_projects_status_check"');
        }
        return [
          {
            id: 'd4e09578-a26a-415d-af7f-9cbd3b6a9396',
            teacher_id: 'teacher-1',
            project_name: 'Comunidad Resiliente',
            problem_statement: 'Conductas de riesgo',
            cycle_type: 'annual',
            current_step: 6,
            status: 'incomplete',
            community_context: {},
            school_context: {},
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];
      }
      return [];
    });

    const result = await markPaecProjectIncomplete(
      'd4e09578-a26a-415d-af7f-9cbd3b6a9396',
      'teacher-1',
      6,
      'fase3_plan_operativo_a',
      [{ week: 'Semana 1', uac: 'Lengua y Comunicación I' }]
    );

    expect(result).not.toBeNull();
    expect(result?.status).toBe('incomplete');
    expect(result?.currentStep).toBe(6);

    const allQueries = mockSql.mock.calls.map((c) => Array.from(c[0] as TemplateStringsArray).join(' '));
    expect(allQueries.some((q) => q.includes('ADD CONSTRAINT paec_projects_status_check'))).toBe(true);
    expect(allQueries.filter((q) => q.includes("status = 'incomplete'")).length).toBeGreaterThanOrEqual(2);
  });

  it('evita DDL repetido si el constraint en BD ya contiene incomplete e in_progress', async () => {
    mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
      const q = Array.from(strings).join(' ');
      if (q.includes('pg_get_constraintdef')) {
        return [
          {
            def: "CHECK ((status = ANY (ARRAY['draft'::text, 'in_progress'::text, 'incomplete'::text, 'completed'::text])))",
          },
        ];
      }
      return [];
    });

    await ensurePaecStatusConstraint(true);
    const allQueries = mockSql.mock.calls.map((c) => Array.from(c[0] as TemplateStringsArray).join(' '));
    expect(allQueries.some((q) => q.includes('DROP CONSTRAINT'))).toBe(false);
    expect(allQueries.some((q) => q.includes('ADD CONSTRAINT'))).toBe(false);
  });
});
