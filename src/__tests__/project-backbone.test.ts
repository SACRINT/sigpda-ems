/**
 * project-backbone.test.ts — Pruebas Integrales PR 5.2 · Diseño Inverso SemesterProjectBackbone (1 -> 3 -> N)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Cobertura:
 *  1. Activos SQL/Schema/Typst Mirror + Default Flag `PROJECT_BACKBONE_V1=false`.
 *  2. Gobernanza Rollout (`kill-switch`, `explicitOverride`, `pilot_b1`, `pilot_cd1`, `allowlist`, 0 UUIDs hardcodeados).
 *  3. Generación Dinámica para N ∈ [6, 12, 18, 24, 30] sin constantes `18`.
 *  4. Gates Fail-Closed (`chain discontinuity`, `orphan/gap`, `duplicate`, `placeholder`, `hash mismatch`, `artifact mismatch`).
 *  5. SSoT Idempotente entre Bloques 0, 1 y 2 (`$0 IA` reuso) + empate atómico insert-if-absent en carrera concurrente.
 *  6. Asignación dinámica por `mission.sessionNumbers` (`assignProjectPiecesToMissions`) y coherencia de bloque.
 *  7. Matriz completa 2×2 (`DIVERSIFIED_EVALUATION_V1` × `PROJECT_BACKBONE_V1`) + micro-instrumentos + directivas de writers.
 *  8. Propagación a `02` (`buildBlockSequenceFromWorkbook`), `03` (`extractMaterialsFromWorkbook`), `06 DOCX` y `06 Typst` (+1 página por bloque).
 */

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import JSZip from 'jszip';

const mockGenerateWithRotation = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
  resolveUserIsPremium: vi.fn().mockResolvedValue(false),
}));

const mockSql = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

const mockGetAllBlockWorkbooks = vi.hoisted(() =>
  vi.fn<(planningId: string) => Promise<Record<string, { current?: ActiveWorkTextbook }>>>(
    async () => ({})
  )
);
vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db')>('@/lib/db');
  return {
    ...actual,
    getAllBlockWorkbooks: (planningId: string) => mockGetAllBlockWorkbooks(planningId),
  };
});

import { featureFlags } from '@/lib/platform/feature-flags';
import {
  getPlanningProjectBackbone,
  savePlanningProjectBackbone,
} from '@/lib/db/plannings';
import * as materialExtractor from '@/lib/guide-engine/material-extractor';
import { buildAulaPackageZip } from '@/lib/aula-package';
import { resolveProjectBackboneRollout } from '@/lib/guide-engine/project-backbone-rollout';
import {
  assertBlockProjectBackboneCoherence,
  assertValidSemesterProjectBackbone,
  attachTransientBlockProjectSlice,
  buildProjectBackboneRef,
  computeSemesterProjectBackboneHash,
  ProjectBackboneIntegrityError,
} from '@/lib/guide-engine/project-backbone-integrity';
import {
  extractBlockProjectSlice,
  generateOrReuseSemesterProjectBackbone,
  linkSliceWithEvaluationPlan,
} from '@/lib/guide-engine/project-backbone-agent';
import {
  assignProjectPiecesToMissions,
  type PlannedMissionBlueprint,
} from '@/lib/guide-engine/blueprint-architect-agent';
import { buildProjectBackboneWriterDirective } from '@/lib/guide-engine/writers/session-prompt-contract';
import { buildSessionMicroInstrumentsAndCompendium } from '@/lib/guide-engine/session-micro-instrument-builder';
import { extractMaterialsFromWorkbook } from '@/lib/guide-engine/material-extractor';
import { buildBlockSequenceFromWorkbook } from '@/lib/planning/workbook-sequence-sync';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';
import { StudentChapterSchema, type StudentChapter } from '@/lib/editorial/student-content-model';
import { renderStudentChapterToDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { dispatchToEditorialWorker } from '@/lib/editorial/worker-client';
import { isTypstAvailableSync } from '@/lib/editorial/typst-compiler';
import { buildCanonicalSessionPlanJsonExample } from '@/lib/guide-engine/writers/session-prompt-contract';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import type {
  ActiveWorkTextbook,
  BlockEvaluationPlan,
  BlockProjectSlice,
  MissionSection,
  ProjectSection,
  SemesterProjectBackbone,
  SessionPlan,
} from '@/types/work-textbook';
import type { Planning } from '@/types/planning';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleRequest } = require('../../worker-editorial/server.js');
const HAS_TYPST = isTypstAvailableSync();

const ROOT = process.cwd();

function makePlanningFixture(overrides: Partial<Planning> = {}, weeklyHours = 3): Planning {
  const baseDate = new Date('2026-12-01T12:00:00.000Z');
  return {
    id: '00000000-0000-4000-8000-000000000101',
    teacherId: '00000000-0000-4000-8000-000000000202',
    uacName: 'Cultura Digital I',
    semester: 1,
    component: 'fundamental',
    curriculumName: 'MCCEMS 2026-2027',
    paecContext: 'Observatorio Digital Comunitario del Agua',
    status: 'generated',
    contentJson: {
      sectionI: {
        uacName: 'Cultura Digital I',
        totalHoursWeekly: weeklyHours,
        totalHours: weeklyHours * 18,
      },
      sectionIII: { paecProjectName: 'Observatorio Digital Comunitario del Agua' },
    } as unknown as Planning['contentJson'],
    extractedData: null,
    createdAt: baseDate,
    updatedAt: baseDate,
    ...overrides,
  };
}

function makeRawAiSlice(blockIndex: 0 | 1 | 2, sessionsPerBlock: number) {
  const deliverables = [
    'Matriz diagnostica de consumos hidricos escolares',
    'Registro censal tabulado en hoja de calculo',
    'Grafica comparativa de caudales por edificio',
    'Inventario digital de fugas detectadas en plantel',
    'Modelo de presupuesto de ahorro hidrico comunitario',
    'Diagrama de flujo de alerta temprana vecinal',
    'Bitacora georreferenciada de tomas comunitarias',
    'Ficha tecnica de sensores comunitarios de bajo costo',
    'Resumen estadistico de desperdicio semanal por aula',
    'Infografia comparativa de habitos de riego escolar',
    'Guion de entrevista a comite vecinal de agua',
    'Base de datos depurada de encuestas familiares',
    'Tablero visual de indicadores de consumo mensual',
    'Borrador de protocolo escolar de cierre de valvulas',
    'Planilla de costos de reparacion hidraulica prioritaria',
    'Manual operativo de brigada estudiantil de monitoreo',
    'Informe ejecutivo preliminar de impacto hidrico',
    'Portafolio validado de evidencias del observatorio',
    'Checklist verificado de calibracion de medidores',
    'Acta digital de acuerdos con directivos escolares',
    'Mapa calorifico comunitario de demanda hidrica',
    'Sintesis tecnica de captacion pluvial de techos',
    'Guia visual de senaletica preventiva en sanitarios',
    'Matriz de riesgos y contingencias de desabasto',
    'Balance hidrico semestral del plantel educativo',
    'Propuesta fundamentada de reutilizacion de aguas grises',
    'Diapositivas tecnicas para asamblea comunitaria',
    'Cartilla digital de corresponsabilidad hidrica familiar',
    'Dictamen tecnico de auditoria hidrica estudiantil',
    'Prototipo final integrado de tablero comunitario',
  ];

  const pieces = Array.from({ length: sessionsPerBlock }, (_, idx) => {
    const sNum = idx + 1;
    const deliverable = `${deliverables[idx % deliverables.length]} B${blockIndex + 1}-S${sNum}`;
    const prevDeliverable = idx > 0 ? `${deliverables[(idx - 1) % deliverables.length]} B${blockIndex + 1}-S${idx}` : '';
    const prevKeyTerms = prevDeliverable ? prevDeliverable.split(/\s+/).slice(0, 3).join(' ') : '';

    return {
      sessionNumber: sNum,
      previousSessionInput:
        sNum === 1
          ? `Diagnostico inicial PAEC del Bloque ${blockIndex + 1} sobre consumo hidrico en plantel y comunidad.`
          : `Retoma e integra "${prevKeyTerms}" generado en S${sNum - 1} (${prevDeliverable}) como insumo base.`,
      dailyAdvance: `Procesa evidencias de campo y construye la fraccion tecnica B${blockIndex + 1}-S${sNum} durante 50 minutos.`,
      productDeliverable: deliverable,
      closingInstrumentId:
        sNum % 3 === 0 ? 'rubrica_analitica_producto' : sNum % 2 === 0 ? 'lista_cotejo_desempeno' : 'ticket_salida_reflexivo',
      achievementCriterion: `Contiene mediciones reales verificables sin omisiones para B${blockIndex + 1}-S${sNum}.`,
      finalArtifactContribution: `Ensambla la seccion ${sNum}/${sessionsPerBlock} dentro del Dossier Hidrico del Bloque ${blockIndex + 1}.`,
    };
  });

  return {
    blockIndex,
    blockMilestoneTitle: `Hito Integrador del Bloque ${blockIndex + 1}: Sistema Hidrico B${blockIndex + 1}`,
    blockDeliverableName: `Dossier Hidrico Comunitario Bloque ${blockIndex + 1}`,
    assemblySummary: `Articula progresivamente las ${sessionsPerBlock} piezas diarias desde S1 hasta S${sessionsPerBlock} en el Dossier Hidrico Comunitario Bloque ${blockIndex + 1}.`,
    pieces,
  };
}

