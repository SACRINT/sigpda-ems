import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { featureFlags } from '@/lib/platform/feature-flags';
import { resolveDiversifiedEvaluationRollout } from '@/lib/guide-engine/evaluation-rollout';
import { selectBlockEvaluationPlan } from '@/lib/guide-engine/evaluation-plan-selector';
import {
  attachTransientEvaluationDocuments,
  DiversifiedInstrumentGenerationError,
  generateDiversifiedEvaluationInstruments,
} from '@/lib/guide-engine/evaluation-instrument-generator';
import {
  buildSessionMicroInstrumentsAndCompendium,
  computeEvaluationExtrasHash,
} from '@/lib/guide-engine/session-micro-instrument-builder';
import { extractMaterialsFromWorkbook } from '@/lib/guide-engine/material-extractor';
import { buildBlockSequenceFromWorkbook } from '@/lib/planning/workbook-sequence-sync';
import * as workbookSequenceSync from '@/lib/planning/workbook-sequence-sync';
import { reviewBlockMaterials } from '@/lib/guide-engine/material-review';
import { reviewCombinedExtrasBeforeExport } from '@/lib/guide-engine/combined-extras-review';
import {
  isNotQuarantinedExtra,
  selectAllExtrasCombined,
  selectEvaluationExtrasOrdered,
  selectExtrasForBlock,
} from '@/lib/planning-extras-for-block';
import {
  ALL_PLANNING_EXTRA_TYPES,
  EVALUATION_EXTRA_TYPES,
  PLANNING_EXTRA_TYPE_UI_LABELS,
} from '@/lib/planning-extras-types';
import type { BlockBlueprint } from '@/lib/guide-engine/blueprint-architect-agent';
import type { CurriculumContext } from '@/lib/guide-engine/curriculum-context-agent';
import type {
  ActiveWorkTextbook,
  MissionSection,
  ProjectSection,
  SessionPlan,
} from '@/types/work-textbook';
import type { Planning, PlanningExtra } from '@/types/planning';

const mockGenerateWithRotation = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
  resolveUserIsPremium: vi.fn().mockResolvedValue(false),
}));

const mockSqlFn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db')>('@/lib/db');
  return {
    ...actual,
    sql: () => mockSqlFn,
  };
});

vi.mock('@/lib/visual-engine/visual-asset-manager', () => ({
  resolveVisualForMission: vi.fn().mockResolvedValue(null),
}));

import { cascadeBlockMaterials } from '@/lib/guide-engine/cascade-block-materials';
import { mapRawPlanningExtra } from '@/lib/db/planning-extras';
import PlanningDownloadsHub from '@/components/planeacion/PlanningDownloadsHub';

