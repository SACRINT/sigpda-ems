import { describe, expect, it } from 'vitest';
import {
  SessionFinalizationDeficitError,
  finalizeSessionPlans,
} from '@/lib/guide-engine/session-plan-finalizer';
import { countSessionPlanWords } from '@/lib/guide-engine/content-budget';
import {
  hasDanglingEnding,
  repairDanglingEnding,
} from '@/lib/editorial/pedagogical-text-fitter';
import { validateAplicacionResueltaContract } from '@/lib/editorial/student-content-model';
import type { WriterOutput } from '@/lib/guide-engine/writers/writer-contract';
import type { SessionPlan } from '@/types/work-textbook';

function makePlan(): SessionPlan {
  return {
    sessionNumber: 13,
    objetivo: 'Analizar costos fijos y variables de un espacio recreativo de la comunidad.',
    motivacion: 'En tu comunidad existen costos que no cambian y otros que dependen del uso.',
    saberesPrevios: 'Reconoces la diferencia entre una cantidad fija y una cantidad variable.',
    contenido:
      'Una igualdad algebraica permite modelar el costo total de un servicio cuando existe un cargo fijo y un cargo variable por unidad utilizada. El planteamiento correcto separa ambos componentes antes de despejar la incógnita.',
    ejemploResuelto:
      'Un comité paga 500 pesos de envío y 1200 pesos por cada juego de barras. Si el presupuesto es de 12500 pesos, la ecuación es 1200x + 500 = 12500. Al despejar se obtiene x = 10. La respuesta se verifica sustituyendo el valor en la ecuación original.',
    practica: [],
    aplicacion:
      'Identifica un costo fijo y un costo variable en un espacio deportivo cercano y modela el gasto total.',
    autoevaluacion: ['¿Distingo un costo fijo de un costo variable?'],
    recursos: [{ titulo: 'Calculadora', url: 'https://example.com', tipo: 'web' }],
    productoIntegrador: 'Agrega el modelo de costos a tu bitácora del proyecto.',
  };
}

function makeOutput(plan: SessionPlan): WriterOutput {
  const words = countSessionPlanWords(plan);
  return {
    type: 'foundation',
    section: { sessionPlans: [plan], wordCount: words },
    wordCount: words,
    tokensUsed: 0,
    qualityScore: 80,
    warnings: [],
  } as unknown as WriterOutput;
}

