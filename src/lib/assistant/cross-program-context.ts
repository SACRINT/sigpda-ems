/**
 * src/lib/assistant/cross-program-context.ts
 * SACRINT Systems IA · SAPCU
 * Conciencia Contextual Transversal entre los 5 Programas Oficiales.
 * 
 * Permite que el asistente pedagógico comparta y cruce información didáctica
 * y operativa entre Planeaciones Didácticas, PAEC-PEC, PMC CREAA, Cartografía de Zona y Horarios.
 */

import type {
  ContextoAsistente,
  IProgramSystem,
  ProgramaPlataforma,
  QuickAction,
} from "@/types/assistant";

export interface CrossProgramBridge {
  sourceProgram: ProgramaPlataforma;
  targetProgram: ProgramaPlataforma;
  sharedDataKeys: string[];
  suggestedCrossActions: QuickAction[];
}

export const PROGRAM_SYSTEM_REGISTRY: Record<ProgramaPlataforma, IProgramSystem> = {
  planeaciones: {
    id: "planeaciones",
    name: "Planeación Didáctica",
    description: "Diseño curricular oficial MCCEMS Puebla con metodologías activas y Reto Situado.",
    routePrefix: "/planeacion",
    supportedRoles: ["docente", "coordinador", "supervisor"],
    supportedLevels: ["media_superior", "secundaria"],
    quickActions: [
      {
        id: "gen-reto",
        titulo: "Formular Reto Situado 4/4",
        etiqueta: "Formular Reto Situado 4/4",
        prompt: "Formula un Reto Situado alineado al contexto local de Puebla y al problema del PAEC.",
        categoria: "redaccion",
        campoObjetivo: "retoSituado",
      },
      {
        id: "val-saberes",
        titulo: "Verificar Tres Saberes",
        etiqueta: "Verificar Tres Saberes",
        prompt: "Verifica que la planeación cubra el Saber Teórico, Saber Hacer Práctico y Saber Ser Actitudinal.",
        categoria: "evaluacion",
      },
      {
        id: "norm-eval",
        titulo: "Normalizar Evaluación 100%",
        etiqueta: "Normalizar Evaluación 100%",
        prompt: "Verifica que la tabla de evaluación general sume exactamente 100% respetando la ponderación formativa.",
        categoria: "normativa",
      },
    ],
  },
  paec: {
    id: "paec",
    name: "PAEC / Proyecto Escolar Comunitario",
    description: "Programa Aula, Escuela y Comunidad para vinculación comunitaria y territorial.",
    routePrefix: "/paec",
    supportedRoles: ["docente", "director", "supervisor", "comite"],
    supportedLevels: ["media_superior", "secundaria", "primaria", "preescolar"],
    quickActions: [
      {
        id: "paec-problema",
        titulo: "Delimitar Problemática Comunitaria",
        etiqueta: "Delimitar Problemática Comunitaria",
        prompt: "Redacta una problemática comunitaria situada con indicadores cuantitativos y cualitativos.",
        categoria: "redaccion",
        campoObjetivo: "problem",
      },
      {
        id: "paec-actividad",
        titulo: "Vincular con Asignaturas",
        etiqueta: "Vincular con Asignaturas",
        prompt: "Sugiere actividades transversales para articular esta problemática con las asignaturas del semestre.",
        categoria: "estrategia",
      },
    ],
  },
  pmc: {
    id: "pmc",
    name: "Programa de Mejora Continua (PMC CREAA)",
    description: "Planeación y seguimiento institucional bajo las fases CREAA.",
    routePrefix: "/pmc",
    supportedRoles: ["director", "supervisor", "coordinador"],
    supportedLevels: ["media_superior", "secundaria", "primaria"],
    quickActions: [
      {
        id: "pmc-meta",
        titulo: "Redactar Meta SMART CREAA",
        etiqueta: "Redactar Meta SMART CREAA",
        prompt: "Formula una meta SMART medible y alcanzable para la dimensión académica seleccionada.",
        categoria: "redaccion",
      },
      {
        id: "pmc-accion",
        titulo: "Proponer Acciones Operativas",
        etiqueta: "Proponer Acciones Operativas",
        prompt: "Diseña un cronograma de acciones con responsables, tiempos y evidencias verificables.",
        categoria: "estrategia",
      },
    ],
  },
  cartografia: {
    id: "cartografia",
    name: "Cartografía de Zona",
    description: "Mapeo curricular, diagnóstico territorial y supervisión por zona escolar.",
    routePrefix: "/cartografia",
    supportedRoles: ["supervisor", "director", "planeador"],
    supportedLevels: ["media_superior"],
    quickActions: [
      {
        id: "carto-diagnostico",
        titulo: "Sintetizar Diagnóstico Territorial",
        etiqueta: "Sintetizar Diagnóstico Territorial",
        prompt: "Resume los factores sociodemográficos y de infraestructura de los planteles de la zona escolar.",
        categoria: "normativa",
      },
    ],
  },
  horarios: {
    id: "horarios",
    name: "Optimización de Horarios",
    description: "Generador de mallas horarias escolares y distribución de cargas docentes.",
    routePrefix: "/horarios",
    supportedRoles: ["director", "subdirector", "coordinador"],
    supportedLevels: ["media_superior", "secundaria"],
    quickActions: [
      {
        id: "horario-carga",
        titulo: "Verificar Carga por UAC",
        etiqueta: "Verificar Carga por UAC",
        prompt: "Valida que la carga horaria semanal cuadre con las horas oficiales del mapa curricular.",
        categoria: "normativa",
      },
    ],
  },
  pips: {
    id: "pips",
    name: "PIPS Institucional",
    description: "Proyecto Integral de Prácticas y Servicio.",
    routePrefix: "/pips",
    supportedRoles: ["docente", "coordinador"],
    supportedLevels: ["media_superior"],
    quickActions: [],
  },
  general: {
    id: "general",
    name: "Asistente SACRINT",
    description: "Copiloto pedagógico general de la plataforma.",
    routePrefix: "/",
    supportedRoles: ["docente", "director", "supervisor"],
    supportedLevels: ["media_superior", "superior", "secundaria", "primaria", "preescolar"],
    quickActions: [],
  },
};