function buildFixturePlanning(sessionsPerBlock = 12): {
  planning: Planning;
  curriculum: CurriculumContext;
  blueprint: BlockBlueprint;
  missions: MissionSection[];
  projectSection: ProjectSection;
  allSessions: SessionPlan[];
} {
  const planning: Planning = {
    id: '11111111-1111-4111-8111-111111111111',
    teacherId: '22222222-2222-4222-8222-222222222222',
    uacName: 'Química I',
    semester: 2,
    component: 'fundamental',
    curriculumName: 'MCCEMS',
    paecContext: 'Monitoreo comunitario de calidad del agua escolar',
    extractedData: null,
    contentJson: null,
    status: 'generated',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const curriculum: CurriculumContext = {
    uacName: 'Química I',
    semester: 2,
    subsystem: 'bge',
    component: 'fundamental',
    targetPages: { min: 14, max: 20 },
    targetWords: { min: 6000, max: 9000 },
    disciplineArea: 'Ciencias Naturales y Experimentales',
    pedagogicalOrientation: 'Indagación experimental guiada',
    applicableNorms: ['NOM-003-STPS', 'NOM-018-STPS'],
    safetyRules: ['Uso obligatorio de bata y gafas protectoras'],
    paecConnection: {
      projectName: 'Agua Limpia en la Comunidad',
      communityProblem: 'Turbidez y dureza elevada en pozos escolares',
      suggestedHooks: ['Análisis de muestras reales'],
    },
    studentProfile: {
      contextDescription: 'Estudiantes de bachillerato en contexto semiurbano de Puebla',
      scaffoldingAdvice: 'Partir de mediciones tangibles del plantel hacia estequiometría',
    },
  };

  const missionCount = 4;
  const perMission = Math.floor(sessionsPerBlock / missionCount);
  let cursor = 1;
  const mTypes: Array<'foundation' | 'lab' | 'project' | 'evaluation'> = [
    'foundation',
    'lab',
    'project',
    'evaluation',
  ];

  const bpMissions = mTypes.map((mType, idx) => {
    const count = idx === missionCount - 1 ? sessionsPerBlock - cursor + 1 : perMission;
    const sessionNumbers = Array.from({ length: count }, (__, j) => cursor + j);
    cursor += count;
    return {
      missionIndex: idx + 1,
      title: `Misión ${idx + 1}: Análisis Químico Fase ${idx + 1}`,
      sessionNumbers,
      sessionTopic:
        mType === 'lab'
          ? 'Laboratorio experimental de titulaciones con protocolo de seguridad NOM'
          : mType === 'project'
            ? 'Prototipo de filtro y muestreo comunitario PAEC'
            : `Estequiometría aplicada fase ${idx + 1}`,
      focus: `Dominio situado de sesiones ${sessionNumbers.join(', ')}`,
      missionType: mType,
      targetPages: 4,
      targetWords: 1600,
    };
  });

  const bpSessions = bpMissions.flatMap((m) =>
    m.sessionNumbers.map((sNum) => ({
      sessionNum: sNum,
      totalSessions: sessionsPerBlock,
      activityIndex: 0,
      activityName: m.title,
      phase: (m.missionType === 'foundation'
        ? 'Apertura'
        : m.missionType === 'evaluation'
          ? 'Cierre'
          : 'Desarrollo') as 'Apertura' | 'Desarrollo' | 'Cierre',
      phaseColor: { bg: '#111', text: '#fff', border: '#333' },
      title: `Sesión ${sNum}: Análisis químico aplicado`,
      description: `Sesión ${sNum} de laboratorio y análisis comunitario`,
      focus: m.focus,
      teachingActivity: 'Modelado paso a paso en aula',
      learningActivity: 'Práctica de mediciones reales',
      evidence: `Reporte experimental de sesión ${sNum}`,
      evaluation: 'Formativa de proceso',
    }))
  );

  const blueprint: BlockBlueprint = {
    blockIndex: 0,
    blockName: 'Bloque I: Estequiometría y Agua Comunitaria',
    totalSessions: sessionsPerBlock,
    sessions: bpSessions,
    missions: bpMissions,
    projectBlueprint: {
      artifactName: 'Sistema de filtración y protocolo químico comunitario',
      targetPages: 5,
      targetWords: 2000,
      targetSessions: bpMissions[3].sessionNumbers,
    },
    evaluationBlueprint: {
      reuseExtras: false,
      targetPages: 4,
      targetWords: 1600,
    },
    totalPlannedWords: 7200,
    totalPlannedPages: 16,
  };

  const allSessions: SessionPlan[] = bpSessions.map((s) => ({
    sessionNumber: s.sessionNum,
    objetivo: `Vas a calcular concentraciones molares y analizar muestras reales en Sesión ${s.sessionNum}.`,
    motivacion: `La cisterna escolar requiere verificar pH y dureza con rigor en Sesión ${s.sessionNum}.`,
    saberesPrevios: `Relacionas masa en gramos con volumen en litros en tus actividades previas de Sesión ${s.sessionNum}.`,
    contenido: `Desarrollo teórico de moles, masa molar y balance de materia en solución acuosa para Sesión ${s.sessionNum}. `.repeat(6),
    ejemploResuelto: `Enunciado: Calcula la molaridad de 2.5 moles en 500 mL. Paso 1: Convierte volumen a 0.5 L. Paso 2: M = 2.5 / 0.5 = 5.0 mol/L. Conclusión: La concentración es 5.0 M en la muestra.`,
    practica: [
      {
        numero: 1,
        enunciado: `Determina la concentración molar de muestra escolar #${s.sessionNum} con 18 g de soluto.`,
        pista: 'Divide masa entre masa molar antes del volumen en litros.',
      },
      {
        numero: 2,
        enunciado: `Ajusta la dosis neutralizante según tabla de pH de sesión ${s.sessionNum}.`,
        pista: 'Verifica estequiometría 1:1 antes de reportar.',
      },
    ],
    sintesisVisual: {
      conceptoBreve: `Concentración molar M = n/V en muestra escolar S${s.sessionNum}`,
      formulaOReglaClave: 'M = n / V (mol/L)',
      ejemploBreve: {
        planteamiento: `Determinar molaridad de 1.0 mol en 0.5 L en S${s.sessionNum}`,
        pasos: ['Convertir mL a L', 'Dividir moles entre litros'],
        conclusion: 'Resultado final: 2.0 mol/L en muestra evaluada.',
      },
      mapaConceptual: {
        definicionClave: 'Molaridad mide moles por litro',
        criterioDesarrollo: 'Unidades en L obligatorias',
        errorComun: 'Usar mL directo sin dividir entre 1000',
        correccionBreve: 'Dividir mL / 1000 antes de calcular M',
      },
    },
    aplicacion: `Registra en tu cuaderno de campo los cálculos de la toma de agua en Sesión ${s.sessionNum}.`,
    aplicacionResuelta: {
      planteamiento: `Durante la toma escolar ${s.sessionNum} verificas 0.06 mol en 0.50 L de muestra de cisterna.`,
      pasos: [
        'Identificar datos de cantidad de sustancia (0.06 mol) y volumen calibrado (0.50 L).',
        'Aplicar la fórmula de molaridad M = n / V = 0.06 / 0.50.',
        'Comparar el valor obtenido (0.12 mol/L) con el parámetro sanitario escolar.',
      ],
      resultado: '0.12 mol/L en muestra verificada.',
      verificacion: 'Multiplicar 0.12 mol/L * 0.50 L = 0.06 mol originales.',
    },
    autoevaluacion: [
      `¿Convertiste los mililitros a litros antes de calcular la molaridad en Sesión ${s.sessionNum}?`,
    ],
    recursos: [
      { titulo: `Guía de aforo y pH Sesión ${s.sessionNum}`, url: 'https://conagua.gob.mx/guia-calidad-agua', tipo: 'lectura' },
    ],
    productoIntegrador: `Hoja de cálculo de molaridad y bitácora de muestra S${s.sessionNum}`,
    contractVersion: 'v3',
  }));

  const missions: MissionSection[] = bpMissions.map((m) => ({
    missionIndex: m.missionIndex,
    title: m.title,
    coveredSessions: m.sessionNumbers,
    sessionTopic: m.sessionTopic,
    sessionFocus: m.focus,
    phenomenonHook: {
      story: `En el plantel de Puebla se detectó turbidez en agua de cisterna durante la temporada seca para ${m.title}.`,
      detonatingQuestion: '¿Cómo cuantificar impurezas con precisión estequiométrica?',
    },
    conceptZero: {
      physicalAnalogy: 'Preparar café concentrado permite comprender proporción soluto-disolvente.',
      coreExplanation: 'La molaridad relaciona moles de soluto por litro de disolución con precisión reproducible.',
    },
    iDoSection: {
      stepByStepDemo: 'Demostración de pesaje en balanza analítica y aforo a matraz de 250 mL.',
    },
    weDoSection: {
      guidedPractice: 'Práctica en equipo con tres diluciones seriadas y registro en bitácora.',
      workbookElements: [],
    },
    youDoSection: {
      autonomousChallenge: 'Analiza individualmente una muestra problema de agua escolar.',
      workbookElements: [],
    },
    troubleshooting: [
      {
        id: `ts-${m.missionIndex}-1`,
        symptom: 'Menisco mal enrasado en matraz',
        cause: 'Lectura oblicua por paralaje',
        rootCause: 'Lectura oblicua por paralaje respecto a la línea de aforo',
        solution: 'Nivelar ojo a la línea de aforo y ajustar gota a gota con pipeta.',
        solutionSteps: [
          'Nivelar la vista exactamente a la altura de la línea de aforo',
          'Ajustar gota a gota con pipeta calibrada',
        ],
        preventionTip: 'Colocar fondo blanco detrás del matraz al aforar.',
      },
    ],
    formativeCheckpoint: {
      question: `¿Por qué la temperatura altera ligeramente la molaridad en ${m.title}?`,
      criteriaChecklist: ['Explica relación volumen-temperatura', 'Aplica factor de corrección'],
      reflectionPrompts: ['¿Qué error experimental evitaste hoy y cómo lo comprobaste?'],
    },
    sessionPlans: allSessions.filter((sp) => m.sessionNumbers.includes(sp.sessionNumber)),
    wordCount: 1800,
  }));

  const projectSection: ProjectSection = {
    artifactName: 'Sistema de filtración y protocolo químico comunitario',
    communityUtility: 'Mejorar la seguridad hídrica en cisternas escolares y hogares vecinos.',
    learningObjectives: ['Cuantificar contaminantes disueltos', 'Validar protocolo con normas NOM'],
    requiredMaterials: ['Matraz aforado', 'Tiras reactivas de pH', 'Arena sílica y carbón activado'],
    phases: [
      {
        phaseNum: 1,
        title: 'Muestreo',
        allocatedHours: 4,
        instructions: 'Recolecta muestras reales de agua escolar',
        deliverables: ['Bitácora de muestreo'],
      },
      {
        phaseNum: 2,
        title: 'Prototipo',
        allocatedHours: 4,
        instructions: 'Construye columna filtrante escalonada',
        deliverables: ['Prototipo de filtro escolar'],
      },
    ],
    technicalSpecs: ['Turbiometría menor a 5 NTU y pH 6.5–8.5 conforme a norma'],
    acceptanceCriteria: ['Filtrado estable durante 3 corridas continuas sin fugas'],
  };

  return { planning, curriculum, blueprint, missions, projectSection, allSessions };
}

describe('PR 5.1 · Gobernanza, Generador Post-Writers, Atomicidad SSoT y 07_Instrumentos', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    featureFlags.clearOverride('DIVERSIFIED_EVALUATION_V1');
    delete process.env.DIVERSIFIED_EVALUATION_V1;
    delete process.env.FEATURE_FLAG_DIVERSIFIED_EVALUATION_V1;
    delete process.env.DIVERSIFIED_EVALUATION_PLANNING_ALLOWLIST;
    delete process.env.DIVERSIFIED_EVALUATION_TEACHER_ALLOWLIST;
    delete process.env.DIVERSIFIED_EVALUATION_UAC_ALLOWLIST;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    featureFlags.clearOverride('DIVERSIFIED_EVALUATION_V1');
  });

  it('DIVERSIFIED_EVALUATION_V1 inicia en false, respeta kill-switch y 0 UUIDs hardcodeados en evaluation-rollout.ts', () => {
    const rolloutCode = readFileSync(
      resolve(process.cwd(), 'src/lib/guide-engine/evaluation-rollout.ts'),
      'utf8'
    );
    expect(rolloutCode).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    expect(featureFlags.isEnabled('DIVERSIFIED_EVALUATION_V1')).toBe(false);
    expect(resolveDiversifiedEvaluationRollout({ uacName: 'Química I' })).toEqual({
      enabled: false,
      reason: 'flag_disabled',
      allowlistActive: false,
    });

    // Kill-switch por env bloquea incluso un explicitOverride
    process.env.DIVERSIFIED_EVALUATION_V1 = 'false';
    expect(
      resolveDiversifiedEvaluationRollout({ explicitOverride: true, uacName: 'Química I' })
    ).toEqual({
      enabled: false,
      reason: 'env_kill_switch',
      allowlistActive: false,
    });

    // Allowlist configurable por entorno (UAC / Teacher / Planning)
    process.env.DIVERSIFIED_EVALUATION_V1 = 'true';
    process.env.DIVERSIFIED_EVALUATION_UAC_ALLOWLIST = 'Química I, Física II';
    expect(resolveDiversifiedEvaluationRollout({ uacName: 'Quimica I' }).enabled).toBe(true);
    expect(resolveDiversifiedEvaluationRollout({ uacName: 'Filosofía' })).toEqual({
      enabled: false,
      reason: 'allowlist_mismatch',
      allowlistActive: true,
    });
  });

  it('generador post-writers usa generateWithRotation, soporta reintento quirúrgico y falla cerrado (sin fallback sintético)', async () => {
    const { planning, curriculum, blueprint, missions, projectSection } = buildFixturePlanning(12);
    const plan = selectBlockEvaluationPlan({ blueprint, planning, curriculum });
    const dummyEvalSection = {
      source: 'generated_fresh' as const,
      rubric: [
        {
          criterion: 'Precisión experimental en Química I',
          weightPercent: 100,
          levels: [
            { levelName: 'Excelente' as const, points: 10, descriptor: 'Calcula molaridad sin errores' },
            { levelName: 'Bueno' as const, points: 8, descriptor: 'Calcula molaridad con ajuste mínimo' },
            { levelName: 'Suficiente' as const, points: 6, descriptor: 'Requiere guía en unidades' },
            { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'No logra convertir unidades' },
          ],
        },
      ],
      checklist: [
        { item: 'Verifica pH, temperatura y bitácora completa en cada muestra experimental', category: 'Procedimiento' },
        { item: 'Cumple íntegramente con el equipo de protección personal (EPP) NOM en laboratorio', category: 'Seguridad' },
        { item: 'Reporta unidades estequiométricas mol/L consistentes con la masa medida', category: 'Análisis' },
      ],
      criticalThinkingQuiz: [],
      metacognitiveReflection: { prompts: ['¿Qué error experimental identificaste y corrigiste?'] },
    };

    const specs = [plan.blockSummative, ...plan.missionInstruments];
    const makeValidMd = (name: string) =>
      `# ${name.toUpperCase()} · QUÍMICA I\n\n` +
      `Instrumento aplicado al proyecto **Agua Limpia en la Comunidad** con criterios situados y escalas verificables.\n\n` +
      '| Criterio Evaluado | Sobresaliente | Satisfactorio | En Desarrollo | Evidencia |\n' +
      '|---|---|---|---|---|\n' +
      `| Cálculo estequiométrico en muestra escolar | Aplica molaridad exacta sin errores de conversión en cisterna | Presenta un error menor de redondeo | Confunde masa molar | Hoja de cálculo |\n`.repeat(3);

    // 1) Primera pasada omite el último spec -> activa reintento quirúrgico exitoso vía generateWithRotation
    mockGenerateWithRotation
      .mockResolvedValueOnce(
        JSON.stringify({
          instruments: specs.slice(0, -1).map((s) => ({
            id: s.id,
            title: `${s.instrumentShortName} · Bloque 1 Química I`,
            criteriaCount: 4,
            markdown: makeValidMd(s.instrumentName),
          })),
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          instruments: [
            {
              id: specs[specs.length - 1].id,
              title: `${specs[specs.length - 1].instrumentShortName} · Misión 4 Química I`,
              criteriaCount: 4,
              markdown: makeValidMd(specs[specs.length - 1].instrumentName),
            },
          ],
        })
      );

    const res = await generateDiversifiedEvaluationInstruments({
      plan,
      missions,
      projectSection,
      evaluationSection: dummyEvalSection,
      planning,
      curriculum,
      teacherId: planning.teacherId,
    });

    expect(mockGenerateWithRotation).toHaveBeenCalledTimes(2);
    expect(res.documents).toHaveLength(specs.length);
    expect(res.plan.blockSummative.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // 2) Fail-closed: si persiste contenido con placeholder o vacío tras reintento -> lanza error explícito
    mockGenerateWithRotation.mockReset();
    mockGenerateWithRotation.mockResolvedValue(
      JSON.stringify({
        instruments: [
          {
            id: specs[0].id,
            title: 'Incompleto',
            criteriaCount: 1,
            markdown: '| Col |\n|---|\n| [completar] Química I |',
          },
        ],
      })
    );

    await expect(
      generateDiversifiedEvaluationInstruments({
        plan,
        missions,
        projectSection,
        evaluationSection: dummyEvalSection,
        planning,
        curriculum,
        teacherId: planning.teacherId,
      })
    ).rejects.toBeInstanceOf(DiversifiedInstrumentGenerationError);
  });

  it('coherencia 02/03/07, hash SSoT invariante al orden, transacción atómica (sin huérfanos) y rollback fail-closed', async () => {
    const { planning, curriculum, blueprint, missions, projectSection, allSessions } =
      buildFixturePlanning(12);
    const plan = selectBlockEvaluationPlan({ blueprint, planning, curriculum });

    const makeRichDoc = (
      spec: (typeof plan)['blockSummative'],
      idx: number
    ) => {
      const md =
        `# ${spec.instrumentName.toUpperCase()} · QUÍMICA I\n\n` +
        `Aplicado al proyecto Agua Limpia en la Comunidad y sesiones ${spec.sessionNumbers.join(', ')}.\n\n` +
        '| Indicador / Criterio | Excelente | Satisfactorio | Requiere Apoyo | Evidencia |\n' +
        '|---|---|---|---|---|\n' +
        `| Precisión de muestreo y análisis S${spec.sessionNumbers[0] ?? 1} | Ejecuta mediciones calibradas sin error | Error menor sin comprometer validez | Omite control | Bitácora |\n` +
        `| Interpretación estequiométrica en cisterna escolar | Calcula molaridad y pH correctamente | Un desajuste aritmético menor | Requiere andamiaje | Hoja técnica |\n` +
        `| Cumplimiento de seguridad en taller/laboratorio | Aplica EPP y disposición correcta | Ajuste preventivo menor | Incumple protocolo | Registro |\n`;
      return {
        specId: spec.id,
        scope: spec.scope,
        extraType: spec.extraType,
        title:
          spec.scope === 'block_summative'
            ? `${spec.instrumentShortName} · Evaluación Sumativa Bloque 1`
            : `${spec.instrumentShortName} · Misión ${spec.missionIndex} (${idx})`,
        contentText: md,
        contentHash: computeEvaluationExtrasHash([
          { extraType: spec.extraType, title: 'x', contentText: md },
        ]),
        criteriaCount: 4,
      };
    };

    const specs = [plan.blockSummative, ...plan.missionInstruments];
    const generatedDocs = specs.map((s, idx) => makeRichDoc(s, idx));

    const microResult = buildSessionMicroInstrumentsAndCompendium({
      plan,
      missions,
      sessionPlans: allSessions,
      blockName: blueprint.blockName,
      uacName: planning.uacName,
      schoolName: 'Bachillerato Oficial Puebla',
    });

    expect(microResult.microInstruments).toHaveLength(12);
    expect(microResult.compendiumDocument.extraType).toBe('exit_ticket');

    const allEvalDocs = [...generatedDocs, microResult.compendiumDocument];
    const ssoTHash = computeEvaluationExtrasHash(allEvalDocs);
    // Invariancia criptográfica respecto al orden de filas devuelto por SQL
    expect(computeEvaluationExtrasHash([...allEvalDocs].reverse())).toBe(ssoTHash);

    const completePlan = {
      ...plan,
      blockSummative: {
        ...plan.blockSummative,
        title: generatedDocs[0].title,
        contentHash: generatedDocs[0].contentHash,
      },
      missionInstruments: plan.missionInstruments.map((m, idx) => ({
        ...m,
        title: generatedDocs[idx + 1].title,
        contentHash: generatedDocs[idx + 1].contentHash,
      })),
      sessionMicroInstruments: microResult.microInstruments,
      microCompendiumTitle: microResult.compendiumDocument.title,
      microCompendiumHash: microResult.compendiumDocument.contentHash,
      renderedExtrasHash: ssoTHash,
    };

    const workbook: ActiveWorkTextbook = {
      id: 'wtb-test-b0',
      planningId: planning.id,
      blockIndex: 0,
      blockName: blueprint.blockName,
      version: 1,
      contractVersion: 'v3',
      subsystem: 'bge',
      targetPages: 16,
      totalPages: 16,
      totalWords: 7200,
      sessionsPerBlock: 12,
      generatedAt: new Date().toISOString(),
      qualityScore: 92,
      qualityWarning: false,
      coverData: {
        title: blueprint.blockName,
        subtitle: 'Misiones PAEC',
        subjectName: planning.uacName,
        semester: 2,
        blockNumber: 1,
        teacherName: 'Docente Titular',
        schoolName: 'Bachillerato Oficial Puebla',
      },
      tableOfContents: [],
      missions,
      projectSection,
      evaluationSection: {
        source: 'generated_fresh',
        rubric: [
          {
            criterion: 'Rigor experimental en muestras de agua comunitaria',
            weightPercent: 50,
            levels: [
              { levelName: 'Excelente' as const, points: 10, descriptor: 'Resultados exactos y validados' },
              { levelName: 'Bueno' as const, points: 8, descriptor: 'Resultados consistentes con ajuste menor' },
              { levelName: 'Suficiente' as const, points: 6, descriptor: 'Resultados básicos con apoyo' },
              { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Sin procedimiento completo' },
            ],
          },
          {
            criterion: 'Argumentación y reporte PAEC comunitario',
            weightPercent: 50,
            levels: [
              { levelName: 'Excelente' as const, points: 10, descriptor: 'Argumenta con evidencia sólida' },
              { levelName: 'Bueno' as const, points: 8, descriptor: 'Argumenta con claridad general' },
              { levelName: 'Suficiente' as const, points: 6, descriptor: 'Descripción elemental sin síntesis' },
              { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Sin conclusiones pertinentes' },
            ],
          },
        ],
        checklist: [
          { item: 'Usa equipo de seguridad NOM y bitácora completa en laboratorio escolar.', category: 'Seguridad' },
          { item: 'Registra mediciones de pH, masa y molaridad con unidades correctas del SI.', category: 'Procedimiento' },
          { item: 'Entrega reporte comunitario contrastado con el parámetro de calidad de agua.', category: 'Evidencia' },
        ],
        criticalThinkingQuiz: [
          {
            questionNumber: 1,
            question: '¿Cómo interpretas el exceso de dureza en la muestra escolar?',
            scenario: 'Pozo escolar Puebla',
            options: ['Por sales disueltas', 'Por temperatura ambiental'],
            answerExplanation: 'Las sales de calcio y magnesio incrementan la dureza total del agua.',
          },
        ],
        metacognitiveReflection: {
          prompts: ['¿Qué mejora metodológica aplicarías en la siguiente medición de campo?'],
        },
        diversifiedPlan: completePlan,
      },
    };

    // Verifica que diversifiedPlan NO duplica el Markdown completo del instrumento sumativo ni misiones
    const serializedPlan = JSON.stringify(workbook.evaluationSection.diversifiedPlan);
    expect(serializedPlan).not.toContain(generatedDocs[0].contentText);

    // Verifica coherencia 02_Secuencia y 03_Planes_Clase (sin fallback genérico de rúbrica+cotejo)
    const syncedSeq = buildBlockSequenceFromWorkbook(workbook, 0, blueprint.blockName);
    expect(syncedSeq?.sessions).toHaveLength(12);

    const extracted = extractMaterialsFromWorkbook(workbook, syncedSeq);
    expect(extracted.planesDeClase).toHaveLength(12);
    for (let i = 0; i < 12; i++) {
      const micro = completePlan.sessionMicroInstruments[i];
      const planClase = extracted.planesDeClase.find((p) => p.numeroSesion === micro.sessionNumber)!;
      const seqSess = syncedSeq!.sessions.find((s) => s.sessionNum === micro.sessionNumber)!;

      expect(planClase.instrumentoEvaluacion).toContain(micro.instrumentName);
      expect(planClase.instrumentoEvaluacion).not.toContain('Rúbrica de Desempeño y Lista de Cotejo');
      expect(seqSess.evaluation).toContain(micro.instrumentName);
    }

    // Verifica ordenamiento 07_Instrumentos (Sumativo -> Misiones 1..4 -> Micro-Instrumentos)
    const fakePersistedRows: PlanningExtra[] = [...allEvalDocs]
      .reverse()
      .map((doc, idx) => ({
        id: `extra-${idx}`,
        planningId: planning.id,
        type: doc.extraType,
        title: doc.title,
        keyIndex: 0,
        contentText: doc.contentText,
        createdAt: new Date(2026, 11, 1, 12, 0, idx),
      }));

    const ordered07 = selectEvaluationExtrasOrdered(
      fakePersistedRows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        key_index: r.keyIndex,
        content_text: r.contentText,
        created_at: r.createdAt,
      })),
      null,
      0
    );
    expect(ordered07[0].title).toContain('Sumativa');
    expect(ordered07[ordered07.length - 1].type).toBe('exit_ticket');

    // Verifica R1 S7 valida hash SSoT exacto sin requerir checklist singleton si no fue elegido
    const r1Pass = reviewBlockMaterials({
      workbook,
      blockSequence: syncedSeq,
      extracted,
      persistedExtras: [
        ...extracted.planesDeClase.map((p, idx) => ({
          id: `lp-${idx}`,
          type: 'lesson_plan',
          title: `Plan de Clase: Sesión ${p.numeroSesion} · ${p.tituloSesion}`,
          key_index: 0,
          content_text: `# PLAN ${p.numeroSesion}\nFase de Apertura: ${p.apertura.actividadDocente}\nFase de Desarrollo: ${p.desarrollo.actividadEstudiante}\nFase de Cierre: ${p.cierre.evaluacionFormativa}\nEvidencia: ${p.cierre.productoEsperado}\nMetacognicion: ${p.cierre.metacognicion}`.padEnd(350, ' .'),
        })),
        {
          id: 'ak-1',
          type: 'teacher_guide',
          title: 'Solucionario Bloque 1',
          key_index: 0,
          content_text: extracted.solucionarioDocente,
        },
        {
          id: 'dm-1',
          type: 'material',
          title: 'Materiales Bloque 1',
          key_index: 0,
          content_text: extracted.materialDidactico,
        },
        ...fakePersistedRows.map((r) => ({
          id: r.id,
          type: r.type,
          title: r.title,
          key_index: r.keyIndex,
          content_text: r.contentText,
        })),
      ],
      checkFullBlockPersistence: true,
    });
    expect(r1Pass.byMaterial.rubric.issues.some((i) => i.code === 'S7_DIVERSIFIED_HASH_MISMATCH')).toBe(
      false
    );
    expect(r1Pass.byMaterial.checklist.issues.some((i) => i.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(
      false
    );

    // Verifica transacción atómica en cascadeBlockMaterials:
    // Debe borrar TODOS los tipos evaluativos (`EVALUATION_EXTRA_TYPES`), actualizar `workbooks_json` + `sequence_json`,
    // e insertar los 6 instrumentos diversificados + 12 lesson plans + material/guías en 1 sola transacción
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    mockSqlFn.mockReset();
    mockSqlFn.mockImplementation(async (strings: TemplateStringsArray) => {
      const joined = strings.join(' ? ');
      if (joined.includes('FROM plannings')) {
        return [
          {
            uac_name: planning.uacName,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            sequence_json: null,
            content_json: null,
            extracted_data: null,
            workbooks_json: null,
          },
        ];
      }
      return [];
    });
    (mockSqlFn as unknown as { transaction: unknown }).transaction = vi.fn(
      async (build: (exec: typeof mockSqlFn) => Promise<unknown>[]) => {
        const exec = ((strings: TemplateStringsArray, ...params: unknown[]) => {
          const joined = strings.join(' ? ');
          capturedQueries.push({ sql: joined, params });
          if (joined.includes('UPDATE plannings') && joined.includes('RETURNING id')) {
            return Promise.resolve([{ id: planning.id }]);
          }
          return Promise.resolve([]);
        }) as unknown as typeof mockSqlFn;
        const promises = build(exec);
        return Promise.all(promises);
      }
    );

    attachTransientEvaluationDocuments(workbook, allEvalDocs);
    const cascadeOk = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });

    expect(cascadeOk.success).toBe(true);
    expect(
      (mockSqlFn as unknown as { transaction: ReturnType<typeof vi.fn> }).transaction
    ).toHaveBeenCalledTimes(1);

    const planningUpdate = capturedQueries.find((q) => q.sql.includes('SET workbooks_json'));
    expect(planningUpdate).toBeDefined();
    expect(planningUpdate!.sql).toContain('sequence_json');

    const evalDelete = capturedQueries.find(
      (q) =>
        q.sql.includes('DELETE FROM planning_extras') &&
        Array.isArray(q.params[2]) &&
        (q.params[2] as string[]).length === EVALUATION_EXTRA_TYPES.length
    );
    expect(evalDelete).toBeDefined();

    // Rollback fail-closed ante fallo dentro de la transacción SQL
    (mockSqlFn as unknown as { transaction: unknown }).transaction = vi.fn(async () => {
      throw new Error('simulated DB constraint rollback');
    });
    const cascadeFail = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(cascadeFail.success).toBe(false);
    expect(cascadeFail.error).toContain('simulated DB constraint rollback');

    // Bloqueante 1a: bajo db.transaction, si UPDATE ... RETURNING id afecta 0 filas (conflicto versión),
    // cada DELETE/INSERT exige EXISTS(lastWriteToken/version), se incluye la aserción final y retorna success:false
    const conflictTxQueries: string[] = [];
    (mockSqlFn as unknown as { transaction: unknown }).transaction = vi.fn(
      async (build: (exec: typeof mockSqlFn) => Promise<unknown>[]) => {
        const exec = ((strings: TemplateStringsArray) => {
          const joined = strings.join(' ? ');
          conflictTxQueries.push(joined);
          if (joined.includes('UPDATE plannings') && joined.includes('RETURNING id')) {
            return Promise.resolve([]); // 0 filas afectadas por conflicto de versión
          }
          return Promise.resolve([]);
        }) as unknown as typeof mockSqlFn;
        return Promise.all(build(exec));
      }
    );
    const conflictTxRes = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(conflictTxRes.success).toBe(false);
    expect(conflictTxRes.error).toContain('0 filas');
    const guardedMutations = conflictTxQueries.filter(
      (q) => q.includes('DELETE FROM planning_extras') || q.includes('INSERT INTO planning_extras')
    );
    expect(guardedMutations.length).toBeGreaterThan(0);
    expect(guardedMutations.every((q) => q.includes("lastWriteToken"))).toBe(true);
    expect(conflictTxQueries.some((q) => q.includes('WORKBOOK_VERSION_CONFLICT'))).toBe(true);

    // Bloqueante 1b: sin .transaction (secuencial), UPDATE 0 filas aborta ANTES de ejecutar DELETE/INSERT
    delete (mockSqlFn as unknown as { transaction?: unknown }).transaction;
    const seqQueries: string[] = [];
    mockSqlFn.mockImplementation(async (strings: TemplateStringsArray) => {
      const joined = strings.join(' ? ');
      seqQueries.push(joined);
      if (joined.includes('FROM plannings') && joined.includes('SELECT')) {
        return [
          {
            uac_name: planning.uacName,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            sequence_json: null,
            content_json: null,
            extracted_data: null,
            workbooks_json: { block_0: { version: 5 } },
          },
        ];
      }
      if (joined.includes('UPDATE plannings')) {
        return []; // 0 filas afectadas
      }
      return [];
    });
    const seqConflictRes = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(seqConflictRes.success).toBe(false);
    expect(
      seqQueries.some((q) => q.includes('DELETE FROM planning_extras') || q.includes('INSERT INTO planning_extras'))
    ).toBe(false);

    // Bloqueante #2 (Reauditoría): retry con alreadyPersistedForJob = true también blinda DELETE/INSERT + assertion final
    const retryTxQueries: string[] = [];
    const retryJobId = 'job-retry-atomic-1';
    const retryToken = 'tok-job-retry-1';
    mockSqlFn.mockImplementation(async (strings: TemplateStringsArray) => {
      const joined = strings.join(' ? ');
      if (joined.includes('FROM plannings')) {
        return [
          {
            uac_name: planning.uacName,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            sequence_json: null,
            content_json: null,
            extracted_data: null,
            workbooks_json: {
              block_0: {
                version: 4,
                lastJobId: retryJobId,
                lastWriteToken: retryToken,
                current: { ...workbook, version: 4 },
              },
            },
          },
        ];
      }
      return [];
    });
    (mockSqlFn as unknown as { transaction: unknown }).transaction = vi.fn(
      async (build: (exec: typeof mockSqlFn) => Promise<unknown>[]) => {
        const exec = ((strings: TemplateStringsArray) => {
          const joined = strings.join(' ? ');
          retryTxQueries.push(joined);
          // Otro job cambió lastWriteToken/version después del SELECT inicial -> UPDATE/SELECT Paso 0 afecta 0 filas
          return Promise.resolve([]);
        }) as unknown as typeof mockSqlFn;
        return Promise.all(build(exec));
      }
    );
    const retryTxConflict = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      jobId: retryJobId,
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(retryTxConflict.success).toBe(false);
    expect(retryTxConflict.error).toContain('0 filas');
    expect(retryTxQueries[0]).not.toContain('SET workbooks_json');
    expect(retryTxQueries[0]).toContain('SET sequence_json');
    expect(retryTxQueries[0]).toContain('lastWriteToken');
    const retryMutations = retryTxQueries.filter(
      (q) => q.includes('DELETE FROM planning_extras') || q.includes('INSERT INTO planning_extras')
    );
    expect(retryMutations.length).toBeGreaterThan(0);
    expect(
      retryMutations.every(
        (q) => q.includes('lastWriteToken') && q.includes('COALESCE') && q.includes('p_guard')
      )
    ).toBe(true);
    expect(retryTxQueries.some((q) => q.includes('WORKBOOK_VERSION_CONFLICT'))).toBe(true);

    // Secuencial con alreadyPersistedForJob = true: Paso 0 con guard retorna [] -> 0 DELETE/INSERT ejecutados
    delete (mockSqlFn as unknown as { transaction?: unknown }).transaction;
    const retrySeqQueries: string[] = [];
    let retrySelectCount = 0;
    mockSqlFn.mockImplementation(async (strings: TemplateStringsArray) => {
      const joined = strings.join(' ? ');
      retrySeqQueries.push(joined);
      if (joined.includes('SELECT id, uac_name') || joined.includes('sequence_json')) {
        if (joined.startsWith('\n          UPDATE plannings') || joined.includes('RETURNING id')) {
          return []; // guard falló tras cambio concurrente de versión/token
        }
        retrySelectCount += 1;
        if (retrySelectCount === 1) {
          return [
            {
              uac_name: planning.uacName,
              component: planning.component,
              curriculum_name: planning.curriculumName,
              sequence_json: null,
              content_json: null,
              extracted_data: null,
              workbooks_json: {
                block_0: {
                  version: 4,
                  lastJobId: retryJobId,
                  lastWriteToken: retryToken,
                  current: { ...workbook, version: 4 },
                },
              },
            },
          ];
        }
      }
      return [];
    });
    const retrySeqConflict = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      jobId: retryJobId,
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(retrySeqConflict.success).toBe(false);
    expect(retrySeqQueries.some((q) => q.includes('SET workbooks_json'))).toBe(false);
    expect(
      retrySeqQueries.some(
        (q) => q.includes('DELETE FROM planning_extras') || q.includes('INSERT INTO planning_extras')
      )
    ).toBe(false);

    // P1 (Reauditoría): retry con alreadyPersistedForJob = true SIN syncedBlockSeq usa SELECT ... FOR UPDATE en Paso 0
    const seqSyncSpy = vi
      .spyOn(workbookSequenceSync, 'buildBlockSequenceFromWorkbook')
      .mockReturnValueOnce({
        blockIndex: 0,
        blockName: workbook.blockName,
        hours: 0,
        sessions: [],
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
    const noSeqTxQueries: string[] = [];
    mockSqlFn.mockImplementation(async (strings: TemplateStringsArray) => {
      const joined = strings.join(' ? ');
      if (joined.includes('FROM plannings')) {
        return [
          {
            uac_name: planning.uacName,
            component: planning.component,
            curriculum_name: planning.curriculumName,
            sequence_json: { 0: syncedSeq },
            content_json: null,
            extracted_data: null,
            workbooks_json: {
              block_0: {
                version: 4,
                lastJobId: retryJobId,
                lastWriteToken: retryToken,
                current: { ...workbook, version: 4 },
              },
            },
          },
        ];
      }
      return [];
    });
    (mockSqlFn as unknown as { transaction: unknown }).transaction = vi.fn(
      async (build: (exec: typeof mockSqlFn) => Promise<unknown>[]) => {
        const exec = ((strings: TemplateStringsArray) => {
          const joined = strings.join(' ? ');
          noSeqTxQueries.push(joined);
          return Promise.resolve([]); // Simula lock liberado tras mutación concurrente: 0 filas en SELECT ... FOR UPDATE
        }) as unknown as typeof mockSqlFn;
        return Promise.all(build(exec));
      }
    );
    const noSeqConflict = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      jobId: retryJobId,
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    seqSyncSpy.mockRestore();
    expect(noSeqConflict.success).toBe(false);
    expect(noSeqConflict.error).toContain('0 filas');
    expect(noSeqTxQueries.length).toBeGreaterThan(1);
    expect(noSeqTxQueries[0]).not.toContain('UPDATE plannings');
    expect(noSeqTxQueries[0]).toContain('SELECT id FROM plannings');
    expect(noSeqTxQueries[0]).toContain('FOR UPDATE');
    expect(noSeqTxQueries[0]).toContain('lastWriteToken');
    expect(noSeqTxQueries[noSeqTxQueries.length - 1]).toContain('WORKBOOK_VERSION_CONFLICT');

    // S7 vivo en descarga scoped (checkFullBlockPersistence:false + checkDiversifiedEvaluationSuite:true)
    const tamperedDocs = [...allEvalDocs];
    tamperedDocs[0] = { ...tamperedDocs[0], contentText: `${tamperedDocs[0].contentText}\n<!-- alterado -->` };
    const s7ScopedFail = reviewBlockMaterials({
      workbook,
      blockSequence: syncedSeq,
      extracted,
      persistedExtras: tamperedDocs.map((d, idx) => ({
        id: `tamper-${idx}`,
        type: d.extraType,
        title: d.title,
        key_index: 0,
        content_text: d.contentText,
      })),
      checkFullBlockPersistence: false,
      checkDiversifiedEvaluationSuite: true,
    });
    expect(s7ScopedFail.ok).toBe(false);
    expect(
      s7ScopedFail.errors.some((i) => i.code === 'S7_DIVERSIFIED_HASH_MISMATCH')
    ).toBe(true);

    // Conteo exacto obligatorio (rechaza extras sobrantes > expected) y hash obligatorio
    const extraCountOverflow = await cascadeBlockMaterials(planning.id, 0, workbook, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: [...allEvalDocs, allEvalDocs[allEvalDocs.length - 1]],
    });
    expect(extraCountOverflow.success).toBe(false);
    expect(extraCountOverflow.error).toContain('Conteo exacto');

    const wbWithoutHash: ActiveWorkTextbook = {
      ...workbook,
      evaluationSection: {
        ...workbook.evaluationSection,
        diversifiedPlan: { ...completePlan, renderedExtrasHash: undefined },
      },
    };
    const missingHashRes = await cascadeBlockMaterials(planning.id, 0, wbWithoutHash, planning.teacherId, {
      failOnAnyError: true,
      persistWorkbookAtomically: true,
      diversifiedEvaluationDocuments: allEvalDocs,
    });
    expect(missingHashRes.success).toBe(false);
    expect(missingHashRes.error).toContain('renderedExtrasHash');
  });

  it('normaliza títulos arbitrarios (ej. exam "Examen de bloque") para asegurar orden de 07_Instrumentos y soporta cuarentena segura', async () => {
    const { planning, curriculum, blueprint, missions, projectSection } = buildFixturePlanning(12);
    const plan = selectBlockEvaluationPlan({ blueprint, planning, curriculum });
    const dummyEvalSection = {
      source: 'generated_fresh' as const,
      rubric: [
        {
          criterion: 'Dominio conceptual Química I',
          weightPercent: 100,
          levels: [
            { levelName: 'Excelente' as const, points: 10, descriptor: 'Excelente dominio' },
            { levelName: 'Bueno' as const, points: 8, descriptor: 'Buen dominio' },
            { levelName: 'Suficiente' as const, points: 6, descriptor: 'Suficiente' },
            { levelName: 'Requiere Apoyo' as const, points: 4, descriptor: 'Requiere apoyo' },
          ],
        },
      ],
      checklist: [
        { item: 'Aplica protocolo de laboratorio e instrumento NOM completo.', category: 'Seguridad' },
        { item: 'Registra mediciones de agua escolar en bitácora calibrada.', category: 'Procedimiento' },
      ],
      criticalThinkingQuiz: [],
      metacognitiveReflection: { prompts: ['¿Qué aprendizaje clave obtuviste hoy?'] },
    };

    const specs = [plan.blockSummative, ...plan.missionInstruments];
    const examMarkdown =
      '# EXAMEN DE BLOQUE QUÍMICA I\n\nProyecto Agua Limpia en la Comunidad.\n\n' +
      '| Reactivo | Tipo | Saber | Respuesta | Puntaje |\n' +
      '|---|---|---|---|---|\n' +
      '| Calcula molaridad de muestra escolar | Opción múltiple | Estequiometría | 0.25 M en cisterna | 25 |\n'.repeat(4);

    // Simula salida IA con título arbitrario "Examen de bloque" (sin palabra Sumativa) y texto rodeado por markdown
    mockGenerateWithRotation.mockResolvedValueOnce(
      'Aquí tienes el resultado solicitado:\n```json\n' +
        JSON.stringify({
          instruments: specs.map((s, i) => ({
            id: s.id,
            title: i === 0 ? 'Examen de bloque' : `Actividad evaluativa ${s.missionIndex}`,
            criteriaCount: 4,
            markdown: examMarkdown,
          })),
        }) +
        '\n```'
    );

    const gen = await generateDiversifiedEvaluationInstruments({
      plan,
      missions,
      projectSection,
      evaluationSection: dummyEvalSection,
      planning,
      curriculum,
      teacherId: planning.teacherId,
    });

    expect(gen.documents[0].title).toBe('Evaluación Sumativa — Examen de bloque');
    expect(gen.documents[1].title).toMatch(/^Misión 1 — /);

    // Invertido intencionalmente en DB (misiones antes del sumativo y un registro cuarentenado)
    const quarantined = mapRawPlanningExtra({
      id: 'q-99',
      planning_id: planning.id,
      type: 'future_unknown_v9',
      title: 'Instrumento futuro',
      key_index: 0,
      content_text: 'contenido futuro',
      created_at: new Date(),
    });
    expect(quarantined.rawTypeQuarantined).toBe('future_unknown_v9');

    const dbOrderedInput = [
      ...gen.documents.slice(1).map((d, i) => ({
        id: `doc-m-${i + 1}`,
        type: d.extraType,
        title: d.title,
        key_index: 0,
        content_text: d.contentText,
        created_at: new Date(2026, 11, 1, 10, 0, i),
      })),
      {
        id: 'doc-sum-0',
        type: 'exam',
        title: gen.documents[0].title,
        key_index: 0,
        content_text: gen.documents[0].contentText,
        created_at: new Date(2026, 11, 1, 10, 5, 0), // creado después, pero igual debe ir primero
      },
      {
        id: quarantined.id,
        type: quarantined.type,
        title: quarantined.title,
        key_index: quarantined.key_index,
        content_text: quarantined.content_text,
        created_at: quarantined.created_at,
        rawTypeQuarantined: quarantined.rawTypeQuarantined,
      },
    ];

    const ordered = selectEvaluationExtrasOrdered(dbOrderedInput, null, 0);
    expect(ordered).toHaveLength(gen.documents.length);
    expect(ordered[0].id).toBe('doc-sum-0');
    expect(ordered[0].title).toBe('Evaluación Sumativa — Examen de bloque');
    expect(ordered.some((x) => x.id === 'q-99')).toBe(false);

    // Bloqueante #1 (Reauditoría): Misión con "Integrador" en el título y created_at ANTERIOR al sumativo
    const integradorOrder = selectEvaluationExtrasOrdered(
      [
        {
          id: 'mission-integrador',
          type: 'case_guide',
          title: 'Misión 1 — Proyecto Integrador Comunitario',
          key_index: 0,
          content_text: 'Misión integradora',
          created_at: new Date('2026-11-01T10:00:00.000Z'),
        },
        {
          id: 'micro-0',
          type: 'exit_ticket',
          title: 'Micro-Instrumentos Formativos de Sesión',
          key_index: 0,
          content_text: 'Tickets',
          created_at: new Date('2026-11-01T09:00:00.000Z'),
        },
        {
          id: 'sum-bloque',
          type: 'rubric',
          title: 'Evaluación Sumativa — Defensa del Bloque I',
          key_index: 0,
          content_text: 'Sumativo',
          created_at: new Date('2026-11-02T10:00:00.000Z'),
        },
      ],
      null,
      0
    );
    expect(integradorOrder.map((x) => x.id)).toEqual(['sum-bloque', 'mission-integrador', 'micro-0']);

    // Bloqueante #3 (Helper S7): reviewCombinedExtrasBeforeExport detecta bloque con diversifiedPlan y 0 extras
    const block0Persisted = dbOrderedInput
      .filter((d) => !('rawTypeQuarantined' in d))
      .map((d) => ({ ...d, key_index: 0 }));
    const block0WorkbookForAudit: ActiveWorkTextbook = {
      id: 'wtb-b0',
      planningId: planning.id,
      blockIndex: 0,
      blockName: 'Bloque I',
      version: 1,
      subsystem: 'bge',
      targetPages: 30,
      totalPages: 30,
      totalWords: 12000,
      generatedAt: '2026-12-01T00:00:00.000Z',
      qualityScore: 95,
      qualityWarning: false,
      coverData: {
        title: 'Bloque I',
        subtitle: 'Subtítulo',
        subjectName: planning.uacName,
        semester: planning.semester,
        blockNumber: 1,
        teacherName: 'Docente Demo',
        schoolName: 'Plantel Centro',
      },
      tableOfContents: [],
      missions,
      projectSection,
      evaluationSection: {
        ...dummyEvalSection,
        diversifiedPlan: {
          ...plan,
          renderedExtrasHash: computeEvaluationExtrasHash(gen.documents),
        },
      },
    };
    const block1PlanWorkbook: ActiveWorkTextbook = {
      ...block0WorkbookForAudit,
      id: 'wtb-b1',
      blockIndex: 1,
      blockName: 'Bloque II',
    };
    const combinedAudit = await reviewCombinedExtrasBeforeExport({
      planningId: planning.id,
      planning: {
        uac_name: planning.uacName,
        component: planning.component,
        curriculum_name: planning.curriculumName,
        workbooks_json: {
          block_0: { version: 1, current: block0WorkbookForAudit },
          block_1: { version: 1, current: block1PlanWorkbook },
        },
      },
      cleanType: 'evaluation',
      isEvaluationType: true,
      blockIndex: null,
      allExtras: block0Persisted,
      getBlockWorkbook: async (_id, bIdx) =>
        bIdx === 1 ? block1PlanWorkbook : bIdx === 0 ? block0WorkbookForAudit : null,
    });
    expect(combinedAudit.errors.some((issue) => issue.code === 'S7_MISSING_PERSISTED_MATERIAL')).toBe(true);

    // No-bloqueante #2: registros cuarentenados excluidos en TODOS los selectores + S7
    expect(isNotQuarantinedExtra(quarantined)).toBe(false);
    expect(
      selectExtrasForBlock(
        [
          { id: 'mat-ok', type: 'material', title: 'Material OK', key_index: 0, content_text: 'ok' },
          quarantined,
        ],
        null,
        0,
        'material'
      ).map((x) => x.id)
    ).toEqual(['mat-ok']);
    expect(
      selectAllExtrasCombined(
        [
          { id: 'mat-ok', type: 'material', title: 'Material OK', key_index: 0, content_text: 'ok' },
          quarantined,
        ],
        null,
        'material'
      ).map((x) => x.id)
    ).toEqual(['mat-ok']);
  });

  it('UI Hub y etiquetas de catálogo soportan instrumentos diversificados y preservan compatibilidad legacy', () => {
    for (const t of ALL_PLANNING_EXTRA_TYPES) {
      expect(PLANNING_EXTRA_TYPE_UI_LABELS[t]).toBeTruthy();
    }

    const baseProps = {
      planning: {
        id: 'plan-ui-1',
        teacherId: 't-1',
        uacName: 'Química I',
        semester: 2,
        component: 'fundamental' as const,
        curriculumName: 'MCCEMS',
        paecContext: 'Agua limpia escolar',
        extractedData: null,
        contentJson: null,
        status: 'generated' as const,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      sequenceData: {},
      totalSessions: 12,
      generatedWorkbookCount: 1,
      totalWorkbookBlocks: 3,
      semestralReady: false,
      blockReviews: {},
    };

    // Legacy: solo rubric + checklist -> etiqueta clásica preservada
    const legacyHtml = renderToStaticMarkup(
      React.createElement(PlanningDownloadsHub, {
        ...baseProps,
        extras: [
          { id: '1', planningId: 'plan-ui-1', type: 'rubric', title: 'R1', keyIndex: 0, contentText: 'a', createdAt: new Date() },
          { id: '2', planningId: 'plan-ui-1', type: 'checklist', title: 'C1', keyIndex: 0, contentText: 'b', createdAt: new Date() },
        ],
      })
    );
    expect(legacyHtml).toContain('1 rúbricas · 1 listas');

    // Diversificado PR 5.1 (con un extra cuarentenado ignorado) -> cuenta solo los válidos
    const diversifiedHtml = renderToStaticMarkup(
      React.createElement(PlanningDownloadsHub, {
        ...baseProps,
        extras: [
          { id: '1', planningId: 'plan-ui-1', type: 'portfolio', title: 'P1', keyIndex: 0, contentText: 'a', createdAt: new Date() },
          { id: '2', planningId: 'plan-ui-1', type: 'observation_guide', title: 'O1', keyIndex: 0, contentText: 'b', createdAt: new Date() },
          { id: '3', planningId: 'plan-ui-1', type: 'safety_checklist', title: 'S1', keyIndex: 0, contentText: 'c', createdAt: new Date() },
          { id: '4', planningId: 'plan-ui-1', type: 'exit_ticket', title: 'E1', keyIndex: 0, contentText: 'd', createdAt: new Date() },
          {
            id: '5',
            planningId: 'plan-ui-1',
            type: 'material',
            rawTypeQuarantined: 'future_unknown',
            title: 'Q1',
            keyIndex: 0,
            contentText: 'x',
            createdAt: new Date(),
          },
        ],
      })
    );
    expect(diversifiedHtml).toContain('4 instrumentos (4 tipos)');
  });
});
