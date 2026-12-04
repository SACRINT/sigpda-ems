/**
 * evaluation-instrument-generator.ts — Generador Post-Writers con IA Rotada (PR 5.1)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Corre DESPUÉS de completarse los 4 redactores (M1..M4) usando exclusivamente
 * `generateWithRotation` (sin nuevos proveedores ni modelos).
 *
 * Responsabilidades:
 *  - Generar el Markdown completo imprimible para `1` instrumento sumativo de bloque
 *    y `N_misiones` instrumentos formativos por misión, anclados al contenido real
 *    producido por los redactores (`missions`, `projectSection`, `evaluationSection`).
 *  - Validar estrictamente tabla Markdown, densidad mínima, ausencia de placeholders/genéricos
 *    y anclaje disciplinar real.
 *  - Fail-closed: si falla la generación o validación (tras 1 reintento quirúrgico vía IA),
 *    lanza `DiversifiedInstrumentGenerationError` sin relleno sintético ni fallback silencioso.
 *  - Expone registro transitorio `WeakMap` para transferir documentos hacia la transacción
 *    atómica sin duplicar Markdown pesado dentro de `workbooks_json`.
 */

import { generateWithRotation } from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import { obtenerInstrumentoPorId, type InstrumentoEvaluacionOficial } from '@/lib/catalogo-instrumentos';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import { logger } from '@/lib/logger';
import type { Planning } from '@/types/planning';
import type {
  ActiveWorkTextbook,
  BlockEvaluationPlan,
  DiversifiedEvaluationInstrumentSpec,
  EvaluationSection,
  MissionSection,
  ProjectSection,
} from '@/types/work-textbook';
import type { CurriculumContext } from './curriculum-context-agent';
import { findGenericContent } from './quality/no-generic-content';
import { findPlaceholderToken, sha256Utf8 } from './evaluation-integrity';
import { resolveRemainingBudgetMs } from './writers/writer-contract';
import {
  listOrderedEvaluationSpecs,
  type EvaluationExtraDocumentDraft,
} from './session-micro-instrument-builder';

export class DiversifiedInstrumentGenerationError extends Error {
  readonly failedSpecIds: string[];

  constructor(message: string, failedSpecIds: string[] = []) {
    super(message);
    this.name = 'DiversifiedInstrumentGenerationError';
    this.failedSpecIds = failedSpecIds;
  }
}

export interface GenerateDiversifiedInstrumentsInput {
  plan: BlockEvaluationPlan;
  missions: MissionSection[];
  projectSection: ProjectSection;
  evaluationSection: EvaluationSection;
  planning: Planning;
  curriculum: CurriculumContext;
  teacherId: string;
  isPremium?: boolean;
  signal?: AbortSignal;
  budgetDeadlineMs?: number;
}

export interface GenerateDiversifiedInstrumentsResult {
  plan: BlockEvaluationPlan;
  documents: EvaluationExtraDocumentDraft[];
}

interface RawGeneratedInstrumentPayload {
  id?: unknown;
  title?: unknown;
  criteriaCount?: unknown;
  markdown?: unknown;
}

/**
 * Registra temporalmente en memoria (WeakMap) los documentos completos generados para el ciclo
 * actual del orquestador sin serializarlos dentro de `workbooks_json`.
 *
 * Nota operativa: si el workbook se serializa o reconstruye en otro proceso (por ejemplo vía
 * re-cascada HTTP posterior sin pasar `options.diversifiedEvaluationDocuments`), el WeakMap queda
 * vacío y `cascadeBlockMaterials` valida y reutiliza exclusivamente las filas ya persistidas en
 * `planning_extras` cuando su hash coincide con `renderedExtrasHash`; si faltan o divergen, falla
 * cerrado sin usar relleno sintético.
 */
const TRANSIENT_EVALUATION_DOCS = new WeakMap<ActiveWorkTextbook, EvaluationExtraDocumentDraft[]>();

export function attachTransientEvaluationDocuments(
  workbook: ActiveWorkTextbook,
  docs: EvaluationExtraDocumentDraft[]
): void {
  TRANSIENT_EVALUATION_DOCS.set(workbook, docs);
}

