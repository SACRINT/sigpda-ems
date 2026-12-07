/**
 * previous-extraction-reconciler.ts
 * Pipeline compartido de post-procesamiento e invariantes numéricos (v6.4) para la
 * extracción de PMCs previos, usado por `/api/pmc/parse-previous` y `PmcOrchestrator`.
 */

import {
  normalizePmcCategoria,
  normalizePmcTema,
} from '@/lib/constants/pmc-categorias';
import type { GridCell } from '@/lib/document-ingestion/parsers/docx-parser';
import {
  auditAndReconcileEnterprise,
  auditPlanElementsWithInvariants,
  type ReconcileResult,
} from '@/lib/pmc/invariant-engine';
import {
  deriveElementosFromMetasPrevias,
  deriveMetasPreviasFromElementos,
  calculatePmcCoverage,
  cleanPmcPlaceholders,
  correctInvertedMetricGoals,
  type PmcExtractionCoverage,
} from '@/lib/pmc/plan-element-normalizer';
import {
  resolveScopePreScanFromIngestion,
  type PreScanScopeResult,
} from '@/lib/pmc/pre-scanner';
import { reconcilePmcStaff } from '@/lib/pmc/staff-reconciler';
import type {
  PmcPlanElement,
  PmcPreviousExtractDTO,
} from '@/lib/prompts/pmc-extraction';

export interface EnterpriseReconcileSummary {
  status: ReconcileResult['status'];
  ambito: string;
  expectedCount: number;
  extractedCount: number;
  missing: number[];
  unexpected: number[];
  duplicates: number[];
  quarantinedCount: number;
}

export interface ReconcilePreviousExtractionOptions {
  data: PmcPreviousExtractDTO;
  warnings: string[];
  expectedActivities: number;
  allowEmptyPadding?: boolean;
  foldStaffIndividualMetas?: boolean;
  preScan?: PreScanScopeResult;
  ingestedGrid?: GridCell[] | null;
  documentMarkdown?: string | null;
}

export interface ReconcilePreviousExtractionResult {
  totalStaff: number;
  staffData: ReturnType<typeof reconcilePmcStaff>['staff'];
  participantes: PmcPreviousExtractDTO['participantes'];
  elementos_plan: PmcPlanElement[];
  metas_institucionales_previas: ReturnType<typeof deriveMetasPreviasFromElementos>;
  categorias_priorizadas: { categoria: string; temas: string[] }[];
  totales_detectados?: PmcPreviousExtractDTO['totales_detectados'];
  coverage: PmcExtractionCoverage;
  invariantReconcile?: ReconcileResult;
  enterpriseReconcile?: EnterpriseReconcileSummary;
}

/**
 * Ejecuta invariantes bidireccionales, reconciliación enterprise (`runScopePreScan` +
 * `auditAndReconcileEnterprise`), reconciliación de personal, derivación de metas,
 * normalización de categorías/temas y cálculo de cobertura sin duplicación entre rutas.
 */