describe('finalizeSessionPlans', () => {
  it('repara colas truncadas sin fabricar práctica sintética y reporta sessionsWithoutPractice (anti-fallback v3)', () => {
    const plan = makePlan();
    plan.contenido = 'La explicación termina en una preposición de';
    plan.aplicacion = 'Aplica el modelo en tu comunidad con';
    const output = makeOutput(plan);
    const before = output.wordCount;

    const missionBudgets = {
      foundation: {
        targetWords: { min: 100, ideal: 120, max: 140 },
        targetPages: { min: 1, ideal: 1, max: 1 },
        sessionsCount: 1,
      },
      lab: {
        targetWords: { min: 100, ideal: 120, max: 140 },
        targetPages: { min: 1, ideal: 1, max: 1 },
        sessionsCount: 1,
      },
      project: {
        targetWords: { min: 100, ideal: 120, max: 140 },
        targetPages: { min: 1, ideal: 1, max: 1 },
        sessionsCount: 1,
      },
      evaluation: {
        targetWords: { min: 100, ideal: 120, max: 140 },
        targetPages: { min: 1, ideal: 1, max: 1 },
        sessionsCount: 1,
      },
    };

    const result = finalizeSessionPlans({
      writerOutputs: [output],
      missionBudgets,
      subsystem: 'bge',
    });

    expect(result.repairedFields).toBeGreaterThan(0);
    expect(result.addedPractices).toBe(0);
    expect(result.sessionsWithoutPractice).toEqual([13]);
    expect(plan.practica).toHaveLength(0);
    expect(hasDanglingEnding(plan.contenido)).toBe(false);
    expect(hasDanglingEnding(plan.aplicacion)).toBe(false);
    expect(output.wordCount).toBe(countSessionPlanWords(plan));
    expect(output.wordCount).toBeLessThanOrEqual(before + 80);

    expect(() =>
      finalizeSessionPlans({
        writerOutputs: [output],
        missionBudgets,
        subsystem: 'bge',
        failOnMissingPractice: true,
      })
    ).toThrow(SessionFinalizationDeficitError);
  });

  const makeMissionBudgets = (min = 100) => ({
    foundation: {
      targetWords: { min, ideal: min + 40, max: min + 100 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    },
    lab: {
      targetWords: { min, ideal: min + 40, max: min + 100 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    },
    project: {
      targetWords: { min, ideal: min + 40, max: min + 100 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    },
    evaluation: {
      targetWords: { min, ideal: min + 40, max: min + 100 },
      targetPages: { min: 1, ideal: 1, max: 1 },
      sessionsCount: 1,
    },
  });

  const makeV3Plan = (
    aplicacionResuelta: NonNullable<SessionPlan['aplicacionResuelta']>,
    overrides: Partial<SessionPlan> = {}
  ): SessionPlan => ({
    ...makePlan(),
    sessionNumber: 5,
    motivacion:
      'En tu comunidad existen costos fijos y costos variables dentro del presupuesto mensual del taller escolar.',
    contractVersion: 'v3',
    practica: [
      {
        enunciado:
          'Calcula el consumo mensual de electricidad en un taller escolar con tarifa base fija de 180 pesos y costo variable de 3 pesos por kilowatt-hora cuando registra 95 kilowatts.',
        pista: 'Multiplica el consumo medido por la tarifa unitaria antes de sumar el cargo fijo.',
      },
      {
        enunciado:
          'Compara dos propuestas de iluminación para un patio escolar usando tablas de costo anual, vida útil de luminarias y consumo energético semanal para justificar la opción más eficiente.',
        pista: 'Calcula el gasto acumulado durante doce meses considerando compra inicial y consumo.',
      },
    ],
    aplicacionResuelta,
    ...overrides,
  });

  it('conserva aplicacionResuelta válida de ~101 palabras si repairDanglingEnding la bajaría de 100 palabras', () => {
    const originalAr: NonNullable<SessionPlan['aplicacionResuelta']> = {
      planteamiento:
        'Un laboratorio comunitario de reciclaje en Atlixco mide envases recolectados durante cuatro jornadas consecutivas sumando ciento veintiocho kilogramos totales escolares.',
      pasos: [
        'Divide ciento veintiocho kilogramos entre cuatro jornadas para obtener treinta y dos kilogramos diarios en promedio.',
        'Resta cuatro kilogramos de residuos en inspección obteniendo veintiocho kilogramos limpios útiles por cada jornada.',
        'Multiplica veintiocho kilogramos diarios por seis semanas estimando ciento treinta y ocho más treinta kilogramos prensados.',
      ],
      resultado:
        'El taller procesará ciento sesenta y ocho kilogramos útiles manteniendo reserva libre estable. Los resultados finales de.',
      verificacion:
        'Comprueba multiplicando treinta y dos menos cuatro por seis semanas y confirma ciento sesenta y ocho kilogramos totales.',
    };
    const arWords = [
      originalAr.planteamiento,
      ...originalAr.pasos,
      originalAr.resultado,
      originalAr.verificacion,
    ]
      .join(' ')
      .trim()
      .split(/\s+/).length;
    expect(arWords).toBeGreaterThanOrEqual(100);
    expect(arWords).toBeLessThanOrEqual(103);

    const plan = makeV3Plan(originalAr);
    expect(validateAplicacionResueltaContract(plan)).toEqual([]);
    expect(hasDanglingEnding(originalAr.resultado)).toBe(true);

    const output = makeOutput(plan);
    const result = finalizeSessionPlans({
      writerOutputs: [output],
      missionBudgets: makeMissionBudgets(100),
      subsystem: 'bge',
      blockTargetMinWords: 100,
      failOnDeficit: true,
      failOnMissingPractice: true,
      failOnMissingAplicacionResuelta: true,
      requireAplicacionResuelta: true,
    });

    expect(result.sessionsWithoutAplicacionResuelta).toEqual([]);
    expect(result.repairedFields).toBe(0);
    expect(plan.aplicacionResuelta).toEqual(originalAr);
    expect(validateAplicacionResueltaContract(plan)).toEqual([]);
  });

  it('rechaza el repair de pasos que dejaría el paso recortado bajo <10 palabras y el total <100 palabras conservando el original', () => {
    const arStepAndTotalDropRisk: NonNullable<SessionPlan['aplicacionResuelta']> = {
      planteamiento:
        'Una cooperativa en Zacatlán contabiliza cuadernos en tres talleres sumando noventa y seis piezas para cuatro grupos escolares.',
      pasos: [
        'Agrupa todos los noventa y seis cuadernos escolares en lotes iguales; anota el conteo total de.',
        'Descuenta exactamente dos piezas dañadas en almacén general y confirma veintidós ejemplares utilizables por cada aula escolar asignada.',
        'Suma ochenta y ocho cuadernos entregados más ocho reservas en dirección para cuadrar noventa y seis piezas finales.',
      ],
      resultado:
        'Cada grupo recibe veintidós cuadernos completos conservando ocho unidades de respaldo en coordinación académica institucional.',
      verificacion:
        'Multiplica cuatro grupos por veintidós cuadernos escolares y suma ocho reservas confirmando noventa y seis piezas.',
    };
    const dropWords = [
      arStepAndTotalDropRisk.planteamiento,
      ...arStepAndTotalDropRisk.pasos,
      arStepAndTotalDropRisk.resultado,
      arStepAndTotalDropRisk.verificacion,
    ]
      .join(' ')
      .trim()
      .split(/\s+/).length;
    expect(dropWords).toBeGreaterThanOrEqual(100);
    expect(dropWords).toBeLessThanOrEqual(104);
    expect(validateAplicacionResueltaContract(makeV3Plan(arStepAndTotalDropRisk))).toEqual([]);
    expect(hasDanglingEnding(arStepAndTotalDropRisk.pasos[0])).toBe(true);

    const plan = makeV3Plan({
      ...arStepAndTotalDropRisk,
      pasos: [...arStepAndTotalDropRisk.pasos],
    });
    const res = finalizeSessionPlans({
      writerOutputs: [makeOutput(plan)],
      missionBudgets: makeMissionBudgets(100),
      subsystem: 'bge',
      blockTargetMinWords: 100,
      failOnDeficit: true,
      failOnMissingPractice: true,
      failOnMissingAplicacionResuelta: true,
      requireAplicacionResuelta: true,
    });

    expect(res.repairedFields).toBe(0);
    expect(res.sessionsWithoutAplicacionResuelta).toEqual([]);
    expect(plan.aplicacionResuelta?.pasos[0]).toBe(arStepAndTotalDropRisk.pasos[0]);
    expect(validateAplicacionResueltaContract(plan)).toEqual([]);
  });

  it('sigue fallando con failOnMissingAplicacionResuelta si AR es inválida (<100w) y reporta motivo real sin déficit 0', () => {
    const invalidShortAr: NonNullable<SessionPlan['aplicacionResuelta']> = {
      planteamiento: 'Un equipo escolar mide temperaturas ambientales del patio durante tres tardes consecutivas con termómetro digital.',
      pasos: [
        'Registra veinte grados centígrados el lunes a mediodía.',
        'Registra veinticuatro grados el martes al mediodía.',
        'Calcula el promedio sumando las tres lecturas registradas.',
      ],
      resultado: 'El promedio resulta veintidós grados centígrados en esa jornada.',
      verificacion: 'Comprueba dividiendo la suma total entre los tres días medidos.',
    };
    const plan = makeV3Plan(invalidShortAr);
    expect(validateAplicacionResueltaContract(plan).length).toBeGreaterThan(0);

    let thrown: unknown;
    try {
      finalizeSessionPlans({
        writerOutputs: [makeOutput(plan)],
        missionBudgets: makeMissionBudgets(100),
        subsystem: 'bge',
        blockTargetMinWords: 100,
        failOnDeficit: true,
        failOnMissingPractice: true,
        failOnMissingAplicacionResuelta: true,
        requireAplicacionResuelta: true,
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SessionFinalizationDeficitError);
    const err = thrown as SessionFinalizationDeficitError;
    expect(err.sessionsWithoutAplicacionResuelta).toEqual([5]);
    expect(err.message).toContain('Sesiones v3 sin aplicacionResuelta válida: 5.');
    expect(err.message).not.toContain('por debajo del mínimo');
    expect(err.message).not.toContain('déficit: 0');

    // Caso separado: cuando SÍ hay déficit de palabras sí conserva "por debajo del mínimo"
    const underMinErr = new SessionFinalizationDeficitError({
      totalWords: 18000,
      targetMinWords: 20250,
      underTargetMissions: ['lab'],
      sessionsWithoutPractice: [],
      sessionsWithoutAplicacionResuelta: [],
    });
    expect(underMinErr.message).toContain('Bloque por debajo del mínimo');
    expect(underMinErr.message).toContain('déficit: 2250');
  });

  it('no rompe una aplicacionResuelta válida al reparar otro campo del mismo plan (p. ej. ejemploResuelto)', () => {
    const validAr: NonNullable<SessionPlan['aplicacionResuelta']> = {
      planteamiento:
        'Una biblioteca rural comunitaria en Cholula cataloga libros digitales descargados en tabletas escolares midiendo megabytes ocupados por seis colecciones temáticas para repartir capacidad equitativa de memoria interna entre equipos.',
      pasos: [
        'Suma ciento ochenta megabytes de historia más doscientos cuarenta megabytes de ciencias obteniendo cuatrocientos veinte megabytes por tableta.',
        'Divide los cuatrocientos veinte megabytes ocupados entre siete carpetas temáticas verificando sesenta megabytes promedio en cada colección instalada.',
        'Resta cuatrocientos veinte megabytes a los seiscientos disponibles confirmando ciento ochenta megabytes libres para nuevas descargas seguras.',
      ],
      resultado:
        'Cada tableta conserva ciento ochenta megabytes libres evitando saturación de memoria durante las consultas estudiantiles.',
      verificacion:
        'Verifica sumando cuatrocientos veinte más ciento ochenta megabytes recuperando exactamente los seiscientos megabytes totales disponibles.',
    };

    // Prefijo que comparte tokens >=4 con validAr (>=0.5 Jaccard sin la cola), seguido de una oración
    // colgada larga con vocabulario completamente distinto que mantiene el Jaccard inicial <0.5.
    const ejemploConCola = [
      'Paso 1: En Cholula cataloga libros digitales descargados en tabletas escolares midiendo megabytes ocupados por seis colecciones temáticas.',
      'Paso 2: Suma ciento ochenta megabytes de historia más doscientos cuarenta megabytes de ciencias obteniendo cuatrocientos veinte megabytes por tableta.',
      'Paso 3: Divide los cuatrocientos veinte megabytes ocupados entre siete carpetas temáticas verificando sesenta megabytes promedio en cada colección instalada.',
      'Paso 4: Resta cuatrocientos veinte megabytes a los seiscientos disponibles confirmando ciento ochenta megabytes libres evitando saturación durante consultas estudiantiles y verifica recuperando seiscientos totales.',
      'Paso complementario sobre arquitectura hidráulica fotovoltaica termómetro anemómetro barómetro precipitación pluvial geología minerales estratigrafía sedimentos biología celulares fotosíntesis mitocondrias neuronas sinapsis moléculas polímeros catalizadores reactivos titulación cromatografía espectroscopía difracción resonancia óptica refracción acústica ultrasonido gravimetría topografía georreferenciación teodolito altimetría nivelación hidrología cuencas acuíferos turbinas generadores transformadores subestaciones amperímetros osciloscopios soldadura calibración metrología mecánica termodinámica entropía cinemática dinámica vectores matrices determinantes integrales derivadas polinomios trigonometría elipses hipérbolas parábolas criptografía algoritmos compiladores depuración contenedores microservicios enrutadores cortafuegos latencia ancho banda fibra láser de.',
    ].join(' ');

    const plan = makeV3Plan(validAr, { ejemploResuelto: ejemploConCola });
    expect(validateAplicacionResueltaContract(plan)).toEqual([]);
    expect(hasDanglingEnding(ejemploConCola)).toBe(true);

    // Verificar directamente que recortar esa oración colgada habría roto AR por Jaccard >= 0.5
    const trimmedEjemplo = ejemploConCola.replace(/\s+Paso complementario[\s\S]*$/, '');
    const hypotheticalIssues = validateAplicacionResueltaContract({
      ejemploResuelto: trimmedEjemplo,
      aplicacionResuelta: validAr,
    });
    expect(hypotheticalIssues.length).toBeGreaterThan(0);

    const result = finalizeSessionPlans({
      writerOutputs: [makeOutput(plan)],
      missionBudgets: makeMissionBudgets(100),
      subsystem: 'bge',
      blockTargetMinWords: 100,
      failOnDeficit: true,
      failOnMissingPractice: true,
      failOnMissingAplicacionResuelta: true,
      requireAplicacionResuelta: true,
    });

    expect(result.sessionsWithoutAplicacionResuelta).toEqual([]);
    expect(validateAplicacionResueltaContract(plan)).toEqual([]);
    expect(plan.aplicacionResuelta).toEqual(validAr);
    expect(plan.ejemploResuelto).toBe(ejemploConCola);
  });

  it('no recorta aplicacion ni productoIntegrador por debajo de su mínimo al reparar colas colgantes', () => {
    const words = (n: number) => Array.from({ length: n }, () => 'palabra').join(' ');
    const wc = (value: string) => value.trim().split(/\s+/).filter(Boolean).length;
    const plan = makePlan();
    const aplicacion = `${words(40)} Calcula el total de la`;
    const producto = `${words(35)} Presenta el producto de la`;
    expect(wc(aplicacion)).toBe(45);
    expect(wc(producto)).toBe(40);
    expect(hasDanglingEnding(aplicacion)).toBe(true);
    expect(hasDanglingEnding(producto)).toBe(true);
    expect(wc(repairDanglingEnding(aplicacion, true))).toBeLessThan(45);
    expect(wc(repairDanglingEnding(producto, true))).toBeLessThan(40);
    plan.aplicacion = aplicacion;
    plan.productoIntegrador = producto;

    finalizeSessionPlans({
      writerOutputs: [makeOutput(plan)],
      missionBudgets: makeMissionBudgets(100),
      subsystem: 'bge',
    });

    expect(plan.aplicacion).toBe(aplicacion);
    expect(plan.productoIntegrador).toBe(producto);
    expect(wc(plan.aplicacion)).toBeGreaterThanOrEqual(45);
    expect(wc(plan.productoIntegrador)).toBeGreaterThanOrEqual(40);
  });

  it('no recorta practica[].enunciado por debajo de 45 palabras al reparar una cola colgante', () => {
    const words = (n: number) => Array.from({ length: n }, () => 'palabra').join(' ');
    const wc = (value: string) => value.trim().split(/\s+/).filter(Boolean).length;
    const plan = makePlan();
    plan.contractVersion = 'v3';
    const enunciado = `${words(40)} Calcula el total de la`;
    expect(wc(enunciado)).toBe(45);
    expect(hasDanglingEnding(enunciado)).toBe(true);
    const repaired = repairDanglingEnding(enunciado, true);
    expect(wc(repaired)).toBeLessThan(45);

    plan.practica = [
      { enunciado, pista: 'Usa la tabla de datos.' },
      { enunciado: `${words(40)} Determina el resultado de la`, pista: 'Revisa los datos.' },
    ];

    finalizeSessionPlans({
      writerOutputs: [makeOutput(plan)],
      missionBudgets: makeMissionBudgets(100),
      subsystem: 'bge',
    });

    expect(plan.practica[0].enunciado).toBe(enunciado);
    expect(wc(plan.practica[0].enunciado)).toBeGreaterThanOrEqual(45);
  });
});
