import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGenerate = vi.fn();
vi.mock('@/lib/ai-provider', () => ({
  generateWithRotation: (...args: unknown[]) => mockGenerate(...args),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  shardSessions,
  evaluateSessionPlanDensity,
  densityThresholdsFor,
  generateShardedSessionPlans,
  distributeTermsAcrossPacks,
  buildSessionPackPrompts,
  sessionPlanWordTarget,
  SESSION_PACK_MAX_TOKENS,
  type SessionShardContext,
} from '@/lib/guide-engine/writers/session-shard';
import { createWriterScheduler } from '@/lib/guide-engine/writer-scheduler';
import { IncompleteSessionPlansError } from '@/lib/guide-engine/writers/writer-contract';
import type { WriterInput } from '@/lib/guide-engine/writers/writer-contract';

const words = (n: number, w = 'palabra') => Array.from({ length: n }, () => w).join(' ');
const para = (n: number) => `${words(n)}.`;

function goodPlan(n: number, over: Record<string, unknown> = {}) {
  return {
    sessionNumber: n,
    contractVersion: 'v3',
    objetivo: `Lo que vas a aprender en la sesión ${n} sobre el tema`,
    motivacion: words(62),
    saberesPrevios: words(45),
    contenido: [para(136), para(136), para(136)].join('\n\n'),
    ejemploResuelto: `Planteamiento: ${words(44)}\nPaso 1: ${words(44)}\nPaso 2: ${words(44)}\nPaso 3: ${words(44)}\nPaso 4: Conclusión: ${words(44)} x = 7.`,
    aplicacionResuelta: {
      planteamiento:
        'Una cooperativa estudiantil administra un huerto con tanque de 450 litros y riego por goteo de 18 litros por hora, conservando una reserva mínima de 90 litros.',
      pasos: [
        'Modela el volumen restante tras t horas mediante la expresión lineal V(t) = 450 menos 18t con pendiente negativa.',
        'Iguala el modelo a la reserva mínima de 90 litros: 450 menos 18t = 90 y despeja 18t = 360 litros.',
        'Divide 360 litros entre la tasa de descarga de 18 litros por hora para obtener exactamente 20 horas continuas.',
      ],
      resultado:
        'El sistema de goteo puede operar durante un máximo de 20 horas continuas sin bajar de la reserva de 90 litros.',
      verificacion:
        'Al sustituir t = 20 en V(20) = 450 menos 18 por 20 se obtienen exactamente 90 litros en el tanque.',
    },
    practica: [
      { enunciado: `${words(52)} Calcula el valor de x.`, pista: words(18), solucion: ['Paso 1: x', 'Paso 2: y', 'Respuesta final: z'] },
      { enunciado: `${words(52)} Determina el resultado del caso.`, pista: words(18), solucion: ['Paso 1: x', 'Paso 2: y', 'Respuesta final: z'] },
    ],
    aplicacion: words(52),
    autoevaluacion: ['¿Puedo explicar el concepto central?', '¿Logré la práctica sin mirar?'],
    recursos: [{ titulo: 'Video educativo', url: 'https://www.youtube.com/results?search_query=x', tipo: 'video' }],
    productoIntegrador: words(45),
    sintesisVisual: {
      conceptoBreve:
        'El concepto central de esta sesión relaciona las magnitudes observables y permite explicar cómo cambian los datos en situaciones reales de la comunidad.',
      formulaOReglaClave: 'y = 2x + 3',
      ejemploBreve: {
        planteamiento:
          'Una cooperativa escolar registra datos concretos en dos jornadas y necesita determinar el comportamiento esperado en una tercera jornada.',
        pasos: [
          'Identifica los valores iniciales y el modelo que relaciona ambas magnitudes.',
          'Sustituye los datos conocidos en la expresión completa y realiza las operaciones.',
          'Verifica el resultado obtenido en el contexto del caso.',
        ],
        conclusion: 'El resultado verificado es x = 7 unidades en el caso analizado.',
      },
      mapaConceptual: {
        definicionClave: 'El concepto organiza la relación entre las variables clave del problema analizado.',
        criterioDesarrollo: 'Registra primero los datos con unidades y desarrolla cada paso en orden.',
        errorComun: 'Omitir las unidades o intercambiar los valores al sustituir en la expresión.',
        correccionBreve: 'Etiqueta cada dato antes de operar y comprueba el resultado al finalizar.',
      },
    },
    ...over,
  };
}

const requested = (userPrompt: string): number[] => {
  const m = /exactamente \d+: ([\d, ]+)\)/.exec(userPrompt);
  return m ? m[1].split(',').map((s) => parseInt(s.trim(), 10)) : [];
};

const respond = (plans: unknown[]) => JSON.stringify({ sessionPlans: plans });

function makeCtx(sessions: number[], extra: Partial<SessionShardContext> = {}): SessionShardContext {
  const input = {
    planning: { teacherId: 't1', semester: 3 },
    blockIndex: 0,
    blockName: 'Bloque X',
    sessions: sessions.map((n) => ({ sessionNum: n, phase: 'Desarrollo', title: `Tema ${n}`, focus: `Foco ${n}` })),
    missions: [],
    paecContext: 'Problema PAEC',
    studentProfile: 'Perfil',
    subsystem: 'bge',
    uacName: 'Asignatura de prueba',
    targetWords: { min: 8000, ideal: 9000, max: 10000 },
    planningActivities: undefined,
    scheduler: createWriterScheduler({
      maxConcurrency: 4,
      jitterMs: 0,
      breaker: { threshold: 3, baseCooldownMs: 1, maxCooldownMs: 5 },
    }),
  } as unknown as WriterInput;
  return {
    input,
    missionType: 'lab',
    missionTitle: 'Misión de prueba',
    coveredSessions: sessions,
    disciplineName: 'Disciplina X',
    fallbackContext: { uacName: 'Asignatura de prueba' },
    targetWordsPerPlan: 900,
    ...extra,
  };
}

beforeEach(() => {
  mockGenerate.mockReset();
});

describe('shardSessions', () => {
  it.each([
    [8, [3, 3, 2]],
    [4, [2, 2]],
    [6, [3, 3]],
    [5, [3, 2]],
    [3, [3]],
    [1, [1]],
    [12, [3, 3, 3, 3]],
  ])('reparte %i sesiones en paquetes equilibrados', (n, sizes) => {
    const sessions = Array.from({ length: n }, (_, i) => i + 1);
    const packs = shardSessions(sessions, 3);
    expect(packs.map((p) => p.length)).toEqual(sizes);
    expect(packs.flat()).toEqual(sessions);
  });

  it('lista vacía → sin paquetes; packSize inválido se acota a 1', () => {
    expect(shardSessions([])).toEqual([]);
    expect(shardSessions([1, 2], 0)).toEqual([[1], [2]]);
  });

  it('distributeTermsAcrossPacks cubre todos los términos (round-robin)', () => {
    const shares = distributeTermsAcrossPacks(['a', 'b', 'c', 'd', 'e'], 3);
    expect(shares.flat().sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(shares.map((s) => s.length)).toEqual([2, 2, 1]);
  });

  it('sessionPlanWordTarget conserva el piso del contrato V3 (1,160) y escala con el presupuesto', () => {
    expect(sessionPlanWordTarget(4000, 4)).toBe(1160);
    expect(sessionPlanWordTarget(20000, 8)).toBeGreaterThan(1160);
  });
});

describe('evaluateSessionPlanDensity', () => {
  const t = densityThresholdsFor(900);
  const sanitized = (plan: Record<string, unknown>) =>
    // los campos ya vienen con forma de SessionPlan
    plan as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];

  it('acepta un plan completo', () => {
    expect(evaluateSessionPlanDensity(sanitized(goodPlan(1)), t).ok).toBe(true);
  });

  it('detecta contenido corto, pocos párrafos, pocos pasos y práctica incompleta', () => {
    const bad = goodPlan(1, {
      contenido: para(100),
      ejemploResuelto: `Planteamiento ${words(40)}`,
      practica: [{ enunciado: 'corto', pista: 'x' }],
    });
    const r = evaluateSessionPlanDensity(sanitized(bad), t);
    expect(r.ok).toBe(false);
    expect(r.deficits.join(' ')).toMatch(/contenido tiene \d+ palabras/);
    expect(r.deficits.join(' ')).toMatch(/párrafos/);
    expect(r.deficits.join(' ')).toMatch(/pasos numerados/);
    expect(r.deficits.join(' ')).toMatch(/ejercicios completos/);
  });
});

describe('generateShardedSessionPlans', () => {
  it('8 sesiones → 3 llamadas pequeñas (paquetes 3+3+2), cada una por debajo del tope de tokens', async () => {
    mockGenerate.mockImplementation(async (_s: string, user: string) => respond(requested(user).map((n) => goodPlan(n))));
    const ctx = makeCtx([3, 4, 5, 6, 7, 8, 9, 10]);
    const { plans, diagnostics } = await generateShardedSessionPlans(ctx);
    expect(plans.map((p) => p.sessionNumber)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(mockGenerate).toHaveBeenCalledTimes(3);
    expect(diagnostics.packs.map((p) => p.length)).toEqual([3, 3, 2]);
    for (const call of mockGenerate.mock.calls) {
      expect(call[4].maxTokens).toBe(SESSION_PACK_MAX_TOKENS);
      expect(call[4].jsonMode).toBe(true);
    }
  });

  it('cada llamada pide únicamente las sesiones de su paquete', async () => {
    mockGenerate.mockImplementation(async (_s: string, user: string) => respond(requested(user).map((n) => goodPlan(n))));
    await generateShardedSessionPlans(makeCtx([1, 2, 3, 4]));
    const asked = mockGenerate.mock.calls.map((c) => requested(c[2 - 1 + 0 + 0] ?? c[1]));
    expect(asked.flat().sort()).toEqual([1, 2, 3, 4]);
    expect(asked.every((a) => a.length === 2)).toBe(true);
  });

  it('respeta la concurrencia del scheduler (nunca más de N llamadas simultáneas)', async () => {
    let active = 0;
    let peak = 0;
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return respond(requested(user).map((n) => goodPlan(n)));
    });
    const ctx = makeCtx(Array.from({ length: 12 }, (_, i) => i + 1));
    ctx.input.scheduler = createWriterScheduler({ maxConcurrency: 2, jitterMs: 0 });
    await generateShardedSessionPlans(ctx);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('si el modelo omite una sesión del paquete, reintenta SOLO la faltante', async () => {
    let first = true;
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      const asked = requested(user);
      if (first && asked.length === 2) {
        first = false;
        return respond([goodPlan(asked[0])]); // omite la segunda
      }
      return respond(asked.map((n) => goodPlan(n)));
    });
    const { plans } = await generateShardedSessionPlans(makeCtx([1, 2]));
    expect(plans.map((p) => p.sessionNumber)).toEqual([1, 2]);
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(requested(mockGenerate.mock.calls[1][1])).toEqual([2]);
  });

  it('reparación quirúrgica: solo la sesión deficiente se regenera y se acepta si mejora', async () => {
    const calls: number[][] = [];
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      const asked = requested(user);
      calls.push(asked);
      const isRepair = /REPARACIÓN/.test(user);
      return respond(
        asked.map((n) => (n === 2 && !isRepair ? goodPlan(n, { contenido: para(90) }) : goodPlan(n)))
      );
    });
    const { plans, diagnostics } = await generateShardedSessionPlans(makeCtx([1, 2, 3]));
    expect(diagnostics.repairedSessions).toEqual([2]);
    expect(diagnostics.stillDeficient).toEqual([]);
    expect(calls.filter((c) => c.length === 1 && c[0] === 2).length).toBe(1);
    expect(plans.find((p) => p.sessionNumber === 2)!.contenido.split(/\s+/).length).toBeGreaterThan(400);
  });

  it('inyecta los términos requeridos repartidos entre paquetes (alineación preventiva)', async () => {
    mockGenerate.mockImplementation(async (_s: string, user: string) => respond(requested(user).map((n) => goodPlan(n))));
    const terms = ['Teorema ALFA', 'Concepto BETA', 'Material GAMMA', 'Saber DELTA'];
    await generateShardedSessionPlans(makeCtx([1, 2, 3, 4], { requiredTerms: terms }));
    const systems = mockGenerate.mock.calls.map((c) => c[0] as string);
    for (const term of terms) {
      expect(systems.some((s) => s.includes(term))).toBe(true);
    }
  });

  it('fail-closed: si un paquete cae por completo lanza IncompleteSessionPlansError (sin relleno sintético)', async () => {
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      const asked = requested(user);
      if (asked.includes(1)) throw new Error('boom');
      return respond(asked.map((n) => goodPlan(n)));
    });
    await expect(generateShardedSessionPlans(makeCtx([1, 2, 3, 4]))).rejects.toBeInstanceOf(IncompleteSessionPlansError);
  });

  it('si TODAS las llamadas fallan, propaga el error del proveedor (no lo enmascara)', async () => {
    mockGenerate.mockRejectedValue(new Error('HTTP 503: UNAVAILABLE'));
    await expect(generateShardedSessionPlans(makeCtx([1, 2]))).rejects.toThrow('HTTP 503: UNAVAILABLE');
  });
});



