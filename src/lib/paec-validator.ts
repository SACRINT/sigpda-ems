import { calculateGlobalPaecScore, DIMENSIONS } from '@/lib/paec-quality-gate';
import type { PaecProject, PaecAuditResult, PaecAuditCriterion, CronogramaRow } from '@/types/paec';

/**
 * Mapeo explícito de paridad entre el adaptador heredado (`auditPaecProject`, C1–C23)
 * y el Quality Gate canónico de producción (`paec-quality-gate.ts`, C1–C24 + P0.4/P1.5).
 */
export const PAEC_VALIDATOR_QUALITY_GATE_PARITY = [
  { legacyId: 1, qgId: 1, dimension: 'Dimensión I — Diagnóstico Comunitario (Tabla 1)' },
  { legacyId: 2, qgId: 2, dimension: 'Dimensión I — Diagnóstico Escolar (Tabla 2)' },
  { legacyId: 3, qgId: 3, dimension: 'Dimensión I — FODA Estratégico (Tabla 3)' },
  { legacyId: 4, qgId: 4, dimension: 'Dimensión I — Metodología del Problema (Tabla 4)' },
  { legacyId: 5, qgId: 5, dimension: 'Dimensión II — Introducción Situada PEC' },
  { legacyId: 6, qgId: 6, dimension: 'Dimensión II — Pilares NEM (≥ 5)' },
  { legacyId: 7, qgId: 7, dimension: 'Dimensión II — 4 Vertientes Normativas' },
  { legacyId: 8, qgId: 8, dimension: 'Dimensión III — Cobertura 100% UACs (Gate P0.4)' },
  { legacyId: 9, qgId: 9, dimension: 'Dimensión III — Nomenclatura NOM-MCCEMS' },
  { legacyId: 10, qgId: 10, dimension: 'Dimensión III — Vinculación Específica' },
  { legacyId: 11, qgId: 13, dimension: 'Dimensión V — Detalle Curricular / Progresiones (C13+C14)' },
  { legacyId: 12, qgId: 11, dimension: 'Dimensión IV — Cronograma 6 Fases y Títulos Temáticos' },
  { legacyId: 13, qgId: 12, dimension: 'Dimensión IV — Asignaturas Viga Maestra' },
  { legacyId: 14, qgId: 11, dimension: 'Dimensión IV — Cobertura Temporal Continua (Septiembre–Junio)' },
  { legacyId: 15, qgId: 15, dimension: 'Dimensión VI — Plan Operativo Semestre A' },
  { legacyId: 16, qgId: 16, dimension: 'Dimensión VI — Plan Operativo Semestre B' },
  { legacyId: 17, qgId: 17, dimension: 'Dimensión VI — Hitos de Semana 16' },
  { legacyId: 18, qgId: 18, dimension: 'Dimensión VI — Metodologías Sociocríticas Activas' },
  { legacyId: 19, qgId: 19, dimension: 'Dimensión VII — Formalización Colegiada (Carta, Minuta, Oficios)' },
  { legacyId: 20, qgId: 20, dimension: 'Dimensión VII — Portafolio de 6 Anexos Técnicos' },
  { legacyId: 21, qgId: 21, dimension: 'Dimensión VIII — Gobernanza 4 Niveles' },
  { legacyId: 22, qgId: 22, dimension: 'Dimensión VIII — Informe Final Metas vs Logros Pre/Post' },
  { legacyId: 23, qgId: 23, dimension: 'Dimensión VIII — Plan de Sostenibilidad' },
  { legacyId: 24, qgId: 24, dimension: 'Dimensión VI — Cadenas Transversales ≥ 3 UACs (Gate P1.5)' },
] as const;