export const PROGRAM_REGISTRY = PROGRAM_SYSTEM_REGISTRY;

export interface CrossProgramPmcData {
  found?: boolean;
  projectId?: string;
  schoolName?: string;
  schoolCct?: string;
  schoolZone?: string;
  status?: "draft" | "completed" | "none";
  currentStep?: number;
  cicloEscolar?: string;
  metaPrincipal?: string;
  fase?: string;
  categoriasPriorizadasCount?: number;
  indicadoresAcademicos?: {
    matricula?: number;
    abandono_ant?: number;
    et_ant?: number;
    reprobacion_ant?: number;
    aprobacion_ant?: number;
  };
}

export interface CrossProgramCartografiaData {
  cct?: string;
  zona?: string;
  promedioAbandono?: number;
  promedioEficiencia?: number;
  problematicasComunes?: string[];
}

export interface CrossProgramRelatedData {
  paecData?: { projectName?: string; problem?: string };
  cartografiaData?: CrossProgramCartografiaData;
  pmcData?: CrossProgramPmcData;
}

export interface CrossProgramContextResult {
  activeProgram: IProgramSystem;
  primaryEntityName?: string;
  relatedProgramIds: ProgramaPlataforma[];
  integrationNotes: string[];
  relatedData?: CrossProgramRelatedData;
  bridgeSummary: string;
  suggestedCrossActions: QuickAction[];
  contexto: ContextoAsistente;
}

