import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGenerateWithRotation = vi.fn();
vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
  getActiveKeyPoolSize: vi.fn().mockResolvedValue(4),
}));

import {
  AplicacionResueltaSchema,
  LegacyV2EjemploResueltoSchema,
  MissingWorkedExampleError,
  StudentSessionSchema,
  adaptSessionPlanToStudentSession,
  adaptStudentSessionToSessionPlan,
  parseEjemploResuelto,
  resolveSessionContractVersion,
  resolveWorkbookContractVersion,
} from '@/lib/editorial/student-content-model';
import {
  InvalidProjectPhaseError,
  adaptProjectSection,
  composeStudentSessionsFromWorkbooks,
} from '@/lib/editorial/compose-student-sessions';
import {
  MAX_WORDS_PER_SESSION,
  countSessionPlanWords,
} from '@/lib/guide-engine/content-budget';
import {
  SessionFinalizationDeficitError,
  finalizeSessionPlans,
} from '@/lib/guide-engine/session-plan-finalizer';
import {
  SESSION_PLAN_WORD_CONTRACT,
  buildCanonicalSessionPlanInstructions,
  buildCanonicalSessionPlanJsonExample,
  computeSessionPlanContractMinWords,
} from '@/lib/guide-engine/writers/session-prompt-contract';
import {
  SESSION_PACK_MAX_TOKENS,
  classifyDeficientFields,
  densityThresholdsFor,
  evaluateSessionPlanDensity,
  mergeRepairedSessionFields,
  validateAplicacionResueltaDeficits,
} from '@/lib/guide-engine/writers/session-shard';
import {
  sanitizeSessionPlans,
  type WriterInput,
  type WriterOutput,
} from '@/lib/guide-engine/writers/writer-contract';
import { generateProjectMission } from '@/lib/guide-engine/writers/project-writer';
import { createWriterScheduler } from '@/lib/guide-engine/writer-scheduler';
import { findGenericContent } from '@/lib/guide-engine/quality/no-generic-content';
import {
  getDisciplinaryAdapter,
  type EpistemologicalFamily,
} from '@/lib/prompts/disciplinary-adapters';
import type {
  ActiveWorkTextbook,
  SessionPlan,
  SessionQualityAudit,
} from '@/types/work-textbook';

const wc = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

function tokenizeForOverlap(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((tok) => tok.length >= 4)
  );
}

