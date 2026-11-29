import type {
  CycleType,
  PaecProject,
  PaecAuditCriterion,
  PaecQualityAudit,
  Fase1Diagnostico,
  Fase2Justificacion,
  MapeoRow,
  CronogramaRow,
  DetalleCurricularRow,
  PlanOperativoRow,
  PaecImplementacion,
  AnexosData,
  PaecGobernanza,
  PaecInformeSupervision,
  PlanOperativoData,
  SchoolContext,
  UniqueUacItem,
} from '@/types/paec';
import {
  evaluateCriterio1,
  evaluateCriterio2,
  evaluateCriterio3,
  evaluateCriterio4,
  evaluateCriterio5,
  evaluateCriterio6,
  evaluateCriterio7,
  evaluateCriterio8,
  evaluateCriterio9,
  evaluateCriterio10,
} from './criteria-1-10';
import {
  evaluateCriterio11,
  evaluateCriterio12,
  evaluateCriterio13,
  evaluateCriterio14,
  evaluateCriterio15,
  evaluateCriterio16,
  evaluateCriterio17,
  evaluateCriterio18,
  evaluateCriterio24Transversality,
} from './criteria-11-18';
import {
  evaluateCriterio19,
  evaluateCriterio20,
  evaluateCriterio21,
  evaluateCriterio22,
  evaluateCriterio23,
} from './criteria-19-23';
import { isLikelyLaboralUac } from '@/lib/paec/plan-operativo-postprocessor';
import {
  analyzePaecTransversalChains,
  buildPaecUacCoverageLedger,
  countRawPaecProgressions,
  extractActiveUacsFromSchoolContext,
  type PaecTransversalityAudit,
  type PaecUacCoverageLedger,
} from '@/lib/paec/transversality-and-coverage';
import type { PaecUacCatalogMeta } from '@/lib/qa/paec-pmc-semantic-qa';
import { SCHOOL_YEAR } from '@/lib/config';

/** Fecha de entrada en vigor de la norma PAEC P1 (cadenas transversales explícitas >= 3 UACs). */
export const PAEC_P1_ENFORCEMENT_DATE = new Date('2026-11-28T00:00:00Z');

function toAuditCoverageLedgerSummary(
  ledger: PaecUacCoverageLedger
): NonNullable<PaecQualityAudit['coverageLedger']> {
  return {
    totalActiveUacs: ledger.totalActiveUacs,
    coveredInMapeo: ledger.coveredInMapeo,
    coveredInDetalle: ledger.coveredInDetalle,
    coveredInPlanA: ledger.coveredInPlanA,
    coveredInPlanB: ledger.coveredInPlanB,
    coveragePctMapeo: ledger.coveragePctMapeo,
    coveragePctDetalle: ledger.coveragePctDetalle,
    coveragePctPlan: ledger.coveragePctPlan,
    isCompleteCoverage: ledger.isCompleteCoverage,
    missingFromMapeo: ledger.missingFromMapeo.map((m) => `${m.uacName} (${m.semester}°)`),
    missingFromDetalle: ledger.missingFromDetalle.map((m) => `${m.uacName} (${m.semester}°)`),
    missingFromPlanA: ledger.missingFromPlanA.map((m) => `${m.uacName} (${m.semester}°)`),
    missingFromPlanB: ledger.missingFromPlanB.map((m) => `${m.uacName} (${m.semester}°)`),
  };
}

function normalizeCycleType(raw: unknown): CycleType {
  return raw === 'A' || raw === 'B' || raw === 'annual' ? raw : 'annual';
}

function parseProjectDate(val: unknown): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Regla dura de dictamen global/paso (PAEC P0.4/P1.5):
 * - Si C8 (cobertura exacta por UAC) o C24 (cadenas transversales) están en `fail`,
 *   el estatus JAMÁS puede ser `aprobado_excelente` ni `aprobado` -> baja a `requiere_ajustes`.
 * - Si C8 o C24 están en `warning` (p. ej. modo legacy histórico o cadenas parciales),
 *   el estatus se topa como máximo en `aprobado` (nunca `aprobado_excelente`).
 */
