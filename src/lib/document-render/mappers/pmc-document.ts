/**
 * pmc-document.ts — Mapper Completo del Programa de Mejora Continua (PMC) → DocumentModel.
 * SIGPDA-EMS · SEP Puebla / MCCEMS / CREAA
 *
 * Reutiliza la misma fuente única de verdad (SSoT) que `generatePmcDocx` y el QA semántico:
 *  - `computePmcIndicatorValues` (F11 / 911)
 *  - `clasificarNormativaJerarquica`, `getObjetivoPmcText`, `getTextoInfraestructura`,
 *    `getTextoBeneficiosComunitarios`, `consolidateMetasPersonalesByTeacher`, `normalizePmcPeriodo`
 *  - `AREAS_OBLIGATORIAS_51`, `resolveAreaObligatoria51`, `PENDIENTE_DEFINICION_51`
 *  - `enrichMetaWithCatalogBase`, `cleanPmcPlaceholders`, `isValidStaffName`, `isCollectiveOrNonHumanEntity`
 *  - `auditPmcProject` y `FORBIDDEN_PLATFORM_TERMS_REGEX` / `PLACEHOLDER_RE`
 */

import { SCHOOL_YEAR } from '@/lib/config';
import { enrichMetaWithCatalogBase } from '@/lib/constants/pmc-catalogo-criterios';
import {
  PMC_CUADRO_2_CATEGORIAS,
  PMC_FICHAS_TECNICAS_HEADING,
  PMC_SUBSECCIONES_DIAGNOSTICO,
  PMC_TITULOS_SECCIONES,
  clasificarNormativaJerarquica,
  consolidateMetasPersonalesByTeacher,
  getObjetivoPmcText,
  getPmcCategoryTheme,
  getTextoBeneficiosComunitarios,
  getTextoInfraestructura,
  normalizePmcPeriodo,
} from '@/lib/pmc-document-structure';
import {
  computePmcIndicatorValues,
  type PmcStatisticalContext,
} from '@/lib/pmc-indicator-calculator';
import {
  parseJson,
  safeStr,
  type DiagnosticoGenerado,
  type FodaData,
  type IndicadoresAcademicos,
  type MetaInstitucional,
  type NormativaDoc,
  type PlanAccion,
  type PmcProject,
} from '@/lib/pmc/docx/helpers';
import {
  AREAS_OBLIGATORIAS_51,
  PENDIENTE_DEFINICION_51,
  resolveAreaObligatoria51,
} from '@/lib/pmc/docx/sections-diagnostico';
import { cleanPmcPlaceholders } from '@/lib/pmc/plan-element-normalizer';
import { isCollectiveOrNonHumanEntity, isValidStaffName } from '@/lib/pmc/staff-reconciler';
import { FORBIDDEN_PLATFORM_TERMS_REGEX } from '@/lib/qa/forbidden-terms';
import {
  PLACEHOLDER_RE,
  auditPmcProject,
  type PmcProjectLike,
} from '@/lib/qa/paec-pmc-semantic-qa';
import type { PmcMetaInstitucional } from '@/types/pmc';
import {
  safeIsoDateLabel,
  textOr,
  type ContentGuard,
  type DocBlock,
  type DocSection,
  type DocumentModel,
} from '../document-model';

export class PmcModelValidationError extends Error {
  constructor(public readonly fails: string[]) {
    super(`El proyecto PMC presenta defectos críticos (${fails.length}): ${fails.slice(0, 3).join(' | ')}`);
    this.name = 'PmcModelValidationError';
  }
}

export const PMC_CONTENT_GUARDS: ContentGuard[] = [
  (text) =>
    FORBIDDEN_PLATFORM_TERMS_REGEX.test(text)
      ? 'Término de plataforma privada prohibido en documento oficial SEP/SEMS'
      : null,
  (text) => (PLACEHOLDER_RE.test(text) ? 'Placeholder sin resolver en contenido oficial PMC' : null),
];

export interface PmcBuildOptions {
  /** Si es false, omite el rechazo automático de `auditPmcProject` (útil en borradores/previews). Default: true. */
  enforceAudit?: boolean;
  /** Fecha determinista explícita; por defecto se deriva del proyecto o ciclo escolar. */
  generatedDate?: string;
}