function makeAiPayload(sessionsPerBlock: number) {
  return {
    semesterProjectTitle: 'Observatorio Digital Comunitario de Sostenibilidad Hidrica PAEC',
    paecAlignmentSummary:
      'Conecta el diagnostico escolar (B1), el modelado comunitario (B2) y la transferencia operativa al vecindario (B3).',
    semesterMilestones: [
      'Corte 1: Diagnostico medido de fugas y consumo escolar',
      'Corte 2: Tablero de indicadores y analisis estadistico vecinal',
      'Corte 3: Protocolo comunitario validado y entrega publica PAEC',
    ],
    slices: [
      makeRawAiSlice(0, sessionsPerBlock),
      makeRawAiSlice(1, sessionsPerBlock),
      makeRawAiSlice(2, sessionsPerBlock),
    ],
  };
}

function makeSignedBackbone(planningId: string, sessionsPerBlock: number): SemesterProjectBackbone {
  const raw = makeAiPayload(sessionsPerBlock);
  const slices = raw.slices.map((s) => ({
    ...s,
    sessionsPerBlock,
  })) as [BlockProjectSlice, BlockProjectSlice, BlockProjectSlice];
  const draft: Omit<SemesterProjectBackbone, 'contentHash'> = {
    version: 'v1',
    planningId,
    semesterProjectTitle: raw.semesterProjectTitle,
    paecAlignmentSummary: raw.paecAlignmentSummary,
    semesterMilestones: raw.semesterMilestones as [string, string, string],
    slices,
    generatedAt: '2026-12-01T12:00:00.000Z',
  };
  return {
    ...draft,
    contentHash: computeSemesterProjectBackboneHash(draft),
  };
}

function makeCanonicalV3SessionPlan(sessionNumber: number): SessionPlan {
  const adapter = getDisciplinaryAdapter('Cultura Digital I');
  const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, sessionNumber)) as {
    sessionPlans: SessionPlan[];
  };
  const plan = parsed.sessionPlans[0]!;
  return {
    ...plan,
    sessionNumber,
    contractVersion: 'v3',
  };
}

function makeMissionSplits(totalSessions: number): number[][] {
  if (totalSessions === 6) return [[1, 2, 3], [4, 5, 6]];
  if (totalSessions === 12) return [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]];
  if (totalSessions === 18) return [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12, 13, 14], [15, 16, 17, 18]];
  if (totalSessions === 24) return [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14, 15, 16, 17, 18], [19, 20, 21, 22, 23, 24]];
  return [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14, 15, 16, 17, 18], [19, 20, 21, 22, 23, 24], [25, 26, 27, 28, 29, 30]];
}

function makeMissionsFixture(sessionsPerBlock: number, startSession = 1): MissionSection[] {
  const splits = makeMissionSplits(sessionsPerBlock);
  return splits.map((localNums, idx) => {
    const nums = localNums.map((n) => startSession + n - 1);
    return {
      missionIndex: idx + 1,
      title: `Mision ${idx + 1}: Monitoreo y Modelado Digital`,
      coveredSessions: nums,
      sessionTopic: `Analisis de datos hidricos fase ${idx + 1}`,
      sessionFocus: `Construccion guiada de registros hidricos fase ${idx + 1}`,
      phenomenonHook: {
        story: 'El plantel detecto variaciones de presion en las cisternas tras el periodo de estiaje.',
        detonatingQuestion: 'Como convertir mediciones diarias en decisiones comunitarias verificables?',
      },
      conceptZero: {
        physicalAnalogy: 'El medidor de agua funciona como la caja negra de consumo de toda la escuela.',
        coreExplanation: 'Fundamento conceptual de registro digital estructurado y trazabilidad de indicadores.',
      },
      iDoSection: {
        stepByStepDemo: 'Paso 1: registrar lectura inicial. Paso 2: contrastar consumo esperado.',
      },
      weDoSection: {
        guidedPractice: 'En equipo, tabula las lecturas de los sanitarios norte durante 15 minutos.',
        workbookElements: [],
      },
      youDoSection: {
        autonomousChallenge: 'Elabora tu hoja de validacion individual y formula dos alertas.',
        workbookElements: [],
      },
      troubleshooting: [
        {
          id: `ts-${idx + 1}`,
          symptom: 'Lectura duplicada en bitacora',
          rootCause: 'Falta de sello horario por turno',
          solutionSteps: ['Estandarizar formato HH:MM', 'Cruzar con responsable de brigada'],
          preventionTip: 'Registrar fecha y turno antes de capturar cada medicion.',
        },
      ],
      formativeCheckpoint: {
        question: 'Que indicador permite comprobar reduccion real de consumo?',
        reflectionPrompts: ['Que dato previo requieres para comparar?'],
        criteriaChecklist: ['Registro completo sin omisiones'],
      },
      wordCount: 450,
      sessionPlans: nums.map((sNum) => makeCanonicalV3SessionPlan(sNum)),
    };
  });
}

function makeProjectSectionFixture(artifactName: string): ProjectSection {
  return {
    artifactName,
    communityUtility: 'Brinda datos confiables al comite escolar y vecinal para reparar fugas prioritarias.',
    learningObjectives: ['Consolidar mediciones diarias con rigor tecnico.'],
    requiredMaterials: ['Bitacora de campo', 'Hoja de calculo', 'Flexometro'],
    executionSteps: ['Recolectar mediciones', 'Depurar tablas', 'Publicar dossier validado'],
    phases: [
      { phaseNum: 1, title: 'Acopio y Diagnostico', instructions: 'Recopilar mediciones verificadas en campo escolar.', deliverables: ['Tabla base'], allocatedHours: 6 },
      { phaseNum: 2, title: 'Integracion y Validacion', instructions: 'Validar consistencia numerica e indicadores finales.', deliverables: [artifactName], allocatedHours: 6 },
    ],
    technicalSpecs: ['Incluye fuentes, unidades en litros y comparativa semanal'],
    deliveryCriteria: ['Trazabilidad completa de S1 a SN', 'Criterios verificados por rubrica'],
    acceptanceCriteria: ['Todas las piezas S1..SN integradas con evidencia verificada'],
  };
}

function makeWorkbookFixture(params: {
  blockIndex: 0 | 1 | 2;
  sessionsPerBlock: number;
  artifactName: string;
  startSession?: number;
  diversifiedPlan?: BlockEvaluationPlan;
  projectBackboneRef?: ActiveWorkTextbook['projectBackboneRef'];
}): ActiveWorkTextbook {
  const { blockIndex, sessionsPerBlock, artifactName, startSession = 1, diversifiedPlan, projectBackboneRef } = params;
  const endSession = startSession + sessionsPerBlock - 1;
  return {
    id: `wb-${blockIndex}`,
    planningId: '00000000-0000-4000-8000-000000000101',
    blockIndex,
    blockName: `Bloque ${blockIndex + 1}`,
    version: 1,
    contractVersion: 'v3',
    subsystem: 'bge',
    targetPages: 24,
    totalPages: 24,
    totalWords: 8500,
    sessionsPerBlock,
    generatedAt: '2026-12-01T12:00:00.000Z',
    qualityScore: 95,
    qualityWarning: false,
    coverData: {
      title: `Cuaderno Activo Cultura Digital I · Bloque ${blockIndex + 1}`,
      subtitle: 'Modelo MCCEMS 2026-2027',
      blockNumber: blockIndex + 1,
      schoolName: 'Bachillerato General Oficial Heroes de Puebla',
      subjectName: 'Cultura Digital I',
      semester: 1,
      teacherName: 'Mtra. Laura Mendoza',
      paecProjectName: 'Observatorio Digital Comunitario del Agua',
    },
    tableOfContents: [
      {
        missionIndex: 1,
        title: 'Mision 1: Monitoreo y Modelado Digital',
        sessionsRange: `${startSession}-${endSession}`,
        pageEstimate: 12,
      },
    ],
    missions: makeMissionsFixture(sessionsPerBlock, startSession),
    projectSection: makeProjectSectionFixture(artifactName),
    evaluationSection: {
      source: 'generated_fresh',
      rubric: [
        {
          criterion: 'Rigor tecnico de registros hidricos',
          weightPercent: 50,
          levels: [{ levelName: 'Excelente', descriptor: 'Sin omisiones', points: 50 }],
        },
        {
          criterion: 'Analisis e interpretacion comunitaria',
          weightPercent: 50,
          levels: [{ levelName: 'Excelente', descriptor: 'Fundamentado en datos', points: 50 }],
        },
      ],
      checklist: [{ item: 'Incluye todas las piezas de la cadena S1..SN', category: 'Entrega' }],
      criticalThinkingQuiz: [
        {
          questionNumber: 1,
          question: 'Cual variable permite detectar una fuga nocturna?',
          scenario: 'Comparativa de medidores sin ocupacion escolar.',
          options: ['Flujo residual continuo', 'Color del agua', 'Horario de recreo'],
          answerExplanation: 'El flujo constante fuera de horario escolar revela fuga activa.',
        },
      ],
      metacognitiveReflection: {
        prompts: ['Como mejoro tu criterio tecnico desde S1 hasta el cierre del bloque?'],
      },
      ...(diversifiedPlan ? { diversifiedPlan } : {}),
    },
    ...(projectBackboneRef ? { projectBackboneRef } : {}),
  };
}

