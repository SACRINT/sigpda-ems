/**
 * pips-document.ts — Mapper del Plan de Intervención Pedagógica de Supervisión (PIPS) → DocumentModel.
 * SIGPDA-EMS · Supervisión Escolar de Zona / DBEPA Puebla
 *
 * Cubre las 10 secciones oficiales del PIPS desde un único modelo verificable (DOCX / Typst PDF),
 * incluyendo tablas amplias en orientación horizontal (planteles y cronograma) para evitar cortes.
 */

import { SCHOOL_YEAR } from '@/lib/config';
import { FORBIDDEN_PLATFORM_TERMS_REGEX } from '@/lib/qa/forbidden-terms';
import { PLACEHOLDER_RE } from '@/lib/qa/paec-pmc-semantic-qa';
import type {
  PipsCronogramaActividad,
  PipsObjetivo,
  PipsPlantele,
  PipsProblematica,
  PipsProject,
} from '@/types/pips';
import {
  safeIsoDateLabel,
  textOr,
  type ContentGuard,
  type DocBlock,
  type DocSection,
  type DocumentModel,
} from '../document-model';

export const PIPS_CONTENT_GUARDS: ContentGuard[] = [
  (text) =>
    FORBIDDEN_PLATFORM_TERMS_REGEX.test(text)
      ? 'Término de plataforma privada prohibido en documento oficial PIPS'
      : null,
  (text) => (PLACEHOLDER_RE.test(text) ? 'Placeholder sin resolver en contenido oficial PIPS' : null),
];

export interface PipsBuildOptions {
  generatedDate?: string;
}

function asArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function linesToParagraphs(raw: unknown, fallback: string): DocBlock[] {
  const txt = typeof raw === 'string' ? raw.trim() : '';
  if (!txt) return [{ type: 'paragraph', text: fallback }];
  const lines = txt.split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.length > 0 ? lines : [fallback]).map((line) => ({
    type: 'paragraph' as const,
    text: line,
  }));
}

