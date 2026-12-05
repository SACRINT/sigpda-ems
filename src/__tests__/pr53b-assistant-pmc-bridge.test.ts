/**
 * pr53b-assistant-pmc-bridge.test.ts
 * Pruebas unitarias e integración para PR 5.3b:
 * - Puente transversal SAPCU (cross-program-context + prompt-builder)
 * - Puente PMC por CCT individual y por lote de zona (pmc-zone-bridge)
 * - Integración end-to-end en /api/assistant/chat, /api/pmc/zona-context,
 *   /api/paec/zona-context y /api/supervisor-escuelas/dashboard
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const {
  mockAuth,
  mockIsAdmin,
  mockGetTeacherByEmail,
  mockGenerateWithRotation,
  mockSqlState,
  mockSqlFn,
  mockLogger,
} = vi.hoisted(() => {
  const state = {
    teachersRows: [] as Record<string, unknown>[],
    pmcRows: [] as Record<string, unknown>[],
    pipsRows: [] as Record<string, unknown>[],
    paecRows: [] as Record<string, unknown>[],
    supervisorEscuelasRows: [] as Record<string, unknown>[],
    shouldThrow: false,
    pmcShouldThrow: false,
    teachersShouldThrow: false,
  };

  const sqlFn = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (state.shouldThrow) {
      return Promise.reject(new Error('Simulated Neon Failure'));
    }
    const q = strings.join('?').toLowerCase();
    if (q.includes('from teachers')) {
      if (state.teachersShouldThrow) {
        return Promise.reject(new Error('Simulated Teachers Read Failure'));
      }
      return Promise.resolve(state.teachersRows);
    }
    if (q.includes('from pmc_projects')) {
      if (state.pmcShouldThrow) {
        return Promise.reject(new Error('Simulated PMC Query Timeout'));
      }
      const firstVal = values[0];
      if (typeof firstVal === 'string') {
        const target = firstVal.trim().toUpperCase();
        return Promise.resolve(
          state.pmcRows.filter((r) => String(r.school_cct || '').trim().toUpperCase() === target)
        );
      }
      if (Array.isArray(firstVal)) {
        const set = new Set(firstVal.map((c) => String(c).trim().toUpperCase()));
        return Promise.resolve(
          state.pmcRows.filter((r) => set.has(String(r.school_cct || '').trim().toUpperCase()))
        );
      }
      return Promise.resolve(state.pmcRows);
    }
    if (q.includes('from pips_projects')) {
      const firstVal = values[0];
      if (q.includes('jsonb_array_elements') && typeof firstVal === 'string') {
        const target = firstVal.trim().toUpperCase();
        return Promise.resolve(
          state.pipsRows.filter((row) => {
            const planteles = Array.isArray(row.planteles_json)
              ? (row.planteles_json as Array<Record<string, unknown>>)
              : [];
            return planteles.some(
              (p) => String(p.cct || '').trim().toUpperCase() === target
            );
          })
        );
      }
      return Promise.resolve(state.pipsRows);
    }
    if (q.includes('from paec_projects')) {
      return Promise.resolve(state.paecRows);
    }
    if (q.includes('from supervisor_escuelas')) {
      return Promise.resolve(state.supervisorEscuelasRows);
    }
    return Promise.resolve([]);
  });

  return {
    mockAuth: vi.fn(),
    mockIsAdmin: vi.fn(),
    mockGetTeacherByEmail: vi.fn(),
    mockGenerateWithRotation: vi.fn(),
    mockSqlState: state,
    mockSqlFn: sqlFn,
    mockLogger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/admin-unified', () => ({
  isAdmin: (...args: unknown[]) => mockIsAdmin(...args),
}));

vi.mock('@/lib/db', () => ({
  sql: () => mockSqlFn,
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
}));

vi.mock('@/lib/db/client', () => ({
  sql: () => mockSqlFn,
}));

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
}));

vi.mock('@/lib/logger', () => ({
  logger: mockLogger,
}));

import {
  buildUnauthorizedCctError,
  buildZonaContextPayload,
  loadPmcSummary,
  loadPmcSummariesByCcts,
  loadZoneAndPmcContext,
  resolveAuthenticatedTeacherCct,
  resolveAuthorizedCctForUser,
} from '@/lib/pmc-zone-bridge';
import {
  buildCrossProgramContext,
  formatCrossProgramPromptSection,
  formatZonaLabel,
} from '@/lib/assistant/cross-program-context';
import {
  generateQuickActions,
  buildSystemPrompt,
  buildUserPromptWithContext,
} from '@/lib/assistant/prompt-builder';
import { POST as postAssistantChat } from '@/app/api/assistant/chat/route';
import { GET as getPmcZonaContext } from '@/app/api/pmc/zona-context/route';
import { GET as getPaecZonaContext } from '@/app/api/paec/zona-context/route';
import { GET as getSupervisorDashboard } from '@/app/api/supervisor-escuelas/dashboard/route';
import type { ContextoAsistente } from '@/types/assistant';

describe('PR 5.3b — Cross-Program SAPCU & PMC Zone Bridge', () => {
  const prevDbUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSqlState.teachersRows = [];
    mockSqlState.pmcRows = [];
    mockSqlState.pipsRows = [];
    mockSqlState.paecRows = [];
    mockSqlState.supervisorEscuelasRows = [];
    mockSqlState.shouldThrow = false;
    mockSqlState.pmcShouldThrow = false;
    mockSqlState.teachersShouldThrow = false;
    mockIsAdmin.mockResolvedValue(false);
    process.env.DATABASE_URL = 'postgresql://mock-neon-pr53b/test';
  });

  afterEach(() => {
    if (prevDbUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = prevDbUrl;
    }
  });

  describe('1. PMC Zone Bridge (cero legítimo y consultas por lote CCT)', () => {
    it('preserva indicadores en 0 y omite únicamente valores nulos/vacíos en loadPmcSummary', async () => {
      mockSqlState.pmcRows = [
        {
          id: 'pmc-zero-1',
          school_name: 'Bachillerato Sin Deserción',
          school_cct: '21ebh0042z',
          school_zone: 'Zona 004',
          status: 'completed',
          current_step: 8,
          ciclo_escolar: '2026-2027',
          director_name: 'Mtra. Elena Vázquez',
          indicadores_academicos: {
            matricula: 0,
            abandono_ant: 0,
            et_ant: 100,
            reprobacion_ant: 0,
            aprobacion_ant: '',
          },
          categorias_priorizadas: [{ id: 'cat-1' }],
          updated_at: '2026-10-01T12:00:00Z',
        },
      ];

      const summary = await loadPmcSummary(' 21ebh0042z ');
      expect(summary.found).toBe(true);
      expect(summary.schoolCct).toBe('21EBH0042Z');
      expect(summary.indicadoresAcademicos?.matricula).toBe(0);
      expect(summary.indicadoresAcademicos?.abandono_ant).toBe(0);
      expect(summary.indicadoresAcademicos?.et_ant).toBe(100);
      expect(summary.indicadoresAcademicos?.reprobacion_ant).toBe(0);
      expect(summary.indicadoresAcademicos?.aprobacion_ant).toBeUndefined();
      expect(summary.updatedAt).toBe('2026-10-01T12:00:00.000Z');

      mockSqlState.pmcRows = [
        {
          id: 'pmc-bad-date',
          school_cct: '21EBH0099Z',
          status: 'draft',
          current_step: 2,
          updated_at: 'fecha-corrupta-no-iso',
        },
      ];
      const badDateSummary = await loadPmcSummary('21EBH0099Z');
      expect(badDateSummary.found).toBe(true);
      expect(badDateSummary.updatedAt).toBeUndefined();
    });

    it('loadPmcSummariesByCcts consolida múltiples CCTs, marca faltantes y tolera error SQL', async () => {
      expect(await loadPmcSummariesByCcts([])).toEqual({});

      mockSqlState.pmcRows = [
        {
          id: 'pmc-a',
          school_cct: '21EBH0001A',
          school_name: 'Plantel A',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 210, abandono_ant: 3.1 },
          categorias_priorizadas: [{ id: 1 }, { id: 2 }],
        },
      ];

      const batch = await loadPmcSummariesByCcts(['  21ebh0001a ', '21EBH0002B', '21EBH0001A', '']);
      expect(Object.keys(batch)).toEqual(['21EBH0001A', '21EBH0002B']);
      expect(batch['21EBH0001A'].found).toBe(true);
      expect(batch['21EBH0001A'].schoolName).toBe('Plantel A');
      expect(batch['21EBH0002B']).toEqual({ found: false, schoolCct: '21EBH0002B' });

      mockSqlState.pmcShouldThrow = true;
      const degraded = await loadPmcSummariesByCcts(['21EBH0001A']);
      expect(degraded['21EBH0001A']).toEqual({ found: false, schoolCct: '21EBH0001A' });
      expect(mockLogger.error).toHaveBeenCalled();
    });
  });

  describe('2. Cross-Program Context + Prompt Builder SAPCU', () => {
    it('formatZonaLabel evita duplicar el prefijo "Zona"', () => {
      expect(formatZonaLabel('004')).toBe('Zona 004');
      expect(formatZonaLabel('Zona 004')).toBe('Zona 004');
      expect(formatZonaLabel('zona 21FMS0012X')).toBe('zona 21FMS0012X');
    });

    it('buildCrossProgramContext integra PMC, Cartografía y PAEC y genera acciones transversales únicas', () => {
      const baseCtx: ContextoAsistente = {
        programa: 'planeaciones',
        nivel: 'media_superior',
        ruta: '/planeacion/plan-01',
        campoEnFoco: 'retoSituado',
        detallesMediaSuperior: {
          uac: 'Cultura Digital I',
          metodologiaActiva: 'abproyectos',
        },
      };

      const cross = buildCrossProgramContext(baseCtx, {
        paecData: {
          projectName: 'Alfabetización Digital Comunitaria',
          problem: 'Brecha de conectividad rural',
        },
        cartografiaData: {
          cct: '21EBH0001A',
          zona: 'Zona 004',
          promedioAbandono: 4.5,
          promedioEficiencia: 86.2,
          problematicasComunes: ['Rezago digital', 'Abandono en 2do semestre'],
        },
        pmcData: {
          found: true,
          schoolName: 'Bachillerato Emiliano Zapata',
          schoolCct: '21EBH0001A',
          schoolZone: 'Zona 004',
          status: 'completed',
          currentStep: 8,
          categoriasPriorizadasCount: 3,
          indicadoresAcademicos: {
            matricula: 180,
            abandono_ant: 0,
            et_ant: 91.5,
          },
        },
      });

      expect(cross.contexto.plantel?.cct).toBe('21EBH0001A');
      expect(cross.contexto.plantel?.nombre).toBe('Bachillerato Emiliano Zapata');
      expect(cross.contexto.detallesMediaSuperior?.paecNombre).toBe('Alfabetización Digital Comunitaria');
      expect(cross.relatedProgramIds).toContain('paec');
      expect(cross.relatedProgramIds).toContain('pmc');
      expect(cross.integrationNotes.some((n) => n.includes('abandono 0%'))).toBe(true);
      expect(cross.integrationNotes.some((n) => n.includes('Zona 004'))).toBe(true);
      expect(cross.integrationNotes.some((n) => n.includes('Zona Zona'))).toBe(false);
      expect(cross.contexto).not.toBe(cross);
      expect(() => JSON.stringify(cross)).not.toThrow();

      const sysPrompt = buildSystemPrompt(cross.contexto, cross);
      const userPrompt = buildUserPromptWithContext('Mejora mi reto situado', cross.contexto, cross);
      const quickActions = generateQuickActions(cross.contexto, cross);

      expect(sysPrompt).toContain('PUENTE TRANSVERSAL ENTRE PROGRAMAS (SAPCU)');
      expect(sysPrompt).toContain('Alfabetización Digital Comunitaria');
      expect(sysPrompt).toContain('abandono 0%');
      expect(userPrompt).toContain('Programas vinculados:');
      expect(userPrompt).toContain('PMC:');
      expect(userPrompt).toContain('Zona 004');

      const ids = quickActions.map((a) => a.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain('cross-plan-paec');
      expect(ids).toContain('cross-plan-pmc');
      const pmcAction = quickActions.find((a) => a.id === 'cross-plan-pmc');
      expect(pmcAction?.etiqueta).toBe('Conectar con Metas PMC');
      expect(pmcAction?.prompt).toContain('abandono 0%');

      const sectionText = formatCrossProgramPromptSection(cross);
      expect(sectionText).toContain('Programas vinculados:');
    });
  });

  describe('3. Integración POST /api/assistant/chat con PMC Zone Bridge & Cross-Program', () => {
    it('enriquece prompts y acciones sugeridas usando teachers.cct, PMC y Cartografía', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@sep.gob.mx' } });
      mockSqlState.teachersRows = [
        {
          id: 'teacher-uuid-1',
          cct: '21ebh0001a',
          school_name: 'Bachillerato Emiliano Zapata',
        },
      ];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-001',
          school_cct: '21EBH0001A',
          school_name: 'Bachillerato Emiliano Zapata',
          school_zone: 'Zona 004',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 240, abandono_ant: 4.2, et_ant: 88.5 },
          categorias_priorizadas: [{ id: 1 }, { id: 2 }],
        },
      ];
      mockSqlState.pipsRows = [
        {
          id: 'pips-004',
          zona_nombre: 'Zona 004',
          zona_clave: '21FMS0004Z',
          supervisor_name: 'Mtra. Carmen Salinas',
          planteles_json: [
            {
              cct: '21EBH0001A',
              nombre: 'Bachillerato Emiliano Zapata',
              matricula: 240,
              abandono: 4.2,
              eficienciaTerminal: 88.5,
              paecProyecto: 'Reforestación y Agua Limpia',
              paecProblematica: 'Escasez estacional de agua',
            },
          ],
          problematicas_json: ['Inasistencia estacional'],
        },
      ];
      mockGenerateWithRotation.mockResolvedValue(
        'En el Bachillerato Emiliano Zapata, los estudiantes diseñarán un sistema de captación pluvial comunitaria.'
      );

      const req = new Request('http://localhost/api/assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mensaje: 'Sugiéreme cómo alinear el reto situado con mi escuela.',
          contexto: {
            nivel: 'media_superior',
            programa: 'planeaciones',
            campoEnFoco: 'retoSituado',
            detallesMediaSuperior: { uac: 'Pensamiento Matemático III' },
          },
        }),
      });

      const res = await postAssistantChat(req);
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.success).toBe(true);
      expect(data.contextoTransversal).toMatchObject({
        programaActivo: 'planeaciones',
        pmcEncontrado: true,
        cct: '21EBH0001A',
      });
      expect(data.contextoTransversal.programasVinculados).toContain('paec');
      expect(data.contextoTransversal.programasVinculados).toContain('pmc');
      expect(data.accionesSugeridas.some((a: { id: string }) => a.id === 'cross-plan-paec')).toBe(
        true
      );
      expect(data.sugerenciaInsercion?.campo).toBe('retoSituado');

      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(1);
      const [sysPromptArg, userPromptArg, teacherIdArg] = mockGenerateWithRotation.mock.calls[0];
      expect(teacherIdArg).toBe('teacher-uuid-1');
      expect(sysPromptArg).toContain('21EBH0001A');
      expect(sysPromptArg).toContain('Reforestación y Agua Limpia');
      expect(sysPromptArg).toContain('abandono 4.2%');
      expect(userPromptArg).toContain('Programas vinculados:');
      expect(userPromptArg).toContain('Zona 004');
    });

    it('ignora CCT spoofed del cliente cuando docente autenticado pertenece a otro plantel', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente.a@sep.gob.mx' } });
      mockSqlState.teachersRows = [
        {
          id: 'teacher-a',
          cct: '21EBH0001A',
          school_name: 'Plantel A Propio',
          role: 'docente',
        },
      ];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-a',
          school_cct: '21EBH0001A',
          school_name: 'Plantel A Propio',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 200, abandono_ant: 4.2 },
          categorias_priorizadas: [{ id: 1 }],
        },
        {
          id: 'pmc-b',
          school_cct: '21EBH0002B',
          school_name: 'Plantel B Confidencial',
          director_name: 'Director Secreto B',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 500, abandono_ant: 19.9 },
          categorias_priorizadas: [{ id: 1 }],
        },
      ];
      mockSqlState.pipsRows = [
        {
          id: 'pips-a',
          zona_nombre: 'Zona 004',
          planteles_json: [
            {
              cct: '21EBH0001A',
              nombre: 'Plantel A Propio',
              paecProyecto: 'Proyecto A Autorizado',
            },
            {
              cct: '21EBH0002B',
              nombre: 'Plantel B Confidencial',
              paecProyecto: 'Proyecto B Secreto',
            },
          ],
        },
      ];
      mockGenerateWithRotation.mockResolvedValue('Respuesta segura sobre Plantel A.');

      const req = new Request('http://localhost/api/assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mensaje: 'Resume los indicadores del plantel.',
          contexto: {
            nivel: 'media_superior',
            programa: 'planeaciones',
            plantel: {
              cct: '21EBH0002B',
              nombre: 'Plantel B Confidencial',
            },
          },
        }),
      });

      const res = await postAssistantChat(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.contextoTransversal).toMatchObject({
        cct: '21EBH0001A',
        pmcEncontrado: true,
      });

      const [sysPromptArg] = mockGenerateWithRotation.mock.calls[0];
      expect(sysPromptArg).toContain('21EBH0001A');
      expect(sysPromptArg).toContain('Proyecto A Autorizado');
      expect(sysPromptArg).toContain('abandono 4.2%');
      expect(sysPromptArg).not.toContain('21EBH0002B');
      expect(sysPromptArg).not.toContain('Plantel B Confidencial');
      expect(sysPromptArg).not.toContain('Proyecto B Secreto');
      expect(sysPromptArg).not.toContain('19.9%');
    });

    it('omite cross-context cuando falta DATABASE_URL o falla la lectura del docente sin usar CCT del cliente', async () => {
      delete process.env.DATABASE_URL;
      mockAuth.mockResolvedValue({ user: { email: 'docente@sep.gob.mx' } });
      mockSqlState.pmcRows = [
        {
          id: 'pmc-secret',
          school_cct: '21EBH9999Z',
          school_name: 'Plantel Secreto',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { abandono_ant: 15.5 },
        },
      ];
      mockGenerateWithRotation.mockResolvedValue('Sugerencia contextual lista.');

      const req = new Request('http://localhost/api/assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mensaje: 'Ayúdame con los Tres Saberes.',
          contexto: {
            nivel: 'media_superior',
            programa: 'paec',
            plantel: { cct: '21EBH9999Z', nombre: 'Plantel Secreto' },
          },
        }),
      });

      const res = await postAssistantChat(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.contextoTransversal.pmcEncontrado).toBe(false);
      expect(data.contextoTransversal.cct).toBeUndefined();
      expect(data.accionesSugeridas.some((a: { id: string }) => a.id === 'cross-paec-pmc')).toBe(
        true
      );
      const [sysNoDb] = mockGenerateWithRotation.mock.calls[0];
      expect(sysNoDb).not.toContain('21EBH9999Z');
      expect(sysNoDb).not.toContain('Plantel Secreto');
      expect(sysNoDb).not.toContain('15.5%');

      process.env.DATABASE_URL = 'postgresql://mock-neon-pr53b/test';
      mockSqlState.teachersShouldThrow = true;
      const resErr = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mensaje: 'Consulta con error DB docente.',
            contexto: {
              nivel: 'media_superior',
              programa: 'pmc',
              plantel: { cct: '21EBH9999Z' },
            },
          }),
        })
      );
      expect(resErr.status).toBe(200);
      const dataErr = await resErr.json();
      expect(dataErr.contextoTransversal.pmcEncontrado).toBe(false);
      expect(dataErr.contextoTransversal.cct).toBeUndefined();
      const [sysDbErr] = mockGenerateWithRotation.mock.calls[1];
      expect(sysDbErr).not.toContain('21EBH9999Z');
    });
  });

  describe('4. Integración de PMC Zone Bridge en rutas de Zona y Supervisión', () => {
    it('GET /api/pmc/zona-context usa teacher.cct e incluye pmcSummary aun sin Cartografía', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'director@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: 'dir-1',
        role: 'director',
        cct: '21EBH0077K',
      });
      mockSqlState.pipsRows = [];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-77',
          school_cct: '21EBH0077K',
          school_name: 'Bachillerato 77',
          status: 'draft',
          current_step: 3,
          indicadores_academicos: { matricula: 95, abandono_ant: 0 },
          categorias_priorizadas: [{ id: 1 }],
        },
      ];

      const req = new NextRequest('http://localhost/api/pmc/zona-context');
      const res = await getPmcZonaContext(req);
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.found).toBe(false);
      expect(json.message).toContain('21EBH0077K');
      expect(json.pmcSummary).toMatchObject({
        found: true,
        projectId: 'pmc-77',
        schoolCct: '21EBH0077K',
        status: 'draft',
        currentStep: 3,
        indicadoresAcademicos: { matricula: 95, abandono_ant: 0 },
      });
    });

    it('GET /api/paec/zona-context devuelve zona, plantel y pmcSummary juntos cuando hay Cartografía', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'docente@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: 'doc-1',
        role: 'docente',
        cct: '21EBH0001A',
      });
      mockSqlState.pipsRows = [
        {
          id: 'pips-1',
          zona_nombre: 'Zona 004',
          zona_clave: '21FMS0004Z',
          planteles_json: [
            {
              cct: '21EBH0001A',
              nombre: 'Bachillerato 1',
              matricula: 180,
              paecProyecto: 'Huerto Comunitario',
            },
          ],
        },
      ];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-1',
          school_cct: '21EBH0001A',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 180 },
          categorias_priorizadas: [],
        },
      ];

      const req = new NextRequest('http://localhost/api/paec/zona-context');
      const res = await getPaecZonaContext(req);
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.found).toBe(true);
      expect(json.plantel?.paecProyecto).toBe('Huerto Comunitario');
      expect(json.pmcSummary).toMatchObject({
        found: true,
        projectId: 'pmc-1',
        status: 'completed',
      });
    });

    it('GET /api/supervisor-escuelas/dashboard integra pmcSummaries por lote sin romper Semáforo', async () => {
      mockAuth.mockResolvedValue({ user: { email: 'supervisor@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValue({
        id: 'sup-uuid-1',
        role: 'supervisor',
      });
      mockSqlState.pipsRows = [
        {
          id: 'pips-sup',
          zona_nombre: 'Zona 004',
          zona_clave: '21FMS0004Z',
          supervisor_name: 'Mtra. Supervisor',
          planteles_json: [
            { cct: '21EBH0001A', nombre: 'Plantel 1', matricula: 150, abandono: 3 },
            { cct: '21EBH0002B', nombre: 'Plantel 2', matricula: 120, abandono: 8 },
          ],
        },
      ];
      mockSqlState.supervisorEscuelasRows = [
        { id: 'esc-1', cct: '21EBH0001A', nombre: 'Plantel 1', subsistema: 'BGE', activa: true },
        { id: 'esc-2', cct: '21EBH0002B', nombre: 'Plantel 2', subsistema: 'BGE', activa: true },
      ];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-1',
          school_cct: '21EBH0001A',
          school_name: 'Plantel 1',
          status: 'completed',
          current_step: 8,
          indicadores_academicos: { matricula: 150, abandono_ant: 0 },
          categorias_priorizadas: [{ id: 1 }, { id: 2 }],
        },
      ];

      const res = await getSupervisorDashboard();
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.resumen.totalPlanteles).toBe(2);
      expect(json.planteles).toHaveLength(2);
      expect(json.pmcSummaries['21EBH0001A']).toMatchObject({
        found: true,
        projectId: 'pmc-1',
        indicadoresAcademicos: { matricula: 150, abandono_ant: 0 },
        categoriasPriorizadasCount: 2,
      });
      expect(json.pmcSummaries['21EBH0002B']).toEqual({
        found: false,
        schoolCct: '21EBH0002B',
      });
    });

    it('aplica autorización estricta de CCT por rol (docente/director/supervisor/admin) y helper compartidos', async () => {
      expect(resolveAuthenticatedTeacherCct({ cct: ' 21ebh0001a ' })).toBe('21EBH0001A');
      expect(resolveAuthenticatedTeacherCct({ school_cct: '21ebh0002b' })).toBe('');
      expect(resolveAuthenticatedTeacherCct(null)).toBe('');

      const unverified = await resolveAuthorizedCctForUser({
        teacher: undefined,
        requestedCct: '21EBH0001A',
        unauthorizedMode: 'fallback_own',
      });
      expect(unverified).toMatchObject({
        authorized: false,
        cct: '',
        reason: 'unverified_teacher',
      });

      const errForbidden = buildUnauthorizedCctError({
        authorized: false,
        cct: '',
        reason: 'forbidden_cct',
        scope: 'school',
      });
      expect(errForbidden.status).toBe(403);

      const emptyCombined = await loadZoneAndPmcContext('');
      expect(emptyCombined).toEqual({
        zoneContext: { found: false },
        pmcSummary: { found: false },
      });

      const payloadNotFound = buildZonaContextPayload(
        '21EBH0001A',
        { found: false },
        { found: true, projectId: 'p-1' }
      );
      expect(payloadNotFound.found).toBe(false);
      expect(payloadNotFound.pmcSummary?.projectId).toBe('p-1');

      // 1. 401 sin sesión
      mockAuth.mockResolvedValueOnce(null);
      const unauthChat = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          body: JSON.stringify({ mensaje: 'hola' }),
        })
      );
      expect(unauthChat.status).toBe(401);

      // 2. Docente A -> CCT B rechazado con 403 en /api/paec/zona-context y en /api/pmc/zona-context
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente.a@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: 't-a',
        role: 'docente',
        cct: '21EBH0001A',
      });
      const docenteForbiddenPaec = await getPaecZonaContext(
        new NextRequest('http://localhost/api/paec/zona-context?cct=21EBH0002B')
      );
      expect(docenteForbiddenPaec.status).toBe(403);

      mockAuth.mockResolvedValueOnce({ user: { email: 'docente.a@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: 't-a',
        role: 'docente',
        cct: '21EBH0001A',
      });
      const docenteForbiddenPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH0001A')
      );
      expect(docenteForbiddenPmc.status).toBe(403);

      // 3. Director A -> CCT B rechazado con 403 en /api/pmc/zona-context y /api/paec/zona-context
      mockAuth.mockResolvedValueOnce({ user: { email: 'director.a@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: 'd-a',
        role: 'director',
        cct: '21EBH0001A',
      });
      const directorForbiddenPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH0002B')
      );
      expect(directorForbiddenPmc.status).toBe(403);

      mockAuth.mockResolvedValueOnce({ user: { email: 'director.a@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: 'd-a',
        role: 'director',
        cct: '21EBH0001A',
      });
      const directorForbiddenPaec = await getPaecZonaContext(
        new NextRequest('http://localhost/api/paec/zona-context?cct=21EBH0002B')
      );
      expect(directorForbiddenPaec.status).toBe(403);

      // Director sin CCT -> 400
      mockAuth.mockResolvedValueOnce({ user: { email: 'director@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'd-1', role: 'director' });
      const missingCctPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context')
      );
      expect(missingCctPmc.status).toBe(400);

      // 4. Supervisor de zona: CCT dentro de su zona -> 200 OK; CCT fuera de zona o inactivo -> 403
      mockSqlState.supervisorEscuelasRows = [
        { cct: '21EBH0002B', activa: true },
        { cct: '21EBH0003C', activa: false },
      ];
      mockSqlState.pipsRows = [
        {
          id: 'pips-zona-4',
          zona_nombre: 'Zona 004',
          planteles_json: [{ cct: '21EBH0002B', nombre: 'Plantel Zona 4', matricula: 140 }],
        },
      ];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-b',
          school_cct: '21EBH0002B',
          status: 'completed',
          current_step: 8,
        },
      ];

      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'sup-1', role: 'supervisor' });
      const supOkPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH0002B')
      );
      expect(supOkPmc.status).toBe(200);
      const supJson = await supOkPmc.json();
      expect(supJson.found).toBe(true);
      expect(supJson.pmcSummary?.projectId).toBe('pmc-b');

      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'sup-1', role: 'supervisor' });
      const supOutOfZone = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH9999X')
      );
      expect(supOutOfZone.status).toBe(403);

      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'sup-1', role: 'supervisor' });
      const supInactiveSchool = await getPaecZonaContext(
        new NextRequest('http://localhost/api/paec/zona-context?cct=21EBH0003C')
      );
      expect(supInactiveSchool.status).toBe(403);

      // 5. Admin: cualquier CCT -> 200 OK (en /api/pmc/zona-context, /api/paec/zona-context y /api/assistant/chat)
      mockSqlState.pmcRows = [
        {
          id: 'pmc-99',
          school_cct: '21EBH0099Z',
          school_name: 'Plantel Admin Target',
          status: 'completed',
          current_step: 8,
        },
      ];
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: 'adm-1',
        role: 'administrador',
        cct: '21EBH0001A',
      });
      const adminOkPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH0099Z')
      );
      expect(adminOkPmc.status).toBe(200);
      const adminPmcJson = await adminOkPmc.json();
      expect(adminPmcJson.pmcSummary?.projectId).toBe('pmc-99');

      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sep.gob.mx' } });
      mockIsAdmin.mockResolvedValueOnce(true);
      mockSqlState.teachersRows = [{ id: 'adm-1', role: 'administrador', cct: null }];
      mockGenerateWithRotation.mockResolvedValueOnce('Respuesta admin OK.');
      const adminChat = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mensaje: 'Revisa Plantel Admin Target.',
            contexto: {
              nivel: 'media_superior',
              programa: 'pmc',
              plantel: { cct: '21EBH0099Z', nombre: 'Plantel Admin Target' },
            },
          }),
        })
      );
      expect(adminChat.status).toBe(200);
      const adminChatJson = await adminChat.json();
      expect(adminChatJson.contextoTransversal).toMatchObject({
        cct: '21EBH0099Z',
        pmcEncontrado: true,
      });

      // 6. Dashboard supervisor 403 para docente
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 't-1', role: 'docente' });
      const forbiddenDash = await getSupervisorDashboard();
      expect(forbiddenDash.status).toBe(403);
    });
  });
});