function makeDiversifiedPlanFixture(blockIndex: 0 | 1 | 2, sessionsPerBlock: number): BlockEvaluationPlan {
  const splits = makeMissionSplits(sessionsPerBlock);
  const microInstruments = [];
  for (let mIdx = 0; mIdx < splits.length; mIdx++) {
    for (const sNum of splits[mIdx]!) {
      const instId = `pr51_b${blockIndex}_s${sNum}_instrument`;
      microInstruments.push({
        sessionNumber: sNum,
        missionIndex: mIdx + 1,
        phase: sNum === 1 ? ('Apertura' as const) : sNum === sessionsPerBlock ? ('Cierre' as const) : ('Desarrollo' as const),
        instrumentId: instId,
        instrumentName: `Micro-Instrumento ${sNum}`,
        extraType: 'exit_ticket' as const,
        moment: 'cierre' as const,
        agent: 'Autoevaluación' as const,
        estimatedMinutes: 6,
        evidenceTarget: `Evidencia base S${sNum}`,
        observableItems: [
          `Criterio 1 verificable S${sNum}`,
          `Criterio 2 verificable S${sNum}`,
          `Criterio 3 verificable S${sNum}`,
        ],
      });
    }
  }

  return {
    version: 'diversified_v1',
    blockIndex,
    sessionsPerBlock,
    distinctFamiliesCount: 3,
    hasNonRubricNonChecklistInstrument: true,
    blockSummative: {
      id: `sum-b${blockIndex}`,
      instrumentId: 'rubrica_analitica_producto',
      instrumentName: 'Rúbrica Analítica del Producto',
      instrumentShortName: 'Rúbrica Sumativa',
      extraType: 'rubric',
      scope: 'block_summative',
      sessionNumbers: Array.from({ length: sessionsPerBlock }, (_, i) => i + 1),
      moment: 'sumativa',
      agent: 'Heteroevaluación',
      rationale: 'Valora el entregable integrador del bloque con indicadores cuantitativos.',
      weightingPercent: 40,
    },
    missionInstruments: splits.map((nums, idx) => ({
      id: `m-inst-${blockIndex}-${idx + 1}`,
      instrumentId: 'lista_cotejo_desempeno',
      instrumentName: `Lista de Cotejo Misión ${idx + 1}`,
      instrumentShortName: `Cotejo M${idx + 1}`,
      extraType: 'checklist',
      scope: 'mission_formative',
      missionIndex: idx + 1,
      sessionNumbers: nums,
      moment: 'cierre',
      agent: 'Coevaluación',
      rationale: 'Verifica evidencias de desempeño colaborativo en la misión.',
      weightingPercent: Math.round(60 / splits.length),
    })),
    sessionMicroInstruments: microInstruments,
    generatedAt: '2026-12-01T12:00:00.000Z',
  };
}

