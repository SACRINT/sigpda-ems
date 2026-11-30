/**
 * paec-curricular-core.ts — Mapper PAEC → DocumentModel (rebanada piloto "núcleo curricular").
 *
 * Cubre Mapeo, Detalle Curricular, Plan Operativo Semestre A/B (8 columnas), Cadena de Valor
 * Transversal y Calendario de Gobernanza reutilizando `paec-shared.ts`.
 */

import { textOr, type DocumentModel } from '../document-model';
import {
  PAEC_CONTENT_GUARDS,
  PaecModelNotNormalizedError,
  assertCleanPaecProject,
  buildPaecDetalleTableBlock,
  buildPaecGobernanzaTableBlock,
  buildPaecMapeoTableBlock,
  buildPaecPlanAndChainSections,
  type PaecBuildOptions,
} from './paec-shared';
import type { PaecProject } from '@/types/paec';

export { PAEC_CONTENT_GUARDS, PaecModelNotNormalizedError };
export type PaecCurricularCoreOptions = PaecBuildOptions;

export function buildPaecCurricularCoreModel(
  project: PaecProject,
  options: PaecCurricularCoreOptions = {}
): DocumentModel {
  assertCleanPaecProject(project);

  const school = (project.schoolContext ?? {}) as Record<string, unknown>;
  const mapeo = project.fase2Mapeo ?? [];
  const detalle = project.fase2DetalleCurricular ?? [];
  const planA = project.fase3PlanOperativoA ?? project.fase2PlanOperativo?.semestreA ?? [];
  const planB = project.fase3PlanOperativoB ?? project.fase2PlanOperativo?.semestreB ?? [];
  const calendario = project.fase4Gobernanza?.calendario ?? [];

  const sections: DocumentModel['sections'] = [
    {
      id: 'mapeo-detalle',
      orientation: 'portrait',
      blocks: [
        {
          type: 'keyValue',
          rows: [
            { label: 'Plantel', value: textOr(school.schoolName, 'Plantel no registrado') },
            { label: 'CCT', value: textOr(school.cct, 'CCT no registrado') },
            { label: 'Zona escolar', value: textOr(school.schoolZone, 'Zona no registrada') },
            { label: 'Municipio', value: textOr(school.municipality, 'Municipio no registrado') },
            { label: 'Docente coordinador', value: textOr(options.teacherName, 'Docente Coordinador') },
          ],
        },
        { type: 'heading', level: 1, text: 'Mapeo Curricular de UACs', subtitle: 'Vinculación de cada asignatura con la problemática comunitaria' },
        buildPaecMapeoTableBlock(mapeo, { includeWeeklyHours: false, id: 'paec-mapeo' }),
        { type: 'heading', level: 1, text: 'Detalle Curricular por Semestre', subtitle: 'Propósitos formativos, progresiones y actividades clave' },
        buildPaecDetalleTableBlock(detalle, { includeResponsibles: false, id: 'paec-detalle' }),
      ],
    },
    ...buildPaecPlanAndChainSections(planA, planB),
  ];

  if (calendario.length > 0) {
    sections.push({
      id: 'gobernanza',
      orientation: 'portrait',
      blocks: [
        { type: 'heading', level: 1, text: 'Gobernanza Escolar — Calendario de Sesiones y Seguimiento' },
        buildPaecGobernanzaTableBlock(calendario, 'paec-gobernanza'),
      ],
    });
  }

  return {
    schemaVersion: 1,
    kind: 'paec',
    title: textOr(project.projectName, 'Proyecto Escolar Comunitario'),
    subtitle: 'Programa Aula, Escuela y Comunidad — Núcleo curricular y operativo',
    locale: 'es-MX',
    metadata: {
      projectId: String(project.id ?? ''),
      cct: textOr(school.cct, ''),
      cycleType: String(project.cycleType ?? ''),
    },
    sections,
  };
}