describe('generateShardedSessionPlans — fail-closed V2.1 (Tarea 1)', () => {
  beforeEach(() => {
    mockGenerate.mockReset();
  });

  it('mantiene los umbrales V3 de densidad editorial (minTotalWords >= 1151, minContenido = 300, minEjemplo = 220, practica 45-75, aplicacion >= 45, requireAplicacionResuelta = true)', () => {
    const thresholds = densityThresholdsFor(1160, false, true);

    expect(thresholds.minTotalWords).toBe(1151);
    expect(thresholds.minContenidoWords).toBe(300);
    expect(thresholds.minEjemploWords).toBe(220);
    expect(thresholds.minPractica).toBe(2);
    expect(thresholds.minPracticaEnunciadoWords).toBe(45);
    expect(thresholds.maxPracticaEnunciadoWords).toBe(75);
    expect(thresholds.minAplicacionWords).toBe(45);
    expect(thresholds.requireVisualSynthesis).toBe(true);
    expect(thresholds.requireAplicacionResuelta).toBe(true);

    const noVisual = evaluateSessionPlanDensity(
      goodPlan(1, { sintesisVisual: undefined }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0],
      thresholds
    );
    expect(noVisual.ok).toBe(false);
    expect(noVisual.deficits.some((d) => /sintesisVisual/i.test(d))).toBe(true);
  });

  it('plan deficiente sin sintesisVisual dispara reparación y completa la síntesis faltante', async () => {
    const deficientPlan = goodPlan(1, { sintesisVisual: undefined });
    const repairedPlan = goodPlan(1);

    mockGenerate
      .mockResolvedValueOnce(JSON.stringify({ sessionPlans: [deficientPlan] }))
      .mockResolvedValueOnce(JSON.stringify({ sessionPlans: [repairedPlan] }));

    const result = await generateShardedSessionPlans(
      makeCtx([1], { targetWordsPerPlan: 1120 })
    );

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(result.diagnostics.repairedSessions).toEqual([1]);
    expect(result.diagnostics.stillDeficient).toEqual([]);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].sintesisVisual?.conceptoBreve).toBeTruthy();
  });

  it('si tras las reparaciones persiste déficit o falta sintesisVisual, lanza SessionDensityDeficiencyError con metadata completa', async () => {
    const { SessionDensityDeficiencyError } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );

    const shortContent = 'Párrafo de desarrollo insuficiente para el mínimo requerido. '.repeat(8).trim();
    const broken1 = goodPlan(1, { contenido: shortContent, sintesisVisual: undefined });
    const broken2 = goodPlan(2, { contenido: shortContent, sintesisVisual: undefined });

    mockGenerate
      .mockResolvedValueOnce(JSON.stringify({ sessionPlans: [broken1, broken2] }))
      .mockResolvedValue(JSON.stringify({ sessionPlans: [broken1, broken2] }));

    let caught: unknown;
    try {
      await generateShardedSessionPlans(
        makeCtx([1, 2], { missionType: 'project', targetWordsPerPlan: 1120 })
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SessionDensityDeficiencyError);
    const err = caught as InstanceType<typeof SessionDensityDeficiencyError>;
    expect(err.missionType).toBe('project');
    expect(err.uacName).toBeTruthy();
    expect(err.sessions).toEqual([1, 2]);
    expect(err.deficits).toHaveLength(2);
    expect(err.deficits[0].deficits.length).toBeGreaterThan(0);
    expect(Array.isArray(err.repairedSessions)).toBe(true);
    expect(err.message).toContain('Sesiones afectadas: 1, 2');
  });

  it('repara todas las sesiones deficientes de un paquete de 6 por lotes de 2-3 (sin tope del 80% ni 1-a-1)', async () => {
    const shortContent = 'Párrafo de desarrollo insuficiente para el mínimo requerido. '.repeat(8).trim();
    const broken = (n: number) => goodPlan(n, { contenido: shortContent, sintesisVisual: undefined });

    let repairCalls = 0;
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      const asked = requested(user);
      const isRepair = /REPARACI[ÓO]N DE DENSIDAD/i.test(user);
      if (isRepair) {
        repairCalls++;
        expect(user).not.toContain('Ejemplo previo (recortado)');
      }
      return respond(asked.map((n) => (isRepair ? goodPlan(n) : broken(n))));
    });

    const result = await generateShardedSessionPlans(
      makeCtx([1, 2, 3, 4, 5, 6], { targetWordsPerPlan: 1120 })
    );

    expect(repairCalls).toBe(2);
    expect(mockGenerate).toHaveBeenCalledTimes(4);
    expect(result.diagnostics.repairedSessions).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.diagnostics.stillDeficient).toEqual([]);
    expect(result.plans).toHaveLength(6);
  });

  it('revalida el lote tras la ronda 1 y repara en ronda 2 SOLO las sesiones residuales que sigan fallando', async () => {
    const shortContent = 'Párrafo de desarrollo insuficiente para el mínimo requerido. '.repeat(8).trim();
    const broken = (n: number) => goodPlan(n, { contenido: shortContent, sintesisVisual: undefined });

    let repairCalls = 0;
    mockGenerate.mockImplementation(async (_s: string, user: string) => {
      const asked = requested(user);
      const isRepair = /REPARACI[ÓO]N DE DENSIDAD/i.test(user);
      if (!isRepair) {
        return respond(asked.map((n) => broken(n)));
      }
      repairCalls++;
      // Ronda 1 (lotes [1,2,3] y [4,5]): todas aprueban menos la sesión 4.
      if (asked.includes(4) && asked.length > 1) {
        return respond(asked.map((n) => (n === 4 ? broken(n) : goodPlan(n))));
      }
      if (!asked.includes(4)) {
        return respond(asked.map((n) => goodPlan(n)));
      }
      // Ronda 2 (solo [4]): sesión 4 aprueba limpia.
      expect(asked).toEqual([4]);
      return respond([goodPlan(4)]);
    });

    const result = await generateShardedSessionPlans(
      makeCtx([1, 2, 3, 4, 5], { targetWordsPerPlan: 1120 })
    );

    // 2 lotes en ronda 1 ([1,2,3], [4,5]) + 1 llamada residual en ronda 2 ([4]) = 3 en vez de 5 1-a-1
    expect(repairCalls).toBe(3);
    expect(result.diagnostics.stillDeficient).toEqual([]);
    expect(result.diagnostics.repairedSessions).toEqual(expect.arrayContaining([1, 2, 3, 4, 5]));
  });

  it('no enmascara un 503 durante la reparación como SessionDensityDeficiencyError', async () => {
    const shortContent = 'Párrafo de desarrollo insuficiente para el mínimo requerido. '.repeat(8).trim();
    const broken = goodPlan(1, { contenido: shortContent, sintesisVisual: undefined });

    mockGenerate
      .mockResolvedValueOnce(JSON.stringify({ sessionPlans: [broken] }))
      .mockRejectedValue(new Error('HTTP 503: UNAVAILABLE'));

    let caught: unknown;
    try {
      await generateShardedSessionPlans(makeCtx([1], { targetWordsPerPlan: 1120 }));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).not.toBe('SessionDensityDeficiencyError');
    expect((caught as Error).message).toContain('HTTP 503');
  });

  it('plan completo y denso con sintesisVisual pasa sin reparaciones ni stillDeficient', async () => {
    const p1 = goodPlan(1);
    const p2 = goodPlan(2);
    mockGenerate.mockResolvedValueOnce(JSON.stringify({ sessionPlans: [p1, p2] }));

    const result = await generateShardedSessionPlans(
      makeCtx([1, 2], { targetWordsPerPlan: 1120 })
    );

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(result.diagnostics.repairedSessions).toEqual([]);
    expect(result.diagnostics.stillDeficient).toEqual([]);
    expect(result.plans).toHaveLength(2);
  });

  it('reparación quirúrgica por campo: fusiona SOLO el campo reparado sin sobrescribir campos válidos y conserva el campo previo si no mejora', async () => {
    const {
      classifyDeficientFields,
      mergeRepairedSessionFields,
    } = await import('@/lib/guide-engine/writers/session-shard');

    const thresholds = densityThresholdsFor(1120, false, true);
    const base = goodPlan(1) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    const shortEjemplo =
      'Planteamiento: Caso breve.\nPaso 1: Dato inicial.\nPaso 2: Criterio.\nPaso 3: Desarrollo.\nPaso 4: Conclusión: Resultado preliminar corto.';
    const brokenEjemploPlan = {
      ...base,
      ejemploResuelto: shortEjemplo,
    };

    expect(classifyDeficientFields(brokenEjemploPlan, thresholds)).toEqual(['ejemploResuelto']);

    // 1) Si el parche trae un ejemploResuelto que NO mejora y un contenido corto intruso, conserva ambos del plan previo
    const worseMerge = mergeRepairedSessionFields({
      prevPlan: brokenEjemploPlan,
      rawPatch: {
        sessionNumber: 1,
        ejemploResuelto: 'Planteamiento: Peor.',
        contenido: 'Intruso corto que no debe sobrescribir contenido válido.',
      },
      fieldsToRepair: ['ejemploResuelto'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(worseMerge.updatedFields).toEqual([]);
    expect(worseMerge.plan.ejemploResuelto).toBe(shortEjemplo);
    expect(worseMerge.plan.contenido).toBe(base.contenido);
    expect(worseMerge.plan.sintesisVisual).toEqual(base.sintesisVisual);
    expect(worseMerge.plan.practica).toEqual(base.practica);

    // 2) Si el parche devuelve solo { sessionNumber: 1, ejemploResuelto: <válido> }, fusiona solo ejemploResuelto
    const goodMerge = mergeRepairedSessionFields({
      prevPlan: brokenEjemploPlan,
      rawPatch: {
        sessionNumber: 1,
        ejemploResuelto: base.ejemploResuelto,
        contenido: 'Intruso corto que jamás debe tocar contenido válido.',
      },
      fieldsToRepair: ['ejemploResuelto'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(goodMerge.updatedFields).toEqual(['ejemploResuelto']);
    expect(goodMerge.plan.ejemploResuelto).toBe(base.ejemploResuelto);
    expect(goodMerge.plan.contenido).toBe(base.contenido);
    expect(goodMerge.plan.sintesisVisual).toEqual(base.sintesisVisual);
    expect(goodMerge.plan.practica).toEqual(base.practica);
    expect(evaluateSessionPlanDensity(goodMerge.plan, thresholds).ok).toBe(true);
  });

  it('presupuesto insuficiente (< 30 s) con residuo pendiente lanza RepairBudgetExhaustedError transitorio y nunca SessionDensityDeficiencyError', async () => {
    const {
      RepairBudgetExhaustedError,
      SessionDensityDeficiencyError,
    } = await import('@/lib/guide-engine/writers/session-shard');
    const { isTransientCapacityError } = await import('@/lib/guide-engine/writer-scheduler');

    const shortEjemplo =
      'Planteamiento: Caso breve.\nPaso 1: Dato.\nPaso 2: Regla.\nPaso 3: Paso.\nPaso 4: Conclusión: Corto.';
    const broken = goodPlan(1, { ejemploResuelto: shortEjemplo });

    let fakeNow = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      mockGenerate.mockImplementationOnce(async () => {
        // Al terminar la generación inicial solo quedan 20s (< 30s requeridos para reparar)
        fakeNow = 1_000_000 + 80_000;
        return JSON.stringify({ sessionPlans: [broken] });
      });

      const ctx = makeCtx([1], { targetWordsPerPlan: 1120 });
      ctx.input.budgetDeadlineMs = 1_000_000 + 100_000; // 20s restantes tras la llamada inicial

      let caught: unknown;
      try {
        await generateShardedSessionPlans(ctx);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(RepairBudgetExhaustedError);
      expect(caught).not.toBeInstanceOf(SessionDensityDeficiencyError);
      expect(isTransientCapacityError(caught)).toBe(true);
      expect((caught as Error).message).toContain('restan 20s');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('acepta verbos imperativos de Humanidades en hasExplicitPracticeTask y tolerancia editorial del 15% en ejemploResuelto solo cuando la sesión ya cumple volumen y estructura', async () => {
    const { hasExplicitPracticeTask } = await import(
      '@/lib/guide-engine/writers/writer-contract'
    );
    const { classifyDeficientFields } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );

    // Verbo real rechazado previamente en Pensamiento Filosófico y Humanidades II (S23)
    expect(
      hasExplicitPracticeTask(
        'Prepara un guion de tres minutos para defender tu propuesta sobre la equidad de género en los espacios recreativos. Incluye una tesis central y dos argumentos respaldados.'
      )
    ).toBe(true);
    expect(hasExplicitPracticeTask('Cuestiona los supuestos éticos del dilema comunitario.')).toBe(true);
    // Sigue rechazando enunciados puramente descriptivos sin consigna
    expect(hasExplicitPracticeTask('El presupuesto total del taller comunitario es de 2,500 pesos.')).toBe(false);

    const thresholdsV3 = densityThresholdsFor(1160, false, true, true);
    expect(thresholdsV3.minEjemploWords).toBe(220);

    // En contrato V3, ejemploResuelto tiene piso duro de 220 palabras (200w es rechazado)
    const ejemplo200 = `Planteamiento: ${words(40)}\nPaso 1: ${words(38)}\nPaso 2: ${words(38)}\nPaso 3: ${words(38)}\nPaso 4: Conclusión: ${words(36)}.`;
    const plan200 = goodPlan(2, {
      ejemploResuelto: ejemplo200,
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    expect(evaluateSessionPlanDensity(plan200, thresholdsV3).ok).toBe(false);
    expect(classifyDeficientFields(plan200, thresholdsV3)).toEqual(['ejemploResuelto']);

    // En modo legado V2 (requireAplicacionResuelta = false), 200 palabras con 4 pasos y cierre válido entra en el margen del 15% (>= 187w)
    const thresholdsLegacy = densityThresholdsFor(1160, false, true, false);
    expect(evaluateSessionPlanDensity(plan200, thresholdsLegacy).ok).toBe(true);
    expect(classifyDeficientFields(plan200, thresholdsLegacy)).toEqual([]);

    // 165 palabras (< 187w) sigue siendo rechazado incluso en modo legado
    const ejemplo165 = `Planteamiento: ${words(30)}\nPaso 1: ${words(30)}\nPaso 2: ${words(30)}\nPaso 3: ${words(30)}\nPaso 4: Conclusión: ${words(30)}.`;
    const planTooShort = goodPlan(2, {
      ejemploResuelto: ejemplo165,
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    expect(evaluateSessionPlanDensity(planTooShort, thresholdsLegacy).ok).toBe(false);
    expect(classifyDeficientFields(planTooShort, thresholdsLegacy)).toEqual(['ejemploResuelto']);
  });

  it('PR 4.7.1: una sesión v3 sin aplicacionResuelta dispara reparación con rangos v3 (300–360, 100–140) y falla cerrado si persiste ausente', async () => {
    const { SessionDensityDeficiencyError } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );
    const planWithoutApp = goodPlan(1, { aplicacionResuelta: undefined });
    const capturedPrompts: string[] = [];

    mockGenerate.mockImplementation(async (_sys: string, user: string) => {
      capturedPrompts.push(user);
      return JSON.stringify({ sessionPlans: [planWithoutApp] });
    });

    await expect(
      generateShardedSessionPlans(makeCtx([1], { targetWordsPerPlan: 1160 }))
    ).rejects.toBeInstanceOf(SessionDensityDeficiencyError);

    // Primera llamada + 2 rondas de reparación quirúrgica
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(2);
    const repairPrompt = capturedPrompts[1]!;
    expect(repairPrompt).toContain('"aplicacionResuelta"');
    expect(repairPrompt).toContain('300 a 360 palabras');
    expect(repairPrompt).toContain('100 a 140 palabras');
    expect(repairPrompt).not.toContain('345 a 435 palabras');
  });
});

describe('PR 4.7.4 — Alineación SSoT session-shard ↔ evaluateSessionSemanticQualityV3 y compactación', () => {
  beforeEach(() => {
    mockGenerate.mockReset();
  });

  it('acota sessionPlanWordTarget y minTotalWords a <= 1,400 sin rebajar ningún mínimo del contrato V3', () => {
    expect(sessionPlanWordTarget(20000, 8)).toBeLessThanOrEqual(1400);
    expect(sessionPlanWordTarget(20000, 8)).toBeGreaterThanOrEqual(1160);
    expect(sessionPlanWordTarget(4000, 4)).toBe(1160);

    const highBudgetThresholds = densityThresholdsFor(2500, false, true, true);
    expect(highBudgetThresholds.maxTotalWords).toBe(1400);
    expect(highBudgetThresholds.minTotalWords).toBeLessThanOrEqual(1400);
    expect(highBudgetThresholds.minTotalWords).toBeGreaterThanOrEqual(1151);
    expect(highBudgetThresholds.minContenidoWords).toBe(300);
    expect(highBudgetThresholds.minEjemploWords).toBe(220);
    expect(highBudgetThresholds.minAplicacionWords).toBe(45);
    expect(highBudgetThresholds.minAplicacionResueltaWords).toBe(100);
    expect(highBudgetThresholds.maxAplicacionResueltaWords).toBe(140);
  });

  it('refuerza en el prompt la aplicación técnica, el caso situado y la voz estudiantil sin relajar umbrales', () => {
    const { user } = buildSessionPackPrompts(makeCtx([1]), [1]);
    expect(user).toContain('una suma, resta o regla de tres aislada NO basta');
    expect(user).toContain('NO mapa conceptual');
    expect(user).toContain('portafolio de evidencias');
    expect(user).toContain('escala de datos comparable');
    expect(user).toContain('saltos lógicos');
    expect(user).toContain('resolución de caso o producto técnico verificable');
    expect(user).toContain('misma secuencia de cálculo');
    expect(user).toContain('Toda métrica debe tener unidad, instrumento y criterio de validez');
  });

  it('detecta sesión sobredimensionada (~1,430 palabras), genera prompt AJUSTAR/COMPACTAR (<= 1,400) y acepta compactación sin bajar mínimos', async () => {
    const {
      buildFieldRepairPrompts,
      classifyDeficientFields,
      mergeRepairedSessionFields,
    } = await import('@/lib/guide-engine/writers/session-shard');
    const { countSessionPlanWords } = await import('@/lib/guide-engine/content-budget');

    const thresholds = densityThresholdsFor(1160, false, true, true);
    // Inflamos contenido a ~540 palabras para llevar el total a ~1,440 (> 1,400)
    const oversized = goodPlan(10, {
      contenido: [para(180), para(180), para(180)].join('\n\n'),
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    const totalBefore = countSessionPlanWords(oversized);
    expect(totalBefore).toBeGreaterThan(1400);

    const report = evaluateSessionPlanDensity(oversized, thresholds);
    expect(report.ok).toBe(false);
    expect(report.deficits.join(' ')).toMatch(/máximo permitido 1400/);

    const fields = classifyDeficientFields(oversized, thresholds);
    expect(fields).toContain('contenido');

    const prompts = buildFieldRepairPrompts(
      makeCtx([10], { targetWordsPerPlan: 1200 }),
      [{ plan: oversized, report }],
      thresholds
    );
    expect(prompts.system).toMatch(/AJUSTAR, COMPACTAR/i);
    expect(prompts.system).not.toMatch(/EXPANDIR/i);
    expect(prompts.system).toContain('1400');
    expect(prompts.user).toMatch(/ACCIÓN OBLIGATORIA DE COMPACTACIÓN/);
    expect(prompts.user).toContain('1400');

    // Compactación que baja contenido por debajo del mínimo (250w < 300w) DEBE ser rechazada
    const illegalShrink = mergeRepairedSessionFields({
      prevPlan: oversized,
      rawPatch: {
        sessionNumber: 10,
        contenido: [para(80), para(80), para(80)].join('\n\n'),
      },
      fieldsToRepair: fields,
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(illegalShrink.updatedFields).toEqual([]);
    expect(illegalShrink.plan.contenido).toBe(oversized.contenido);

    // Compactación válida (330w >= 300w, total <= 1,400) DEBE ser aceptada
    const validCompactContenido = [para(110), para(110), para(110)].join('\n\n');
    const compacted = mergeRepairedSessionFields({
      prevPlan: oversized,
      rawPatch: {
        sessionNumber: 10,
        contenido: validCompactContenido,
      },
      fieldsToRepair: fields,
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(compacted.updatedFields).toContain('contenido');
    expect(countSessionPlanWords(compacted.plan)).toBeLessThanOrEqual(1400);
    expect(countSessionPlanWords(compacted.plan)).toBeGreaterThanOrEqual(1160);
    expect(evaluateSessionPlanDensity(compacted.plan, thresholds).ok).toBe(true);

    // Si la IA devuelve la sesión sobredimensionada, la compactación determinista
    // final la ajusta al máximo V3 sin bajar mínimos ni fallar en SessionShard.
    mockGenerate.mockResolvedValue(JSON.stringify({ sessionPlans: [oversized] }));
    const result = await generateShardedSessionPlans(makeCtx([10], { targetWordsPerPlan: 1200 }));
    const compactedPlan = result.plans[0]!;
    expect(countSessionPlanWords(compactedPlan)).toBeLessThanOrEqual(1400);
    expect(countSessionPlanWords(compactedPlan)).toBeGreaterThanOrEqual(1160);
    expect(evaluateSessionPlanDensity(compactedPlan, thresholds).ok).toBe(true);
  });

  it('compactPlanToV3Max reduce el exceso sin tocar aplicacionResuelta ni bajar m��nimos', async () => {
    const { compactPlanToV3Max } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );
    const { countSessionPlanWords } = await import('@/lib/guide-engine/content-budget');

    const thresholds = densityThresholdsFor(1160, false, true, true);
    const plan = goodPlan(13, {
      contenido: [para(180), para(180), para(180)].join('\n\n'),
    }) as unknown as Parameters<typeof compactPlanToV3Max>[0];
    const arBefore = JSON.stringify(plan.aplicacionResuelta);
    expect(countSessionPlanWords(plan)).toBeGreaterThan(1400);

    expect(compactPlanToV3Max(plan, 1400, 1160)).toBe(true);
    expect(countSessionPlanWords(plan)).toBeLessThanOrEqual(1400);
    expect(countSessionPlanWords(plan)).toBeGreaterThanOrEqual(1160);
    expect(JSON.stringify(plan.aplicacionResuelta)).toBe(arBefore);
    expect(evaluateSessionPlanDensity(plan, thresholds).ok).toBe(true);
  });

  it('detecta exceso por sintesisVisual y acepta su compactación sin bajar mínimos', async () => {
    const { classifyDeficientFields, mergeRepairedSessionFields } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );
    const { countSessionPlanWords } = await import('@/lib/guide-engine/content-budget');

    const thresholds = densityThresholdsFor(1160, false, true, true);
    const base = goodPlan(11);
    const oversizedVisual = {
      ...base.sintesisVisual,
      conceptoBreve: words(120),
      ejemploBreve: {
        planteamiento: words(80),
        pasos: [words(60), words(60), words(60)],
        conclusion: words(40),
      },
      mapaConceptual: {
        definicionClave: words(40),
        criterioDesarrollo: words(40),
        errorComun: words(40),
        correccionBreve: words(40),
      },
    };
    const plan = goodPlan(11, { sintesisVisual: oversizedVisual }) as unknown as Parameters<
      typeof evaluateSessionPlanDensity
    >[0];
    expect(countSessionPlanWords(plan)).toBeGreaterThan(1400);

    const fields = classifyDeficientFields(plan, thresholds);
    expect(fields).toContain('sintesisVisual');

    const merged = mergeRepairedSessionFields({
      prevPlan: plan,
      rawPatch: {
        sessionNumber: 11,
        sintesisVisual: base.sintesisVisual,
      },
      fieldsToRepair: fields,
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(merged.updatedFields).toContain('sintesisVisual');
    expect(countSessionPlanWords(merged.plan)).toBeLessThanOrEqual(1400);
    expect(countSessionPlanWords(merged.plan)).toBeGreaterThanOrEqual(1160);
  });

  it('detecta exceso por campo auxiliar (motivacion) y acepta su compactación', async () => {
    const { classifyDeficientFields, mergeRepairedSessionFields } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );
    const { countSessionPlanWords } = await import('@/lib/guide-engine/content-budget');

    const thresholds = densityThresholdsFor(1160, false, true, true);
    const base = goodPlan(12);
    const plan = goodPlan(12, { motivacion: words(260) }) as unknown as Parameters<
      typeof evaluateSessionPlanDensity
    >[0];
    expect(countSessionPlanWords(plan)).toBeGreaterThan(1400);

    const fields = classifyDeficientFields(plan, thresholds);
    expect(fields).toContain('motivacion');

    const merged = mergeRepairedSessionFields({
      prevPlan: plan,
      rawPatch: {
        sessionNumber: 12,
        motivacion: base.motivacion,
      },
      fieldsToRepair: fields,
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(merged.updatedFields).toContain('motivacion');
    expect(countSessionPlanWords(merged.plan)).toBeLessThanOrEqual(1400);
    expect(countSessionPlanWords(merged.plan)).toBeGreaterThanOrEqual(1160);
  });

  it('garantiza paridad de cierre entre WORKED_EXAMPLE_CLOSURE_RE y hasCompleteWorkedExampleClosure', async () => {
    const { hasCompleteWorkedExampleClosure } = await import(
      '@/lib/guide-engine/writers/writer-contract'
    );
    const { WORKED_EXAMPLE_CLOSURE_RE } = await import(
      '@/lib/editorial/semantic-quality-contract'
    );
    const {
      buildFieldRepairPrompts,
      classifyDeficientFields,
      mergeRepairedSessionFields,
    } = await import('@/lib/guide-engine/writers/session-shard');

    const weakClosureEjemplo =
      `Planteamiento: ${words(44)}\n` +
      `Paso 1: ${words(44)}\n` +
      `Paso 2: ${words(44)}\n` +
      `Paso 3: ${words(44)}\n` +
      `Paso 4: Por lo tanto se obtiene ${words(40)} x = 7.`;

    // Pasa hasCompleteWorkedExampleClosure pero NO cumple WORKED_EXAMPLE_CLOSURE_RE de compose
    expect(hasCompleteWorkedExampleClosure(weakClosureEjemplo)).toBe(true);
    expect(WORKED_EXAMPLE_CLOSURE_RE.test(weakClosureEjemplo)).toBe(false);

    const thresholds = densityThresholdsFor(1160, false, true, true);
    const planWeak = goodPlan(3, {
      ejemploResuelto: weakClosureEjemplo,
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];

    const report = evaluateSessionPlanDensity(planWeak, thresholds);
    expect(report.ok).toBe(false);
    expect(report.deficits.join(' ')).toMatch(/cierre explícito/i);
    expect(classifyDeficientFields(planWeak, thresholds)).toContain('ejemploResuelto');

    const prompts = buildFieldRepairPrompts(
      makeCtx([3], { targetWordsPerPlan: 1160 }),
      [{ plan: planWeak, report }],
      thresholds
    );
    expect(prompts.user).toContain('CORRECCIÓN DE CIERRE OBLIGATORIA');

    const repaired = mergeRepairedSessionFields({
      prevPlan: planWeak,
      rawPatch: {
        sessionNumber: 3,
        ejemploResuelto: (goodPlan(3) as Record<string, unknown>).ejemploResuelto,
      },
      fieldsToRepair: ['ejemploResuelto'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(repaired.updatedFields).toEqual(['ejemploResuelto']);
    expect(evaluateSessionPlanDensity(repaired.plan, thresholds).ok).toBe(true);
  });

  it('detecta un tercer ejercicio de practica fuera de 45–75 palabras y acepta la reparación a 2 ejercicios válidos', async () => {
    const { classifyDeficientFields, mergeRepairedSessionFields } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );

    const thresholds = densityThresholdsFor(1160, false, true, true);
    const validPracticas = (goodPlan(4) as { practica: unknown[] }).practica;
    const planWithThirdBad = goodPlan(4, {
      practica: [
        ...validPracticas,
        {
          enunciado: `${words(15)} Calcula el valor.`,
          pista: 'Usa la tabla.',
          solucion: ['Paso 1: a', 'Paso 2: b', 'Respuesta final: c'],
        },
      ],
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];

    const report = evaluateSessionPlanDensity(planWithThirdBad, thresholds);
    expect(report.ok).toBe(false);
    expect(report.deficits.join(' ')).toMatch(/practica\[2\]\.enunciado/);
    expect(classifyDeficientFields(planWithThirdBad, thresholds)).toContain('practica');

    const merged = mergeRepairedSessionFields({
      prevPlan: planWithThirdBad,
      rawPatch: {
        sessionNumber: 4,
        practica: validPracticas,
      },
      fieldsToRepair: ['practica'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(merged.updatedFields).toEqual(['practica']);
    expect(merged.plan.practica).toHaveLength(2);
    expect(evaluateSessionPlanDensity(merged.plan, thresholds).ok).toBe(true);
  });

  it('detecta clichés de aplicacion (EMPTY_APPLICATION_CLICHE_RE) y frases genéricas (findGenericContent) y acepta su reparación', async () => {
    const { classifyDeficientFields, mergeRepairedSessionFields } = await import(
      '@/lib/guide-engine/writers/session-shard'
    );

    const thresholds = densityThresholdsFor(1160, false, true, true);

    // 1) Cliché en aplicacion con longitud >= 45 palabras
    const planCliche = goodPlan(5, {
      aplicacion: `Reflexiona con tus compañeros sobre el impacto comunitario ${words(48)}.`,
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    const clicheReport = evaluateSessionPlanDensity(planCliche, thresholds);
    expect(clicheReport.ok).toBe(false);
    expect(clicheReport.deficits.join(' ')).toMatch(/consigna genérica/i);
    expect(classifyDeficientFields(planCliche, thresholds)).toContain('aplicacion');

    const mergedCliche = mergeRepairedSessionFields({
      prevPlan: planCliche,
      rawPatch: {
        sessionNumber: 5,
        aplicacion: (goodPlan(5) as Record<string, unknown>).aplicacion,
      },
      fieldsToRepair: ['aplicacion'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(mergedCliche.updatedFields).toEqual(['aplicacion']);
    expect(evaluateSessionPlanDensity(mergedCliche.plan, thresholds).ok).toBe(true);

    // 2) Frase genérica en campo auxiliar (motivacion)
    const planGeneric = goodPlan(6, {
      motivacion: `Imagina que en tu comunidad existe un problema real que puede resolverse con lo que vas a aprender hoy. ${words(40)}.`,
    }) as unknown as Parameters<typeof evaluateSessionPlanDensity>[0];
    const genericReport = evaluateSessionPlanDensity(planGeneric, thresholds);
    expect(genericReport.ok).toBe(false);
    expect(genericReport.deficits.join(' ')).toMatch(/contenido genérico detectado/i);
    expect(classifyDeficientFields(planGeneric, thresholds)).toContain('motivacion');

    const mergedGeneric = mergeRepairedSessionFields({
      prevPlan: planGeneric,
      rawPatch: {
        sessionNumber: 6,
        motivacion: (goodPlan(6) as Record<string, unknown>).motivacion,
      },
      fieldsToRepair: ['motivacion'],
      thresholds,
      fallbackContext: { uacName: 'Asignatura de prueba' },
    });
    expect(mergedGeneric.updatedFields).toEqual(['motivacion']);
    expect(evaluateSessionPlanDensity(mergedGeneric.plan, thresholds).ok).toBe(true);
  });
});