function jaccardOverlap(a: string, b: string): number {
  const setA = tokenizeForOverlap(a);
  const setB = tokenizeForOverlap(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function makeLegacyV2Plan(overrides: Partial<SessionPlan> = {}): SessionPlan {
  return {
    sessionNumber: 1,
    objetivo:
      'Distingues los componentes de hardware y software de una computadora de escritorio y verificas su función en el aula.',
    motivacion:
      'En el laboratorio escolar del plantel, un equipo deja de mostrar imagen al encenderse y el grupo necesita saber si el problema proviene de la memoria RAM, del cable de video o del sistema operativo.',
    saberesPrevios:
      'Recuerda los dispositivos que conectas diariamente a tu equipo de cómputo y responde: ¿qué diferencia existe entre un componente físico y un programa?',
    contenido:
      'El hardware agrupa los elementos físicos tangibles de un sistema informático: unidad central de procesamiento (CPU), memoria principal (RAM), unidades de almacenamiento permanente (SSD o HDD) y periféricos de entrada y salida. Cada componente cumple una tarea precisa dentro del ciclo entrada-proceso-salida y se comunica mediante buses de datos sobre la tarjeta madre.\n\nEl software comprende el conjunto estructurado de instrucciones lógicas que gobiernan al hardware. Se clasifica en software de sistema (como el sistema operativo y los controladores de dispositivos), software de aplicación (editores, hojas de cálculo, navegadores) y herramientas de desarrollo. Sin el sistema operativo, las aplicaciones no podrían reservar memoria ni acceder al disco duro de forma ordenada.\n\nPara diagnosticar una falla escolar con rigor, separa primero los síntomas físicos (pitidos de tarjeta madre, ventilador detenido, cable flojo) de los fallos lógicos (error de controlador, pantalla azul tras actualización). Comprobar cada capa evita reemplazar piezas sanas o reinstalar programas innecesariamente.',
    ejemploResuelto:
      'Planteamiento: Una computadora del laboratorio tiene 8 GB de RAM, un disco SSD de 256 GB y Windows 11, pero al abrir el navegador y un editor gráfico simultáneamente tarda 45 segundos en responder.\nPaso 1: Abre el Administrador de tareas y revisa el uso de CPU (22%), memoria RAM (94% de 8 GB) y disco SSD (12%).\nPaso 2: Identifica que la saturación se concentra en la memoria RAM (hardware volátil) debido a 18 pestañas activas en el navegador (software de aplicación).\nPaso 3: Cierra las pestañas inactivas y deshabilita 4 programas de inicio automático, reduciendo el consumo de RAM de 94% a 48% sin modificar componentes físicos.\nPaso 4: Conclusión: La lentitud provenía de saturación lógica de RAM y no de falla del SSD; al liberar memoria el tiempo de respuesta bajó de 45 a 4 segundos.',
    practica: [
      {
        enunciado:
          'Una computadora de biblioteca cuenta con 4 GB de RAM, procesador de 4 núcleos a 2.4 GHz y sistema operativo Linux Mint; al reproducir video y editar texto consume 3.8 GB de RAM. Clasifica cada elemento como hardware o software y determina qué recurso limita el rendimiento.',
        pista:
          'Separa los elementos tangibles de los programas lógicos y compara el consumo real (3.8 GB) contra la capacidad instalada (4 GB).',
        solucion: [
          'Paso 1: Hardware: RAM de 4 GB y procesador de 4 núcleos; Software: Linux Mint, reproductor y editor.',
          'Paso 2: El consumo de 3.8 GB equivale al 95% de la memoria disponible.',
          'Respuesta final: El cuello de botella es la memoria RAM, que opera casi al límite de su capacidad.',
        ],
      },
      {
        enunciado:
          'Un compañero afirma que cambiar el monitor por uno de mayor resolución hará que las simulaciones pesadas carguen el doble de rápido. Evalúa si su afirmación es correcta o errónea y justifica qué componente físico o lógico controla realmente la velocidad de procesamiento.',
        pista:
          'Distingue la función de un periférico de salida (monitor) frente a la CPU, la memoria RAM y el almacenamiento SSD.',
        solucion: [
          'Paso 1: El monitor es un periférico de salida que solo muestra la imagen procesada.',
          'Paso 2: La velocidad de carga y cálculo depende de la CPU, la RAM y la velocidad de lectura del almacenamiento.',
          'Respuesta final: La afirmación es errónea; aumentar resolución incluso exige más trabajo a la GPU sin acelerar el cálculo.',
        ],
      },
    ],
    aplicacion:
      'Revisa la ficha técnica de un equipo del laboratorio y elabora una tabla de cinco componentes clasificando hardware o software y su función específica.',
    autoevaluacion: [
      '¿Puedo clasificar cualquier elemento del laboratorio como hardware o software?',
      '¿Sé diferenciar un síntoma físico de un fallo de software en un diagnóstico?',
    ],
    recursos: [
      {
        titulo: 'Fundamentos de arquitectura de computadoras en Khan Academy',
        url: 'https://es.khanacademy.org/computing/computers-and-internet',
        tipo: 'lectura',
      },
    ],
    productoIntegrador:
      'Agrega a tu portafolio el inventario clasificado de hardware y software de una estación de cómputo del plantel.',
    ...overrides,
  };
}

describe('PR 4.7.1 — Compatibilidad v2/v3, aplicacionResuelta y privacidad docente', () => {
  it('lee sesiones y workbooks heredados sin contractVersion como v2 y permite componerlos sin bloqueo', () => {
    const legacyPlan = makeLegacyV2Plan();
    expect(legacyPlan.contractVersion).toBeUndefined();
    expect(legacyPlan.aplicacionResuelta).toBeUndefined();
    expect(resolveSessionContractVersion(legacyPlan)).toBe('v2');
    expect(resolveWorkbookContractVersion(undefined)).toBe('v2');
    expect(resolveWorkbookContractVersion({} as Partial<ActiveWorkTextbook>)).toBe('v2');
    expect(resolveWorkbookContractVersion({ contractVersion: 'v3' })).toBe('v3');

    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [legacyPlan] }],
          },
        },
      },
    });

    expect(composed.dropped).toEqual([]);
    expect(composed.sessions).toHaveLength(1);
    expect(composed.sessions[0]?.contractVersion).toBe('v2');
    expect(composed.sessions[0]?.aplicacionResuelta).toBeUndefined();
    // Privacidad estricta: la solución docente JAMÁS llega al modelo del estudiante
    expect('solucion' in (composed.sessions[0]?.practica[0] ?? {})).toBe(false);
  });

  it('preserva aplicacionResuelta en sanitizeSessionPlans, adaptación bidireccional y conteo de palabras sin exponer solucion docente', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const example = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as {
      sessionPlans: SessionPlan[];
    };
    const rawV3 = example.sessionPlans[0]!;

    const sanitized = sanitizeSessionPlans([rawV3], [1], { uacName: 'Cultura Digital I' });
    expect(sanitized).toHaveLength(1);
    const planV3 = sanitized![0]!;

    expect(planV3.contractVersion).toBe('v3');
    expect(planV3.aplicacionResuelta).toBeDefined();
    expect(planV3.aplicacionResuelta?.pasos).toHaveLength(3);
    // Solución docente se conserva en SessionPlan para el solucionario
    expect(planV3.practica[0]?.solucion?.length).toBeGreaterThanOrEqual(3);

    const wordsWithAppResolved = countSessionPlanWords(planV3);
    const wordsWithoutAppResolved = countSessionPlanWords({
      ...planV3,
      aplicacionResuelta: undefined,
    });
    expect(wordsWithAppResolved - wordsWithoutAppResolved).toBeGreaterThanOrEqual(100);

    const student = adaptSessionPlanToStudentSession(planV3);
    expect(StudentSessionSchema.safeParse(student).success).toBe(true);
    expect(student.contractVersion).toBe('v3');
    expect(student.aplicacionResuelta).toEqual(planV3.aplicacionResuelta);
    expect('solucion' in (student.practica[0] ?? {})).toBe(false);

    const roundTrip = adaptStudentSessionToSessionPlan(student);
    expect(roundTrip.contractVersion).toBe('v3');
    expect(roundTrip.aplicacionResuelta).toEqual(planV3.aplicacionResuelta);
  });

  it('sanitizeSessionPlans no fabrica aplicacionResuelta y prohíbe downgrade silencioso v3→v2 si llega clave inválida sin contractVersion', () => {
    const withInvalidAppNoVersion = makeLegacyV2Plan({
      contractVersion: undefined,
      aplicacionResuelta: {
        planteamiento: 'Solo texto corto',
        pasos: ['Paso uno suficientemente largo', 'Solo dos pasos sin tercero'],
        resultado: 'Resultado parcial',
        verificacion: 'Verificación parcial',
      },
    });
    const sanitized = sanitizeSessionPlans([withInvalidAppNoVersion], [1]);
    expect(sanitized).toHaveLength(1);
    const plan = sanitized![0]!;
    // No fabrica aplicacionResuelta ni acepta 2 pasos
    expect(plan.aplicacionResuelta).toBeUndefined();
    // Anti-downgrade: conserva contractVersion = 'v3' para fallar cerrado
    expect(plan.contractVersion).toBe('v3');
    expect(resolveSessionContractVersion(plan)).toBe('v3');

    // Al componer, falla cerrado como V3_QUALITY_INCOMPLETE (jamás degrada a v2)
    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: { blockName: 'Bloque 1', missions: [{ title: 'Misión 1', sessionPlans: [plan] }] },
        },
      },
    });
    expect(composed.sessions).toHaveLength(0);
    expect(composed.dropped).toHaveLength(1);
    expect(composed.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
  });

  it('sanitizeQualityAudit preserva SessionQualityAudit válido y descarta auditorías corruptas', () => {
    const validAudit: SessionQualityAudit = {
      contractVersion: 'v3',
      contentHash: 'sha256:a1b2c3d4e5f60718',
      passed: true,
      score: 94,
      issues: [],
      judgeStatus: 'judged',
      judgeModel: 'gemini-2.5-flash',
      judgeScore: 92,
      checkedAt: '2026-12-01T18:00:00.000Z',
    };

    const withValidAudit = makeLegacyV2Plan({ qualityAudit: validAudit });
    const sanitizedValid = sanitizeSessionPlans([withValidAudit], [1]);
    expect(sanitizedValid).toHaveLength(1);
    expect(sanitizedValid![0]?.qualityAudit).toEqual(validAudit);

    const withBrokenAudit = {
      ...makeLegacyV2Plan(),
      qualityAudit: { status: 'ok', deterministicPassed: true, checkedAt: '2026-12-01' },
    };
    const sanitizedBroken = sanitizeSessionPlans([withBrokenAudit], [1]);
    expect(sanitizedBroken).toHaveLength(1);
    expect(sanitizedBroken![0]?.qualityAudit).toBeUndefined();
  });

  it('rechaza aplicacionResuelta con solo 2 pasos en sanitizer, schema y densidad', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    const twoStepApp = {
      ...canonicalV3.aplicacionResuelta!,
      pasos: canonicalV3.aplicacionResuelta!.pasos.slice(0, 2),
    };

    expect(AplicacionResueltaSchema.safeParse(twoStepApp).success).toBe(false);

    const sanitized = sanitizeSessionPlans(
      [{ ...canonicalV3, aplicacionResuelta: twoStepApp }],
      [1],
      { uacName: 'Cultura Digital I' }
    );
    expect(sanitized![0]?.aplicacionResuelta).toBeUndefined();
    expect(sanitized![0]?.contractVersion).toBe('v3');

    const deficits = validateAplicacionResueltaDeficits({
      ...canonicalV3,
      aplicacionResuelta: twoStepApp,
    });
    expect(deficits.length).toBeGreaterThan(0);
  });
});

