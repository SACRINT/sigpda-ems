/**
 * paec-full.ts — Mapper Completo del Proyecto Escolar Comunitario (PEC / PAEC) → DocumentModel.
 *
 * Cubre las 4 Macro-Fases oficiales SEP Puebla / MCCEMS desde una sola fuente de verdad:
 *  - Portada y Cédula Institucional
 *  - Macro-Fase I: Diagnóstico Colectivo (Tablas 1–4 y FODA cruzado 4×2 sin emojis)
 *  - Macro-Fase II: Justificación, Pilares NEM, Propósitos MIFO, Alcance, Mapeo, Cronograma y Detalle
 *  - Macro-Fase III (A/B): Plan Operativo Semestre A/B y Cadena de Valor Transversal (Horizontal)
 *  - Macro-Fase III (C/D): Formalización Institucional y 6 Anexos Técnicos Oficiales
 *  - Macro-Fase IV: Gobernanza Multinivel, Metodología NEM, Informe Final, Metas vs Logros y Firmas
 */

import { SCHOOL_YEAR } from '@/lib/config';
import { parseFodaData } from '@/lib/paec/docx/helpers';
import {
  textOr,
  type DocBlock,
  type DocumentModel,
} from '../document-model';
import {
  assertCleanPaecProject,
  buildPaecDetalleTableBlock,
  buildPaecGobernanzaTableBlock,
  buildPaecMapeoTableBlock,
  buildPaecPlanAndChainSections,
  resolvePaecCycleLabel,
  resolvePaecDateLabel,
  resolveZoneMeta,
  type PaecBuildOptions,
} from './paec-shared';
import type {
  PaecCalendarioItem,
  PaecMetaLogroRow,
  PaecProject,
  SeguimientoRow,
  TableRow2Cols,
} from '@/types/paec';

function twoColRows(items: TableRow2Cols[], keys: [string, string], fallbackPrefix: string): Array<{ cells: string[] }> {
  return items.map((item, idx) => {
    const rec = item as unknown as Record<string, unknown>;
    return {
      cells: [
        textOr(rec.col1 ?? rec[keys[0]], `${fallbackPrefix} ${idx + 1}`),
        textOr(rec.col2 ?? rec[keys[1]], 'Sin descripción registrada'),
      ],
    };
  });
}

function likertTableBlock(
  id: string,
  caption: string,
  items: Array<{ reactivo?: string; dimension?: string }>
): Extract<DocBlock, { type: 'table' }> {
  return {
    type: 'table',
    id,
    caption,
    columns: [
      { header: 'Reactivo / Indicador Evaluado', widthPct: 45 },
      { header: 'Dimensión', widthPct: 20 },
      { header: 'TD (1)', widthPct: 7, align: 'center' },
      { header: 'D (2)', widthPct: 7, align: 'center' },
      { header: 'N (3)', widthPct: 7, align: 'center' },
      { header: 'A (4)', widthPct: 7, align: 'center' },
      { header: 'TA (5)', widthPct: 7, align: 'center' },
    ],
    rows: items.map((it) => ({
      cells: [textOr(it.reactivo), textOr(it.dimension), '( )', '( )', '( )', '( )', '( )'],
    })),
    emptyMessage: 'Sin reactivos de valoración registrados.',
  };
}

