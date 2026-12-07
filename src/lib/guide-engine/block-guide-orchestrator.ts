/**
 * Block Guide Orchestrator (Orquestador Editorial de Libros de Trabajo)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Coordina el pipeline completo de generación del Libro-Cuaderno de Trabajo
 * para un bloque formativo específico:
 * 1. Obtiene planeación y perfil docente desde Neon PostgreSQL.
 * 2. Ejecuta curriculum-context-agent para contextualización curricular oficial.
 * 3. Ejecuta blueprint-architect-agent para dosificación de sesiones y misiones.
 * 4. Consulta el repositorio de semillas canónicas para reutilización técnica.
 * 5. Ejecuta en paralelo los 4 redactores con Promise.allSettled().
 * 6. Ejecuta resilience-agent para la matriz formativa "¿Qué hacer si falla?".
 * 7. Ejecuta quality-validator para evaluar calidad y gestionar reintentos selectivos.
 * 8. Reintenta únicamente los redactores que no alcanzaron el estándar (máx 2 reintentos).
 * 9. Ensambla y persiste el ActiveWorkTextbook con versionamiento histórico en workbooks_json.
 * 10. Si qualityScore >= 80, promueve los procedimientos técnicos como nueva semilla canónica.
 */

import {
  getPlanningById,
  getTeacherById,
  findCanonicalSeed,
  saveCanonicalSeed,
  saveBlockWorkbook,
  updateWorkbookProgress,
  updateGenerationJobProgress,
  incrementSeedUsage,
  WorkerLeaseLostError,
} from '@/lib/db';
import { logger } from '@/lib/logger';
import { sanitizeWorkbookResourceUrls } from '@/lib/resources/workbook-sanitizer';
import { resolveSchoolIdentity } from '@/lib/school-identity';
import { resolveCurricularBlocks } from '@/lib/curricular-blocks';
import { extractCurriculumContext } from './curriculum-context-agent';
import {
  buildBlockBlueprint,
  assignProjectPiecesToMissions,
} from './blueprint-architect-agent';
import { resolveProjectBackboneRollout } from './project-backbone-rollout';
import {
  generateOrReuseSemesterProjectBackbone,
  extractBlockProjectSlice,
  linkSliceWithEvaluationPlan,
  buildProjectBackboneRef,
} from './project-backbone-agent';
import {
  assertBlockProjectBackboneCoherence,
  attachTransientBlockProjectSlice,
} from './project-backbone-integrity';
import {
  computeContentBudget,
  resolveMissionBudgetsForBlueprint,
  resolveWeeklyHours,
  validateSessionCoverage,
  WORDS_PER_PAGE,
} from './content-budget';
import { generateFoundationMission } from './writers/foundation-writer';
import { generateLabMission } from './writers/lab-writer';
import { generateProjectMission } from './writers/project-writer';
import { generateEvaluationSection } from './writers/evaluation-writer';
import { generateTroubleshootingMatrix } from './resilience-agent';
import { findGenericContent, hasIncompletePlaceholderInValue } from './quality/no-generic-content';
import { validateBlockGuideQuality } from './quality-validator';
import {
  compactOversizedSessionPlans,
  expandDeficientSessionPlans,
} from './session-plan-expansion';
import { finalizeSessionPlans } from './session-plan-finalizer';
import * as aiProvider from '@/lib/ai-provider';
import { getInstitutionalContext } from '@/lib/institutional-context';
import { createWriterScheduler, resolveWriterConcurrency } from './writer-scheduler';
import {
  evaluatePlanningContentAlignment,
  extractMissingTerms,
  extractRequiredCurricularTerms,
  partitionRequiredTerms,
  assignTermsToSessions,
  sectionCorpus,
  corpusCoversTerm,
} from './planning-content-alignment';
import { detectFallbackWords, type WriterInput, type WriterOutput, type PlanningActivities } from './writers/writer-contract';
import { validateBlockCrossContamination } from './cross-contamination-guard';
import { resolveDiversifiedEvaluationRollout } from './evaluation-rollout';
import {
  selectBlockEvaluationPlan,
  assertValidBlockEvaluationPlan,
} from './evaluation-plan-selector';
import {
  generateDiversifiedEvaluationInstruments,
  attachTransientEvaluationDocuments,
} from './evaluation-instrument-generator';
import {
  buildSessionMicroInstrumentsAndCompendium,
  type EvaluationExtraDocumentDraft,
} from './session-micro-instrument-builder';
import { computeEvaluationExtrasHash } from './evaluation-integrity';
import { obtenerInstrumentoPorId } from '@/lib/catalogo-instrumentos';
import type {
  ActiveWorkTextbook,
  BlockEvaluationPlan,
  BlockProjectSlice,
  CanonicalSeed,
  GenerationProgressState,
  ProjectBackboneRef,
  ProjectSection,
  EvaluationSection,
  MissionSection,
  SemesterProjectBackbone,
  SessionPlan,
  SessionProjectPiece,
} from '@/types/work-textbook';
import type {
  Planning,
  TeacherContext,
  CurriculumComponent,
  ExtractedPdfData,
  GeneratedPlanningContent,
  PlanningStatus,
  SecuenciaBloque,
} from '@/types/planning';

interface RawPlanningRow {
  id: string;
  teacher_id: string;
  uac_name: string;
  semester: number;
  component: CurriculumComponent;
  curriculum_name?: string | null;
  paec_context?: string | null;
  paec_project_name?: string | null;
  extracted_data: ExtractedPdfData | null;
  content_json: GeneratedPlanningContent | null;
  status: PlanningStatus;
  created_at: Date;
  updated_at: Date;
  metodologia_activa?: string | null;
  evaluation_json?: unknown | null;
  sequence_json?: Record<number, SecuenciaBloque> | null;
  teacherId?: string;
  uacName?: string;
  curriculumName?: string | null;
  paecContext?: string | null;
  extractedData?: ExtractedPdfData | null;
  contentJson?: GeneratedPlanningContent | null;
  createdAt?: Date;
  updatedAt?: Date;
  metodologiaActiva?: string | null;
  evaluationJson?: unknown | null;
  sequenceJson?: Record<number, SecuenciaBloque> | null;
}

export interface OrchestratorOptions {
  customHours?: number;
  maxRetriesPerWriter?: number;
  jobId?: string;
  leaseId?: string;
  signal?: AbortSignal;
  persistWorkbook?: boolean;
  maxBudgetMs?: number;
  /** Expande sesiones deficientes con una pasada editorial dirigida cuando queda presupuesto. */
  expandDeficientSessions?: boolean;
  /**
   * Reanudación no destructiva: conserva los 4 redactores del checkpoint y
   * ejecuta únicamente la expansión dirigida de planes deficientes.
   */
  expandOnly?: boolean;
  /** Solo habilitar con semillas auditadas; por defecto se generan bloques frescos. */
  allowCanonicalSeedReuse?: boolean;
  /** Redactores ya persistidos en un checkpoint para reanudar sin repetir llamadas. */
  previousWriterOutputs?: WriterOutput[];
  /** Planes de sesión parciales guardados por paquete antes de completar un redactor. */
  previousPartialSessionPlans?: Partial<Record<WriterOutput['type'], SessionPlan[]>>;
  /** Narrativas JSON ya completadas por redactor en un intento previo (evita repetir llamadas). */
  previousPartialNarratives?: Partial<Record<WriterOutput['type'], string>>;
  /** Directivas correctivas por redactor tras evicción (p. ej. términos ajenos o placeholders). */
  retryDirectivesByWriter?: Partial<Record<WriterOutput['type'], string>>;
  /** Reparación semántica quirúrgica: regenera solo las sesiones indicadas por redactor. */
  surgicalSessionDirectivesByWriter?: Partial<Record<WriterOutput['type'], Map<number, string>>>;
  /** Persiste el avance tras cada redactor, reintento o expansión. */
  onCheckpoint?: (writerOutputs: WriterOutput[]) => void | Promise<void>;
  /** Persiste el avance incremental por paquete de sesiones dentro de un redactor. */
  onPartialSessionPlansCheckpoint?: (
    writerType: WriterOutput['type'],
    plans: SessionPlan[]
  ) => void | Promise<void>;
  /** Persiste la narrativa JSON validada de un redactor antes de concluir sus sesiones. */
  onPartialNarrativeCheckpoint?: (
    writerType: WriterOutput['type'],
    rawNarrativeJson: string
  ) => void | Promise<void>;
  /** Override opcional del rollout de evaluación diversificada (PR 5.1; respeta kill-switch env). */
  diversifiedEvaluation?: boolean;
  /** Override opcional del rollout de diseño inverso SemesterProjectBackbone (PR 5.2; respeta kill-switch env). */
  projectBackbone?: boolean;
  /** Timestamp ISO inyectable para determinismo en pruebas editoriales. */
  generatedAt?: string;
}

