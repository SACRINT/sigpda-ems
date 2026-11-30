/**
 * paec-shared.ts — Primitivas y bloques compartidos entre mappers PAEC (núcleo curricular y PEC completo).
 * Evita duplicar guardias, extracción de Plan Operativo, Cadenas Transversales, Mapeo, Detalle y Gobernanza.
 */

import { SCHOOL_YEAR } from '@/lib/config';
import {
  detectPaecTextContamination,
  inspectPaecProjectCleanliness,
  type PaecCleanlinessIssue,
} from '@/lib/paec/normalize-project';
import {
  extractPaecValueChainRows,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import {
  safeIsoDateLabel,
  textOr,
  type ContentGuard,
  type DocBlock,
  type DocSection,
  type DocTableColumn,
  type DocTableRow,
} from '../document-model';
import type {
  DetalleCurricularRow,
  MapeoRow,
  PaecCalendarioItem,
  PaecProject,
  PlanOperativoRow,
} from '@/types/paec';

export class PaecModelNotNormalizedError extends Error {
  constructor(public readonly issues: PaecCleanlinessIssue[]) {
    super(
      `El proyecto PAEC no está normalizado (${issues.length} defecto(s)); ejecute prepareAndAuditPaecExport antes de construir el DocumentModel. ` +
        issues
          .slice(0, 3)
          .map((i) => `${i.section}[${i.rowIndex}].${i.field} (${i.type})`)
          .join(', ')
    );
    this.name = 'PaecModelNotNormalizedError';
  }
}

const GENERIC_TOPIC_PREFIX_RE = /^(?:contenido formativo|(?:saberes|contenidos) contextualizados de )/i;

/** Guardias de contenido PAEC: misma SSoT que el inspector de limpieza del proyecto. */
export const PAEC_CONTENT_GUARDS: ContentGuard[] = [
  (text) => {
    const types = detectPaecTextContamination(text);
    return types.length > 0 ? `Contaminación PAEC (${types.join(', ')})` : null;
  },
  (text) => (GENERIC_TOPIC_PREFIX_RE.test(text.trim()) ? 'Tema genérico/placeholder' : null),
];

export interface PaecBuildOptions {
  teacherName?: string;
  /** Fecha determinista explícita (p. ej. para portadas); si se omite se deriva del proyecto o ciclo escolar. */
  generatedDate?: string;
}

export function assertCleanPaecProject(project: PaecProject): void {
  const issues = inspectPaecProjectCleanliness(project);
  if (issues.length > 0) {
    throw new PaecModelNotNormalizedError(issues);
  }
}

export function resolvePaecCycleLabel(cycleType: unknown): string {
  if (cycleType === 'A') return 'Semestre A (Semestres 1, 3 y 5 - 16 Semanas)';
  if (cycleType === 'B') return 'Semestre B (Semestres 2, 4 y 6 - 16 Semanas)';
  return 'Ciclo Escolar Completo Anual (Semestres A y B - 32 Semanas)';
}

export function resolvePaecDateLabel(project: PaecProject, explicitDate?: string): string {
  return safeIsoDateLabel(
    project.updatedAt ?? project.createdAt ?? project.updated_at ?? project.created_at,
    `Ciclo Escolar ${SCHOOL_YEAR}`,
    explicitDate
  );
}

export function resolveZoneMeta(schoolCtx: Record<string, unknown>): {
  zonaTexto: string;
  zonaNum: string | null;
  supervisionFirma: string;
  zonaFirmaTexto: string;
} {
  const zonaTexto = textOr(schoolCtx.schoolZone, 'Zona no registrada');
  const zonaNum = zonaTexto.match(/\d{2,4}/)?.[0] ?? null;
  return {
    zonaTexto,
    zonaNum,
    supervisionFirma: zonaNum ? `Supervisión Escolar Zona ${zonaNum}` : 'Supervisión Escolar',
    zonaFirmaTexto: zonaNum ? `Zona Escolar ${zonaNum} Puebla` : 'Zona no registrada',
  };
}

function weekLabel(week: unknown): string {
  const n = parsePaecWeekNumber(String(week ?? ''));
  return n > 0 ? `Sem. ${n}` : textOr(week, 'Sem. —');
}

export const PAEC_PLAN_COLUMNS: DocTableColumn[] = [
  { header: 'Sem.', widthPct: 5.5, align: 'center' },
  { header: 'Fase PEC', widthPct: 9.7 },
  { header: 'Materia / UAC', widthPct: 12.5 },
  { header: 'Actividad detallada de aprendizaje situado', widthPct: 25.1 },
  { header: 'Progresión / Propósito formativo', widthPct: 10.4 },
  { header: 'Estrategia didáctica', widthPct: 11.8 },
  { header: 'Responsables', widthPct: 13.9 },
  { header: 'Instrumento de evaluación', widthPct: 11.1 },
];

export function buildPaecPlanRows(rows: PlanOperativoRow[], highlightWeek16: boolean): DocTableRow[] {
  return rows.map((r) => {
    const n = parsePaecWeekNumber(String(r.week ?? ''));
    return {
      highlight: highlightWeek16 && n === 16,
      cells: [
        weekLabel(r.week),
        textOr(r.phase, 'Fase operativa'),
        textOr(r.uac, 'UACs participantes'),
        textOr(r.activity, 'Actividad situada'),
        textOr(r.progression, 'Sin progresión registrada'),
        textOr(r.strategy, 'Aprendizaje Basado en Proyectos'),
        textOr(r.responsibles, 'Docentes y estudiantes'),
        textOr(r.evaluationInstrument, 'Rúbrica de evaluación'),
      ],
    };
  });
}

export function buildPaecMapeoTableBlock(
  mapeo: MapeoRow[],
  options: { includeWeeklyHours?: boolean; id?: string } = {}
): Extract<DocBlock, { type: 'table' }> {
  const includeHours = Boolean(options.includeWeeklyHours);
  const columns: DocTableColumn[] = includeHours
    ? [
        { header: 'Sem.', widthPct: 7, align: 'center' },
        { header: 'Unidad de Aprendizaje (UAC)', widthPct: 24 },
        { header: 'Eje Temático / Progresión', widthPct: 26 },
        { header: 'Hrs/Sem', widthPct: 9, align: 'center' },
        { header: 'Vinculación con el Proyecto Comunitario', widthPct: 34 },
      ]
    : [
        { header: 'Sem.', widthPct: 7, align: 'center' },
        { header: 'Asignatura (UAC)', widthPct: 24 },
        { header: 'Tema / actividad práctica', widthPct: 27 },
        { header: 'Vinculación y progresión curricular', widthPct: 42 },
      ];

  const rows: DocTableRow[] = mapeo.map((m) => {
    const legacy = m as unknown as Record<string, unknown>;
    const sem = m.semester ?? legacy.semestre ?? 1;
    const uac = textOr(m.uacName ?? legacy.uac, 'UAC');
    const topic = textOr(m.topic ?? legacy.progresion, 'Tema no registrado');
    const linking = textOr(m.linking ?? legacy.vinculacion, 'Vinculación comunitaria');
    if (includeHours) {
      const hrs = typeof legacy.horasSemanales === 'number' ? legacy.horasSemanales : 4;
      return { cells: [`${sem}°`, uac, topic, `${hrs} h`, linking] };
    }
    return { cells: [`${sem}°`, uac, topic, linking] };
  });

  return {
    type: 'table',
    id: options.id ?? 'paec-mapeo',
    columns,
    rows,
    emptyMessage: 'Mapeo curricular pendiente de generación.',
  };
}

export function buildPaecDetalleTableBlock(
  detalle: DetalleCurricularRow[],
  options: { includeResponsibles?: boolean; id?: string } = {}
): Extract<DocBlock, { type: 'table' }> {
  const includeResp = Boolean(options.includeResponsibles);
  const columns: DocTableColumn[] = includeResp
    ? [
        { header: 'Sem.', widthPct: 7, align: 'center' },
        { header: 'UAC / Materia', widthPct: 19 },
        { header: 'Fase(s) PEC', widthPct: 13 },
        { header: 'Progresiones / Propósitos Formativos', widthPct: 28 },
        { header: 'Justificación y Estrategia', widthPct: 20 },
        { header: 'Responsables', widthPct: 13 },
      ]
    : [
        { header: 'Sem.', widthPct: 7, align: 'center' },
        { header: 'Asignatura (UAC)', widthPct: 20 },
        { header: 'Propósitos / progresiones', widthPct: 33 },
        { header: 'Fase(s) del proyecto', widthPct: 15 },
        { header: 'Justificación curricular', widthPct: 25 },
      ];

  const rows: DocTableRow[] = detalle.map((d) => {
    const legacy = d as unknown as Record<string, unknown>;
    const sem = d.semester ?? legacy.semestre ?? 1;
    const uac = textOr(d.uacName ?? legacy.uac, 'UAC');
    const prog = textOr(d.progressionsOrPurposes ?? legacy.progresionesOPropositos, 'Progresiones del MCCEMS');
    const phases = textOr(d.projectPhases ?? legacy.fasePec, 'Fase I-VI');
    const just = textOr(d.curricularJustification ?? legacy.estrategiaEnsenanza, 'Aprendizaje situado');
    if (includeResp) {
      return {
        cells: [`${sem}°`, uac, phases, prog, just, textOr(legacy.responsables, 'Academia Colegiada')],
      };
    }
    return { cells: [`${sem}°`, uac, prog, phases, just] };
  });

  return {
    type: 'table',
    id: options.id ?? 'paec-detalle',
    columns,
    rows,
    emptyMessage: 'Detalle curricular pendiente de generación.',
  };
}

export function buildPaecPlanAndChainSections(
  planA: PlanOperativoRow[],
  planB: PlanOperativoRow[]
): DocSection[] {
  const sections: DocSection[] = [
    {
      id: 'plan-a',
      orientation: 'landscape',
      blocks: [
        {
          type: 'heading',
          level: 1,
          text: 'Plan Operativo Territorial — Semestre A (16 semanas)',
          subtitle: 'Despliegue semanal con articulación multidisciplinaria',
        },
        {
          type: 'table',
          id: 'paec-plan-a',
          columns: PAEC_PLAN_COLUMNS,
          rows: buildPaecPlanRows(planA, false),
          emptyMessage: 'Plan operativo del Semestre A pendiente de generación.',
        },
      ],
    },
    {
      id: 'plan-b',
      orientation: 'landscape',
      blocks: [
        {
          type: 'heading',
          level: 1,
          text: 'Plan Operativo Territorial — Semestre B (16 semanas)',
          subtitle: 'La Semana 16 corresponde a la Feria Comunitaria de Aprendizajes',
        },
        {
          type: 'table',
          id: 'paec-plan-b',
          columns: PAEC_PLAN_COLUMNS,
          rows: buildPaecPlanRows(planB, true),
          emptyMessage: 'Plan operativo del Semestre B pendiente de generación.',
        },
      ],
    },
  ];

  const chains = extractPaecValueChainRows(planA, planB);
  if (chains.length > 0) {
    sections.push({
      id: 'cadenas',
      orientation: 'landscape',
      blocks: [
        {
          type: 'heading',
          level: 1,
          text: 'Cadena de Valor Transversal (insumo → entregable entre 3 o más UACs)',
          subtitle: 'Trazabilidad de cómo el producto de cada UAC es insumo de la siguiente asignatura',
        },
        {
          type: 'table',
          id: 'paec-cadenas',
          columns: [
            { header: 'Cadena', widthPct: 8, align: 'center' },
            { header: 'Sem. / alcance', widthPct: 9, align: 'center' },
            { header: 'UAC proveedora', widthPct: 14.5 },
            { header: 'Insumo recibido', widthPct: 17.5 },
            { header: 'UAC ejecutora', widthPct: 14.5 },
            { header: 'Entregable producido', widthPct: 20 },
            { header: 'UAC receptora', widthPct: 16.5 },
          ],
          rows: chains.map((link) => {
            const scope = link.semesterScope === 'Semestre A' ? 'Sem. A' : 'Sem. B';
            return {
              cells: [
                textOr(link.chainId),
                link.week ? `${scope} · ${link.week}` : scope,
                textOr(link.fromUac, 'Inicio de cadena'),
                textOr(link.input, 'Diagnóstico / datos iniciales'),
                textOr(link.uac),
                textOr(link.deliverable, link.activity),
                textOr(link.toUac, 'Cierre / Feria Comunitaria'),
              ],
            };
          }),
        },
      ],
    });
  }

  return sections;
}

export function buildPaecGobernanzaTableBlock(
  calendario: PaecCalendarioItem[],
  id = 'paec-gobernanza'
): Extract<DocBlock, { type: 'table' }> {
  return {
    type: 'table',
    id,
    columns: [
      { header: 'Tipo de sesión', widthPct: 22 },
      { header: 'Frecuencia', widthPct: 14 },
      { header: 'Participantes', widthPct: 22 },
      { header: 'Objetivo estratégico', widthPct: 24 },
      { header: 'Evidencia', widthPct: 18 },
    ],
    rows: calendario.map((c) => ({
      cells: [
        textOr(c.tipo),
        textOr(c.frecuencia),
        textOr(c.participantes),
        textOr(c.objetivo),
        textOr(c.evidencia),
      ],
    })),
    emptyMessage: 'Sin sesiones de gobernanza registradas.',
  };
}