export function buildPaecFullDocumentModel(
  project: PaecProject,
  options: PaecBuildOptions = {}
): DocumentModel {
  assertCleanPaecProject(project);

  const sCtx = (project.schoolContext ?? {}) as Record<string, unknown>;
  const cCtx = (project.communityContext ?? {}) as Record<string, unknown>;
  const teacherName = textOr(options.teacherName, 'Docente Coordinador');
  const { zonaTexto, zonaNum, supervisionFirma, zonaFirmaTexto } = resolveZoneMeta(sCtx);
  const communityLabel = textOr(cCtx.communityName ?? cCtx.location, 'Comunidad Territorial');

  // --- PORTADA Y CÉDULA ---
  const portadaBlocks: DocBlock[] = [
    {
      type: 'heading',
      level: 1,
      text: 'Cédula Oficial de Identificación Institucional del Proyecto',
      subtitle: `Marco Curricular Común de la EMS (MCCEMS) · Ciclo Escolar ${SCHOOL_YEAR}`,
    },
    {
      type: 'paragraph',
      text: 'Gobierno del Estado de Puebla · Secretaría de Educación Pública · Subsecretaría de Educación Obligatoria · Dirección de Educación Media Superior',
      bold: true,
      align: 'center',
    },
    {
      type: 'keyValue',
      rows: [
        { label: 'Nombre del Proyecto', value: textOr(project.projectName, 'Proyecto Escolar Comunitario') },
        { label: 'Problemática Seleccionada', value: textOr(project.problemStatement, 'Problemática comunitaria prioritaria') },
        { label: 'Plantel Educativo', value: textOr(sCtx.schoolName, 'Plantel no registrado') },
        { label: 'Clave de Centro de Trabajo (CCT)', value: textOr(sCtx.cct, 'N/D') },
        { label: 'Zona Escolar / Municipio / Localidad', value: `${zonaTexto} | ${textOr(sCtx.municipality, 'N/D')} | ${textOr(sCtx.locality, 'N/D')}` },
        { label: 'Comunidad / Territorio de Impacto', value: `${communityLabel} (${textOr(cCtx.location, 'Territorio escolar')})` },
        { label: 'Tipo de Ciclo Operativo', value: resolvePaecCycleLabel(project.cycleType) },
        { label: 'Docente Coordinador / Responsable', value: teacherName },
        {
          label: 'Población Escolar y Docente',
          value: `Matrícula Estudiantil: ${textOr(sCtx.enrollment, 'S/D')} alumnos | Personal Docente: ${textOr(sCtx.teacherCount, 'S/D')} docentes`,
        },
        { label: 'Fecha de Registro y Emisión', value: resolvePaecDateLabel(project, options.generatedDate) },
      ],
    },
  ];

  // --- MACRO-FASE I: DIAGNÓSTICO COLECTIVO ---
  const diag = (project.fase1Diagnostico ?? {}) as Record<string, unknown>;
  const t1Data = (diag.tabla1 ?? diag.tabla1Comunidad ?? []) as TableRow2Cols[];
  const t2Data = (diag.tabla2 ?? diag.tabla2Educacion ?? []) as TableRow2Cols[];
  const t4Data = (diag.tabla4 ?? diag.tabla4Problemas ?? []) as TableRow2Cols[];
  const { fortalezas, oportunidades, debilidades, amenazas, estFO, estDO, estFA, estDA } = parseFodaData(diag.tabla3);

  const fodaJoin = (heading: string, items: string[]): string =>
    `${heading}\n${items.map((item) => `- ${item}`).join('\n')}`;

  const macroFase1Blocks: DocBlock[] = [
    { type: 'heading', level: 1, text: 'Macro-Fase I: Diagnóstico Colectivo y Contextualización Comunitaria' },
    { type: 'heading', level: 2, text: '1.1 Diagnóstico Comunitario Integral (Tabla 1)' },
    {
      type: 'table',
      id: 'paec-diag-comunitario',
      columns: [
        { header: 'Aspecto del Diagnóstico Comunitario', widthPct: 33 },
        { header: 'Descripción y Hallazgos Relevantes en el Entorno', widthPct: 67 },
      ],
      rows: twoColRows(t1Data, ['aspecto', 'descripcion'], 'Aspecto'),
      emptyMessage: 'Sin registros de diagnóstico comunitario.',
    },
    { type: 'heading', level: 2, text: '1.2 Diagnóstico del Centro Educativo (Tabla 2)' },
    {
      type: 'table',
      id: 'paec-diag-escolar',
      columns: [
        { header: 'Indicador del Contexto Escolar', widthPct: 33 },
        { header: 'Situación Actual y Capacidad Instalada', widthPct: 67 },
      ],
      rows: twoColRows(t2Data, ['aspecto', 'descripcion'], 'Indicador'),
      emptyMessage: 'Sin registros de diagnóstico educativo escolar.',
    },
    { type: 'heading', level: 2, text: '1.3 Matriz FODA con Estrategia Cruzada 4×2 (Tabla 3 / NEM)' },
    {
      type: 'table',
      id: 'paec-foda',
      columns: [
        { header: 'Eje de Diagnóstico FODA (Factores)', widthPct: 43 },
        { header: 'Estrategia Cruzada Derivada (FO, DO, FA, DA)', widthPct: 57 },
      ],
      rows: [
        {
          cells: [
            fodaJoin('FORTALEZAS (Factores Internos):', fortalezas),
            `Estrategia FO (Maxi-Maxi): ${estFO}`,
          ],
        },
        {
          cells: [
            fodaJoin('OPORTUNIDADES (Factores Externos):', oportunidades),
            `Estrategia DO (Mini-Maxi): ${estDO}`,
          ],
        },
        {
          cells: [
            fodaJoin('DEBILIDADES (Factores Internos):', debilidades),
            `Estrategia FA (Maxi-Mini): ${estFA}`,
          ],
        },
        {
          cells: [
            fodaJoin('AMENAZAS (Factores Externos):', amenazas),
            `Estrategia DA (Mini-Mini): ${estDA}`,
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '1.4 Proceso Técnico de Priorización del Problema Comunitario (Tabla 4)' },
    {
      type: 'table',
      id: 'paec-priorizacion',
      columns: [
        { header: 'Etapa Metodológica de Selección', widthPct: 33 },
        { header: 'Descripción del Proceso y Consensos Logrados', widthPct: 67 },
      ],
      rows: twoColRows(t4Data, ['etapa', 'descripcion'], 'Etapa'),
      emptyMessage: 'Sin etapas registradas en la priorización del problema.',
    },
  ];

  // --- MACRO-FASE II: JUSTIFICACIÓN Y DISEÑO CURRICULAR ---
  const j = (project.fase2Justificacion ?? {}) as Record<string, unknown>;
  const pilares = Array.isArray(j.pilares) && j.pilares.length > 0
    ? (j.pilares as string[])
    : [
        'Fomento de la identidad con México',
        'Responsabilidad ciudadana y social',
        'Honestidad como valor fundamental',
        'Participación en la transformación de la sociedad',
        'Respeto de la dignidad humana y cultura de paz',
        'Promoción de la interculturalidad',
        'Cuidado y preservación del medio ambiente',
      ];
  const prop = (j.proposito ?? {}) as Record<string, unknown>;
  const alcance = (j.alcance ?? {}) as Record<string, unknown>;
  const metasAlcance = Array.isArray(alcance.metas) ? (alcance.metas as string[]) : [];
  const partAlcance = Array.isArray(alcance.participantes) ? (alcance.participantes as string[]) : [];
  const recAlcance = Array.isArray(alcance.recursos) ? (alcance.recursos as string[]) : [];

  const mapeo = project.fase2Mapeo ?? [];
  const crono = project.fase2Cronograma ?? [];
  const detalle = project.fase2DetalleCurricular ?? [];

  const macroFase2Blocks: DocBlock[] = [
    { type: 'heading', level: 1, text: 'Macro-Fase II: Justificación Pedagógica y Diseño Curricular (MCCEMS)' },
    { type: 'heading', level: 2, text: '2.1 Fundamentación y Justificación del Proyecto' },
    {
      type: 'paragraph',
      text: textOr(
        j.introduction,
        'El presente Proyecto Escolar Comunitario se fundamenta en las directrices de la Nueva Escuela Mexicana, articulando el conocimiento científico, humanístico y tecnológico con la solución situada de los retos presentes en el entorno escolar y comunitario.'
      ),
    },
    { type: 'heading', level: 2, text: '2.2 Pilares de la Nueva Escuela Mexicana Incorporados' },
    { type: 'bullets', items: pilares.map((pilar) => textOr(pilar)) },
    { type: 'heading', level: 2, text: '2.3 Propósitos Integrales del Proyecto (MIFO / MCCEMS)' },
    {
      type: 'table',
      id: 'paec-propositos',
      columns: [
        { header: 'Dimensión del Propósito', widthPct: 30 },
        { header: 'Definición y Alcance Institucional', widthPct: 70 },
      ],
      rows: [
        {
          cells: [
            'Propósito Educativo',
            textOr(prop.educativo, 'Fortalecer el pensamiento crítico, las habilidades científicas y el trabajo interdisciplinario de los estudiantes a través del aprendizaje activo situado.'),
          ],
        },
        {
          cells: [
            'Propósito Social',
            textOr(prop.social, 'Promover la cohesión comunitaria, la participación ciudadana y el mejoramiento directo del bienestar territorial.'),
          ],
        },
        {
          cells: [
            'Propósito Funcional',
            textOr(prop.funcional, 'Desarrollar productos, soluciones técnicas e intervenciones tangibles con impacto demostrable y sostenible en el entorno.'),
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '2.4 Alcance, Participantes y Recursos' },
    {
      type: 'table',
      id: 'paec-alcance',
      columns: [
        { header: 'Categoría', widthPct: 30 },
        { header: 'Detalle Operativo', widthPct: 70 },
      ],
      rows: [
        {
          cells: [
            'Metas Cuantificables',
            metasAlcance.length > 0 ? metasAlcance.map((m) => `- ${m}`).join('\n') : 'Metas vinculadas con el perfil de egreso.',
          ],
        },
        {
          cells: [
            'Comunidad Participante',
            partAlcance.length > 0 ? partAlcance.map((pt) => `- ${pt}`).join('\n') : 'Alumnado, colegiado docente, autoridades comunitarias y familias.',
          ],
        },
        {
          cells: [
            'Recursos e Infraestructura',
            recAlcance.length > 0 ? recAlcance.map((r) => `- ${r}`).join('\n') : 'Recursos escolares, espacios públicos y aportaciones de aliados.',
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '2.5 Mapeo Curricular Integral y Cobertura Multidisciplinaria' },
    buildPaecMapeoTableBlock(mapeo, { includeWeeklyHours: true, id: 'paec-mapeo' }),
    { type: 'heading', level: 2, text: '2.6 Cronograma Bimestral Macro del Proyecto (6 Fases Oficiales)' },
    {
      type: 'table',
      id: 'paec-cronograma',
      columns: [
        { header: 'Fase Temática y Periodo', widthPct: 22 },
        { header: 'Propósito / Objetivo', widthPct: 21 },
        { header: 'Actividades Macro', widthPct: 24 },
        { header: 'Asignaturas Viga Maestra', widthPct: 20 },
        { header: 'Semestre(s)', widthPct: 13 },
      ],
      rows: crono.map((c, idx) => {
        const rec = c as unknown as Record<string, unknown>;
        const rawTitle = textOr(rec.phaseTitle ?? rec.tituloTematico, '');
        const rawPhase = textOr(rec.phase ?? rec.faseBimestral, `Fase ${idx + 1}`);
        const fase = rawTitle && !rawPhase.includes(rawTitle) ? `${rawPhase}: ${rawTitle}` : rawPhase;
        const sem = rec.semesterInvolved ?? rec.semestre ?? (rec.semester ? `Semestre ${rec.semester}` : 'Todos los semestres');
        return {
          cells: [
            fase,
            textOr(rec.objective ?? rec.objetivo, 'Propósito formativo'),
            textOr(rec.macroActivities ?? rec.actividad, 'Actividades de fase'),
            textOr(rec.responsibleSubjects ?? rec.uacParticipantes, 'Colegiado Docente'),
            textOr(sem, 'Todos los semestres'),
          ],
        };
      }),
      emptyMessage: 'Sin fases bimestrales registradas en el cronograma macro.',
    },
    { type: 'heading', level: 2, text: '2.7 Detalle Curricular: Progresiones y Propósitos Formativos' },
    buildPaecDetalleTableBlock(detalle, { includeResponsibles: true, id: 'paec-detalle' }),
  ];

  // --- MACRO-FASE III (A/B): PLANES OPERATIVOS Y CADENAS ---
  const planA = project.fase3PlanOperativoA ?? project.fase2PlanOperativo?.semestreA ?? [];
  const planB = project.fase3PlanOperativoB ?? project.fase2PlanOperativo?.semestreB ?? [];
  const planAndChainSections = buildPaecPlanAndChainSections(planA, planB);

  // --- MACRO-FASE III (C): FORMALIZACIÓN INSTITUCIONAL ---
  const imp = (project.fase3Implementacion ?? {}) as Record<string, unknown>;
  const carta = (imp.cartaInvitacion ?? {}) as Record<string, unknown>;
  const anexos = (project.fase2Anexos ?? {}) as Record<string, unknown>;
  const minuta = (imp.minutaArranque ?? anexos.anexo1Minuta ?? {}) as Record<string, unknown>;
  const firmasMinuta = Array.isArray(minuta.firmas) ? (minuta.firmas as Array<Record<string, unknown>>) : [];
  const acuerdos = Array.isArray(minuta.acuerdos) ? (minuta.acuerdos as Array<Record<string, unknown>>) : [];
  const oficios = Array.isArray(imp.oficiosAliados) ? (imp.oficiosAliados as Array<Record<string, unknown>>) : [];
  const dateLabel = resolvePaecDateLabel(project, options.generatedDate);

  const formalizacionBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: 'Macro-Fase III (C): Instrumentos de Formalización Institucional' },
    { type: 'heading', level: 2, text: '3.1 Carta de Convocatoria a la Asamblea Escolar y Comunitaria' },
    {
      type: 'table',
      id: 'paec-carta',
      columns: [
        { header: 'Elemento de Convocatoria', widthPct: 26 },
        { header: 'Contenido Oficial', widthPct: 74 },
      ],
      rows: [
        { cells: ['Asunto Oficial', textOr(carta.asunto, 'Convocatoria a Asamblea General para Presentación del PEC')] },
        { cells: ['Fecha de Expedición', textOr(carta.fecha, dateLabel)] },
        { cells: ['Destinatarios', textOr(carta.destinatarios, 'Padres de Familia, Autoridades Auxiliares y Líderes Comunitarios')] },
        { cells: ['Cuerpo del Mensaje', textOr(carta.cuerpo, 'Por medio de la presente se convoca a la comunidad a participar en la asamblea de instalación del PEC.')] },
        {
          cells: [
            'Datos de la Sesión',
            `Fecha: ${textOr(carta.fechaReunion, 'Por confirmar en asamblea')} | Hora: ${textOr(carta.hora, '10:00 hrs')} | Lugar: ${textOr(carta.lugar, 'Instalaciones del Plantel')}`,
          ],
        },
        {
          cells: [
            'Objetivos de la Reunión',
            ((Array.isArray(carta.objetivos) && carta.objetivos.length > 0
              ? (carta.objetivos as string[])
              : ['Presentar el diagnóstico comunitario', 'Conformar el comité de seguimiento'])
              .map((o) => `- ${o}`)
              .join('\n')),
          ],
        },
        {
          cells: [
            'Autoridad Convocante',
            `${textOr(carta.firmante, teacherName)} — ${textOr(carta.cargo, 'Director(a) del Plantel / Coordinador PEC')}`,
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '3.2 Minuta de Instalación del Comité de Seguimiento Comunitario' },
    {
      type: 'paragraph',
      text: `En las instalaciones del plantel ${textOr(sCtx.schoolName, 'educativo')}, siendo las ${textOr(minuta.hora, '10:00')} horas del día ${textOr(minuta.fecha, dateLabel)}, se reunieron los actores clave para formalizar el Comité de Seguimiento del Proyecto Escolar Comunitario, asentando los acuerdos de corresponsabilidad social y técnica.`,
    },
    {
      type: 'table',
      id: 'paec-comite',
      caption: 'Integrantes Constituidos del Comité de Seguimiento',
      columns: [
        { header: 'Nombre del Integrante', widthPct: 39 },
        { header: 'Cargo Institucional / Sector', widthPct: 33 },
        { header: 'Rol Asignado en el Comité', widthPct: 28 },
      ],
      rows: firmasMinuta.map((f) => ({
        cells: [
          textOr(f.nombre ?? f.participante, 'Integrante del Comité'),
          textOr(f.cargo ?? f.rol, 'Representante'),
          textOr(f.rolComite ?? f.responsabilidad, 'Integrante de Seguimiento'),
        ],
      })),
      emptyMessage: 'Comité constituido mediante asamblea comunitaria ordinaria del plantel.',
    },
    {
      type: 'table',
      id: 'paec-acuerdos',
      caption: 'Acuerdos Formalizados',
      columns: [
        { header: 'N°', widthPct: 8, align: 'center' },
        { header: 'Acuerdo', widthPct: 52 },
        { header: 'Responsable', widthPct: 23 },
        { header: 'Fecha Compromiso', widthPct: 17, align: 'center' },
      ],
      rows: acuerdos.map((a, idx) => ({
        cells: [
          String(idx + 1),
          textOr(a.acuerdo ?? a.descripcion, 'Acuerdo operativo del comité'),
          textOr(a.responsable, 'Comité de Seguimiento'),
          textOr(a.fecha ?? a.fechaCompromiso, 'Durante el ciclo'),
        ],
      })),
      emptyMessage: 'Acuerdos registrados en bitácora del comité escolar.',
    },
    { type: 'heading', level: 2, text: '3.3 Oficios de Gestión y Vinculación con Aliados Territoriales' },
    ...(oficios.length === 0
      ? [
          {
            type: 'paragraph' as const,
            text: 'Oficios oficiales de vinculación con Autoridad Auxiliar, Presidencia Municipal, Centro de Salud y Sector Productivo Local en gestión institucional.',
          },
        ]
      : oficios.map((oficio, idx) => ({
          type: 'table' as const,
          id: `paec-oficio-${idx + 1}`,
          caption: `Oficio de Colaboración #${idx + 1}: ${textOr(oficio.destinatario)} (${textOr(oficio.institucion)})`,
          columns: [
            { header: 'Rubro del Oficio', widthPct: 26 },
            { header: 'Detalle', widthPct: 74 },
          ],
          rows: [
            { cells: ['Destinatario y Cargo', `${textOr(oficio.destinatario)} — ${textOr(oficio.cargo)}`] },
            { cells: ['Institución / Dependencia', textOr(oficio.institucion)] },
            { cells: ['Asunto Institucional', textOr(oficio.asunto)] },
            { cells: ['Propuesta de Colaboración', textOr(oficio.propuestaColaboracion)] },
          ],
        }))),
  ];

  // --- MACRO-FASE III (D): CARPETA DE 6 ANEXOS TÉCNICOS ---
  const a1 = (anexos.anexo1 ?? anexos.anexo1Diagnostico ?? {}) as Record<string, unknown>;
  const a1Dimensiones = Array.isArray(a1.dimensiones) && a1.dimensiones.length > 0
    ? (a1.dimensiones as string[])
    : t1Data.length > 0
    ? t1Data.slice(0, 4).map((r) => `${textOr(r.col1)}: ${textOr(r.col2)}`)
    : [
        'Contexto sociocultural, dinámicas comunitarias y calidad de servicios en el territorio.',
        'Condiciones ambientales, necesidades prioritarias y factores de riesgo del entorno escolar.',
        'Recursos, saberes comunitarios y disposición participativa de familias y actores locales.',
        'Articulación formativa de las asignaturas con las problemáticas del territorio.',
      ];

  const anexo2 = (anexos.anexo2Seguimiento ?? []) as SeguimientoRow[];
  const a3 = (anexos.anexo3ReporteMensual ?? {}) as Record<string, unknown>;

  const a4Items = ((anexos.anexo4ImpactoComunidad as Record<string, unknown> | undefined)?.reactivos ?? [
    { reactivo: '1. El proyecto aborda una problemática auténtica, sentida y prioritaria para las familias de la comunidad.', dimension: 'Pertinencia Social' },
    { reactivo: '2. Se percibió una comunicación clara, respetuosa y constante por parte de los estudiantes y docentes.', dimension: 'Vinculación' },
    { reactivo: '3. Las actividades de campo y faenas se realizaron con orden, respeto y cuidado del entorno común.', dimension: 'Convivencia Ciudadana' },
    { reactivo: '4. Los prototipos, acciones o talleres impartidos brindaron soluciones útiles y prácticas al problema.', dimension: 'Impacto Técnico' },
    { reactivo: '5. La comunidad escolar tomó en cuenta las sugerencias y saberes de los vecinos y líderes locales.', dimension: 'Diálogo de Saberes' },
    { reactivo: '6. Se evidencia un cambio favorable y visible en el espacio territorial intervenido por el bachillerato.', dimension: 'Transformación' },
    { reactivo: '7. Recomendaría que este tipo de proyectos continúen implementándose en los siguientes ciclos escolares.', dimension: 'Sostenibilidad' },
    { reactivo: '8. En general, considero que el bachillerato es un motor positivo de desarrollo para nuestra comunidad.', dimension: 'Valoración Global' },
  ]) as Array<{ reactivo?: string; dimension?: string }>;

  const a5Items = ((anexos.anexo5AutoevaluacionEstudiantes as Record<string, unknown> | undefined)?.reactivos ?? [
    { reactivo: '1. Comprendí con claridad la vinculación entre los temas de clase y la solución del problema comunitario.', dimension: 'Sentido del Aprendizaje' },
    { reactivo: '2. Participé de manera activa, responsable y colaborativa en las brigadas de trabajo y faenas de campo.', dimension: 'Trabajo Colaborativo' },
    { reactivo: '3. Desarrollé habilidades de investigación, comunicación oral y resolución práctica de imprevistos.', dimension: 'Habilidades Socioformativas' },
    { reactivo: '4. Desarrollé empatía y mayor compromiso con las personas y familias de mi comunidad territorial.', dimension: 'Conciencia Ciudadana' },
    { reactivo: '5. Fui capaz de reflexionar críticamente sobre mis errores y buscar alternativas de mejora en el equipo.', dimension: 'Metacognición' },
    { reactivo: '6. Apliqué el pensamiento crítico y matemático para optimizar los recursos y materiales asignados.', dimension: 'Rigor Académico' },
    { reactivo: '7. El proyecto despertó mi interés por seguir aprendiendo y participar en causas sociales de mi localidad.', dimension: 'Proyecto de Vida' },
    { reactivo: '8. Mi contribución al equipo fue valiosa para el logro del prototipo final y la feria comunitaria.', dimension: 'Autoeficacia' },
  ]) as Array<{ reactivo?: string; dimension?: string }>;

  const a6Items = ((anexos.anexo6EvaluacionColegiado as Record<string, unknown> | undefined)?.reactivos ?? [
    { reactivo: '1. El colegiado docente articuló de forma efectiva los ejes temáticos y progresiones transversales.', dimension: 'Interdisciplinariedad' },
    { reactivo: '2. Se mantuvo una planeación coordinada que evitó la sobrecarga de tareas y duplicidad de actividades.', dimension: 'Organización Académica' },
    { reactivo: '3. Se acompañó de manera cercana y formativa a las brigadas de estudiantes en sus labores de campo.', dimension: 'Mediación Pedagógica' },
    { reactivo: '4. Se aplicaron instrumentos de evaluación auténtica (rúbricas, listas de cotejo y bitácoras de campo).', dimension: 'Evaluación Formativa' },
    { reactivo: '5. Se promovió el diálogo respetuoso y la toma de acuerdos corresponsables con el comité comunitario.', dimension: 'Vinculación Territorial' },
    { reactivo: '6. El colegiado analizó oportunamente los obstáculos detectados para realizar los ajustes necesarios.', dimension: 'Mejora Continua' },
    { reactivo: '7. Se sistematizaron las evidencias y testimonios requeridos para el expediente oficial del PEC.', dimension: 'Documentación Técnica' },
    { reactivo: '8. El trabajo colegiado fortaleció la identidad institucional del bachillerato y el clima escolar.', dimension: 'Cultura Institucional' },
  ]) as Array<{ reactivo?: string; dimension?: string }>;

  const anexosBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: 'Macro-Fase III (D): Carpeta de 6 Anexos Técnicos Oficiales' },
    { type: 'heading', level: 2, text: 'Anexo 1: Cédula de Diagnóstico Comunitario Participativo y Levantamiento de Campo' },
    {
      type: 'table',
      id: 'paec-anexo-1',
      columns: [
        { header: 'Elemento del Instrumento de Campo', widthPct: 30 },
        { header: 'Especificación Operativa', widthPct: 70 },
      ],
      rows: [
        {
          cells: [
            'Objetivo del Instrumento',
            textOr(a1.objetivo, 'Levantar información empírica directamente en territorio mediante técnicas participativas para fundamentar las acciones del proyecto escolar comunitario.'),
          ],
        },
        {
          cells: [
            'Metodología de Aplicación',
            textOr(a1.metodologia, 'Cédulas diagnósticas de campo, recorridos territoriales de observación guiada y diálogo estructurado con actores de la comunidad escolar y su entorno.'),
          ],
        },
        {
          cells: [
            'Universo de Muestreo',
            textOr(
              a1.universo,
              sCtx.enrollment && sCtx.enrollment !== 'S/D' && sCtx.enrollment !== 'N/D'
                ? `Población escolar del plantel (${sCtx.enrollment} estudiantes), colectivo docente y familias del entorno comunitario de impacto.`
                : 'Comunidad escolar y actores del entorno territorial inmediato delimitados en la fase de diagnóstico colectivo.'
            ),
          ],
        },
        { cells: ['Dimensiones Indagadas', a1Dimensiones.map((d) => `- ${d}`).join('\n')] },
        {
          cells: [
            'Responsables de Brigada',
            textOr(
              a1.responsables,
              teacherName !== 'Docente Coordinador'
                ? `${teacherName} y colectivo docente responsable con brigadas estudiantiles designadas por el comité del PAEC.`
                : 'Colectivo docente responsable y brigadas estudiantiles del plantel educativo.'
            ),
          ],
        },
        {
          cells: [
            'Criterios de Validación',
            textOr(a1.validacion, 'Cotejo con actas de asamblea comunitaria, acuerdos de colegiado docente y validación de las autoridades del plantel.'),
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: 'Anexo 2: Matriz de Monitoreo y Seguimiento Semanal por Asignatura (UAC)' },
    {
      type: 'table',
      id: 'paec-anexo-2',
      columns: [
        { header: 'Sem./Fase', widthPct: 12, align: 'center' },
        { header: 'UAC Responsable', widthPct: 18 },
        { header: 'Meta Operativa Semanal', widthPct: 24 },
        { header: 'Evidencia de Aprendizaje', widthPct: 24 },
        { header: 'Avance', widthPct: 11, align: 'center' },
        { header: 'Semáforo', widthPct: 11, align: 'center' },
      ],
      rows: anexo2.map((r, idx) => {
        const rec = r as unknown as Record<string, unknown>;
        const sem = textOr(rec.semana, String(idx + 1));
        const fase = textOr(rec.fase, 'Fase I');
        const pct = rec.avancePorcentaje ?? rec.porcentajeAvance ?? 100;
        const semf = textOr(rec.semaforo, 'verde').toUpperCase();
        return {
          cells: [
            `${sem} (${fase})`,
            textOr(rec.uac, 'UAC'),
            textOr(rec.metaOperativa ?? rec.actividadPlaneada, 'Meta formativa'),
            textOr(rec.evidencia ?? rec.actividadRealizada, 'Evidencia física'),
            `${pct}%`,
            semf,
          ],
        };
      }),
      emptyMessage: 'Sin registros cargados en el seguimiento semanal.',
    },
    { type: 'heading', level: 2, text: 'Anexo 3: Formato de Reporte Mensual de Avance y Ajustes Pedagógicos' },
    {
      type: 'table',
      id: 'paec-anexo-3',
      columns: [
        { header: 'Rubro del Reporte Mensual', widthPct: 30 },
        { header: 'Síntesis Operativa y Pedagógica', widthPct: 70 },
      ],
      rows: [
        { cells: ['Periodo Informado', textOr(a3.periodo, 'Primer Bimestre de Implementación')] },
        { cells: ['Resumen Ejecutivo del Avance', textOr(a3.resumenEjecutivo, 'Avance sustantivo en la conformación de equipos y diagnóstico situacional con los alumnos.')] },
        {
          cells: [
            'Logros Principales',
            ((Array.isArray(a3.logros) && a3.logros.length > 0
              ? (a3.logros as string[])
              : ['Integración del 100% de los grupos de bachillerato', 'Acuerdos de colaboración comunitaria concertados'])
              .map((l) => `- ${l}`)
              .join('\n')),
          ],
        },
        {
          cells: [
            'Dificultades y Ajustes',
            ((Array.isArray(a3.dificultades) && a3.dificultades.length > 0
              ? (a3.dificultades as string[])
              : ['Ajuste de tiempos entre turnos escolares'])
              .map((d) => `- ${d}`)
              .join('\n')),
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: 'Anexo 4: Encuesta de Impacto Comunitario (Escala Likert 5 Niveles)' },
    likertTableBlock('paec-anexo-4', 'Evaluación de percepción e impacto social en la comunidad', a4Items),
    { type: 'heading', level: 2, text: 'Anexo 5: Instrumento de Autoevaluación para Estudiantes (Metacognición)' },
    likertTableBlock('paec-anexo-5', 'Cédula de autoevaluación estudiantil y aprendizaje situado', a5Items),
    { type: 'heading', level: 2, text: 'Anexo 6: Rúbrica de Evaluación para el Trabajo Colegiado Docente' },
    likertTableBlock('paec-anexo-6', 'Rúbrica de trabajo colegiado y coordinación interdisciplinaria', a6Items),
    {
      type: 'paragraph',
      text: 'Escala Likert: TD = Totalmente en Desacuerdo (1) | D = En Desacuerdo (2) | N = Neutral / Regular (3) | A = De Acuerdo (4) | TA = Totalmente de Acuerdo (5)',
      italic: true,
    },
  ];

  // --- MACRO-FASE IV: GOBERNANZA, INFORME DE SUPERVISIÓN Y FIRMAS ---
  const gob = (project.fase4Gobernanza ?? {}) as Record<string, unknown>;
  const inf = (project.fase4InformeSupervision ?? {}) as Record<string, unknown>;
  const calendarioGob: PaecCalendarioItem[] = Array.isArray(gob.calendario) && gob.calendario.length > 0
    ? (gob.calendario as PaecCalendarioItem[])
    : [
        { tipo: 'Nivel 1: Academia Colegiada Docente', frecuencia: 'Quincenal', participantes: 'Docentes de todas las UACs', objetivo: 'Alineación de progresiones y evaluación formativa', evidencia: 'Minuta de Academia' },
        { tipo: 'Nivel 2: Asambleas Estudiantiles', frecuencia: 'Mensual', participantes: 'Grupos escolares y líderes de equipo', objetivo: 'Seguimiento de tareas de campo y coevaluación', evidencia: 'Bitácoras de Trabajo' },
        { tipo: 'Nivel 3: Comité de Seguimiento Comunitario', frecuencia: 'Bimestral', participantes: 'Directivos, familias y autoridades', objetivo: 'Rendición de cuentas parcial y soporte logístico', evidencia: 'Actas de Acuerdo' },
        { tipo: `Nivel 4: ${supervisionFirma}`, frecuencia: 'Semestral', participantes: 'Supervisor de Zona y Dirección', objetivo: 'Validación normativa y dictamen de impacto', evidencia: zonaNum ? `Informe Oficial ${zonaNum}` : 'Informe Oficial de Zona' },
      ];

  const metEval = (gob.metodologiaEvaluacion ?? {}) as Record<string, unknown>;
  const preguntasNem = (metEval.preguntasGuiaNem ?? {}) as Record<string, unknown>;
  const metasData: PaecMetaLogroRow[] = Array.isArray(inf.metasVsLogros) && inf.metasVsLogros.length > 0
    ? (inf.metasVsLogros as PaecMetaLogroRow[])
    : [
        { meta: 'Vinculación de asignaturas de tronco común con el problema eje', indicador: 'Porcentaje de UACs participantes', programado: '100%', alcanzado: '100%', porcentaje: 100, estatus: 'Cumplida' },
        { meta: 'Participación activa de la matrícula estudiantil', indicador: 'Estudiantes integrados en brigadas', programado: '90%', alcanzado: '95%', porcentaje: 105, estatus: 'Superada' },
        { meta: 'Presentación comunitaria de resultados y prototipos', indicador: 'Feria Comunitaria Semana 16', programado: '1 evento', alcanzado: '1 evento', porcentaje: 100, estatus: 'Cumplida' },
      ];
  const prePost = (inf.analisisPrePost ?? {}) as Record<string, unknown>;
  const obsList = (Array.isArray(inf.obstaculos) && inf.obstaculos.length > 0
    ? inf.obstaculos
    : [
        { dificultad: 'Falta de espacios techados para sesiones plenarias', solucion: 'Uso del auditorio ejidal mediante convenio con el comisariado' },
        { dificultad: 'Coordinación de tiempos en horarios vespertinos', solucion: 'Creación de roles rotativos y comunicación vía comisiones escolares' },
      ]) as Array<{ dificultad?: string; solucion?: string }>;
  const sostList = (Array.isArray(inf.sostenibilidad) && inf.sostenibilidad.length > 0
    ? inf.sostenibilidad
    : [
        'Entrega de prototipos y resultados bajo resguardo formal del comité comunitario.',
        'Integración de las memorias técnicas del proyecto en el acervo digital del bachillerato.',
        'Compromiso de continuidad en el siguiente ciclo escolar con nuevas cohortes de estudiantes.',
      ]) as string[];

  const firmasInf = (inf.firmas ?? {}) as Record<string, unknown>;
  const nombreDirector = textOr(firmasInf.responsableInforme ?? carta.firmante, teacherName || 'Director(a) del Plantel');
  const nombreSupervision = textOr(firmasInf.autoridadEscolar, supervisionFirma);
  const firstMinuta = firmasMinuta[0];
  const nombreComunidad = firstMinuta?.nombre
    ? `${String(firstMinuta.nombre)} (${textOr(firstMinuta.cargo, 'Presidente del Comité')})`
    : 'Presidente(a) del Comité Comunitario';

  const gobernanzaBlocks: DocBlock[] = [
    { type: 'heading', level: 1, text: 'Macro-Fase IV: Gobernanza Escolar, Informe de Supervisión y Rendición de Cuentas' },
    { type: 'heading', level: 2, text: '4.1 Estructura de Gobernanza Escolar Multinivel (4 Instancias)' },
    buildPaecGobernanzaTableBlock(calendarioGob, 'paec-gobernanza'),
    { type: 'heading', level: 2, text: '4.2 Metodología de Evaluación Formativa y Preguntas Guía NEM' },
    {
      type: 'table',
      id: 'paec-metodologia-nem',
      columns: [
        { header: 'Criterio de Evaluación Formativa', widthPct: 32 },
        { header: 'Definición Institucional', widthPct: 68 },
      ],
      rows: [
        {
          cells: [
            'Ámbitos de Evaluación Formativa',
            Array.isArray(metEval.ambitos) && metEval.ambitos.length > 0
              ? (metEval.ambitos as string[]).join(' | ')
              : 'Aula (Formativa) | Escuela (Colegiada) | Comunidad Territorial (Impacto Social)',
          ],
        },
        {
          cells: [
            '1. ¿Dónde estamos? (Diagnóstico situacional)',
            textOr(preguntasNem.dondeEstamos, 'Se partió del reconocimiento participativo de las condiciones reales del territorio.'),
          ],
        },
        {
          cells: [
            '2. ¿Hacia dónde vamos? (Direccionalidad formativa)',
            textOr(preguntasNem.haciaDondeVamos, 'Hacia la consolidación de aprendizajes contextualizados y la transformación del entorno.'),
          ],
        },
        {
          cells: [
            '3. ¿Cómo superamos dificultades? (Adaptabilidad)',
            textOr(preguntasNem.comoSuperamos, 'Mediante el trabajo colegiado docente, el diálogo comunitario y ajustes curriculares en academia.'),
          ],
        },
      ],
    },
    {
      type: 'heading',
      level: 2,
      text: `4.3 Informe Final para Supervisión Escolar${zonaNum ? ` (Guía Oficial ${zonaNum})` : ''}`,
    },
    {
      type: 'paragraph',
      text: textOr(
        inf.resumenEjecutivo,
        'El presente informe consolida los resultados cualitativos y cuantitativos alcanzados durante el desarrollo del Proyecto Escolar Comunitario, demostrando la transformación social territorial y el fortalecimiento de los aprendizajes significativos en el marco del MCCEMS.'
      ),
    },
    { type: 'heading', level: 2, text: '4.4 Balance de Metas Programadas vs. Logros Alcanzados' },
    {
      type: 'table',
      id: 'paec-metas-logros',
      columns: [
        { header: 'Meta Institucional', widthPct: 30 },
        { header: 'Indicador de Medición', widthPct: 22 },
        { header: 'Prog.', widthPct: 16, align: 'center' },
        { header: 'Alcanz.', widthPct: 16, align: 'center' },
        { header: '% / Estatus', widthPct: 16, align: 'center' },
      ],
      rows: metasData.map((m) => {
        const rec = m as unknown as Record<string, unknown>;
        const pct = typeof rec.porcentaje === 'number'
          ? rec.porcentaje
          : typeof rec.porcentajeCumplimiento === 'number'
          ? rec.porcentajeCumplimiento
          : 100;
        return {
          cells: [
            textOr(m.meta),
            textOr(m.indicador),
            textOr(m.programado),
            textOr(m.alcanzado),
            `${pct}%\n${textOr(m.estatus, 'Cumplida')}`,
          ],
        };
      }),
    },
    { type: 'heading', level: 2, text: '4.5 Análisis Comparativo de Impacto (Pre vs. Post Proyecto)' },
    {
      type: 'table',
      id: 'paec-pre-post',
      columns: [
        { header: 'Dimensión de Impacto Comunitario', widthPct: 34 },
        { header: 'Hallazgos Estadísticos y Cualitativos (Pre vs. Post)', widthPct: 66 },
      ],
      rows: [
        {
          cells: [
            'Participación Estudiantil y Docente',
            textOr(prePost.participacionTotal, 'Incremento del 85% en la participación activa en actividades de campo.'),
          ],
        },
        {
          cells: [
            'Alcance Comunitario y Familiar',
            textOr(prePost.alcanceComunitario, 'Involucramiento de más de 120 familias de la localidad en talleres y ferias.'),
          ],
        },
        {
          cells: [
            'Apropiación de Conocimientos Situados',
            textOr(prePost.cambioConocimientos, 'Mejora notable en la comprensión práctica de conceptos científicos y sociales.'),
          ],
        },
        {
          cells: [
            'Desarrollo de Competencias y Aprendizajes',
            textOr(prePost.desarrolloCompetencias, 'Fortalecimiento de habilidades de liderazgo, comunicación asertiva y resolución de problemas.'),
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '4.6 Sistematización de Obstáculos, Soluciones y Custodia Comunitaria' },
    {
      type: 'table',
      id: 'paec-obstaculos-sost',
      columns: [
        { header: 'Dificultades Afrontadas y Soluciones Técnicas', widthPct: 50 },
        { header: 'Plan de Sostenibilidad y Custodia Social', widthPct: 50 },
      ],
      rows: [
        {
          cells: [
            obsList.map((o) => `- ${textOr(o.dificultad)}: ${textOr(o.solucion)}`).join('\n'),
            sostList.map((s) => `- ${textOr(s)}`).join('\n'),
          ],
        },
      ],
    },
    { type: 'heading', level: 2, text: '4.7 Dictamen de Validación y Firmas Reglamentarias' },
    {
      type: 'paragraph',
      text: 'Para constancia y validez institucional del presente Proyecto Escolar Comunitario, firman las autoridades educativas y de supervisión escolar correspondientes:',
    },
    {
      type: 'table',
      id: 'paec-firmas',
      columns: [
        { header: 'ELABORÓ Y COORDINÓ', widthPct: 33.3, align: 'center' },
        { header: 'REVISÓ Y VALIDÓ', widthPct: 33.3, align: 'center' },
        { header: 'TESTIGO SOCIAL COMUNITARIO', widthPct: 33.4, align: 'center' },
      ],
      rows: [
        {
          cells: [
            `____________________\n${nombreDirector}\nDirector(a) del Plantel / Coordinador PEC\nCCT: ${textOr(sCtx.cct, 'N/D')}`,
            `____________________\n${nombreSupervision}\nSupervisor(a) Escolar de Bachilleratos\n${zonaFirmaTexto}`,
            `____________________\n${nombreComunidad}\nRepresentante del Comité Escolar\n${communityLabel}`,
          ],
        },
      ],
    },
  ];

  return {
    schemaVersion: 1,
    kind: 'paec',
    title: textOr(project.projectName, 'Proyecto Escolar Comunitario (PEC / PAEC)'),
    subtitle: 'Programa Aula, Escuela y Comunidad — Documento Institucional Completo',
    locale: 'es-MX',
    metadata: {
      projectId: String(project.id ?? ''),
      cct: textOr(sCtx.cct, ''),
      cycleType: String(project.cycleType ?? ''),
      variant: 'full',
    },
    sections: [
      { id: 'portada', orientation: 'portrait', blocks: portadaBlocks },
      { id: 'macro-fase-1', orientation: 'portrait', blocks: macroFase1Blocks },
      { id: 'macro-fase-2', orientation: 'portrait', blocks: macroFase2Blocks },
      ...planAndChainSections,
      { id: 'macro-fase-3-formalizacion', orientation: 'portrait', blocks: formalizacionBlocks },
      { id: 'macro-fase-3-anexos', orientation: 'portrait', blocks: anexosBlocks },
      { id: 'gobernanza', orientation: 'portrait', blocks: gobernanzaBlocks },
    ],
  };
}