interface CrossProgramSpec {
  relatedProgramIds: ProgramaPlataforma[];
  baseNote: string;
  resolvePrimaryEntity: (
    ctx: ContextoAsistente,
    related?: CrossProgramRelatedData
  ) => string | undefined;
  buildActions: (
    ctx: ContextoAsistente,
    related?: CrossProgramRelatedData
  ) => QuickAction[];
}

function withActionLabels(action: QuickAction): QuickAction {
  return {
    ...action,
    etiqueta: action.etiqueta || action.titulo,
    label: action.label || action.titulo,
  };
}

function formatMetricVal(val: number | undefined, suffix = ""): string | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return `${val}${suffix}`;
}

export function formatZonaLabel(zona: string): string {
  const clean = zona.trim();
  return /^zona\b/i.test(clean) ? clean : `Zona ${clean}`;
}

export function formatPmcIndicatorsSummary(
  pmcData?: CrossProgramPmcData
): string | undefined {
  if (!pmcData || pmcData.found === false) return undefined;

  const parts: string[] = [];
  if (pmcData.status) {
    parts.push(`estado ${pmcData.status}`);
  }
  if (typeof pmcData.currentStep === "number" && Number.isFinite(pmcData.currentStep)) {
    parts.push(`paso ${pmcData.currentStep}/8`);
  }
  if (pmcData.schoolZone) {
    parts.push(pmcData.schoolZone);
  }
  if (pmcData.fase) {
    parts.push(`fase ${pmcData.fase}`);
  }
  if (pmcData.metaPrincipal) {
    parts.push(`meta: ${pmcData.metaPrincipal}`);
  }
  if (
    typeof pmcData.categoriasPriorizadasCount === "number" &&
    Number.isFinite(pmcData.categoriasPriorizadasCount)
  ) {
    parts.push(`${pmcData.categoriasPriorizadasCount} categorías priorizadas`);
  }

  const ind = pmcData.indicadoresAcademicos;
  if (ind) {
    const metrics: string[] = [];
    const matricula = formatMetricVal(ind.matricula);
    const abandono = formatMetricVal(ind.abandono_ant, "%");
    const et = formatMetricVal(ind.et_ant, "%");
    const reprobacion = formatMetricVal(ind.reprobacion_ant, "%");
    const aprobacion = formatMetricVal(ind.aprobacion_ant, "%");

    if (matricula !== undefined) metrics.push(`matrícula ${matricula}`);
    if (abandono !== undefined) metrics.push(`abandono ${abandono}`);
    if (et !== undefined) metrics.push(`eficiencia terminal ${et}`);
    if (reprobacion !== undefined) metrics.push(`reprobación ${reprobacion}`);
    if (aprobacion !== undefined) metrics.push(`aprobación ${aprobacion}`);
    if (metrics.length > 0) {
      parts.push(`indicadores (${metrics.join(", ")})`);
    }
  }

  return parts.length > 0 ? parts.join(" | ") : undefined;
}

