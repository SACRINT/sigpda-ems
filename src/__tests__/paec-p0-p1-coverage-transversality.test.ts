/**
 * paec-p0-p1-coverage-transversality.test.ts
 * Suite integral P0 + P1 + P2 para PAEC:
 * - Catálogo realista completo de 6 semestres (36 UACs: Fundamental, Socioemocional, FFE y Laboral)
 * - P0.1: Ledger exacto por UAC (`uacId`) + Criterio 8 y `auditPaecPlan` (strict) fallan ante 1 sola UAC omitida
 * - P0.2: Fallo parcial de chunks o cobertura incompleta en Paso 6 marca `status = 'incomplete'` y NUNCA aprueba
 * - P0.3: Dedupe acotado por `(uac, week)` jamás borra la única actividad de ninguna UAC
 * - P1.1–P1.3: Esquema de cadena de valor transversal (`chainId`, `fromUac`, `input`, `deliverable`, `toUac`,
 *   `isolationJustification`) + Criterio 24 (>= 3 UACs distintas, 0 cadenas rotas, aisladas justificadas)
 * - P1.4: Renderizado de «Tabla de Cadena de Valor Transversal» en DOCX y PDF reales
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import JSZip from 'jszip';

const dbMocks = vi.hoisted(() => ({
  getProgramsCatalogForPaec: vi.fn(),
  markPaecProjectIncomplete: vi.fn(),
  updatePaecProjectStep: vi.fn(),
}));

const aiMocks = vi.hoisted(() => ({
  generateWithRotation: vi.fn(),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    getProgramsCatalogForPaec: dbMocks.getProgramsCatalogForPaec,
    markPaecProjectIncomplete: dbMocks.markPaecProjectIncomplete,
    updatePaecProjectStep: dbMocks.updatePaecProjectStep,
  };
});

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: aiMocks.generateWithRotation,
}));

vi.mock('@/lib/paec/step-handlers/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paec/step-handlers/types')>();
  return {
    ...actual,
    sleep: vi.fn().mockResolvedValue(undefined),
  };
});

import type {
  CronogramaRow,
  DetalleCurricularRow,
  MapeoRow,
  PaecProject,
  PlanOperativoRow,
  UniqueUacItem,
} from '@/types/paec';
import { PlanOperativoRowSchema } from '@/lib/ai-schemas';
import {
  analyzePaecTransversalChains,
  buildPaecUacCoverageLedger,
  buildStableUacId,
  extractPaecValueChainRows,
  partitionBalancedPaecChunks,
  scopeChunkChainsForBlock,
} from '@/lib/paec/transversality-and-coverage';
import {
  distillPaecProgression,
  sanitizePaecOperationalPlan,
} from '@/lib/paec/plan-operativo-postprocessor';
import { prepareAndAuditPaecExport } from '@/lib/paec/export-semantic-gate';
import {
  calculateGlobalPaecScore,
  evaluateCriterio8,
  evaluateCriterio24Transversality,
  validatePaecStepResult,
} from '@/lib/paec-quality-gate';
import { auditPaecPlan } from '@/lib/qa/paec-pmc-semantic-qa';
import { handlePaecSteps1To5 } from '@/lib/paec/step-handlers/steps-1-5';
import { handlePaecSteps6To7 } from '@/lib/paec/step-handlers/steps-6-7';
import { generatePaecDocx } from '@/lib/paec-docx-generator';
import { generatePaecPDF } from '@/lib/paec-pdf-generator';

// ============================================================================
// CATÁLOGO REALISTA COMPLETO DE PLANTEL EMS: 6 SEMESTRES × 6 UACs = 36 UACs
// (18 UACs impares para Semestre A + 18 UACs pares para Semestre B)
// ============================================================================

const REAL_SCHOOL_36_UACS: UniqueUacItem[] = [
  // Semestre 1 (6 UACs)
  { semester: 1, uacName: 'Lengua y Comunicación I', component: 'fundamental' },
  { semester: 1, uacName: 'Pensamiento Matemático I', component: 'fundamental' },
  { semester: 1, uacName: 'La Materia y sus Interacciones', component: 'fundamental' },
  { semester: 1, uacName: 'Cultura Digital I', component: 'fundamental' },
  { semester: 1, uacName: 'Humanidades I', component: 'fundamental' },
  { semester: 1, uacName: 'Formación Socioemocional I', component: 'socioemocional' },

  // Semestre 2 (6 UACs)
  { semester: 2, uacName: 'Lengua y Comunicación II', component: 'fundamental' },
  { semester: 2, uacName: 'Pensamiento Matemático II', component: 'fundamental' },
  { semester: 2, uacName: 'Conservación de la Energía y sus Interacciones con la Materia', component: 'fundamental' },
  { semester: 2, uacName: 'Cultura Digital II', component: 'fundamental' },
  { semester: 2, uacName: 'Ciencias Sociales I', component: 'fundamental' },
  { semester: 2, uacName: 'Formación Socioemocional II', component: 'socioemocional' },

  // Semestre 3 (6 UACs)
  { semester: 3, uacName: 'Lengua y Comunicación III', component: 'fundamental' },
  { semester: 3, uacName: 'Pensamiento Matemático III', component: 'fundamental' },
  { semester: 3, uacName: 'Ecosistemas: Interacciones, Energía y Dinámica', component: 'fundamental' },
  { semester: 3, uacName: 'Ciencias Sociales II', component: 'fundamental' },
  { semester: 3, uacName: 'Conciencia Histórica I', component: 'fundamental' },
  { semester: 3, uacName: 'Opera equipos de monitoreo ambiental básico', component: 'laboral' },

  // Semestre 4 (6 UACs)
  { semester: 4, uacName: 'Inglés IV', component: 'fundamental' },
  { semester: 4, uacName: 'Reacciones Químicas: Conservación de la Materia en la Formación de Nuevas Sustancias', component: 'fundamental' },
  { semester: 4, uacName: 'Conciencia Histórica II', component: 'fundamental' },
  { semester: 4, uacName: 'Ciencias Sociales III', component: 'fundamental' },
  { semester: 4, uacName: 'Formación Socioemocional IV', component: 'socioemocional' },
  { semester: 4, uacName: 'Elabora bitácoras técnicas de calidad hídrica', component: 'laboral' },

  // Semestre 5 (6 UACs)
  { semester: 5, uacName: 'Conciencia Histórica III', component: 'fundamental' },
  { semester: 5, uacName: 'Organismos: Estructuras y Procesos', component: 'fundamental' },
  { semester: 5, uacName: 'Cálculo Diferencial', component: 'fundamental' },
  { semester: 5, uacName: 'Probabilidad y Estadística I', component: 'ffe' },
  { semester: 5, uacName: 'Administración I', component: 'ffe' },
  { semester: 5, uacName: 'Diseña campañas digitales de sensibilización comunitaria', component: 'laboral' },

  // Semestre 6 (6 UACs)
  { semester: 6, uacName: 'Filosofía y Ética Comunitaria', component: 'ffe' },
  { semester: 6, uacName: 'Cálculo Integral', component: 'ffe' },
  { semester: 6, uacName: 'Probabilidad y Estadística II', component: 'ffe' },
  { semester: 6, uacName: 'Administración II', component: 'ffe' },
  { semester: 6, uacName: 'Formación Socioemocional VI', component: 'socioemocional' },
  { semester: 6, uacName: 'Gestiona proyectos productivos sustentables locales', component: 'laboral' },
];

function buildMapeoFor36Uacs(uacs: UniqueUacItem[]): MapeoRow[] {
  return uacs.map((u) => ({
    uacId: buildStableUacId(u.semester, u.uacName, u.component),
    semester: u.semester,
    uacName: u.uacName,
    component: u.component,
    topic: `Eje situado de ${u.uacName} orientado a la gestión comunitaria del agua`,
    linking: `Aporta evidencias concretas desde ${u.uacName} (Semestre ${u.semester}) al diagnóstico, diseño o evaluación del PEC`,
  }));
}

function buildDetalleFor36Uacs(uacs: UniqueUacItem[]): DetalleCurricularRow[] {
  return uacs.map((u) => ({
    semester: u.semester,
    uacName: u.uacName,
    progressionsOrPurposes:
      u.component === 'laboral'
        ? `Actividad Clave 1: Ejecuta procedimientos técnicos estandarizados para el proyecto comunitario desde ${u.uacName}.`
        : u.semester >= 5
          ? `Progresión 2: Aplica modelos disciplinares de ${u.uacName} para atender el reto hídrico local.`
          : `Propósito Formativo 2: Analiza problemáticas territoriales con rigor metodológico desde ${u.uacName}.`,
    projectPhases: u.semester % 2 === 1 ? 'Fase I y Fase II' : 'Fase IV y Fase VI',
    curricularJustification: `La UAC ${u.uacName} brinda fundamentos metodológicos indispensables para resolver la problemática territorial de agua.`,
  }));
}

function makeProgressionFor(u: UniqueUacItem): string {
  if (u.component === 'laboral') {
    return `Actividad Clave 1: Aplica protocolos técnicos verificables en campo desde ${u.uacName}.`;
  }
  if (u.semester >= 5) {
    return `Progresión 2: Modela variables del proyecto comunitario desde ${u.uacName}.`;
  }
  return `Propósito Formativo 2: Investiga y fundamenta soluciones situadas desde ${u.uacName}.`;
}

/**
 * Construye un Plan Operativo Semestre A (18 UACs impares, semanas 1..16) con:
 * - CAD-A1 (4 UACs): Lengua y Comunicación I (Sem 2) -> Pensamiento Matemático I (Sem 4) -> La Materia y sus Interacciones (Sem 7) -> Cultura Digital I (Sem 10)
 * - CAD-A2 (4 UACs): Conciencia Histórica I (Sem 3) -> Ecosistemas (Sem 6) -> Probabilidad y Estadística I (Sem 9) -> Diseña campañas digitales (Sem 12)
 * - Resto de UACs impares cubiertas al 100% con `isolationJustification` explícita + Semana 16 cierre compartido.
 */