describe('PR 4.7.1 — Pruebas de mutación anti-fallback silencioso', () => {
  it('parseEjemploResuelto lanza MissingWorkedExampleError en entrada vacía y no sintetiza pasos genéricos', () => {
    expect(() => parseEjemploResuelto('')).toThrow(MissingWorkedExampleError);
    expect(() => parseEjemploResuelto('   \n\t  ')).toThrow(MissingWorkedExampleError);

    // Un ejemplo con 1 solo paso NO debe recibir pasos sintéticos de relleno
    const singleStep = parseEjemploResuelto(
      'Planteamiento: Analiza el consumo de 200 L de agua en el huerto.\nPaso 1: Divide 200 L entre 5 camas de cultivo para obtener 40 L por cama.'
    );
    expect(singleStep.pasos).toHaveLength(1);
    expect(singleStep.pasos.join(' ')).not.toMatch(/Identifica las variables o datos proporcionados/i);
    expect(singleStep.pasos.join(' ')).not.toMatch(/Aplica el procedimiento o regla correspondiente/i);

    // Un ejemplo con encabezados "Paso N:" en línea propia debe recuperar todos sus pasos reales
    const multilineSteps = parseEjemploResuelto(
      'Planteamiento:\nPreparas una disolución con 15 g de soluto en 85 g de agua.\n\nPaso 1:\nSuma soluto y solvente para obtener 100 g de disolución.\n\nPaso 2:\nDivide 15 g entre 100 g y multiplica por 100 para obtener 15 % m/m.'
    );
    expect(multilineSteps.enunciado).toContain('15 g de soluto');
    expect(multilineSteps.pasos).toHaveLength(2);
    expect(multilineSteps.pasos[0]).toContain('100 g de disolución');
    expect(multilineSteps.pasos[1]).toContain('15 % m/m');

    // Restaurado .min(2) global en EjemploResueltoSchema y StudentSessionSchema (PR 4.7.1):
    // ambos esquemas globales rechazan 1 solo paso sin fabricar relleno sintético.
    // Solo la ruta de composición de libros heredados v2 aplica la excepción explícita
    // `LegacyV2StudentSessionSchema` (5 libros existentes en Neon); en v3 siempre se rechaza.
    const legacyOneStep = makeLegacyV2Plan({
      ejemploResuelto:
        'Planteamiento: Analizas los niveles de estrés en 80 estudiantes durante exámenes.\nPaso 1: Importa las 80 encuestas a la hoja de cálculo y comprueba la media de 5.5 ± 1.2 horas de sueño.',
    });
    const adaptedLegacyOneStep = adaptSessionPlanToStudentSession(legacyOneStep);
    expect(StudentSessionSchema.safeParse(adaptedLegacyOneStep).success).toBe(false);

    const composedLegacy = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital II',
      workbooks_json: {
        block_0: { current: { blockName: 'Bloque 1', missions: [{ title: 'Misión 1', sessionPlans: [legacyOneStep] }] } },
      },
    });
    expect(composedLegacy.dropped).toEqual([]);
    expect(composedLegacy.sessions).toHaveLength(1);
    expect(composedLegacy.sessions[0]?.ejemploResuelto.pasos).toHaveLength(1);

    const v3OneStep = makeLegacyV2Plan({
      contractVersion: 'v3',
      ejemploResuelto: legacyOneStep.ejemploResuelto,
      aplicacionResuelta: {
        planteamiento:
          'Una biblioteca escolar registra 40 préstamos semanales y busca filtrar registros vencidos.',
        pasos: [
          'Ordena los 40 registros por fecha de vencimiento en orden ascendente.',
          'Filtra los registros con fecha menor al día actual para listar avisos.',
          'Exporta la lista de 6 préstamos vencidos para seguimiento.',
        ],
        resultado: 'Se identifican exactamente 6 préstamos vencidos sin revisar manualmente los 40.',
        verificacion: 'Comprueba que ninguno de los 34 registros restantes tenga fecha anterior a hoy.',
      },
    });
    const parsedV3OneStep = StudentSessionSchema.safeParse(
      adaptSessionPlanToStudentSession(v3OneStep)
    );
    expect(parsedV3OneStep.success).toBe(false);

    const composedV3OneStep = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital II',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            contractVersion: 'v3',
            missions: [{ title: 'Misión 1', sessionPlans: [v3OneStep] }],
          },
        },
      },
    });
    expect(composedV3OneStep.sessions).toHaveLength(0);
    expect(composedV3OneStep.dropped).toHaveLength(1);
  });

  it('finalizeSessionPlans nunca fabrica práctica genérica y bloquea cuando failOnMissingPractice está activo', () => {
    const planWithoutPractice = makeLegacyV2Plan({ practica: [] });
    const words = countSessionPlanWords(planWithoutPractice);
    const makeOutput = (): WriterOutput =>
      ({
        type: 'foundation',
        section: { sessionPlans: [planWithoutPractice], wordCount: words },
        wordCount: words,
        tokensUsed: 0,
        qualityScore: 80,
        warnings: [],
      }) as unknown as WriterOutput;

    const budget = {
      targetWords: { min: 100, ideal: 200, max: 300 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    };
    const missionBudgets = {
      foundation: budget,
      lab: budget,
      project: budget,
      evaluation: budget,
    };

    const telemetry = finalizeSessionPlans({
      writerOutputs: [makeOutput()],
      missionBudgets,
      subsystem: 'bge',
      blockTargetMinWords: 100,
    });

    expect(telemetry.addedPractices).toBe(0);
    expect(telemetry.sessionsWithoutPractice).toEqual([1]);
    expect(planWithoutPractice.practica).toEqual([]);

    expect(() =>
      finalizeSessionPlans({
        writerOutputs: [makeOutput()],
        missionBudgets,
        subsystem: 'bge',
        blockTargetMinWords: 100,
        failOnMissingPractice: true,
      })
    ).toThrow(SessionFinalizationDeficitError);
  });

  it('adaptProjectSection falla cerrado ante fases sin instructions (no filtra silenciosamente ni inyecta texto genérico)', () => {
    const brokenProject = {
      artifactName: 'Manual de seguridad escolar',
      communityUtility: 'Protege las cuentas estudiantiles del laboratorio de cómputo.',
      requiredMaterials: ['Bitácora'],
      phases: [
        {
          phaseNum: 1,
          title: 'Diagnóstico inicial',
          allocatedHours: 2,
          deliverables: ['Tabla de riesgos'],
          instructions: 'Registra los tipos de contraseñas utilizadas en el plantel.',
        },
        {
          phaseNum: 2,
          title: 'Fase sin instrucciones',
          allocatedHours: 2,
          deliverables: [],
          instructions: '',
        },
      ],
      technicalSpecs: ['Sin contraseñas por defecto'],
      acceptanceCriteria: ['100% de cuentas auditadas'],
    };

    expect(() => adaptProjectSection(brokenProject, 1, 'Bloque 1', 1)).toThrow(
      InvalidProjectPhaseError
    );

    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [makeLegacyV2Plan()] }],
            projectSection: brokenProject,
          },
        },
      },
    });

    // Fail-closed: no devuelve proyecto mutilado y registra error bloqueante en dropped
    expect(composed.projectSections).toHaveLength(0);
    expect(composed.dropped).toHaveLength(1);
    expect(composed.dropped[0]?.issues.join(' ')).toContain('PROJECT_PHASE_INSTRUCTIONS_MISSING');
    expect(JSON.stringify(composed)).not.toContain(
      'Ejecuta esta fase registrando evidencias en tu bitácora.'
    );
  });

  it('v3 sin aplicacionResuelta falla en densidad, reparador, finalizer y compose', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    const v3WithoutApp: SessionPlan = {
      ...canonicalV3,
      contractVersion: 'v3',
      aplicacionResuelta: undefined,
    };

    // 1) Gate de densidad + clasificación quirúrgica
    const thresholds = densityThresholdsFor(SESSION_PLAN_WORD_CONTRACT.targetMin, false, true);
    const densityReport = evaluateSessionPlanDensity(v3WithoutApp, thresholds);
    expect(densityReport.ok).toBe(false);
    expect(densityReport.deficits.join(' ')).toContain('aplicacionResuelta');
    expect(classifyDeficientFields(v3WithoutApp, thresholds)).toContain('aplicacionResuelta');

    // 2) Reparación quirúrgica acepta parche v3 válido y rechaza parche con 2 pasos o >140 palabras
    const badPatch = mergeRepairedSessionFields({
      prevPlan: v3WithoutApp,
      rawPatch: {
        sessionNumber: 1,
        aplicacionResuelta: {
          ...canonicalV3.aplicacionResuelta!,
          pasos: canonicalV3.aplicacionResuelta!.pasos.slice(0, 2),
        },
      },
      fieldsToRepair: ['aplicacionResuelta'],
      thresholds,
      fallbackContext: { uacName: 'Cultura Digital I' },
    });
    expect(badPatch.updatedFields).toEqual([]);
    expect(badPatch.plan.aplicacionResuelta).toBeUndefined();

    const goodPatch = mergeRepairedSessionFields({
      prevPlan: v3WithoutApp,
      rawPatch: {
        sessionNumber: 1,
        aplicacionResuelta: canonicalV3.aplicacionResuelta,
      },
      fieldsToRepair: ['aplicacionResuelta'],
      thresholds,
      fallbackContext: { uacName: 'Cultura Digital I' },
    });
    expect(goodPatch.updatedFields).toEqual(['aplicacionResuelta']);
    expect(evaluateSessionPlanDensity(goodPatch.plan, thresholds).ok).toBe(true);

    // 3) Finalizador detecta sesión v3 sin aplicacionResuelta y falla cerrado
    const words = countSessionPlanWords(v3WithoutApp);
    const output = {
      type: 'foundation',
      section: { sessionPlans: [v3WithoutApp], wordCount: words },
      wordCount: words,
      tokensUsed: 0,
      qualityScore: 90,
      warnings: [],
    } as unknown as WriterOutput;
    const budget = {
      targetWords: { min: 100, ideal: 200, max: 300 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    };
    const missionBudgets = { foundation: budget, lab: budget, project: budget, evaluation: budget };

    const finTelemetry = finalizeSessionPlans({
      writerOutputs: [output],
      missionBudgets,
      subsystem: 'bge',
      blockTargetMinWords: 100,
    });
    expect(finTelemetry.sessionsWithoutAplicacionResuelta).toEqual([1]);

    expect(() =>
      finalizeSessionPlans({
        writerOutputs: [output],
        missionBudgets,
        subsystem: 'bge',
        blockTargetMinWords: 100,
        failOnMissingAplicacionResuelta: true,
      })
    ).toThrow(SessionFinalizationDeficitError);

    // 4) Compose falla cerrado con V3_QUALITY_INCOMPLETE
    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: { blockName: 'Bloque 1', missions: [{ title: 'Misión 1', sessionPlans: [v3WithoutApp] }] },
        },
      },
    });
    expect(composed.sessions).toHaveLength(0);
    expect(composed.dropped).toHaveLength(1);
    expect(composed.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
  });

  it('práctica de 1 ítem, aplicacion corta (<45w), aplicacionResuelta >140w y ejemplo v3 sin "Paso N" fallan cerrados', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    const thresholds = densityThresholdsFor(SESSION_PLAN_WORD_CONTRACT.targetMin, false, true);
    expect(thresholds.minTotalWords).toBeGreaterThanOrEqual(computeSessionPlanContractMinWords());
    expect(thresholds.minPracticaEnunciadoWords).toBe(45);
    expect(thresholds.maxPracticaEnunciadoWords).toBe(75);
    expect(thresholds.minAplicacionWords).toBe(45);

    // 1) Práctica de 1 ítem: falla densidad, finalizador y StudentSessionSchema v3
    const onePracticeV3: SessionPlan = {
      ...canonicalV3,
      practica: [canonicalV3.practica[0]!],
    };
    expect(evaluateSessionPlanDensity(onePracticeV3, thresholds).ok).toBe(false);
    expect(StudentSessionSchema.safeParse(adaptSessionPlanToStudentSession(onePracticeV3)).success).toBe(
      false
    );
    const onePracticeWords = countSessionPlanWords(onePracticeV3);
    const budget = {
      targetWords: { min: 100, ideal: 200, max: 300 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    };
    const missionBudgets = { foundation: budget, lab: budget, project: budget, evaluation: budget };
    expect(() =>
      finalizeSessionPlans({
        writerOutputs: [
          {
            type: 'foundation',
            section: { sessionPlans: [onePracticeV3], wordCount: onePracticeWords },
            wordCount: onePracticeWords,
            tokensUsed: 0,
            qualityScore: 90,
            warnings: [],
          } as unknown as WriterOutput,
        ],
        missionBudgets,
        subsystem: 'bge',
        blockTargetMinWords: 100,
        failOnMissingPractice: true,
      })
    ).toThrow(SessionFinalizationDeficitError);

    // 2) aplicacion < 45 palabras falla densidad y clasifica 'aplicacion'
    const shortAppV3: SessionPlan = {
      ...canonicalV3,
      aplicacion: 'Escribe tres reglas en tu cuaderno escolar para las computadoras.',
    };
    expect(evaluateSessionPlanDensity(shortAppV3, thresholds).ok).toBe(false);
    expect(classifyDeficientFields(shortAppV3, thresholds)).toContain('aplicacion');

    // 3) aplicacionResuelta > 140 palabras falla densidad (gate de máximo)
    const oversizedAppRes: SessionPlan = {
      ...canonicalV3,
      aplicacionResuelta: {
        planteamiento: `${canonicalV3.aplicacionResuelta!.planteamiento} ${'contexto adicional extenso '.repeat(15)}`,
        pasos: canonicalV3.aplicacionResuelta!.pasos,
        resultado: canonicalV3.aplicacionResuelta!.resultado,
        verificacion: canonicalV3.aplicacionResuelta!.verificacion,
      },
    };
    expect(evaluateSessionPlanDensity(oversizedAppRes, thresholds).ok).toBe(false);
    expect(validateAplicacionResueltaDeficits(oversizedAppRes, thresholds).join(' ')).toContain(
      'máximo 140'
    );

    // 4) Ejemplo v3 sin marcadores "Paso N": NO deriva pasos desde oraciones y falla en schema y compose
    const noPasoText =
      'En el laboratorio escolar se revisan dos configuraciones de acceso para 120 estudiantes. Primero calculamos las combinaciones numéricas totales posibles en el sistema. Luego comparamos el tiempo contra el esquema alfanumérico de ocho caracteres. Finalmente confirmamos que ampliar el alfabeto eleva drásticamente la resistencia.';
    expect(parseEjemploResuelto(noPasoText, { strictV3: true }).pasos).toEqual([]);
    // En legado v2 (strictV3 = false) sigue preservando segmentos reales
    expect(parseEjemploResuelto(noPasoText, { strictV3: false }).pasos.length).toBeGreaterThanOrEqual(2);

    const v3NoPaso: SessionPlan = {
      ...canonicalV3,
      ejemploResuelto: noPasoText,
    };
    expect(StudentSessionSchema.safeParse(adaptSessionPlanToStudentSession(v3NoPaso)).success).toBe(
      false
    );
    const composedNoPaso = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: { blockName: 'Bloque 1', missions: [{ title: 'Misión 1', sessionPlans: [v3NoPaso] }] },
        },
      },
    });
    expect(composedNoPaso.sessions).toHaveLength(0);
    expect(composedNoPaso.dropped).toHaveLength(1);
  });
});