const CROSS_PROGRAM_SPECS: Record<ProgramaPlataforma, CrossProgramSpec> = {
  planeaciones: {
    relatedProgramIds: ["paec", "pmc"],
    baseNote: "Articulado con problemáticas del PAEC territorial y metas del PMC CREAA.",
    resolvePrimaryEntity: (ctx) => ctx.detallesMediaSuperior?.uac || ctx.plantel?.nombre,
    buildActions: (ctx, related) => {
      const paecName = ctx.detallesMediaSuperior?.paecNombre || related?.paecData?.projectName;
      const pmcSummary = formatPmcIndicatorsSummary(related?.pmcData);
      return [
        withActionLabels({
          id: "cross-plan-paec",
          titulo: "Articular con PAEC",
          prompt: paecName
            ? `Vincula el Reto Situado y las sesiones de esta UAC con el proyecto PAEC "${paecName}".`
            : "Propón cómo articular el Reto Situado de esta UAC con una problemática comunitaria del PAEC.",
          categoria: "estrategia",
          campoObjetivo: "retoSituado",
        }),
        withActionLabels({
          id: "cross-plan-pmc",
          titulo: "Conectar con Metas PMC",
          prompt: pmcSummary
            ? `Alinea las actividades formativas con los indicadores del PMC del plantel (${pmcSummary}).`
            : "Sugiere cómo apoyar las metas de permanencia y aprobación del PMC CREAA desde esta planeación.",
          categoria: "normativa",
        }),
      ];
    },
  },
  paec: {
    relatedProgramIds: ["planeaciones", "pmc", "cartografia"],
    baseNote: "Vínculo bidireccional con Planeaciones, Cartografía de Zona y Metas del PMC CREAA.",
    resolvePrimaryEntity: (ctx, related) =>
      ctx.detallesMediaSuperior?.paecNombre || related?.paecData?.projectName || ctx.plantel?.nombre,
    buildActions: (_ctx, related) => {
      const pmcSummary = formatPmcIndicatorsSummary(related?.pmcData);
      return [
        withActionLabels({
          id: "cross-paec-planeaciones",
          titulo: "Derivar a Planeaciones UAC",
          prompt:
            "Traduce el proyecto PAEC en evidencias y progresiones transversales concretas para Planeaciones Didácticas.",
          categoria: "estrategia",
        }),
        withActionLabels({
          id: "cross-paec-pmc",
          titulo: "Alinear PAEC con PMC",
          prompt: pmcSummary
            ? `Integra las líneas de acción del PAEC con los indicadores actuales del PMC (${pmcSummary}).`
            : "Explica cómo alinear las metas del PAEC con las categorías priorizadas del PMC CREAA.",
          categoria: "normativa",
        }),
      ];
    },
  },
  pmc: {
    relatedProgramIds: ["paec", "cartografia", "planeaciones"],
    baseNote: "Alineación con diagnóstico de Cartografía de Zona, PAEC y Planeaciones.",
    resolvePrimaryEntity: (ctx, related) =>
      ctx.plantel?.nombre || related?.pmcData?.schoolName || ctx.documentoId,
    buildActions: (_ctx, related) => {
      const zonaRef = related?.cartografiaData?.zona || related?.pmcData?.schoolZone;
      return [
        withActionLabels({
          id: "cross-pmc-cartografia",
          titulo: "Cruzar con Cartografía",
          prompt: zonaRef
            ? `Contrasta los indicadores del PMC con el diagnóstico de Cartografía de Zona (${zonaRef}).`
            : "Compara los indicadores académicos del PMC con el promedio y metas de la Cartografía de Zona.",
          categoria: "normativa",
        }),
        withActionLabels({
          id: "cross-pmc-paec",
          titulo: "Vincular Metas con PAEC",
          prompt:
            "Conecta las metas prioritarias del PMC CREAA con intervenciones comunitarias del PAEC.",
          categoria: "estrategia",
        }),
      ];
    },
  },
  horarios: {
    relatedProgramIds: ["cartografia", "planeaciones"],
    baseNote: "Validación contra mapa curricular de Cartografía y asignaturas de Planeaciones.",
    resolvePrimaryEntity: (ctx) => ctx.plantel?.nombre || ctx.documentoId,
    buildActions: () => [
      withActionLabels({
        id: "cross-horarios-cartografia",
        titulo: "Validar contra Cartografía",
        prompt:
          "Verifica la congruencia entre la carga horaria de las UAC, grupos registrados y el mapa curricular en Cartografía.",
        categoria: "normativa",
      }),
      withActionLabels({
        id: "cross-horarios-planeaciones",
        titulo: "Sincronizar con Planeaciones",
        prompt:
          "Calcula el impacto de las horas semanales asignadas en la dosificación por bloques de las Planeaciones.",
        categoria: "estrategia",
      }),
    ],
  },
  cartografia: {
    relatedProgramIds: ["pmc", "horarios", "planeaciones"],
    baseNote:
      "Estructura base de asignaturas, grupos e indicadores para PMC CREAA, Horarios y Planeaciones.",
    resolvePrimaryEntity: (ctx, related) =>
      ctx.plantel?.nombre || related?.cartografiaData?.zona || ctx.documentoId,
    buildActions: () => [
      withActionLabels({
        id: "cross-cartografia-pmc",
        titulo: "Proyectar Metas PMC Zona",
        prompt:
          "Identifica qué planteles requieren priorización inmediata en su PMC CREAA con base en la Cartografía de Zona.",
        categoria: "normativa",
      }),
      withActionLabels({
        id: "cross-cartografia-horarios",
        titulo: "Enlazar con Horarios",
        prompt:
          "Verifica cómo impacta la matrícula y mapa curricular de la zona en la planeación de Horarios Escolares.",
        categoria: "estrategia",
      }),
    ],
  },
  pips: {
    relatedProgramIds: ["cartografia", "paec"],
    baseNote: "Articulación del PIPS institucional con la Cartografía de Zona y el PAEC.",
    resolvePrimaryEntity: (ctx) => ctx.plantel?.nombre || ctx.documentoId,
    buildActions: () => [
      withActionLabels({
        id: "cross-pips-cartografia",
        titulo: "Conectar con Cartografía",
        prompt:
          "Sincroniza el proyecto PIPS con las necesidades detectadas en la Cartografía de Zona escolar.",
        categoria: "normativa",
      }),
    ],
  },
  general: {
    relatedProgramIds: ["planeaciones", "paec", "pmc", "cartografia", "horarios"],
    baseNote:
      "Visión transversal SAPCU entre Planeaciones, PAEC, PMC CREAA, Cartografía de Zona y Horarios.",
    resolvePrimaryEntity: (ctx) => ctx.plantel?.nombre || ctx.detallesMediaSuperior?.uac,
    buildActions: () => [
      withActionLabels({
        id: "cross-general-articulacion",
        titulo: "Articular Programas del Plantel",
        prompt:
          "Explica cómo articular concretamente el PMC CREAA, el PAEC y las Planeaciones Didácticas de un plantel.",
        categoria: "estrategia",
      }),
    ],
  },
};