describe('PR 5.2 · Diseño Inverso SemesterProjectBackbone (1 -> 3 -> N)', () => {
  const envBackup: Record<string, string | undefined> = {};
  const envKeys = [
    'PROJECT_BACKBONE_V1',
    'FEATURE_FLAG_PROJECT_BACKBONE_V1',
    'PROJECT_BACKBONE_SCOPE',
    'PROJECT_BACKBONE_PILOT_PLANNING_IDS',
    'PROJECT_BACKBONE_ALLOWLIST',
    'PROJECT_BACKBONE_PLANNING_ALLOWLIST',
    'PROJECT_BACKBONE_TEACHER_ALLOWLIST',
    'PROJECT_BACKBONE_UAC_ALLOWLIST',
  ];

  beforeEach(() => {
    mockGenerateWithRotation.mockReset();
    mockSql.mockReset();
    mockGetAllBlockWorkbooks.mockReset().mockResolvedValue({});
    for (const k of envKeys) {
      envBackup[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (envBackup[k] !== undefined) process.env[k] = envBackup[k];
      else delete process.env[k];
    }
  });

  describe('1. Activos DDL, Feature Flag Default & Espejo Typst Byte-Identico', () => {
    it('incluye project_backbone_json nullable e idempotente en migracion SQL y schema.sql', () => {
      const migrationSql = readFileSync(
        path.join(ROOT, 'scripts/migrations/2026-12-pr52-project-backbone.sql'),
        'utf8'
      );
      const schemaSql = readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');

      expect(migrationSql).toContain('ALTER TABLE public.plannings');
      expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS project_backbone_json JSONB DEFAULT NULL');
      expect(schemaSql).toContain('project_backbone_json JSONB DEFAULT NULL');
    });

    it('mantiene sincronizados byte-por-byte app Typst y worker-editorial Typst', () => {
      const appBuf = readFileSync(path.join(ROOT, 'templates/editorial/workbook-template.typ'));
      const workerBuf = readFileSync(path.join(ROOT, 'worker-editorial/templates/editorial/workbook-template.typ'));
      const shaApp = createHash('sha256').update(appBuf).digest('hex');
      const shaWorker = createHash('sha256').update(workerBuf).digest('hex');

      expect(shaApp).toBe(shaWorker);
      expect(appBuf.toString('utf8')).toContain('render-project-backbone-map');
    });

    it('expone PROJECT_BACKBONE_V1 con default false y rollout sin UUIDs hardcodeados', () => {
      expect(featureFlags.isEnabled('PROJECT_BACKBONE_V1')).toBe(false);
      expect(resolveProjectBackboneRollout({ planningId: 'p1', blockIndex: 0 })).toMatchObject({
        enabled: false,
        reason: 'flag_disabled',
      });

      const rolloutSrc = readFileSync(
        path.join(ROOT, 'src/lib/guide-engine/project-backbone-rollout.ts'),
        'utf8'
      );
      expect(rolloutSrc).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
    });
  });

  describe('2. Gobernanza Rollout Controlado & Kill-Switch', () => {
    it('aplica precedencia estricta: kill-switch > explicitOverride > global > scope/allowlist', () => {
      process.env.PROJECT_BACKBONE_V1 = 'false';
      expect(resolveProjectBackboneRollout({ explicitOverride: true })).toMatchObject({
        enabled: false,
        reason: 'env_kill_switch',
      });

      delete process.env.PROJECT_BACKBONE_V1;
      expect(resolveProjectBackboneRollout({ explicitOverride: true })).toMatchObject({
        enabled: true,
        reason: 'explicit_override_enabled',
      });

      process.env.PROJECT_BACKBONE_V1 = 'true';
      process.env.PROJECT_BACKBONE_SCOPE = 'pilot_b1';
      process.env.PROJECT_BACKBONE_PILOT_PLANNING_IDS = 'plan-a,plan-b';

      expect(resolveProjectBackboneRollout({ planningId: 'plan-a', blockIndex: 0 })).toMatchObject({
        enabled: true,
        reason: 'pilot_scope_matched',
      });
      expect(resolveProjectBackboneRollout({ planningId: 'plan-a', blockIndex: 1 })).toMatchObject({
        enabled: false,
        reason: 'pilot_scope_block_excluded',
      });

      process.env.PROJECT_BACKBONE_SCOPE = 'pilot_cd1';
      expect(resolveProjectBackboneRollout({ planningId: 'plan-b', blockIndex: 2 })).toMatchObject({
        enabled: true,
        reason: 'pilot_scope_matched',
      });

      process.env.PROJECT_BACKBONE_SCOPE = 'allowlist';
      process.env.PROJECT_BACKBONE_UAC_ALLOWLIST = 'Cultura Digital I';
      expect(resolveProjectBackboneRollout({ uacName: 'Cultura Digital I', planningId: 'otro' })).toMatchObject({
        enabled: true,
        reason: 'allowlist_matched',
      });
      expect(resolveProjectBackboneRollout({ uacName: 'Historia I', planningId: 'otro' })).toMatchObject({
        enabled: false,
        reason: 'allowlist_mismatch',
      });
    });
  });

  describe('3. Dinamismo N ∈ [6, 12, 18, 24, 30] & Validación Fail-Closed', () => {
    it.each([6, 12, 18, 24, 30])(
      'genera y certifica exactamente %i piezas por bloque (cero constantes 18 cuando N != 18)',
      async (n) => {
        const planning = makePlanningFixture({}, Math.max(1, Math.round(n / 6)));
        let capturedPrompt = '';
        mockGenerateWithRotation.mockImplementation(async (_sys: string, userPrompt: string) => {
          capturedPrompt = userPrompt;
          return JSON.stringify(makeAiPayload(n));
        });

        let saved: SemesterProjectBackbone | null = null;
        const result = await generateOrReuseSemesterProjectBackbone({
          planning,
          sessionsPerBlockOverride: n,
          loadFromDb: async () => saved,
          saveToDb: async (_id, b) => {
            saved = b;
            return b;
          },
        });

        expect(result.source).toBe('generated_fresh');
        expect(mockGenerateWithRotation).toHaveBeenCalledTimes(1);
        expect(capturedPrompt).toContain(`EXACTAMENTE ${n} sesiones`);
        if (n !== 18) {
          expect(capturedPrompt).not.toContain('18 piezas');
        }
        expect(result.backbone.slices).toHaveLength(3);
        for (const slice of result.backbone.slices) {
          expect(slice.sessionsPerBlock).toBe(n);
          expect(slice.pieces).toHaveLength(n);
          expect(slice.pieces.map((p) => p.sessionNumber)).toEqual(
            Array.from({ length: n }, (_, i) => i + 1)
          );
        }
      }
    );

    it('rechaza fail-closed ruptura de cadena, huecos, duplicados, placeholders y hash manipulado', () => {
      const planningId = 'plan-integrity-check';
      const valid = makeSignedBackbone(planningId, 12);
      expect(() =>
        assertValidSemesterProjectBackbone(valid, {
          expectedPlanningId: planningId,
          expectedSessionsByBlock: [12, 12, 12],
        })
      ).not.toThrow();

      // 1) Ruptura de continuidad S2 -> S3 (0 palabras clave compartidas)
      const brokenChain = structuredClone(valid);
      brokenChain.slices[0].pieces[2]!.previousSessionInput = 'Texto ajeno totalmente desconectado sin terminos previos.';
      brokenChain.contentHash = computeSemesterProjectBackboneHash(brokenChain);
      expect(() =>
        assertValidSemesterProjectBackbone(brokenChain, { expectedSessionsByBlock: [12, 12, 12] })
      ).toThrowError(ProjectBackboneIntegrityError);

      // 1b) P3 alineación prompt/validador: solo 1 palabra clave compartida sin referencia S(n-1) rechaza (< 2 requeridas)
      const weakSingleKeyword = structuredClone(valid);
      weakSingleKeyword.slices[0].pieces[2]!.previousSessionInput = 'Trabaja solamente con registro sin enlazar el producto completo.';
      weakSingleKeyword.contentHash = computeSemesterProjectBackboneHash(weakSingleKeyword);
      expect(() =>
        assertValidSemesterProjectBackbone(weakSingleKeyword, { expectedSessionsByBlock: [12, 12, 12] })
      ).toThrowError(/ruptura de cadena|CHAIN_DISCONTINUITY/i);

      // 2) Huérfano / salto de sesión (espera 12 pero tiene 1..11,13)
      const gapped = structuredClone(valid);
      gapped.slices[1].pieces[11]!.sessionNumber = 13;
      gapped.contentHash = computeSemesterProjectBackboneHash(gapped);
      expect(() =>
        assertValidSemesterProjectBackbone(gapped, { expectedSessionsByBlock: [12, 12, 12] })
      ).toThrowError(/discontinua|ORPHAN_OR_GAP/i);

      // 3) Duplicado (sesión 5 repetida en vez de 6)
      const duplicated = structuredClone(valid);
      duplicated.slices[0].pieces[5]!.sessionNumber = 5;
      duplicated.contentHash = computeSemesterProjectBackboneHash(duplicated);
      expect(() =>
        assertValidSemesterProjectBackbone(duplicated, { expectedSessionsByBlock: [12, 12, 12] })
      ).toThrowError(/duplicada/i);

      // 4) Placeholder prohibido
      const withPlaceholder = structuredClone(valid);
      withPlaceholder.slices[2].pieces[0]!.dailyAdvance = 'Actividad practica por [completar] en laboratorio';
      withPlaceholder.contentHash = computeSemesterProjectBackboneHash(withPlaceholder);
      expect(() =>
        assertValidSemesterProjectBackbone(withPlaceholder, { expectedSessionsByBlock: [12, 12, 12] })
      ).toThrowError(/Placeholder/i);

      // 5) Hash SSoT alterado
      const tamperedHash = structuredClone(valid);
      tamperedHash.contentHash = '0'.repeat(64);
      expect(() => assertValidSemesterProjectBackbone(tamperedHash)).toThrowError(/contentHash/i);
    });
  });

  describe('4. SSoT Idempotente ($0 IA en B1/B2) y Concurrencia Insert-If-Absent', () => {
    it('genera 1 vez en Bloque 0 y reutiliza en Bloques 1 y 2 sin volver a llamar a Gemini', async () => {
      const planning = makePlanningFixture();
      let dbStore: SemesterProjectBackbone | null = null;
      mockGenerateWithRotation.mockResolvedValueOnce(JSON.stringify(makeAiPayload(12)));

      const b0 = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 12,
        loadFromDb: async () => dbStore,
        saveToDb: async (_id, b) => {
          if (!dbStore) dbStore = b;
          return dbStore;
        },
      });
      const b1 = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 12,
        loadFromDb: async () => dbStore,
        saveToDb: async (_id, b) => dbStore ?? b,
      });
      const b2 = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 12,
        loadFromDb: async () => dbStore,
        saveToDb: async (_id, b) => dbStore ?? b,
      });

      expect(mockGenerateWithRotation).toHaveBeenCalledTimes(1);
      expect(b0.source).toBe('generated_fresh');
      expect(b1.source).toBe('reused');
      expect(b2.source).toBe('reused');
      expect(b1.backbone.contentHash).toBe(b0.backbone.contentHash);
      expect(b2.backbone.contentHash).toBe(b0.backbone.contentHash);
    });

    it('adopta el backbone del ganador si una carrera concurrente persiste primero en saveToDb', async () => {
      const planning = makePlanningFixture();
      const winnerBackbone = makeSignedBackbone(planning.id, 6);
      // Nuestro intento local genera otro título distinto
      const runnerPayload = makeAiPayload(6);
      runnerPayload.semesterProjectTitle = 'Proyecto Secundario Perdedor de Carrera';
      mockGenerateWithRotation.mockResolvedValueOnce(JSON.stringify(runnerPayload));

      const result = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 6,
        loadFromDb: async () => null,
        saveToDb: async () => winnerBackbone,
      });

      expect(result.source).toBe('reused');
      expect(result.backbone.contentHash).toBe(winnerBackbone.contentHash);
      expect(result.backbone.semesterProjectTitle).toBe(winnerBackbone.semesterProjectTitle);
    });

    it('P1-2: forceRegenerate y candidatos v1 incompatibles propagan forceOverwrite:true y reemplazan SSoT en BD', async () => {
      const planning = makePlanningFixture();
      let dbStore: SemesterProjectBackbone | null = makeSignedBackbone(planning.id, 6);
      const seenForceFlags: Array<boolean | undefined> = [];

      // 1) Candidato existente v1 incompatible (6 sesiones vs 12 esperadas) -> regenera y fuerza sobrescritura
      mockGenerateWithRotation.mockResolvedValueOnce(JSON.stringify(makeAiPayload(12)));
      const upgraded = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 12,
        loadFromDb: async () => dbStore,
        saveToDb: async (_id, b, opts) => {
          seenForceFlags.push(opts?.forceOverwrite);
          if (opts?.forceOverwrite || !dbStore) dbStore = b;
          return dbStore;
        },
      });
      expect(upgraded.source).toBe('generated_fresh');
      expect(seenForceFlags[0]).toBe(true);
      expect(upgraded.backbone.slices[0].sessionsPerBlock).toBe(12);

      // 2) forceRegenerate explícito sobre v1 válido -> salta reuso y fuerza sobrescritura
      const forcedPayload = makeAiPayload(12);
      forcedPayload.semesterProjectTitle = 'Proyecto Regenerado Explicitamente PAEC V2';
      mockGenerateWithRotation.mockResolvedValueOnce(JSON.stringify(forcedPayload));
      const forced = await generateOrReuseSemesterProjectBackbone({
        planning,
        sessionsPerBlockOverride: 12,
        forceRegenerate: true,
        loadFromDb: async () => dbStore,
        saveToDb: async (_id, b, opts) => {
          seenForceFlags.push(opts?.forceOverwrite);
          if (opts?.forceOverwrite || !dbStore) dbStore = b;
          return dbStore;
        },
      });
      expect(forced.source).toBe('generated_fresh');
      expect(seenForceFlags[1]).toBe(true);
      expect(forced.backbone.semesterProjectTitle).toBe('Proyecto Regenerado Explicitamente PAEC V2');

      // 3) Verifica SQL real de savePlanningProjectBackbone (conditional insert-if-absent vs forceOverwrite UPDATE)
      const valid12 = makeSignedBackbone(planning.id, 12);
      const sqlStatements: string[] = [];
      mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
        const sqlText = strings.join(' ? ');
        sqlStatements.push(sqlText);
        return [{ project_backbone_json: valid12 }];
      });
      await savePlanningProjectBackbone(planning.id, valid12, { forceOverwrite: false });
      await savePlanningProjectBackbone(planning.id, valid12, { forceOverwrite: true });
      expect(sqlStatements[0]).toContain("COALESCE(project_backbone_json->>'version', '') <> 'v1'");
      expect(sqlStatements[1]).not.toContain("<> 'v1'");
    });

    it('P1-3: getPlanningProjectBackbone rechaza fail-closed payloads manipulados con contentHash stale y valida expectedSessionsByBlock', async () => {
      const planning = makePlanningFixture();
      const tampered = makeSignedBackbone(planning.id, 12);
      tampered.slices[0].pieces[0]!.dailyAdvance = 'Texto alterado despues de firmar sin recalcular hash';

      mockSql.mockResolvedValueOnce([{ project_backbone_json: tampered }]);
      await expect(getPlanningProjectBackbone(planning.id)).rejects.toThrowError(
        ProjectBackboneIntegrityError
      );

      const valid12 = makeSignedBackbone(planning.id, 12);
      mockSql.mockResolvedValueOnce([{ project_backbone_json: valid12 }]);
      await expect(
        getPlanningProjectBackbone(planning.id, { expectedSessionsByBlock: [18, 18, 18] })
      ).rejects.toThrowError(/SESSION_COUNT_MISMATCH|se esperaban exactamente 18/i);
    });

    it('P1: error DB/red en loadFromDb NO dispara IA ni forceOverwrite (propaga fallo sin sobrescribir SSoT)', async () => {
      const planning = makePlanningFixture();
      const saveSpy = vi.fn();

      await expect(
        generateOrReuseSemesterProjectBackbone({
          planning,
          sessionsPerBlockOverride: 12,
          loadFromDb: async () => {
            throw new Error('ECONNRESET: Neon pool timeout');
          },
          saveToDb: saveSpy,
        })
      ).rejects.toThrowError(/ECONNRESET/);

      expect(mockGenerateWithRotation).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('P1 CAS: dos recuperaciones concurrentes de v1 inválido/incompatible convergen a un único ganador SSoT', async () => {
      const planning = makePlanningFixture();
      const staleV1 = makeSignedBackbone(planning.id, 6);
      const staleHash = staleV1.contentHash;
      let dbStore: SemesterProjectBackbone = staleV1;

      const aiA = makeAiPayload(12);
      aiA.semesterProjectTitle = 'Proyecto Ganador CAS Bloque 0';
      const aiB = makeAiPayload(12);
      aiB.semesterProjectTitle = 'Proyecto Perdedor CAS Bloque 1';

      let callOrder = 0;
      mockGenerateWithRotation.mockImplementation(async () => {
        callOrder++;
        return JSON.stringify(callOrder === 1 ? aiA : aiB);
      });

      const observedCasOpts: Array<{ forceOverwrite?: boolean; expectedPreviousHash?: string } | undefined> = [];
      const casSave = async (
        _id: string,
        candidate: SemesterProjectBackbone,
        opts?: { forceOverwrite?: boolean; expectedPreviousHash?: string }
      ) => {
        observedCasOpts.push(opts);
        // Solo sobrescribe si la BD todavía conserva expectedPreviousHash (CAS real)
        if (
          opts?.forceOverwrite &&
          (opts.expectedPreviousHash === undefined || dbStore.contentHash === opts.expectedPreviousHash)
        ) {
          dbStore = candidate;
        }
        return dbStore;
      };

      const [resA, resB] = await Promise.all([
        generateOrReuseSemesterProjectBackbone({
          planning,
          sessionsPerBlockOverride: 12,
          loadFromDb: async () => dbStore,
          saveToDb: casSave,
        }),
        generateOrReuseSemesterProjectBackbone({
          planning,
          sessionsPerBlockOverride: 12,
          loadFromDb: async () => dbStore,
          saveToDb: casSave,
        }),
      ]);

      expect(observedCasOpts[0]).toEqual({ forceOverwrite: true, expectedPreviousHash: staleHash });
      expect(observedCasOpts[1]).toEqual({ forceOverwrite: true, expectedPreviousHash: staleHash });
      expect(resA.backbone.contentHash).toBe(resB.backbone.contentHash);
      expect([resA.source, resB.source].sort()).toEqual(['generated_fresh', 'reused']);

      // Verificar también el camino SQL CAS en savePlanningProjectBackbone cuando CAS pierde (0 filas -> re-lee ganador)
      const winner = makeSignedBackbone(planning.id, 12);
      const loser = makeSignedBackbone(planning.id, 12);
      mockSql.mockImplementationOnce(async (strings: TemplateStringsArray) => {
        const query = strings.join(' ? ');
        expect(query).toContain("COALESCE(project_backbone_json->>'contentHash', '') =");
        return []; // CAS perdió: otro bloque actualizó primero
      });
      mockSql.mockResolvedValueOnce([{ project_backbone_json: winner }]);
      const converged = await savePlanningProjectBackbone(planning.id, loser, {
        forceOverwrite: true,
        expectedPreviousHash: staleHash,
      });
      expect(converged.contentHash).toBe(winner.contentHash);
    });
  });

  describe('5. Asignación Dinámica por `mission.sessionNumbers`, Gates de Coherencia y Matriz 2×2 (PR 5.1 × PR 5.2)', () => {
    it('asigna piezas por mission.sessionNumbers en particiones desiguales y rechaza huérfanos/duplicados', () => {
      const backbone = makeSignedBackbone('plan-assign', 18);
      const slice = extractBlockProjectSlice(backbone, 0);
      const splits = makeMissionSplits(18); // [5, 5, 4, 4]
      const missionBlueprints: PlannedMissionBlueprint[] = splits.map((nums, idx) => ({
        missionIndex: idx + 1,
        title: `Mision ${idx + 1}`,
        sessionNumbers: nums,
        sessionTopic: `Tema ${nums.join(',')}`,
        focus: 'Enfoque practico integrado al proyecto semestral',
        missionType: idx === 0 ? 'foundation' : idx === splits.length - 1 ? 'evaluation' : 'lab',
        targetPages: 4,
        targetWords: 900,
      }));

      const assigned = assignProjectPiecesToMissions(missionBlueprints, slice);
      expect(assigned.get(1)?.map((p) => p.sessionNumber)).toEqual([1, 2, 3, 4, 5]);
      expect(assigned.get(2)?.map((p) => p.sessionNumber)).toEqual([6, 7, 8, 9, 10]);
      expect(assigned.get(3)?.map((p) => p.sessionNumber)).toEqual([11, 12, 13, 14]);
      expect(assigned.get(4)?.map((p) => p.sessionNumber)).toEqual([15, 16, 17, 18]);

      // Mutar para crear conflicto duplicado en S5
      missionBlueprints[1]!.sessionNumbers = [5, 6, 7, 8, 9, 10];
      expect(() => assignProjectPiecesToMissions(missionBlueprints, slice)).toThrowError(
        ProjectBackboneIntegrityError
      );
    });

    it('cubre las 4 combinaciones 2×2 (5.1 OFF/ON × 5.2 OFF/ON) y valida coherencia en bloque ensamblado', () => {
      const n = 12;
      const backbone = makeSignedBackbone('plan-matrix', n);
      const baseSlice = extractBlockProjectSlice(backbone, 0);
      const diversifiedPlan = makeDiversifiedPlanFixture(0, n);
      const missions = makeMissionsFixture(n);
      const validProject = makeProjectSectionFixture(baseSlice.blockDeliverableName);

      // Caso A: 5.1 OFF × 5.2 ON
      const slice51Off = linkSliceWithEvaluationPlan(baseSlice, null);
      expect(slice51Off.pieces[0]!.closingInstrumentId).toBe(baseSlice.pieces[0]!.closingInstrumentId);
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: slice51Off,
          missions,
          projectSection: validProject,
          diversifiedPlan: null,
        })
      ).not.toThrow();

      // Caso B: 5.1 ON × 5.2 ON (enlaza closingInstrumentId 1:1 con PR 5.1 y construye micro-instrumentos)
      const slice51On = linkSliceWithEvaluationPlan(baseSlice, diversifiedPlan);
      expect(slice51On.pieces[0]!.closingInstrumentId).toBe(
        diversifiedPlan.sessionMicroInstruments[0]!.instrumentId
      );
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: slice51On,
          missions,
          projectSection: validProject,
          diversifiedPlan,
        })
      ).not.toThrow();

      const microResult = buildSessionMicroInstrumentsAndCompendium({
        plan: diversifiedPlan,
        missions,
        sessionPlans: missions.flatMap((m) => m.sessionPlans ?? []),
        blockName: 'Bloque 1',
        uacName: 'Cultura Digital I',
        projectSlice: slice51On,
      });
      expect(microResult.microInstruments).toHaveLength(n);
      expect(microResult.microInstruments[0]!.evidenceTarget).toContain('B1-S1');
      expect(
        microResult.microInstruments[0]!.observableItems.some((item) =>
          item.includes('Contiene mediciones reales')
        )
      ).toBe(true);

      // Gate fail-closed: artifactName desalineado bloquea ensamblaje
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: slice51On,
          missions,
          projectSection: makeProjectSectionFixture('Artefacto Desconectado Distinto'),
          diversifiedPlan,
        })
      ).toThrowError(/Desalineación/i);

      // Gate fail-closed: closingInstrumentId divergente con PR 5.1 bloquea ensamblaje
      const mismatchedSlice = structuredClone(slice51On);
      mismatchedSlice.pieces[3]!.closingInstrumentId = 'otro_instrumento_invalido';
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: mismatchedSlice,
          missions,
          projectSection: validProject,
          diversifiedPlan,
        })
      ).toThrowError(/closingInstrumentId/i);

      // Directiva de writers: con enforceExactArtifactName y filtrado estricto
      const directiveProject = buildProjectBackboneWriterDirective(
        {
          semesterProjectTitle: backbone.semesterProjectTitle,
          blockMilestoneTitle: slice51On.blockMilestoneTitle,
          blockDeliverableName: slice51On.blockDeliverableName,
          assemblySummary: slice51On.assemblySummary,
          assignedPieces: slice51On.pieces,
        },
        [1, 2],
        { enforceExactArtifactName: true }
      );
      expect(directiveProject).toContain(slice51On.blockDeliverableName);
      expect(directiveProject).toContain('Sesión 1');
      expect(directiveProject).toContain('Sesión 2');
      expect(directiveProject).not.toContain('Sesión 3:');

      // Caso C: 5.1 OFF × 5.2 OFF (sin directiva ni backbone)
      expect(buildProjectBackboneWriterDirective(undefined, [1, 2])).toBe('');

      // P2 Set Equality: coveredSessions extra fuera del slice debe fallar cerrado
      const extraMissions = structuredClone(missions);
      extraMissions[extraMissions.length - 1]!.coveredSessions.push(n + 1);
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: slice51On,
          missions: extraMissions,
          projectSection: validProject,
          diversifiedPlan,
        })
      ).toThrowError(/fuera del slice/i);
    });

    it('P1-1: soporta numeración semestral acumulada (B2 start=19 N=12 y B3 start=37 N=18) end-to-end', () => {
      const n = 12;
      const startB2 = 19;
      const planningId = 'plan-acc-b2';
      const backbone = makeSignedBackbone(planningId, n);
      const rawSliceB2 = extractBlockProjectSlice(backbone, 1);

      const splitsB2 = makeMissionSplits(n).map((arr) => arr.map((localNum) => startB2 + localNum - 1));
      const blueprintsB2: PlannedMissionBlueprint[] = splitsB2.map((nums, idx) => ({
        missionIndex: idx + 1,
        title: `Mision ${idx + 1} B2`,
        sessionNumbers: nums,
        sessionTopic: `Tema acumulado ${nums.join(',')}`,
        focus: 'Enfoque acumulado B2',
        missionType: idx === 0 ? 'foundation' : idx === splitsB2.length - 1 ? 'evaluation' : 'lab',
        targetPages: 4,
        targetWords: 900,
      }));
      const assignedB2 = assignProjectPiecesToMissions(blueprintsB2, rawSliceB2, {
        startSession: startB2,
      });
      expect(assignedB2.get(1)?.map((p) => p.sessionNumber)).toEqual([1, 2, 3, 4]);
      expect(assignedB2.get(3)?.map((p) => p.sessionNumber)).toEqual([9, 10, 11, 12]);

      // Directiva de writer filtra sesiones acumuladas [21, 22] contra piezas locales [1..4]/[5..8]
      const directiveB2 = buildProjectBackboneWriterDirective(
        {
          semesterProjectTitle: backbone.semesterProjectTitle,
          blockMilestoneTitle: rawSliceB2.blockMilestoneTitle,
          blockDeliverableName: rawSliceB2.blockDeliverableName,
          assemblySummary: rawSliceB2.assemblySummary,
          assignedPieces: rawSliceB2.pieces,
          startSession: startB2,
        },
        [21, 22],
        { enforceExactArtifactName: true }
      );
      expect(directiveB2).toContain('Sesión 21:');
      expect(directiveB2).toContain('Sesión 22:');
      expect(directiveB2).not.toContain('Sesión 20:');

      // Sinergia PR 5.1 con sessionMicroInstruments en numeración global 19..30
      const basePlanB2 = makeDiversifiedPlanFixture(1, n);
      const globalPlanB2: BlockEvaluationPlan = {
        ...basePlanB2,
        sessionMicroInstruments: basePlanB2.sessionMicroInstruments.map((m) => ({
          ...m,
          sessionNumber: startB2 + m.sessionNumber - 1,
        })),
      };
      const sliceLinkedB2 = linkSliceWithEvaluationPlan(rawSliceB2, globalPlanB2, startB2);
      const missionsB2 = makeMissionsFixture(n, startB2);
      expect(() =>
        assertBlockProjectBackboneCoherence({
          slice: sliceLinkedB2,
          missions: missionsB2,
          projectSection: makeProjectSectionFixture(sliceLinkedB2.blockDeliverableName),
          diversifiedPlan: globalPlanB2,
          startSession: startB2,
        })
      ).not.toThrow();

      // Propagación 02 y 03 para Bloque 2 acumulado (start=19, N=12 -> S19..S30)
      const wbB2 = makeWorkbookFixture({
        blockIndex: 1,
        sessionsPerBlock: n,
        startSession: startB2,
        artifactName: sliceLinkedB2.blockDeliverableName,
        diversifiedPlan: globalPlanB2,
        projectBackboneRef: buildProjectBackboneRef(backbone, 1),
      });
      attachTransientBlockProjectSlice(wbB2, sliceLinkedB2);

      const seqB2 = buildBlockSequenceFromWorkbook(wbB2, 1, 'Bloque 2');
      expect(seqB2?.sessions).toHaveLength(n);
      expect(seqB2!.sessions[0]!.sessionNum).toBe(19);
      expect(seqB2!.sessions[11]!.sessionNum).toBe(30);
      expect(seqB2!.sessions[0]!.learningActivity).toContain(sliceLinkedB2.pieces[0]!.productDeliverable);
      expect(seqB2!.sessions[11]!.evidence).toContain(sliceLinkedB2.pieces[11]!.productDeliverable);
      expect(seqB2!.sessions[11]!.evaluation).toContain(sliceLinkedB2.pieces[11]!.closingInstrumentId!);

      const materialsB2 = extractMaterialsFromWorkbook(wbB2, seqB2);
      expect(materialsB2.planesDeClase).toHaveLength(n);
      expect(materialsB2.planesDeClase[0]!.numeroSesion).toBe(19);
      expect(materialsB2.planesDeClase[0]!.desarrollo.actividadEstudiante).toContain(
        sliceLinkedB2.pieces[0]!.productDeliverable
      );
      expect(materialsB2.planesDeClase[11]!.numeroSesion).toBe(30);
      expect(materialsB2.planesDeClase[11]!.instrumentoEvaluacion).toContain(
        sliceLinkedB2.pieces[11]!.achievementCriterion
      );

      // Bloque 3 acumulado (start=37, N=18 -> S37..S54)
      const backbone18 = makeSignedBackbone('plan-acc-b3', 18);
      const sliceB3 = extractBlockProjectSlice(backbone18, 2);
      const wbB3 = makeWorkbookFixture({
        blockIndex: 2,
        sessionsPerBlock: 18,
        startSession: 37,
        artifactName: sliceB3.blockDeliverableName,
        projectBackboneRef: buildProjectBackboneRef(backbone18, 2),
      });
      attachTransientBlockProjectSlice(wbB3, sliceB3);
      const seqB3 = buildBlockSequenceFromWorkbook(wbB3, 2, 'Bloque 3');
      expect(seqB3?.sessions).toHaveLength(18);
      expect(seqB3!.sessions[0]!.sessionNum).toBe(37);
      expect(seqB3!.sessions[17]!.sessionNum).toBe(54);
      expect(seqB3!.sessions[17]!.learningActivity).toContain(sliceB3.pieces[17]!.productDeliverable);
    });
  });

  describe('6. Propagación a 02 (Secuencia), 03 (Planes), 06 DOCX y 06 Typst (+1 página)', () => {
    it('propaga piezas hacia 02 (workbook-sequence-sync) y 03 (material-extractor) preservando baseline sin backbone', () => {
      const n = 12;
      const backbone = makeSignedBackbone('plan-prop', n);
      const diversifiedPlan = makeDiversifiedPlanFixture(0, n);
      const slice = linkSliceWithEvaluationPlan(extractBlockProjectSlice(backbone, 0), diversifiedPlan);

      const wbWithBackbone = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: slice.blockDeliverableName,
        diversifiedPlan,
        projectBackboneRef: buildProjectBackboneRef(backbone, 0),
      });
      attachTransientBlockProjectSlice(wbWithBackbone, slice);

      const seqWithBackbone = buildBlockSequenceFromWorkbook(wbWithBackbone, 0, 'Bloque 1');
      expect(seqWithBackbone).not.toBeNull();
      expect(seqWithBackbone!.sessions).toHaveLength(n);
      expect(seqWithBackbone!.sessions[1]!.learningActivity).toContain(slice.pieces[1]!.productDeliverable);
      expect(seqWithBackbone!.sessions[1]!.evidence).toContain(slice.pieces[1]!.productDeliverable);
      expect(seqWithBackbone!.sessions[1]!.evaluation).toContain(slice.pieces[1]!.achievementCriterion);
      expect(seqWithBackbone!.sessions[1]!.evaluation).toContain(slice.pieces[1]!.closingInstrumentId!);

      const materialsWithBackbone = extractMaterialsFromWorkbook(wbWithBackbone, seqWithBackbone);
      expect(materialsWithBackbone.planesDeClase).toHaveLength(n);
      expect(materialsWithBackbone.planesDeClase[1]!.instrumentoEvaluacion).toContain(
        slice.pieces[1]!.achievementCriterion
      );
      expect(materialsWithBackbone.planesDeClase[1]!.desarrollo.actividadEstudiante).toContain(
        slice.pieces[1]!.productDeliverable
      );

      // Baseline sin slice (5.2 OFF): funciona sin mención a piezas PR 5.2
      const wbBaseline = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: slice.blockDeliverableName,
      });
      const seqBaseline = buildBlockSequenceFromWorkbook(wbBaseline, 0, 'Bloque 1');
      expect(seqBaseline?.sessions).toHaveLength(n);
      expect(seqBaseline?.sessions[0]?.learningActivity).not.toContain('Avance de proyecto semestral');
    });

    it('emite projectMaps válidos al componer 06 SOLO cuando projectBackboneRef coincide con project_backbone_json y renderiza DOCX válido', async () => {
      const n = 12;
      const planning = makePlanningFixture();
      const backbone = makeSignedBackbone(planning.id, n);
      const slice0 = extractBlockProjectSlice(backbone, 0);
      const ref0 = buildProjectBackboneRef(backbone, 0);

      const wb0 = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: slice0.blockDeliverableName,
        projectBackboneRef: ref0,
      });

      const composed = composeStudentSessionsFromWorkbooks({
        uac_name: planning.uacName,
        workbooks_json: { block_0: { current: wb0 } },
        project_backbone_json: backbone,
      });
      expect(composed.dropped).toEqual([]);
      expect(composed.projectMaps).toHaveLength(1);
      expect(composed.projectMaps![0]!.pieces).toHaveLength(n);
      expect(composed.projectMaps![0]!.firstSession).toBe(1);

      const chapter = StudentChapterSchema.parse({
        uac: planning.uacName,
        bloque: 'Bloque 1',
        semestre: '1',
        cicloEscolar: '2026-2027',
        plantel: 'BGO Heroes de Puebla',
        cct: '21EBH0001A',
        zonaEscolar: 'Zona 004',
        missions: composed.missions,
        projectSections: composed.projectSections,
        evaluationSections: composed.evaluationSections,
        projectMaps: composed.projectMaps,
        sesiones: composed.sessions,
      });

      const docxBuffer = await renderStudentChapterToDocx(chapter, {
        teacherName: 'Mtra. Laura Mendoza',
      });
      expect(Buffer.isBuffer(docxBuffer)).toBe(true);
      expect(docxBuffer.length).toBeGreaterThan(10_000);
      const zip = await JSZip.loadAsync(docxBuffer);
      const docXml = await zip.file('word/document.xml')!.async('string');
      expect(docXml).toContain('MAPA INVERSO DEL PROYECTO SEMESTRAL');
      expect(docXml).toContain(backbone.semesterProjectTitle);
      expect(docXml).toContain(slice0.blockDeliverableName);

      // Mismatch de hash NO filtra projectMaps inconsistentes
      const composedMismatch = composeStudentSessionsFromWorkbooks({
        uac_name: planning.uacName,
        workbooks_json: {
          block_0: { current: { ...wb0, projectBackboneRef: { ...ref0, hash: 'f'.repeat(64) } } },
        },
        project_backbone_json: backbone,
      });
      expect(composedMismatch.projectMaps).toBeUndefined();

      // P1-3: Payload manipulado (sin romper Zod ni cadena) manteniendo contentHash stale IDENTICO a ref.hash NO debe renderizarse
      const tamperedBackbone = structuredClone(backbone);
      tamperedBackbone.semesterProjectTitle = 'Titulo manipulado maliciosamente sin refirmar';
      const composedTampered = composeStudentSessionsFromWorkbooks({
        uac_name: planning.uacName,
        workbooks_json: { block_0: { current: wb0 } },
        project_backbone_json: tamperedBackbone,
      });
      expect(composedTampered.projectMaps).toBeUndefined();

      // Mismatch de blockIndex en projectBackboneRef tampoco emite projectMaps
      const composedWrongBlockRef = composeStudentSessionsFromWorkbooks({
        uac_name: planning.uacName,
        workbooks_json: {
          block_0: { current: { ...wb0, projectBackboneRef: { ...ref0, blockIndex: 2 } } },
        },
        project_backbone_json: backbone,
      });
      expect(composedWrongBlockRef.projectMaps).toBeUndefined();
    }, 30_000);

    it('P2: buildAulaPackageZip propaga BlockProjectSlice hacia 03/material-extractor cuando workbooks tienen projectBackboneRef', async () => {
      const n = 6;
      const planning = makePlanningFixture({}, 1);
      const backbone = makeSignedBackbone(planning.id, n);
      const slice0 = extractBlockProjectSlice(backbone, 0);
      const wb0 = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: slice0.blockDeliverableName,
        projectBackboneRef: buildProjectBackboneRef(backbone, 0),
      });
      mockGetAllBlockWorkbooks.mockResolvedValueOnce({ block_0: { current: wb0 } });

      const extractSpy = vi.spyOn(materialExtractor, 'extractMaterialsFromWorkbook');
      try {
        const aulaResult = await buildAulaPackageZip(
          {
            id: planning.id,
            teacher_id: planning.teacherId,
            uac_name: planning.uacName,
            semester: planning.semester,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            paec_context: planning.paecContext,
            extracted_data: {
              schoolName: 'BGO Heroes de Puebla',
              cct: '21EBH0001A',
              uacName: planning.uacName,
              learningOutcome: 'Meta PAEC',
              totalHours: 18,
              activities: [],
              evidences: [],
              parseConfidence: 'high',
            },
            content_json: {
              sectionI: { uacName: planning.uacName, totalHoursWeekly: 1, totalHours: 18 },
              sectionII: { purpose: 'Propósito PAEC', learningOutcomes: ['Resultado B1'], activities: [] },
              sectionIII: { paecProjectName: backbone.semesterProjectTitle, fundamentalCurriculum: [], expandedCurriculum: [] },
              sectionIV: { note: '', activities: [{ name: 'Act 1', hours: 6, apertura: { activities: 'a', processes: 'p', materials: 'm' }, ejecucion: { activities: 'e', processes: 'p', materials: 'm' }, conclusion: { activities: 'c', processes: 'p', materials: 'm' } }] },
              sectionV: { evaluations: [] },
              sectionVI: { studentMaterials: [], teacherMaterials: [], digital: [], spaces: [], references: [] },
              sectionVII: {},
            },
            status: 'generated',
            created_at: new Date('2026-12-01T12:00:00.000Z'),
            updated_at: new Date('2026-12-01T12:00:00.000Z'),
            project_backbone_json: backbone,
          } as unknown as Parameters<typeof buildAulaPackageZip>[0],
          []
        );

        expect(Buffer.isBuffer(aulaResult.buffer)).toBe(true);
        const zip = await JSZip.loadAsync(aulaResult.buffer);
        expect(zip.file('LEEME_PAQUETE_AULA.txt')).toBeTruthy();
        expect(extractSpy).toHaveBeenCalled();
        const callArgs = extractSpy.mock.calls.find((c) => c[3]?.blockIndex === 0);
        expect(callArgs).toBeDefined();
        expect(callArgs?.[3]?.blockDeliverableName).toBe(slice0.blockDeliverableName);
      } finally {
        extractSpy.mockRestore();
      }
    }, 30_000);

    it('P2 baseline: sin project_backbone ni projectBackboneRef, buildAulaPackageZip preserva extractMaterialsFromWorkbook(entry.workbook) sin sequence extra', async () => {
      const n = 6;
      const planning = makePlanningFixture({}, 1);
      const wb0 = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: 'Producto de Bloque 1',
      });
      mockGetAllBlockWorkbooks.mockResolvedValueOnce({ block_0: { current: wb0 } });

      const extractSpy = vi.spyOn(materialExtractor, 'extractMaterialsFromWorkbook');
      try {
        await buildAulaPackageZip(
          {
            id: planning.id,
            teacher_id: planning.teacherId,
            uac_name: planning.uacName,
            semester: planning.semester,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            paec_context: planning.paecContext,
            extracted_data: {
              schoolName: 'BGO Heroes de Puebla',
              cct: '21EBH0001A',
              uacName: planning.uacName,
              learningOutcome: 'Meta PAEC',
              totalHours: 18,
              activities: [],
              evidences: [],
              parseConfidence: 'high',
            },
            sequence_json: {
              0: {
                blockIndex: 0,
                blockName: 'Bloque 1',
                hours: 6,
                sessions: [],
                updatedAt: '2026-12-01T12:00:00.000Z',
              },
            },
            content_json: {
              sectionI: { uacName: planning.uacName, totalHoursWeekly: 1, totalHours: 18 },
              sectionII: { purpose: 'Propósito PAEC', learningOutcomes: ['Resultado B1'], activities: [] },
              sectionIII: { paecProjectName: 'Proyecto PAEC', fundamentalCurriculum: [], expandedCurriculum: [] },
              sectionIV: { note: '', activities: [{ name: 'Act 1', hours: 6, apertura: { activities: 'a', processes: 'p', materials: 'm' }, ejecucion: { activities: 'e', processes: 'p', materials: 'm' }, conclusion: { activities: 'c', processes: 'p', materials: 'm' } }] },
              sectionV: { evaluations: [] },
              sectionVI: { studentMaterials: [], teacherMaterials: [], digital: [], spaces: [], references: [] },
              sectionVII: {},
            },
            status: 'generated',
            created_at: new Date('2026-12-01T12:00:00.000Z'),
            updated_at: new Date('2026-12-01T12:00:00.000Z'),
            project_backbone_json: null,
          } as unknown as Parameters<typeof buildAulaPackageZip>[0],
          []
        );

        expect(extractSpy).toHaveBeenCalled();
        const baselineCall = extractSpy.mock.calls.find((c) => c[0]?.id === wb0.id);
        expect(baselineCall).toBeDefined();
        expect(baselineCall).toHaveLength(1);
      } finally {
        extractSpy.mockRestore();
      }
    }, 30_000);

    it('renderiza DOCX compacto en 2 columnas para N=18 piezas sin perder sesiones', async () => {
      const n = 18;
      const planning = makePlanningFixture();
      const backbone = makeSignedBackbone(planning.id, n);
      const slice0 = extractBlockProjectSlice(backbone, 0);
      const wb0 = makeWorkbookFixture({
        blockIndex: 0,
        sessionsPerBlock: n,
        artifactName: slice0.blockDeliverableName,
        projectBackboneRef: buildProjectBackboneRef(backbone, 0),
      });

      const composed = composeStudentSessionsFromWorkbooks({
        uac_name: planning.uacName,
        workbooks_json: { block_0: { current: wb0 } },
        project_backbone_json: backbone,
      });
      const chapter = StudentChapterSchema.parse({
        uac: planning.uacName,
        bloque: 'Bloque 1',
        semestre: '1',
        cicloEscolar: '2026-2027',
        plantel: 'BGO Heroes de Puebla',
        cct: '21EBH0001A',
        zonaEscolar: 'Zona 004',
        missions: composed.missions,
        projectSections: composed.projectSections,
        evaluationSections: composed.evaluationSections,
        projectMaps: composed.projectMaps,
        sesiones: composed.sessions,
      });
      const docxBuf = await renderStudentChapterToDocx(chapter, {});
      const zip = await JSZip.loadAsync(docxBuf);
      const xml = await zip.file('word/document.xml')!.async('string');
      expect(xml).toContain(`S${n}`);
      expect(xml).toContain(slice0.pieces[n - 1]!.productDeliverable);
    }, 30_000);

    const itTypst = HAS_TYPST ? it : it.skip;
    let server: http.Server;
    let prevUrl: string | undefined;
    let prevSecret: string | undefined;

    beforeAll(async () => {
      if (!HAS_TYPST) return;
      prevUrl = process.env.EDITORIAL_WORKER_URL;
      prevSecret = process.env.EDITORIAL_WORKER_SECRET;
      await new Promise<void>((resolve, reject) => {
        server = http.createServer(handleRequest);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (!addr || typeof addr === 'string') return reject(new Error('No addr'));
          process.env.EDITORIAL_WORKER_URL = `http://127.0.0.1:${addr.port}`;
          process.env.EDITORIAL_WORKER_SECRET = 'test-secret-pr52';
          resolve();
        });
      });
    });

    afterAll(async () => {
      if (!HAS_TYPST) return;
      if (prevUrl !== undefined) process.env.EDITORIAL_WORKER_URL = prevUrl;
      else delete process.env.EDITORIAL_WORKER_URL;
      if (prevSecret !== undefined) process.env.EDITORIAL_WORKER_SECRET = prevSecret;
      else delete process.env.EDITORIAL_WORKER_SECRET;
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    itTypst(
      'compila Typst real (worker-editorial) y agrega exactamente +1 página por bloque para N=18 y N=30 piezas',
      async () => {
        for (const n of [18, 30] as const) {
          const planning = makePlanningFixture();
          const backbone = makeSignedBackbone(planning.id, n);
          const slice0 = extractBlockProjectSlice(backbone, 0);
          const wb0 = makeWorkbookFixture({
            blockIndex: 0,
            sessionsPerBlock: n,
            artifactName: slice0.blockDeliverableName,
            projectBackboneRef: buildProjectBackboneRef(backbone, 0),
          });
          const composed = composeStudentSessionsFromWorkbooks({
            uac_name: planning.uacName,
            workbooks_json: { block_0: { current: wb0 } },
            project_backbone_json: backbone,
          });
          const baseChapter: StudentChapter = StudentChapterSchema.parse({
            uac: planning.uacName,
            bloque: 'Bloque 1',
            semestre: '1',
            cicloEscolar: '2026-2027',
            plantel: 'BGO Heroes de Puebla',
            cct: '21EBH0001A',
            zonaEscolar: 'Zona 004',
            missions: composed.missions,
            projectSections: composed.projectSections,
            evaluationSections: composed.evaluationSections,
            sesiones: composed.sessions,
          });
          const chapterWithMap: StudentChapter = StudentChapterSchema.parse({
            ...baseChapter,
            projectMaps: composed.projectMaps,
          });

          const resBase = await dispatchToEditorialWorker(baseChapter, {
            sourceDateEpoch: 0,
            timeoutMs: 30_000,
            allowLocalFallback: false,
          });
          const resWithMap = await dispatchToEditorialWorker(chapterWithMap, {
            sourceDateEpoch: 0,
            timeoutMs: 30_000,
            allowLocalFallback: false,
          });

          expect(resWithMap.pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
          expect(resWithMap.renderedSessionCount).toBe(n);
          expect(resWithMap.pageCount - resBase.pageCount, `Delta páginas inesperado para N=${n}`).toBe(1);
        }
      },
      60_000
    );
  });
});