describe('PR 4.7.1 — Contrato v3 de prompts, presupuesto ampliado y 5 familias epistemológicas', () => {
  it('mantiene las 4 condiciones vinculantes en constantes de presupuesto y tokens', () => {
    expect(SESSION_PLAN_WORD_CONTRACT.fields.contenido.min).toBeGreaterThanOrEqual(300);
    expect(SESSION_PLAN_WORD_CONTRACT.fields.contenido.max).toBe(360);
    expect(SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.min).toBeGreaterThanOrEqual(220);
    expect(SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.max).toBe(260);
    expect(SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta).toEqual({ min: 100, max: 140 });
    expect(SESSION_PLAN_WORD_CONTRACT.fields.aplicacion).toEqual({ min: 45, max: 70 });
    expect(MAX_WORDS_PER_SESSION).toBeGreaterThanOrEqual(1350);
    expect(MAX_WORDS_PER_SESSION).toBeLessThanOrEqual(1450);
    expect(SESSION_PACK_MAX_TOKENS).toBe(20480);

    const sumMin = computeSessionPlanContractMinWords();
    expect(sumMin).toBeLessThanOrEqual(SESSION_PLAN_WORD_CONTRACT.targetMin);
    expect(SESSION_PLAN_WORD_CONTRACT.targetMin).toBeLessThanOrEqual(
      SESSION_PLAN_WORD_CONTRACT.targetMax
    );
  });

  it('prohíbe cifras inventadas en Humanidades/Lengua e incluye contraejemplos negativos en las instrucciones v3', () => {
    const humAdapter = getDisciplinaryAdapter('Humanidades I');
    const humPrompt = buildCanonicalSessionPlanInstructions(humAdapter, 'foundation');
    expect(humPrompt).toContain('CONTRATO CANÓNICO V3');
    expect(humPrompt).toContain('PROHIBIDO inventar cifras, porcentajes o estadísticas forzadas');
    expect(humPrompt).toContain('CONTRAEJEMPLOS NEGATIVOS');
    expect(humPrompt).toContain('"aplicacionResuelta"');
    expect(humPrompt).toContain('CASO COMPLETAMENTE DISTINTO');
    expect(humPrompt).toContain('USO EXCLUSIVO para el solucionario docente');
  });

  const FAMILY_CASES: Array<[string, EpistemologicalFamily]> = [
    ['Cultura Digital y Programación', 'computacional_algoritmica'],
    ['Pensamiento Matemático III', 'cuantitativa_experimental'],
    ['Lengua y Comunicación', 'humanistica_comunicativa_social'],
    ['Actividades Físicas y Deportivas', 'corporal_motriz'],
    ['Administración y Contabilidad', 'tecnica_laboral'],
  ];

  for (const [uac, expectedFamily] of FAMILY_CASES) {
    it(`ejemplo JSON canónico v3 para ${expectedFamily} (${uac}) cumple densidad, cero genéricos y caso distinto`, () => {
      const adapter = getDisciplinaryAdapter(uac);
      expect(adapter.family).toBe(expectedFamily);

      const parsed = JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 3)) as {
        sessionPlans: SessionPlan[];
      };
      expect(parsed.sessionPlans).toHaveLength(1);
      const plan = parsed.sessionPlans[0]!;

      expect(plan.sessionNumber).toBe(3);
      expect(plan.contractVersion).toBe('v3');
      expect(findGenericContent(plan, expectedFamily)).toEqual([]);

      // Contenido: 3 párrafos, 300–360 palabras
      const paragraphs = plan.contenido.split(/\n\s*\n/);
      expect(paragraphs).toHaveLength(3);
      const contenidoWords = wc(plan.contenido);
      expect(contenidoWords).toBeGreaterThanOrEqual(SESSION_PLAN_WORD_CONTRACT.fields.contenido.min);
      expect(contenidoWords).toBeLessThanOrEqual(SESSION_PLAN_WORD_CONTRACT.fields.contenido.max);

      // Ejemplo resuelto: 220–260 palabras, cierre Paso 4
      const ejemploWords = wc(plan.ejemploResuelto);
      expect(ejemploWords).toBeGreaterThanOrEqual(
        SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.min
      );
      expect(ejemploWords).toBeLessThanOrEqual(
        SESSION_PLAN_WORD_CONTRACT.fields.ejemploResuelto.max
      );
      expect(plan.ejemploResuelto).toMatch(/Paso 4:\s*(Conclusión|Resultado):/);

      // Aplicación resuelta: válida, 100–140 palabras y caso DISTINTO al ejemploResuelto
      const appCheck = AplicacionResueltaSchema.safeParse(plan.aplicacionResuelta);
      expect(appCheck.success).toBe(true);
      const appResText = [
        plan.aplicacionResuelta!.planteamiento,
        ...plan.aplicacionResuelta!.pasos,
        plan.aplicacionResuelta!.resultado,
        plan.aplicacionResuelta!.verificacion,
      ].join(' ');
      const appResWords = wc(appResText);
      expect(appResWords).toBeGreaterThanOrEqual(
        SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.min
      );
      expect(appResWords).toBeLessThanOrEqual(
        SESSION_PLAN_WORD_CONTRACT.fields.aplicacionResuelta.max
      );
      expect(jaccardOverlap(plan.ejemploResuelto, appResText)).toBeLessThan(0.35);

      // Práctica: 2 ejercicios con rango exacto + solución docente 3–5 pasos
      expect(plan.practica).toHaveLength(2);
      for (const item of plan.practica) {
        expect(wc(item.enunciado)).toBeGreaterThanOrEqual(45);
        expect(wc(item.enunciado)).toBeLessThanOrEqual(75);
        expect(wc(item.pista)).toBeGreaterThanOrEqual(18);
        expect(wc(item.pista)).toBeLessThanOrEqual(30);
        expect(item.solucion?.length).toBeGreaterThanOrEqual(3);
        expect(item.solucion?.length).toBeLessThanOrEqual(5);
      }

      // Aplicación "Tu turno": 45–70 palabras y sin consignas vacías
      const aplicacionWords = wc(plan.aplicacion);
      expect(aplicacionWords).toBeGreaterThanOrEqual(
        SESSION_PLAN_WORD_CONTRACT.fields.aplicacion.min
      );
      expect(aplicacionWords).toBeLessThanOrEqual(SESSION_PLAN_WORD_CONTRACT.fields.aplicacion.max);
      expect(plan.aplicacion).not.toMatch(/reflexiona con tus compa|comparte en plenaria/i);

      // Total sesión y densidad
      const totalWords = countSessionPlanWords(plan);
      expect(totalWords).toBeGreaterThanOrEqual(SESSION_PLAN_WORD_CONTRACT.targetMin);
      expect(totalWords).toBeLessThanOrEqual(SESSION_PLAN_WORD_CONTRACT.targetMax);

      const density = evaluateSessionPlanDensity(
        plan,
        densityThresholdsFor(
          SESSION_PLAN_WORD_CONTRACT.targetMin,
          adapter.requiresQuantitativeData,
          true
        )
      );
      expect(density.deficits).toEqual([]);
      expect(density.ok).toBe(true);

      // Adaptación a modelo de estudiante sin fuga de solución
      const student = adaptSessionPlanToStudentSession(plan);
      expect(StudentSessionSchema.safeParse(student).success).toBe(true);
      expect('solucion' in (student.practica[0] ?? {})).toBe(false);
    });
  }
});