export function reconcilePreviousExtractionWithInvariants({
  data,
  warnings,
  expectedActivities,
  allowEmptyPadding = false,
  foldStaffIndividualMetas = true,
  preScan,
  ingestedGrid,
  documentMarkdown,
}: ReconcilePreviousExtractionOptions): ReconcilePreviousExtractionResult {
  const auditedElementos = auditPlanElementsWithInvariants({
    elementos: data.elementos_plan || [],
    cicloEscolar: data.cicloEscolar,
    warnings,
    cleanText: cleanPmcPlaceholders,
    transformText: (text) => {
      const fix = correctInvertedMetricGoals(text);
      return {
        text: fix.text,
        warning:
          fix.wasCorrected && fix.reason
            ? `[Auto-corrección pedagógica]: ${fix.reason}`
            : undefined,
      };
    },
  });

  const finalElementos: PmcPlanElement[] =
    auditedElementos.length > 0
      ? [...auditedElementos]
      : deriveElementosFromMetasPrevias(data.metas_institucionales_previas);

  const reconciledStaff = reconcilePmcStaff({
    extractedStaff: data.staffData,
    participantes: data.participantes,
    directorName: data.directorName,
    targetTotalStaff: data.totalStaff,
    cicloEscolar: data.cicloEscolar,
    elementosPlan: finalElementos,
    allowEmptyPadding,
  });

  if (foldStaffIndividualMetas) {
    const existingElementTexts = new Set(
      finalElementos.map((e) =>
        (e.texto_normalizado || e.texto_original || '').trim().toLowerCase()
      )
    );

    for (const staffMember of reconciledStaff.staff) {
      const metas =
        staffMember.metas_individuales && staffMember.metas_individuales.length > 0
          ? staffMember.metas_individuales
          : staffMember.meta_individual
            ? [
                {
                  meta: staffMember.meta_individual,
                  categoria: '',
                  tema: '',
                  estrategia: '',
                  entregable: '',
                  periodo: '',
                },
              ]
            : [];

      for (const m of metas) {
        const metaText = cleanPmcPlaceholders(m.meta);
        if (metaText && !existingElementTexts.has(metaText.toLowerCase())) {
          existingElementTexts.add(metaText.toLowerCase());
          finalElementos.push({
            tipo: 'meta',
            texto_original: metaText,
            texto_normalizado: metaText,
            categoria: m.categoria || 'Desarrollo académico y aprendizaje',
            tema: m.tema || 'Mejora continua',
            responsable: staffMember.nombre,
            periodo:
              m.periodo ||
              (data.cicloEscolar
                ? `Ciclo escolar ${data.cicloEscolar}`
                : 'Ciclo escolar 2026-2027'),
            ubicacion: {},
            requiere_revision: false,
          });
        }
      }
    }
  }

  const effectivePreScan =
    preScan ??
    resolveScopePreScanFromIngestion({
      grid: ingestedGrid,
      markdown: documentMarkdown,
    });

  let invariantReconcile: ReconcileResult | undefined;
  let enterpriseReconcile: EnterpriseReconcileSummary | undefined;
  let reconciledTotales = data.totales_detectados;

  if (effectivePreScan) {
    const reconcileTarget = {
      ...data,
      elementos_plan: finalElementos,
    };
    invariantReconcile = auditAndReconcileEnterprise(
      reconcileTarget,
      effectivePreScan
    );
    reconciledTotales = reconcileTarget.totales_detectados;

    if (invariantReconcile.duplicates.length > 0) {
      const dupSet = new Set(invariantReconcile.duplicates);
      for (const elem of finalElementos) {
        if (
          (elem.tipo || '').toLowerCase() === 'meta' &&
          typeof elem.numero_origen === 'number' &&
          dupSet.has(elem.numero_origen)
        ) {
          elem.requiere_revision = true;
          elem.motivos_revision = [
            ...(elem.motivos_revision || []),
            `META_DUPLICADA_${elem.numero_origen}`,
          ];
          if (!invariantReconcile.quarantinedMetas.includes(elem)) {
            invariantReconcile.quarantinedMetas.push(elem);
          }
        }
      }
      warnings.push(
        `[Reconciliación Enterprise · Cuarentena]: Metas duplicadas detectadas [${invariantReconcile.duplicates.join(', ')}] en ámbito ${invariantReconcile.ambito}.`
      );
    }

    if (invariantReconcile.missing.length > 0) {
      warnings.push(
        `[Reconciliación Enterprise · Cuarentena]: Faltan metas en secuencia (${invariantReconcile.ambito}): [${invariantReconcile.missing.join(', ')}] (esperadas: ${invariantReconcile.expectedCount}, extraídas: ${invariantReconcile.extractedCount}).`
      );
    }

    if (invariantReconcile.unexpected.length > 0) {
      warnings.push(
        `[Reconciliación Enterprise · Cuarentena]: Metas fuera de rango esperado: [${invariantReconcile.unexpected.join(', ')}].`
      );
    }

    enterpriseReconcile = {
      status: invariantReconcile.status,
      ambito: invariantReconcile.ambito,
      expectedCount: invariantReconcile.expectedCount,
      extractedCount: invariantReconcile.extractedCount,
      missing: invariantReconcile.missing,
      unexpected: invariantReconcile.unexpected,
      duplicates: invariantReconcile.duplicates,
      quarantinedCount: invariantReconcile.quarantinedMetas.length,
    };
  }

  const derivedMetas = deriveMetasPreviasFromElementos(
    finalElementos,
    data.metas_institucionales_previas
  );

  const normalizedMetasPrevias = derivedMetas.map((m) => {
    const catNorm = normalizePmcCategoria(m.categoria);
    const temaNorm = normalizePmcTema(m.tema, catNorm);
    return {
      ...m,
      meta: cleanPmcPlaceholders(m.meta),
      estrategia: cleanPmcPlaceholders(m.estrategia),
      categoria: catNorm,
      tema: temaNorm,
    };
  });

  const normalizedElementosPlan = finalElementos.map((elem) => {
    const catNorm = normalizePmcCategoria(elem.categoria);
    const temaNorm = normalizePmcTema(elem.tema, catNorm);
    const textNorm = cleanPmcPlaceholders(elem.texto_normalizado);
    const dedupMotivos = elem.motivos_revision
      ? Array.from(new Set(elem.motivos_revision))
      : undefined;
    return {
      ...elem,
      texto_normalizado: textNorm,
      categoria: catNorm,
      tema: temaNorm,
      ...(dedupMotivos && dedupMotivos.length > 0
        ? { motivos_revision: dedupMotivos }
        : {}),
    };
  });

  const categoriasMap = new Map<string, Set<string>>();
  for (const cp of data.categorias_priorizadas || []) {
    if (cp && cp.categoria) {
      const catNorm = normalizePmcCategoria(cp.categoria);
      if (!categoriasMap.has(catNorm)) {
        categoriasMap.set(catNorm, new Set());
      }
      for (const t of cp.temas || []) {
        const tNorm = normalizePmcTema(t, catNorm);
        if (tNorm) categoriasMap.get(catNorm)!.add(tNorm);
      }
    }
  }
  for (const m of normalizedMetasPrevias) {
    if (m.categoria) {
      if (!categoriasMap.has(m.categoria)) {
        categoriasMap.set(m.categoria, new Set());
      }
      if (m.tema) {
        categoriasMap.get(m.categoria)!.add(m.tema);
      }
    }
  }

  const reconciledCategoriasPriorizadas = Array.from(categoriasMap.entries()).map(
    ([categoria, temasSet]) => ({
      categoria,
      temas: Array.from(temasSet),
    })
  );

  const coverage = calculatePmcCoverage(
    reconciledTotales,
    normalizedMetasPrevias.length,
    normalizedElementosPlan.length,
    expectedActivities
  );

  if (coverage.parcial) {
    const faltantes = Math.max(
      0,
      expectedActivities - normalizedElementosPlan.length
    );
    warnings.push(
      `Cobertura ${normalizedElementosPlan.length}/${expectedActivities} (${Math.round((coverage.ratio || 0) * 100)}%): faltan ${faltantes > 0 ? faltantes : 'algunas'} metas/actividades por estructurar. Revise antes de generar.`
    );
  }

  return {
    totalStaff: reconciledStaff.totalStaff,
    staffData: reconciledStaff.staff,
    participantes: data.participantes || [],
    elementos_plan: normalizedElementosPlan,
    metas_institucionales_previas: normalizedMetasPrevias,
    categorias_priorizadas: reconciledCategoriasPriorizadas,
    totales_detectados: reconciledTotales,
    coverage,
    invariantReconcile,
    enterpriseReconcile,
  };
}
