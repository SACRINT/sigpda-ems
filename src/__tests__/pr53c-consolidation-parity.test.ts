/**
 * pr53c-consolidation-parity.test.ts
 * Pruebas unitarias y de integración para PR 5.3c (Consolidación PMC v6.4 / INEGI / PAEC / IMC)
 * y follow-ups P3 de PR 5.3b. Toda llamada a IA está simulada (`vi.mock`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const {
  mockAuth,
  mockGuardRole,
  mockIsAdmin,
  mockGetTeacherByEmail,
  mockGenerateWithRotation,
  mockResolveUserIsPremium,
  mockIngestDocument,
  mockSqlState,
  mockSqlFn,
  mockGetProgramsCatalogForPaec,
  mockMarkPaecProjectIncomplete,
} = vi.hoisted(() => {
  const state = {
    teachersRows: [] as Record<string, unknown>[],
    pmcRows: [] as Record<string, unknown>[],
    pipsRows: [] as Record<string, unknown>[],
    supervisorEscuelasRows: [] as Record<string, unknown>[],
    shouldThrow: false,
  };

  const sqlFn = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (state.shouldThrow) {
      return Promise.reject(new Error('Simulated DB Outage'));
    }
    const q = strings.join('?').toLowerCase();
    if (q.includes('from teachers')) {
      return Promise.resolve(state.teachersRows);
    }
    if (q.includes('from pmc_projects')) {
      const firstVal = values[0];
      if (typeof firstVal === 'string') {
        const target = firstVal.trim().toUpperCase();
        return Promise.resolve(
          state.pmcRows.filter((r) => String(r.school_cct || '').trim().toUpperCase() === target)
        );
      }
      return Promise.resolve(state.pmcRows);
    }
    if (q.includes('from pips_projects')) {
      return Promise.resolve(state.pipsRows);
    }
    if (q.includes('from supervisor_escuelas')) {
      return Promise.resolve(state.supervisorEscuelasRows);
    }
    return Promise.resolve([]);
  });

  return {
    mockAuth: vi.fn(),
    mockGuardRole: vi.fn(),
    mockIsAdmin: vi.fn(),
    mockGetTeacherByEmail: vi.fn(),
    mockGenerateWithRotation: vi.fn(),
    mockResolveUserIsPremium: vi.fn(),
    mockIngestDocument: vi.fn(),
    mockSqlState: state,
    mockSqlFn: sqlFn,
    mockGetProgramsCatalogForPaec: vi.fn(),
    mockMarkPaecProjectIncomplete: vi.fn(),
  };
});

vi.mock('@/lib/auth', () => ({ auth: mockAuth }));
vi.mock('@/lib/rbac', () => ({
  DIRECTIVO_ROLES: ['director', 'administrador', 'supervisor'],
  guardRole: mockGuardRole,
}));
vi.mock('@/lib/admin', () => ({ isAdmin: mockIsAdmin }));
vi.mock('@/lib/admin-unified', () => ({ isAdmin: mockIsAdmin }));
vi.mock('@/lib/db', () => ({
  sql: () => mockSqlFn,
  getTeacherByEmail: mockGetTeacherByEmail,
  getProgramsCatalogForPaec: mockGetProgramsCatalogForPaec,
  markPaecProjectIncomplete: mockMarkPaecProjectIncomplete,
}));
vi.mock('@/lib/db/client', () => ({ sql: () => mockSqlFn }));
vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: mockGenerateWithRotation,
  resolveUserIsPremium: mockResolveUserIsPremium,
  logActivity: vi.fn(),
}));
vi.mock('@/lib/document-ingestion', () => ({
  ingestDocument: mockIngestDocument,
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  toTokenBag,
  validateBidirectionalNumericInvariant,
  stripStructuralIndexPrefixes,
} from '@/lib/pmc/invariant-engine';
import { validateNormalizedText } from '@/lib/pmc/plan-element-normalizer';
import { POST as postParsePrevious } from '@/app/api/pmc/parse-previous/route';
import { setFeatureFlag, resetFeatureFlags } from '@/lib/platform/feature-flags';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import {
  auditPaecProject,
  PAEC_VALIDATOR_QUALITY_GATE_PARITY,
} from '@/lib/paec-validator';
import { buildDisciplinaryPromptBlock } from '@/lib/prompts/disciplinary-adapters';
import { getSupervisorZoneCcts } from '@/lib/zone-sync-service';
import { POST as postAssistantChat } from '@/app/api/assistant/chat/route';
import { convertDocxHtmlToMarkdown } from '@/lib/document-ingestion/parsers/docx-parser';
import { parseInegiHtml } from '@/lib/inegi-demographic-parser';
import { getInegiDemographics } from '@/lib/data/inegi-localidades-puebla';
import type { PaecProject } from '@/types/paec';

describe('PR 5.3c · Consolidación PMC v6.4, INEGI->PAEC, Paridad PAEC, IMC y P3 5.3b', () => {
  const originalDbUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    resetFeatureFlags();
    process.env.DATABASE_URL = 'postgresql://mock:mock@localhost/mock';
    mockSqlState.teachersRows = [];
    mockSqlState.pmcRows = [];
    mockSqlState.pipsRows = [];
    mockSqlState.supervisorEscuelasRows = [];
    mockSqlState.shouldThrow = false;
    mockIsAdmin.mockResolvedValue(false);
    mockGetProgramsCatalogForPaec.mockResolvedValue([]);
  });

  afterEach(() => {
    resetFeatureFlags();
    process.env.DATABASE_URL = originalDbUrl;
  });

  describe('1. PMC v6.4 · Paridad de invariantes y wiring en rutas + orquestador', () => {
    it('toTokenBag comparte stripStructuralIndexPrefixes e ignora viñetas multiline/inline conservando 2026-2027', () => {
      const text = '1. Evidencia inicial\n2.- Meta 3: Capacitar 85% docentes en ciclo 2026-2027 4. Fotos';
      const stripped = stripStructuralIndexPrefixes(text);
      expect(stripped).not.toMatch(/^1\./);
      const bag = toTokenBag(text);
      expect(bag.get('85%')).toBe(1);
      expect(bag.get('2026-2027')).toBe(1);
      expect(bag.has('1')).toBe(false);
      expect(bag.has('2')).toBe(false);
      expect(bag.has('3')).toBe(false);
      expect(bag.has('4')).toBe(false);
    });

    it('rechaza cifras inventadas además de cifras perdidas, tolerando únicamente el ciclo escolar heredado', () => {
      const original = 'Impartir talleres de lectura cada mes';
      const conAlucinacion = 'Impartir 4 talleres de lectura al 90% en el ciclo 2026-2027';

      const res = validateNormalizedText(original, conAlucinacion, {
        cicloEscolar: '2026-2027',
      });
      expect(res.ok).toBe(false);
      expect(res.inventados).toEqual(expect.arrayContaining(['4', '90%']));
      expect(res.inventados).not.toContain('2026-2027');

      const soloCiclo = validateBidirectionalNumericInvariant(
        original,
        'Impartir talleres de lectura cada mes en el ciclo 2026-2027',
        { cicloEscolar: '2026-2027' }
      );
      expect(soloCiclo.ok).toBe(true);
      expect(soloCiclo.inventados).toEqual([]);
      expect(soloCiclo.perdidos).toEqual([]);
    });

    it('parse-previous (legacy OFF) y PmcOrchestrator (V2 ON) aplican invariante bidireccional compartido ante números inventados', async () => {
      const setupAiAndDoc = () => {
        mockGuardRole.mockResolvedValueOnce({
          ok: true,
          context: { teacher: { id: 'dir-1', role: 'director' }, email: 'dir@sep.gob.mx' },
        });
        mockResolveUserIsPremium.mockResolvedValueOnce(true);
        mockIngestDocument.mockResolvedValueOnce({
          fullText: 'Documento PMC de prueba con longitud suficiente para extracción estructurada.',
          markdown: '1. Organizar asesorías académicas continuas con el colegiado.',
          pageCount: 1,
        });
        mockGenerateWithRotation.mockResolvedValueOnce(
          JSON.stringify({
            schoolName: 'BACHILLERATO DEMO',
            schoolCct: '21EBH0001A',
            cicloEscolar: '2026-2027',
            elementos_plan: [
              {
                tipo: 'meta',
                texto_original: '1. Organizar asesorías académicas continuas.',
                texto_normalizado: 'Organizar 6 asesorías para lograr 95% de aprobación.',
                categoria: '1',
                tema: 'tutorias',
                requiere_revision: false,
              },
            ],
          })
        );
      };

      const makeReq = () => {
        const fd = new FormData();
        fd.append('file', new File(['bytes'], 'pmc.pdf', { type: 'application/pdf' }));
        return new NextRequest('http://localhost/api/pmc/parse-previous', {
          method: 'POST',
          body: fd,
        });
      };

      // Flag OFF -> ruta parse-previous
      setupAiAndDoc();
      const resLegacy = await postParsePrevious(makeReq());
      expect(resLegacy.status).toBe(200);
      const jsonLegacy = await resLegacy.json();
      expect(jsonLegacy.data.elementos_plan[0].requiere_revision).toBe(true);
      expect(jsonLegacy.data.elementos_plan[0].texto_normalizado).toContain(
        'Organizar asesorías académicas continuas'
      );
      expect(jsonLegacy.data.elementos_plan[0].texto_normalizado).not.toContain('95%');
      expect(jsonLegacy.warnings.some((w: string) => w.includes('cifras no respaldadas'))).toBe(true);

      // Flag ON -> PmcOrchestrator
      setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
      setupAiAndDoc();
      const resOrch = await postParsePrevious(makeReq());
      expect(resOrch.status).toBe(200);
      const jsonOrch = await resOrch.json();
      expect(jsonOrch.data.elementos_plan[0].requiere_revision).toBe(true);
      expect(jsonOrch.data.elementos_plan[0].texto_normalizado).not.toContain('95%');
      expect(jsonOrch.warnings.some((w: string) => w.includes('cifras no respaldadas'))).toBe(true);
    });
  });

  describe('2. INEGI -> PAEC Paso 1 sin datos sintéticos', () => {
    it('no inyecta bloque INEGI cuando la localidad no coincide en catálogo ni hay HTML', async () => {
      const res = await handlePaecSteps1To5({
        id: 'paec-1',
        step: 1,
        teacherId: 't-1',
        stepSystemPrompt: 'system',
        libraryContext: '',
        project: {
          problem_statement: 'Rezago lector',
          community_context: { location: 'Localidad Inexistente Sin Censo' },
          school_context: {
            municipality: 'Municipio Inventado',
            locality: 'Localidad Inexistente Sin Censo',
          },
        } as unknown as PaecProject,
      });

      expect(res.errorResponse).toBeUndefined();
      expect(res.userPrompt).not.toContain('ESTADÍSTICA DEMOGRÁFICA OFICIAL INEGI');
      expect(res.userPrompt).not.toContain('2,183');
    });

    it('inyecta datos verificados del Censo 2020 INEGI cuando coincide localidad oficial', async () => {
      const res = await handlePaecSteps1To5({
        id: 'paec-2',
        step: 1,
        teacherId: 't-1',
        stepSystemPrompt: 'system',
        libraryContext: '',
        project: {
          problem_statement: 'Contaminación por plásticos en arroyo local',
          community_context: { location: 'Coronel Tito Hernández (María Andrea)' },
          school_context: {
            municipality: 'Venustiano Carranza',
            locality: 'Coronel Tito Hernández',
          },
        } as unknown as PaecProject,
      });

      expect(res.errorResponse).toBeUndefined();
      expect(res.userPrompt).toContain('ESTADÍSTICA DEMOGRÁFICA OFICIAL INEGI');
      expect(res.userPrompt).toContain('2,183');
      expect(res.userPrompt).toContain('7.69');
      expect(res.userPrompt).toContain('211940012');
    });
  });

  describe('3. Paridad PAEC · Delegación en Quality Gate sin relajar P0.4 / P1.5 / C24', () => {
    it('expone paridad C1–C24 y auditPaecProject aplica gates duros P0.4 (C8) y P1.5 (C24)', () => {
      expect(PAEC_VALIDATOR_QUALITY_GATE_PARITY.length).toBe(24);

      const incompleteProject = {
        id: 'paec-fail-gates',
        teacherId: 't-1',
        projectName: 'Proyecto Incompleto',
        problemStatement: 'Problema territorial de prueba',
        cycleType: 'annual',
        currentStep: 9,
        communityContext: {},
        schoolContext: {
          uniqueUacsList: [
            { uacName: 'Lengua y Comunicación I', semester: 1, component: 'fundamental' },
            { uacName: 'Pensamiento Matemático I', semester: 1, component: 'fundamental' },
            { uacName: 'Cultura Digital I', semester: 1, component: 'fundamental' },
          ],
        },
        fase1Diagnostico: null,
        fase2Justificacion: null,
        fase2Mapeo: [],
        fase2Cronograma: [],
        fase2DetalleCurricular: [],
        fase2PlanOperativo: null,
        fase2Anexos: null,
        fase3PlanOperativoA: [],
        fase3PlanOperativoB: [],
        fase3Implementacion: null,
        fase4Gobernanza: null,
        fase4InformeSupervision: null,
        qualityAudit: null,
        status: 'draft',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      } as PaecProject;

      const audit = auditPaecProject(incompleteProject);
      expect(audit.status).toBe('requiere_ajustes');
      const c8 = audit.criteria.find((c) => c.id === 8);
      const c24 = audit.criteria.find((c) => c.id === 24);
      expect(c8?.status).toBe('fail');
      expect(c24?.status).toBe('fail');
    });
  });

  describe('4. IMC OMS 2007 y Protocolo Bioético -> Salud y Cultura Física', () => {
    it('inyecta P85/P95 OMS 2007 y protocolo bioético en Salud y Actividades Físicas, sin contaminar otras UACs', () => {
      const deportesPrompt = buildDisciplinaryPromptBlock(
        'Actividades Físicas y Deportivas',
        'Formación Socioemocional'
      );
      expect(deportesPrompt).toContain('REFERENCIA OMS 2007 (15–18 años) Y PROTOCOLO BIOÉTICO DE AULA');
      expect(deportesPrompt).toContain('P85=24.9');
      expect(deportesPrompt).toContain('ESTRICTAMENTE PROHIBIDO el pesaje público');
      expect(deportesPrompt).toContain('prohibido emitir diagnósticos médicos individuales');

      const saludLaboralPrompt = buildDisciplinaryPromptBlock(
        'Enfermería Comunitaria',
        'Formación Laboral',
        'Enfermería'
      );
      expect(saludLaboralPrompt).toContain('REFERENCIA OMS 2007 (15–18 años) Y PROTOCOLO BIOÉTICO DE AULA');
      expect(saludLaboralPrompt).toContain('P95=29.3');

      const matematicasPrompt = buildDisciplinaryPromptBlock(
        'Pensamiento Matemático I',
        'Currículum Fundamental'
      );
      expect(matematicasPrompt).not.toContain('REFERENCIA OMS 2007');
      expect(matematicasPrompt).not.toContain('PROTOCOLO BIOÉTICO');
    });
  });

  describe('5. Follow-ups P3 de PR 5.3b (CCT cruzado en chat, activa=false vs PIPS, fallo DB fail-closed)', () => {
    it('getSupervisorZoneCcts excluye CCT marcado activa=false aunque exista en pips_projects.planteles_json y falla cerrado ante error DB', async () => {
      mockSqlState.supervisorEscuelasRows = [
        { cct: '21EBH0002B', activa: true },
        { cct: '21EBH0003C', activa: false },
      ];
      mockSqlState.pipsRows = [
        {
          id: 'pips-1',
          planteles_json: [
            { cct: '21EBH0002B', nombre: 'Plantel Activo' },
            { cct: '21EBH0003C', nombre: 'Plantel Desactivado En PIPS' },
          ],
        },
      ];

      const allowed = await getSupervisorZoneCcts('00000000-0000-0000-0000-000000000001');
      expect(allowed.has('21EBH0002B')).toBe(true);
      expect(allowed.has('21EBH0003C')).toBe(false);

      // Fail-closed ante caída de DB
      mockSqlState.shouldThrow = true;
      const failClosed = await getSupervisorZoneCcts('00000000-0000-0000-0000-000000000001');
      expect(failClosed.size).toBe(0);
    });

    it('chat cross-CCT autorizado usa el nombre real del plantel consultado y no mezcla teacherSchoolName', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@sep.gob.mx' } });
      mockSqlState.teachersRows = [
        {
          id: '00000000-0000-0000-0000-000000000099',
          role: 'supervisor',
          cct: '21EBH0001A',
          school_name: 'Plantel Propio Del Supervisor',
        },
      ];
      mockSqlState.supervisorEscuelasRows = [{ cct: '21EBH0099Z', activa: true }];
      mockSqlState.pmcRows = [
        {
          id: 'pmc-target',
          school_cct: '21EBH0099Z',
          school_name: 'Bachillerato Real Destino PMC',
          status: 'completed',
          current_step: 8,
        },
      ];
      mockGenerateWithRotation.mockResolvedValueOnce('Respuesta contextualizada del plantel destino.');

      const res = await postAssistantChat(
        new Request('http://localhost/api/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mensaje: 'Analiza indicadores del plantel destino.',
            contexto: {
              nivel: 'media_superior',
              programa: 'pmc',
              plantel: { cct: '21EBH0099Z', nombre: 'Nombre Genérico Request' },
            },
          }),
        })
      );

      expect(res.status).toBe(200);
      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(1);
      const [systemPromptArg] = mockGenerateWithRotation.mock.calls[0] as [string, string];
      expect(systemPromptArg).toContain('Bachillerato Real Destino PMC');
      expect(systemPromptArg).not.toContain('Plantel Propio Del Supervisor');
    });
  });

  describe('6. Conexión Enterprise preScan, paridad foldStaffIndividualMetas y endurecimiento INEGI P3', () => {
    it('convertDocxHtmlToMarkdown conserva GridCell[] ignorando fechas y conecta preScan end-to-end produciendo QUARANTINE_REQUIRED ante faltantes y duplicados', async () => {
      const htmlTableRows = Array.from({ length: 12 }, (_, idx) => {
        const n = idx + 1;
        return `<tr><td><p>Docente ${n}</p></td><td><p>Meta ${n}: Alcanzar 85% en UAC ${n}</p><p>12. enero de 2026</p></td><td><p>Taller semanal</p></td></tr>`;
      }).join('');
      const { grid, fullMarkdown } = convertDocxHtmlToMarkdown(
        `<table><tr><th>Responsable</th><th>Metas Institucionales</th><th>Estrategias</th></tr>${htmlTableRows}</table>`
      );

      // Las fechas ("12. enero") nunca contaminan los índices de metas en GridCell
      const metaColumnCells = grid.filter((c) => c.headerName.includes('meta'));
      expect(metaColumnCells.length).toBe(12);
      expect(metaColumnCells[0].items.some((i) => i.index === 12)).toBe(false);

      // Extraemos 12 elementos donde falta #4 y se duplica #3 -> QUARANTINE_REQUIRED en ambos caminos (OFF y ON)
      const seqWithMissingAndDup = [1, 2, 3, 3, 5, 6, 7, 8, 9, 10, 11, 12];
      const aiPayload = JSON.stringify({
        schoolName: 'BACHILLERATO ENTERPRISE',
        schoolCct: '21EBH0282Y',
        cicloEscolar: '2026-2027',
        elementos_plan: seqWithMissingAndDup.map((num, idx) => ({
          tipo: 'meta',
          numero_origen: num,
          texto_original: `Meta ${num}: Alcanzar 85% en UAC ${idx + 1}`,
          texto_normalizado: `Alcanzar 85% en UAC ${idx + 1}`,
          categoria: '1',
          tema: 'Aprobación',
          responsable: `Docente ${idx + 1}`,
        })),
      });

      const makeReq = () => {
        const fd = new FormData();
        fd.append('file', new File(['docx'], 'pmc.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
        return new NextRequest('http://localhost/api/pmc/parse-previous', { method: 'POST', body: fd });
      };

      for (const flagEnabled of [false, true]) {
        setFeatureFlag('PMC_ORCHESTRATOR_V2', flagEnabled);
        mockGuardRole.mockResolvedValueOnce({
          ok: true,
          context: { teacher: { id: 'dir-2', role: 'director' }, email: 'dir2@sep.gob.mx' },
        });
        mockResolveUserIsPremium.mockResolvedValueOnce(true);
        mockIngestDocument.mockResolvedValueOnce({
          fullText: 'Documento DOCX enterprise con 12 metas institucionales en tabla estructurada.',
          markdown: fullMarkdown,
          grid,
          pageCount: 2,
        });
        mockGenerateWithRotation.mockResolvedValueOnce(aiPayload);

        const res = await postParsePrevious(makeReq());
        expect(res.status).toBe(200);
        const json = await res.json();

        expect(json.reconciliacionEnterprise).toBeDefined();
        expect(json.reconciliacionEnterprise.status).toBe('QUARANTINE_REQUIRED');
        expect(json.reconciliacionEnterprise.ambito).toBe('GLOBAL_VERIFIABLE');
        expect(json.reconciliacionEnterprise.expectedCount).toBe(12);
        expect(json.reconciliacionEnterprise.missing).toContain(4);
        expect(json.reconciliacionEnterprise.duplicates).toContain(3);

        const dupItems = json.data.elementos_plan.filter(
          (e: { numero_origen?: number }) => e.numero_origen === 3
        );
        expect(dupItems).toHaveLength(2);
        expect(dupItems[0].requiere_revision).toBe(true);
        expect(dupItems[0].motivos_revision).toContain('META_DUPLICADA_3');
        expect(
          json.warnings.some((w: string) => w.includes('Reconciliación Enterprise · Cuarentena'))
        ).toBe(true);
      }

      // También reconstruye GridCell desde tabla Markdown si `ingested.grid` viene ausente (PDF/mock)
      resetFeatureFlags();
      mockGuardRole.mockResolvedValueOnce({
        ok: true,
        context: { teacher: { id: 'dir-3', role: 'director' }, email: 'dir3@sep.gob.mx' },
      });
      mockResolveUserIsPremium.mockResolvedValueOnce(true);
      mockIngestDocument.mockResolvedValueOnce({
        fullText: 'Documento con tabla Markdown de metas sin rejilla DOCX.',
        markdown: fullMarkdown,
        pageCount: 2,
      });
      mockGenerateWithRotation.mockResolvedValueOnce(aiPayload);

      const mdRes = await postParsePrevious(makeReq());
      expect(mdRes.status).toBe(200);
      const mdJson = await mdRes.json();
      expect(mdJson.reconciliacionEnterprise?.status).toBe('QUARANTINE_REQUIRED');
      expect(mdJson.reconciliacionEnterprise?.missing).toContain(4);
    });

    it('PmcOrchestrator (V2 ON) mantiene paridad en foldStaffIndividualMetas heredando metas_individuales hacia elementos_plan y metas_institucionales_previas', async () => {
      setFeatureFlag('PMC_ORCHESTRATOR_V2', true);
      mockGuardRole.mockResolvedValueOnce({
        ok: true,
        context: { teacher: { id: 'dir-4', role: 'director' }, email: 'dir4@sep.gob.mx' },
      });
      mockResolveUserIsPremium.mockResolvedValueOnce(true);
      mockIngestDocument.mockResolvedValueOnce({
        fullText: 'PMC institucional con metas asignadas por docente en plantilla oficial.',
        markdown: 'PMC institucional con metas asignadas por docente en plantilla oficial.',
        pageCount: 1,
      });
      mockGenerateWithRotation.mockResolvedValueOnce(
        JSON.stringify({
          schoolName: 'BACHILLERATO PARIDAD V2',
          schoolCct: '21EBH0101X',
          cicloEscolar: '2026-2027',
          elementos_plan: [],
          staffData: [
            {
              nombre: 'Profr. Luis Mendoza',
              cargo: 'Docente',
              metas_individuales: [
                {
                  categoria: '1',
                  tema: 'tutorias',
                  meta: 'Reducir rezago lector en 10%',
                },
              ],
            },
          ],
        })
      );

      const fd = new FormData();
      fd.append('file', new File(['bytes'], 'pmc.pdf', { type: 'application/pdf' }));
      const res = await postParsePrevious(
        new NextRequest('http://localhost/api/pmc/parse-previous', { method: 'POST', body: fd })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.elementos_plan.length).toBe(1);
      expect(json.data.elementos_plan[0].texto_normalizado).toBe('Reducir rezago lector en 10%');
      expect(json.data.metas_institucionales_previas.length).toBe(1);
      expect(json.data.metas_institucionales_previas[0].meta).toBe('Reducir rezago lector en 10%');
    });

    it('P3 INEGI: parseInegiHtml rechaza totales en 0 y getInegiDemographics rechaza localidad vacía o subcadenas parciales', () => {
      const zeroTotalsHtml = `
        <html><body>
          <div>Instituto Nacional de Estadística y Geografía</div>
          <table>
            <tr><th>Entidad</th><td>Puebla (21)</td></tr>
            <tr><th>Municipio</th><td>Venustiano Carranza (21194)</td></tr>
            <tr><th>Localidad</th><td>Coronel Tito Hernández (211940012)</td></tr>
          </table>
          <table id="tablePoblacion"><tbody>
            <tr><td>Población total</td><td>0</td></tr>
          </tbody></table>
          <table id="tableViviendas"><tbody>
            <tr><td>Total de viviendas</td><td>0</td></tr>
          </tbody></table>
        </body></html>
      `;
      expect(parseInegiHtml(zeroTotalsHtml)).toBeNull();

      expect(getInegiDemographics('Venustiano Carranza', '')).toBeNull();
      expect(getInegiDemographics('Venustiano Carranza', 'Tito')).toBeNull();
      expect(getInegiDemographics('Venustiano Carranza', 'Maria')).toBeNull();
      expect(getInegiDemographics('Otro Municipio', 'María Andrea')).toBeNull();
      expect(getInegiDemographics('Venustiano Carranza', 'Coronel Tito Hernández')?.poblacion.total).toBe(2183);
      expect(getInegiDemographics('Venustiano Carranza', 'María Andrea')?.poblacion.total).toBe(2183);
    });
  });
});
