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
  };

  const sqlFn = vi.fn((strings: TemplateStringsArray) => {
    if (state.shouldThrow) {
      return Promise.reject(new Error('Simulated Neon Failure'));
    }
    const q = strings.join('?').toLowerCase();
    if (q.includes('from teachers')) {
      return Promise.resolve(state.teachersRows);
    }
    if (q.includes('from pmc_projects')) {
      if (state.pmcShouldThrow) {
        return Promise.reject(new Error('Simulated PMC Query Timeout'));
      }
      return Promise.resolve(state.pmcRows);
    }
    if (q.includes('from pips_projects')) {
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
  buildZonaContextPayload,
  loadPmcSummary,
  loadPmcSummariesByCcts,
  loadZoneAndPmcContext,
  resolveEffectiveCct,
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

    it('degrada de forma segura sin fallar cuando no hay DATABASE_URL o falla la BD', async () => {
      delete process.env.DATABASE_URL;
      mockAuth.mockResolvedValue({ user: { email: 'docente@sep.gob.mx' } });
      mockGenerateWithRotation.mockResolvedValue('Sugerencia contextual lista.');

      const req = new Request('http://localhost/api/assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mensaje: 'Ayúdame con los Tres Saberes.',
          contexto: {
            nivel: 'media_superior',
            programa: 'paec',
            plantel: { cct: '21EBH9999Z' },
          },
        }),
      });

      const res = await postAssistantChat(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.contextoTransversal.pmcEncontrado).toBe(false);
      expect(data.accionesSugeridas.some((a: { id: string }) => a.id === 'cross-paec-pmc')).toBe(
        true
      );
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

    it('valida resolveEffectiveCct, buildZonaContextPayload y rechazos 401/403/400', async () => {
      expect(resolveEffectiveCct(' 21ebh0009x ', { cct: '21EBH0001A' })).toBe('21EBH0009X');
      expect(resolveEffectiveCct(null, { cct: ' 21ebh0001a ' })).toBe('21EBH0001A');
      expect(resolveEffectiveCct(undefined, { school_cct: '21ebh0002b' })).toBe('21EBH0002B');
      expect(resolveEffectiveCct('', {})).toBe('');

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

      mockAuth.mockResolvedValueOnce(null);
      const unauthChat = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          body: JSON.stringify({ mensaje: 'hola' }),
        })
      );
      expect(unauthChat.status).toBe(401);

      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 't-1', role: 'docente' });
      const forbiddenPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context?cct=21EBH0001A')
      );
      expect(forbiddenPmc.status).toBe(403);

      mockAuth.mockResolvedValueOnce({ user: { email: 'director@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 'd-1', role: 'director' });
      const missingCctPmc = await getPmcZonaContext(
        new NextRequest('http://localhost/api/pmc/zona-context')
      );
      expect(missingCctPmc.status).toBe(400);

      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@sep.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({ id: 't-1', role: 'docente' });
      const forbiddenDash = await getSupervisorDashboard();
      expect(forbiddenDash.status).toBe(403);
    });
  });
});