function resolveEstatusWithCriticalGates(
  score: number,
  criterios: PaecAuditCriterion[]
): {
  estatus: 'aprobado_excelente' | 'aprobado' | 'requiere_ajustes';
  criticalGateBlocks: string[];
} {
  let estatus: 'aprobado_excelente' | 'aprobado' | 'requiere_ajustes' = 'requiere_ajustes';
  if (score >= 85) estatus = 'aprobado_excelente';
  else if (score >= 70) estatus = 'aprobado';

  const criticalGateBlocks: string[] = [];
  const criticalIds = [8, 24];
  for (const cid of criticalIds) {
    const crit = criterios.find((c) => c.id === cid);
    if (!crit) continue;
    if (crit.status === 'fail') {
      estatus = 'requiere_ajustes';
      criticalGateBlocks.push(`C${cid} (${crit.name}) en FAIL: bloquea dictamen aprobatorio.`);
    } else if (crit.status === 'warning' && estatus === 'aprobado_excelente') {
      estatus = 'aprobado';
      criticalGateBlocks.push(`C${cid} (${crit.name}) con observación: impide dictamen aprobado_excelente.`);
    }
  }

  return { estatus, criticalGateBlocks };
}

function resolveLegacyPreP1Mode(
  project: PaecProjectInput,
  transversalityAudit: PaecTransversalityAudit,
  effectivePlanA: PlanOperativoRow[],
  effectivePlanB: PlanOperativoRow[],
  options?: { legacyMode?: boolean; enforceModernC24?: boolean }
): PaecQualityAudit['legacyMode'] | undefined {
  if (options?.enforceModernC24) return undefined;
  if (transversalityAudit.hasStructuredFields) return undefined;

  const hasExistingPlans = effectivePlanA.length > 0 || effectivePlanB.length > 0;
  if (!hasExistingPlans) return undefined;

  const rawProgressionsCount = countRawPaecProgressions([...effectivePlanA, ...effectivePlanB]);
  const createdAt = parseProjectDate(project.createdAt ?? project.created_at);
  const currentStep = Number(project.currentStep ?? project.current_step ?? 0);
  const isClosedHistorical =
    (project.status === 'completed' || currentStep >= 7) &&
    createdAt !== null &&
    createdAt.getTime() < PAEC_P1_ENFORCEMENT_DATE.getTime();

  if (options?.legacyMode === true || isClosedHistorical) {
    const dateLabel = createdAt ? createdAt.toISOString().slice(0, 10) : 'histórico';
    return {
      isLegacyPreP1: true,
      reason: `Proyecto cerrado anterior a la entrada en vigor de PAEC P1 (${dateLabel} < 2026-11-28): C24 no evaluable sin cadenas estructuradas.`,
      reconstructionRecommended: true,
      rawProgressionsCount,
    };
  }
  return undefined;
}

function buildUacCatalogFromMapeo(mapeo?: MapeoRow[] | null): PaecUacCatalogMeta[] {
  if (!Array.isArray(mapeo) || mapeo.length === 0) return [];
  return mapeo
    .filter((m) => m && typeof m.uacName === 'string' && m.uacName.trim().length > 0)
    .map((m) => ({
      uacName: m.uacName,
      semester: Number(m.semester) || 0,
      component: m.component || (isLikelyLaboralUac(m.uacName) ? 'competencias_laborales' : 'fundamental'),
    }));
}

export interface ValidatePaecStepContext {
  mapeo?: MapeoRow[] | null;
  cicloEscolar?: string;
  activeUacs?: UniqueUacItem[];
  cycleType?: CycleType;
}

