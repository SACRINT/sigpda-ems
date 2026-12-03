import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { SessionPlan } from '@/types/work-textbook';
import { AiCooldownExhaustedError } from '@/lib/ai-provider/key-rotator';

const mockAfter = vi.fn();
const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockGetPlanningById = vi.fn();
const mockGetGenerationJobById = vi.fn();
const mockGetLatestGenerationJob = vi.fn();
const mockClaimGenerationJob = vi.fn();
const mockRenewGenerationJobLease = vi.fn();
const mockUpdateGenerationJobProgress = vi.fn();
const mockCompleteGenerationJob = vi.fn();
const mockFailGenerationJob = vi.fn();
const mockSaveBlockWorkbook = vi.fn();
const mockSaveGenerationJobCheckpoint = vi.fn();
const mockRequeueGenerationJob = vi.fn();
const mockGenerateBlockWorkTextbook = vi.fn();
const mockGenerateWithRotation = vi.fn();

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    after: (fn: unknown) => mockAfter(fn),
  };
});

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getPlanningById: (...args: unknown[]) => mockGetPlanningById(...args),
  getGenerationJobById: (...args: unknown[]) => mockGetGenerationJobById(...args),
  getLatestGenerationJob: (...args: unknown[]) => mockGetLatestGenerationJob(...args),
  claimGenerationJob: (...args: unknown[]) => mockClaimGenerationJob(...args),
  renewGenerationJobLease: (...args: unknown[]) => mockRenewGenerationJobLease(...args),
  updateGenerationJobProgress: (...args: unknown[]) => mockUpdateGenerationJobProgress(...args),
  completeGenerationJob: (...args: unknown[]) => mockCompleteGenerationJob(...args),
  failGenerationJob: (...args: unknown[]) => mockFailGenerationJob(...args),
  saveBlockWorkbook: (...args: unknown[]) => mockSaveBlockWorkbook(...args),
  saveGenerationJobCheckpoint: (...args: unknown[]) => mockSaveGenerationJobCheckpoint(...args),
  requeueGenerationJob: (...args: unknown[]) => mockRequeueGenerationJob(...args),
  WorkerLeaseLostError: class WorkerLeaseLostError extends Error {},
  JOB_LEASE_SECONDS: 90,
  JOB_MAX_DURATION_SECONDS: 270,
}));

vi.mock('@/lib/guide-engine/block-guide-orchestrator', () => ({
  generateBlockWorkTextbook: (...args: unknown[]) => mockGenerateBlockWorkTextbook(...args),
}));