function resolveCronogramaTemporalCriterion(
  cronograma: CronogramaRow[] | null | undefined,
  canonicalC11: PaecAuditCriterion | undefined
): PaecAuditCriterion {
  const rows = Array.isArray(cronograma) ? cronograma : [];
  const allText = rows
    .map((f) => `${f.phase || ''} ${f.objective || ''} ${f.macroActivities || ''}`)
    .join(' ')
    .toLowerCase();

  const hasSepOct = /septiembre|octubre|bimestre\s*1|fase\s*1|fase\s*i\b/i.test(allText);
  const hasMayJun = /mayo|junio|bimestre\s*6|fase\s*6|fase\s*vi\b/i.test(allText);
  const full6Phases = (canonicalC11?.score === 4 && rows.length === 6) || (rows.length === 6 && hasSepOct && hasMayJun);

  if (full6Phases) {
    return {
      id: 14,
      name: 'Cobertura Temporal Continua (Septiembre a Junio)',
      dimension: DIMENSIONS.DIM4,
      expectedLevel: 'Excelente (4)',
      score: 4,
      status: 'pass',
      feedback: 'Cobertura temporal continua a lo largo del ciclo escolar oficial (Septiembre a Junio).',
      evidenceFound: 'Despliegue bimestral progresivo verificado de Septiembre a Junio.',
    };
  }
  if (rows.length >= 3) {
    return {
      id: 14,
      name: 'Cobertura Temporal Continua (Septiembre a Junio)',
      dimension: DIMENSIONS.DIM4,
      expectedLevel: 'Excelente (4)',
      score: 2,
      status: 'warning',
      feedback: 'La distribución temporal no cubre la totalidad del ciclo escolar.',
      evidenceFound: `${rows.length} fases temporales parciales.`,
    };
  }
  return {
    id: 14,
    name: 'Cobertura Temporal Continua (Septiembre a Junio)',
    dimension: DIMENSIONS.DIM4,
    expectedLevel: 'Excelente (4)',
    score: 1,
    status: 'fail',
    feedback: 'El cronograma no evidencia la cobertura temporal del ciclo escolar (Septiembre a Junio).',
    evidenceFound: 'Periodo temporal no especificado.',
  };
}

/**
 * Fachada de compatibilidad sobre el Quality Gate canónico de producción (`paec-quality-gate.ts`).
 *
 * Delega la evaluación íntegra a `calculateGlobalPaecScore` (incluyendo C1–C24 y los bloqueos
 * duros P0.4/P1.5 de C8 y C24 en `resolveEstatusWithCriticalGates`) y mantiene la proyección
 * de IDs C12–C14 requerida por las pruebas heredadas de cronograma temático.
 *
 * @deprecated Preferir directamente `calculateGlobalPaecScore` de `@/lib/paec-quality-gate`.
 */
export function auditPaecProject(project: PaecProject): PaecAuditResult {
  const qg = calculateGlobalPaecScore(project);
  const byId = new Map<number, PaecAuditCriterion>(qg.criterios.map((c) => [c.id, c]));

  const cronograma = project.fase2Cronograma || project.fase2_cronograma;
  const c11 = byId.get(11);
  const c12 = byId.get(12);
  const c13 = byId.get(13);

  const criteria: PaecAuditCriterion[] = [];
  for (let id = 1; id <= 10; id++) {
    const crit = byId.get(id);
    if (crit) criteria.push(crit);
  }

  // Slot 11 preserva Detalle Curricular canónico (C13/C14) mientras Slots 12-14 conservan contrato H-313
  if (c13) {
    criteria.push({ ...c13, id: 11 });
  }
  if (c11) {
    criteria.push({ ...c11, id: 12 });
  }
  if (c12) {
    criteria.push({ ...c12, id: 13 });
  }
  criteria.push(resolveCronogramaTemporalCriterion(cronograma, c11));

  for (const id of [15, 16, 17, 18, 19, 20, 21, 22, 23, 24]) {
    const crit = byId.get(id);
    if (crit) criteria.push(crit);
  }

  return {
    totalScore: qg.score,
    percentage: qg.score,
    score: qg.score,
    status: qg.estatus,
    estatus: qg.estatus,
    criteria,
    criterios: qg.criterios,
    summary: {
      passedCount: criteria.filter((c) => c.status === 'pass').length,
      warningCount: criteria.filter((c) => c.status === 'warning').length,
      failedCount: criteria.filter((c) => c.status === 'fail').length,
    },
  };
}