export function validatePaecStepResult(
  step: number,
  data: unknown,
  context?: ValidatePaecStepContext
): PaecQualityAudit {
  const criterios: PaecAuditCriterion[] = [];
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  const uacCatalog = buildUacCatalogFromMapeo(context?.mapeo);
  const activeUacs = context?.activeUacs || [];
  const cycleType: CycleType = normalizeCycleType(context?.cycleType);
  let rawCoverageLedger: PaecUacCoverageLedger | undefined;
  let transversalityAudit: PaecQualityAudit['transversalityAudit'];

  switch (step) {
    case 1: {
      const fase1 = data as Fase1Diagnostico;
      criterios.push(evaluateCriterio1(fase1));
      criterios.push(evaluateCriterio2(fase1));
      criterios.push(evaluateCriterio3(fase1));
      criterios.push(evaluateCriterio4(fase1));
      break;
    }

    case 2: {
      const fase2 = data as Fase2Justificacion;
      criterios.push(evaluateCriterio5(fase2));
      criterios.push(evaluateCriterio6(fase2));
      criterios.push(evaluateCriterio7(fase2));
      break;
    }

    case 3: {
      const mapeo = (Array.isArray(data) ? data : (record?.mapeo as MapeoRow[] | undefined) || []) as MapeoRow[];
      if (activeUacs.length > 0) {
        rawCoverageLedger = buildPaecUacCoverageLedger({
          activeUacs,
          mapeo,
          cycleType,
        });
      }
      criterios.push(evaluateCriterio8(mapeo, rawCoverageLedger, { verifyOperationalPlan: false }));
      criterios.push(evaluateCriterio9(mapeo));
      criterios.push(evaluateCriterio10(mapeo));
      break;
    }

    case 4: {
      const cronograma = (Array.isArray(data) ? data : (record?.cronograma as CronogramaRow[] | undefined) || []) as CronogramaRow[];
      criterios.push(evaluateCriterio11(cronograma));
      criterios.push(evaluateCriterio12(cronograma));
      break;
    }

    case 5: {
      const detalle = (Array.isArray(data) ? data : (record?.detalleCurricular as DetalleCurricularRow[] | undefined) || []) as DetalleCurricularRow[];
      if (activeUacs.length > 0) {
        rawCoverageLedger = buildPaecUacCoverageLedger({
          activeUacs,
          mapeo: context?.mapeo,
          detalleCurricular: detalle,
          cycleType,
        });
      }
      criterios.push(evaluateCriterio13(detalle));
      criterios.push(evaluateCriterio14(detalle));
      break;
    }

    case 6: {
      const rowsA = (Array.isArray(data) ? data : (record?.semestreA as PlanOperativoRow[] | undefined) || []) as PlanOperativoRow[];
      criterios.push(evaluateCriterio15(rowsA, null, uacCatalog, context?.cicloEscolar));
      criterios.push(evaluateCriterio17(rowsA, null, null, 6));
      criterios.push(evaluateCriterio18(rowsA, null));
      const chainAuditA = analyzePaecTransversalChains({ planA: rowsA });
      if (chainAuditA.hasStructuredFields || activeUacs.length > 0) {
        transversalityAudit = chainAuditA;
        criterios.push(evaluateCriterio24Transversality(rowsA, null, null, 'A'));
      }
      break;
    }

    case 7: {
      const rowsB = (Array.isArray(data) ? data : (record?.semestreB as PlanOperativoRow[] | undefined) || []) as PlanOperativoRow[];
      criterios.push(evaluateCriterio16(rowsB, null, uacCatalog, context?.cicloEscolar));
      criterios.push(evaluateCriterio17(null, rowsB, null, 7));
      criterios.push(evaluateCriterio18(null, rowsB));
      const chainAuditB = analyzePaecTransversalChains({ planB: rowsB });
      if (chainAuditB.hasStructuredFields || activeUacs.length > 0) {
        transversalityAudit = chainAuditB;
        criterios.push(evaluateCriterio24Transversality(null, rowsB, null, 'B'));
      }
      break;
    }

    case 8: {
      const impl = data as PaecImplementacion;
      const anexos = ((record?.anexos as AnexosData | undefined) || (data as AnexosData));
      criterios.push(evaluateCriterio19(impl, anexos));
      criterios.push(evaluateCriterio20(anexos));
      break;
    }

    case 9: {
      const gob = ((record?.gobernanza as PaecGobernanza | undefined) || (data as PaecGobernanza));
      const inf = ((record?.informeSupervision as PaecInformeSupervision | undefined) || (data as PaecInformeSupervision));
      criterios.push(evaluateCriterio21(gob));
      criterios.push(evaluateCriterio22(inf));
      criterios.push(evaluateCriterio23(inf));
      break;
    }

    default:
      break;
  }

  const maxPoints = criterios.length * 4;
  const rawScore = criterios.reduce((sum, c) => sum + c.score, 0);
  const score = maxPoints > 0 ? Math.round((rawScore / maxPoints) * 100) : 0;

  const passedCount = criterios.filter(c => c.status === 'pass').length;
  const warningCount = criterios.filter(c => c.status === 'warning').length;
  const failedCount = criterios.filter(c => c.status === 'fail').length;

  const { estatus, criticalGateBlocks } = resolveEstatusWithCriticalGates(score, criterios);

  return {
    score,
    globalScore: score,
    criterios,
    estatus,
    criteria: criterios,
    totalScore: rawScore,
    percentage: score,
    status: estatus,
    summary: {
      passedCount,
      warningCount,
      failedCount,
    },
    ...(rawCoverageLedger ? { coverageLedger: toAuditCoverageLedgerSummary(rawCoverageLedger) } : {}),
    ...(transversalityAudit ? { transversalityAudit } : {}),
    ...(criticalGateBlocks.length > 0 ? { criticalGateBlocks } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export type PaecProjectInput = Partial<PaecProject> & {
  fase1_diagnostico?: Fase1Diagnostico | null;
  fase2_justificacion?: Fase2Justificacion | null;
  fase2_mapeo?: MapeoRow[] | null;
  fase2_cronograma?: CronogramaRow[] | null;
  fase2_detalle_curricular?: DetalleCurricularRow[] | null;
  fase3_plan_operativo_a?: PlanOperativoRow[] | null;
  fase3_plan_operativo_b?: PlanOperativoRow[] | null;
  fase2_plan_operativo?: PlanOperativoData | null;
  fase3_implementacion?: PaecImplementacion | null;
  fase2_anexos?: AnexosData | null;
  fase4_gobernanza?: PaecGobernanza | null;
  fase4_informe_supervision?: PaecInformeSupervision | null;
  school_context?: SchoolContext | null;
  cycle_type?: string | null;
  current_step?: number | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
  schoolYear?: string | null;
  ciclo_escolar?: string | null;
};

/**
 * Calcula la auditoría global completa (23 criterios base + Criterio 24 de transversalidad operativa
 * cuando el proyecto declara catálogo activo o cadenas estructuradas) sobre un proyecto PAEC.
 */
export function calculateGlobalPaecScore(
  project: PaecProjectInput,
  options?: {
    includeTransversalityCriterion?: boolean;
    legacyMode?: boolean;
    enforceModernC24?: boolean;
  }
): PaecQualityAudit {
  // Normalizar acceso a campos camelCase o snake_case
  const fase1 = project.fase1Diagnostico || project.fase1_diagnostico;
  const fase2 = project.fase2Justificacion || project.fase2_justificacion;
  const mapeo = project.fase2Mapeo || project.fase2_mapeo;
  const cronograma = project.fase2Cronograma || project.fase2_cronograma;
  const detalle = project.fase2DetalleCurricular || project.fase2_detalle_curricular;
  const planA = project.fase3PlanOperativoA || project.fase3_plan_operativo_a;
  const planB = project.fase3PlanOperativoB || project.fase3_plan_operativo_b;
  const planLegacy = project.fase2PlanOperativo || project.fase2_plan_operativo;
  const impl = project.fase3Implementacion || project.fase3_implementacion;
  const anexos = project.fase2Anexos || project.fase2_anexos || (impl as { anexos?: AnexosData } | null | undefined)?.anexos;
  const gobernanza = project.fase4Gobernanza || project.fase4_gobernanza;
  const informe = project.fase4InformeSupervision || project.fase4_informe_supervision;
  const schoolCtx = project.schoolContext || project.school_context;
  const cycleType: CycleType = normalizeCycleType(project.cycleType || project.cycle_type);

  const uacCatalog = buildUacCatalogFromMapeo(mapeo);
  const cicloEscolar = project.schoolYear || project.ciclo_escolar || SCHOOL_YEAR;

  const activeUacs = extractActiveUacsFromSchoolContext(schoolCtx, cycleType);
  const effectivePlanA = planA || planLegacy?.semestreA || [];
  const effectivePlanB = planB || planLegacy?.semestreB || [];
  const coverageLedger =
    activeUacs.length > 0
      ? buildPaecUacCoverageLedger({
          activeUacs,
          mapeo,
          detalleCurricular: detalle,
          planA: effectivePlanA,
          planB: effectivePlanB,
          cycleType,
        })
      : undefined;

  const transversalityAudit = analyzePaecTransversalChains({
    planA: effectivePlanA,
    planB: effectivePlanB,
  });
  const includeC24 = Boolean(
    transversalityAudit.hasStructuredFields ||
      activeUacs.length > 0 ||
      options?.includeTransversalityCriterion
  );
  const legacyMode = includeC24
    ? resolveLegacyPreP1Mode(project, transversalityAudit, effectivePlanA, effectivePlanB, options)
    : undefined;

  const criterios: PaecAuditCriterion[] = [
    // Dimensión 1 (1-4)
    evaluateCriterio1(fase1),
    evaluateCriterio2(fase1),
    evaluateCriterio3(fase1),
    evaluateCriterio4(fase1),

    // Dimensión 2 (5-7)
    evaluateCriterio5(fase2),
    evaluateCriterio6(fase2),
    evaluateCriterio7(fase2),

    // Dimensión 3 (8-10)
    evaluateCriterio8(mapeo, coverageLedger, { verifyDetalle: true, verifyOperationalPlan: true }),
    evaluateCriterio9(mapeo),
    evaluateCriterio10(mapeo),

    // Dimensión 4 (11-12)
    evaluateCriterio11(cronograma),
    evaluateCriterio12(cronograma),

    // Dimensión 5 (13-14)
    evaluateCriterio13(detalle),
    evaluateCriterio14(detalle),

    // Dimensión 6 (15-18 + C24 transversalidad)
    evaluateCriterio15(planA, planLegacy, uacCatalog, cicloEscolar),
    evaluateCriterio16(planB, planLegacy, uacCatalog, cicloEscolar),
    evaluateCriterio17(planA, planB, planLegacy),
    evaluateCriterio18(planA, planB, planLegacy),

    // Dimensión 7 (19-20)
    evaluateCriterio19(impl, anexos),
    evaluateCriterio20(anexos),

    // Dimensión 8 (21-23)
    evaluateCriterio21(gobernanza),
    evaluateCriterio22(informe),
    evaluateCriterio23(informe),
  ];

  if (includeC24) {
    criterios.push(
      evaluateCriterio24Transversality(planA, planB, planLegacy, cycleType, {
        isLegacyPreP1: Boolean(legacyMode?.isLegacyPreP1),
      })
    );
  }

  const totalMaxPoints = criterios.length * 4;
  const totalRawScore = criterios.reduce((acc, c) => acc + c.score, 0);
  const score = Math.round((totalRawScore / totalMaxPoints) * 100);

  const passedCount = criterios.filter(c => c.status === 'pass').length;
  const warningCount = criterios.filter(c => c.status === 'warning').length;
  const failedCount = criterios.filter(c => c.status === 'fail').length;

  const { estatus, criticalGateBlocks } = resolveEstatusWithCriticalGates(score, criterios);

  return {
    score,
    globalScore: score,
    criterios,
    estatus,
    criteria: criterios,
    totalScore: totalRawScore,
    percentage: score,
    status: estatus,
    summary: {
      passedCount,
      warningCount,
      failedCount,
    },
    ...(coverageLedger ? { coverageLedger: toAuditCoverageLedgerSummary(coverageLedger) } : {}),
    ...(includeC24 ? { transversalityAudit } : {}),
    ...(criticalGateBlocks.length > 0 ? { criticalGateBlocks } : {}),
    ...(legacyMode ? { legacyMode } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Formatea la auditoría en un reporte legible para Supervisión Escolar.
 * Genera un dictamen formal en formato Markdown con tabla de evaluación,
 * desglose por dimensión y sellos institucionales.
 * 
 * @param audit Resultado de la auditoría oficial
 * @returns Texto en formato Markdown con el reporte oficial
 */
export function formatAuditReport(audit: PaecQualityAudit, schoolZone?: string): string {
  const zonaNumReporte = (schoolZone ?? '').match(/\d{2,4}/)?.[0] ?? null;
  const supervisionDictamen = zonaNumReporte
    ? `SUPERVISIÓN ESCOLAR ZONA ${zonaNumReporte}`
    : 'SUPERVISIÓN ESCOLAR (ZONA NO REGISTRADA)';
  const dateStr = audit.updatedAt
    ? new Date(audit.updatedAt).toLocaleDateString('es-MX', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      })
    : new Date().toLocaleDateString('es-MX');

  const dictamenBadge =
    audit.estatus === 'aprobado_excelente'
      ? '🟢 DICTAMEN: APROBADO EXCELENTE (CUMPLIMIENTO PLENO)'
      : audit.estatus === 'aprobado'
      ? '🟡 DICTAMEN: APROBADO CON OBSERVACIONES MENORES'
      : '🔴 DICTAMEN: REQUIERE AJUSTES PREVIOS A VALIDACIÓN';

  let report = `# REPORTE OFICIAL DE AUDITORÍA DE CALIDAD PAEC-PEC 2025\n`;
  report += `**Subsecretaría de Educación Media Superior | SEMS - COSFAC**\n`;
  report += `*Fecha de Evaluación:* ${dateStr}\n\n`;

  const totalCriteria = audit.criterios.length || 23;
  const totalMaxPts = totalCriteria * 4;

  report += `---\n\n`;
  report += `### RESULTADO GLOBAL DEL PROYECTO\n\n`;
  report += `| Métrica Normativa | Valor Obtenido |\n`;
  report += `| :--- | :--- |\n`;
  report += `| **Puntaje Global Ponderado** | **${audit.score} / 100** |\n`;
  report += `| **Puntos Brutos de Rúbrica** | **${audit.totalScore ?? audit.criterios.reduce((s, c) => s + c.score, 0)} / ${totalMaxPts}** |\n`;
  report += `| **Estatus Técnico Oficial** | ${dictamenBadge} |\n`;
  report += `| **Criterios Acreditados (Pass)** | ${audit.summary?.passedCount ?? audit.criterios.filter(c => c.status === 'pass').length} de ${totalCriteria} |\n`;
  report += `| **Criterios con Observación (Warning)** | ${audit.summary?.warningCount ?? audit.criterios.filter(c => c.status === 'warning').length} de ${totalCriteria} |\n`;
  report += `| **Criterios Deficientes / Omisos (Fail)** | ${audit.summary?.failedCount ?? audit.criterios.filter(c => c.status === 'fail').length} de ${totalCriteria} |\n\n`;

  if (audit.criticalGateBlocks && audit.criticalGateBlocks.length > 0) {
    report += `> **Bloqueo / Acotamiento de Dictamen (Quality Gate P0/P1):**\n`;
    for (const block of audit.criticalGateBlocks) {
      report += `> - ${block}\n`;
    }
    report += `\n`;
  }
  if (audit.legacyMode?.isLegacyPreP1) {
    report += `> **Aviso de Proyecto Histórico (Modo Legacy Pre-P1):** ${audit.legacyMode.reason}`;
    if (audit.legacyMode.rawProgressionsCount > 0) {
      report += ` Adicionalmente se detectaron ${audit.legacyMode.rawProgressionsCount} fila(s) con progresiones crudas (>280 chars o \`Contenidos:\`); se recomienda reconstruir Pasos 6 y 7.`;
    }
    report += `\n\n`;
  }

  report += `---\n\n`;
  report += `### DESGLOSE DE EVALUACIÓN POR DIMENSIÓN Y CRITERIO\n\n`;

  // Agrupar por dimensión
  const dimensionsMap = new Map<string, PaecAuditCriterion[]>();
  for (const c of audit.criterios) {
    const list = dimensionsMap.get(c.dimension) || [];
    list.push(c);
    dimensionsMap.set(c.dimension, list);
  }

  for (const [dimName, criteriaList] of dimensionsMap.entries()) {
    const dimScore = criteriaList.reduce((s, c) => s + c.score, 0);
    const dimMax = criteriaList.length * 4;
    const dimPct = Math.round((dimScore / dimMax) * 100);

    report += `#### ${dimName} (${dimPct}% — ${dimScore}/${dimMax} pts)\n\n`;
    report += `| No. | Criterio de Rúbrica | Pts (1-4) | Estatus | Evidencia Encontrada |\n`;
    report += `| :---: | :--- | :---: | :---: | :--- |\n`;

    for (const c of criteriaList) {
      const statusIcon = c.status === 'pass' ? '✅ Pass' : c.status === 'warning' ? '⚠️ Advertencia' : '❌ Requiere';
      report += `| **C${c.id}** | ${c.name} | **${c.score}/4** | ${statusIcon} | ${c.evidenceFound} |\n`;
    }
    report += `\n`;

    // Retroalimentación detallada de criterios con observación o no conformes
    const needsAttention = criteriaList.filter(c => c.score < 4);
    if (needsAttention.length > 0) {
      report += `*Observaciones y Recomendaciones Técnicas:*\n`;
      for (const c of needsAttention) {
        report += `- **C${c.id} (${c.score}/4):** ${c.feedback}\n`;
      }
      report += `\n`;
    }
  }

  report += `---\n\n`;
  report += `### DICTAMEN TÉCNICO Y FIRMAS DE CONFORMIDAD\n\n`;
  report += `El presente reporte certifica que el Proyecto Escolar Comunitario ha sido auditado contra los 23 criterios de la Rúbrica Oficial PAEC-PEC 2025 del Marco Curricular Común de la Educación Media Superior (NEM).\n\n`;
  report += `\`\`\`\n`;
  report += `____________________________________          ____________________________________\n`;
  report += `     COORDINACIÓN PAEC DE PLANTEL                  ${supervisionDictamen.padEnd(33, ' ')}   \n`;
  report += `     Validación Colegiada Docente                   Sello y Dictamen de Aprobación \n`;
  report += `\`\`\`\n`;

  return report;
}