vi.mock('@/lib/guide-engine/cascade-block-materials', () => ({
  cascadeBlockMaterials: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerateWithRotation(...args),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { GET } from '@/app/api/planeaciones/[id]/libro-bloque/status/route';
import { processGenerationJob } from '@/lib/job-worker';
import {
  generateShardedSessionPlans,
  type SessionShardContext,
} from '@/lib/guide-engine/writers/session-shard';
import {
  computeContentBudget,
  resolveMissionBudgetsForBlueprint,
} from '@/lib/guide-engine/content-budget';
import type { WriterInput, WriterOutput } from '@/lib/guide-engine/writers/writer-contract';

function makeDensePlan(sessionNumber: number): SessionPlan {
  const longP = Array.from({ length: 190 }, (_, i) => `termino${i}`).join(' ');
  const exText = Array.from({ length: 90 }, (_, i) => `dato${i}`).join(' ');
  return {
    sessionNumber,
    contractVersion: 'v3',
    objetivo: `Objetivo sesión ${sessionNumber} sobre modelación algebraica aplicada en Puebla.`,
    motivacion: `En Puebla estudiamos cómo resolver la situación real de la sesión ${sessionNumber} con herramientas de Pensamiento Matemático III y análisis cuantitativo comunitario concreto para transformar nuestro entorno escolar.`,
    saberesPrevios: `Recuperas conocimientos previos de variables, razones, proporciones y funciones lineales para abordar la sesión ${sessionNumber}.`,
    contenido: `Párrafo 1: ${longP}\n\nPárrafo 2: ${longP}\n\nPárrafo 3: ${longP}`,
    ejemploResuelto: `Planteamiento: Caso numérico de sesión ${sessionNumber}.\nPaso 1: Datos ${exText}.\nPaso 2: Ecuación ${exText}.\nPaso 3: Desarrollo ${exText}.\nPaso 4: Conclusión final verificada ${exText}.`,
    practica: [
      {
        enunciado: `Resuelve el problema contextualizado A para la sesión ${sessionNumber} en tu comunidad de Puebla determinando la tasa de cambio lineal, elaborando la tabla comparativa de valores experimentales medidos en campo, trazando la gráfica cartesiana correspondiente y justificando cada etapa operacional paso a paso con sus unidades de medida.`,
        pista: 'Organiza primero las variables independientes y dependientes en una tabla antes de despejar.',
        solucion: ['Paso 1: Ordenar datos', 'Paso 2: Sustituir', 'Paso 3: Verificar unidades'],
      },
      {
        enunciado: `Analiza la gráfica experimental B correspondiente a la sesión ${sessionNumber}, interpreta el significado físico y comunitario de la pendiente entre dos intervalos consecutivos de recolección de datos, explica el impacto del intercepto inicial en el presupuesto y valida la coherencia algebraica y dimensional del resultado final obtenido.`,
        pista: 'Compara el cociente incremental entre dos puntos consecutivos de la tabla.',
        solucion: ['Paso 1: Calcular diferencia', 'Paso 2: Dividir incremento', 'Paso 3: Concluir'],
      },
    ],
    aplicacion: `En tu plantel de Puebla aplicas lo aprendido en sesión ${sessionNumber} al proyecto comunitario escolar levantando registros de consumo diario, organizando una tabla comparativa con unidades verificables, calculando la pendiente representativa del periodo y redactando una recomendación práctica para reducir desperdicios junto con tu equipo de trabajo.`,
    aplicacionResuelta: {
      planteamiento: `En el huerto escolar del plantel, un equipo mide litros recolectados y área regada durante la sesión ${sessionNumber} para planear el abasto semanal.`,
      pasos: [
        'Registra cuatro pares ordenados de días y volumen consumido en la libreta de campo especificando todas las unidades del sistema métrico.',
        'Calcula el cociente incremental entre jornadas consecutivas, obtiene el valor inicial del depósito y escribe la ecuación predictiva del consumo.',
        'Proyecta la demanda para quince días de clase y define un ajuste concreto en los horarios de riego comunitario.',
      ],
      resultado: `La función lineal proyecta el gasto semanal con precisión y permite programar el riego escolar sin agotar la reserva.`,
      verificacion: 'Sustituye el último registro medido en la ecuación obtenida, comprueba que el margen coincida con la bitácora y revisa las unidades.',
    },
    autoevaluacion: [`¿Puedo explicar el modelo de la sesión ${sessionNumber}?`],
    recursos: [
      { titulo: 'Khan Academy Álgebra', url: 'https://www.khanacademy.org/', tipo: 'video' },
    ],
    productoIntegrador: `Agrega la evidencia validada de sesión ${sessionNumber} al portafolio del bloque.`,
    sintesisVisual: {
      conceptoBreve:
        'La modelación lineal describe cómo cambia una magnitud respecto de otra mediante una pendiente constante y permite tomar decisiones con datos verificables.',
      formulaOReglaClave: 'y = m · x + b',
      ejemploBreve: {
        planteamiento: `Una cooperativa escolar registra datos de la sesión ${sessionNumber} en dos momentos y calcula la razón de cambio del costo.`,
        pasos: [
          'Organiza los pares ordenados iniciales con sus unidades correspondientes.',
          'Calcula la pendiente m = (y2 - y1) / (x2 - x1) y sustituye para hallar b.',
          'Comprueba el modelo con el segundo punto e interpreta el resultado.',
        ],
        conclusion: 'El modelo lineal obtenido describe la variación de forma exacta y verificable.',
      },
      mapaConceptual: {
        definicionClave: 'La pendiente expresa la variación de la variable dependiente por cada unidad adicional.',
        criterioDesarrollo: 'Mantén el mismo orden de los pares ordenados en el numerador y denominador.',
        errorComun: 'Invertir los puntos en el cociente incremental o perder las unidades del resultado.',
        correccionBreve: 'Etiqueta (x1, y1) y (x2, y2) antes de sustituir y comprueba el signo final.',
      },
    },
  };
}

function makeWriterOutput(
  type: WriterOutput['type'],
  coveredSessions: number[]
): WriterOutput {
  return {
    type,
    section: {
      missionIndex: 1,
      title: `Misión ${type}`,
      coveredSessions,
      sessionTopic: 'Tema',
      sessionFocus: 'Enfoque',
      sessionPlans: coveredSessions.map(makeDensePlan),
    } as unknown as WriterOutput['section'],
    qualityScore: 95,
    wordCount: coveredSessions.length * 1150,
    tokensUsed: 1200,
    warnings: [],
  };
}

describe('Resiliencia Integral: Status Backoff, Job Worker 24 Sesiones, Sharding Parcial y Presupuesto', () => {
  const teacherId = '11111111-1111-1111-1111-111111111111';
  const planningId = '22222222-2222-2222-2222-222222222222';
  const jobId = '33333333-3333-3333-3333-333333333333';
  const leaseId = '44444444-4444-4444-4444-444444444444';

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { email: 'docente@sems.puebla.gob.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({ id: teacherId, email: 'docente@sems.puebla.gob.mx' });
    mockGetPlanningById.mockResolvedValue({ id: planningId, teacher_id: teacherId });
    mockRenewGenerationJobLease.mockResolvedValue(true);
    mockUpdateGenerationJobProgress.mockResolvedValue(true);
    mockSaveGenerationJobCheckpoint.mockResolvedValue(true);
    mockRequeueGenerationJob.mockResolvedValue(true);
    mockFailGenerationJob.mockResolvedValue(true);
    mockSaveBlockWorkbook.mockResolvedValue({ success: true, version: 1 });
    mockCompleteGenerationJob.mockResolvedValue(true);
  });

  it('workbook completado en corrida limpia registra generationAttempts = 1', async () => {
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: null,
        started_at: new Date().toISOString(),
      })
      .mockResolvedValueOnce({ id: jobId, status: 'completed' });
    mockGenerateBlockWorkTextbook.mockResolvedValueOnce({
      id: 'workbook-clean',
      planningId,
      blockIndex: 0,
      blockName: 'Bloque 1',
      version: 1,
      totalWords: 27000,
      totalPages: 40,
      qualityScore: 95,
      qualityWarning: false,
      coverData: { subjectName: 'Pensamiento Matemático III' },
    });

    await processGenerationJob(jobId, leaseId);

    expect(mockCompleteGenerationJob).toHaveBeenCalledTimes(1);
    const completedWorkbook = mockCompleteGenerationJob.mock.calls[0][1];
    expect(completedWorkbook.generationAttempts).toBe(1);
  });

  it('workbook completado tras un reencolado registra generationAttempts >= 2', async () => {
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: {
          writerOutputs: [],
          attempts: 1,
          updatedAt: new Date().toISOString(),
        },
        started_at: new Date().toISOString(),
      })
      .mockResolvedValueOnce({ id: jobId, status: 'completed' });
    mockGenerateBlockWorkTextbook.mockResolvedValueOnce({
      id: 'workbook-retried',
      planningId,
      blockIndex: 0,
      blockName: 'Bloque 1',
      version: 1,
      totalWords: 27000,
      totalPages: 40,
      qualityScore: 95,
      qualityWarning: false,
      coverData: { subjectName: 'Pensamiento Matemático III' },
    });

    await processGenerationJob(jobId, leaseId);

    expect(mockCompleteGenerationJob).toHaveBeenCalledTimes(1);
    const completedWorkbook = mockCompleteGenerationJob.mock.calls[0][1];
    expect(completedWorkbook.generationAttempts).toBe(2);
  });

  it('status/route.ts respeta nextRetryAt en backoff y solo dispara el worker cuando vence el cooldown', async () => {
    const now = Date.now();
    // Caso A: en ventana de enfriamiento (nextRetryAt = +40s, aunque updated_at fue hace 15s)
    mockGetGenerationJobById.mockResolvedValueOnce({
      id: jobId,
      planning_id: planningId,
      block_index: 0,
      status: 'pending',
      progress: 45,
      current_phase: 'queued',
      current_step: 'Esperando enfriamiento de APIs IA (~45s)...',
      error: null,
      result: {
        nextRetryAt: new Date(now + 40_000).toISOString(),
        attempts: 2,
      },
      lease_until: null,
      updated_at: new Date(now - 15_000).toISOString(),
      created_at: new Date(now - 60_000).toISOString(),
    });

    const reqCooldown = new NextRequest(
      `http://localhost/api/planeaciones/${planningId}/libro-bloque/status?jobId=${jobId}`
    );
    const resCooldown = await GET(reqCooldown, { params: Promise.resolve({ id: planningId }) });
    expect(resCooldown.status).toBe(200);
    const bodyCooldown = await resCooldown.json();
    expect(bodyCooldown.attempts).toBe(3);
    expect(bodyCooldown.nextRetryAt).toBe(new Date(now + 40_000).toISOString());
    expect(mockClaimGenerationJob).not.toHaveBeenCalled();
    expect(mockAfter).not.toHaveBeenCalled();

    // Caso B: backoff expirado (nextRetryAt = -2s) -> sí reclama y agenda worker
    mockGetGenerationJobById.mockResolvedValueOnce({
      id: jobId,
      planning_id: planningId,
      block_index: 0,
      status: 'pending',
      progress: 45,
      current_phase: 'queued',
      current_step: 'Reanudando...',
      error: null,
      result: { nextRetryAt: new Date(now - 2_000).toISOString() },
      lease_until: null,
      updated_at: new Date(now - 15_000).toISOString(),
      created_at: new Date(now - 60_000).toISOString(),
    });
    mockClaimGenerationJob.mockResolvedValueOnce({ id: jobId, lease_id: leaseId });

    const reqReady = new NextRequest(
      `http://localhost/api/planeaciones/${planningId}/libro-bloque/status?jobId=${jobId}`
    );
    const resReady = await GET(reqReady, { params: Promise.resolve({ id: planningId }) });
    expect(resReady.status).toBe(200);
    expect(mockClaimGenerationJob).toHaveBeenCalledWith(jobId);
    expect(mockAfter).toHaveBeenCalledTimes(1);
  });

  it('job-worker reencola con backoff aunque haya 0 redactores completos si hay cooldown y preserva partialSessionPlans', async () => {
    const partialPlans = [makeDensePlan(16), makeDensePlan(17), makeDensePlan(18)];
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: { writerOutputs: [], attempts: 0, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'pending',
      });

    mockGenerateBlockWorkTextbook.mockImplementationOnce(
      async (
        _planningId: string,
        _blockIndex: number,
        opts: {
          onPartialSessionPlansCheckpoint?: (
            t: WriterOutput['type'],
            plans: SessionPlan[]
          ) => Promise<void>;
        }
      ) => {
        await opts.onPartialSessionPlansCheckpoint?.('project', partialPlans);
        throw new AiCooldownExhaustedError(
          'Todas las claves de "gemini" están en enfriamiento por cuota (restan 38s). Cortando por deadline.'
        );
      }
    );

    const jobAfter = await processGenerationJob(jobId, leaseId);
    expect(jobAfter?.status).toBe('pending');
    expect(mockFailGenerationJob).not.toHaveBeenCalled();
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);

    const [, requeuedCheckpoint, , resumeProgress, currentStep] =
      mockRequeueGenerationJob.mock.calls[0];
    expect(resumeProgress).toBe(30); // 25 + 5 por sesiones parciales
    expect(String(currentStep)).toContain('43s');
    expect(requeuedCheckpoint.partialSessionPlans.project).toHaveLength(3);
    expect(Date.parse(requeuedCheckpoint.nextRetryAt)).toBeGreaterThan(Date.now() + 35_000);
  });

  it('job-worker no reencola el intento 8 para evitar mostrar Intento 9/8', async () => {
    mockGetGenerationJobById.mockResolvedValueOnce({
      id: jobId,
      planning_id: planningId,
      teacher_id: teacherId,
      block_index: 0,
      status: 'running',
      result: {
        writerOutputs: [],
        attempts: 7,
        updatedAt: new Date().toISOString(),
      },
    });

    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new AiCooldownExhaustedError(
        'Todas las claves de "gemini" están en enfriamiento por cuota (restan 38s). Cortando por deadline.'
      )
    );

    await expect(processGenerationJob(jobId, leaseId)).rejects.toThrow(
      'Todas las claves de "gemini"'
    );
    expect(mockRequeueGenerationJob).not.toHaveBeenCalled();
    expect(mockFailGenerationJob).toHaveBeenCalledTimes(1);
  });

  it('job-worker evicta dinámicamente por coveredSessions reales en bloque de 24 sesiones (sesión 11 -> lab)', async () => {
    const writers24: WriterOutput[] = [
      makeWriterOutput('foundation', [1, 2, 3]),
      makeWriterOutput('lab', [4, 5, 6, 7, 8, 9, 10, 11, 12]),
      makeWriterOutput('project', [13, 14, 15, 16, 17, 18, 19, 20, 21]),
      makeWriterOutput('evaluation', [22, 23, 24]),
    ];

    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: { writerOutputs: writers24, attempts: 1, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });

    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new Error('[BlockIntegrity] Contenido incompleto en Sesión afectada: 11')
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, nextCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    const keptTypes = (nextCheckpoint.writerOutputs as WriterOutput[]).map((w) => w.type);
    expect(keptTypes).toEqual(['foundation', 'project', 'evaluation']);
  });

  it('session-shard corta de inmediato en AiCooldownExhaustedError sin rescate redundante y reanuda desde cachedSessionPlans', async () => {
    const savedSnapshots: SessionPlan[][] = [];
    const baseCtx: SessionShardContext = {
      input: {
        planning: { id: planningId, teacherId, uacName: 'PM III', semester: 3 } as WriterInput['planning'],
        blockIndex: 0,
        blockName: 'Bloque 1',
        sessions: Array.from({ length: 24 }, (_, idx) => ({
          sessionNumber: idx + 1,
          title: `Sesión ${idx + 1}`,
          phase: idx < 3 ? 'apertura' : idx < 21 ? 'desarrollo' : 'cierre',
        })) as unknown as WriterInput['sessions'],
        missions: [],
        paecContext: 'PAEC Escolar',
        studentProfile: 'BGE',
        subsystem: 'bge',
        uacName: 'Pensamiento Matemático III',
        targetWords: { min: 10125, ideal: 10688, max: 11250 },
        budgetDeadlineMs: Date.now() + 200_000,
        onPartialSessionPlans: (plans) => {
          savedSnapshots.push(plans);
        },
      },
      missionType: 'project',
      missionTitle: 'Misión 3',
      coveredSessions: [13, 14, 15, 16, 17, 18, 19, 20, 21],
      disciplineName: 'Pensamiento Matemático',
      fallbackContext: {
        uacName: 'Pensamiento Matemático III',
        blockName: 'Bloque 1',
        sessionTopic: 'Modelación',
        sessionFocus: 'Proyecto',
        paecContext: 'PAEC Escolar',
        subsystem: 'bge',
      },
      targetWordsPerPlan: 926,
    };

    // Pass 1: [16-18] triunfa, [13-15] y [19-21] caen en cooldown -> solo 1 llamada por paquete, cero rescate
    mockGenerateWithRotation.mockImplementation(async (_sys: string, userPrompt: string) => {
      const assignedMatch = userPrompt.match(/SESIONES QUE DEBES REDACTAR AHORA \([^:]+:\s*([^)]+)\)/);
      const assigned = assignedMatch?.[1] ?? '';
      if (assigned.includes('16, 17, 18')) {
        return JSON.stringify({
          sessionPlans: [makeDensePlan(16), makeDensePlan(17), makeDensePlan(18)],
        });
      }
      throw new AiCooldownExhaustedError(
        'Todas las claves de "gemini" están en enfriamiento por cuota (restan 30s). Cortando por deadline.'
      );
    });

    await expect(generateShardedSessionPlans(baseCtx)).rejects.toThrow(AiCooldownExhaustedError);
    // 3 packs exactamente (ni reintentos #2 ni paquetes -rescate)
    expect(mockGenerateWithRotation).toHaveBeenCalledTimes(3);
    expect(savedSnapshots).toHaveLength(1);
    expect(savedSnapshots[0].map((p) => p.sessionNumber)).toEqual([16, 17, 18]);

    // Pass 2: Reanudar con cachedSessionPlans=[16,17,18] -> solo pide [13-15] y [19-21]
    mockGenerateWithRotation.mockClear();
    mockGenerateWithRotation.mockImplementation(async (_sys: string, userPrompt: string) => {
      const assignedMatch = userPrompt.match(/SESIONES QUE DEBES REDACTAR AHORA \([^:]+:\s*([^)]+)\)/);
      const assigned = assignedMatch?.[1] ?? '';
      if (assigned.includes('13')) {
        return JSON.stringify({
          sessionPlans: [makeDensePlan(13), makeDensePlan(14), makeDensePlan(15)],
        });
      }
      return JSON.stringify({
        sessionPlans: [makeDensePlan(19), makeDensePlan(20), makeDensePlan(21)],
      });
    });

    const resumed = await generateShardedSessionPlans({
      ...baseCtx,
      input: {
        ...baseCtx.input,
        cachedSessionPlans: savedSnapshots[0],
      },
    });

    expect(mockGenerateWithRotation).toHaveBeenCalledTimes(2);
    expect(resumed.plans.map((p) => p.sessionNumber)).toEqual([
      13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
  });

  it('resolveMissionBudgetsForBlueprint alinea el presupuesto de 24 sesiones al reparto real [3, 9, 9, 3]', () => {
    const budget24 = computeContentBudget(4);
    expect(budget24.sessionsPerBlock).toBe(24);

    const aligned = resolveMissionBudgetsForBlueprint(budget24, [
      { missionType: 'foundation', sessionNumbers: [1, 2, 3] },
      { missionType: 'lab', sessionNumbers: [4, 5, 6, 7, 8, 9, 10, 11, 12] },
      { missionType: 'project', sessionNumbers: [13, 14, 15, 16, 17, 18, 19, 20, 21] },
      { missionType: 'evaluation', sessionNumbers: [22, 23, 24] },
    ]);

    expect(aligned.foundation.sessionsCount).toBe(3);
    expect(aligned.foundation.targetWords.min).toBe(3375);
    expect(aligned.lab.sessionsCount).toBe(9);
    expect(aligned.lab.targetWords.min).toBe(10125);
    expect(aligned.project.sessionsCount).toBe(9);
    expect(aligned.project.targetWords.min).toBe(10125);
    expect(aligned.evaluation.sessionsCount).toBe(3);
    expect(aligned.evaluation.targetWords.min).toBe(3375);
  });

  it('processGenerationJob activa expandOnly ante SessionFinalizationDeficitError inicial y evicta misiones deficientes si expandOnly ya se intentó', async () => {
    const { SessionFinalizationDeficitError } = await import(
      '@/lib/guide-engine/session-plan-finalizer'
    );
    const writers18: WriterOutput[] = [
      makeWriterOutput('foundation', [1, 2, 3]),
      makeWriterOutput('lab', [4, 5, 6, 7, 8, 9]),
      makeWriterOutput('project', [10, 11, 12, 13, 14, 15]),
      makeWriterOutput('evaluation', [16, 17, 18]),
    ];

    // Intento A: expandOnly=false -> conserva 4 redactores y marca expandOnly=true
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: { writerOutputs: writers18, attempts: 0, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });
    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new SessionFinalizationDeficitError({
        totalWords: 19400,
        targetMinWords: 20250,
        underTargetMissions: ['lab'],
        sessionsWithoutPractice: [],
      })
    );

    await processGenerationJob(jobId, leaseId);
    const [, firstRequeue] = mockRequeueGenerationJob.mock.calls[0];
    expect((firstRequeue.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'lab',
      'project',
      'evaluation',
    ]);
    expect(firstRequeue.expandOnly).toBe(true);

    // Intento B: expandOnly ya era true -> evicta solo 'lab' y apaga expandOnly para regenerarla
    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: {
          writerOutputs: writers18,
          attempts: 1,
          expandOnly: true,
          updatedAt: new Date().toISOString(),
        },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });
    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new SessionFinalizationDeficitError({
        totalWords: 19400,
        targetMinWords: 20250,
        underTargetMissions: ['lab'],
        sessionsWithoutPractice: [],
      })
    );

    await processGenerationJob(jobId, leaseId);
    const [, secondRequeue] = mockRequeueGenerationJob.mock.calls[0];
    expect((secondRequeue.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'project',
      'evaluation',
    ]);
    expect(secondRequeue.expandOnly).toBeUndefined();
  });

  it('processGenerationJob clasifica 503 y RepairBudgetExhaustedError como transitorios (sin evicción) y evicta selectivamente en SessionDensityDeficiencyError real', async () => {
    const {
      RepairBudgetExhaustedError,
      SessionDensityDeficiencyError,
    } = await import('@/lib/guide-engine/writers/session-shard');

    const writers18: WriterOutput[] = [
      makeWriterOutput('foundation', [1, 2, 3]),
      makeWriterOutput('lab', [4, 5, 6, 7, 8, 9]),
      makeWriterOutput('project', [10, 11, 12, 13, 14, 15]),
      makeWriterOutput('evaluation', [16, 17, 18]),
    ];

    // 1) Presupuesto bajo (20s restantes) => transitorio, conserva los 4 writers y aplica backoff
    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: { writerOutputs: writers18, attempts: 0, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });
    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new RepairBudgetExhaustedError({
        missionType: 'evaluation',
        uacName: 'Pensamiento Matemático I',
        remainingBudgetMs: 20_000,
        minRequiredMs: 30_000,
        pendingSessions: [18],
      })
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, budgetRequeue] = mockRequeueGenerationJob.mock.calls[0];
    expect((budgetRequeue.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'lab',
      'project',
      'evaluation',
    ]);
    expect(budgetRequeue.nextRetryAt).toBeDefined();

    // 2) SessionDensityDeficiencyError real => no transitorio, evicta solo el writer afectado ('evaluation')
    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 0,
        status: 'running',
        result: {
          writerOutputs: writers18,
          partialSessionPlans: {
            evaluation: writers18[3].section.sessionPlans,
            project: writers18[2].section.sessionPlans,
          },
          attempts: 1,
          updatedAt: new Date().toISOString(),
        },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });
    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new SessionDensityDeficiencyError({
        missionType: 'evaluation',
        uacName: 'Pensamiento Matemático I',
        deficits: [{ session: 18, deficits: ['contenido tiene 285 palabras (mínimo 320)'] }],
        repairedSessions: [16, 17],
        attemptedRepairs: [16, 17, 18],
      })
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, densityRequeue] = mockRequeueGenerationJob.mock.calls[0];
    expect((densityRequeue.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'lab',
      'project',
    ]);
    expect(densityRequeue.partialSessionPlans?.evaluation).toBeUndefined();
    expect(densityRequeue.partialSessionPlans?.project).toBeDefined();
  });

  it('GenericContentError con 3 writers completos limpia partialSessionPlans envenenados del writer fallido y conserva los 3 válidos', async () => {
    const { GenericContentError } = await import('@/lib/guide-engine/quality/no-generic-content');
    const validThree: WriterOutput[] = [
      makeWriterOutput('foundation', [19, 20, 21]),
      makeWriterOutput('project', [28, 29, 30, 31, 32, 33]),
      makeWriterOutput('evaluation', [34, 35, 36]),
    ];
    const poisonedLabPartials = makeWriterOutput('lab', [22, 23, 24, 25, 26, 27]).section.sessionPlans;

    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 1,
        status: 'running',
        result: {
          writerOutputs: validThree,
          partialSessionPlans: { lab: poisonedLabPartials },
          attempts: 1,
          updatedAt: new Date().toISOString(),
        },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });

    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new GenericContentError('LabWriter · Misión 2: Práctica y Aplicación', [
        {
          path: 'root.sessionPlans[2].contenido',
          signature: 'placeholder',
          label: 'Marcador de texto incompleto',
          excerpt: '[completar]',
        },
      ])
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, nextCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    expect((nextCheckpoint.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'project',
      'evaluation',
    ]);
    expect(nextCheckpoint.partialSessionPlans).toBeUndefined();
  });

  it('evicta selectivamente al writer nombrado en [BlockIntegrity] por placeholders (El redactor "lab") en vez de conservar los 4 redactores en bucle', async () => {
    const writers18: WriterOutput[] = [
      makeWriterOutput('foundation', [19, 20, 21]),
      makeWriterOutput('lab', [22, 23, 24, 25, 26, 27]),
      makeWriterOutput('project', [28, 29, 30, 31, 32, 33]),
      makeWriterOutput('evaluation', [34, 35, 36]),
    ];

    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 1,
        status: 'running',
        result: { writerOutputs: writers18, attempts: 1, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });

    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new Error(
        '[BlockIntegrity] El bloque 1 no cumple el gate editorial: qualityScore=93 (no aceptado: El redactor "lab" contiene texto incompleto o marcadores [...]; [lab] Se detectaron placeholders genéricos o puntos suspensivos; Se reintentarán los redactores con placeholders: lab).'
      )
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, nextCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    expect((nextCheckpoint.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'project',
      'evaluation',
    ]);
    expect(nextCheckpoint.retryDirectivesByWriter?.lab).toContain('ANTI-PLACEHOLDERS');
  });

  it('evicta solo al writer dueño de sesiones contaminadas en [CrossContamination] y guarda retryDirectivesByWriter con los términos infractores', async () => {
    const writers24: WriterOutput[] = [
      makeWriterOutput('foundation', [25, 26, 27]),
      makeWriterOutput('lab', [28, 29, 30, 31, 32, 33, 34, 35, 36]),
      makeWriterOutput('project', [37, 38, 39, 40, 41, 42, 43, 44, 45]),
      makeWriterOutput('evaluation', [46, 47, 48]),
    ];

    vi.clearAllMocks();
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 1,
        status: 'running',
        result: { writerOutputs: writers24, attempts: 1, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });

    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new Error(
        '[CrossContamination] El bloque 1 de "Ciencias Naturales I" contiene contenido de otra disciplina. ALERTA. Contaminacion cruzada detectada en 2 puntos. Sesiones afectadas: 38. Campos: contenido: colado de losa/firme/castillo | practica[0]: varilla corrugada'
      )
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, nextCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    expect((nextCheckpoint.writerOutputs as WriterOutput[]).map((w) => w.type)).toEqual([
      'foundation',
      'lab',
      'evaluation',
    ]);
    expect(nextCheckpoint.retryDirectivesByWriter?.project).toContain('colado de losa');
    expect(nextCheckpoint.retryDirectivesByWriter?.project).toContain('varilla corrugada');
  });

  it('preserva partialNarratives en reencolado por cuota 429 y limpia la narrativa cacheada si el redactor es evictado por contenido', async () => {
    const cachedNarrative = JSON.stringify({ phenomenonStory: 'Historia válida', coreExplanation: 'Explicación completa' });
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 1,
        status: 'running',
        result: { writerOutputs: [], attempts: 0, updatedAt: new Date().toISOString() },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });

    mockGenerateBlockWorkTextbook.mockImplementationOnce(
      async (
        _planningId: string,
        _blockIndex: number,
        opts: {
          onPartialNarrativeCheckpoint?: (t: WriterOutput['type'], raw: string) => Promise<void>;
        }
      ) => {
        await opts.onPartialNarrativeCheckpoint?.('foundation', cachedNarrative);
        throw new AiCooldownExhaustedError(
          'Todas las 14 claves de "gemini" devolvieron cuota 429 en la Vuelta 1 (restan 30s).'
        );
      }
    );

    await processGenerationJob(jobId, leaseId);
    expect(mockRequeueGenerationJob).toHaveBeenCalledTimes(1);
    const [, transientCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    expect(transientCheckpoint.partialNarratives?.foundation).toBe(cachedNarrative);

    // En un error de contenido no transitorio sobre foundation, la narrativa cacheada debe descartarse
    vi.clearAllMocks();
    const { GenericContentError } = await import('@/lib/guide-engine/quality/no-generic-content');
    mockGetGenerationJobById
      .mockResolvedValueOnce({
        id: jobId,
        planning_id: planningId,
        teacher_id: teacherId,
        block_index: 1,
        status: 'running',
        result: {
          writerOutputs: [],
          partialNarratives: { foundation: cachedNarrative, lab: cachedNarrative },
          attempts: 1,
          updatedAt: new Date().toISOString(),
        },
      })
      .mockResolvedValueOnce({ id: jobId, status: 'pending' });
    mockGenerateBlockWorkTextbook.mockRejectedValueOnce(
      new GenericContentError('FoundationWriter · Misión 1', [
        { path: 'root.coreExplanation', signature: 'placeholder', label: 'Marcador', excerpt: '[completar]' },
      ])
    );

    await processGenerationJob(jobId, leaseId);
    const [, evictedCheckpoint] = mockRequeueGenerationJob.mock.calls[0];
    expect(evictedCheckpoint.partialNarratives?.foundation).toBeUndefined();
    expect(evictedCheckpoint.partialNarratives?.lab).toBe(cachedNarrative);
  });
});
