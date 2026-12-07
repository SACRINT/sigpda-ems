import { describe, it, expect } from 'vitest';
import {
  CATALOGO_INSTRUMENTOS_EVALUACION,
  obtenerInstrumentoPorId,
  sugerirInstrumentoParaEvidencia,
} from '@/lib/catalogo-instrumentos';
import {
  ALL_PLANNING_EXTRA_TYPES,
  EVALUATION_EXTRA_TYPES,
  NEW_DIVERSIFIED_EVALUATION_TYPES,
} from '@/lib/planning-extras-types';
import type { FamiliaDisciplinar, TipoEvidencia } from '@/lib/curriculum-evidence-engine';
import {
  assertValidBlockEvaluationPlan,
  selectBlockEvaluationPlan,
} from '@/lib/guide-engine/evaluation-plan-selector';
import type { BlockBlueprint } from '@/lib/guide-engine/blueprint-architect-agent';
import type { CurriculumContext } from '@/lib/guide-engine/curriculum-context-agent';
import type { Planning } from '@/types/planning';

const ALLOWED_FAMILIES = new Set<FamiliaDisciplinar | 'todas'>([
  'dibujo_tecnico',
  'pensamiento_variacional',
  'fisica_quimica',
  'humanidades_filosofia',
  'lengua_comunicacion',
  'economico_administrativo',
  'formacion_laboral',
  'socioemocional',
  'cultura_digital',
  'otra',
  'todas',
]);

const ALLOWED_EVIDENCE_TYPES = new Set<TipoEvidencia>([
  'producto',
  'portafolio',
  'reporte',
  'prototipo',
  'bitacora',
  'bitácora',
  'modelo',
  'croquis',
  'disertacion',
  'disertación',
  'antologia',
  'antología',
  'manual',
  'fichaTecnica',
  'ficha_tecnica',
]);