const DEFAULT_NORMATIVA_DOCS = [
  {
    orden: 1,
    titulo: 'Constitución Política de los Estados Unidos Mexicanos (Art. 3°)',
    articulos: ['Garantiza el derecho a la educación integral, inclusiva, universal, pública, gratuita, laica y de excelencia orientada al desarrollo humano.'],
  },
  {
    orden: 2,
    titulo: 'Ley General de Educación (Arts. 107, 108 y 109)',
    articulos: ['Establece la obligatoriedad del Programa de Mejora Continua en Educación Media Superior como instrumento estructurado de planeación participativa.'],
  },
  {
    orden: 3,
    titulo: 'Ley de Educación del Estado de Puebla (Arts. 80, 81 y 83)',
    articulos: ['Dispone la conformación participativa del PMC en los Consejos Técnicos Escolares y la vinculación corresponsable con la comunidad.'],
  },
  {
    orden: 4,
    titulo: 'Marco Curricular Común de la Educación Media Superior (MCCEMS - Acuerdo 09/08/23)',
    articulos: ['Fundamenta la formación socioemocional, recursos sociocognitivos, áreas del conocimiento y el vínculo pedagógico aula-escuela-comunidad.'],
  },
  {
    orden: 5,
    titulo: 'Lineamientos Oficiales del PMC para Educación Media Superior (SEMS / SEP Puebla)',
    articulos: ['Norma la priorización de categorías, diagnóstico escolar, formulación de metas CREAA y corresponsabilidad del colectivo docente.'],
  },
];