export function buildPipsDocumentModel(
  rawProject: PipsProject | Record<string, unknown>,
  options: PipsBuildOptions = {}
): DocumentModel {
  const p = rawProject as Record<string, unknown>;
  const zonaNombre = textOr(p.zona_nombre, 'Zona Escolar');
  const zonaClave = textOr(p.zona_clave, 'N/D');
  const ciclo = textOr(p.ciclo_escolar, SCHOOL_YEAR);
  const supervisor = textOr(p.supervisor_name, 'Supervisor(a) Escolar');
  const atps = textOr(p.atps, 'A.T.P.');

  const planteles = asArray<PipsPlantele>(p.planteles_json);
  const problematicas = asArray<PipsProblematica>(p.problematicas_json);
  const objetivos = asArray<PipsObjetivo>(p.objetivos_especificos_json);
  const cronograma = asArray<PipsCronogramaActividad>(p.cronograma_json);
  const evaluacion = asArray<{ indicador?: string; meta?: string; instrumento?: string }>(p.evaluacion_json);

  const totalT = planteles.reduce((s, pl) => s + (pl.total || 0), 0);
  const totalH = planteles.reduce((s, pl) => s + (pl.hombres || 0), 0);
  const totalM = planteles.reduce((s, pl) => s + (pl.mujeres || 0), 0);

  const dateLabel = safeIsoDateLabel(p.updated_at ?? p.created_at, `Ciclo Escolar ${ciclo}`, options.generatedDate);

  // --- PORTADA Y SECCIONES 1-3 ---
  const introBlocks: DocBlock[] = [
    {
      type: 'paragraph',
      text: 'Secretaría de Educación Pública del Estado de Puebla · Subsecretaría de Educación Media Superior · Dirección de Bachilleratos Estatales y Preparatoria Abierta',
      bold: true,
      align: 'center',
    },
    {
      type: 'heading',
      level: 1,
      text: '1. Datos Generales de la Supervisión Escolar',
      subtitle: `Plan de Intervención y Acompañamiento Pedagógico (PIPS) · Ciclo Escolar ${ciclo}`,
    },
    {
      type: 'table',
      id: 'pips-datos-generales',
      columns: [
        { header: 'Campo', widthPct: 32 },
        { header: 'Valor', widthPct: 68 },
      ],
      rows: [
        { cells: ['Clave de la Zona Escolar', zonaClave] },
        { cells: ['Nombre de la Zona Escolar', zonaNombre] },
        { cells: ['Supervisor(a)', supervisor] },
        { cells: ['Municipio Sede', textOr(p.municipio_sede, 'N/D')] },
        { cells: ['Municipios que Atiende', textOr(p.municipios_atiende, 'N/D')] },
        { cells: ['Número de Planteles', textOr(p.num_planteles ?? planteles.length, '0')] },
        { cells: ['Tipo de Subsistema', textOr(p.subsistema, 'Bachillerato General Estatal')] },
        { cells: ['Modalidad', textOr(p.modalidad, 'Escolarizada')] },
        { cells: ['Ciclo Escolar', ciclo] },
        { cells: ['Personal ATP', atps] },
        { cells: ['Fecha de Emisión', dateLabel] },
      ],
    },
    { type: 'heading', level: 1, text: '2. Presentación del Supervisor Escolar' },
    ...linesToParagraphs(
      p.presentacion_supervisor,
      'El supervisor escolar encabeza los procesos pedagógicos y administrativos de la zona.'
    ),
    { type: 'heading', level: 1, text: '3. Reflexión del PIPS Anterior' },
    ...(p.pips_anterior_realizado
      ? [
          { type: 'heading' as const, level: 2 as const, text: '3.1 Reflexión del Ciclo Anterior' },
          ...linesToParagraphs(p.reflexion_pips_anterior, 'Se realizó PIPS en el ciclo anterior.'),
          ...(typeof p.fortalezas_anterior === 'string' && p.fortalezas_anterior.trim()
            ? [
                { type: 'heading' as const, level: 2 as const, text: '3.2 Fortalezas Identificadas' },
                {
                  type: 'bullets' as const,
                  items: p.fortalezas_anterior.split('\n').map((l) => l.trim()).filter(Boolean),
                },
              ]
            : []),
          ...(typeof p.areas_oportunidad_anterior === 'string' && p.areas_oportunidad_anterior.trim()
            ? [
                { type: 'heading' as const, level: 2 as const, text: '3.3 Áreas de Oportunidad' },
                {
                  type: 'bullets' as const,
                  items: p.areas_oportunidad_anterior.split('\n').map((l) => l.trim()).filter(Boolean),
                },
              ]
            : []),
        ]
      : [
          {
            type: 'paragraph' as const,
            text: 'La supervisión tomó como base las problemáticas identificadas durante las visitas de acompañamiento y la revisión de documentos pedagógicos para construir el diagnóstico del presente ciclo.',
          },
        ]),
  ];

  // --- SECCIÓN 4: PLANTELES (HORIZONTAL PARA EVITAR CORTES EN 8 COLUMNAS) ---
  const plantelesSection: DocSection = {
    id: 'pips-diagnostico-planteles',
    orientation: 'landscape',
    blocks: [
      { type: 'heading', level: 1, text: '4. Diagnóstico de la Zona Escolar — Matrícula por Plantel' },
      {
        type: 'table',
        id: 'pips-planteles',
        columns: [
          { header: 'No.', widthPct: 5, align: 'center' },
          { header: 'CCT', widthPct: 14 },
          { header: 'Plantel', widthPct: 24 },
          { header: 'Localidad', widthPct: 17 },
          { header: 'Municipio', widthPct: 17 },
          { header: 'H', widthPct: 7, align: 'center' },
          { header: 'M', widthPct: 7, align: 'center' },
          { header: 'Total', widthPct: 9, align: 'center' },
        ],
        rows: planteles.map((pl, idx) => ({
          cells: [
            String(pl.no ?? idx + 1),
            textOr(pl.cct),
            textOr(pl.nombre),
            textOr(pl.localidad),
            textOr(pl.municipio),
            String(pl.hombres ?? 0),
            String(pl.mujeres ?? 0),
            String(pl.total ?? 0),
          ],
        })),
        emptyMessage: 'No se han registrado planteles adscritos en la matriz zonal.',
      },
      ...(totalT > 0
        ? [
            {
              type: 'paragraph' as const,
              text: `TOTAL ZONAL: ${totalH} Hombres + ${totalM} Mujeres = ${totalT} estudiantes`,
              bold: true,
              align: 'right' as const,
            },
          ]
        : []),
    ],
  };

  // --- SECCIÓN 4b-5: CONTEXTO, PROBLEMÁTICAS Y OBJETIVOS ---
  const diagObjetivosBlocks: DocBlock[] = [
    ...(typeof p.diagnostico_contexto === 'string' && p.diagnostico_contexto.trim()
      ? [
          { type: 'heading' as const, level: 2 as const, text: '4.2 Contexto Socioeducativo Territorial' },
          ...linesToParagraphs(p.diagnostico_contexto, ''),
        ]
      : []),
    ...(problematicas.length > 0
      ? [
          { type: 'heading' as const, level: 2 as const, text: '4.3 Problemáticas Pedagógicas Detectadas' },
          ...problematicas.flatMap((prob, i): DocBlock[] => [
            {
              type: 'heading',
              level: 3,
              text: `Problemática ${i + 1} (Prioridad ${textOr(prob.prioridad, 'media')}): ${textOr(prob.titulo)}`,
            },
            { type: 'paragraph', text: textOr(prob.descripcion) },
          ]),
        ]
      : []),
    { type: 'heading', level: 1, text: '5. Objetivos y Metas del PIPS' },
    ...(typeof p.objetivo_general === 'string' && p.objetivo_general.trim()
      ? [
          { type: 'heading' as const, level: 2 as const, text: '5.1 Objetivo General' },
          { type: 'paragraph' as const, text: p.objetivo_general.trim() },
        ]
      : []),
    ...(objetivos.length > 0
      ? [
          { type: 'heading' as const, level: 2 as const, text: '5.2 Objetivos Específicos y Metas' },
          ...objetivos.flatMap((obj, idx): DocBlock[] => [
            {
              type: 'heading',
              level: 3,
              text: `Objetivo ${obj.numero ?? idx + 1}: ${textOr(obj.descripcion)}`,
            },
            {
              type: 'table',
              id: `pips-obj-metas-${idx + 1}`,
              columns: [
                { header: 'Meta', widthPct: 35 },
                { header: 'Indicador', widthPct: 26 },
                { header: 'Responsable', widthPct: 21 },
                { header: 'Fecha de Verificación', widthPct: 18, align: 'center' },
              ],
              rows: (obj.metas ?? []).map((m) => ({
                cells: [textOr(m.meta), textOr(m.indicador), textOr(m.responsable), textOr(m.fecha)],
              })),
              emptyMessage: 'Sin metas operativas asociadas a este objetivo.',
            },
          ]),
        ]
      : []),
  ];

  // --- SECCIÓN 6: CRONOGRAMA (HORIZONTAL 6 COLUMNAS) ---
  const cronogramaSection: DocSection = {
    id: 'pips-cronograma',
    orientation: 'landscape',
    blocks: [
      { type: 'heading', level: 1, text: '6. Cronograma de Implementación' },
      {
        type: 'table',
        id: 'pips-cronograma-tbl',
        columns: [
          { header: 'Actividad', widthPct: 25 },
          { header: 'Objetivo', widthPct: 15 },
          { header: 'Responsable', widthPct: 15 },
          { header: 'Mes', widthPct: 11, align: 'center' },
          { header: 'Recursos', widthPct: 17 },
          { header: 'Indicador', widthPct: 17 },
        ],
        rows: cronograma.map((c) => ({
          cells: [
            textOr(c.actividad),
            textOr(c.objetivo),
            textOr(c.responsable),
            textOr(c.mes),
            textOr(c.recursos),
            textOr(c.indicador),
          ],
        })),
        emptyMessage: 'El cronograma se elaborará al inicio del ciclo escolar con base en las fechas del Plan Anual de Trabajo Institucional.',
      },
    ],
  };

  // --- SECCIONES 7-10: SEGUIMIENTO, EVALUACIÓN, REFERENCIAS Y FIRMAS ---
  const evaluacionRows =
    evaluacion.length > 0
      ? evaluacion.map((e) => ({
          cells: [textOr(e.indicador), textOr(e.meta), textOr(e.instrumento)],
        }))
      : [
          { cells: ['% de documentos PAEC-PEC sin errores de alineación curricular', '90% o superior', 'Lista de cotejo PAEC'] },
          { cells: ['Visitas de acompañamiento realizadas vs. planeadas por plantel', 'Al menos 2/plantel/ciclo', 'Bitácora e informes'] },
          { cells: ['Variación % matrícula inicio vs. fin de ciclo', 'Reducción mínima del 5% en deserción', 'Forma 911'] },
          { cells: ['% de docentes con planeación didáctica validada', '90% o superior', 'Lista de cotejo'] },
        ];

  const cierreBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: '7. Métodos de Seguimiento y Observación del Cambio' },
    {
      type: 'paragraph',
      text: 'Para el seguimiento y evaluación de las acciones del PIPS se utilizarán los siguientes instrumentos, buscando la triangulación de perspectivas:',
    },
    {
      type: 'bullets',
      items: [
        'Bitácora del supervisor y ATPs (registros cualitativos de cada visita)',
        'Listas de cotejo para revisión de documentos PAEC-PEC y planeaciones didácticas',
        'Cuestionarios de percepción a directivos y docentes (inicio y fin de ciclo)',
        'Guía de observación de clase (al menos 1 visita/plantel/ciclo)',
        'Actas y productos de los CAPEMS',
        'Informes de visita administrativa (4 por ciclo escolar)',
        'Datos estadísticos de matrícula y aprovechamiento (Forma 911)',
      ],
    },
    { type: 'heading', level: 1, text: '8. Evaluación del Plan' },
    {
      type: 'table',
      id: 'pips-evaluacion',
      columns: [
        { header: 'Indicador de Éxito', widthPct: 36 },
        { header: 'Meta Cuantitativa', widthPct: 28 },
        { header: 'Instrumento de Verificación', widthPct: 36 },
      ],
      rows: evaluacionRows,
    },
    { type: 'heading', level: 1, text: '9. Referencias' },
    {
      type: 'bullets',
      items: [
        'Secretaría de Educación Pública. (2022). Marco Curricular Común de la Educación Media Superior. SEP.',
        'Secretaría de Educación Pública. (2025). Programa Aula, Escuela y Comunidad (PAEC) — 2.ª Edición. SEP-SEMS.',
        'Dirección de Bachilleratos Estatales y Preparatoria Abierta. (2025). Guía para la elaboración del PIPS. SEP Puebla.',
        'INEGI. (2020). Censo de Población y Vivienda 2020. https://www.inegi.org.mx',
      ],
    },
    { type: 'heading', level: 1, text: '10. Validación y Firmas' },
    {
      type: 'table',
      id: 'pips-firmas',
      columns: [
        { header: 'Elaboró', widthPct: 33.3, align: 'center' },
        { header: 'Revisó', widthPct: 33.3, align: 'center' },
        { header: 'Autorizó', widthPct: 33.4, align: 'center' },
      ],
      rows: [
        {
          cells: [
            `____________________\n${atps}\nZona Escolar ${zonaClave}`,
            `____________________\n${supervisor}\nSupervisor(a) Zona ${zonaNombre}`,
            `____________________\nDirección de Bachilleratos Estatales y Preparatoria Abierta\nSEP Puebla`,
          ],
        },
      ],
    },
  ];

  return {
    schemaVersion: 1,
    kind: 'generic',
    title: `Plan de Intervención Pedagógica de Supervisión (PIPS) — ${zonaNombre}`,
    subtitle: `Clave ${zonaClave} · Ciclo Escolar ${ciclo}`,
    locale: 'es-MX',
    metadata: {
      projectId: String(p.id ?? ''),
      zonaClave,
      cicloEscolar: ciclo,
      domain: 'pips',
    },
    sections: [
      { id: 'pips-intro', orientation: 'portrait', blocks: introBlocks },
      plantelesSection,
      { id: 'pips-diag-objetivos', orientation: 'portrait', blocks: diagObjetivosBlocks },
      cronogramaSection,
      { id: 'pips-cierre', orientation: 'portrait', blocks: cierreBlocks },
    ],
  };
}