function makeTestPlanning(overrides: Partial<Planning> = {}): Planning {
  return {
    id: 'plan-selector-test-001',
    teacherId: 'teacher-selector-test-001',
    uacName: 'Química I',
    semester: 2,
    component: 'fundamental',
    curriculumName: 'MCCEMS',
    paecContext: 'Monitoreo y mitigación de la calidad del agua escolar',
    extractedData: null,
    contentJson: null,
    status: 'generated',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeTestCurriculum(uacName = 'Química I'): CurriculumContext {
  return {
    uacName,
    semester: 2,
    subsystem: 'bge',
    component: 'fundamental',
    targetPages: { min: 14, max: 20 },
    targetWords: { min: 6000, max: 9000 },
    disciplineArea: 'Ciencias Naturales y Experimentales',
    pedagogicalOrientation: 'Indagación experimental guiada',
    applicableNorms: ['NOM-003-STPS', 'NOM-018-STPS'],
    safetyRules: ['Uso obligatorio de bata y lentes de seguridad'],
    paecConnection: {
      projectName: 'Agua Limpia en tu Plantel',
      communityProblem: 'Presencia de sólidos disueltos y turbidez en cisternas escolares',
      suggestedHooks: ['Muestreo experimental', 'Interpretación estequiométrica'],
    },
    studentProfile: {
      contextDescription: 'Estudiantes de bachillerato en contexto semiurbano de Puebla',
      scaffoldingAdvice: 'Conectar mediciones reales del plantel con cálculos paso a paso',
    },
  };
}

function makeDynamicBlueprint(totalSessions: number, uacName = 'Química I'): BlockBlueprint {
  const missionCount = totalSessions === 6 ? 3 : 4;
  const baseSize = Math.floor(totalSessions / missionCount);
  let remainder = totalSessions - baseSize * missionCount;
  let cursor = 1;

  const missionTypes: Array<'foundation' | 'lab' | 'project' | 'evaluation'> = [
    'foundation',
    'lab',
    'project',
    'evaluation',
  ];

  const missions = Array.from({ length: missionCount }, (_, idx) => {
    const count = baseSize + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    const sessionNumbers = Array.from({ length: count }, (__, j) => cursor + j);
    cursor += count;
    const mType = missionTypes[Math.min(idx, missionTypes.length - 1)];
    return {
      missionIndex: idx + 1,
      title: `Misión ${idx + 1}: ${uacName} (${mType})`,
      sessionNumbers,
      sessionTopic:
        mType === 'lab'
          ? 'Práctica experimental con protocolo de seguridad NOM y bitácora'
          : mType === 'project'
            ? 'Prototipo funcional para diagnóstico comunitario'
            : `Tópico formativo de fase ${mType}`,
      focus: `Evidencia situada de sesiones ${sessionNumbers[0]} a ${sessionNumbers[sessionNumbers.length - 1]}`,
      missionType: mType,
      targetPages: 4,
      targetWords: 1800,
    };
  });

  const sessions = missions.flatMap((m) =>
    m.sessionNumbers.map((sessionNum) => ({
      sessionNum,
      totalSessions,
      activityIndex: 0,
      activityName: m.title,
      phase: (m.missionType === 'foundation'
        ? 'Apertura'
        : m.missionType === 'evaluation'
          ? 'Cierre'
          : 'Desarrollo') as 'Apertura' | 'Desarrollo' | 'Cierre',
      phaseColor: { bg: '#000', text: '#fff', border: '#333' },
      title: `Sesión ${sessionNum}: ${m.sessionTopic}`,
      description: `Sesión práctica ${sessionNum}`,
      focus: m.focus,
      teachingActivity: 'Mediación guiada',
      learningActivity: 'Resolución experimental y registro',
      evidence: `Producto de sesión ${sessionNum}`,
      evaluation: 'Formativa continua',
    }))
  );

  return {
    blockIndex: 0,
    blockName: 'Bloque I: Reacciones y Calidad del Agua',
    totalSessions,
    sessions,
    missions,
    projectBlueprint: {
      artifactName: 'Prototipo de filtro y protocolo de análisis de agua comunitaria',
      targetPages: 5,
      targetWords: 2000,
      targetSessions: missions[missions.length - 1].sessionNumbers,
    },
    evaluationBlueprint: {
      reuseExtras: false,
      targetPages: 4,
      targetWords: 1600,
    },
    totalPlannedWords: 7200,
    totalPlannedPages: 16,
  };
}

describe('PR 5.1 · Catálogo de 19 Instrumentos y Selector Determinista', () => {
  it('catálogo contiene exactamente 19 instrumentos tipados estrictamente y 0 tipos CHECK huérfanos', () => {
    expect(CATALOGO_INSTRUMENTOS_EVALUACION).toHaveLength(19);

    const ids = new Set(CATALOGO_INSTRUMENTOS_EVALUACION.map((i) => i.id));
    expect(ids.size).toBe(19);

    const mappedExtraTypes = new Set<string>();
    for (const inst of CATALOGO_INSTRUMENTOS_EVALUACION) {
      expect(EVALUATION_EXTRA_TYPES).toContain(inst.extraType);
      expect(ALL_PLANNING_EXTRA_TYPES).toContain(inst.extraType);
      mappedExtraTypes.add(inst.extraType);

      for (const fam of inst.familiasAfines) {
        expect(ALLOWED_FAMILIES.has(fam)).toBe(true);
      }
      for (const evType of inst.tiposEvidenciaCompatibles) {
        expect(ALLOWED_EVIDENCE_TYPES.has(evType)).toBe(true);
      }
    }

    // Cada uno de los 13 nuevos tipos en CHECK debe estar cubierto por el catálogo
    for (const newType of NEW_DIVERSIFIED_EVALUATION_TYPES) {
      expect(mappedExtraTypes.has(newType)).toBe(true);
    }
    for (const evalType of EVALUATION_EXTRA_TYPES) {
      expect(mappedExtraTypes.has(evalType)).toBe(true);
    }
  });

  it('obtenerInstrumentoPorId resuelve los 19 instrumentos sin colisiones (incluyendo registro_anecdotico vs bitacora)', () => {
    for (const inst of CATALOGO_INSTRUMENTOS_EVALUACION) {
      expect(obtenerInstrumentoPorId(inst.id)?.id).toBe(inst.id);
      expect(obtenerInstrumentoPorId(inst.nombre)?.id).toBe(inst.id);
    }

    expect(obtenerInstrumentoPorId('registro anecdótico')?.id).toBe('registro_anecdotico');
    expect(obtenerInstrumentoPorId('prueba objetiva mixta')?.id).toBe('prueba_objetiva_mixta');
    expect(obtenerInstrumentoPorId('guía de debate y foro')?.id).toBe('guia_debate_foro');
    expect(obtenerInstrumentoPorId('lista de verificación de seguridad NOM')?.id).toBe(
      'lista_verificacion_seguridad_nom'
    );
    expect(obtenerInstrumentoPorId('matriz de organizador gráfico')?.id).toBe(
      'matriz_organizador_grafico'
    );
  });

  it('sugerirInstrumentoParaEvidencia puede seleccionar instrumentos nuevos según contexto real', () => {
    const debatePick = sugerirInstrumentoParaEvidencia({
      actividadNombre: 'Foro deliberativo sobre bioética',
      evidencia: 'Debate parlamentario con contrarréplica',
      momento: 'cierre',
      agente: 'Coevaluación',
      uacName: 'Humanidades I',
      tipoEvidencia: 'disertacion',
    });
    expect(debatePick.id).toBe('guia_debate_foro');

    const safetyPick = sugerirInstrumentoParaEvidencia({
      actividadNombre: 'Práctica de soldadura y EPP NOM-027',
      evidencia: 'Protocolo de bioseguridad y seguridad industrial',
      momento: 'desarrollo',
      uacName: 'Mantenimiento Industrial',
      component: 'laboral',
      tipoEvidencia: 'manual',
    });
    expect(safetyPick.id).toBe('lista_verificacion_seguridad_nom');

    const examPick = sugerirInstrumentoParaEvidencia({
      actividadNombre: 'Evaluación escrita de cierre con reactivos mixtos',
      evidencia: 'Examen de opción múltiple contextualizado',
      momento: 'sumativa',
      agente: 'Heteroevaluación',
      uacName: 'Pensamiento Matemático II',
      tipoEvidencia: 'reporte',
    });
    expect(examPick.id).toBe('prueba_objetiva_mixta');
  });

  it('es completamente determinista entre ejecuciones repetidas (sin timestamp inestable)', () => {
    const planning = makeTestPlanning({ uacName: 'Química I' });
    const curriculum = makeTestCurriculum('Química I');
    const blueprint = makeDynamicBlueprint(18, 'Química I');

    const run1 = selectBlockEvaluationPlan({ blueprint, planning, curriculum });
    const run2 = selectBlockEvaluationPlan({ blueprint, planning, curriculum });
    expect(run1).toEqual(run2);
  });

  it.each([6, 12, 18, 24, 30])(
    'selectBlockEvaluationPlan soporta dinámicamente %i sesiones sin hardcodear 18',
    (sessionsCount) => {
      const planning = makeTestPlanning({ uacName: 'Física II' });
      const curriculum = makeTestCurriculum('Física II');
      const blueprint = makeDynamicBlueprint(sessionsCount, 'Física II');

      const plan = selectBlockEvaluationPlan({ blueprint, planning, curriculum });

      expect(plan.sessionsPerBlock).toBe(sessionsCount);
      expect(plan.sessionMicroInstruments).toHaveLength(sessionsCount);
      expect(plan.missionInstruments).toHaveLength(blueprint.missions.length);
      expect(plan.distinctFamiliesCount).toBeGreaterThanOrEqual(3);
      expect(plan.hasNonRubricNonChecklistInstrument).toBe(true);

      const sumWeights =
        plan.blockSummative.weightingPercent +
        plan.missionInstruments.reduce((acc, m) => acc + m.weightingPercent, 0);
      expect(sumWeights).toBe(100);

      const sessionNumbers = plan.sessionMicroInstruments.map((m) => m.sessionNumber);
      expect(sessionNumbers).toEqual(Array.from({ length: sessionsCount }, (_, i) => i + 1));

      expect(() => assertValidBlockEvaluationPlan(plan, sessionsCount, blueprint.missions.length)).not.toThrow();
    }
  );
});