export function getTransientEvaluationDocuments(
  workbook: ActiveWorkTextbook | null | undefined
): EvaluationExtraDocumentDraft[] | undefined {
  if (!workbook) return undefined;
  return TRANSIENT_EVALUATION_DOCS.get(workbook);
}

function normalizeTokenText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function hasMarkdownTable(markdown: string): boolean {
  const lines = markdown.split('\n').map((l) => l.trim());
  const hasHeader = lines.some((l) => /^\|.+\|$/.test(l));
  const hasSeparator = lines.some((l) => /^\|[\s:-]+\|/.test(l));
  return hasHeader && hasSeparator;
}

function parseInstrumentsResponse(raw: string): RawGeneratedInstrumentPayload[] {
  try {
    const parsed = robustJsonParse<unknown>(raw);
    if (Array.isArray(parsed)) {
      return parsed as RawGeneratedInstrumentPayload[];
    }
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      if (Array.isArray(record.instruments)) {
        return record.instruments as RawGeneratedInstrumentPayload[];
      }
      if (Array.isArray(record.instrumentos)) {
        return record.instrumentos as RawGeneratedInstrumentPayload[];
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DiversifiedInstrumentGenerationError(
      `[DiversifiedGenerator] La respuesta del modelo no contiene JSON válido con el arreglo \`instruments\`: ${msg}`
    );
  }

  throw new DiversifiedInstrumentGenerationError(
    '[DiversifiedGenerator] La respuesta del modelo no contiene el arreglo `instruments`.'
  );
}

function buildContextKeywords(
  planning: Planning,
  curriculum: CurriculumContext,
  missions: MissionSection[],
  projectSection: ProjectSection
): string[] {
  const corpus = [
    planning.uacName,
    curriculum.paecConnection.projectName,
    projectSection.artifactName,
    ...missions.map((m) => `${m.title} ${m.sessionTopic}`),
  ]
    .filter(Boolean)
    .join(' ');

  return Array.from(
    new Set(
      normalizeTokenText(corpus)
        .split(' ')
        .filter((w) => w.length >= 4)
    )
  ).slice(0, 40);
}

function validateInstrumentMarkdown(
  spec: DiversifiedEvaluationInstrumentSpec,
  rawItem: RawGeneratedInstrumentPayload | undefined,
  anchorKeywords: string[]
): { ok: true; title: string; markdown: string; criteriaCount: number } | { ok: false; reason: string } {
  if (!rawItem) {
    return { ok: false, reason: 'faltante en la respuesta' };
  }

  const markdown = typeof rawItem.markdown === 'string' ? rawItem.markdown.trim() : '';
  if (!markdown) {
    return { ok: false, reason: 'markdown vacío' };
  }

  const words = countWords(markdown);
  if (words < 75 || markdown.length < 450) {
    return {
      ok: false,
      reason: `densidad insuficiente (${words} palabras / ${markdown.length} caracteres; mínimo 75 palabras y 450 caracteres)`,
    };
  }

  if (!hasMarkdownTable(markdown)) {
    return { ok: false, reason: 'carece de tabla Markdown operativa (| Col | / |---|)' };
  }

  const placeholder = findPlaceholderToken(markdown);
  if (placeholder) {
    return { ok: false, reason: `contiene marcador placeholder (${placeholder})` };
  }

  const genericIssues = findGenericContent({ evaluationInstrument: markdown }, spec.id);
  if (genericIssues.length > 0) {
    return {
      ok: false,
      reason: `contenido genérico (${genericIssues.map((i) => i.label).join(', ')})`,
    };
  }

  if (anchorKeywords.length > 0) {
    const normMd = normalizeTokenText(markdown);
    const hasAnchor = anchorKeywords.some((kw) => normMd.includes(kw));
    if (!hasAnchor) {
      return {
        ok: false,
        reason: 'sin anclaje a la UAC, PAEC o productos de la misión',
      };
    }
  }

  const blockNum = Number(spec.id.split('-')[1] ?? 0) + 1;
  const rawTitle = typeof rawItem.title === 'string' ? rawItem.title.replace(/[\r\n]+/g, ' ').trim() : '';
  const safeBase =
    rawTitle.length >= 6 && !findPlaceholderToken(rawTitle)
      ? rawTitle
      : spec.instrumentShortName;

  let title: string;
  if (spec.scope === 'block_summative') {
    const cleanedSub = safeBase
      .replace(/^Evaluaci[oó]n\s+Sumativa\s*[—·:\-–]?\s*/i, '')
      .trim();
    title = `Evaluación Sumativa — ${cleanedSub || `${spec.instrumentShortName} · Bloque ${blockNum}`}`;
  } else {
    const mNum = spec.missionIndex ?? 1;
    const cleanedSub = safeBase
      .replace(new RegExp(`^Misi[oó]n\\s*${mNum}\\s*[—·:\\-–]?\\s*`, 'i'), '')
      .replace(/^Misi[oó]n\s+\d+\s*[—·:\-–]?\s*/i, '')
      .trim();
    const sessionsSuffix =
      spec.sessionNumbers.length > 0
        ? ` (S${spec.sessionNumbers[0]}–S${spec.sessionNumbers[spec.sessionNumbers.length - 1]})`
        : '';
    const descriptor = cleanedSub || `${spec.instrumentShortName}${sessionsSuffix}`;
    title = `Misión ${mNum} — ${descriptor}`;
  }

  const rawCriteria = Number(rawItem.criteriaCount);
  const criteriaCount =
    Number.isInteger(rawCriteria) && rawCriteria > 0
      ? rawCriteria
      : Math.max(3, markdown.split('\n').filter((line) => /^\|[^-]/.test(line.trim())).length - 1);

  return { ok: true, title, markdown, criteriaCount };
}

function summarizeBlockWorkForPrompt(
  specs: DiversifiedEvaluationInstrumentSpec[],
  missions: MissionSection[],
  projectSection: ProjectSection,
  evaluationSection: EvaluationSection,
  planning: Planning,
  curriculum: CurriculumContext,
  schoolName: string
): string {
  const missionByIndex = new Map<number, MissionSection>();
  for (const m of missions) {
    missionByIndex.set(m.missionIndex, m);
  }

  const missionSummaries = missions
    .map((m) => {
      const sessList = (m.sessionPlans ?? [])
        .map(
          (sp) =>
            `S${sp.sessionNumber}: ${sp.objetivo.slice(0, 120)} [Producto: ${(sp.productoIntegrador || 'evidencia de sesión').slice(0, 80)}]`
        )
        .join(' ; ');
      return `Misión ${m.missionIndex} ("${m.title}" · Tópico: ${m.sessionTopic}): Sesiones=[${m.coveredSessions.join(',')}]. ${sessList || m.youDoSection?.autonomousChallenge?.slice(0, 180) || ''}`;
    })
    .join('\n');

  const specsDescription = specs
    .map((spec) => {
      const cat: InstrumentoEvaluacionOficial | undefined = obtenerInstrumentoPorId(spec.instrumentId);
      const missionRef = spec.missionIndex ? missionByIndex.get(spec.missionIndex) : undefined;
      return JSON.stringify({
        id: spec.id,
        scope: spec.scope,
        missionIndex: spec.missionIndex ?? null,
        sessionNumbers: spec.sessionNumbers,
        instrumentId: spec.instrumentId,
        instrumentName: spec.instrumentName,
        extraType: spec.extraType,
        moment: spec.moment,
        agent: spec.agent,
        weightingPercent: spec.weightingPercent,
        targetEvidence:
          spec.scope === 'block_summative'
            ? projectSection.artifactName
            : missionRef?.sessionTopic || spec.targetEvidence || '',
        columnasTablaObligatorias: cat?.columnasTabla ?? ['Criterio', 'Nivel Esperado', 'Observaciones'],
        escalaValoracion: cat?.escalaValoracion ?? ['Sobresaliente', 'Bueno', 'Suficiente', 'Requiere Apoyo'],
        dimensionesBase: cat?.dimensionesBase ?? [],
        instruccionEstructuraMarkdown:
          cat?.instruccionEstructuraMarkdown ?? 'Incluye tabla Markdown operativa y pauta de aplicación.',
      });
    })
    .join('\n');

  const rubricHighlights = (evaluationSection.rubric ?? [])
    .slice(0, 4)
    .map((r) => `${r.criterion} (${r.weightPercent}%)`)
    .join('; ');

  return `
CONTEXTO DEL BLOQUE YA REDACTADO POR LOS WRITERS:
- Asignatura / UAC: ${planning.uacName} (${curriculum.subsystem.toUpperCase()}, Semestre ${planning.semester})
- Plantel / Contexto: ${schoolName}
- Proyecto PAEC: ${curriculum.paecConnection.projectName} — Problema: ${curriculum.paecConnection.communityProblem}
- Normatividad / Seguridad aplicable: ${(curriculum.applicableNorms || []).join(', ') || 'Estándares disciplinares MCCEMS'}
- Producto Integrador del Bloque: ${projectSection.artifactName} (Utilidad comunitaria: ${projectSection.communityUtility})
- Fases del Proyecto: ${(projectSection.phases || []).map((ph) => `${ph.phaseNum}. ${ph.title}`).join(' | ')}
- Criterios macro de evaluación de referencia: ${rubricHighlights || 'Evaluación auténtica socioformativa'}

MISIONES Y EVIDENCIAS REALES DEL BLOQUE:
${missionSummaries}

INSTRUMENTOS QUE DEBES REDACTAR EN SU TOTALIDAD (uno por cada ID exacto):
${specsDescription}
`.trim();
}

/**
 * Genera el contenido completo en Markdown para los `1 + N_misiones` instrumentos completos
 * de evaluación del bloque mediante `generateWithRotation` (fail-closed, 0 relleno sintético).
 */
export async function generateDiversifiedEvaluationInstruments(
  input: GenerateDiversifiedInstrumentsInput
): Promise<GenerateDiversifiedInstrumentsResult> {
  const {
    plan,
    missions,
    projectSection,
    evaluationSection,
    planning,
    curriculum,
    teacherId,
    isPremium = false,
    signal,
    budgetDeadlineMs,
  } = input;

  if (missions.length === 0) {
    throw new DiversifiedInstrumentGenerationError(
      '[DiversifiedGenerator] No hay misiones redactadas para anclar los instrumentos de evaluación.'
    );
  }

  const orderedSpecs = listOrderedEvaluationSpecs(plan);
  const discipline = getDisciplinaryAdapter(
    planning.uacName,
    planning.component,
    planning.curriculumName
  );
  const schoolName =
    planning.contentJson?.sectionI?.schoolName ||
    'Plantel EMS';

  const anchorKeywords = buildContextKeywords(planning, curriculum, missions, projectSection);

  const systemInstruction = `Eres especialista en Evaluación Formativa y Sumativa del MCCEMS / Nueva Escuela Mexicana (SEMS Puebla) en ${discipline.displayName}.
Debes redactar instrumentos de evaluación auténticos, imprimibles y listos para aula en Markdown, estrictamente diferenciados según la naturaleza de cada instrumento solicitado (NUNCA conviertas una Guía de Observación, Bitácora, Estudio de Caso, Prueba Objetiva, Guía de Debate, Lista NOM, Portafolio o Diario Metacognitivo en una rúbrica genérica repetida).

REGLAS DURAS:
1. Usa EXACTAMENTE los encabezados \`columnasTablaObligatorias\` y las escalas de cada instrumento indicado.
2. Ancla cada indicador, reactivo, dilema o estándar NOM a las sesiones reales, temas y productos de ESTE bloque y PAEC.
3. PROHIBIDO usar marcadores incompletos como \`[completar]\`, \`[...]\`, \`pendiente\`, \`TBD\`, \`undefined\` o frases genéricas vacías.
4. Cada \`markdown\` debe incluir encabezado institucional breve (nombre, agente, momento, sesiones, ponderación), instrucciones para docente/estudiante, tabla Markdown completa (\`| ... |\` con separador \`|---|\`) con mínimo 4 filas reales y nota breve de retroalimentación (90–350 palabras por instrumento).
5. Responde EXCLUSIVAMENTE con JSON válido:
{
  "instruments": [
    {
      "id": "<id exacto del spec>",
      "title": "<título claro con bloque o misión>",
      "criteriaCount": 5,
      "markdown": "<documento Markdown completo sin escapar erróneamente>"
    }
  ]
}`;

  const validatedBySpecId = new Map<
    string,
    { title: string; markdown: string; criteriaCount: number }
  >();
  let remainingSpecs = [...orderedSpecs];
  const failureReasonsById = new Map<string, string>();

  for (let pass = 1; pass <= 2 && remainingSpecs.length > 0; pass++) {
    const promptBody = summarizeBlockWorkForPrompt(
      remainingSpecs,
      missions,
      projectSection,
      evaluationSection,
      planning,
      curriculum,
      schoolName
    );

    const retryWarning =
      pass === 2
        ? `\n\n[REINTENTO QUIRÚRGICO OBLIGATORIO]: En la entrega previa fallaron los instrumentos ${remainingSpecs
            .map((s) => `${s.id} (${failureReasonsById.get(s.id) || 'inválido'})`)
            .join(', ')}. Genera ÚNICAMENTE esos ${remainingSpecs.length} instrumentos completos, con tabla Markdown válida, mínimo 90 palabras y anclaje explícito a ${planning.uacName}.`
        : '';

    const remainingBudgetMs = resolveRemainingBudgetMs(budgetDeadlineMs);
    const timeoutMs =
      typeof remainingBudgetMs === 'number'
        ? Math.max(10_000, Math.min(90_000, remainingBudgetMs))
        : 90_000;

    let rawResponse: string;
    try {
      rawResponse = await generateWithRotation(
        systemInstruction,
        `${promptBody}${retryWarning}`,
        teacherId,
        isPremium,
        {
          jsonMode: true,
          maxTokens: Math.min(8192, Math.max(2048, remainingSpecs.length * 1400)),
          timeoutMs,
          remainingBudgetMs,
          signal,
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`[DiversifiedGenerator] Error en llamada IA (pasada ${pass}):`, { error: msg });
      throw new DiversifiedInstrumentGenerationError(
        `[DiversifiedGenerator] Falló generateWithRotation en pasada ${pass}: ${msg}`,
        remainingSpecs.map((s) => s.id)
      );
    }

    const parsedItems = parseInstrumentsResponse(rawResponse);
    const byId = new Map<string, RawGeneratedInstrumentPayload>();
    for (const item of parsedItems) {
      if (typeof item?.id === 'string' && item.id.trim()) {
        byId.set(item.id.trim(), item);
      }
    }

    const nextRemaining: DiversifiedEvaluationInstrumentSpec[] = [];
    for (const spec of remainingSpecs) {
      const item = byId.get(spec.id);
      const check = validateInstrumentMarkdown(spec, item, anchorKeywords);
      if (check.ok) {
        validatedBySpecId.set(spec.id, {
          title: check.title,
          markdown: check.markdown,
          criteriaCount: check.criteriaCount,
        });
        failureReasonsById.delete(spec.id);
      } else {
        failureReasonsById.set(spec.id, check.reason);
        nextRemaining.push(spec);
      }
    }
    remainingSpecs = nextRemaining;
  }

  if (remainingSpecs.length > 0) {
    const details = remainingSpecs
      .map((s) => `${s.id}: ${failureReasonsById.get(s.id) || 'error desconocido'}`)
      .join(' | ');
    throw new DiversifiedInstrumentGenerationError(
      `[DiversifiedGenerator] Fallo fail-closed: instrumentos incompletos o inválidos tras reintento (${details}). No se usa relleno sintético ni fallback.`,
      remainingSpecs.map((s) => s.id)
    );
  }

  const updateSpec = (spec: DiversifiedEvaluationInstrumentSpec): DiversifiedEvaluationInstrumentSpec => {
    const generated = validatedBySpecId.get(spec.id)!;
    return {
      ...spec,
      title: generated.title,
      criteriaCount: generated.criteriaCount,
      contentHash: sha256Utf8(generated.markdown),
    };
  };

  const updatedBlockSummative = updateSpec(plan.blockSummative);
  const updatedMissionInstruments = plan.missionInstruments.map(updateSpec);

  const documents: EvaluationExtraDocumentDraft[] = orderedSpecs.map((spec) => {
    const generated = validatedBySpecId.get(spec.id)!;
    return {
      specId: spec.id,
      scope: spec.scope,
      extraType: spec.extraType,
      title: generated.title,
      contentText: generated.markdown,
      contentHash: sha256Utf8(generated.markdown),
      criteriaCount: generated.criteriaCount,
    };
  });

  const updatedPlan: BlockEvaluationPlan = {
    ...plan,
    blockSummative: updatedBlockSummative,
    missionInstruments: updatedMissionInstruments,
  };

  return {
    plan: updatedPlan,
    documents,
  };
}