/**
 * Genera el Libro-Cuaderno de Trabajo Activo completo para un bloque curricular.
 */
export async function generateBlockWorkTextbook(
  planningId: string,
  blockIndex: number,
  options: OrchestratorOptions = {}
): Promise<ActiveWorkTextbook> {
  const maxRetries = options.maxRetriesPerWriter ?? 1;
  const jobId = options.jobId;
  const leaseId = options.leaseId;
  const signal = options.signal;
  const startTime = Date.now();
  const MAX_ORCHESTRATOR_BUDGET_MS =
    options.maxBudgetMs ??
    (process.env.JOB_MAX_DURATION_SECONDS
      ? Number(process.env.JOB_MAX_DURATION_SECONDS) * 1000 - 30_000
      : 240_000);

  const writerOutputs: WriterOutput[] = [...(options.previousWriterOutputs ?? [])];
  const CANONICAL_WRITER_ORDER: Array<WriterOutput['type']> = ['foundation', 'lab', 'project', 'evaluation'];
  const upsertWriterOutput = (out: WriterOutput) => {
    const idx = writerOutputs.findIndex((w) => w.type === out.type);
    if (idx !== -1) {
      writerOutputs[idx] = out;
    } else {
      writerOutputs.push(out);
    }
    writerOutputs.sort(
      (a, b) => CANONICAL_WRITER_ORDER.indexOf(a.type) - CANONICAL_WRITER_ORDER.indexOf(b.type)
    );
  };

  let maxReportedPercent = writerOutputs.length > 0 ? Math.min(65, 25 + writerOutputs.length * 10) : 0;

  const checkAbort = () => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Generation aborted', 'AbortError');
    }
  };

  let checkpointChain = Promise.resolve();
  const persistCheckpoint = (): Promise<void> => {
    if (!options.onCheckpoint) return Promise.resolve();
    const snapshot = [...writerOutputs];
    checkpointChain = checkpointChain.then(async () => {
      try {
        await options.onCheckpoint!(snapshot);
      } catch (checkpointErr) {
        logger.warn('[orchestrator] No se pudo persistir el checkpoint de redactores:', {
          error: String(checkpointErr),
        });
      }
    });
    return checkpointChain;
  };

  checkAbort();

  const notifyProgress = async (params: {
    phase: GenerationProgressState['phase'];
    currentStep: string;
    percent: number;
    qualityScore?: number;
    wordCount?: number;
    totalWords?: number;
    error?: string;
  }) => {
    if (signal?.aborted) {
      // Si la señal se abortó pero los 4 redactores ya están completos, no lanzar excepción;
      // permitir avanzar al ensamblado degradado para persistir el mejor borrador.
      if (writerOutputs.length === 4) {
        logger.warn(`[orchestrator] Signal abortada durante fase '${params.phase}', pero redactores ya completados. Continuando ensamblado.`);
        return;
      }
      checkAbort();
    }
    maxReportedPercent = Math.max(maxReportedPercent, params.percent);
    await reportProgress(planningId, blockIndex, { ...params, percent: maxReportedPercent }, jobId, leaseId);
  };

  // ── Fase 1: Análisis y Recuperación de Datos ─────────────────────────────
  await notifyProgress({
    phase: 'analyzing',
    currentStep: 'Recuperando planeación docente y contexto curricular...',
    percent: 10,
  });

  const rawPlanning = (await getPlanningById(planningId)) as unknown as RawPlanningRow | null;
  if (!rawPlanning) {
    throw new Error(`[block-guide-orchestrator] Planeación no encontrada: ${planningId}`);
  }

  const teacher = await getTeacherById(rawPlanning.teacher_id);
  const teacherSubsystemRaw = teacher?.subsystem || '';
  const isTeacherBt = teacherSubsystemRaw.toLowerCase().includes('bt') ||
                      teacherSubsystemRaw.toLowerCase().includes('tecnol') ||
                      teacherSubsystemRaw.toLowerCase().includes('cecyte') ||
                      teacherSubsystemRaw.toLowerCase().includes('cbtis');
  const normalizedSubsystem: 'bge' | 'bt' = isTeacherBt ? 'bt' : 'bge';

  const identidadEscolar = resolveSchoolIdentity({
    sectionI: rawPlanning.content_json?.sectionI,
    teacher: {
      schoolName: teacher?.school_name,
      cct: teacher?.cct,
      municipality: teacher?.municipality,
    },
  });

  const teacherContext: TeacherContext = {
    teacherName: rawPlanning.content_json?.sectionI?.teacherName || teacher?.name || 'Docente Titular',
    schoolName: identidadEscolar.schoolName,
    municipality: identidadEscolar.municipality,
    state: 'Puebla',
    region: 'Puebla',
    subsystem: normalizedSubsystem,
    groupInfo: rawPlanning.semester ? `${rawPlanning.semester}° Semestre` : 'Grupo A',
    paecProjectName:
      rawPlanning.paec_project_name ||
      (rawPlanning.content_json?.sectionI as { paecProjectName?: string } | undefined)?.paecProjectName ||
      (rawPlanning.extracted_data as { paecProjectName?: string } | null | undefined)?.paecProjectName ||
      rawPlanning.paec_context ||
      'Proyecto Escolar Comunitario PAEC',
    paecProblem: rawPlanning.paec_context || 'Mejora del entorno escolar y convivencia comunitaria',
    studentContext: 'Estudiantes de educación media superior de Puebla con diversos estilos de aprendizaje.',
  };

  const planning: Planning = {
    id: rawPlanning.id,
    teacherId: rawPlanning.teacher_id || rawPlanning.teacherId || 'teacher-default',
    uacName: rawPlanning.uac_name || rawPlanning.uacName || 'Unidad de Aprendizaje Curricular',
    semester: rawPlanning.semester || 1,
    component: rawPlanning.component || 'fundamental',
    curriculumName: rawPlanning.curriculum_name || rawPlanning.curriculumName || '',
    paecContext: rawPlanning.paec_context || rawPlanning.paecContext || '',
    extractedData: rawPlanning.extracted_data || rawPlanning.extractedData || null,
    contentJson: rawPlanning.content_json || rawPlanning.contentJson || null,
    status: rawPlanning.status || 'draft',
    createdAt: rawPlanning.created_at || rawPlanning.createdAt || new Date(),
    updatedAt: rawPlanning.updated_at || rawPlanning.updatedAt || new Date(),
    metodologiaActiva: rawPlanning.metodologia_activa || rawPlanning.metodologiaActiva || undefined,
    evaluationJson: rawPlanning.evaluation_json || rawPlanning.evaluationJson || null,
    sequenceJson: rawPlanning.sequence_json || rawPlanning.sequenceJson || null,
  };

  const curricularBlocks = resolveCurricularBlocks(planning.contentJson, rawPlanning || planning);
  const targetBlock = curricularBlocks[blockIndex];
  const currentBlockActivity = targetBlock?.activities[0] || planning.contentJson?.sectionIV?.activities?.[blockIndex];
  const blockName = targetBlock?.title || currentBlockActivity?.name || `Bloque ${blockIndex + 1}`;

  // ── Construcción de PlanningActivities para alineación guía ↔ planeación ──
  const planningActivities: PlanningActivities | undefined = targetBlock
    ? {
        apertura: {
          description: targetBlock.activities.map(a => a.apertura?.activities).filter(Boolean).join(' · '),
          processes: targetBlock.activities.map(a => a.apertura?.processes).filter(Boolean).join(' · '),
          materials: targetBlock.activities.map(a => a.apertura?.materials).filter(Boolean).join(' · '),
        },
        ejecucion: {
          description: targetBlock.activities.map(a => a.ejecucion?.activities).filter(Boolean).join(' · '),
          processes: targetBlock.activities.map(a => a.ejecucion?.processes).filter(Boolean).join(' · '),
          materials: targetBlock.activities.map(a => a.ejecucion?.materials).filter(Boolean).join(' · '),
        },
        conclusion: {
          description: targetBlock.activities.map(a => a.conclusion?.activities).filter(Boolean).join(' · '),
          processes: targetBlock.activities.map(a => a.conclusion?.processes).filter(Boolean).join(' · '),
          materials: targetBlock.activities.map(a => a.conclusion?.materials).filter(Boolean).join(' · '),
        },
        saberes: targetBlock.saberes || currentBlockActivity?.saberes,
        contenidoFormativo: targetBlock.contenidoFormativo || currentBlockActivity?.contenidoFormativo,
        methodology: targetBlock.methodology || currentBlockActivity?.methodology || planning.metodologiaActiva || undefined,
      }
    : undefined;

  // ── Fase 2: Extracción de Contexto Curricular Oficial ───────────────────
  await notifyProgress({
    phase: 'blueprint',
    currentStep: 'Estructurando contexto normativo y aprendizajes de trayectoria...',
    percent: 20,
  });

  const weeklyHours = resolveWeeklyHours(rawPlanning || planning, options.customHours);
  const budget = computeContentBudget(weeklyHours);

  const curriculumContext = extractCurriculumContext({
    uacName: planning.uacName,
    semester: planning.semester,
    subsystem: teacherContext.subsystem,
    component: planning.component,
    teacherContext,
    weeklyHours,
  });

  // ── Fase 3: Blueprint de Dosificación y Clustering de Misiones ─────────
  await notifyProgress({
    phase: 'blueprint',
    currentStep: 'Diseñando misiones pedagógicas sesión por sesión...',
    percent: 30,
  });

  // No se reutilizan extras previos: la regeneración debe producir instrumentos
  // frescos y evitar heredar rúbricas/checklists contaminados de versiones anteriores.
  const blueprint = buildBlockBlueprint({
    blockIndex,
    blockName,
    planning,
    curriculum: curriculumContext,
    hasExistingExtras: false,
  });

  const deterministicPlanTimestamp =
    options.generatedAt ||
    (rawPlanning.updated_at instanceof Date
      ? rawPlanning.updated_at.toISOString()
      : typeof rawPlanning.updated_at === 'string' && rawPlanning.updated_at
        ? rawPlanning.updated_at
        : rawPlanning.updatedAt instanceof Date
          ? rawPlanning.updatedAt.toISOString()
          : typeof rawPlanning.updatedAt === 'string' && rawPlanning.updatedAt
            ? rawPlanning.updatedAt
            : '1970-01-01T00:00:00.000Z');
  const workbookGeneratedAt = options.generatedAt || new Date().toISOString();

  // ── Fase 3.5 (PR 5.1): Selector determinista pre-writers ($0 IA) ─────────
  const diversifiedRollout = resolveDiversifiedEvaluationRollout({
    planningId,
    teacherId: planning.teacherId,
    uacName: planning.uacName,
    explicitOverride: options.diversifiedEvaluation,
  });
  const preWriterEvaluationPlan = diversifiedRollout.enabled
    ? selectBlockEvaluationPlan({
        blueprint,
        planning,
        curriculum: curriculumContext,
        generatedAt: deterministicPlanTimestamp,
      })
    : null;
  const preWriterSummativeCatalog = preWriterEvaluationPlan
    ? obtenerInstrumentoPorId(preWriterEvaluationPlan.blockSummative.instrumentId)
    : undefined;

  // ── Fase 3.6 (PR 5.2): Diseño Inverso SemesterProjectBackbone (1 -> 3 -> N) ─
  const backboneRollout = resolveProjectBackboneRollout({
    planningId,
    teacherId: planning.teacherId,
    uacName: planning.uacName,
    cct: identidadEscolar.cct,
    blockIndex,
    explicitOverride: options.projectBackbone,
  });
  const isPremiumTeacher =
    (diversifiedRollout.enabled || backboneRollout.enabled) &&
    typeof aiProvider.resolveUserIsPremium === 'function'
      ? await aiProvider.resolveUserIsPremium(planning.teacherId).catch(() => false)
      : false;

  let semesterBackbone: SemesterProjectBackbone | null = null;
  let activeProjectSlice: BlockProjectSlice | null = null;
  let piecesByMissionIndex = new Map<number, SessionProjectPiece[]>();
  const blueprintStartSession =
    blueprint.sessions.length > 0
      ? Math.min(...blueprint.sessions.map((s) => s.sessionNum))
      : 1;

  if (backboneRollout.enabled) {
    const backboneResult = await generateOrReuseSemesterProjectBackbone({
      planning,
      paecContext: teacherContext.paecProjectName,
      sessionsPerBlockOverride: budget.sessionsPerBlock,
      generatedAt: deterministicPlanTimestamp,
      signal: options.signal,
      isPremium: isPremiumTeacher,
      remainingBudgetMs: Math.max(10_000, MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime)),
    });
    semesterBackbone = backboneResult.backbone;
    const rawSlice = extractBlockProjectSlice(semesterBackbone, blockIndex);
    activeProjectSlice = linkSliceWithEvaluationPlan(
      rawSlice,
      preWriterEvaluationPlan,
      blueprintStartSession
    );
    piecesByMissionIndex = assignProjectPiecesToMissions(blueprint.missions, activeProjectSlice, {
      startSession: blueprintStartSession,
    });
  }

  // ── Fase 4: Semilla Canónica (opt-in, solo con semillas auditadas) ─────
  // Por defecto NO se reutilizan semillas: una semilla vieja puede reinyectar
  // contenido contaminado aunque el writer genere el resto del bloque.
  let canonicalSeed: CanonicalSeed | null = null;
  if (options.allowCanonicalSeedReuse === true) {
    try {
      const seedTopic =
        blueprint.missions[0]?.sessionTopic ||
        blueprint.missions[blueprint.missions.length - 1]?.sessionTopic ||
        blockName;
      canonicalSeed = await findCanonicalSeed(
        curriculumContext.uacName,
        seedTopic,
        curriculumContext.subsystem
      );
      if (canonicalSeed && canonicalSeed.id) {
        await incrementSeedUsage(canonicalSeed.id);
      }
    } catch (seedErr) {
      logger.warn('[orchestrator] Error al buscar semilla canónica:', { error: String(seedErr) });
    }
  }

  // ── Fase 5: Preparación de Inputs para los 4 Redactores ────────────────
  const resolvedConcurrency = await resolveWriterConcurrency(async () =>
    typeof aiProvider.getActiveKeyPoolSize === 'function'
      ? aiProvider.getActiveKeyPoolSize(false)
      : 2
  );
  // Sin override explícito, acotar a 2 evita ráfagas si las claves comparten proyecto/RPM.
  const hasExplicitConcurrency = Number.isFinite(Number(process.env.BOOK_WRITER_MAX_CONCURRENCY));
  const maxConcurrency = hasExplicitConcurrency
    ? resolvedConcurrency
    : Math.min(2, resolvedConcurrency);
  const scheduler = createWriterScheduler({
    maxConcurrency,
    jitterMs: process.env.NODE_ENV === 'test' ? 0 : 400,
    minSpacingMs: process.env.NODE_ENV === 'test' ? 0 : 450,
    breaker:
      process.env.NODE_ENV === 'test'
        ? undefined
        : { threshold: 2, baseCooldownMs: 12_000, maxCooldownMs: 45_000 },
    signal: options.signal,
  });
  const requiredCurricularTerms = extractRequiredCurricularTerms(planningActivities);
  const partitionedTerms = partitionRequiredTerms(requiredCurricularTerms);

  // Capa de Conocimiento SEP (editorial): solo metodológico/curricular, con
  // presupuesto reducido porque el bloque se inyecta en cada paquete de sesiones.
  const editorialKnowledge = await getInstitutionalContext('editorial', { maxTokens: 600, contextId: `editorial:${String((planning as { id?: string }).id ?? 'default-context')}:${blockIndex}` });

  const effectiveMissionBudgets = resolveMissionBudgetsForBlueprint(budget, blueprint.missions);
  const budgetDeadlineMs = startTime + MAX_ORCHESTRATOR_BUDGET_MS;

  const baseWriterInput: WriterInput = {
    planning,
    blockIndex,
    blockName,
    sessions: blueprint.sessions,
    missions: blueprint.missions,
    canonicalSeed: canonicalSeed || undefined,
    paecContext: curriculumContext.paecConnection.communityProblem || planning.paecContext || 'Problema comunitario escolar',
    studentProfile: curriculumContext.studentProfile.contextDescription,
    subsystem: curriculumContext.subsystem,
    uacName: planning.uacName,
    component: planning.component,
    curriculumName: planning.curriculumName,
    targetWords: effectiveMissionBudgets.foundation.targetWords,
    planningActivities,
    signal: options.signal,
    scheduler,
    budgetDeadlineMs,
    institutionalContext: editorialKnowledge.block || undefined,
  };

  // ── Fase 6: Redacción Concurrente Acotada (Scheduler + Sharding) ───────
  await notifyProgress({
    phase: 'writing',
    currentStep: 'Redactando concurrentemente las 4 dimensiones del libro...',
    percent: 35,
  });

  const resolveWriterBackboneContext = (
    writerType: WriterOutput['type']
  ): WriterInput['blockProjectBackbone'] => {
    if (!semesterBackbone || !activeProjectSlice) return undefined;
    const targetMission =
      blueprint.missions.find((m) => m.missionType === writerType) ?? blueprint.missions[0];
    const assignedPieces = targetMission
      ? piecesByMissionIndex.get(targetMission.missionIndex) ?? []
      : [];
    return {
      semesterProjectTitle: semesterBackbone.semesterProjectTitle,
      blockMilestoneTitle: activeProjectSlice.blockMilestoneTitle,
      blockDeliverableName: activeProjectSlice.blockDeliverableName,
      assemblySummary: activeProjectSlice.assemblySummary,
      assignedPieces,
      startSession: blueprintStartSession,
    };
  };

  const buildWriterInput = (
    writerType: WriterOutput['type'],
    requiredTerms: string[]
  ): WriterInput => ({
    ...baseWriterInput,
    targetWords: effectiveMissionBudgets[writerType].targetWords,
    requiredTerms,
    alignmentDirective: options.retryDirectivesByWriter?.[writerType],
    previousOutput: options.surgicalSessionDirectivesByWriter?.[writerType]
      ? writerOutputs.find((output) => output.type === writerType)
      : undefined,
    surgicalSessionDirectives: options.surgicalSessionDirectivesByWriter?.[writerType],
    cachedSessionPlans: options.previousPartialSessionPlans?.[writerType],
    blockProjectBackbone: resolveWriterBackboneContext(writerType),
    diversifiedEvaluationHint:
      writerType === 'evaluation' && preWriterEvaluationPlan
        ? {
            blockSummativeId: preWriterEvaluationPlan.blockSummative.instrumentId,
            blockSummativeName: preWriterEvaluationPlan.blockSummative.instrumentName,
            blockSummativeType: preWriterEvaluationPlan.blockSummative.extraType,
            dimensiones: preWriterSummativeCatalog?.dimensionesBase ?? [],
          }
        : undefined,
    onPartialSessionPlans: options.onPartialSessionPlansCheckpoint
      ? (plans) => options.onPartialSessionPlansCheckpoint!(writerType, plans)
      : undefined,
    cachedNarrativeRaw: options.previousPartialNarratives?.[writerType],
    onPartialNarrative: options.onPartialNarrativeCheckpoint
      ? (rawNarrativeJson) => options.onPartialNarrativeCheckpoint!(writerType, rawNarrativeJson)
      : undefined,
  });

  const writerTasks = [
    {
      type: 'foundation' as const,
      fn: () =>
        generateFoundationMission(buildWriterInput('foundation', partitionedTerms.foundation)),
    },
    {
      type: 'lab' as const,
      fn: () => generateLabMission(buildWriterInput('lab', partitionedTerms.lab)),
    },
    {
      type: 'project' as const,
      fn: () => generateProjectMission(buildWriterInput('project', partitionedTerms.project)),
    },
    {
      type: 'evaluation' as const,
      fn: () =>
        generateEvaluationSection(buildWriterInput('evaluation', partitionedTerms.evaluation)),
    },
  ];

  const surgicalWriterTypes = new Set(
    Object.entries(options.surgicalSessionDirectivesByWriter ?? {})
      .filter(([, directives]) => directives && directives.size > 0)
      .map(([type]) => type)
  );
  const expandOnly = options.expandOnly === true && writerOutputs.length >= 4;
  const pendingWriterTasks = expandOnly
    ? []
    : writerTasks.filter(
        (task) =>
          surgicalWriterTypes.has(task.type) ||
          !writerOutputs.some((output) => output.type === task.type)
      );

  const WRITER_PROGRESS_STEPS = [35, 45, 55, 65] as const;
  const remainingTimeMs = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
  if (pendingWriterTasks.length > 0 && remainingTimeMs < 30_000) {
    throw new Error(
      `[orchestrator] Presupuesto crítico antes de iniciar redactores (${Math.round(remainingTimeMs / 1000)}s restantes). ` +
        'Se aborta el bloque sin fallback sintético; el job debe reintentarse.'
    );
  }

  const settledWriters = await Promise.allSettled(
    pendingWriterTasks.map(async (task) => {
      if (options.signal?.aborted) {
        throw new Error('Operación cancelada por signal.');
      }
      const out = await runWriterSafely(task.type, task.fn);
      upsertWriterOutput(out);
      await persistCheckpoint();
      const completedCount = writerOutputs.length;
      const stepPercent = WRITER_PROGRESS_STEPS[Math.min(3, Math.max(0, completedCount - 1))];
      await notifyProgress({
        phase: 'writing',
        currentStep: `Redactor ${task.type} completado (${completedCount}/4 dimensiones)...`,
        percent: stepPercent,
      });
      return out;
    })
  );

  const firstRejected = settledWriters.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstRejected) {
    logger.error('[Orchestrator] Redactor falló; se aborta sin fallback sintético:', firstRejected.reason);
    throw firstRejected.reason;
  }

  // ── Fase 7: Zona de Depuración y Resiliencia ────────────────────────────
  await notifyProgress({
    phase: 'troubleshooting',
    currentStep: 'Generando matriz formativa "¿Qué hacer si falla?"...',
    percent: 70,
  });

  const allWarnings = writerOutputs.flatMap((w) => w.warnings);
  const sampleTopics = blueprint.missions.map((m) => m.sessionTopic);

  const troubleshootMatrix = await generateTroubleshootingMatrix({
    uacName: planning.uacName,
    subsystem: curriculumContext.subsystem,
    blockName,
    teacherId: planning.teacherId,
    canonicalSeed: canonicalSeed || undefined,
    writerWarnings: allWarnings,
    sampleTopics,
    component: planning.component,
    curriculumName: planning.curriculumName,
    signal,
    remainingBudgetMs: Math.max(1000, MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime)),
  });

  // ── Fase 8: Validación de Calidad y Reintentos Dirigidos ────────────────
  await notifyProgress({
    phase: 'validating',
    currentStep: 'Auditando estándares pedagógicos y volumen de palabras...',
    percent: 85,
  });

  let validation = validateBlockGuideQuality({
    writerOutputs,
    subsystem: curriculumContext.subsystem,
    targetWords: budget.targetWords,
  });

  const compactOversizedIfNeeded = async (stage: 'pre-expansion' | 'post-expansion') => {
    const compaction = compactOversizedSessionPlans({
      writerOutputs,
      missionBudgets: effectiveMissionBudgets,
      blockTargetWords: budget.targetWords,
      subsystem: curriculumContext.subsystem,
      // Solo intervenir cuando el exceso ya supera la tolerancia del gate.
      triggerWords: Math.round(budget.targetWords.max * 1.1),
    });
    if (compaction.removedWords <= 0) return compaction;

    logger.warn(
      `[orchestrator] Compactación determinista ${stage}: ${compaction.compactedPlans} planes ajustados, ` +
        `-${compaction.removedWords} palabras para respetar el máximo formal (${budget.targetWords.max}).`
    );
    validation = validateBlockGuideQuality({
      writerOutputs,
      subsystem: curriculumContext.subsystem,
      targetWords: budget.targetWords,
    });
    await persistCheckpoint();
    return compaction;
  };

  // Si hay redactores reintentables, ejecutar reintentos específicos (máx 1 por redactor).
  // En expandOnly se conservan los 4 redactores del checkpoint: la recuperación
  // es exclusivamente por expansión dirigida de sesiones deficientes (Fase 8.7).
  if (validation.retryableWriters.length > 0 && !expandOnly) {
    for (const writerType of validation.retryableWriters) {
      const remainingBudget = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
      if (remainingBudget < 45_000 || signal?.aborted) {
        logger.warn(
          `[orchestrator] Presupuesto de tiempo agotado para reintentos (${Math.round(remainingBudget / 1000)}s restantes < 45s). Ensamblando libro con contenido existente para evitar timeout de Vercel.`
        );
        break;
      }

      const current = writerOutputs.find((w) => w.type === writerType);
      const currentWords = current?.wordCount || 0;
      const targetMin = effectiveMissionBudgets[writerType].targetWords.min;
      const hasPlaceholderFailure =
        Boolean(validation.writersWithPlaceholders?.includes(writerType)) ||
        Boolean(current && hasIncompletePlaceholderInValue(current.section));
      if (currentWords >= targetMin && !hasPlaceholderFailure) {
        logger.info(`[orchestrator] Redactor ${writerType} ya cumple con el mínimo (${currentWords} >= ${targetMin}); omitiendo reintento.`);
        continue;
      }

      let attempts = 0;
      let improved = false;

      while (attempts < maxRetries && !improved) {
        const remainingForAttempt = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
        if (remainingForAttempt < 45_000 || signal?.aborted) {
          logger.warn(
            `[orchestrator] Presupuesto insuficiente para intento ${attempts + 1} de ${writerType} (${Math.round(remainingForAttempt / 1000)}s < 45s). Omitiendo.`
          );
          break;
        }

        attempts++;
        logger.info(
          `[orchestrator] Reintentando ${writerType} (Intento ${attempts}/${maxRetries}, actual: ${currentWords}, meta mínima: ${targetMin}${hasPlaceholderFailure ? ', motivo: placeholders' : ''})...`
        );

        try {
          const deficit = Math.max(0, targetMin - currentWords);
          const expansionDirective = hasPlaceholderFailure
            ? `[REQUISITO CRÍTICO ANTI-PLACEHOLDERS]: El borrador previo contenía marcadores incompletos o placeholders ([completar], [placeholder], [...], etc.). Redacta todos los campos íntegros y completos en español sin abreviaturas truncadas ni corchetes vacíos, respetando el Contrato Canónico V3 y al menos ${targetMin} palabras.`
            : deficit > 0
              ? `[REQUISITO CRÍTICO DE EXPANSIÓN EDITORIAL]: El borrador previo tuvo ${currentWords} palabras y fue insuficiente para el presupuesto formal (faltan al menos ${deficit} palabras para el mínimo de ${targetMin}). Conserva la estructura del contrato canónico V2 y expande cada sesión con contenido teórico real, ejemplo resuelto completo, prácticas con solución y síntesis visual. Desarrolla las operaciones, fórmulas y criterios de verificación sin omitir pasos; prohíbe el relleno genérico, la repetición y las frases de transición vacías.`
              : undefined;

          const writerSpecificInput: WriterInput = {
            ...baseWriterInput,
            targetWords: effectiveMissionBudgets[writerType].targetWords,
            alignmentDirective: expansionDirective,
            blockProjectBackbone: resolveWriterBackboneContext(writerType),
          };

          let reRunOutput: WriterOutput;
          if (writerType === 'foundation') reRunOutput = await generateFoundationMission(writerSpecificInput);
          else if (writerType === 'lab') reRunOutput = await generateLabMission(writerSpecificInput);
          else if (writerType === 'project') reRunOutput = await generateProjectMission(writerSpecificInput);
          else reRunOutput = await generateEvaluationSection(writerSpecificInput);

          const idx = writerOutputs.findIndex((w) => w.type === writerType);
          if (idx !== -1) {
            const current = writerOutputs[idx];
            const cleanedPlaceholders =
              hasPlaceholderFailure &&
              !hasIncompletePlaceholderInValue(reRunOutput.section) &&
              reRunOutput.wordCount >= Math.round(targetMin * 0.9);
            const wordsImproved = reRunOutput.wordCount > current.wordCount;
            if ((wordsImproved || cleanedPlaceholders) && reRunOutput.qualityScore >= 70) {
              writerOutputs[idx] = reRunOutput;
              improved = true;
              await persistCheckpoint();
              logger.info(`[orchestrator] Reintento de ${writerType} EXITOSO: ${current.wordCount} -> ${reRunOutput.wordCount} palabras${cleanedPlaceholders ? ' (placeholders eliminados)' : ''}.`);
            } else {
              logger.info(`[orchestrator] Reintento de ${writerType} descartado: no mejoró el volumen (${reRunOutput.wordCount} <= ${current.wordCount}) o calidad insuficiente (${reRunOutput.qualityScore} < 70).`);
            }
          }
        } catch (retryErr) {
          logger.warn(`[orchestrator] Falló reintento de ${writerType}:`, { error: String(retryErr) });
        }
      }
    }

    // Re-validar después de los reintentos
    validation = validateBlockGuideQuality({
      writerOutputs,
      subsystem: curriculumContext.subsystem,
      targetWords: budget.targetWords,
    });
  }

  // ── Fase 8.5: Alineación DURA planeación ↔ libro (verificación + 1 reintento) ──
  await notifyProgress({
    phase: 'validating',
    currentStep: 'Verificando alineación dura planeación ↔ contenido del libro...',
    percent: 92,
  });

  const alignmentSource = () => ({
    missions: writerOutputs.map((w) => w.section).filter(Boolean),
    evaluationSection: writerOutputs.find((w) => w.type === 'evaluation')?.evaluationSection ?? null,
    projectSection: writerOutputs.find((w) => w.type === 'project')?.projectSection ?? null,
  });

  let alignmentReport = evaluatePlanningContentAlignment(alignmentSource(), planningActivities);

  if (!alignmentReport.pass && planningActivities) {
    const missingTerms = extractMissingTerms(alignmentReport);
    if (missingTerms.length > 0) {
      const remainingForAlign = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
      if (remainingForAlign < 45_000 || signal?.aborted) {
        logger.warn(`[orchestrator] Presupuesto de tiempo agotado para reintento de alineación (${Math.round(remainingForAlign / 1000)}s restantes < 45s). Continuando con ensamblado.`);
      } else {
        const alignmentDirective =
          'TERMINOS OBLIGATORIOS DE LA PLANEACION (reproduce su redaccion original en tu seccion): ' +
          missingTerms.join(' | ');

        const alignTasks = (['foundation', 'lab', 'project', 'evaluation'] as const)
          .map((writerType) => {
            const idx = writerOutputs.findIndex((w) => w.type === writerType);
            if (idx === -1) return null;
            const own = writerOutputs[idx];
            const ownCorpus =
              sectionCorpus(own.section) +
              ' ' +
              sectionCorpus(own.evaluationSection ?? own.projectSection ?? null);
            const lacking = missingTerms.filter((t) => !corpusCoversTerm(ownCorpus, t));
            if (lacking.length === 0) return null;
            return { writerType, own, lacking };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        await Promise.allSettled(
          alignTasks.map(async ({ writerType, own, lacking }) => {
            const remainingInLoop = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
            if (remainingInLoop < 45_000 || signal?.aborted) {
              logger.warn('[orchestrator] Presupuesto de tiempo agotado en reparación de alineación. Continuando con ensamblado.');
              return;
            }
            logger.info(`[orchestrator] Reparación quirúrgica de alineación para ${writerType} (faltan ${lacking.length} términos)...`);
            try {
              const surgicalSessionTerms = assignTermsToSessions(
                lacking,
                own.section?.coveredSessions ?? []
              );
              const alignInput: WriterInput = {
                ...baseWriterInput,
                targetWords: effectiveMissionBudgets[writerType].targetWords,
                alignmentDirective,
                blockProjectBackbone: resolveWriterBackboneContext(writerType),
                previousOutput: own,
                surgicalSessionTerms,
              };
              let reRun: WriterOutput;
              if (writerType === 'foundation') reRun = await generateFoundationMission(alignInput);
              else if (writerType === 'lab') reRun = await generateLabMission(alignInput);
              else if (writerType === 'project') reRun = await generateProjectMission(alignInput);
              else reRun = await generateEvaluationSection(alignInput);
              if (reRun.qualityScore >= own.qualityScore) {
                upsertWriterOutput(reRun);
                await persistCheckpoint();
              }
            } catch (alignErr) {
              logger.warn(`[orchestrator] Falló reintento de alineación de ${writerType}:`, { error: String(alignErr) });
            }
          })
        );

        // Re-validar volumen/calidad y re-medir alineación tras el reintento
        validation = validateBlockGuideQuality({
          writerOutputs,
          subsystem: curriculumContext.subsystem,
          targetWords: budget.targetWords,
        });
        alignmentReport = evaluatePlanningContentAlignment(alignmentSource(), planningActivities);
      }
    }
  }

  if (!alignmentReport.pass) {
    logger.warn(`[Orchestrator] Alineación planeación↔libro bajo umbral: ${alignmentReport.summary}`);
  }

  await compactOversizedIfNeeded('pre-expansion');

  if (options.expandDeficientSessions || expandOnly) {
    const remainingForExpansion = MAX_ORCHESTRATOR_BUDGET_MS - (Date.now() - startTime);
    const expansionBudgetFloorMs = expandOnly ? 30_000 : 60_000;
    if (remainingForExpansion > expansionBudgetFloorMs && !signal?.aborted) {
      await notifyProgress({
        phase: 'validating',
        currentStep: expandOnly
          ? 'Expandiendo planes de sesión deficientes desde el checkpoint (sin regenerar redactores)...'
          : 'Expandiendo sesiones deficientes con una pasada editorial dirigida...',
        percent: 93,
      });
      const expansion = await expandDeficientSessionPlans({
        writerOutputs,
        missionBudgets: effectiveMissionBudgets,
        blockTargetWords: budget.targetWords,
        uacName: planning.uacName,
        blockName,
        subsystem: curriculumContext.subsystem,
        teacherId: planning.teacherId,
        signal,
        remainingBudgetMs: remainingForExpansion,
        minRemainingBudgetMs: expansionBudgetFloorMs,
        failOnDeficit: true,
      });
      if (expansion.expandedPlans > 0) {
        logger.info(
          `[Orchestrator] Expansión dirigida: ${expansion.expandedPlans} planes, +${expansion.addedWords} palabras.`
        );
        validation = validateBlockGuideQuality({
          writerOutputs,
          subsystem: curriculumContext.subsystem,
          targetWords: budget.targetWords,
        });
        await persistCheckpoint();
      }
    }
  }

  // ── Fase 9: Ensamblado del ActiveWorkTextbook ───────────────────────────
  await compactOversizedIfNeeded('post-expansion');

  const finalization = finalizeSessionPlans({
    writerOutputs,
    missionBudgets: effectiveMissionBudgets,
    subsystem: curriculumContext.subsystem,
    blockTargetMinWords: budget.targetWords.min,
    failOnDeficit: true,
    failOnMissingPractice: true,
    failOnMissingAplicacionResuelta: true,
    requireAplicacionResuelta: true,
  });
  if (finalization.repairedFields > 0) {
    logger.warn(
      `[orchestrator] Cierre editorial determinista: ${finalization.repairedFields} campos reparados.`
    );
    validation = validateBlockGuideQuality({
      writerOutputs,
      subsystem: curriculumContext.subsystem,
      targetWords: budget.targetWords,
    });
    await persistCheckpoint();
  }

  await reportProgress(planningId, blockIndex, {
    phase: 'assembling',
    currentStep: 'Compilando libro de trabajo activo y tabla de contenido...',
    percent: 95,
  });

  const foundationOut = writerOutputs.find((w) => w.type === 'foundation')!;
  const labOut = writerOutputs.find((w) => w.type === 'lab')!;
  const projectOut = writerOutputs.find((w) => w.type === 'project')!;
  const evalOut = writerOutputs.find((w) => w.type === 'evaluation')!;

  // Inyectar matriz de resiliencia en la misión de laboratorio
  if (labOut.section) {
    labOut.section.troubleshooting = troubleshootMatrix;
  }

  const missions: MissionSection[] = [
    foundationOut.section,
    labOut.section,
    projectOut.section,
    evalOut.section,
  ].filter(Boolean);

  // Fail-closed: el proyecto y la evaluación DEBEN venir del writer con
  // contenido específico. No se sustituyen por plantillas genéricas.
  if (!projectOut.projectSection) {
    throw new Error(
      `[BlockIntegrity] ProjectWriter no entregó projectSection para el bloque ${blockIndex} de "${planning.uacName}". ` +
        'No se persiste una plantilla genérica; reintente el bloque.'
    );
  }
  const rawProjectPhases = projectOut.projectSection.phases;
  if (!Array.isArray(rawProjectPhases) || rawProjectPhases.length === 0) {
    throw new Error(
      `[BlockIntegrity] ProjectWriter entregó phases ausente o vacío para el bloque ${blockIndex} de "${planning.uacName}". ` +
        'No se persiste un proyecto sin fases; reintente el bloque.'
    );
  }
  const invalidProjectPhases = rawProjectPhases
    .map((ph, idx) => {
      const hasTitle = Boolean(ph && typeof ph.title === 'string' && ph.title.trim().length >= 2);
      const hasInstructions = Boolean(
        ph && typeof ph.instructions === 'string' && ph.instructions.trim().length >= 3
      );
      if (hasTitle && hasInstructions) return null;
      const label = hasTitle ? ph.title.trim() : `Fase #${(ph && ph.phaseNum) || idx + 1}`;
      if (!hasTitle && !hasInstructions) return `${label} (sin title ni instructions)`;
      return !hasTitle ? `${label} (sin title)` : `${label} (sin instructions)`;
    })
    .filter((entry): entry is string => entry !== null);
  if (invalidProjectPhases.length > 0) {
    throw new Error(
      `[BlockIntegrity] ProjectWriter entregó fase(s) incompletas para el bloque ${blockIndex} de "${planning.uacName}" ` +
        `(${invalidProjectPhases.join(', ')}). No se persiste un proyecto incompleto; reintente el bloque.`
    );
  }
  if (!evalOut.evaluationSection) {
    throw new Error(
      `[BlockIntegrity] EvaluationWriter no entregó evaluationSection para el bloque ${blockIndex} de "${planning.uacName}". ` +
        'No se persiste una rúbrica genérica; reintente el bloque.'
    );
  }

  const projectSection: ProjectSection = projectOut.projectSection;
  const evaluationSection: EvaluationSection = evalOut.evaluationSection;

  if (activeProjectSlice) {
    assertBlockProjectBackboneCoherence({
      slice: activeProjectSlice,
      missions,
      projectSection,
      diversifiedPlan: null,
      startSession: blueprintStartSession,
    });
  }

  if (validation.accepted && validation.qualityWarning) {
    logger.warn(
      `[Orchestrator] Bloque ${blockIndex} aceptado con advertencia editorial: ` +
        `${validation.warnings.join(' || ') || 'sin detalle'}`
    );
  }

  const totalWords = validation.totalWordCount;
  // Estimación transparente y real basada en densidad editorial de texto y espacios de trabajo:
  const totalPages = Math.max(1, Math.round(totalWords / WORDS_PER_PAGE));

  const tableOfContents = missions.map((m, idx) => ({
    missionIndex: idx + 1,
    title: m.title,
    sessionsRange: `Sesiones ${m.coveredSessions?.join(', ') || 'N/A'}`,
    pageEstimate: Math.max(4, Math.round(m.wordCount / WORDS_PER_PAGE)),
  }));

  // Extraer todas las sesiones cubiertas y planes de sesión para validar cobertura
  const coveredSessionNumbers = Array.from(
    new Set(
      missions.flatMap((m) => [
        ...(m.coveredSessions || []),
        ...((m.sessionPlans || []).map((sp) => sp.sessionNumber)),
      ])
    )
  ).sort((a, b) => a - b);

  const allSessionPlans = missions.flatMap((m) => m.sessionPlans || []);
  const genericContentIssues = findGenericContent(
    { missions, projectSection, evaluationSection },
    'block'
  );
  const fallbackWords = detectFallbackWords(allSessionPlans, planning.uacName, {
    component: planning.component,
    curriculumName: planning.curriculumName || undefined,
  });
  const aiWords = Math.max(0, totalWords - fallbackWords);

  const coverageReport = validateSessionCoverage({
    sessions: coveredSessionNumbers.map((sessionNumber) => {
      const sp = allSessionPlans.find((p) => p.sessionNumber === sessionNumber);
      return { sessionNumber, isFallback: sp?.isFallback };
    }),
    expectedSessionsCount: budget.sessionsPerBlock,
    totalWords,
    fallbackWords,
    budget,
  });

  const crossContaminationReport = validateBlockCrossContamination(
    missions,
    planning.uacName,
    planning.component,
    planning.curriculumName,
    '',
    false
  );
  if (!crossContaminationReport.clean) {
    logger.error(`[Orchestrator] Contaminación cruzada detectada en bloque ${blockIndex}: ${crossContaminationReport.summary}`, {
      issues: crossContaminationReport.issues,
    });
    throw new Error(
      `[CrossContamination] El bloque ${blockIndex} de "${planning.uacName}" contiene contenido de otra disciplina. ` +
        `${crossContaminationReport.summary} ` +
        `Campos: ${crossContaminationReport.issues
          .slice(0, 8)
          .map((issue) => `${issue.field}: ${issue.forbiddenTerm}`)
          .join(' | ')}`
    );
  }

  // Gate fail-closed: no se persiste un bloque con fallback, sesiones incompletas,
  // presupuesto fuera de rango, calidad insuficiente o desalineación con la planeación.
  const integrityBlockers: string[] = [];
  if (genericContentIssues.length > 0) {
    integrityBlockers.push(
      `contenido_genérico=${genericContentIssues.length} (${genericContentIssues
        .slice(0, 5)
        .map((issue) => `${issue.path}: ${issue.label}`)
        .join(' | ')})`
    );
  }
  if (fallbackWords > 0) {
    integrityBlockers.push(`fallbackWords=${fallbackWords} (debe ser 0)`);
  }
  if (!coverageReport.allSessionsPresent) {
    integrityBlockers.push(
      `sesiones=${coverageReport.sessionsCovered}/${coverageReport.sessionsExpected} (deben estar completas)`
    );
  }
  // Tolerancia editorial flexible (±10%): absorbe variaciones de tokenización
  // y riqueza técnica de la IA sin descartar libros extensos de alta calidad.
  const minAllowedWords = Math.round(budget.targetWords.min * 0.90);
  const maxAllowedWords = Math.round(budget.targetWords.max * 1.10);
  const wordsWithinEditorialTolerance =
    fallbackWords === 0 &&
    coverageReport.aiWords >= minAllowedWords &&
    coverageReport.aiWords <= maxAllowedWords;

  if (!wordsWithinEditorialTolerance) {
    integrityBlockers.push(
      `palabras_ai=${coverageReport.aiWords}/${budget.targetWords.min}-${budget.targetWords.max} (fuera de rango permitido con tolerancia editorial [${minAllowedWords}-${maxAllowedWords}])`
    );
  }
  if (!validation.accepted) {
    const qualityDetail = validation.warnings.slice(0, 4).join('; ') || 'sin detalle';
    integrityBlockers.push(`qualityScore=${validation.qualityScore} (no aceptado: ${qualityDetail})`);
  }
  if (!alignmentReport.pass) {
    integrityBlockers.push(`alineacion_planeacion=${alignmentReport.score} (${alignmentReport.summary})`);
  }
  if (integrityBlockers.length > 0) {
    logger.warn(
      `[Orchestrator] Validación final del bloque ${blockIndex}: ` +
        writerOutputs
          .map((w) => `${w.type}=${w.wordCount}w/${w.qualityScore}pts`)
          .join(' | ') +
        ` | warnings: ${validation.warnings.join(' || ') || 'ninguno'}`
    );
    throw new Error(
      `[BlockIntegrity] El bloque ${blockIndex} de "${planning.uacName}" no cumple el gate editorial: ` +
        `${integrityBlockers.join(' | ')}. No se persiste; reintente el bloque.`
    );
  }

  const blockContractVersion: ActiveWorkTextbook['contractVersion'] =
    allSessionPlans.length > 0 &&
    allSessionPlans.every((sp) => sp.contractVersion === 'v3' || Boolean(sp.aplicacionResuelta))
      ? 'v3'
      : 'v2';

  let diversifiedEvaluationDocs: EvaluationExtraDocumentDraft[] = [];
  let finalizedEvaluationSection: EvaluationSection = evaluationSection;

  if (diversifiedRollout.enabled && preWriterEvaluationPlan) {
    await notifyProgress({
      phase: 'validating',
      currentStep: 'Generando instrumentos diversificados y micro-evaluaciones de sesión...',
      percent: 96,
    });

    const generatedInstruments = await generateDiversifiedEvaluationInstruments({
      plan: preWriterEvaluationPlan,
      missions,
      projectSection,
      evaluationSection,
      planning,
      curriculum: curriculumContext,
      teacherId: planning.teacherId,
      isPremium: isPremiumTeacher,
      signal,
      budgetDeadlineMs,
    });

    const microResult = buildSessionMicroInstrumentsAndCompendium({
      plan: generatedInstruments.plan,
      missions,
      sessionPlans: allSessionPlans,
      blockName,
      uacName: planning.uacName,
      schoolName: identidadEscolar.schoolName,
      projectSlice: activeProjectSlice,
    });

    diversifiedEvaluationDocs = [
      ...generatedInstruments.documents,
      microResult.compendiumDocument,
    ];
    const renderedExtrasHash = computeEvaluationExtrasHash(diversifiedEvaluationDocs);

    const completeDiversifiedPlan: BlockEvaluationPlan = {
      ...generatedInstruments.plan,
      sessionMicroInstruments: microResult.microInstruments,
      microCompendiumTitle: microResult.compendiumDocument.title,
      microCompendiumHash: microResult.compendiumDocument.contentHash,
      renderedExtrasHash,
      generatedAt: deterministicPlanTimestamp,
    };

    assertValidBlockEvaluationPlan(completeDiversifiedPlan, budget.sessionsPerBlock, missions.length);
    if (activeProjectSlice) {
      assertBlockProjectBackboneCoherence({
        slice: activeProjectSlice,
        missions,
        projectSection,
        diversifiedPlan: completeDiversifiedPlan,
        startSession: blueprintStartSession,
      });
    }
    finalizedEvaluationSection = {
      ...evaluationSection,
      source: 'generated_fresh',
      diversifiedPlan: completeDiversifiedPlan,
    };
  }

  const projectBackboneRef: ProjectBackboneRef | undefined =
    semesterBackbone && activeProjectSlice
      ? buildProjectBackboneRef(semesterBackbone, (blockIndex as 0 | 1 | 2))
      : undefined;

  const activeWorkTextbook: ActiveWorkTextbook = {
    id: `wtb-${planningId}-b${blockIndex}`,
    planningId,
    blockIndex,
    blockName,
    version: 1, // saveBlockWorkbook se encargará de asignar la versión correlativa
    contractVersion: blockContractVersion,
    subsystem: curriculumContext.subsystem,
    methodology: planningActivities?.methodology || planning.metodologiaActiva || undefined,
    targetPages: budget.targetPages.ideal,
    totalPages,
    totalWords,
    aiWords,
    fallbackWords,
    sessionsPerBlock: budget.sessionsPerBlock,
    targetWords: budget.targetWords.ideal,
    pagesDelta: coverageReport.pagesDelta,
    wordsDelta: coverageReport.wordsDelta,
    coverageReport: {
      sessionsCovered: coverageReport.sessionsCovered,
      sessionsExpected: coverageReport.sessionsExpected,
      allSessionsPresent: coverageReport.allSessionsPresent,
      averageWordsPerSession: coverageReport.averageWordsPerSession,
      withinTargetRange: coverageReport.withinTargetRange,
      aiWords,
      fallbackWords,
    },
    generatedAt: workbookGeneratedAt,
    qualityScore: validation.qualityScore,
    qualityWarning:
      validation.qualityWarning ||
      !alignmentReport.pass ||
      !coverageReport.allSessionsPresent ||
      coverageReport.aiWords < budget.targetWords.min ||
      coverageReport.aiWords > maxAllowedWords ||
      fallbackWords > 0 ||
      !crossContaminationReport.clean ||
      Boolean(signal?.aborted),
    coverData: {
      title: `Cuaderno de Aprendizaje Activo: ${blockName}`,
      subtitle: `Misiones Didácticas Orientadas al Proyecto PAEC Comunitario`,
      subjectName: planning.uacName,
      semester: planning.semester,
      blockNumber: blockIndex + 1,
      teacherName: rawPlanning.content_json?.sectionI?.teacherName || teacher?.name || 'Docente Titular',
      schoolName: identidadEscolar.schoolName,
      cct: identidadEscolar.cct,
      paecProjectName: curriculumContext.paecConnection.projectName || planning.paecContext,
    },
    tableOfContents,
    missions,
    projectSection,
    evaluationSection: finalizedEvaluationSection,
    ...(projectBackboneRef ? { projectBackboneRef } : {}),
  };

  activeWorkTextbook.planningAlignment = {
    score: alignmentReport.score,
    pass: alignmentReport.pass,
    summary: alignmentReport.summary,
  };

  // Write-gate editorial (P0 / Fase A.1): sanitizar URLs de búsqueda antes de persistir o emitir
  const { sanitized: sanitizedWorkbook, replacedCount: sanitizedUrlsCount } =
    sanitizeWorkbookResourceUrls(activeWorkTextbook);
  if (sanitizedUrlsCount > 0) {
    logger.info(
      `[Orchestrator] Se sanearon ${sanitizedUrlsCount} URLs de búsqueda genérica en el workbook b${blockIndex}`
    );
  }
  const finalizedWorkbook = sanitizedWorkbook;
  if (diversifiedEvaluationDocs.length > 0) {
    attachTransientEvaluationDocuments(finalizedWorkbook, diversifiedEvaluationDocs);
  }
  if (activeProjectSlice) {
    attachTransientBlockProjectSlice(finalizedWorkbook, activeProjectSlice);
  }

  // ── Fase 10: Persistencia en DB con Versionamiento ─────────────────────
  // Si persistWorkbook es false (ej. ejecutado por el worker con persistencia única), el worker guardará al completar.
  const shouldPersist = options.persistWorkbook ?? (!options.jobId);
  if (shouldPersist) {
    if (!validation.accepted) {
      logger.warn(
        `[Orchestrator] Block ${blockIndex} NOT accepted: qualityScore=${validation.qualityScore}, words=${validation.totalWordCount}. Guardando con advertencia activa.`
      );
      finalizedWorkbook.qualityWarning = true;
    }
    if (finalizedWorkbook.evaluationSection?.diversifiedPlan) {
      const { cascadeBlockMaterials } = await import('./cascade-block-materials');
      const cascadeRes = await cascadeBlockMaterials(
        planningId,
        blockIndex,
        finalizedWorkbook,
        planning.teacherId,
        {
          jobId,
          leaseId,
          uacName: planning.uacName,
          component: planning.component,
          curriculumName: planning.curriculumName || undefined,
          failOnAnyError: true,
          persistWorkbookAtomically: true,
          diversifiedEvaluationDocuments: diversifiedEvaluationDocs,
        }
      );
      if (!cascadeRes.success) {
        throw new Error(
          `[Orchestrator] Persistencia atómica fail-closed abortada en bloque ${blockIndex}: ${cascadeRes.error || 'error desconocido'}`
        );
      }
    } else if (jobId) {
      await saveBlockWorkbook(planningId, blockIndex, finalizedWorkbook, jobId, leaseId);
    } else {
      await saveBlockWorkbook(planningId, blockIndex, finalizedWorkbook);
    }
  } else {
    if (!validation.accepted) {
      logger.warn(
        `[Orchestrator] Block ${blockIndex} NOT accepted: qualityScore=${validation.qualityScore}, words=${validation.totalWordCount}. Marcando advertencia activa.`
      );
      finalizedWorkbook.qualityWarning = true;
    }
  }

  // Si alcanzó estándar alto (qualityScore >= 80) y no existía semilla previa, guardarla
  if (validation.qualityScore >= 80 && !canonicalSeed && labOut.section) {
    const seedCandidate: CanonicalSeed = {
      uacId: curriculumContext.uacName,
      subsystem: curriculumContext.subsystem,
      topic: labOut.section.sessionTopic || blockName,
      practiceType: curriculumContext.subsystem === 'bt' ? 'workshop' : 'lab',
      content: {
        title: labOut.section.title,
        procedures: [labOut.section.iDoSection.stepByStepDemo],
        dataTableSchema: {
          columns: ['Parámetro', 'Valor Esperado', 'Medición 1', 'Medición 2', 'Unidad'],
          sampleRows: 6,
        },
        commonErrors: troubleshootMatrix,
        materials: ['Materiales de práctica escolar'],
        nomNorms: curriculumContext.applicableNorms,
      },
      source: 'ai_generated',
      qualityScore: validation.qualityScore,
    };
    await Promise.resolve(saveCanonicalSeed(seedCandidate)).catch((e) =>
      logger.warn('[orchestrator] Error al guardar semilla canónica:', { error: String(e) })
    );
  }

  // ── Fase 11: Finalización ──────────────────────────────────────────────
  await notifyProgress({
    phase: 'completed',
    currentStep: 'Libro-Cuaderno de Trabajo Activo completado y listo para descarga.',
    percent: 100,
    qualityScore: validation.qualityScore,
    wordCount: validation.totalWordCount,
    totalWords: validation.totalWordCount,
  });

  return finalizedWorkbook;
}

/**
 * Reporta el avance de la generación a la base de datos para el progreso en tiempo real.
 * Aplica fencing estricto: primero valida y actualiza generation_jobs con leaseId;
 * si el lease fue revocado o expiró, aborta inmediatamente sin mutar plannings.workbook_progress.
 */
async function reportProgress(
  planningId: string,
  blockIndex: number,
  params: {
    phase: GenerationProgressState['phase'];
    currentStep: string;
    percent: number;
    qualityScore?: number;
    wordCount?: number;
    totalWords?: number;
    error?: string;
  },
  jobId?: string,
  leaseId?: string
): Promise<void> {
  // 1. Primero actualizar generation_jobs con fencing si corre bajo un worker
  if (jobId) {
    try {
      await updateGenerationJobProgress(
        jobId,
        {
          progress: params.percent,
          current_phase: params.phase,
          current_step: params.currentStep,
        },
        leaseId
      );
    } catch (err: unknown) {
      if (err instanceof WorkerLeaseLostError) {
        logger.error(`[Orchestrator] Fencing: lease ${leaseId} revocado/expirado en job ${jobId}. Abortando orquestador.`);
        throw err;
      }
      logger.warn('[Orchestrator] Job progress update failed:', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 2. Solo tras validar generation_jobs, actualizar plannings.workbook_progress con fencing
  const state: GenerationProgressState = {
    planningId,
    blockIndex,
    phase: params.phase,
    currentStep: params.currentStep,
    percent: params.percent,
    qualityScore: params.qualityScore,
    wordCount: params.wordCount,
    totalWords: params.totalWords,
    error: params.error,
    updatedAt: new Date().toISOString(),
  };

  try {
    if (jobId) {
      await updateWorkbookProgress(planningId, blockIndex, state, jobId, leaseId);
    } else {
      await updateWorkbookProgress(planningId, blockIndex, state);
    }
  } catch (err: unknown) {
    if (err instanceof WorkerLeaseLostError) {
      logger.error(`[Orchestrator] Fencing: lease ${leaseId} revocado en updateWorkbookProgress. Abortando.`);
      throw err;
    }
    logger.warn('[Orchestrator] Progress update failed:', { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Ejecuta un writer con captura segura de excepciones
 */
async function runWriterSafely(
  type: 'foundation' | 'lab' | 'project' | 'evaluation',
  fn: () => Promise<WriterOutput>
): Promise<WriterOutput> {
  try {
    return await fn();
  } catch (err: unknown) {
    logger.error(`[runWriterSafely] Falló el redactor ${type}:`, err);
    if (err && typeof err === 'object') {
      try {
        (err as { writerType?: typeof type }).writerType = type;
      } catch {
        /* el error no es extensible; se conserva el original */
      }
    }
    throw err;
  }
}
