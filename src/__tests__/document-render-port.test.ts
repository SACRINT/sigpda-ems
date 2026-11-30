/**
 * document-render-port.test.ts — Pruebas arquitectónicas del DocumentRenderPort.
 *
 * Verifica sobre archivos REALMENTE renderizados:
 *  1. Utilidades del modelo (anchos exactos, validación, guardias).
 *  2. Escape seguro de Typst ante texto hostil (no inyección).
 *  3. DOCX: tablas de ancho fijo, suma exacta de columnas y orientación por sección.
 *  4. Mappers PAEC (núcleo curricular y PEC completo), PMC y PIPS: contratos y rechazos.
 *  5. Paridad DOCX ↔ PDF (Typst) por cobertura de contenido (>= 99%) y estructura de tablas.
 *  6. Determinismo del PDF (mismo modelo → mismo hash SHA-256).
 *  7. Política opt-in (`resolveRequestedDocumentEngine` + `serveUnifiedExportResponse`).
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import JSZip from 'jszip';
import {
  PAEC_CONTENT_GUARDS,
  PIPS_CONTENT_GUARDS,
  PMC_CONTENT_GUARDS,
  PaecModelNotNormalizedError,
  PmcModelValidationError,
  buildPaecCurricularCoreModel,
  buildPaecFullDocumentModel,
  buildPipsDocumentModel,
  buildPmcDocumentModel,
  columnWidthsDxa,
  computeModelFingerprint,
  computeWordCoverage,
  contentWidthDxa,
  createDocumentRenderer,
  DocumentModelValidationError,
  extractPdfText,
  iterateModelText,
  modelToTypstSource,
  renderDocument,
  resolveRequestedDocumentEngine,
  serveUnifiedExportResponse,
  validateDocumentModel,
  verifyRenderParity,
  type DocumentModel,
} from '@/lib/document-render';
import {
  isTypstAvailable,
  isTypstAvailableSync,
  resetTypstAvailabilityCache,
} from '@/lib/editorial/typst-compiler';
import { normalizePaecProject } from '@/lib/paec/normalize-project';
import {
  GOLDEN_PAEC_PROJECT,
  GOLDEN_PMC_PROJECT,
} from '../../tests/fixtures/paec-pmc-golden/fixtures';
import type { PaecProject, PlanOperativoRow } from '@/types/paec';
import type { PipsProject } from '@/types/pips';

const hasTypst = isTypstAvailableSync();

const HOSTILE = 'Diseña "folleto" #1 & análisis $50 * 3 _ <b> @ruta [x] \\ ~ = - + / ñ Ñ ü #import "x"';

function baseModel(overrides: Partial<DocumentModel> = {}): DocumentModel {
  return {
    schemaVersion: 1,
    kind: 'generic',
    title: 'Documento de prueba',
    locale: 'es-MX',
    metadata: {},
    sections: [
      {
        id: 's1',
        orientation: 'portrait',
        blocks: [
          { type: 'heading', level: 1, text: 'Sección uno' },
          {
            type: 'table',
            id: 't1',
            columns: [
              { header: 'Columna A', widthPct: 40 },
              { header: 'Columna B', widthPct: 60 },
            ],
            rows: [{ cells: ['alfa', 'beta'] }],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function stressPlan(prefix: string, semester: number, withChain: boolean): PlanOperativoRow[] {
  return Array.from({ length: 16 }, (_, i) => {
    const n = i + 1;
    const row: PlanOperativoRow = {
      phase: `Fase ${(n % 6) + 1}`,
      week: `Semana ${n}`,
      semester,
      uac: `${prefix} Asignatura ${((n - 1) % 4) + 1}`,
      progression: `Propósito Formativo ${(n % 8) + 1}: analiza el contexto comunitario ${n}.`,
      activity: `${HOSTILE} — actividad ${n}`,
      strategy: 'ABPC',
      responsibles: 'Docente titular',
      evaluationInstrument: 'Rúbrica analítica',
    };
    if (withChain && n <= 3) {
      return {
        ...row,
        chainId: 'CAD-A1',
        fromUac: n === 1 ? 'Inicio' : `${prefix} Asignatura ${n - 1}`,
        input: n === 1 ? 'Diagnóstico comunitario base' : `Producto ${n - 1} validado`,
        deliverable: `Producto ${n} validado`,
        toUac: n === 3 ? 'Cierre' : `${prefix} Asignatura ${n + 1}`,
      };
    }
    return { ...row, isolationJustification: 'Actividad disciplinar autónoma de seguimiento semanal.' };
  });
}

function samplePipsProject(): PipsProject {
  return {
    id: '00000000-0000-4000-8000-000000000201',
    zona_clave: '21FZS0086Z',
    zona_nombre: 'Zona Escolar 086 Sierra Norte',
    supervisor_name: 'Mtro. Ricardo Domínguez Silva',
    municipio_sede: 'Zacatlán',
    municipios_atiende: 'Zacatlán, Chignahuapan, Ahuazotepec',
    num_planteles: 2,
    subsistema: 'Bachillerato General Estatal',
    modalidad: 'Escolarizada',
    ciclo_escolar: '2026-2027',
    atps: 'Mtra. Laura Méndez Ortiz',
    presentacion_supervisor: 'Plan anual de acompañamiento técnico pedagógico centrado en la mejora continua de los aprendizajes.',
    pips_anterior_realizado: true,
    reflexion_pips_anterior: 'Durante el ciclo previo se consolidó el seguimiento bimestral en Consejo Técnico de Zona.',
    fortalezas_anterior: 'Trabajo colaborativo entre directivos\nEntrega oportuna de planeaciones didácticas',
    areas_oportunidad_anterior: 'Reducir reprobación en Pensamiento Matemático\nFortalecer cadenas transversales PAEC',
    planteles_json: [
      {
        no: 1,
        cct: '21EBH0999Z',
        nombre: 'BGO Sierra Norte Modelo',
        localidad: 'San Miguel Tenango',
        municipio: 'Zacatlán',
        hombres: 70,
        mujeres: 75,
        total: 145,
      },
      {
        no: 2,
        cct: '21EBH0888Y',
        nombre: 'BGO Cumbre Esmeralda',
        localidad: 'Jicolapa',
        municipio: 'Zacatlán',
        hombres: 58,
        mujeres: 64,
        total: 122,
      },
    ],
    diagnostico_contexto: 'Zona rural serrana con retos de movilidad estacional y alta participación comunitaria.',
    problematicas_json: [
      {
        id: 'prob-1',
        titulo: 'Rezago matemático en primer ingreso',
        descripcion: 'Se observa brecha diagnóstica en razonamiento algebraico y aritmético en primer semestre.',
        prioridad: 'alta',
      },
    ],
    objetivo_general: 'Acompañar al 100% de los planteles de la zona para elevar la aprobación y consolidar el MCCEMS.',
    objetivos_especificos_json: [
      {
        id: 'obj-1',
        numero: 1,
        descripcion: 'Fortalecer la planeación didáctica situada y la evaluación formativa.',
        metas: [
          {
            meta: 'Realizar 2 visitas formativas por plantel durante el ciclo 2026-2027',
            indicador: 'Porcentaje de visitas documentadas',
            responsable: 'Supervisión y ATP',
            fecha: 'Junio 2027',
          },
        ],
      },
    ],
    cronograma_json: [
      {
        actividad: 'Taller zonal de diseño curricular MCCEMS',
        objetivo: 'Objetivo 1',
        responsable: 'ATP Zona 086',
        mes: 'Septiembre',
        recursos: 'Proyector y guías SEMS',
        indicador: '100% de directivos asistentes',
      },
    ],
    evaluacion_json: [
      {
        indicador: 'Cobertura de visitas pedagógicas',
        meta: '100% de planteles atendidos',
        instrumento: 'Bitácora de acompañamiento',
      },
    ],
    current_step: 8,
    status: 'completed',
    updated_at: '2026-11-30T12:00:00.000Z',
  };
}

describe('DocumentRenderPort — modelo y validación', () => {
  it('1. columnWidthsDxa suma EXACTAMENTE el ancho de contenido en cualquier combinación', () => {
    const sets = [
      [33.3, 33.3, 33.4],
      [5.5, 9.7, 12.5, 25.1, 10.4, 11.8, 13.9, 11.1],
      [7, 20, 33, 15, 25],
      [100],
      [14.285, 14.285, 14.285, 14.285, 14.285, 14.285, 14.3],
    ];
    for (const orientation of ['portrait', 'landscape'] as const) {
      const total = contentWidthDxa(orientation);
      expect(total).toBe(orientation === 'portrait' ? 10800 : 14400);
      for (const pcts of sets) {
        const widths = columnWidthsDxa(pcts.map((p) => ({ header: 'h', widthPct: p })), total);
        expect(widths.reduce((a, b) => a + b, 0)).toBe(total);
        expect(widths.every((w) => Number.isInteger(w) && w > 0)).toBe(true);
      }
    }
  });

  it('2. validateDocumentModel detecta ids duplicados, aridad de filas y anchos inválidos', () => {
    const bad: DocumentModel = baseModel({
      sections: [
        {
          id: 's1',
          orientation: 'portrait',
          blocks: [
            { type: 'table', id: 'dup', columns: [{ header: 'A', widthPct: 50 }, { header: 'B', widthPct: 30 }], rows: [{ cells: ['solo una'] }] },
            { type: 'table', id: 'dup', columns: [{ header: 'A', widthPct: 100 }], rows: [] },
          ],
        },
        { id: 's1', orientation: 'landscape', blocks: [{ type: 'heading', level: 1, text: '  ' }] },
      ],
    });
    const codes = validateDocumentModel(bad).map((i) => i.code);
    expect(codes).toEqual(
      expect.arrayContaining(['DUPLICATE_SECTION_ID', 'DUPLICATE_TABLE_ID', 'TABLE_ROW_ARITY', 'TABLE_WIDTHS_INVALID', 'EMPTY_HEADING'])
    );
    expect(validateDocumentModel(baseModel())).toEqual([]);
  });

  it('3. renderDocument rechaza modelos inválidos y contenido contaminado (guardias PAEC)', async () => {
    await expect(renderDocument(baseModel({ title: ' ' }), 'typst-source')).rejects.toBeInstanceOf(DocumentModelValidationError);

    const dirty = baseModel();
    (dirty.sections[0]!.blocks[1] as { rows: Array<{ cells: string[] }> }).rows[0]!.cells[1] =
      'Actividad Clave [1], [2] y [3]: Propósito Formativo 0: texto';
    await expect(renderDocument(dirty, 'docx', { guards: PAEC_CONTENT_GUARDS })).rejects.toBeInstanceOf(DocumentModelValidationError);
    await expect(renderDocument(dirty, 'docx')).resolves.toBeDefined();
  });
});

describe('DocumentRenderPort — adaptadores', () => {
  it('4. Typst source escapa texto hostil como literal de cadena (sin inyección de markup)', async () => {
    const model = baseModel();
    (model.sections[0]!.blocks[1] as { rows: Array<{ cells: string[] }> }).rows[0]!.cells[1] = HOSTILE;
    const source = modelToTypstSource(model);
    expect(source).toContain('#"Diseña \\"folleto\\" #1 & análisis $50 * 3 _ <b> @ruta [x] \\\\ ~ = - + / ñ Ñ ü #import \\"x\\""');
    const withoutLiterals = source.replace(/#"(?:[^"\\]|\\.)*"/g, '');
    expect(withoutLiterals).not.toMatch(/#import/);

    const res = await createDocumentRenderer('typst-source').render(model);
    expect(res.extension).toBe('typ');
    expect(res.fingerprint.tableCount).toBe(1);
  });

  it('5. DOCX usa tablas de ancho fijo, columnas exactas y orientación por sección', async () => {
    const model = baseModel({
      sections: [
        baseModel().sections[0]!,
        {
          id: 's2',
          orientation: 'landscape',
          blocks: [
            {
              type: 'table',
              id: 't2',
              columns: [
                { header: 'A', widthPct: 5.5 },
                { header: 'B', widthPct: 9.7 },
                { header: 'C', widthPct: 12.5 },
                { header: 'D', widthPct: 25.1 },
                { header: 'E', widthPct: 10.4 },
                { header: 'F', widthPct: 11.8 },
                { header: 'G', widthPct: 13.9 },
                { header: 'H', widthPct: 11.1 },
              ],
              rows: [{ cells: ['1', '2', '3', '4', '5', '6', '7', '8'], highlight: true }],
            },
          ],
        },
      ],
    });
    const res = await createDocumentRenderer('docx').render(model);
    const zip = await JSZip.loadAsync(res.buffer);
    const xml = await zip.file('word/document.xml')!.async('string');

    const tables = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? [];
    expect(tables).toHaveLength(2);
    const expectedTotals = [10800, 14400];
    tables.forEach((tbl, idx) => {
      expect(tbl).toContain('w:type="fixed"');
      const grid = [...(tbl.match(/<w:gridCol w:w="(\d+)"/g) ?? [])].map((g) => Number(g.match(/\d+/)![0]));
      expect(grid.reduce((a, b) => a + b, 0)).toBe(expectedTotals[idx]);
    });
    expect((xml.match(/w:orient="landscape"/g) ?? []).length).toBe(1);
  });
});

describe('DocumentRenderPort — PAEC (núcleo curricular y PEC completo)', () => {
  const normalized: PaecProject = normalizePaecProject(GOLDEN_PAEC_PROJECT, { mode: 'export' }).project;

  it('6. Los mappers PAEC rechazan proyectos con contaminación sin normalizar', () => {
    const dirty: PaecProject = {
      ...GOLDEN_PAEC_PROJECT,
      fase2DetalleCurricular: [
        {
          semester: 3,
          uacName: 'Conserva frutas',
          progressionsOrPurposes: 'Actividad Clave [1], [2] y [3]: conserva frutas.',
          projectPhases: 'Fase 3',
          curricularJustification: 'Base técnica.',
        },
      ],
    };
    expect(() => buildPaecCurricularCoreModel(dirty)).toThrow(PaecModelNotNormalizedError);
    expect(() => buildPaecFullDocumentModel(dirty)).toThrow(PaecModelNotNormalizedError);
    expect(() => buildPaecCurricularCoreModel(normalized)).not.toThrow();
    expect(() => buildPaecFullDocumentModel(normalized)).not.toThrow();
  });

  it('7. Modelo núcleo y modelo completo del fixture golden: estructura coherente', () => {
    const core = buildPaecCurricularCoreModel(normalized, { teacherName: 'Docente Prueba' });
    expect(validateDocumentModel(core)).toEqual([]);
    const fpCore = computeModelFingerprint(core);
    expect(fpCore.tables.map((t) => t.id)).toEqual(
      expect.arrayContaining(['paec-mapeo', 'paec-detalle', 'paec-plan-a', 'paec-plan-b'])
    );
    const planA = fpCore.tables.find((t) => t.id === 'paec-plan-a')!;
    expect(planA.columns).toBe(8);
    expect(planA.rows).toBe((normalized.fase3PlanOperativoA ?? normalized.fase2PlanOperativo?.semestreA ?? []).length);

    const full = buildPaecFullDocumentModel(normalized, { teacherName: 'Docente Prueba' });
    expect(validateDocumentModel(full)).toEqual([]);
    const fpFull = computeModelFingerprint(full);
    expect(fpFull.tables.map((t) => t.id)).toEqual(
      expect.arrayContaining([
        'paec-diag-comunitario',
        'paec-diag-escolar',
        'paec-foda',
        'paec-mapeo',
        'paec-cronograma',
        'paec-detalle',
        'paec-plan-a',
        'paec-plan-b',
        'paec-carta',
        'paec-anexo-1',
        'paec-anexo-4',
        'paec-anexo-6',
        'paec-gobernanza',
        'paec-firmas',
      ])
    );
  });

  it('8. Paridad DOCX en PAEC núcleo y PAEC completo sobre el fixture golden', async () => {
    for (const model of [
      buildPaecCurricularCoreModel(normalized, { teacherName: 'Docente Prueba' }),
      buildPaecFullDocumentModel(normalized, { teacherName: 'Docente Prueba' }),
    ]) {
      const docx = await createDocumentRenderer('docx', PAEC_CONTENT_GUARDS).render(model);
      const report = await verifyRenderParity({ model, fingerprint: docx.fingerprint, docx: docx.buffer });
      expect(report.issues).toEqual([]);
      expect(report.docx!.coverage).toBeGreaterThanOrEqual(0.99);
      expect(report.docxTableCount).toBe(report.expectedTableCount);
    }
  });

  describe.skipIf(!hasTypst)('Typst disponible — PAEC', () => {
    it('9. Paridad DOCX ↔ PDF en PAEC núcleo y PAEC completo', async () => {
      for (const model of [
        buildPaecCurricularCoreModel(normalized, { teacherName: 'Docente Prueba' }),
        buildPaecFullDocumentModel(normalized, { teacherName: 'Docente Prueba' }),
      ]) {
        const docx = await createDocumentRenderer('docx', PAEC_CONTENT_GUARDS).render(model);
        const pdf = await createDocumentRenderer('pdf-typst', PAEC_CONTENT_GUARDS).render(model);
        expect(pdf.pageCount).toBeGreaterThan(0);
        expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
        const report = await verifyRenderParity({ model, fingerprint: pdf.fingerprint, docx: docx.buffer, pdf: pdf.buffer });
        expect(report.issues).toEqual([]);
        expect(report.pdf!.coverage).toBeGreaterThanOrEqual(0.99);
        expect(report.docx!.coverage).toBeGreaterThanOrEqual(0.99);
      }
    }, 90000);

    it('10. Estrés 2×16 semanas con texto hostil: DOCX y PDF conservan todo el contenido', async () => {
      const stress: PaecProject = {
        ...normalized,
        fase3PlanOperativoA: stressPlan('Matemáticas', 1, true),
        fase3PlanOperativoB: stressPlan('Humanidades', 2, false),
      };
      const model = buildPaecCurricularCoreModel(stress, { teacherName: 'Docente Prueba' });
      const planB = model.sections.find((s) => s.id === 'plan-b')!;
      const tableB = planB.blocks.find((b) => b.type === 'table') as { rows: Array<{ highlight?: boolean }> };
      expect(tableB.rows.filter((r) => r.highlight)).toHaveLength(1);

      const docx = await createDocumentRenderer('docx').render(model);
      const pdf = await createDocumentRenderer('pdf-typst').render(model);
      const report = await verifyRenderParity({ model, fingerprint: pdf.fingerprint, docx: docx.buffer, pdf: pdf.buffer });
      expect(report.issues).toEqual([]);

      const pdfText = await extractPdfText(pdf.buffer);
      const coverage = computeWordCoverage(model, pdfText);
      expect(coverage.missingSample).toEqual([]);
    }, 90000);

    it('11. El PDF PAEC completo es determinista: mismo modelo → mismo SHA-256', async () => {
      const model = buildPaecFullDocumentModel(normalized, { teacherName: 'Docente Prueba' });
      const a = await createDocumentRenderer('pdf-typst').render(model);
      const b = await createDocumentRenderer('pdf-typst').render(model);
      expect(a.sha256).toBe(b.sha256);
    }, 60000);
  });
});

describe('DocumentRenderPort — PMC y PIPS', () => {
  it('12. buildPmcDocumentModel valida estructura, rechaza defectos críticos y prohíbe términos de plataforma', async () => {
    const model = buildPmcDocumentModel(GOLDEN_PMC_PROJECT);
    expect(validateDocumentModel(model)).toEqual([]);
    const fp = computeModelFingerprint(model);
    expect(fp.tables.map((t) => t.id)).toEqual(
      expect.arrayContaining(['pmc-datos-plantel', 'pmc-indicadores', 'pmc-foda', 'pmc-plan-matriz-4-1', 'pmc-firmas'])
    );
    expect(model.sections.find((s) => s.id === 'pmc-plan-accion-matriz')?.orientation).toBe('landscape');
    expect(model.sections.find((s) => s.id === 'pmc-metas-personales')?.orientation).toBe('landscape');

    const badIndicators = {
      ...GOLDEN_PMC_PROJECT,
      indicadores_academicos: {
        ...(GOLDEN_PMC_PROJECT.indicadores_academicos as Record<string, unknown>),
        aprobacion_ant: 90,
        aprobacion_meta: 70,
      },
    };
    expect(() => buildPmcDocumentModel(badIndicators)).toThrow(PmcModelValidationError);

    const dirtyPlatform = {
      ...GOLDEN_PMC_PROJECT,
      diagnostico_generado: {
        ...(GOLDEN_PMC_PROJECT.diagnostico_generado as Record<string, unknown>),
        presentacion: 'Generado automáticamente en SIGPDA-EMS para su entrega oficial.',
      },
    };
    const dirtyModel = buildPmcDocumentModel(dirtyPlatform, { enforceAudit: false });
    await expect(renderDocument(dirtyModel, 'docx', { guards: PMC_CONTENT_GUARDS })).rejects.toBeInstanceOf(
      DocumentModelValidationError
    );
  });

  it('13. Paridad DOCX en PMC (GOLDEN_PMC_PROJECT) y PIPS', async () => {
    const pmcModel = buildPmcDocumentModel(GOLDEN_PMC_PROJECT);
    const pmcDocx = await createDocumentRenderer('docx', PMC_CONTENT_GUARDS).render(pmcModel);
    const pmcReport = await verifyRenderParity({ model: pmcModel, fingerprint: pmcDocx.fingerprint, docx: pmcDocx.buffer });
    expect(pmcReport.issues).toEqual([]);
    expect(pmcReport.docx!.coverage).toBeGreaterThanOrEqual(0.99);

    const pipsModel = buildPipsDocumentModel(samplePipsProject());
    expect(validateDocumentModel(pipsModel)).toEqual([]);
    const pipsDocx = await createDocumentRenderer('docx', PIPS_CONTENT_GUARDS).render(pipsModel);
    const pipsReport = await verifyRenderParity({ model: pipsModel, fingerprint: pipsDocx.fingerprint, docx: pipsDocx.buffer });
    expect(pipsReport.issues).toEqual([]);
    expect(pipsReport.docx!.coverage).toBeGreaterThanOrEqual(0.99);
  });

  describe.skipIf(!hasTypst)('Typst disponible — PMC y PIPS', () => {
    it('14. Paridad DOCX ↔ PDF y determinismo en PMC (GOLDEN_PMC_PROJECT)', async () => {
      const model = buildPmcDocumentModel(GOLDEN_PMC_PROJECT);
      const docx = await createDocumentRenderer('docx', PMC_CONTENT_GUARDS).render(model);
      const pdfA = await createDocumentRenderer('pdf-typst', PMC_CONTENT_GUARDS).render(model);
      const pdfB = await createDocumentRenderer('pdf-typst', PMC_CONTENT_GUARDS).render(model);
      expect(pdfA.sha256).toBe(pdfB.sha256);
      const report = await verifyRenderParity({ model, fingerprint: pdfA.fingerprint, docx: docx.buffer, pdf: pdfA.buffer });
      expect(report.issues).toEqual([]);
      expect(report.pdf!.coverage).toBeGreaterThanOrEqual(0.99);
    }, 90000);

    it('15. Paridad DOCX ↔ PDF en PIPS', async () => {
      const model = buildPipsDocumentModel(samplePipsProject());
      const docx = await createDocumentRenderer('docx', PIPS_CONTENT_GUARDS).render(model);
      const pdf = await createDocumentRenderer('pdf-typst', PIPS_CONTENT_GUARDS).render(model);
      const report = await verifyRenderParity({ model, fingerprint: pdf.fingerprint, docx: docx.buffer, pdf: pdf.buffer });
      expect(report.issues).toEqual([]);
      expect(report.pdf!.coverage).toBeGreaterThanOrEqual(0.99);
    }, 60000);
  });
});

describe('DocumentRenderPort — rollout opt-in y respuestas HTTP', () => {
  it('16. resolveRequestedDocumentEngine respeta legacy por defecto, query param y env override', () => {
    expect(resolveRequestedDocumentEngine({ url: 'http://localhost/api/docx/paec/1' }, {})).toBe('legacy');
    expect(resolveRequestedDocumentEngine({ url: 'http://localhost/api/docx/paec/1?engine=unified' }, {})).toBe('unified');
    expect(resolveRequestedDocumentEngine({ url: 'http://localhost/api/pdf/pmc/1?engine=unified-strict' }, {})).toBe('unified-strict');
    expect(resolveRequestedDocumentEngine({ url: 'http://localhost/api/pdf/pips/1?engine=typst-source' }, {})).toBe('typst-source');
    expect(
      resolveRequestedDocumentEngine({ url: 'http://localhost/api/docx/paec/1' }, { UNIFIED_DOC_ENGINE_ENABLED: 'true' })
    ).toBe('unified');
    expect(
      resolveRequestedDocumentEngine(
        { url: 'http://localhost/api/docx/paec/1?engine=legacy' },
        { UNIFIED_DOC_ENGINE_ENABLED: 'true' }
      )
    ).toBe('legacy');
  });

  it('17. serveUnifiedExportResponse conmuta entre legacy, unified DOCX, typst-source y HTTP 422 por guardia', async () => {
    const legacySpy = vi.fn(async () => Buffer.from('LEGACY-BYTES'));

    const legacyRes = await serveUnifiedExportResponse({
      engine: 'legacy',
      format: 'docx',
      filenameBase: 'Test_Doc',
      buildModel: () => baseModel(),
      legacyRender: legacySpy,
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers.get('X-Render-Engine')).toBe('legacy');
    expect(legacySpy).toHaveBeenCalledTimes(1);

    const unifiedDocxRes = await serveUnifiedExportResponse({
      engine: 'unified',
      format: 'docx',
      filenameBase: 'Test_Doc',
      buildModel: () => baseModel(),
      legacyRender: legacySpy,
    });
    expect(unifiedDocxRes.status).toBe(200);
    expect(unifiedDocxRes.headers.get('X-Render-Engine')).toBe('unified-docx');
    expect(unifiedDocxRes.headers.get('X-Document-Fingerprint')).toMatch(/^[a-f0-9]{64}$/);
    expect(legacySpy).toHaveBeenCalledTimes(1); // no invocó legado

    const typstSrcRes = await serveUnifiedExportResponse({
      engine: 'typst-source',
      format: 'pdf',
      filenameBase: 'Test_Doc',
      buildModel: () => baseModel(),
      legacyRender: legacySpy,
    });
    expect(typstSrcRes.status).toBe(200);
    expect(typstSrcRes.headers.get('X-Render-Engine')).toBe('unified-typst-source');
    expect(typstSrcRes.headers.get('Content-Disposition')).toContain('Test_Doc.typ');

    const badRes = await serveUnifiedExportResponse({
      engine: 'unified',
      format: 'docx',
      filenameBase: 'Dirty_Doc',
      buildModel: () => {
        const m = baseModel();
        m.sections[0]!.blocks.push({ type: 'paragraph', text: 'Texto generado en SIGPDA-EMS' });
        return m;
      },
      guards: PMC_CONTENT_GUARDS,
      legacyRender: legacySpy,
    });
    expect(badRes.status).toBe(422);
    const body = (await badRes.json()) as { code: string };
    expect(body.code).toBe('DOCUMENT_MODEL_VALIDATION_FAILED');

    const paecDirtyRes = await serveUnifiedExportResponse({
      engine: 'unified',
      format: 'docx',
      filenameBase: 'Paec_Dirty',
      buildModel: () => {
        throw new PaecModelNotNormalizedError([]);
      },
      legacyRender: legacySpy,
    });
    expect(paecDirtyRes.status).toBe(422);
    expect(((await paecDirtyRes.json()) as { code: string }).code).toBe('PAEC_MODEL_NOT_NORMALIZED');

    const pmcDirtyRes = await serveUnifiedExportResponse({
      engine: 'unified',
      format: 'pdf',
      filenameBase: 'Pmc_Dirty',
      buildModel: () => {
        throw new PmcModelValidationError(['inversión matemática']);
      },
      legacyRender: legacySpy,
    });
    expect(pmcDirtyRes.status).toBe(422);
    expect(((await pmcDirtyRes.json()) as { code: string }).code).toBe('PMC_MODEL_VALIDATION_FAILED');
  });

  it('18. Regresión P2: tabla vacía con encabezados únicos + emptyMessage conserva cobertura 1.0 y paridad OK', async () => {
    const emptyTblModel = baseModel({
      sections: [
        {
          id: 's-empty',
          orientation: 'portrait',
          blocks: [
            { type: 'heading', level: 1, text: 'Sección con tabla vacía' },
            {
              type: 'table',
              id: 't-empty',
              columns: [
                { header: 'ColumnaUnicaAlpha', widthPct: 50 },
                { header: 'ColumnaUnicaBeta', widthPct: 50 },
              ],
              rows: [],
              emptyMessage: 'Sin filas disponibles para mostrar en este corte.',
            },
          ],
        },
      ],
    });

    const texts = [...iterateModelText(emptyTblModel)].map((t) => t.text).join(' ');
    expect(texts).not.toContain('ColumnaUnicaAlpha');
    expect(texts).not.toContain('ColumnaUnicaBeta');
    expect(texts).toContain('Sin filas disponibles para mostrar en este corte.');

    const docx = await createDocumentRenderer('docx').render(emptyTblModel);
    const pdf = hasTypst ? await createDocumentRenderer('pdf-typst').render(emptyTblModel) : undefined;
    const report = await verifyRenderParity({
      model: emptyTblModel,
      fingerprint: docx.fingerprint,
      docx: docx.buffer,
      pdf: pdf?.buffer,
    });
    expect(report.issues).toEqual([]);
    expect(report.docx!.coverage).toBe(1);
    if (pdf) expect(report.pdf!.coverage).toBe(1);
  }, 60000);

  it('19. Regresión P2 real: PIPS con planteles_json y cronograma_json vacíos pasa paridad (>= 99%)', async () => {
    const sparsePips: PipsProject = {
      ...samplePipsProject(),
      planteles_json: [],
      cronograma_json: [],
    };
    const model = buildPipsDocumentModel(sparsePips);
    const docx = await createDocumentRenderer('docx', PIPS_CONTENT_GUARDS).render(model);
    const pdf = hasTypst ? await createDocumentRenderer('pdf-typst', PIPS_CONTENT_GUARDS).render(model) : undefined;
    const report = await verifyRenderParity({
      model,
      fingerprint: docx.fingerprint,
      docx: docx.buffer,
      pdf: pdf?.buffer,
    });
    expect(report.issues).toEqual([]);
    expect(report.docx!.coverage).toBeGreaterThanOrEqual(0.99);
    if (pdf) expect(report.pdf!.coverage).toBeGreaterThanOrEqual(0.99);
  }, 60000);

  it('20. El DOCX es bit-a-bit determinista (mismo modelo → mismo SHA-256) y isTypstAvailable memoiza', async () => {
    const model = baseModel();
    const a = await createDocumentRenderer('docx').render(model);
    const b = await createDocumentRenderer('docx').render(model);
    expect(a.sha256).toBe(b.sha256);

    resetTypstAvailabilityCache();
    const first = await isTypstAvailable();
    const second = await isTypstAvailable();
    expect(first).toBe(hasTypst);
    expect(second).toBe(first);
  });

  it('21. Contrato pre-piloto: todas las rutas DOCX/PDF/warmup declaran maxDuration=60 y check-editorial-worker es agnóstico de cwd', () => {
    const root = process.cwd();
    const routeFiles = [
      'src/app/api/pdf/paec/[id]/route.ts',
      'src/app/api/pdf/pmc/[id]/route.ts',
      'src/app/api/pdf/pips/[id]/route.ts',
      'src/app/api/docx/paec/[id]/route.ts',
      'src/app/api/docx/pmc/[id]/route.ts',
      'src/app/api/docx/pips/[id]/route.ts',
      'src/app/api/pdf/editorial-warmup/route.ts',
    ];
    for (const rel of routeFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(src, `${rel} debe exportar maxDuration = 60`).toMatch(/export\s+const\s+maxDuration\s*=\s*60\s*;/);
    }

    const healthScript = fs.readFileSync(path.join(root, 'scripts/check-editorial-worker.mjs'), 'utf8');
    expect(healthScript).toContain('import.meta.url');
    expect(healthScript).not.toContain('process.cwd()');
  });
});