describe('PR 4.7.1 — Fail-closed upstream en ProjectWriter, fases sin title/vacías en compose y defensas v3', () => {
  beforeEach(() => {
    mockGenerateWithRotation.mockReset();
  });

  function makeProjectWriterInput(
    onPartialNarrative: (rawNarrativeJson: string) => void | Promise<void>
  ): WriterInput {
    return {
      planning: {
        id: 'pl-project-test',
        teacherId: 'teacher-1',
        uacName: 'Cultura Digital I',
        semester: 1,
        component: 'fundamental',
      } as never,
      blockIndex: 0,
      blockName: 'Bloque 1',
      sessions: [
        { sessionNum: 3, phase: 'Desarrollo', title: 'Seguridad digital', focus: 'Auditoría' },
      ] as never,
      missions: [
        {
          missionIndex: 3,
          title: 'Misión 3: Proyecto Integrador',
          sessionNumbers: [3],
          sessionTopic: 'Seguridad digital escolar',
          focus: 'Prototipo comunitario',
          missionType: 'project',
          targetPages: 4,
          targetWords: 1200,
        },
      ],
      paecContext: 'Seguridad digital en el laboratorio de cómputo escolar',
      studentProfile: 'Estudiantes de primer semestre BGE',
      subsystem: 'bge',
      uacName: 'Cultura Digital I',
      component: 'fundamental',
      targetWords: { min: 1150, ideal: 1250, max: 1400 },
      scheduler: createWriterScheduler({ maxConcurrency: 2, jitterMs: 0 }),
      onPartialNarrative,
    };
  }

  function buildRawProjectNarrative(phasesOverride: unknown) {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 3)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    return {
      narrativeJson: JSON.stringify({
        artifactName: 'Manual escolar de higiene digital',
        communityUtility:
          'Reduce incidentes de cuentas vulneradas en el laboratorio de cómputo del plantel.',
        learningObjectives: [
          'Auditar permisos y contraseñas en equipos compartidos del plantel.',
          'Documentar un protocolo verificable de cierre de sesión y respaldo.',
          'Evaluar el cumplimiento comunitario mediante una lista de verificación.',
        ],
        requiredMaterials: ['Bitácora de auditoría', 'Equipo de cómputo escolar'],
        executionSteps: ['1. Diagnóstico', '2. Protocolo', '3. Validación'],
        deliveryCriteria: ['Protocolo validado en laboratorio'],
        registrationFormat:
          'Bitácora de registro con fecha, estación revisada, hallazgo y firma de verificación.',
        ...(phasesOverride !== undefined ? { phases: phasesOverride } : {}),
        technicalSpecs: ['Sin contraseñas por defecto'],
        acceptanceCriteria: ['100% de estaciones verificadas'],
        autonomousChallenge:
          'Revisa de manera independiente dos estaciones del laboratorio, documenta sus permisos y verifica el cierre correcto de cada sesión.',
      }),
      packJson: JSON.stringify({ sessionPlans: [canonicalV3] }),
    };
  }

  it.each([
    [
      'fase sin instructions',
      [
        {
          phaseNum: 1,
          title: 'Diagnóstico del laboratorio',
          allocatedHours: 2,
          deliverables: ['Lista de equipos'],
          instructions: '',
        },
      ],
      /instructions/i,
    ],
    [
      'fase sin title',
      [
        {
          phaseNum: 1,
          title: '',
          allocatedHours: 2,
          deliverables: ['Lista de equipos'],
          instructions: 'Audita las estaciones del laboratorio y anota hallazgos en tu bitácora.',
        },
      ],
      /title/i,
    ],
    [
      'fase sin deliverables ([])',
      [
        {
          phaseNum: 1,
          title: 'Diagnóstico del laboratorio',
          allocatedHours: 2,
          deliverables: [],
          instructions: 'Audita las estaciones del laboratorio y anota hallazgos en tu bitácora.',
        },
      ],
      /deliverables/i,
    ],
    [
      'fase sin campo deliverables (undefined)',
      [
        {
          phaseNum: 1,
          title: 'Diagnóstico del laboratorio',
          allocatedHours: 2,
          instructions: 'Audita las estaciones del laboratorio y anota hallazgos en tu bitácora.',
        },
      ],
      /deliverables/i,
    ],
    ['phases vacío ([])', [], /phases ausente o vacío/i],
    ['sin campo phases (undefined)', undefined, /phases ausente o vacío/i],
  ])(
    'generateProjectMission rechaza fail-closed ante respuesta IA con %s y NO persiste checkpoint narrativo',
    async (_label, phasesOverride, expectedPattern) => {
      const onPartialNarrative = vi.fn<(rawNarrativeJson: string) => void | Promise<void>>();
      const { narrativeJson, packJson } = buildRawProjectNarrative(phasesOverride);
      mockGenerateWithRotation.mockImplementation(async (_sys: string, user: string) => {
        if (user.includes('SESIONES QUE DEBES REDACTAR AHORA')) {
          return packJson;
        }
        return narrativeJson;
      });

      await expect(generateProjectMission(makeProjectWriterInput(onPartialNarrative))).rejects.toThrow(
        expectedPattern
      );
      expect(onPartialNarrative).not.toHaveBeenCalled();
    }
  );

  it('adaptProjectSection y composeStudentSessionsFromWorkbooks rechazan fase sin title y phases vacío/ausente sin filtrar silenciosamente', () => {
    const baseProject = {
      artifactName: 'Manual de seguridad escolar',
      communityUtility: 'Protege las cuentas estudiantiles del laboratorio de cómputo.',
      requiredMaterials: ['Bitácora'],
      technicalSpecs: ['Sin contraseñas por defecto'],
      acceptanceCriteria: ['100% de cuentas auditadas'],
    };

    const projectUntitledPhase = {
      ...baseProject,
      phases: [
        {
          phaseNum: 1,
          title: 'Diagnóstico inicial',
          allocatedHours: 2,
          deliverables: ['Tabla'],
          instructions: 'Registra las estaciones del laboratorio escolar.',
        },
        {
          phaseNum: 2,
          title: '',
          allocatedHours: 2,
          deliverables: ['Checklist'],
          instructions: 'Valida contraseñas y cierre de sesión en cada equipo.',
        },
      ],
    };

    const projectEmptyPhases = { ...baseProject, phases: [] };
    const projectMissingPhases = { ...baseProject } as unknown as typeof projectEmptyPhases;

    for (const broken of [projectUntitledPhase, projectEmptyPhases, projectMissingPhases]) {
      expect(() => adaptProjectSection(broken, 1, 'Bloque 1', 1)).toThrow(InvalidProjectPhaseError);

      const composed = composeStudentSessionsFromWorkbooks({
        uac_name: 'Cultura Digital I',
        workbooks_json: {
          block_0: {
            current: {
              blockName: 'Bloque 1',
              missions: [{ title: 'Misión 1', sessionPlans: [makeLegacyV2Plan()] }],
              projectSection: broken,
            },
          },
        },
      });
      expect(composed.projectSections).toHaveLength(0);
      expect(composed.dropped).toHaveLength(1);
      expect(composed.dropped[0]?.issues.join(' ')).toContain('PROJECT_PHASE_INSTRUCTIONS_MISSING');
    }
  });

  it('composeStudentSessionsFromWorkbooks rechaza v3 con aplicacionResuelta fuera de 100–140 palabras o duplicando ejemploResuelto (Jaccard ≥ 0.5)', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;

    // 1) Demasiado corta (< 100 palabras) aunque cumpla Zod mínimo por campo
    const shortV3: SessionPlan = {
      ...canonicalV3,
      contractVersion: 'v3',
      aplicacionResuelta: {
        planteamiento:
          'Una biblioteca escolar registra préstamos semanales en computadora local.',
        pasos: [
          'Ordena los registros por fecha de devolución.',
          'Filtra las filas vencidas con la hoja de cálculo.',
          'Exporta la tabla depurada al respaldo institucional.',
        ],
        resultado: 'Se listan los préstamos vencidos en segundos.',
        verificacion: 'Comprueba que ninguna fila vigente aparezca en la lista.',
      },
    };

    const composedShort = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [shortV3] }],
          },
        },
      },
    });
    expect(composedShort.sessions).toHaveLength(0);
    expect(composedShort.dropped).toHaveLength(1);
    expect(composedShort.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
    expect(composedShort.dropped[0]?.issues.join(' ')).toMatch(/mínimo 100/i);

    // 2) Duplicación semántica (Jaccard >= 0.5) respecto a ejemploResuelto
    const sharedText =
      'Planteamiento: En el laboratorio escolar de computación la coordinadora audita cuarenta computadoras conectadas a la red local para medir consumo de memoria RAM y temperatura del procesador durante clases de programación. ' +
      'Paso 1: Registra el consumo inicial de memoria RAM de cada estación conectada a la red local en una hoja de cálculo comparativa. ' +
      'Paso 2: Identifica los procesos duplicados en memoria RAM que elevan la temperatura del procesador durante las clases de programación escolar. ' +
      'Paso 3: Desactiva los servicios redundantes de arranque y vuelve a medir temperatura del procesador y memoria RAM libre. ' +
      'Paso 4: Conclusión: La auditoría reduce el consumo promedio de memoria RAM en treinta por ciento y estabiliza la red local.';
    const dupWords = sharedText.split(/\s+/).filter(Boolean);
    const dupV3: SessionPlan = {
      ...canonicalV3,
      contractVersion: 'v3',
      ejemploResuelto: sharedText,
      aplicacionResuelta: {
        planteamiento: dupWords.slice(0, 28).join(' '),
        pasos: [
          dupWords.slice(28, 52).join(' '),
          dupWords.slice(52, 76).join(' '),
          dupWords.slice(76, 98).join(' '),
        ],
        resultado: dupWords.slice(98, 112).join(' '),
        verificacion: dupWords.slice(112).join(' '),
      },
    };

    const composedDup = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [dupV3] }],
          },
        },
      },
    });
    expect(composedDup.sessions).toHaveLength(0);
    expect(composedDup.dropped).toHaveLength(1);
    expect(composedDup.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
    expect(composedDup.dropped[0]?.issues.join(' ')).toMatch(/duplica el caso de ejemploResuelto/i);
  });

  it('finalizeSessionPlans con requireAplicacionResuelta=true bloquea planes sin contractVersion y sin aplicacionResuelta', () => {
    const legacyShaped = makeLegacyV2Plan({
      contractVersion: undefined,
      aplicacionResuelta: undefined,
    });
    const words = countSessionPlanWords(legacyShaped);
    const output = {
      type: 'foundation',
      section: { sessionPlans: [legacyShaped], wordCount: words },
      wordCount: words,
      tokensUsed: 0,
      qualityScore: 88,
      warnings: [],
    } as unknown as WriterOutput;
    const budget = {
      targetWords: { min: 100, ideal: 200, max: 300 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    };
    const missionBudgets = {
      foundation: budget,
      lab: budget,
      project: budget,
      evaluation: budget,
    };

    expect(() =>
      finalizeSessionPlans({
        writerOutputs: [output],
        missionBudgets,
        subsystem: 'bge',
        blockTargetMinWords: 100,
        failOnMissingAplicacionResuelta: true,
        requireAplicacionResuelta: true,
      })
    ).toThrow(SessionFinalizationDeficitError);
  });

  it('anti-downgrade en datos persistidos: plan sin contractVersion con aplicacionResuelta inválida o bloque v3 con sesión sin versión cae en dropped', () => {
    // 1) Plan persistido sin contractVersion, pero con aplicacionResuelta incompleta/inválida
    const persistedNoVersionBadApp = makeLegacyV2Plan({
      contractVersion: undefined,
      aplicacionResuelta: {
        planteamiento: 'Caso corto sin desarrollar.',
        pasos: ['Paso uno largo', 'Solo dos pasos'],
        resultado: 'Resultado breve.',
        verificacion: 'Verificación breve.',
      },
    });
    expect(resolveSessionContractVersion(persistedNoVersionBadApp)).toBe('v3');

    const composedPersisted = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [persistedNoVersionBadApp] }],
          },
        },
      },
    });
    expect(composedPersisted.sessions).toHaveLength(0);
    expect(composedPersisted.dropped).toHaveLength(1);
    expect(composedPersisted.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');

    // 2) Bloque marcado como v3 (o con otra sesión v3) donde una sesión omite contractVersion y aplicacionResuelta
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const validV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;
    const strippedSession = makeLegacyV2Plan({
      sessionNumber: 2,
      contractVersion: undefined,
      aplicacionResuelta: undefined,
    });

    expect(
      resolveWorkbookContractVersion({
        missions: [{ sessionPlans: [validV3, strippedSession] }],
      })
    ).toBe('v3');

    const composedMixed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Cultura Digital I',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            contractVersion: 'v3',
            missions: [{ title: 'Misión 1', sessionPlans: [validV3, strippedSession] }],
          },
        },
      },
    });
    expect(composedMixed.sessions).toHaveLength(1);
    expect(composedMixed.dropped).toHaveLength(1);
    expect(composedMixed.dropped[0]?.sessionNumber).toBe(2);
    expect(composedMixed.dropped[0]?.issues.join(' ')).toContain('V3_QUALITY_INCOMPLETE');
  });

  it('LegacyV2EjemploResueltoSchema bloquea narrativas vacías/cortas (<40 palabras o <200 chars) con pasos=[] y acepta narrativa sustantiva real', () => {
    // Trivial / corta con pasos = [] -> rechazada en schema y en compose
    const trivialNarrative = {
      enunciado: 'Ejemplo breve sin pasos desarrollados.',
      pasos: [],
    };
    expect(LegacyV2EjemploResueltoSchema.safeParse(trivialNarrative).success).toBe(false);

    const v2TrivialPlan = makeLegacyV2Plan({
      ejemploResuelto: 'Planteamiento: Ejemplo breve sin pasos desarrollados ni desarrollo suficiente.',
    });
    const composedTrivial = composeStudentSessionsFromWorkbooks({
      uac_name: 'Actividades Artísticas y Culturales',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [v2TrivialPlan] }],
          },
        },
      },
    });
    expect(composedTrivial.sessions).toHaveLength(0);
    expect(composedTrivial.dropped).toHaveLength(1);

    // Narrativa real sustantiva (>= 40 palabras y >= 200 caracteres, caso real Actividades Artísticas block_1 s6)
    const realNarrative =
      'Debes crear una lámina comparativa que relacione tres riesgos sociales detectados en tu comunidad, específicamente el consumo de alcohol, el estrés crónico y la falta de espacios recreativos, con tres expresiones artísticas como el muralismo, el teatro comunitario y la música, fundamentando la elección de cada una con datos obtenidos en tu investigación previa sobre participación juvenil en el plantel escolar.';
    expect(
      LegacyV2EjemploResueltoSchema.safeParse({ enunciado: realNarrative, pasos: [] }).success
    ).toBe(true);

    const v2RealNarrativePlan = makeLegacyV2Plan({
      ejemploResuelto: `Planteamiento: ${realNarrative}`,
    });
    const composedRealNarrative = composeStudentSessionsFromWorkbooks({
      uac_name: 'Actividades Artísticas y Culturales',
      workbooks_json: {
        block_0: {
          current: {
            blockName: 'Bloque 1',
            missions: [{ title: 'Misión 1', sessionPlans: [v2RealNarrativePlan] }],
          },
        },
      },
    });
    expect(composedRealNarrative.dropped).toEqual([]);
    expect(composedRealNarrative.sessions).toHaveLength(1);
  });

  it('StudentSessionSchema.superRefine infiere v3 por clave aplicacionResuelta aunque falte contractVersion (defensa en profundidad)', () => {
    const adapter = getDisciplinaryAdapter('Cultura Digital I');
    const canonicalV3 = (
      JSON.parse(buildCanonicalSessionPlanJsonExample(adapter, 1)) as { sessionPlans: SessionPlan[] }
    ).sessionPlans[0]!;

    const studentWithoutVersion = adaptSessionPlanToStudentSession(canonicalV3);
    const tamperedDirect = {
      ...studentWithoutVersion,
      contractVersion: undefined,
      practica: studentWithoutVersion.practica.slice(0, 1),
    };
    const parsed = StudentSessionSchema.safeParse(tamperedDirect);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message).join(' ')).toMatch(/al menos 2 ejercicios prácticos/i);
    }
  });
});