function buildFullSemestreAPlan(): PlanOperativoRow[] {
  const oddUacs = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1);
  const rows: PlanOperativoRow[] = [];

  const chainConfig: Record<
    string,
    {
      week: number;
      chainId: string;
      fromUac: string;
      input: string;
      deliverable: string;
      toUac: string;
      activity: string;
    }
  > = {
    'Lengua y Comunicación I': {
      week: 2,
      chainId: 'CAD-A1',
      fromUac: 'Inicio de cadena',
      input: 'Cédula diagnóstica comunitaria y entrevistas iniciales de colonias afectadas',
      deliverable: 'Encuesta validada y base de 180 respuestas codificadas de consumo hídrico',
      toUac: 'Pensamiento Matemático I',
      activity: 'Diseña y aplica encuesta comunitaria estructurada sobre hábitos de consumo y fugas de agua domiciliaria.',
    },
    'Pensamiento Matemático I': {
      week: 4,
      chainId: 'CAD-A1',
      fromUac: 'Lengua y Comunicación I',
      input: 'Encuesta validada y base de 180 respuestas codificadas de consumo hídrico',
      deliverable: 'Tablero estadístico con gráficas de dispersión y zonas críticas de desperdicio',
      toUac: 'La Materia y sus Interacciones',
      activity: 'Procesa la encuesta comunitaria y elabora gráficas de frecuencia y tendencias por colonia prioritaria.',
    },
    'La Materia y sus Interacciones': {
      week: 7,
      chainId: 'CAD-A1',
      fromUac: 'Pensamiento Matemático I',
      input: 'Tablero estadístico con gráficas de dispersión y zonas críticas de desperdicio',
      deliverable: 'Dictamen fisicoquímico de calidad de agua y propuesta técnica de filtración',
      toUac: 'Cultura Digital I',
      activity: 'Ejecuta análisis fisicoquímico de muestras en zonas críticas priorizadas y formula protocolo de filtración.',
    },
    'Cultura Digital I': {
      week: 10,
      chainId: 'CAD-A1',
      fromUac: 'La Materia y sus Interacciones',
      input: 'Dictamen fisicoquímico de calidad de agua y propuesta técnica de filtración',
      deliverable: 'Mapa interactivo comunitario y repositorio digital abierto de resultados Semestre A',
      toUac: 'Cierre de cadena',
      activity: 'Construye tablero digital interactivo integrando el dictamen fisicoquímico y geolocalización de puntos críticos.',
    },
    'Conciencia Histórica I': {
      week: 3,
      chainId: 'CAD-A2',
      fromUac: 'Inicio de cadena',
      input: 'Archivo municipal y testimonios orales de adultos mayores de la junta auxiliar',
      deliverable: 'Línea del tiempo histórica de manantiales y cambios de uso de suelo local',
      toUac: 'Ecosistemas: Interacciones, Energía y Dinámica',
      activity: 'Investiga y documenta la transformación histórica de los cuerpos de agua locales mediante entrevistas orales.',
    },
    'Ecosistemas: Interacciones, Energía y Dinámica': {
      week: 6,
      chainId: 'CAD-A2',
      fromUac: 'Conciencia Histórica I',
      input: 'Línea del tiempo histórica de manantiales y cambios de uso de suelo local',
      deliverable: 'Matriz de impacto ecológico y biodiversidad en zonas de recarga hídrica',
      toUac: 'Probabilidad y Estadística I',
      activity: 'Evalúa el estado ecológico de áreas de recarga hídrica contrastando la línea histórica con campo actual.',
    },
    'Probabilidad y Estadística I': {
      week: 9,
      chainId: 'CAD-A2',
      fromUac: 'Ecosistemas: Interacciones, Energía y Dinámica',
      input: 'Matriz de impacto ecológico y biodiversidad en zonas de recarga hídrica',
      deliverable: 'Modelo probabilístico de escasez estacional e indicadores de riesgo territorial',
      toUac: 'Diseña campañas digitales de sensibilización comunitaria',
      activity: 'Calcula probabilidades de estrés hídrico estacional a partir de la matriz de impacto ecológico comunitario.',
    },
    'Diseña campañas digitales de sensibilización comunitaria': {
      week: 12,
      chainId: 'CAD-A2',
      fromUac: 'Probabilidad y Estadística I',
      input: 'Modelo probabilístico de escasez estacional e indicadores de riesgo territorial',
      deliverable: 'Kit de infografías y campaña audiovisual basada en datos de riesgo territorial',
      toUac: 'Cierre de cadena',
      activity: 'Produce campaña digital de concientización traduciendo los indicadores probabilísticos para familias locales.',
    },
  };

  // Semanas restantes para las otras 10 UACs impares (cubre semanas 1..16 sin huecos!)
  const remainingWeeks = [1, 5, 8, 11, 13, 14, 15, 1, 5, 13];
  let remIdx = 0;

  for (const u of oddUacs) {
    const cfg = chainConfig[u.uacName];
    if (cfg) {
      rows.push({
        phase: cfg.week <= 5 ? 'Fase I: Diagnóstico' : cfg.week <= 10 ? 'Fase II: Diseño' : 'Fase III: Gestión',
        week: `Semana ${cfg.week}`,
        uac: u.uacName,
        uacId: buildStableUacId(u.semester, u.uacName, u.component),
        semester: u.semester,
        activity: cfg.activity,
        progression: makeProgressionFor(u),
        strategy: 'Aprendizaje Basado en Proyectos Comunitarios (ABPC)',
        responsibles: `Docente titular y estudiantes de ${u.semester}° semestre`,
        evaluationInstrument: `Rúbrica analítica de producto transversal ${cfg.chainId}`,
        chainId: cfg.chainId,
        fromUac: cfg.fromUac,
        input: cfg.input,
        deliverable: cfg.deliverable,
        toUac: cfg.toUac,
      });
    } else {
      const w = remainingWeeks[remIdx % remainingWeeks.length]!;
      remIdx++;
      rows.push({
        phase: w <= 5 ? 'Fase I: Diagnóstico' : w <= 11 ? 'Fase II: Diseño' : 'Fase III: Gestión',
        week: `Semana ${w}`,
        uac: u.uacName,
        uacId: buildStableUacId(u.semester, u.uacName, u.component),
        semester: u.semester,
        activity: `Desarrolla protocolo disciplinar específico de ${u.uacName} para documentar necesidades hídricas del entorno escolar.`,
        progression: makeProgressionFor(u),
        strategy: 'Aprendizaje Servicio (ApS)',
        responsibles: `Docente y grupos de ${u.semester}° semestre`,
        evaluationInstrument: `Lista de cotejo operativa semana ${w} (${u.uacName})`,
        isolationJustification: `Aporte formativo disciplinar autónomo de ${u.uacName} que fortalece capacidades base del estudiantado.`,
      });
    }
  }

  // Semana 16: hito normativo de Cierre y Transferencia Semestre A
  rows.push({
    phase: 'Fase III: Cierre y Transferencia',
    week: 'Semana 16',
    uac: 'Lengua y Comunicación I',
    uacId: buildStableUacId(1, 'Lengua y Comunicación I', 'fundamental'),
    semester: 1,
    activity: 'Realiza jornada de cierre, sistematización y transferencia metodológica del Manual Técnico hacia Semestre B.',
    progression: 'Propósito Formativo 4: Comunica resultados de investigación escolar ante la comunidad.',
    strategy: 'Aprendizaje Basado en Proyectos Comunitarios (ABPC)',
    responsibles: 'Comité PAEC, docentes y representantes de 1°, 3° y 5° semestre',
    evaluationInstrument: 'Rúbrica integradora de transferencia metodológica Semestre A',
  });

  return rows;
}

/**
 * Construye un Plan Operativo Semestre B (18 UACs pares, semanas 1..16) con:
 * - CAD-B1 (4 UACs): Lengua y Comunicación II (Sem 2) -> Pensamiento Matemático II (Sem 5) -> Reacciones Químicas (Sem 8) -> Elabora bitácoras técnicas (Sem 11)
 * - CAD-B2 (3 UACs): Ciencias Sociales III (Sem 3) -> Probabilidad y Estadística II (Sem 7) -> Gestiona proyectos productivos (Sem 13)
 */
function buildFullSemestreBPlan(): PlanOperativoRow[] {
  const evenUacs = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 0);
  const rows: PlanOperativoRow[] = [];

  const chainConfig: Record<
    string,
    {
      week: number;
      chainId: string;
      fromUac: string;
      input: string;
      deliverable: string;
      toUac: string;
      activity: string;
    }
  > = {
    'Lengua y Comunicación II': {
      week: 2,
      chainId: 'CAD-B1',
      fromUac: 'Inicio de cadena',
      input: 'Manual Técnico transferido del Semestre A y testimonios de seguimiento familiar',
      deliverable: 'Guion normativo y protocolo escrito de instalación de captadores pluviales',
      toUac: 'Pensamiento Matemático II',
      activity: 'Redacta y valida el protocolo técnico de instalación comunitaria retomando hallazgos de Semestre A.',
    },
    'Pensamiento Matemático II': {
      week: 5,
      chainId: 'CAD-B1',
      fromUac: 'Lengua y Comunicación II',
      input: 'Guion normativo y protocolo escrito de instalación de captadores pluviales',
      deliverable: 'Memoria de cálculo de volúmenes, pendientes y ahorro proyectado por vivienda',
      toUac: 'Reacciones Químicas: Conservación de la Materia en la Formación de Nuevas Sustancias',
      activity: 'Modela capacidad de captación pluvial y calcula volúmenes de almacenamiento según superficie de techo.',
    },
    'Reacciones Químicas: Conservación de la Materia en la Formación de Nuevas Sustancias': {
      week: 8,
      chainId: 'CAD-B1',
      fromUac: 'Pensamiento Matemático II',
      input: 'Memoria de cálculo de volúmenes, pendientes y ahorro proyectado por vivienda',
      deliverable: 'Protocolo químico de potabilización segura y dosificación de filtros por volumen',
      toUac: 'Elabora bitácoras técnicas de calidad hídrica',
      activity: 'Valida parámetros de pH y dosificación segura de medios filtrantes conforme a la memoria de cálculo.',
    },
    'Elabora bitácoras técnicas de calidad hídrica': {
      week: 11,
      chainId: 'CAD-B1',
      fromUac: 'Reacciones Químicas: Conservación de la Materia en la Formación de Nuevas Sustancias',
      input: 'Protocolo químico de potabilización segura y dosificación de filtros por volumen',
      deliverable: 'Bitácora certificada de control de calidad hídrica para entrega a familias',
      toUac: 'Feria Comunitaria',
      activity: 'Registra y certifica pruebas periódicas de calidad de agua en bitácoras estandarizadas para la feria.',
    },
    'Ciencias Sociales III': {
      week: 3,
      chainId: 'CAD-B2',
      fromUac: 'Inicio de cadena',
      input: 'Padrón de familias beneficiarias y actas de asamblea de comités vecinales',
      deliverable: 'Diagnóstico de gobernanza local y acuerdos comunitarios de mantenimiento',
      toUac: 'Probabilidad y Estadística II',
      activity: 'Analiza la organización vecinal y sistematiza compromisos comunitarios de custodia de infraestructura.',
    },
    'Probabilidad y Estadística II': {
      week: 7,
      chainId: 'CAD-B2',
      fromUac: 'Ciencias Sociales III',
      input: 'Diagnóstico de gobernanza local y acuerdos comunitarios de mantenimiento',
      deliverable: 'Informe estadístico pre-post de reducción de gasto hídrico familiar',
      toUac: 'Gestiona proyectos productivos sustentables locales',
      activity: 'Compara mediciones pre y post intervención para cuantificar ahorro económico y eficacia comunitaria.',
    },
    'Gestiona proyectos productivos sustentables locales': {
      week: 13,
      chainId: 'CAD-B2',
      fromUac: 'Probabilidad y Estadística II',
      input: 'Informe estadístico pre-post de reducción de gasto hídrico familiar',
      deliverable: 'Plan de sostenibilidad financiera y transferencia operativa a comités locales',
      toUac: 'Feria Comunitaria',
      activity: 'Elabora plan de sostenibilidad financiera y operativa con base en los ahorros cuantificados por familia.',
    },
  };

  const remainingWeeks = [1, 4, 6, 9, 10, 12, 14, 15, 4, 6, 12];
  let remIdx = 0;

  for (const u of evenUacs) {
    const cfg = chainConfig[u.uacName];
    if (cfg) {
      rows.push({
        phase: cfg.week <= 5 ? 'Fase IV: Ejecución' : cfg.week <= 11 ? 'Fase V: Monitoreo' : 'Fase VI: Evaluación',
        week: `Semana ${cfg.week}`,
        uac: u.uacName,
        uacId: buildStableUacId(u.semester, u.uacName, u.component),
        semester: u.semester,
        activity: cfg.activity,
        progression: makeProgressionFor(u),
        strategy: 'Aprendizaje Basado en Proyectos Comunitarios (ABPC)',
        responsibles: `Docente titular y estudiantes de ${u.semester}° semestre`,
        evaluationInstrument: `Rúbrica analítica de producto transversal ${cfg.chainId}`,
        chainId: cfg.chainId,
        fromUac: cfg.fromUac,
        input: cfg.input,
        deliverable: cfg.deliverable,
        toUac: cfg.toUac,
      });
    } else {
      const w = remainingWeeks[remIdx % remainingWeeks.length]!;
      remIdx++;
      rows.push({
        phase: w <= 5 ? 'Fase IV: Ejecución' : w <= 11 ? 'Fase V: Monitoreo' : 'Fase VI: Evaluación',
        week: `Semana ${w}`,
        uac: u.uacName,
        uacId: buildStableUacId(u.semester, u.uacName, u.component),
        semester: u.semester,
        activity: `Ejecuta práctica situada propia de ${u.uacName} vinculada al monitoreo y sostenibilidad del agua escolar.`,
        progression: makeProgressionFor(u),
        strategy: 'Aprendizaje Servicio (ApS)',
        responsibles: `Docente y grupos de ${u.semester}° semestre`,
        evaluationInstrument: `Lista de cotejo operativa semana ${w} (${u.uacName})`,
        isolationJustification: `Actividad disciplinar de profundización de ${u.uacName} sin dependencia lineal de otra UAC.`,
      });
    }
  }

  // Semana 16: Feria Comunitaria y Evaluación Final
  rows.push({
    phase: 'Fase VI: Feria Comunitaria',
    week: 'Semana 16',
    uac: 'Lengua y Comunicación II',
    uacId: buildStableUacId(2, 'Lengua y Comunicación II', 'fundamental'),
    semester: 2,
    activity: 'Organiza Feria Comunitaria de Resultados, presentación de impacto y entrega de custodias a familias.',
    progression: 'Propósito Formativo 4: Difunde hallazgos argumentados con impacto social comunitario.',
    strategy: 'Aprendizaje Servicio (ApS)',
    responsibles: 'Toda la comunidad escolar (2°, 4° y 6° semestre) y autoridades locales',
    evaluationInstrument: 'Rúbrica holística de Feria Comunitaria e impacto territorial',
  });

  return rows;
}

