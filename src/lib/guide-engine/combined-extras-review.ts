/**
 * combined-extras-review.ts — Auditoría R1/S7 compartida para rutas combinadas PDF y DOCX.
 * Verifica también bloques con `evaluationSection.diversifiedPlan` que tengan 0 extras persistidos,
 * usando la misma resolución de bloques (incluyendo `activityIndices` para `key_index > 2`)
 * que los selectores de descarga y evitando auditar bloques legacy sin extras ni `diversifiedPlan`.
 */

import { resolveCurricularBlocks } from '@/lib/curricular-blocks';
import {
  mapExtraTypeToMaterialType,
  reviewBlockMaterials,
  type MaterialType,
  type ReviewIssue,
} from '@/lib/guide-engine/material-review';
import {
  selectEvaluationExtrasOrdered,
  selectExtrasForBlock,
} from '@/lib/planning-extras-for-block';
import type { GeneratedPlanningContent, SecuenciaBloque } from '@/types/planning';
import type { ActiveWorkTextbook } from '@/types/work-textbook';

export interface CombinedExtraCandidate {
  id: string;
  type: string;
  title: string;
  key_index: number | null;
  content_text: string;
  rawTypeQuarantined?: string;
}

export interface CombinedPlanningLike {
  uac_name?: string;
  component?: string | null;
  curriculum_name?: string | null;
  content_json?: unknown;
  sequence_json?: unknown;
  workbooks_json?: unknown;
}

export interface ReviewCombinedExtrasInput {
  planningId: string;
  planning: CombinedPlanningLike;
  cleanType: string;
  isEvaluationType: boolean;
  blockIndex: number | null;
  allExtras: CombinedExtraCandidate[];
  getBlockWorkbook: (planningId: string, blockIdx: number) => Promise<ActiveWorkTextbook | null>;
}

export interface ReviewCombinedExtrasResult {
  errors: ReviewIssue[];
  warnings: ReviewIssue[];
}

function extractWorkbookFromPlanningJson(
  workbooksJson: unknown,
  blockIdx: number
): ActiveWorkTextbook | null {
  if (!workbooksJson || typeof workbooksJson !== 'object') return null;
  const entry = (workbooksJson as Record<string, { current?: ActiveWorkTextbook } | undefined>)[
    `block_${blockIdx}`
  ];
  return entry?.current ?? null;
}

export async function reviewCombinedExtrasBeforeExport(
  input: ReviewCombinedExtrasInput
): Promise<ReviewCombinedExtrasResult> {
  const { planningId, planning, cleanType, isEvaluationType, blockIndex, allExtras, getBlockWorkbook } =
    input;

  if (!isEvaluationType && allExtras.length === 0) {
    return { errors: [], warnings: [] };
  }

  const contentJson = (planning.content_json ?? null) as GeneratedPlanningContent | null;
  const mTypesToCheck: MaterialType[] = isEvaluationType
    ? ['rubric', 'checklist']
    : [mapExtraTypeToMaterialType(cleanType)];

  const candidateIndices = new Set<number>();
  if (blockIndex !== null) {
    candidateIndices.add(blockIndex);
  } else {
    const curricularBlocks = resolveCurricularBlocks(contentJson);
    for (const blk of curricularBlocks) {
      if (blk.blockIndex >= 0 && blk.blockIndex <= 2) {
        candidateIndices.add(blk.blockIndex);
      }
    }
    if (planning.workbooks_json && typeof planning.workbooks_json === 'object') {
      for (const key of Object.keys(planning.workbooks_json as Record<string, unknown>)) {
        const match = /^block_(\d+)$/.exec(key);
        if (match) {
          const idx = Number.parseInt(match[1], 10);
          if (idx >= 0 && idx <= 2) candidateIndices.add(idx);
        }
      }
    }
    // Invariante institucional MCCEMS (curricular-blocks.ts): exactamente 3 cortes/bloques (0, 1 y 2),
    // consistente con la validación `blockIndex < 0 || blockIndex > 2` en las rutas combinadas.
    // Si en el futuro se ampliaran bloques > 2, deberá relajarse tanto esta enumeración como los límites de ruta.
    for (const idx of [0, 1, 2]) {
      candidateIndices.add(idx);
    }
  }

  const blockIndicesToCheck = Array.from(candidateIndices).sort((a, b) => a - b);
  const errors: ReviewIssue[] = [];
  const warnings: ReviewIssue[] = [];

  for (const bIdx of blockIndicesToCheck) {
    const blockExtras =
      blockIndex !== null
        ? allExtras
        : isEvaluationType
          ? selectEvaluationExtrasOrdered(allExtras, contentJson, bIdx)
          : selectExtrasForBlock(allExtras, contentJson, bIdx, cleanType);

    const workbook =
      extractWorkbookFromPlanningJson(planning.workbooks_json, bIdx) ??
      (await getBlockWorkbook(planningId, bIdx));
    if (!workbook) continue;

    // P2: En compilado/combinado solo auditar bloques que tengan extras en la exportación
    // o un plan diversificado activo (cuyo 0-extras sí debe disparar S7 fail-closed).
    const hasDiversifiedPlan = Boolean(workbook.evaluationSection?.diversifiedPlan);
    const shouldAuditBlock =
      blockExtras.length > 0 || (isEvaluationType && hasDiversifiedPlan);
    if (!shouldAuditBlock) continue;

    const rawSeq = planning.sequence_json as Record<string | number, SecuenciaBloque> | undefined;
    const blockSeq = rawSeq?.[bIdx] ?? rawSeq?.[String(bIdx)] ?? null;

    const review = reviewBlockMaterials({
      workbook,
      blockSequence: blockSeq,
      persistedExtras: blockExtras,
      checkFullBlockPersistence: false,
      checkDiversifiedEvaluationSuite: isEvaluationType,
      checkLessonPlanCount: cleanType === 'lesson_plan',
      uacName: planning.uac_name || '',
      component: planning.component || '',
      curriculumName: planning.curriculum_name || '',
    });

    for (const mType of mTypesToCheck) {
      const scopedIssues = review.byMaterial[mType]?.issues ?? [];
      for (const issue of scopedIssues) {
        if (issue.severity === 'error') errors.push(issue);
        else warnings.push(issue);
      }
    }
  }

  return { errors, warnings };
}