export function buildPmcDocumentModel(
  project: PmcProject,
  options: PmcBuildOptions = {}
): DocumentModel {
  if (options.enforceAudit !== false) {
    const audit = auditPmcProject(project as unknown as PmcProjectLike, { strict: false });
    if (!audit.passed) {
      throw new PmcModelValidationError(audit.fails);
    }
  }

  const normativa = parseJson<NormativaDoc>(project.normativa);
  const diag = parseJson<DiagnosticoGenerado>(project.diagnostico_generado);
  const indic = parseJson<IndicadoresAcademicos>(project.indicadores_academicos);
  const statsCtx = parseJson<PmcStatisticalContext>(project.statistical_context);
  const foda = parseJson<FodaData & { cruzado?: Record<string, unknown> }>(project.foda);
  const plan = parseJson<PlanAccion>(project.plan_accion);
  const categoriasRaw = parseJson<Array<{ id?: string; nombre?: string; temas?: string[] }>>(project.categorias_priorizadas);
  const categorias = Array.isArray(categoriasRaw) ? categoriasRaw : [];
  const ciclo = textOr(project.ciclo_escolar, SCHOOL_YEAR);
  const dateLabel = safeIsoDateLabel(project.updated_at ?? project.created_at, `Ciclo Escolar ${ciclo}`, options.generatedDate);

  // --- PORTADA Y DATOS DEL PLANTEL ---
  const portadaBlocks: DocBlock[] = [
    {
      type: 'paragraph',
      text: 'Gobierno del Estado de Puebla · Secretaría de Educación Pública · Dirección de Educación Media Superior',
      bold: true,
      align: 'center',
    },
    {
      type: 'heading',
      level: 1,
      text: 'Datos Institucionales del Plantel',
      subtitle: `Programa de Mejora Continua (PMC) · Ciclo Escolar ${ciclo}`,
    },
    {
      type: 'table',
      id: 'pmc-datos-plantel',
      columns: [
        { header: 'Campo Institucional', widthPct: 33 },
        { header: 'Valor Registrado', widthPct: 67 },
      ],
      rows: [
        { cells: ['Nombre del Plantel', textOr(project.school_name, 'Plantel no registrado')] },
        { cells: ['CCT', textOr(project.school_cct, 'N/D')] },
        { cells: ['Municipio', textOr(project.municipality, 'N/D')] },
        { cells: ['Localidad', textOr(project.locality, 'N/D')] },
        { cells: ['Zona Escolar', textOr(project.school_zone, 'N/D')] },
        { cells: ['Subsistema', textOr(project.subsystem, 'BGE')] },
        { cells: ['Director(a)', textOr(project.director_name, 'Director(a) del Plantel')] },
        { cells: ['Supervisor(a)', textOr(project.supervisor_name, 'Supervisor(a) de Zona')] },
        { cells: ['Fecha de Elaboración / Emisión', dateLabel] },
      ],
    },
    {
      type: 'heading',
      level: 2,
      text: 'Estructura General del Documento',
    },
    {
      type: 'bullets',
      items: [
        PMC_TITULOS_SECCIONES.PRESENTACION,
        PMC_TITULOS_SECCIONES.OBJETIVO,
        PMC_TITULOS_SECCIONES.NORMATIVIDAD,
        PMC_TITULOS_SECCIONES.DIAGNOSTICO,
        PMC_TITULOS_SECCIONES.PRIORIZACION,
        PMC_TITULOS_SECCIONES.PLAN_ACCION,
        PMC_TITULOS_SECCIONES.METAS_INDIVIDUALES,
        PMC_TITULOS_SECCIONES.PARTICIPANTES_CONTROL,
      ],
    },
  ];

  // --- PRESENTACIÓN, OBJETIVO Y NORMATIVIDAD ---
  const textoPresentacion =
    safeStr(diag.presentacion) ||
    `El ${textOr(project.school_name, 'plantel escolar')}, con CCT ${textOr(project.school_cct, 'N/D')} y ubicado en la localidad de ${textOr(project.locality, 'N/D')}, municipio de ${textOr(project.municipality, 'N/D')}, Puebla, presenta su Programa de Mejora Continua (PMC) para el ciclo escolar ${ciclo}. Este instrumento de planeación directiva se fundamenta en el artículo 3° constitucional y se alinea con la Nueva Escuela Mexicana (NEM), el MCCEMS y la política educativa estatal CREAA.`;

  const normDocs = Array.isArray(normativa?.documentos) && normativa.documentos.length > 0
    ? normativa.documentos
    : DEFAULT_NORMATIVA_DOCS;
  const normGrupos = clasificarNormativaJerarquica(normDocs);
  const rawNormDesc = safeStr(normativa?.descripcion).replace(/14\/08\/22/g, '09/08/23');
  const normDesc =
    rawNormDesc ||
    'El presente Plan de Mejora Continua (PMC) se sustenta en el marco jurídico y normativo vigente para el Bachillerato General del Estado de Puebla (BGE), en el marco del MCCEMS y la Subsecretaría de Educación Media Superior.';

  const marcoBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.PRESENTACION },
    { type: 'paragraph', text: textoPresentacion },
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.OBJETIVO },
    { type: 'heading', level: 2, text: 'Objetivo General' },
    { type: 'paragraph', text: getObjetivoPmcText(project.school_name, project.ciclo_escolar) },
    { type: 'heading', level: 2, text: 'Objetivos Específicos y Estratégicos' },
    {
      type: 'bullets',
      items: [
        'Fortalecer los aprendizajes de trayectoria de las y los aprendientes en los Recursos Sociocognitivos fundamentales (Pensamiento Matemático, Lengua y Comunicación, Conciencia Histórica y Cultura Digital).',
        'Disminuir las tasas de deserción y reprobación escolar mediante estrategias integrales de tutoría, alertas tempranas y acompañamiento docente situado.',
        'Promover la vinculación activa y corresponsable con la comunidad escolar y el entorno territorial a través del Proyecto Escolar Comunitario (PAEC-PEC).',
      ],
    },
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.NORMATIVIDAD },
    { type: 'paragraph', text: normDesc },
    ...normGrupos.flatMap((grp, gIdx): DocBlock[] => [
      { type: 'heading', level: 2, text: grp.categoria },
      {
        type: 'table',
        id: `pmc-normativa-${gIdx + 1}`,
        columns: [
          { header: '#', widthPct: 6, align: 'center' },
          { header: 'Disposición Legal / Normativa', widthPct: 29 },
          { header: 'Artículos Aplicables', widthPct: 26 },
          { header: 'Justificación de Inclusión en el PMC', widthPct: 39 },
        ],
        rows: grp.documentos.map((doc, idx) => ({
          cells: [
            String(doc.orden ?? idx + 1),
            textOr(doc.titulo),
            Array.isArray(doc.articulos) && doc.articulos.length > 0 ? doc.articulos.join(', ') : 'Disposición general',
            textOr(doc.justificacion, 'Sustenta la planeación estratégica y metas formativas del plantel.'),
          ],
        })),
      },
    ]),
  ];

  // --- DIAGNÓSTICO Y PRIORIZACIÓN ---
  const indVals = computePmcIndicatorValues(indic, statsCtx);
  const contextoText =
    safeStr(diag.contexto || project.diagnostico_comunidad) ||
    'El plantel se ubica en un entorno que exige una intervención directiva basada en la gestión comunitaria, atendiendo las características socioculturales y desafíos de movilidad de la población escolar.';

  const fodaCruz = foda?.cruzado && typeof foda.cruzado === 'object' ? foda.cruzado : undefined;
  const catList = categorias.length > 0
    ? categorias
    : [
        { id: 'categoria_1', nombre: PMC_CUADRO_2_CATEGORIAS.categoria_1.nombreOficial, temas: ['Indicadores académicos (reprobación, eficiencia terminal y abandono escolar)', 'Formación y actualización docente'] },
        { id: 'categoria_2', nombre: PMC_CUADRO_2_CATEGORIAS.categoria_2.nombreOficial, temas: ['Seguimiento al desempeño docente en el aula', 'Vinculación con instituciones educativas, empresas o fundaciones'] },
        { id: 'categoria_3', nombre: PMC_CUADRO_2_CATEGORIAS.categoria_3.nombreOficial, temas: ['Estrategias y proyectos para la erradicación de la violencia y cultura de paz', 'Promoción de hábitos de vida saludable'] },
      ];

  const diagBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.DIAGNOSTICO },
    { type: 'heading', level: 2, text: PMC_SUBSECCIONES_DIAGNOSTICO.CONTEXTO },
    { type: 'paragraph', text: contextoText },
    { type: 'heading', level: 2, text: PMC_SUBSECCIONES_DIAGNOSTICO.INDICADORES },
    {
      type: 'table',
      id: 'pmc-indicadores',
      columns: [
        { header: 'Indicador Oficial', widthPct: 50 },
        { header: 'Ciclo Anterior (Línea Base)', widthPct: 25, align: 'center' },
        { header: 'Meta Ciclo Actual', widthPct: 25, align: 'center' },
      ],
      rows: [
        { cells: ['Índice de Aprobación Escolar', indVals.aprobacion.ant, indVals.aprobacion.meta] },
        { cells: ['Índice de Reprobación Escolar', indVals.reprobacion.ant, indVals.reprobacion.meta] },
        { cells: ['Tasa de Abandono Escolar', indVals.abandono.ant, indVals.abandono.meta] },
        { cells: ['Eficiencia Terminal', indVals.eficiencia.ant, indVals.eficiencia.meta] },
        { cells: ['Matrícula Escolar Oficial (911)', indVals.matricula.ant, indVals.matricula.meta] },
      ],
    },
    ...(diag.analisis_indicadores ? [{ type: 'paragraph' as const, text: diag.analisis_indicadores }] : []),
    { type: 'heading', level: 2, text: PMC_SUBSECCIONES_DIAGNOSTICO.INFRAESTRUCTURA },
    { type: 'paragraph', text: getTextoInfraestructura(project) },
    { type: 'heading', level: 2, text: PMC_SUBSECCIONES_DIAGNOSTICO.BENEFICIOS },
    { type: 'paragraph', text: getTextoBeneficiosComunitarios(project) },
    { type: 'heading', level: 2, text: PMC_SUBSECCIONES_DIAGNOSTICO.FODA },
    {
      type: 'table',
      id: 'pmc-foda',
      columns: [
        { header: 'FORTALEZAS (F) / OPORTUNIDADES (O)', widthPct: 50 },
        { header: 'DEBILIDADES (D) / AMENAZAS (A)', widthPct: 50 },
      ],
      rows: [
        {
          cells: [
            `FACTORES INTERNOS — FORTALEZAS:\n${textOr(foda.fortalezas, 'Compromiso docente, trabajo colegiado y procesos estandarizados.')}`,
            `FACTORES INTERNOS — DEBILIDADES:\n${textOr(foda.debilidades, 'Rezago académico de ingreso y recursos tecnológicos limitados.')}`,
          ],
        },
        {
          cells: [
            `FACTORES EXTERNOS — OPORTUNIDADES:\n${textOr(foda.oportunidades, 'Vinculación con instituciones locales y gestión de infraestructura comunitaria.')}`,
            `FACTORES EXTERNOS — AMENAZAS:\n${textOr(foda.amenazas, 'Condiciones geográficas complejas y limitaciones de transporte público.')}`,
          ],
        },
      ],
    },
    ...(fodaCruz
      ? [
          {
            type: 'table' as const,
            id: 'pmc-foda-cruzado',
            caption: 'Estrategias Cruzadas FODA (FO, DO, FA, DA)',
            columns: [
              { header: 'Cruce Estratégico', widthPct: 24 },
              { header: 'Línea de Acción Derivada', widthPct: 76 },
            ],
            rows: [
              { cells: ['Estrategia FO', textOr(fodaCruz.fo, 'Potenciar fortalezas con oportunidades externas.')] },
              { cells: ['Estrategia DO', textOr(fodaCruz.do, 'Superar debilidades aprovechando oportunidades.')] },
              { cells: ['Estrategia FA', textOr(fodaCruz.fa, 'Mitigar amenazas mediante fortalezas del plantel.')] },
              { cells: ['Estrategia DA', textOr(fodaCruz.da, 'Reducir vulnerabilidades internas ante riesgos externos.')] },
            ],
          },
        ]
      : []),
    ...(diag.sintesis_foda ? [{ type: 'paragraph' as const, text: diag.sintesis_foda }] : []),
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.PRIORIZACION },
    {
      type: 'paragraph',
      text:
        safeStr(diag.priorizacion) ||
        'Para el ciclo escolar se establecen las categorías y ámbitos de acción estratégicos orientados a atender las problemáticas prioritarias detectadas en el diagnóstico socioeducativo, bajo la política CREAA.',
    },
    {
      type: 'table',
      id: 'pmc-priorizacion',
      columns: [
        { header: 'N°', widthPct: 8, align: 'center' },
        { header: 'Categoría Priorizada (Política CREAA - Cuadro 2)', widthPct: 40 },
        { header: 'Temas y Ámbitos de Intervención Seleccionados', widthPct: 52 },
      ],
      rows: catList.map((cat, idx) => {
        const theme = getPmcCategoryTheme(cat.nombre || cat.id, (cat.temas || []).join(' '));
        const temas = Array.isArray(cat.temas) && cat.temas.length > 0
          ? cat.temas.map((t) => `- ${t}`).join('\n')
          : 'Todos los ámbitos prioritarios aplicables';
        return {
          cells: [
            String(idx + 1),
            textOr(cat.nombre, `${theme.categoriaTitulo}: ${theme.nombreOficial}`),
            temas,
          ],
        };
      }),
    },
  ];

  // --- PLAN DE ACCIÓN: MATRIZ GENERAL 4.1 (HORIZONTAL) ---
  const metas = (plan.metas_institucionales ?? []).map(
    (m) => enrichMetaWithCatalogBase(m as PmcMetaInstitucional, project) as MetaInstitucional
  );

  const matrizSection: DocSection = {
    id: 'pmc-plan-accion-matriz',
    orientation: 'landscape',
    blocks: [
      {
        type: 'heading',
        level: 1,
        text: PMC_TITULOS_SECCIONES.PLAN_ACCION,
        subtitle: 'Matriz General de Metas Institucionales y Plan de Acción (Formato 4.1 Estrategia de Implementación)',
      },
      {
        type: 'table',
        id: 'pmc-plan-matriz-4-1',
        columns: [
          { header: 'Categoría', widthPct: 11 },
          { header: 'Subcategoría', widthPct: 10 },
          { header: 'Metas', widthPct: 16 },
          { header: 'Acciones Específicas', widthPct: 13 },
          { header: 'Responsables', widthPct: 10 },
          { header: 'Productos', widthPct: 9 },
          { header: 'Seguimiento', widthPct: 9 },
          { header: 'Inicio', widthPct: 6.5, align: 'center' },
          { header: 'Término', widthPct: 6.5, align: 'center' },
          { header: 'Observaciones', widthPct: 9 },
        ],
        rows: metas.map((m) => {
          const subcat =
            m.tema ||
            (Array.isArray(m.subcategorias_vinculadas) && m.subcategorias_vinculadas.length > 0
              ? m.subcategorias_vinculadas.join(', ')
              : 'General');
          return {
            cells: [
              textOr(m.nombre_categoria ?? m.categoria, 'Ámbito General'),
              textOr(subcat, 'General'),
              textOr(cleanPmcPlaceholders(m.meta), 'Meta en proceso'),
              textOr(cleanPmcPlaceholders(m.accion_especifica ?? m.estrategia), 'Acción institucional'),
              textOr(m.personal_designado, 'Colectivo Escolar'),
              textOr(cleanPmcPlaceholders(m.entregable), 'Reporte de seguimiento'),
              textOr(cleanPmcPlaceholders(m.estrategias_seguimiento), 'Cortes en Consejo Técnico Escolar'),
              textOr(m.periodo_inicio, 'Agosto 2026'),
              textOr(m.periodo_fin, 'Junio 2027'),
              textOr(cleanPmcPlaceholders(m.observaciones), 'Sin observaciones adicionales'),
            ],
          };
        }),
        emptyMessage: 'No se han registrado metas institucionales específicas en el plan de acción.',
      },
    ],
  };

  // --- PLAN DE ACCIÓN: TABLAS OBLIGATORIAS 5.1 + ADICIONALES + FICHAS TÉCNICAS ---
  const fichaBlocks: DocBlock[] = [];
  if (metas.length > 0) {
    fichaBlocks.push({
      type: 'heading',
      level: 1,
      text: 'Tablas Obligatorias del Plan de Acción (Formato 5.1)',
      subtitle: 'Cuatro áreas de observancia obligatoria y categorías adicionales del plantel',
    });

    const coveredMetaIndices = new Set<number>();
    AREAS_OBLIGATORIAS_51.forEach((area, aIdx) => {
      const resolved = resolveAreaObligatoria51(area, metas, coveredMetaIndices);
      if (resolved.matchingMeta) {
        const foundIdx = metas.indexOf(resolved.matchingMeta as MetaInstitucional);
        if (foundIdx !== -1) coveredMetaIndices.add(foundIdx);
      }
      const theme = getPmcCategoryTheme(area.id, area.titulo);
      fichaBlocks.push({ type: 'heading', level: 2, text: `${area.titulo} (${theme.categoriaTitulo})` });
      fichaBlocks.push({
        type: 'table',
        id: `pmc-area-obligatoria-${aIdx + 1}`,
        columns: [
          { header: 'Apartado Formato 5.1', widthPct: 33 },
          { header: `Contenido Oficial — ${theme.nombreOficial}`, widthPct: 67 },
        ],
        rows: [
          { cells: ['Meta establecida', resolved.metaEstablecida] },
          { cells: ['Estrategia de implementación para cumplir la meta', resolved.estrategiaImp] },
          { cells: ['Personal designado para la instrumentación y el seguimiento de la meta', resolved.personalDes] },
          { cells: ['Producto que comprobará el cumplimiento de la meta', resolved.productoComp] },
          { cells: ['Subcategorías que vincularán para cumplir la meta establecida', resolved.subcatVinc] },
          { cells: ['Situación actual en el plantel que justifica el establecimiento de la meta', resolved.situacionActual] },
        ],
      });
    });

    const additionalMetas = metas.filter((_, idx) => !coveredMetaIndices.has(idx));
    additionalMetas.forEach((rawExtra, mIdx) => {
      const extra = enrichMetaWithCatalogBase(rawExtra as PmcMetaInstitucional, project) as MetaInstitucional;
      const theme = getPmcCategoryTheme(extra.nombre_categoria || extra.categoria, extra.tema);
      const tituloExtra = extra.nombre_categoria
        ? `${extra.nombre_categoria}${extra.tema ? ` — ${extra.tema}` : ''}`
        : extra.tema || `Categoría Adicional ${mIdx + 1}`;
      const sit = [extra.necesidad, extra.diagnostico_meta].filter(Boolean).join(' — ') || extra.linea_base || PENDIENTE_DEFINICION_51;
      const subc =
        Array.isArray(extra.subcategorias_vinculadas) && extra.subcategorias_vinculadas.length > 0
          ? extra.subcategorias_vinculadas.join(', ')
          : extra.tema || extra.nombre_categoria || PENDIENTE_DEFINICION_51;

      fichaBlocks.push({ type: 'heading', level: 2, text: `${tituloExtra} (${theme.categoriaTitulo})` });
      fichaBlocks.push({
        type: 'table',
        id: `pmc-area-adicional-${mIdx + 1}`,
        columns: [
          { header: 'Apartado Formato 5.1', widthPct: 33 },
          { header: `Contenido Oficial — ${theme.nombreOficial}`, widthPct: 67 },
        ],
        rows: [
          { cells: ['Meta establecida', textOr(extra.meta, PENDIENTE_DEFINICION_51)] },
          { cells: ['Estrategia de implementación para cumplir la meta', textOr(extra.estrategia, PENDIENTE_DEFINICION_51)] },
          { cells: ['Personal designado para la instrumentación y el seguimiento de la meta', textOr(extra.personal_designado, PENDIENTE_DEFINICION_51)] },
          { cells: ['Producto que comprobará el cumplimiento de la meta', textOr(extra.entregable, PENDIENTE_DEFINICION_51)] },
          { cells: ['Subcategorías que vincularán para cumplir la meta establecida', textOr(subc, PENDIENTE_DEFINICION_51)] },
          { cells: ['Situación actual en el plantel que justifica el establecimiento de la meta', textOr(sit, PENDIENTE_DEFINICION_51)] },
        ],
      });
    });

    fichaBlocks.push({ type: 'heading', level: 2, text: PMC_FICHAS_TECNICAS_HEADING });
    metas.forEach((m, i) => {
      const theme = getPmcCategoryTheme(m.nombre_categoria || m.categoria, m.tema);
      const fichaRows: Array<{ cells: string[] }> = [
        { cells: ['Tema Específico', textOr(m.tema)] },
        { cells: ['Meta establecida', textOr(cleanPmcPlaceholders(m.meta))] },
        { cells: ['Estrategia de implementación para cumplir la meta', textOr(cleanPmcPlaceholders(m.estrategia))] },
        { cells: ['Línea Base Documentada', textOr(m.linea_base)] },
        { cells: ['Personal designado para la instrumentación y el seguimiento de la meta', textOr(m.personal_designado)] },
        { cells: ['Producto que comprobará el cumplimiento de la meta', textOr(m.entregable)] },
        {
          cells: [
            'Subcategorías vinculadas',
            Array.isArray(m.subcategorias_vinculadas) && m.subcategorias_vinculadas.length > 0
              ? m.subcategorias_vinculadas.join(', ')
              : textOr(m.tema || m.nombre_categoria, 'Ámbito General'),
          ],
        },
        {
          cells: [
            'Situación actual en el plantel que justifica el establecimiento de la meta',
            textOr([m.necesidad, m.diagnostico_meta].filter(Boolean).join(' — ') || m.linea_base, 'Situación académica diagnosticada en el plantel.'),
          ],
        },
        {
          cells: [
            'Período de Ejecución',
            m.periodo_inicio || m.periodo_fin
              ? `${textOr(m.periodo_inicio, 'N/D')} — ${textOr(m.periodo_fin, 'N/D')}`
              : 'N/D',
          ],
        },
      ];
      if (m.accion_especifica) fichaRows.push({ cells: ['Acción Específica (Formato 3.1)', textOr(cleanPmcPlaceholders(m.accion_especifica))] });
      if (m.finalidad) fichaRows.push({ cells: ['Finalidad de la Meta (Formato 3.1)', textOr(cleanPmcPlaceholders(m.finalidad))] });
      if (m.proceso_evaluacion) fichaRows.push({ cells: ['Proceso de Evaluación (Formato 3.1)', textOr(cleanPmcPlaceholders(m.proceso_evaluacion))] });
      if (m.estrategias_seguimiento) fichaRows.push({ cells: ['Estrategias de Seguimiento (Formato 4.1)', textOr(cleanPmcPlaceholders(m.estrategias_seguimiento))] });
      if (m.observaciones) fichaRows.push({ cells: ['Observaciones Generales (Formato 4.1)', textOr(cleanPmcPlaceholders(m.observaciones))] });

      fichaBlocks.push({
        type: 'heading',
        level: 3,
        text: `Ficha Técnica ${i + 1}: ${m.nombre_categoria || m.categoria || 'Ámbito Institucional'} (${theme.categoriaTitulo})`,
      });
      fichaBlocks.push({
        type: 'table',
        id: `pmc-ficha-tecnica-${i + 1}`,
        columns: [
          { header: 'Campo Descriptivo', widthPct: 34 },
          { header: 'Especificación de la Meta Institucional', widthPct: 66 },
        ],
        rows: fichaRows,
      });
    });
  } else {
    fichaBlocks.push({
      type: 'paragraph',
      text: 'Sin metas institucionales detalladas para generación de Fichas Técnicas.',
      italic: true,
    });
  }

  // --- METAS INDIVIDUALES (HORIZONTAL PARA EVITAR CORTES) ---
  const personal = consolidateMetasPersonalesByTeacher(plan.metas_personales ?? []);
  const metasPersonalesSection: DocSection = {
    id: 'pmc-metas-personales',
    orientation: 'landscape',
    blocks: [
      { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.METAS_INDIVIDUALES },
      {
        type: 'table',
        id: 'pmc-metas-personales-tbl',
        columns: [
          { header: 'N°', widthPct: 5, align: 'center' },
          { header: 'Nombre del Integrante', widthPct: 16 },
          { header: 'Cargo / Función', widthPct: 12 },
          { header: 'Meta y Compromiso Individual', widthPct: 26 },
          { header: 'Estrategia Individual', widthPct: 17 },
          { header: 'Entregable Comprobable', widthPct: 14 },
          { header: 'Período', widthPct: 10, align: 'center' },
        ],
        rows: personal.map((mp, i) => {
          const cleanMeta = cleanPmcPlaceholders(mp.meta_individual);
          const metaStr = cleanMeta && (cleanMeta.startsWith('[') || cleanMeta.startsWith('•'))
            ? cleanMeta
            : mp.categoria
            ? `[${mp.categoria}${mp.tema ? ` — ${mp.tema}` : ''}] ${cleanMeta || ''}`
            : cleanMeta;
          return {
            cells: [
              String(i + 1),
              textOr(mp.nombre, 'Personal'),
              textOr(mp.cargo, 'Docente'),
              textOr(metaStr, 'Compromiso de mejora'),
              textOr(cleanPmcPlaceholders(mp.estrategia), 'Seguimiento en aula'),
              textOr(cleanPmcPlaceholders(mp.entregable), 'Planeación y Portafolio'),
              normalizePmcPeriodo(mp.periodo),
            ],
          };
        }),
        emptyMessage: 'No se han registrado metas individuales de la plantilla docente en el sistema.',
      },
    ],
  };

  // --- SEGUIMIENTO, PARTICIPANTES Y FIRMAS ---
  const staffData = parseJson<Array<{ nombre?: string; cargo?: string; horas_base?: number | string | null }>>(project.staff_data);
  const participantesRaw = Array.isArray(staffData) && staffData.length > 0
    ? staffData
    : [{ nombre: project.director_name, cargo: 'Director(a)' }];
  const participantes = participantesRaw.filter((part) => {
    const n = part?.nombre?.trim();
    return isValidStaffName(n) && !isCollectiveOrNonHumanEntity(n);
  });

  const cierreBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: PMC_TITULOS_SECCIONES.PARTICIPANTES_CONTROL },
  ];

  if (metas.length > 0) {
    cierreBlocks.push(
      { type: 'heading', level: 2, text: 'Mecanismos de Seguimiento y Monitoreo Trimestral' },
      {
        type: 'paragraph',
        text: 'El seguimiento sistemático garantiza la pertinencia de las actividades y permite realizar ajustes oportunos en los colegiados de docentes y directivos.',
      },
      {
        type: 'table',
        id: 'pmc-seguimiento-cortes',
        columns: [
          { header: 'Período / Corte de Seguimiento', widthPct: 24 },
          { header: 'Meta Institucional Asociada', widthPct: 48 },
          { header: 'Responsable del Seguimiento', widthPct: 28 },
        ],
        rows: metas.map((m) => ({
          cells: [
            m.periodo_inicio || m.periodo_fin
              ? `${textOr(m.periodo_inicio, 'Corte 1')} a ${textOr(m.periodo_fin, 'Corte 2')}`
              : 'Período ordinario',
            textOr(cleanPmcPlaceholders(m.meta), 'Meta institucional programada'),
            textOr(m.personal_designado, 'Dirección / Colectivo Escolar'),
          ],
        })),
      }
    );
  }

  cierreBlocks.push(
    {
      type: 'paragraph',
      text: 'El presente Plan de Mejora Continua fue elaborado participativamente por el colectivo escolar del plantel, formalizando los acuerdos y compromisos institucionales para el ciclo escolar correspondiente.',
    },
    { type: 'heading', level: 2, text: 'Personal y Colectivo Escolar Participante' },
    {
      type: 'table',
      id: 'pmc-participantes',
      columns: [
        { header: 'N°', widthPct: 6, align: 'center' },
        { header: 'Nombre Completo del Personal', widthPct: 35 },
        { header: 'Cargo / Función en el CTE', widthPct: 24 },
        { header: 'Horas Base', widthPct: 13, align: 'center' },
        { header: 'Firma de Conformidad', widthPct: 22, align: 'center' },
      ],
      rows: participantes.map((part, idx) => ({
        cells: [
          String(idx + 1),
          textOr(part.nombre, 'Personal Escolar'),
          textOr(part.cargo, 'Docente'),
          part.horas_base != null && String(part.horas_base).trim() !== '' ? `${part.horas_base} hrs` : '—',
          '________________',
        ],
      })),
      emptyMessage: 'Personal docente adscrito en plantilla oficial del plantel.',
    },
    {
      type: 'table',
      id: 'pmc-firmas',
      caption: 'Constancia de Aprobación y Validación del Plan de Mejora Continua',
      columns: [
        { header: 'ELABORÓ', widthPct: 33.3, align: 'center' },
        { header: 'REVISÓ', widthPct: 33.3, align: 'center' },
        { header: 'VALIDÓ', widthPct: 33.4, align: 'center' },
      ],
      rows: [
        {
          cells: [
            `____________________\n${textOr(project.director_name, 'Director(a) del Plantel').toUpperCase()}\nDIRECTOR(A) DEL PLANTEL\nFirma y Sello del Plantel`,
            `____________________\nREPRESENTANTE DEL CTE\nCOLECTIVO DOCENTE DEL PLANTEL\nFirma y Rúbrica`,
            `____________________\n${textOr(project.supervisor_name, 'Supervisor(a) de Zona').toUpperCase()}\nSUPERVISOR(A) DE ZONA ESCOLAR\nVo. Bo. y Sello de Zona`,
          ],
        },
      ],
    }
  );

  return {
    schemaVersion: 1,
    kind: 'pmc',
    title: `Programa de Mejora Continua — ${textOr(project.school_name, 'Plantel Escolar')}`,
    subtitle: `Ciclo Escolar ${ciclo} · CCT: ${textOr(project.school_cct, 'N/D')}`,
    locale: 'es-MX',
    metadata: {
      projectId: String(project.id ?? ''),
      cct: textOr(project.school_cct, ''),
      cicloEscolar: ciclo,
    },
    sections: [
      { id: 'pmc-portada', orientation: 'portrait', blocks: portadaBlocks },
      { id: 'pmc-marco', orientation: 'portrait', blocks: marcoBlocks },
      { id: 'pmc-diagnostico', orientation: 'portrait', blocks: diagBlocks },
      matrizSection,
      { id: 'pmc-plan-fichas', orientation: 'portrait', blocks: fichaBlocks },
      metasPersonalesSection,
      { id: 'pmc-cierre', orientation: 'portrait', blocks: cierreBlocks },
    ],
  };
}