const SAMPLE_CRONOGRAMA: CronogramaRow[] = [
  { phase: 'Fase 1: Diagnóstico', objective: 'Levantar datos hídricos', macroActivities: 'Encuestas y cartografía', responsibleSubjects: 'Lengua y Comunicación I (viga maestra)', semesterInvolved: '1°, 3°, 5°' },
  { phase: 'Fase 2: Diseño', objective: 'Modelar filtros y estadísticas', macroActivities: 'Gráficas y análisis químico', responsibleSubjects: 'Pensamiento Matemático I (viga maestra)', semesterInvolved: '1°, 3°, 5°' },
  { phase: 'Fase 3: Gestión', objective: 'Sistematizar y transferir', macroActivities: 'Tablero digital y manual técnico', responsibleSubjects: 'Cultura Digital I (viga maestra)', semesterInvolved: '1°, 3°, 5°' },
  { phase: 'Fase 4: Ejecución', objective: 'Instalar prototipos', macroActivities: 'Captación pluvial y pruebas', responsibleSubjects: 'Pensamiento Matemático II (viga maestra)', semesterInvolved: '2°, 4°, 6°' },
  { phase: 'Fase 5: Monitoreo', objective: 'Certificar calidad', macroActivities: 'Bitácoras y análisis pre-post', responsibleSubjects: 'Probabilidad y Estadística II (viga maestra)', semesterInvolved: '2°, 4°, 6°' },
  { phase: 'Fase 6: Cierre', objective: 'Rendir cuentas', macroActivities: 'Feria Comunitaria de resultados', responsibleSubjects: 'Gestiona proyectos productivos (viga maestra)', semesterInvolved: '2°, 4°, 6°' },
];

function buildFull36UacProject(): PaecProject {
  const mapeo = buildMapeoFor36Uacs(REAL_SCHOOL_36_UACS);
  const detalle = buildDetalleFor36Uacs(REAL_SCHOOL_36_UACS);
  const planA = buildFullSemestreAPlan();
  const planB = buildFullSemestreBPlan();

  return {
    id: 'paec-36uacs-real-test',
    teacherId: 'teacher-36',
    projectName: 'Agua Viva en la Comunidad: Gestión Hídrica Escolar Sustentable',
    problemStatement: 'Escasez estacional y pérdida por fugas en el 42% de las viviendas de la localidad.',
    cycleType: 'annual',
    currentStep: 9,
    communityContext: {
      location: 'San Pedro Cholula, Puebla',
      demographics: '8,450 habitantes con 62% de viviendas con tandeo semanal',
      economy: 'Comercio local, agricultura periurbana y talleres familiares',
    },
    schoolContext: {
      cct: '21EBH0200X',
      schoolName: 'Bachillerato General Oficial Héroes de la Patria',
      municipality: 'San Pedro Cholula',
      locality: 'San Cristóbal Tepontla',
      enrollment: '410',
      teacherCount: '22',
      uniqueUacsList: REAL_SCHOOL_36_UACS,
    },
    fase1Diagnostico: {
      tabla1: [
        { col1: 'Ubicación', col2: 'Municipio de San Pedro Cholula, localidad con 8,450 habitantes.' },
        { col1: 'Servicios', col2: '62% de viviendas reportan tandeo de agua potable 2 días por semana.' },
        { col1: 'Economía', col2: 'Ingreso familiar promedio de $6,800 mensuales; 14% destinado a pipas.' },
        { col1: 'Salud', col2: '28% de consultas locales vinculadas a calidad del agua almacenada.' },
        { col1: 'Ambiente', col2: 'Pérdida de 35% de cobertura vegetal en zona de recarga local.' },
      ],
      tabla2: [
        { col1: 'Matrícula', col2: '410 estudiantes en 12 grupos de 1° a 6° semestre.' },
        { col1: 'Plantilla', col2: '22 docentes con 36 UACs activas en los 6 semestres.' },
        { col1: 'Infraestructura', col2: '1 laboratorio de ciencias, 1 sala de cómputo y cisterna escolar.' },
      ],
      tabla3: [
        { aspect: 'Fortaleza', analysis: 'Academia colegiada completa en los 6 semestres.' },
        { aspect: 'Oportunidad', analysis: 'Convenio con Comité de Agua Potable y Ayuntamiento.' },
        { aspect: 'Debilidad', analysis: 'Limitado equipo de análisis químico en campo.' },
        { aspect: 'Amenaza', analysis: 'Sequía prolongada durante marzo-mayo.' },
      ],
      tabla4: [
        { col1: 'Asamblea', col2: 'Encuesta diagnóstica a 180 familias y 410 estudiantes.' },
        { col1: 'Priorización', col2: 'Consenso colegiado sobre problemática hídrica territorial.' },
      ],
    },
    fase2Justificacion: {
      projectName: 'Agua Viva en la Comunidad: Gestión Hídrica Escolar Sustentable',
      introduction:
        'El plantel Héroes de la Patria atiende la problemática comunitaria de escasez hídrica y calidad del agua identificada por 410 estudiantes, 22 docentes y familias de la localidad. ' +
        'Mediante aprendizaje situado en territorio, todas las UACs de 1° a 6° semestre integran cadenas transversales reales para diagnosticar, modelar, filtrar y difundir soluciones verificables ' +
        'que transformen el entorno comunitario bajo los principios de la Nueva Escuela Mexicana durante el ciclo escolar vigente, garantizando factibilidad técnica y pertinencia social.',
      pilares: [
        'Fomento de la identidad con México y cuidado territorial del patrimonio hídrico local.',
        'Responsabilidad ciudadana activa mediante monitoreo transparente de agua comunitaria.',
        'Participación en la transformación de la sociedad desde soluciones técnicas escolares.',
        'Respeto por la naturaleza y uso sustentable de los recursos hídricos y ecosistemas.',
        'Cultura de paz, inclusión y colaboración entre familias, estudiantes y autoridades.',
      ],
      proposito: {
        educativo: 'Desarrollar pensamiento científico y transversalidad real entre las 36 UACs del plantel.',
        social: 'Beneficiar a 180 familias de la comunidad con diagnóstico y protocolos de ahorro hídrico.',
        funcional: 'Implementar captadores pluviales y bitácoras certificadas con recursos viables del plantel.',
      },
      alcance: {
        metas: ['Cubrir 100% de las 36 UACs', 'Instalar 6 sistemas piloto', 'Reducir 25% el desperdicio'],
        participantes: ['410 estudiantes de 1° a 6°', '22 docentes', '180 familias beneficiarias'],
        recursos: ['Laboratorio escolar', 'Alianza con Comité de Agua', 'Materiales reciclados'],
      },
    },
    fase2Mapeo: mapeo,
    fase2Cronograma: SAMPLE_CRONOGRAMA,
    fase2DetalleCurricular: detalle,
    fase2PlanOperativo: null,
    fase2Anexos: null,
    fase3PlanOperativoA: planA,
    fase3PlanOperativoB: planB,
    fase3Implementacion: null,
    fase4Gobernanza: null,
    fase4InformeSupervision: null,
    qualityAudit: null,
    status: 'completed',
    createdAt: new Date('2026-08-15'),
    updatedAt: new Date('2026-08-20'),
  };
}

// ============================================================================
// SUITE DE PRUEBAS P0 + P1 + P2
// ============================================================================