/**
 * Conecta el contexto entre programas para permitir transversalidad en tiempo real.
 */
export function buildCrossProgramContext(
  contexto: ContextoAsistente,
  relatedData?: CrossProgramRelatedData
): CrossProgramContextResult & ContextoAsistente {
  const enriched: ContextoAsistente = {
    ...contexto,
    ...(contexto.detallesMediaSuperior
      ? { detallesMediaSuperior: { ...contexto.detallesMediaSuperior } }
      : {}),
    ...(contexto.plantel ? { plantel: { ...contexto.plantel } } : {}),
  };

  const activeProgram = PROGRAM_SYSTEM_REGISTRY[contexto.programa] || PROGRAM_SYSTEM_REGISTRY.general;
  const spec = CROSS_PROGRAM_SPECS[activeProgram.id] || CROSS_PROGRAM_SPECS.general;
  const relatedProgramIds: ProgramaPlataforma[] = [...spec.relatedProgramIds];
  const integrationNotes: string[] = [spec.baseNote];

  if (relatedData?.paecData) {
    enriched.detallesMediaSuperior = {
      ...enriched.detallesMediaSuperior,
      paecNombre: relatedData.paecData.projectName || enriched.detallesMediaSuperior?.paecNombre,
      paecProblema: relatedData.paecData.problem || enriched.detallesMediaSuperior?.paecProblema,
    };
    if (relatedData.paecData.projectName || relatedData.paecData.problem) {
      const paecBits = [
        relatedData.paecData.projectName ? `Proyecto "${relatedData.paecData.projectName}"` : "",
        relatedData.paecData.problem ? `problemática: ${relatedData.paecData.problem}` : "",
      ].filter(Boolean);
      integrationNotes.push(`PAEC activo: ${paecBits.join(" — ")}.`);
    }
  }

  const cartografiaCct = relatedData?.cartografiaData?.cct?.trim().toUpperCase();
  const pmcCct = relatedData?.pmcData?.schoolCct?.trim().toUpperCase();
  const resolvedCct = enriched.plantel?.cct || cartografiaCct || pmcCct;
  const resolvedSchoolName =
    enriched.plantel?.nombre ||
    (relatedData?.pmcData?.found !== false ? relatedData?.pmcData?.schoolName : undefined);

  if (resolvedCct || resolvedSchoolName) {
    enriched.plantel = {
      ...enriched.plantel,
      ...(resolvedCct ? { cct: resolvedCct } : {}),
      ...(resolvedSchoolName ? { nombre: resolvedSchoolName } : {}),
    };
  }

  if (relatedData?.cartografiaData) {
    const cart = relatedData.cartografiaData;
    const cartParts: string[] = [];
    if (cart.zona?.trim()) {
      cartParts.push(formatZonaLabel(cart.zona));
    }
    if (cart.cct) cartParts.push(`CCT ${cart.cct}`);
    if (typeof cart.promedioAbandono === "number" && Number.isFinite(cart.promedioAbandono)) {
      cartParts.push(`abandono zona ${cart.promedioAbandono}%`);
    }
    if (typeof cart.promedioEficiencia === "number" && Number.isFinite(cart.promedioEficiencia)) {
      cartParts.push(`eficiencia zona ${cart.promedioEficiencia}%`);
    }
    if (cartParts.length > 0) {
      integrationNotes.push(`Cartografía de Zona: ${cartParts.join(" | ")}.`);
    }
    if (cart.problematicasComunes && cart.problematicasComunes.length > 0) {
      integrationNotes.push(
        `Problemáticas territoriales de zona: ${cart.problematicasComunes.slice(0, 3).join("; ")}.`
      );
    }
  }

  if (relatedData?.pmcData) {
    const pmcSummary = formatPmcIndicatorsSummary(relatedData.pmcData);
    if (pmcSummary) {
      integrationNotes.push(`PMC del plantel (${resolvedCct || "CCT"}): ${pmcSummary}.`);
    } else if (relatedData.pmcData.found === false && relatedData.pmcData.schoolCct) {
      integrationNotes.push(
        `Sin proyecto PMC registrado todavía para el CCT ${relatedData.pmcData.schoolCct}.`
      );
    }
  }

  const primaryEntityName = spec.resolvePrimaryEntity(enriched, relatedData);
  const bridgeSummary = getProgramBridgeSummary(activeProgram.id);
  const suggestedCrossActions = spec.buildActions(enriched, relatedData);

  return Object.assign(enriched, {
    activeProgram,
    primaryEntityName,
    relatedProgramIds,
    integrationNotes,
    relatedData,
    bridgeSummary,
    suggestedCrossActions,
    contexto: enriched,
  });
}

/**
 * Formatea un bloque compacto de contexto transversal para inyectarlo en el System Prompt.
 */
export function formatCrossProgramPromptSection(cross: CrossProgramContextResult): string {
  const linkedNames = cross.relatedProgramIds
    .map((id) => PROGRAM_SYSTEM_REGISTRY[id]?.name || id)
    .join(", ");

  const lines: string[] = [
    "PUENTE TRANSVERSAL ENTRE PROGRAMAS (SAPCU):",
    `- Módulo origen: ${cross.bridgeSummary}`,
    `- Programas vinculados: ${linkedNames || "Ninguno"}`,
  ];

  for (const note of cross.integrationNotes) {
    lines.push(`- ${note}`);
  }

  return lines.join("\n");
}

export function getProgramBridgeSummary(programa: ProgramaPlataforma): string {
  const prog = PROGRAM_SYSTEM_REGISTRY[programa] || PROGRAM_SYSTEM_REGISTRY.general;
  return `[${prog.name}] - Ruta: ${prog.routePrefix || "/"}. ${prog.description}`;
}