describe('PAEC P0 + P1: Cobertura Exacta 36 UACs (6 Semestres) y Cadenas Transversales >= 3 UACs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('P0.1 — Ledger exacto por UAC y Criterio 8 / auditPaecPlan sin falsos 100%', () => {
    it('aprueba cobertura 36/36 (100% real en 6 semestres) y Criterio 8 obtiene 4/4 pass', () => {
      const project = buildFull36UacProject();
      const ledger = buildPaecUacCoverageLedger({
        activeUacs: REAL_SCHOOL_36_UACS,
        mapeo: project.fase2Mapeo,
        detalleCurricular: project.fase2DetalleCurricular,
        planA: project.fase3PlanOperativoA,
        planB: project.fase3PlanOperativoB,
        cycleType: 'annual',
      });

      expect(ledger.totalActiveUacs).toBe(36);
      expect(ledger.coveredInMapeo).toBe(36);
      expect(ledger.coveredInDetalle).toBe(36);
      expect(ledger.coveredInPlanA).toBe(18);
      expect(ledger.coveredInPlanB).toBe(18);
      expect(ledger.missingFromMapeo).toHaveLength(0);
      expect(ledger.missingFromPlanA).toHaveLength(0);
      expect(ledger.missingFromPlanB).toHaveLength(0);
      expect(ledger.isCompleteCoverage).toBe(true);

      const c8 = evaluateCriterio8(project.fase2Mapeo, ledger, { verifyOperationalPlan: true });
      expect(c8.score).toBe(4);
      expect(c8.status).toBe('pass');

      // auditPaecPlan en modo estricto debe aprobar Semestre A y Semestre B al 100%
      const catalog = REAL_SCHOOL_36_UACS.map((u) => ({
        uacName: u.uacName,
        semester: u.semester,
        component: u.component,
      }));
      const qaA = auditPaecPlan(project.fase3PlanOperativoA!, catalog, {
        parity: 1,
        cicloEscolar: '2026-2027',
        strict: true,
      });
      const qaB = auditPaecPlan(project.fase3PlanOperativoB!, catalog, {
        parity: 0,
        cicloEscolar: '2026-2027',
        strict: true,
      });
      expect(qaA.passed).toBe(true);
      expect(qaA.fails).toEqual([]);
      expect(qaA.metrics.missingUacCount).toBe(0);
      expect(qaB.passed).toBe(true);
      expect(qaB.fails).toEqual([]);
      expect(qaB.metrics.missingUacCount).toBe(0);
    });

    it('FALLA Criterio 8 y auditPaecPlan(strict) si falta 1 sola UAC de 36 (elimina umbral falso >=24 = 100%)', () => {
      const project = buildFull36UacProject();
      // Quitamos UNA sola UAC del Plan A (35/36 = 97%, sigue teniendo >=24 UACs y 6 semestres)
      const droppedName = 'Administración I';
      const planAMissingOne = project.fase3PlanOperativoA!.filter((r) => r.uac !== droppedName);

      const ledger = buildPaecUacCoverageLedger({
        activeUacs: REAL_SCHOOL_36_UACS,
        mapeo: project.fase2Mapeo,
        detalleCurricular: project.fase2DetalleCurricular,
        planA: planAMissingOne,
        planB: project.fase3PlanOperativoB,
        cycleType: 'annual',
      });

      expect(ledger.isCompleteCoverage).toBe(false);
      expect(ledger.missingFromPlanA.map((m) => m.uacName)).toEqual([droppedName]);
      expect(ledger.missingSemesters).toEqual([5]);

      const c8 = evaluateCriterio8(project.fase2Mapeo, ledger, { verifyOperationalPlan: true });
      expect(c8.status).toBe('fail');
      expect(c8.score).toBeLessThanOrEqual(2);
      expect(c8.feedback).toContain(droppedName);

      const catalog = REAL_SCHOOL_36_UACS.map((u) => ({
        uacName: u.uacName,
        semester: u.semester,
        component: u.component,
      }));
      const qaStrict = auditPaecPlan(planAMissingOne, catalog, {
        parity: 1,
        cicloEscolar: '2026-2027',
        strict: true,
      });
      expect(qaStrict.passed).toBe(false);
      expect(qaStrict.metrics.missingUacCount).toBe(1);
      expect(qaStrict.fails.some((f) => f.includes(droppedName))).toBe(true);
    });
  });

  describe('P0.2 — Fallo parcial de chunks o cobertura incompleta en Paso 6 es FATAL (status incomplete)', () => {
    it('marca proyecto como incomplete y retorna 502 con failedChunks + missingUacs cuando falla un chunk', async () => {
      const project = buildFull36UacProject();
      const oddUacs = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1); // 18 UACs -> 3 chunks de 6
      const fullPlanA = buildFullSemestreAPlan();
      const chunk1Names = new Set(oddUacs.slice(0, 6).map((u) => u.uacName));
      const chunk1Rows = fullPlanA.filter((r) => chunk1Names.has(r.uac));

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});

      // Chunk 1 responde bien; Chunk 2 falla en sus 3 intentos; Chunk 3 falla en sus 3 intentos
      let callCount = 0;
      aiMocks.generateWithRotation.mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return JSON.stringify(chunk1Rows);
        }
        throw new Error('Timeout simulado del proveedor LLM');
      });

      const res = await handlePaecSteps6To7({
        id: 'paec-36uacs-real-test',
        step: 6,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          fase2_mapeo: project.fase2Mapeo,
          fase2_cronograma: project.fase2Cronograma,
          fase2_detalle_curricular: project.fase2DetalleCurricular,
          school_context: project.schoolContext,
          cycle_type: 'annual',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeDefined();
      expect(res.errorResponse?.status).toBe(502);
      expect(res.errorResponse?.incomplete).toBe(true);
      expect(res.errorResponse?.retryRequired).toBe(true);
      expect(res.errorResponse?.failedChunks?.length).toBeGreaterThanOrEqual(1);
      expect(res.errorResponse?.missingUacs?.length).toBeGreaterThanOrEqual(12);
      expect(dbMocks.markPaecProjectIncomplete).toHaveBeenCalled();
      expect(dbMocks.updatePaecProjectStep).not.toHaveBeenCalled();
    });

    it('marca proyecto como incomplete y retorna 422 si todos los chunks responden pero omiten 1 UAC activa', async () => {
      const project = buildFull36UacProject();
      const oddUacs = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1); // 18 UACs -> 3 chunks de 6
      const fullPlanA = buildFullSemestreAPlan();

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});

      let chunkCall = 0;
      aiMocks.generateWithRotation.mockImplementation(async () => {
        const slice = oddUacs.slice(chunkCall * 6, (chunkCall + 1) * 6);
        chunkCall++;
        const sliceNames = new Set(slice.map((u) => u.uacName));
        // En el último chunk omitimos intencionalmente 'Administración I'
        const rows = fullPlanA.filter(
          (r) => sliceNames.has(r.uac) && r.uac !== 'Administración I'
        );
        return JSON.stringify(rows);
      });

      const res = await handlePaecSteps6To7({
        id: 'paec-36uacs-real-test',
        step: 6,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          fase2_mapeo: project.fase2Mapeo,
          fase2_cronograma: project.fase2Cronograma,
          fase2_detalle_curricular: project.fase2DetalleCurricular,
          school_context: project.schoolContext,
          cycle_type: 'annual',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeDefined();
      expect(res.errorResponse?.status).toBe(422);
      expect(res.errorResponse?.incomplete).toBe(true);
      expect(res.errorResponse?.retryRequired).toBe(true);
      expect(res.errorResponse?.missingUacs?.some((u) => u.includes('Administración I'))).toBe(true);
      expect(dbMocks.markPaecProjectIncomplete).toHaveBeenCalled();
    });
  });

  describe('P0.3 — Deduplicación acotada por (uac, week) jamás borra la única actividad de una UAC', () => {
    it('conserva la única actividad de UAC B aunque su redacción coincida con UAC A, y sí deduplica dentro de (uac, week)', () => {
      const catalog = [
        { uacName: 'Lengua y Comunicación I', semester: 1, component: 'fundamental' },
        { uacName: 'Formación Socioemocional I', semester: 1, component: 'socioemocional' },
      ];
      const sharedText = 'Diseña y aplica cuestionario diagnóstico comunitario con entrevistas a familias de la colonia.';
      const rawRows: PlanOperativoRow[] = [
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Lengua y Comunicación I',
          activity: sharedText,
          progression: 'Propósito Formativo 1: Redacta diagnósticos.',
          strategy: 'ABP',
          responsibles: 'Docente Lengua',
          evaluationInstrument: 'Rúbrica 1',
        },
        // Duplicado real dentro de la MISMA (uac, week) -> debe eliminarse
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Lengua y Comunicación I',
          activity: sharedText,
          progression: 'Propósito Formativo 1: Redacta diagnósticos.',
          strategy: 'ABP',
          responsibles: 'Docente Lengua',
          evaluationInstrument: 'Rúbrica 1',
        },
        // Única actividad de otra UAC con texto idéntico -> JAMÁS debe borrarse
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Formación Socioemocional I',
          activity: sharedText,
          progression: 'Propósito Formativo 1: Reflexiona sobre su comunidad.',
          strategy: 'ApS',
          responsibles: 'Docente Socioemocional',
          evaluationInstrument: 'Lista de cotejo',
        },
      ];

      const sanitized = sanitizePaecOperationalPlan(rawRows, catalog, {
        parity: 1,
        cicloEscolar: '2026-2027',
      });

      expect(sanitized.droppedDuplicateCount).toBe(1);
      expect(sanitized.rows).toHaveLength(2);
      expect(sanitized.rows.some((r) => r.uac === 'Lengua y Comunicación I')).toBe(true);
      expect(sanitized.rows.some((r) => r.uac === 'Formación Socioemocional I')).toBe(true);
      // También verifica que se estampó uacId y semester
      expect(sanitized.rows.every((r) => Boolean(r.uacId) && r.semester === 1)).toBe(true);
    });
  });

  describe('P1.1–P1.3 — Cadenas transversales explícitas (>= 3 UACs) y Criterio 24', () => {
    it('PlanOperativoRowSchema preserva campos canónicos y alias en español de cadena transversal', () => {
      const parsed = PlanOperativoRowSchema.parse({
        fase: 'Fase I',
        semana: 'Semana 4',
        uac: 'Pensamiento Matemático I',
        actividad: 'Elabora gráficas de barras con los datos de la encuesta.',
        progresion: 'Propósito Formativo 2: Analiza datos estadísticos.',
        estrategia: 'ABP',
        responsables: 'Estudiantes 1°',
        instrumento: 'Rúbrica',
        cadenaId: 'CAD-A1',
        uacProveedora: 'Lengua y Comunicación I',
        insumo: 'Base de datos de encuesta comunitaria',
        entregable: 'Gráficas estadísticas de consumo',
        uacReceptora: 'La Materia y sus Interacciones',
      });

      expect(parsed.chainId).toBe('CAD-A1');
      expect(parsed.fromUac).toBe('Lengua y Comunicación I');
      expect(parsed.input).toBe('Base de datos de encuesta comunitaria');
      expect(parsed.deliverable).toBe('Gráficas estadísticas de consumo');
      expect(parsed.toUac).toBe('La Materia y sus Interacciones');
    });

    it('aprueba proyecto de 36 UACs con 4 cadenas válidas >=3 UACs (24 criterios, C8=4, C24=4)', () => {
      const project = buildFull36UacProject();
      const globalAudit = calculateGlobalPaecScore(project);

      expect(globalAudit.criterios).toHaveLength(24);
      expect(globalAudit.coverageLedger?.isCompleteCoverage).toBe(true);
      expect(globalAudit.transversalityAudit?.validChains3PlusCount).toBe(4);
      expect(globalAudit.transversalityAudit?.brokenChainsCount).toBe(0);
      expect(globalAudit.transversalityAudit?.unjustifiedIsolatedCount).toBe(0);

      const c8 = globalAudit.criterios.find((c) => c.id === 8);
      const c24 = globalAudit.criterios.find((c) => c.id === 24);
      expect(c8?.score).toBe(4);
      expect(c8?.status).toBe('pass');
      expect(c24?.score).toBe(4);
      expect(c24?.status).toBe('pass');

      // Paso 3 y Paso 6 individuales también integran ledger y C24
      const step3Audit = validatePaecStepResult(3, project.fase2Mapeo, {
        activeUacs: REAL_SCHOOL_36_UACS,
        cycleType: 'annual',
      });
      expect(step3Audit.coverageLedger?.coveredInMapeo).toBe(36);
      expect(step3Audit.criterios.find((c) => c.id === 8)?.score).toBe(4);

      const step6Audit = validatePaecStepResult(6, project.fase3PlanOperativoA, {
        mapeo: project.fase2Mapeo,
        activeUacs: REAL_SCHOOL_36_UACS,
        cycleType: 'annual',
      });
      expect(step6Audit.criterios.some((c) => c.id === 24)).toBe(true);
      expect(step6Audit.criterios.find((c) => c.id === 24)?.status).toBe('pass');
    });

    it('rechaza cadenas rotas (<3 UACs, toUac inexistente o inversión cronológica) en Criterio 24 y auditPaecPlan', () => {
      const brokenRows: PlanOperativoRow[] = [
        // Solo 2 UACs + inversión cronológica (Sem 8 -> Sem 4) + toUac inexistente
        {
          phase: 'Fase II',
          week: 'Semana 8',
          uac: 'Lengua y Comunicación I',
          activity: 'Aplica encuesta comunitaria sobre consumo de agua en viviendas.',
          progression: 'Propósito Formativo 1: Elabora instrumentos.',
          strategy: 'ABP',
          responsibles: 'Estudiantes 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-ROTA',
          fromUac: 'Inicio de cadena',
          input: 'Diagnóstico escolar',
          deliverable: 'Encuesta tabulada',
          toUac: 'Pensamiento Matemático I',
        },
        {
          phase: 'Fase I',
          week: 'Semana 4',
          uac: 'Pensamiento Matemático I',
          activity: 'Grafica los datos de encuesta para priorizar zonas de atención.',
          progression: 'Propósito Formativo 2: Grafica datos.',
          strategy: 'ABP',
          responsibles: 'Estudiantes 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-ROTA',
          fromUac: 'Lengua y Comunicación I',
          input: 'Encuesta tabulada',
          deliverable: '', // faltante
          toUac: 'Asignatura Inexistente XYZ',
        },
      ];

      const chainAudit = analyzePaecTransversalChains({ planA: brokenRows });
      expect(chainAudit.validChains3PlusCount).toBe(0);
      expect(chainAudit.brokenChainsCount).toBe(1);
      expect(chainAudit.brokenChainDetails.some((d) => d.includes('mínimo normativo: 3'))).toBe(true);
      expect(chainAudit.brokenChainDetails.some((d) => d.includes('inversión cronológica'))).toBe(true);
      expect(chainAudit.brokenChainDetails.some((d) => d.includes('Asignatura Inexistente XYZ'))).toBe(true);

      const c24 = evaluateCriterio24Transversality(brokenRows, null, null, 'A');
      expect(c24.status).toBe('fail');
      expect(c24.score).toBe(1);

      // Actividades aisladas sin metadatos estructurados también fallan C24
      const isolatedRows: PlanOperativoRow[] = [
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Lengua y Comunicación I',
          activity: 'Redacta ensayo individual sobre el agua en la localidad.',
          progression: 'Propósito Formativo 1: Redacta ensayos.',
          strategy: 'ABP',
          responsibles: 'Estudiantes 1°',
          evaluationInstrument: 'Rúbrica',
        },
      ];
      const c24Isolated = evaluateCriterio24Transversality(isolatedRows, null, null, 'A');
      expect(c24Isolated.status).toBe('fail');
      expect(c24Isolated.score).toBe(1);
    });
  });

  describe('P1.4 — Renderizado de «Tabla de Cadena de Valor Transversal» en DOCX y PDF', () => {
    it('genera DOCX y PDF incluyendo la Tabla de Cadena de Valor Transversal con flujos reales', async () => {
      const project = buildFull36UacProject();
      const extracted = extractPaecValueChainRows(project.fase3PlanOperativoA, project.fase3PlanOperativoB);
      expect(extracted.length).toBe(15); // 4 + 4 en Sem A + 4 + 3 en Sem B

      const docxBuffer = await generatePaecDocx(project, 'Mtro. Samuel Director');
      expect(docxBuffer.byteLength).toBeGreaterThan(20_000);

      const zip = await JSZip.loadAsync(docxBuffer);
      const docXml = await zip.files['word/document.xml']!.async('string');
      // macroH renderiza el encabezado de Macro-Fase en mayúsculas
      expect(docXml).toContain('CADENA DE VALOR TRANSVERSAL');
      expect(docXml).toContain('CAD-A1');
      expect(docXml).toContain('CAD-A2');
      expect(docXml).toContain('CAD-B1');
      expect(docXml).toContain('CAD-B2');
      expect(docXml).toContain('UAC Proveedora');
      expect(docXml).toContain('Entregable Producido');

      const pdfWithChains = await generatePaecPDF(project, 'Mtro. Samuel Director', {});
      expect(pdfWithChains.byteLength).toBeGreaterThan(20_000);

      // Comparar conteo de páginas con versión sin cadenas para verificar página dedicada en PDF
      const stripChainFields = (row: PlanOperativoRow): PlanOperativoRow => {
        const clone: PlanOperativoRow = { ...row };
        delete clone.chainId;
        delete clone.fromUac;
        delete clone.input;
        delete clone.deliverable;
        delete clone.toUac;
        return clone;
      };
      const projectWithoutChains: PaecProject = {
        ...project,
        fase3PlanOperativoA: project.fase3PlanOperativoA!.map(stripChainFields),
        fase3PlanOperativoB: project.fase3PlanOperativoB!.map(stripChainFields),
      };
      const pdfWithoutChains = await generatePaecPDF(projectWithoutChains, 'Mtro. Samuel Director', {});
      const pagesWith = (pdfWithChains.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
      const pagesWithout = (pdfWithoutChains.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
      expect(pagesWith).toBeGreaterThan(pagesWithout);
    });
  });

  describe('P0.4 + P1.5 — Endurecimiento de estatus global, modo legacy, bloqueo C24, continuidad A→B→C y Detalle', () => {
    it('A) impide aprobado_excelente/aprobado cuando C8 o C24 fallan aunque el puntaje numérico sea >= 85', () => {
      // Caso 1: proyecto moderno (post 2026-11-28) completo pero con 1 UAC faltante en Plan A -> C8 fail -> requiere_ajustes
      const projectMissingUac = buildFull36UacProject();
      projectMissingUac.createdAt = new Date('2026-11-29T12:00:00Z');
      projectMissingUac.fase3PlanOperativoA = projectMissingUac.fase3PlanOperativoA!.filter(
        (r) => r.uac !== 'Administración I'
      );
      const auditC8Fail = calculateGlobalPaecScore(projectMissingUac);
      expect(auditC8Fail.criterios.find((c) => c.id === 8)?.status).toBe('fail');
      expect(auditC8Fail.estatus).toBe('requiere_ajustes');
      expect(auditC8Fail.criticalGateBlocks?.some((b) => b.includes('C8'))).toBe(true);

      // Caso 2: proyecto moderno (post 2026-11-28) con 36/36 UACs pero 0 cadenas -> C24 fail -> requiere_ajustes
      const projectNoChains = buildFull36UacProject();
      projectNoChains.createdAt = new Date('2026-11-29T12:00:00Z');
      const stripChains = (row: PlanOperativoRow): PlanOperativoRow => {
        const clone: PlanOperativoRow = { ...row };
        delete clone.chainId;
        delete clone.fromUac;
        delete clone.input;
        delete clone.deliverable;
        delete clone.toUac;
        delete clone.isolationJustification;
        return clone;
      };
      projectNoChains.fase3PlanOperativoA = projectNoChains.fase3PlanOperativoA!.map(stripChains);
      projectNoChains.fase3PlanOperativoB = projectNoChains.fase3PlanOperativoB!.map(stripChains);

      const auditC24Fail = calculateGlobalPaecScore(projectNoChains);
      expect(auditC24Fail.criterios.find((c) => c.id === 8)?.status).toBe('pass');
      expect(auditC24Fail.criterios.find((c) => c.id === 24)?.status).toBe('fail');
      expect(auditC24Fail.estatus).toBe('requiere_ajustes');
      expect(auditC24Fail.criticalGateBlocks?.some((b) => b.includes('C24'))).toBe(true);
    });

    it('B) activa modo legacy explícito en PAEC histórico pre-P1 (C24 no evaluable -> warning; C8 fail sigue bloqueando)', () => {
      const stripChains = (row: PlanOperativoRow): PlanOperativoRow => {
        const clone: PlanOperativoRow = { ...row };
        delete clone.chainId;
        delete clone.fromUac;
        delete clone.input;
        delete clone.deliverable;
        delete clone.toUac;
        delete clone.isolationJustification;
        return clone;
      };

      // Histórico cerrado (octubre 2026) con 100% cobertura pero 0 cadenas + progresión cruda legacy
      const historicalComplete = buildFull36UacProject();
      historicalComplete.createdAt = new Date('2026-10-05T01:13:28Z');
      historicalComplete.status = 'completed';
      historicalComplete.fase3PlanOperativoA = historicalComplete.fase3PlanOperativoA!.map(stripChains);
      historicalComplete.fase3PlanOperativoB = historicalComplete.fase3PlanOperativoB!.map(stripChains);
      historicalComplete.fase3PlanOperativoA[0] = {
        ...historicalComplete.fase3PlanOperativoA[0]!,
        progression: 'Propósito Formativo 1: Diagnóstico. [Contenidos: ' + 'agua '.repeat(70) + ']',
      };
      // Rellenar implementación/gobernanza mínimas para que el puntaje supere 70
      const auditHist = calculateGlobalPaecScore(historicalComplete);
      expect(auditHist.legacyMode?.isLegacyPreP1).toBe(true);
      expect(auditHist.legacyMode?.rawProgressionsCount).toBeGreaterThanOrEqual(1);
      const c24Hist = auditHist.criterios.find((c) => c.id === 24);
      expect(c24Hist?.status).toBe('warning');
      expect(c24Hist?.feedback).toContain('C24 no evaluable en proyecto histórico');
      // Nunca puede quedar en aprobado_excelente si C24 está en warning
      expect(auditHist.estatus).not.toBe('aprobado_excelente');

      // Histórico con 1 UAC faltante (caso 97cb4682) -> C8 sigue siendo fail y bloquea a requiere_ajustes
      const historicalMissingOne = {
        ...historicalComplete,
        fase3PlanOperativoB: historicalComplete.fase3PlanOperativoB!.filter(
          (r) => r.uac !== 'Administración II'
        ),
      };
      const auditHistMissing = calculateGlobalPaecScore(historicalMissingOne);
      expect(auditHistMissing.legacyMode?.isLegacyPreP1).toBe(true);
      expect(auditHistMissing.criterios.find((c) => c.id === 8)?.status).toBe('fail');
      expect(auditHistMissing.estatus).toBe('requiere_ajustes');
    });

    it('C) bloquea generación en Paso 6 (422 + status incomplete) si el LLM cubre 100% UACs pero omite cadenas C24', async () => {
      const project = buildFull36UacProject();
      const oddUacs = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1); // 18 UACs -> 3 chunks
      const fullPlanA = buildFullSemestreAPlan().map((r) => {
        const clone: PlanOperativoRow = { ...r };
        delete clone.chainId;
        delete clone.fromUac;
        delete clone.input;
        delete clone.deliverable;
        delete clone.toUac;
        return clone;
      });

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});

      let chunkCall = 0;
      aiMocks.generateWithRotation.mockImplementation(async () => {
        const slice = oddUacs.slice(chunkCall * 6, (chunkCall + 1) * 6);
        chunkCall++;
        const sliceNames = new Set(slice.map((u) => u.uacName));
        return JSON.stringify(fullPlanA.filter((r) => sliceNames.has(r.uac)));
      });

      const res = await handlePaecSteps6To7({
        id: 'paec-36uacs-real-test',
        step: 6,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          fase2_mapeo: project.fase2Mapeo,
          fase2_cronograma: project.fase2Cronograma,
          fase2_detalle_curricular: project.fase2DetalleCurricular,
          school_context: project.schoolContext,
          cycle_type: 'annual',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeDefined();
      expect(res.errorResponse?.status).toBe(422);
      expect(res.errorResponse?.incomplete).toBe(true);
      expect(res.errorResponse?.retryRequired).toBe(true);
      expect(res.errorResponse?.transversalityErrors?.length).toBeGreaterThanOrEqual(1);
      expect(dbMocks.markPaecProjectIncomplete).toHaveBeenCalled();
      expect(dbMocks.updatePaecProjectStep).not.toHaveBeenCalled();
    });

    it('D) rechaza cadenas desconectadas (3 filas sueltas con mismo chainId) y discontinuidad deliverable ≠ input', () => {
      // D1: 3 UACs distintas con el mismo chainId y orden cronológico, pero NO forman camino continuo A -> B -> C
      const disconnectedRows: PlanOperativoRow[] = [
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Lengua y Comunicación I',
          activity: 'Aplica encuesta comunitaria sobre consumo de agua en viviendas.',
          progression: 'Propósito Formativo 1: Elabora encuestas.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-SUELTA',
          fromUac: 'Inicio de cadena',
          input: 'Diagnóstico escolar',
          deliverable: 'Encuesta tabulada de consumo hídrico',
          toUac: 'Cierre de cadena', // NO entrega a la siguiente UAC
        },
        {
          phase: 'Fase I',
          week: 'Semana 5',
          uac: 'Pensamiento Matemático I',
          activity: 'Grafica datos de consumo eléctrico en viviendas de la localidad.',
          progression: 'Propósito Formativo 2: Grafica variables.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-SUELTA',
          fromUac: 'Inicio de cadena',
          input: 'Recibos de electricidad',
          deliverable: 'Gráficas de gasto energético',
          toUac: 'Cierre de cadena',
        },
        {
          phase: 'Fase II',
          week: 'Semana 9',
          uac: 'Cultura Digital I',
          activity: 'Publica blog estudiantil sobre seguridad digital comunitaria.',
          progression: 'Propósito Formativo 3: Difunde contenidos.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-SUELTA',
          fromUac: 'Inicio de cadena',
          input: 'Artículos estudiantiles',
          deliverable: 'Blog comunitario publicado',
          toUac: 'Cierre de cadena',
        },
      ];

      const auditDisconnected = analyzePaecTransversalChains({ planA: disconnectedRows });
      expect(auditDisconnected.validChains3PlusCount).toBe(0);
      expect(auditDisconnected.brokenChainsCount).toBe(1);
      expect(auditDisconnected.chains[0]?.longestConnectedPathUacs).toBeLessThan(3);
      expect(evaluateCriterio24Transversality(disconnectedRows, null, null, 'A').status).toBe('fail');

      // D2: UACs conectadas A -> B -> C con cronología correcta, pero A.deliverable NO coincide con B.input
      const mismatchedArtifactRows: PlanOperativoRow[] = [
        {
          phase: 'Fase I',
          week: 'Semana 2',
          uac: 'Lengua y Comunicación I',
          activity: 'Aplica encuesta comunitaria sobre consumo de agua en viviendas.',
          progression: 'Propósito Formativo 1: Elabora encuestas.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-ARTEFACTO-ROTO',
          fromUac: 'Inicio de cadena',
          input: 'Diagnóstico territorial comunitario',
          deliverable: 'Encuesta tabulada de fugas y consumo hídrico familiar',
          toUac: 'Pensamiento Matemático I',
        },
        {
          phase: 'Fase II',
          week: 'Semana 5',
          uac: 'Pensamiento Matemático I',
          activity: 'Elabora modelo de circuitos fotovoltaicos solares para alumbrado.',
          progression: 'Propósito Formativo 2: Modela variables.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-ARTEFACTO-ROTO',
          fromUac: 'Lengua y Comunicación I',
          input: 'Maqueta eléctrica de paneles fotovoltaicos y voltajes', // inconexo con encuesta hídrica!
          deliverable: 'Tabla de costos de paneles solares',
          toUac: 'Cultura Digital I',
        },
        {
          phase: 'Fase III',
          week: 'Semana 9',
          uac: 'Cultura Digital I',
          activity: 'Publica tabla de costos de paneles solares en portal escolar.',
          progression: 'Propósito Formativo 3: Crea tableros digitales.',
          strategy: 'ABP',
          responsibles: 'Docente 1°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-ARTEFACTO-ROTO',
          fromUac: 'Pensamiento Matemático I',
          input: 'Tabla de costos de paneles solares',
          deliverable: 'Tablero digital interactivo de costos solares',
          toUac: 'Cierre de cadena',
        },
      ];

      const auditMismatch = analyzePaecTransversalChains({ planA: mismatchedArtifactRows });
      expect(auditMismatch.validChains3PlusCount).toBe(0);
      expect(auditMismatch.brokenChainsCount).toBe(1);
      expect(auditMismatch.brokenChainDetails.some((d) => d.includes('discontinuidad de artefacto'))).toBe(true);
      expect(evaluateCriterio24Transversality(mismatchedArtifactRows, null, null, 'A').status).toBe('fail');
    });

    it('E) incluye Detalle Curricular en isCompleteCoverage, Criterio 8 y bloquea Paso 5 si falta 1 UAC', async () => {
      const project = buildFull36UacProject();
      project.createdAt = new Date('2026-11-29T12:00:00Z');
      const omittedInDetalle = 'Humanidades I';
      const detalleMissingOne = project.fase2DetalleCurricular!.filter(
        (d) => d.uacName !== omittedInDetalle
      );

      const ledger = buildPaecUacCoverageLedger({
        activeUacs: REAL_SCHOOL_36_UACS,
        mapeo: project.fase2Mapeo,
        detalleCurricular: detalleMissingOne,
        planA: project.fase3PlanOperativoA,
        planB: project.fase3PlanOperativoB,
        cycleType: 'annual',
      });
      expect(ledger.coveredInDetalle).toBe(35);
      expect(ledger.missingFromDetalle.map((m) => m.uacName)).toEqual([omittedInDetalle]);
      expect(ledger.isCompleteCoverage).toBe(false);
      expect(ledger.missingSemesters).toEqual([1]);

      const globalAudit = calculateGlobalPaecScore({
        ...project,
        fase2DetalleCurricular: detalleMissingOne,
      });
      const c8 = globalAudit.criterios.find((c) => c.id === 8);
      expect(c8?.status).toBe('fail');
      expect(c8?.feedback).toContain('Detalle Curricular');
      expect(c8?.feedback).toContain(omittedInDetalle);
      expect(globalAudit.estatus).toBe('requiere_ajustes');

      // Paso 5 (chunked con 36 UACs): si el LLM omite 1 UAC en Detalle Curricular -> marca incomplete y retorna 422
      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});
      let step5Chunk = 0;
      aiMocks.generateWithRotation.mockImplementation(async () => {
        const start = step5Chunk * 10;
        const slice = project.fase2Mapeo!.slice(start, start + 10);
        step5Chunk++;
        const names = new Set(slice.map((m) => m.uacName));
        const chunkDetalle = detalleMissingOne.filter((d) => names.has(d.uacName));
        return JSON.stringify(chunkDetalle);
      });

      const resStep5 = await handlePaecSteps1To5({
        id: 'paec-36uacs-real-test',
        step: 5,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          fase2_mapeo: project.fase2Mapeo,
          fase2_cronograma: project.fase2Cronograma,
          school_context: project.schoolContext,
          cycle_type: 'annual',
        } as unknown as Parameters<typeof handlePaecSteps1To5>[0]['project'],
      });

      expect(resStep5.errorResponse).toBeDefined();
      expect(resStep5.errorResponse?.status).toBe(422);
      expect(resStep5.errorResponse?.incomplete).toBe(true);
      expect(resStep5.errorResponse?.retryRequired).toBe(true);
      expect(resStep5.errorResponse?.missingUacs?.some((u) => u.includes(omittedInDetalle))).toBe(true);
      expect(dbMocks.markPaecProjectIncomplete).toHaveBeenCalled();
    });
  });

  describe('P0.5 — Estabilidad multi-bloque (78 UACs / Héroes de la Patria): chunks balanceados, aislamiento chainId y checkpoint resume', () => {
    it('particiona 38 y 39 UACs en bloques balanceados sin colas huérfanas < 3 UACs', () => {
      const items38 = Array.from({ length: 38 }, (_, i) => ({ uacName: `UAC ${i + 1}`, semester: 1 }));
      const chunks38 = partitionBalancedPaecChunks(items38, 8, 6);
      expect(chunks38.map((c) => c.length)).toEqual([6, 6, 6, 5, 5, 5, 5]);
      expect(chunks38.every((c) => c.length >= 5)).toBe(true);

      const items39 = Array.from({ length: 39 }, (_, i) => ({ uacName: `UAC ${i + 1}`, semester: 1 }));
      const chunks39 = partitionBalancedPaecChunks(items39, 8, 6);
      expect(chunks39.map((c) => c.length)).toEqual([6, 6, 6, 6, 5, 5, 5]);
      expect(chunks39.every((c) => c.length >= 5)).toBe(true);
    });

    it('desambigua colisiones de chainId ("CAD-A1") repetido por el LLM entre bloques independientes', () => {
      const usedChainIds = new Set<string>(['CAD-A1']);
      const block2Uacs = [
        'Humanidades III',
        'Pensamiento Matemático III',
        'Taller de Ciencias II',
      ];
      const block2RowsWithBoilerplateId: PlanOperativoRow[] = [
        {
          phase: 'Fase 1',
          week: 'Semana 2',
          uac: 'Humanidades III',
          activity: 'Entrevista a vecinos sobre hábitos saludables comunitarios.',
          progression: 'Propósito Formativo 1: Indaga.',
          strategy: 'ABP',
          responsibles: 'Estudiantes 3°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1', // Colisiona con Bloque 1
          fromUac: 'Inicio de cadena',
          input: 'Diagnóstico escolar',
          deliverable: 'Registro cualitativo de entrevistas saludables',
          toUac: 'Pensamiento Matemático III',
        },
        {
          phase: 'Fase 2',
          week: 'Semana 5',
          uac: 'Pensamiento Matemático III',
          activity: 'Tabula frecuencias del registro cualitativo de entrevistas saludables.',
          progression: 'Propósito Formativo 2: Analiza datos.',
          strategy: 'ABP',
          responsibles: 'Estudiantes 3°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: 'Humanidades III',
          input: 'Registro cualitativo de entrevistas saludables',
          deliverable: 'Tablero estadístico de factores de riesgo',
          toUac: 'Taller de Ciencias II',
        },
        {
          phase: 'Fase 3',
          week: 'Semana 9',
          uac: 'Taller de Ciencias II',
          activity: 'Diseña experimento preventivo con base en tablero estadístico de factores de riesgo.',
          progression: 'Propósito Formativo 3: Experimenta.',
          strategy: 'STEAM',
          responsibles: 'Estudiantes 3°',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: 'Pensamiento Matemático III',
          input: 'Tablero estadístico de factores de riesgo',
          deliverable: 'Guía experimental preventiva',
          toUac: 'Cierre de cadena',
        },
      ];

      const scoped = scopeChunkChainsForBlock(
        block2RowsWithBoilerplateId,
        block2Uacs,
        usedChainIds,
        'CAD-A',
        2
      );
      expect(scoped.every((r) => r.chainId === 'CAD-A2')).toBe(true);
      expect(usedChainIds.has('CAD-A2')).toBe(true);
    });

    it('reanuda Paso 6 en proyecto incomplete recuperando bloques válidos sin regenerarlos con IA', async () => {
      // Construimos 12 UACs impares -> 2 chunks balanceados de 6 y 6
      const oddUacs12 = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1).slice(0, 12);
      const mapeo12 = buildMapeoFor36Uacs(oddUacs12);
      const detalle12 = buildDetalleFor36Uacs(oddUacs12);
      const chunks12 = partitionBalancedPaecChunks(oddUacs12, 8, 6);
      expect(chunks12).toHaveLength(2);

      // Bloque 1 ya guardado como checkpoint válido con cadena A->B->C continua de 3 UACs
      const b1 = chunks12[0]!;
      const savedBlock1Rows: PlanOperativoRow[] = [
        {
          phase: 'Fase 1',
          week: 'Semana 2',
          uac: b1[0]!.uacName,
          semester: b1[0]!.semester,
          activity: `Aplica diagnóstico de campo comunitario desde ${b1[0]!.uacName}.`,
          progression: 'Propósito Formativo 1: Indaga.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: 'Inicio de cadena',
          input: 'Diagnóstico escolar',
          deliverable: 'Base tabulada de encuestas de campo',
          toUac: b1[1]!.uacName,
        },
        {
          phase: 'Fase 2',
          week: 'Semana 4',
          uac: b1[1]!.uacName,
          semester: b1[1]!.semester,
          activity: `Grafica la base tabulada de encuestas de campo desde ${b1[1]!.uacName}.`,
          progression: 'Propósito Formativo 2: Analiza.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: b1[0]!.uacName,
          input: 'Base tabulada de encuestas de campo',
          deliverable: 'Gráficas de zonas críticas comunitarias',
          toUac: b1[2]!.uacName,
        },
        {
          phase: 'Fase 3',
          week: 'Semana 7',
          uac: b1[2]!.uacName,
          semester: b1[2]!.semester,
          activity: `Formula protocolo con las gráficas de zonas críticas comunitarias desde ${b1[2]!.uacName}.`,
          progression: 'Propósito Formativo 3: Propone.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: b1[1]!.uacName,
          input: 'Gráficas de zonas críticas comunitarias',
          deliverable: 'Protocolo técnico de intervención',
          toUac: 'Cierre de cadena',
        },
        ...b1.slice(3).map((u, idx) => ({
          phase: 'Fase 2',
          week: `Semana ${8 + idx}`,
          uac: u.uacName,
          semester: u.semester,
          activity: `Realiza actividad situada específica de ${u.uacName} en la comunidad.`,
          progression: 'Propósito Formativo 2: Aplica.',
          strategy: 'ApS',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Lista de cotejo',
          isolationJustification: `Actividad disciplinar autónoma de ${u.uacName}.`,
        })),
      ];

      // Bloque 2 faltante: lo entregará el LLM en una sola llamada
      const b2 = chunks12[1]!;
      const llmBlock2Rows: PlanOperativoRow[] = [
        {
          phase: 'Fase 1',
          week: 'Semana 3',
          uac: b2[0]!.uacName,
          semester: b2[0]!.semester,
          activity: `Investiga archivo comunitario desde ${b2[0]!.uacName}.`,
          progression: 'Propósito Formativo 1: Investiga.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1', // Incluso si LLM repite CAD-A1, debe aislarse a CAD-A2!
          fromUac: 'Inicio de cadena',
          input: 'Contexto local',
          deliverable: 'Memoria histórica de recursos locales',
          toUac: b2[1]!.uacName,
        },
        {
          phase: 'Fase 2',
          week: 'Semana 6',
          uac: b2[1]!.uacName,
          semester: b2[1]!.semester,
          activity: `Modela indicadores con memoria histórica de recursos locales en ${b2[1]!.uacName}.`,
          progression: 'Propósito Formativo 2: Modela.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: b2[0]!.uacName,
          input: 'Memoria histórica de recursos locales',
          deliverable: 'Indicadores cuantitativos de impacto ambiental',
          toUac: b2[2]!.uacName,
        },
        {
          phase: 'Fase 3',
          week: 'Semana 16',
          uac: b2[2]!.uacName,
          semester: b2[2]!.semester,
          activity: `Presenta cierre y transferencia con indicadores cuantitativos de impacto ambiental en Semana 16.`,
          progression: 'Propósito Formativo 3: Difunde.',
          strategy: 'ABP',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: b2[1]!.uacName,
          input: 'Indicadores cuantitativos de impacto ambiental',
          deliverable: 'Manual Técnico de Transferencia Semestre A',
          toUac: 'Cierre de cadena',
        },
        ...b2.slice(3).map((u, idx) => ({
          phase: 'Fase 3',
          week: `Semana ${11 + idx}`,
          uac: u.uacName,
          semester: u.semester,
          activity: `Ejecuta práctica disciplinar de campo en ${u.uacName}.`,
          progression: 'Propósito Formativo 2: Desarrolla.',
          strategy: 'ApS',
          responsibles: 'Estudiantes',
          evaluationInstrument: 'Lista de cotejo',
          isolationJustification: `Práctica disciplinar específica de ${u.uacName}.`,
        })),
      ];

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});
      dbMocks.updatePaecProjectStep.mockResolvedValue({});
      aiMocks.generateWithRotation.mockResolvedValueOnce(JSON.stringify(llmBlock2Rows));

      const res = await handlePaecSteps6To7({
        id: 'paec-resume-test',
        step: 6,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          status: 'incomplete',
          fase2_mapeo: mapeo12,
          fase2_cronograma: SAMPLE_CRONOGRAMA,
          fase2_detalle_curricular: detalle12,
          fase3_plan_operativo_a: savedBlock1Rows,
          school_context: { uniqueUacsList: oddUacs12 },
          cycle_type: 'A',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeUndefined();
      // Solo se llamó al LLM UNA vez (Bloque 2); el Bloque 1 vino directo del checkpoint
      expect(aiMocks.generateWithRotation).toHaveBeenCalledTimes(1);
      const finalRows = res.stepResultData as PlanOperativoRow[];
      expect(finalRows).toHaveLength(12);
      // Bloque 1 mantuvo CAD-A1 y Bloque 2 se desambiguó a CAD-A2
      expect(finalRows.some((r) => r.chainId === 'CAD-A1')).toBe(true);
      expect(finalRows.some((r) => r.chainId === 'CAD-A2')).toBe(true);
    });

    it('ignora tokens centinela ("aislado", "independiente", "N/A") en chainId para Zod, postprocesador y auditoría C24', () => {
      const parsedAislado = PlanOperativoRowSchema.parse({
        phase: 'Fase 1',
        week: 'Semana 3',
        uac: 'Educación para la Salud',
        activity: 'Diseña cartel diagnóstico de nutrición comunitaria en el plantel.',
        progression: 'Propósito Formativo 1: Identifica factores de salud.',
        strategy: 'ApS',
        responsibles: 'Estudiantes 3°',
        evaluationInstrument: 'Lista de cotejo',
        chainId: 'aislado',
        isolationJustification: 'Actividad disciplinar independiente centrada en hábitos saludables.',
      });
      expect(parsedAislado.chainId).toBeUndefined();

      const odd3 = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1).slice(0, 4);
      const rowsWithSentinels: PlanOperativoRow[] = [
        {
          phase: 'Fase 1',
          week: 'Semana 2',
          uac: odd3[0]!.uacName,
          semester: odd3[0]!.semester,
          activity: `Aplica encuestas diagnósticas desde ${odd3[0]!.uacName}.`,
          progression: 'Propósito Formativo 1: Indaga.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: 'Inicio de cadena',
          input: 'Guía comunitaria',
          deliverable: 'Encuesta tabulada de percepción local',
          toUac: odd3[1]!.uacName,
        },
        {
          phase: 'Fase 2',
          week: 'Semana 4',
          uac: odd3[1]!.uacName,
          semester: odd3[1]!.semester,
          activity: `Elabora gráficas de encuesta tabulada de percepción local en ${odd3[1]!.uacName}.`,
          progression: 'Propósito Formativo 2: Analiza.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: odd3[0]!.uacName,
          input: 'Encuesta tabulada de percepción local',
          deliverable: 'Tablero gráfico estadístico de hábitos',
          toUac: odd3[2]!.uacName,
        },
        {
          phase: 'Fase 3',
          week: 'Semana 6',
          uac: odd3[2]!.uacName,
          semester: odd3[2]!.semester,
          activity: `Redacta dictamen con tablero gráfico estadístico de hábitos en ${odd3[2]!.uacName}.`,
          progression: 'Propósito Formativo 3: Valida.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: odd3[1]!.uacName,
          input: 'Tablero gráfico estadístico de hábitos',
          deliverable: 'Dictamen técnico comunitario',
          toUac: 'Cierre de cadena',
        },
        {
          phase: 'Fase 2',
          week: 'Semana 8',
          uac: odd3[3]!.uacName,
          semester: odd3[3]!.semester,
          activity: `Desarrolla práctica autónoma de laboratorio digital en ${odd3[3]!.uacName}.`,
          progression: 'Propósito Formativo 2: Experimenta.',
          strategy: 'ApS',
          responsibles: 'Docente',
          evaluationInstrument: 'Lista de cotejo',
          chainId: 'independiente',
          isolationJustification: 'Práctica técnica autónoma de fortalecimiento disciplinar.',
        },
      ];

      const sanitized = sanitizePaecOperationalPlan(rowsWithSentinels, odd3, { parity: 1 });
      const isolatedRow = sanitized.rows.find((r) => r.uac === odd3[3]!.uacName);
      expect(isolatedRow?.chainId).toBeUndefined();

      const chainAudit = analyzePaecTransversalChains({ planA: sanitized.rows });
      expect(chainAudit.validChains3PlusCount).toBe(1);
      expect(chainAudit.brokenChainsCount).toBe(0);
      expect(chainAudit.justifiedIsolatedCount).toBe(1);
    });

    it('auto-repara un bloque con ruptura puntual de grafo en el reintento interno del mismo Paso 6', async () => {
      const odd4 = REAL_SCHOOL_36_UACS.filter((u) => u.semester % 2 === 1).slice(0, 4);
      const mapeo4 = buildMapeoFor36Uacs(odd4);
      const detalle4 = buildDetalleFor36Uacs(odd4);

      // Intento 1: toUac asimétrico roto (A declara toUac=C, pero B declara fromUac=A -> idéntico al fallo real CAD-A6)
      const brokenAttempt: PlanOperativoRow[] = [
        {
          phase: 'Fase 1',
          week: 'Semana 2',
          uac: odd4[0]!.uacName,
          semester: odd4[0]!.semester,
          activity: `Aplica encuestas desde ${odd4[0]!.uacName}.`,
          progression: 'Propósito Formativo 1: Indaga.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: 'Inicio de cadena',
          input: 'Guía diagnóstica',
          deliverable: 'Encuestas codificadas locales',
          toUac: odd4[2]!.uacName, // salto erróneo a [2] en lugar de [1]
        },
        {
          phase: 'Fase 2',
          week: 'Semana 4',
          uac: odd4[1]!.uacName,
          semester: odd4[1]!.semester,
          activity: `Tabula encuestas codificadas locales en ${odd4[1]!.uacName}.`,
          progression: 'Propósito Formativo 2: Modela.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: odd4[0]!.uacName,
          input: 'Encuestas codificadas locales',
          deliverable: 'Gráficas de frecuencia',
          toUac: odd4[2]!.uacName,
        },
        {
          phase: 'Fase 3',
          week: 'Semana 7',
          uac: odd4[2]!.uacName,
          semester: odd4[2]!.semester,
          activity: `Formula dictamen con gráficas de frecuencia en ${odd4[2]!.uacName}.`,
          progression: 'Propósito Formativo 3: Valida.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-A1',
          fromUac: odd4[1]!.uacName,
          input: 'Gráficas de frecuencia',
          deliverable: 'Dictamen técnico',
          toUac: 'Cierre de cadena',
        },
        {
          phase: 'Fase 3',
          week: 'Semana 16',
          uac: odd4[3]!.uacName,
          semester: odd4[3]!.semester,
          activity: `Cierre y transferencia de resultados en ${odd4[3]!.uacName}.`,
          progression: 'Propósito Formativo 4: Comunica.',
          strategy: 'ApS',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
        },
      ];

      // Intento 2: responde ya reparado tras recibir la corrección en el prompt
      const repairedAttempt: PlanOperativoRow[] = [
        { ...brokenAttempt[0]!, toUac: odd4[1]!.uacName },
        ...brokenAttempt.slice(1),
      ];

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});
      dbMocks.updatePaecProjectStep.mockResolvedValue({});

      aiMocks.generateWithRotation
        .mockResolvedValueOnce(JSON.stringify(brokenAttempt))
        .mockResolvedValueOnce(JSON.stringify(repairedAttempt));

      const res = await handlePaecSteps6To7({
        id: 'paec-self-repair-test',
        step: 6,
        teacherId: 'teacher-36',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          status: 'draft',
          fase2_mapeo: mapeo4,
          fase2_cronograma: SAMPLE_CRONOGRAMA,
          fase2_detalle_curricular: detalle4,
          school_context: { uniqueUacsList: odd4 },
          cycle_type: 'A',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeUndefined();
      expect(aiMocks.generateWithRotation).toHaveBeenCalledTimes(2);
      // Confirmar que el segundo prompt incluyó el feedback correctivo exacto
      const secondPrompt = aiMocks.generateWithRotation.mock.calls[1]?.[1] as string;
      expect(secondPrompt).toContain('CORRECCIÓN OBLIGATORIA RESPECTO A TU INTENTO ANTERIOR');
    });

    it('preserva UACs II de Semestre B frente a homónimas sin numeral de Semestre 5 y separa UAC repetida en 4° y 6° al anclar chunks en Paso 7', async () => {
      // Caso real d4e09578:
      // 1) "La Energía en los Procesos de la Vida Diaria" (5°) vs "La Energía en los Procesos de la Vida Diaria II" (6°)
      // 2) "Taller de Habilidades del Pensamiento" (5°) vs "Taller de Habilidades del Pensamiento II" (6°)
      // 3) "Educación Integral en Sexualidad y Género" presente tanto en 4° (Chunk 1) como en 6° (Chunk 2)
      const fullMapeo: Array<MapeoRow & { component: UniqueUacItem['component'] }> = [
        { semester: 5, uacName: 'La Energía en los Procesos de la Vida Diaria', component: 'fundamental', topic: 'Energía 5', linking: 'L5A' },
        { semester: 5, uacName: 'Taller de Habilidades del Pensamiento', component: 'fundamental', topic: 'Pensamiento 5', linking: 'L5B' },
        // 10 UACs pares -> partitionBalancedPaecChunks(10, 8, 6) genera 2 bloques exactos de 5 y 5 UACs
        { semester: 2, uacName: 'Lenguaje y Comunicación II', component: 'fundamental', topic: 'LC2', linking: 'LLC2' },
        { semester: 2, uacName: 'Pensamiento Matemático II', component: 'fundamental', topic: 'PM2', linking: 'LPM2' },
        { semester: 4, uacName: 'Educación Integral en Sexualidad y Género', component: 'socioemocional', topic: 'EISG 4', linking: 'LEISG4' },
        { semester: 4, uacName: 'Humanidades IV', component: 'fundamental', topic: 'H4', linking: 'LH4' },
        { semester: 4, uacName: 'Inglés IV', component: 'fundamental', topic: 'I4', linking: 'LI4' },
        // Bloque 2 (6°) incluye las 3 UACs afectadas cuando el LLM omite `semester`
        { semester: 6, uacName: 'Educación Integral en Sexualidad y Género', component: 'socioemocional', topic: 'EISG 6', linking: 'LEISG6' },
        { semester: 6, uacName: 'La Energía en los Procesos de la Vida Diaria II', component: 'fundamental', topic: 'Energía 6', linking: 'LEVD2' },
        { semester: 6, uacName: 'Taller de Habilidades del Pensamiento II', component: 'fundamental', topic: 'Pensamiento 6', linking: 'LTHP2' },
        { semester: 6, uacName: 'Pensamiento Filosófico II', component: 'ffe', topic: 'PF2', linking: 'LPF2' },
        { semester: 6, uacName: 'Temas Selectos de Biología', component: 'ffe', topic: 'TSB6', linking: 'LTSB6' },
      ];
      const evenUacs: UniqueUacItem[] = fullMapeo
        .filter((m) => m.semester % 2 === 0)
        .map((m) => ({ uacName: m.uacName, semester: m.semester, component: m.component }));
      const detalle = fullMapeo.map((m) => ({
        semester: m.semester,
        uacName: m.uacName,
        progressionsOrPurposes: m.semester >= 5 ? 'Progresión 1: Analiza.' : 'Propósito Formativo 1: Identifica.',
        projectPhases: 'Fase 4 a Fase 6',
        curricularJustification: 'Vinculación curricular.',
      }));

      // Verifica postprocesador directo sin `row.semester` en UACs II (NO debe descartarlas por paridad 5)
      const directSanitized = sanitizePaecOperationalPlan(
        [
          {
            phase: 'Fase 5',
            week: 'Semana 7',
            uac: 'La Energía en los Procesos de la Vida Diaria II',
            activity: 'Mide eficiencia térmica solar en prototipo comunitario.',
            progression: 'Progresión 2: Calcula balance energético.',
            strategy: 'STEAM',
            responsibles: 'Estudiantes 6°',
            evaluationInstrument: 'Rúbrica técnica',
          },
          {
            phase: 'Fase 5',
            week: 'Semana 9',
            uac: 'Taller de Habilidades del Pensamiento II',
            activity: 'Evalúa premisas lógicas de las propuestas comunitarias.',
            progression: 'Progresión 1: Argumenta racionalmente.',
            strategy: 'ABP',
            responsibles: 'Estudiantes 6°',
            evaluationInstrument: 'Lista de cotejo',
          },
        ],
        fullMapeo.map((m) => ({ uacName: m.uacName, semester: m.semester, component: m.component })),
        { parity: 0, cicloEscolar: '2026-2027' }
      );
      expect(directSanitized.droppedParityCount).toBe(0);
      expect(directSanitized.rows.map((r) => r.semester)).toEqual([6, 6]);

      // Simula ambos bloques de Paso 7 devolviendo filas SIN `semester` explícito
      const block1Rows: PlanOperativoRow[] = [
        {
          phase: 'Fase 4',
          week: 'Semana 2',
          uac: 'Lenguaje y Comunicación II',
          activity: 'Redacta cuestionario diagnóstico comunitario de seguimiento en Fase 4.',
          progression: 'Propósito Formativo 2: Estructura textos.',
          strategy: 'ApS',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-B1',
          fromUac: 'Inicio de cadena',
          input: 'Manual técnico de transferencia',
          deliverable: 'Cuestionario comunitario validado',
          toUac: 'Pensamiento Matemático II',
        },
        {
          phase: 'Fase 4',
          week: 'Semana 4',
          uac: 'Pensamiento Matemático II',
          activity: 'Modela frecuencias con el cuestionario comunitario validado en clase.',
          progression: 'Propósito Formativo 2: Analiza proporciones.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-B1',
          fromUac: 'Lenguaje y Comunicación II',
          input: 'Cuestionario comunitario validado',
          deliverable: 'Tablero estadístico territorial',
          toUac: 'Humanidades IV',
        },
        {
          phase: 'Fase 5',
          week: 'Semana 6',
          uac: 'Humanidades IV',
          activity: 'Elabora manifiesto ético usando el tablero estadístico territorial.',
          progression: 'Propósito Formativo 3: Reflexiona éticamente.',
          strategy: 'Estudio de Caso',
          responsibles: 'Docente',
          evaluationInstrument: 'Escala estimativa',
          chainId: 'CAD-B1',
          fromUac: 'Pensamiento Matemático II',
          input: 'Tablero estadístico territorial',
          deliverable: 'Manifiesto comunitario ético',
          toUac: 'Feria Comunitaria',
        },
        {
          phase: 'Fase 5',
          week: 'Semana 8',
          uac: 'Educación Integral en Sexualidad y Género',
          activity: 'Facilita círculo formativo de autocuidado y respeto en 4° semestre.',
          progression: 'Propósito Formativo 2: Construye vínculos sanos.',
          strategy: 'ApS',
          responsibles: 'Docente',
          evaluationInstrument: 'Guía de observación',
          isolationJustification: 'Taller autónomo de formación socioemocional para grupo de 4° semestre.',
        },
        {
          phase: 'Fase 6',
          week: 'Semana 16',
          uac: 'Inglés IV',
          activity: 'Presenta carteles bilingües de cierre en la Feria Comunitaria escolar.',
          progression: 'Propósito Formativo 4: Comunica resultados.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Portafolio',
        },
      ];

      const block2Rows: PlanOperativoRow[] = [
        {
          phase: 'Fase 4',
          week: 'Semana 3',
          uac: 'La Energía en los Procesos de la Vida Diaria II',
          activity: 'Audita sistemas solares comunitarios y mide eficiencia térmica real.',
          progression: 'Progresión 2: Evalúa eficiencia energética.',
          strategy: 'STEAM',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-B2',
          fromUac: 'Inicio de cadena',
          input: 'Registros técnicos base',
          deliverable: 'Diagnóstico energético de prototipos',
          toUac: 'Taller de Habilidades del Pensamiento II',
        },
        {
          phase: 'Fase 5',
          week: 'Semana 7',
          uac: 'Taller de Habilidades del Pensamiento II',
          activity: 'Evalúa viabilidad lógica del diagnóstico energético de prototipos.',
          progression: 'Progresión 1: Fundamenta decisiones.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Lista de cotejo',
          chainId: 'CAD-B2',
          fromUac: 'La Energía en los Procesos de la Vida Diaria II',
          input: 'Diagnóstico energético de prototipos',
          deliverable: 'Dictamen lógico de viabilidad',
          toUac: 'Educación Integral en Sexualidad y Género',
        },
        {
          phase: 'Fase 6',
          week: 'Semana 11',
          uac: 'Educación Integral en Sexualidad y Género',
          activity: 'Integra el dictamen lógico de viabilidad en mesas juveniles de 6° semestre.',
          progression: 'Progresión 1: Ejerce ciudadanía responsable.',
          strategy: 'ApS',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          chainId: 'CAD-B2',
          fromUac: 'Taller de Habilidades del Pensamiento II',
          input: 'Dictamen lógico de viabilidad',
          deliverable: 'Acuerdos juveniles de convivencia',
          toUac: 'Feria Comunitaria',
        },
        {
          phase: 'Fase 5',
          week: 'Semana 13',
          uac: 'Pensamiento Filosófico II',
          activity: 'Sistematiza ensayo reflexivo sobre bienestar colectivo con estudiantes.',
          progression: 'Progresión 2: Analiza saberes comunitarios.',
          strategy: 'Estudio de Caso',
          responsibles: 'Docente',
          evaluationInstrument: 'Rúbrica',
          isolationJustification: 'Secuencia filosófica independiente centrada en argumentación reflexiva.',
        },
        {
          phase: 'Fase 6',
          week: 'Semana 16',
          uac: 'Temas Selectos de Biología',
          activity: 'Expone hallazgos ambientales finales en la Feria Escolar Comunitaria.',
          progression: 'Progresión 3: Divulga conclusiones.',
          strategy: 'ABP',
          responsibles: 'Docente',
          evaluationInstrument: 'Lista de cotejo',
        },
      ];

      dbMocks.getProgramsCatalogForPaec.mockResolvedValue([]);
      dbMocks.markPaecProjectIncomplete.mockResolvedValue({});
      dbMocks.updatePaecProjectStep.mockResolvedValue({});
      aiMocks.generateWithRotation
        .mockResolvedValueOnce(JSON.stringify(block1Rows))
        .mockResolvedValueOnce(JSON.stringify(block2Rows));

      const res = await handlePaecSteps6To7({
        id: 'paec-step7-suffix-and-repeat-uac-test',
        step: 7,
        teacherId: 'teacher-39',
        stepSystemPrompt: 'SYS',
        libraryContext: null,
        project: {
          status: 'draft',
          fase2_mapeo: fullMapeo,
          fase2_cronograma: SAMPLE_CRONOGRAMA,
          fase2_detalle_curricular: detalle,
          school_context: { uniqueUacsList: evenUacs },
          cycle_type: 'annual',
          ciclo_escolar: '2026-2027',
        } as unknown as Parameters<typeof handlePaecSteps6To7>[0]['project'],
      });

      expect(res.errorResponse).toBeUndefined();
      const savedRows = res.stepResultData as PlanOperativoRow[];
      expect(savedRows).toHaveLength(10);

      // Ambas instancias de Educación Integral deben conservar sus respectivos semestres (4° y 6°)
      const eisgRows = savedRows.filter((r) => r.uac === 'Educación Integral en Sexualidad y Género');
      expect(eisgRows.map((r) => r.semester).sort((a, b) => Number(a) - Number(b))).toEqual([4, 6]);
      expect(eisgRows.map((r) => r.uacId)).toEqual(
        expect.arrayContaining([
          buildStableUacId(4, 'Educación Integral en Sexualidad y Género', 'socioemocional'),
          buildStableUacId(6, 'Educación Integral en Sexualidad y Género', 'socioemocional'),
        ])
      );

      // Cobertura 10/10 en Semestre B y 2 cadenas válidas >= 3 UACs
      const ledger = buildPaecUacCoverageLedger({
        activeUacs: evenUacs,
        mapeo: fullMapeo,
        planB: savedRows,
        cycleType: 'B',
      });
      expect(ledger.missingFromPlanB).toHaveLength(0);
      expect(ledger.coveredInPlanB).toBe(10);

      const chainAudit = analyzePaecTransversalChains({ planB: savedRows });
      expect(chainAudit.validChains3PlusCount).toBe(2);
      expect(chainAudit.brokenChainsCount).toBe(0);
    });

    it('prepareAndAuditPaecExport limpia Propósito 0 -> Propósito Formativo:, detecta UACs laborales sin component explícito, balancea huecos semanales 1..3 y permite generar DOCX/PDF', async () => {
      // 1. Verificar normalización directa y supresión de índice nulo "0"
      expect(
        distillPaecProgression('Propósito 0: Genera manifestaciones artísticas variadas.', {
          semester: 2,
          component: 'fundamental',
          cicloEscolar: '2026-2027',
        })
      ).toMatch(/^Propósito Formativo: Genera manifestaciones/);

      // 2. Proyecto completo cuyo Sem B cubre semanas 4..16 (faltan 1, 2, 3), con filas excedentes independientes
      const baseProject = buildFull36UacProject();
      const semBRowsShifted: PlanOperativoRow[] = (baseProject.fase3PlanOperativoB || []).map((row) => {
        const wNum = Number(String(row.week || '').match(/\d+/)?.[0] || 0);
        // Empujar semanas 1, 2, 3 a Semana 5, 6, 8 manteniendo filas encadenadas intactas en orden >= 4
        const shiftedW = wNum >= 1 && wNum <= 3 ? (row.chainId ? wNum + 3 : wNum + 4) : wNum;
        return {
          ...row,
          week: `Semana ${shiftedW}`,
          progression:
            row.semester && row.semester <= 4
              ? 'Propósito 0: Analiza el fenómeno comunitario con fundamento.'
              : row.progression,
        };
      });

      const mapeoSinComponent: MapeoRow[] = [
        ...(baseProject.fase2Mapeo || []).map((m) => ({ ...m, component: undefined })),
        {
          semester: 2,
          uacName: 'Conserva frutas, verduras y legumbres a través de métodos tradicionales',
          topic: 'Conservación',
          linking: 'Vínculo laboral',
        },
      ];
      semBRowsShifted.push({
        phase: 'Fase 5',
        week: 'Semana 8',
        uac: 'Conserva frutas, verduras y legumbres a través de métodos tradicionales',
        semester: 2,
        activity: 'Prepara conservas artesanales higiénicas con excedentes de huertos comunitarios.',
        progression: 'Actividad Clave 1: Dispone normas de seguridad e higiene.',
        strategy: 'ABP',
        responsibles: 'Docente',
        evaluationInstrument: 'Lista de cotejo',
        isolationJustification: 'Módulo laboral autónomo enfocado en manufactura de alimentos.',
      });

      const projectToExport: PaecProject = {
        ...baseProject,
        fase2Mapeo: mapeoSinComponent,
        fase3PlanOperativoB: semBRowsShifted,
        fase2PlanOperativo: {
          semestreA: baseProject.fase3PlanOperativoA || [],
          semestreB: semBRowsShifted,
        },
      };

      const gate = prepareAndAuditPaecExport(projectToExport, '2026-2027');
      expect(gate.ok).toBe(true);
      expect(gate.hardFails).toEqual([]);
      expect(
        gate.warns.some((w) => w.includes('se esperaba "Propósito Formativo"') && w.includes('[Sem B]'))
      ).toBe(false);

      // Confirmar que Semana 1..16 quedan 100% cubiertas tras el balanceo y cadenas siguen intactas
      const exportB = gate.projectForExport.fase3PlanOperativoB || [];
      const coveredWeeksB = new Set(exportB.map((r) => Number(String(r.week).match(/\d+/)?.[0] || 0)));
      for (let w = 1; w <= 16; w++) {
        expect(coveredWeeksB.has(w)).toBe(true);
      }
      expect(analyzePaecTransversalChains({ planB: exportB }).brokenChainsCount).toBe(0);

      // Verificar generación real de buffers DOCX y PDF
      const [docxBuf, pdfBuf] = await Promise.all([
        generatePaecDocx(gate.projectForExport, 'Docente Prueba'),
        generatePaecPDF(gate.projectForExport, 'Docente Prueba'),
      ]);
      expect(docxBuf.subarray(0, 2).toString('utf8')).toBe('PK');
      expect(pdfBuf.subarray(0, 4).toString('utf8')).toBe('%PDF');

      // 3. Proyecto genuinamente incompleto (< 12 semanas) DEBE seguir bloqueado
      const brokenFewWeeks: PaecProject = {
        ...baseProject,
        fase3PlanOperativoB: (baseProject.fase3PlanOperativoB || []).map((r, i) => ({
          ...r,
          week: `Semana ${(i % 4) + 1}`,
        })),
      };
      const blockedGate = prepareAndAuditPaecExport(brokenFewWeeks, '2026-2027');
      expect(blockedGate.ok).toBe(false);
      expect(blockedGate.hardFails.some((f) => f.includes('semanas sin actividad'))).toBe(true);
    }, 30000);
  });
});
