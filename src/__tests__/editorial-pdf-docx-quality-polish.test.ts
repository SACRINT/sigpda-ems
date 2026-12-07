import { describe, it, expect, vi } from 'vitest';
import JSZip from 'jszip';
import { PDFParse } from 'pdf-parse';
import {
  resolveDigitalToolsForMission,
  resolveMultipleDigitalToolsForMission,
} from '@/lib/visual-engine/digital-tools-registry';
import {
  dedupeMiddleDotSegments,
  repairExtraPedagogicalArtifacts,
  truncateAtWordBoundary,
} from '@/lib/editorial/text-normalization';
import { buildCombinedExtraDocx } from '@/lib/docx-helpers';
import { trimAtCleanBoundary } from '@/lib/planning/workbook-sequence-sync';
import { compileStudentChapter } from '@/lib/editorial/typst-compiler';
import { renderStudentChapterToDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { StudentChapterSchema, type StudentChapter } from '@/lib/editorial/student-content-model';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function buildSampleChapter(opts?: { duplicateObjective?: boolean }): StudentChapter {
  const sameText =
    'Identificas el concepto de unidad y la estructura de los números racionales como fracciones en situaciones de tu entorno escolar.';
  const objText = opts?.duplicateObjective === false
    ? 'Comprender cómo representar particiones equitativas con fracciones equivalentes.'
    : sameText;

  return StudentChapterSchema.parse({
    uac: 'Pensamiento Matemático I. Pensamiento aritmético',
    bloque: 'Bloques 1, 2, 3',
    semestre: 1,
    plantel: 'Héroes de la Patria',
    cct: '21EBH0200X',
    zonaEscolar: 'Zona Escolar 004',
    cicloEscolar: '2026-2027',
    contractVersion: 'v3',
    sesiones: [
      {
        numero: 1,
        titulo: `Sesión 1: ${sameText}`,
        objetivo: objText,
        saberesPrevios: 'Recuerdas cómo dividir una unidad entera en partes iguales.',
        motivacion: 'En tu comunidad escolar comparas porciones de alimentos y bebidas.',
        contenido: [
          {
            tipo: 'parrafo',
            texto: 'Una fracción a/b representa b partes iguales de la unidad de las cuales se toman a partes.',
          },
        ],
        ejemploResuelto: {
          enunciado: 'Simplifica la fracción 6/8 paso a paso.',
          pasos: ['Divide numerador y denominador entre 2.', 'Obtienes la fracción equivalente 3/4.'],
        },
        practica: [
          {
            enunciado: 'Representa 3/4 en una recta numérica entre 0 y 1.',
            pista: 'Divide el segmento unitario en 4 partes iguales.',
          },
          {
            enunciado: 'Encuentra dos fracciones equivalentes a 2/5 multiplicando numerador y denominador.',
            pista: 'Multiplica arriba y abajo por el mismo entero positivo.',
          },
        ],
        aplicacionResuelta: {
          planteamiento: 'De 24 estudiantes en el salón, 18 asisten al taller deportivo. ¿Qué fracción representa?',
          pasos: [
            'Planteas la razón inicial 18/24 con el total del grupo como denominador.',
            'Calculas el máximo común divisor de 18 y 24, que es 6.',
            'Divides numerador y denominador entre 6 para obtener la fracción irreducible 3/4.',
          ],
          resultado: '3/4 del grupo participa en actividades recreativas.',
          verificacion: '3 × 6 = 18 y 4 × 6 = 24, por lo que 3/4 = 18/24.',
        },
        aplicacion: 'Registra en tu cuaderno 3 fracciones observables en tu plantel.',
        autoevaluacion: [
          '¿Identifico numerador y denominador correctamente?',
          '¿Puedo simplificar una fracción hasta su forma irreducible?',
        ],
        recursos: [
          {
            titulo: 'Fracciones en Khan Academy',
            url: 'https://es.khanacademy.org/math/arithmetic/fraction-arithmetic',
            tipo: 'web',
          },
        ],
        sidenote: 'Fracción: cociente indicado a/b con b distinto de cero.',
      },
    ],
  });
}

describe('Editorial PDF & DOCX Quality Polish (PR #11)', () => {
  it('1. Bloquea herramientas ajenas (MolView, Tinkercad, Scratch, LibreCAD, Stellarium) en Pensamiento Matemático I', () => {
    const fracTool = resolveDigitalToolsForMission(
      'Pensamiento Matemático I. Pensamiento aritmético',
      'Identificas el concepto de unidad y la estructura de los números racionales como fracciones',
      'Estructura de fracciones equivalentes y partición equitativa'
    );
    expect(fracTool).not.toBeNull();
    expect(['geogebra', 'desmos']).toContain(fracTool?.id);

    const sqrtTool = resolveDigitalToolsForMission(
      'Pensamiento Matemático I. Pensamiento aritmético',
      'Comprendes la definición de raíz cuadrada y sus componentes',
      'Componentes de la raíz cuadrada y operaciones inversas con potencias'
    );
    expect(sqrtTool).not.toBeNull();
    expect(['geogebra', 'desmos']).toContain(sqrtTool?.id);

    const logicTools = resolveMultipleDigitalToolsForMission(
      'Pensamiento Matemático I. Pensamiento aritmético',
      'Proposiciones condicionales y lógica matemática con variables',
      'Análisis de tablas de verdad, circuito lógico y componentes de argumentos',
      5
    );
    const ids = logicTools.map((t) => t.id);
    expect(ids).not.toContain('molview');
    expect(ids).not.toContain('tinkercad');
    expect(ids).not.toContain('scratch');
    expect(ids).not.toContain('librecad');
    expect(ids).not.toContain('stellarium');

    // Las materias legítimas siguen recibiendo sus herramientas propias
    expect(resolveDigitalToolsForMission('Química I', 'Estructura molecular y enlaces covalentes')?.id).toBe('molview');
    expect(resolveDigitalToolsForMission('Cultura Digital I', 'Algoritmos, lógica y condicionales por bloques')?.id).toBe('scratch');
    expect(resolveDigitalToolsForMission('Electrónica Básica', 'Circuito eléctrico con LED y componentes Arduino')?.id).toBe('tinkercad');
  });

  it('2. Deduplica saberes repetidos con separador · en texto y tablas Markdown de listas de cotejo', () => {
    const raw =
      'Demuestra: Construcción de tablas de verdad para evaluar argumentos. · Construcción de tablas de verdad para evaluar argumentos. · Construcción de tablas de verdad para evaluar argumentos.';
    expect(dedupeMiddleDotSegments(raw)).toBe(
      'Demuestra: Construcción de tablas de verdad para evaluar argumentos.'
    );

    const mixed =
      'Demuestra: Lógica proposicional. · Lógica proposicional. · Operaciones con enteros.';
    expect(dedupeMiddleDotSegments(mixed)).toBe(
      'Demuestra: Lógica proposicional. · Operaciones con enteros.'
    );

    const markdownChecklist = [
      '| Categoría | Indicador / Criterio de Verificación | Cumple (Sí/No) |',
      '|---|---|---|',
      `| Saberes | ${raw} | [ ] Sí  [ ] No |`,
    ].join('\n');
    const repaired = repairExtraPedagogicalArtifacts(markdownChecklist, { type: 'checklist' });
    expect(repaired.match(/Construcción de tablas de verdad/g)?.length).toBe(1);
  });

  it('3. Encabezados DOCX combinados nunca se cortan a media palabra ni dejan paréntesis abiertos y reparan saberes duplicados', async () => {
    expect(truncateAtWordBoundary('PLAN DE CLASE (50 min) · 72 documentos (todos los bloques)', 68)).toBe(
      'PLAN DE CLASE (50 min) · 72 documentos (todos los bloques)'
    );
    expect(truncateAtWordBoundary('PLAN DE CLASE (50 min) · 72 documentos (todos los bloques)', 45)).toBe(
      'PLAN DE CLASE (50 min) · 72 documentos…'
    );
    expect(truncateAtWordBoundary('Instrumentos de Evaluación · Compilado Semestral · Pensamiento Matemático I', 50)).toBe(
      'Instrumentos de Evaluación · Compilado Semestral…'
    );

    const buf = await buildCombinedExtraDocx(
      [
        {
          type: 'checklist',
          title: 'Lista de Cotejo Formativa · Bloque 1',
          content_text: [
            '# LISTA DE COTEJO · BLOQUE 1',
            '| Categoría | Indicador | Cumple |',
            '|---|---|---|',
            '| Saberes | Demuestra: Pensamiento crítico. · Pensamiento crítico. · Pensamiento crítico. | [ ] Sí [ ] No |',
          ].join('\n'),
        },
        {
          type: 'rubric',
          title: 'Rúbrica Analítica · Bloque 1',
          content_text: '# RÚBRICA · BLOQUE 1\nEvaluación formativa.',
        },
      ],
      undefined,
      'Instrumentos de Evaluación · Compilado Semestral · Pensamiento Matemático I'
    );

    const zip = await JSZip.loadAsync(buf);
    const headerXml = (await zip.file('word/header1.xml')?.async('string')) || '';
    const docXml = (await zip.file('word/document.xml')?.async('string')) || '';
    const headerText = headerXml.replace(/<[^>]+>/g, '');
    const docText = docXml.replace(/<[^>]+>/g, '');

    expect(headerText).not.toContain('Semest|');
    expect(headerText).not.toMatch(/Semest$/);
    expect(headerText).toContain('Compilado Semestral');
    expect(docText.match(/Pensamiento crítico/g)?.length).toBe(1);
  });

  it('4. trimAtCleanBoundary evita cortar dentro de citas con comillas desbalanceadas (corte e input impar)', () => {
    const sample =
      "Planteamiento: Analizas dos proposiciones críticas sobre riesgos en tu entorno escolar y social: p = 'La falta de espacios recreativos incrementa el consumo de alcohol' y q = 'El consumo de alcohol mejora el rendimiento académico'.";
    // Caso A: corte exacto que cae dentro de la segunda cita (slice 0..176 tiene 3 comillas -> impar)
    expect((sample.slice(0, 176).match(/'/g) || []).length % 2).toBe(1);
    const trimmedCut = trimAtCleanBoundary(sample, 176);
    expect((trimmedCut.match(/'/g) || []).length % 2).toBe(0);
    expect(trimmedCut).not.toMatch(/'El$/i);
    expect(trimmedCut).toContain("p = 'La falta de espacios recreativos incrementa el consumo de alcohol'");

    // Caso B: input YA impar/malformado tanto con corte como por debajo de maxLen
    const alreadyOddInput =
      "Analizas p = 'La falta de espacios recreativos' y q = 'El consumo de alcohol mejora el";
    expect((alreadyOddInput.match(/'/g) || []).length % 2).toBe(1);
    const trimmedOdd = trimAtCleanBoundary(alreadyOddInput, 200);
    expect((trimmedOdd.match(/'/g) || []).length % 2).toBe(0);
    expect(trimmedOdd).toBe("Analizas p = 'La falta de espacios recreativos'");
  });

  it('5. PDF (Typst 0.15.1) y DOCX eliminan prefijo redundante Sesión N: y duplicación título=objetivo en el Mapa de Sesiones', async () => {
    const chapter = buildSampleChapter({ duplicateObjective: true });

    // DOCX V2
    const docxBuf = await renderStudentChapterToDocx(chapter);
    const zip = await JSZip.loadAsync(docxBuf);
    const docXml = (await zip.file('word/document.xml')?.async('string')) || '';
    const docText = docXml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
    // En el Mapa de Sesiones + Encabezado + Objetivo, la frase aparece 1 vez en Mapa, 1 en Banner, 1 en Objetivo (= 3, NO 4)
    const docxHits = docText.match(/Identificas el concepto de unidad y la estructura de los números racionales/g) || [];
    expect(docxHits.length).toBe(3);
    expect(docText).not.toContain('Sesión 1: Identificas el concepto de unidad');

    // PDF Typst 0.15.1 real
    const pdfRes = await compileStudentChapter(chapter, { verifyRenderedQueries: true });
    expect(pdfRes.success).toBe(true);
    expect(pdfRes.countsSource).toBe('typst_query');
    expect(pdfRes.renderedAplicacionResueltaCount).toBe(1);
    const parser = new PDFParse({ data: pdfRes.pdfBuffer! });
    const parsed = await parser.getText();
    await parser.destroy();
    const pdfPage2 = parsed.pages[1]?.text || '';
    const page2Hits = pdfPage2.match(/Identificas el concepto de unidad/g) || [];
    expect(page2Hits.length).toBe(1);
    expect(pdfPage2).not.toContain('Sesión 1: Identificas');
  }, 30000);

  it('6. composeStudentSessionsFromWorkbooks remapea "— Sesión 1:" en Bloque 2 (start=25) y Bloque 3 (start=49)', () => {
    const makeBlockWb = (blockIdx: number, sessionCount: number) => ({
      blockIndex: blockIdx,
      blockName: `Bloque ${blockIdx + 1}`,
      coverData: {
        subjectName: 'Pensamiento Matemático I. Pensamiento aritmético',
        schoolName: 'Héroes de la Patria',
        cct: '21EBH0200X',
        semester: 1,
        blockNumber: blockIdx + 1,
      },
      missions: [
        {
          missionIndex: 1,
          title: `Misión 1: Fundamentación y Activación — Sesión 1: Tema del bloque ${blockIdx + 1}`,
          coveredSessions: Array.from({ length: sessionCount }, (_, idx) => idx + 1),
          sessionPlans: Array.from({ length: sessionCount }, (_, idx) => {
            const n = idx + 1;
            return {
              sessionNumber: n,
              objetivo: `Analizas operaciones aritméticas y fracciones en contextos reales del bloque ${blockIdx + 1}, sesión ${n}.`,
              saberesPrevios: 'Recuerdas el uso de números enteros, fracciones equivalentes y operaciones básicas en situaciones cotidianas.',
              motivacion: 'En el entorno escolar de Puebla comparas mediciones reales de consumo de agua y tiempo de estudio.',
              contenido:
                'Las fracciones y los números reales permiten modelar proporciones, razones de cambio y mediciones precisas en situaciones comunitarias. Al simplificar razones mediante el máximo común divisor, obtienes representaciones equivalentes que facilitan la comparación objetiva de datos entre grupos escolares.',
              ejemploResuelto:
                'Planteamiento: En un taller escolar asisten 18 de 24 estudiantes. Paso 1: Expresas la razón como 18/24. Paso 2: Divides numerador y denominador entre 6. Resultado: 3/4 del grupo participa.',
              practica: [
                { enunciado: 'Simplifica 12/18 y represéntala en la recta numérica con justificación.', pista: 'Calcula el máximo común divisor de 12 y 18.' },
                { enunciado: 'Compara 3/4 y 5/6 usando denominador común e interpreta cuál es mayor.', pista: 'Convierte ambas fracciones a doceavos.' },
              ],
              aplicacion: 'Registra en tu cuaderno dos proporciones observadas en tu plantel y exprésalas en forma irreducible.',
              autoevaluacion: ['¿Simplifico fracciones correctamente?', '¿Verifico mis resultados numéricos?'],
              recursos: [{ titulo: 'Khan Academy', url: 'https://es.khanacademy.org/math', tipo: 'web' }],
            };
          }),
        },
      ],
    });

    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: 'Pensamiento Matemático I. Pensamiento aritmético',
      semester: 1,
      workbooks_json: {
        block_0: { current: makeBlockWb(0, 24) },
        block_1: { current: makeBlockWb(1, 24) },
        block_2: { current: makeBlockWb(2, 24) },
      },
    } as unknown as Parameters<typeof composeStudentSessionsFromWorkbooks>[0]);

    expect(composed.missions.length).toBe(3);
    expect(composed.missions[0]!.startSession).toBe(1);
    expect(composed.missions[0]!.title).toContain('— Sesión 1:');
    expect(composed.missions[1]!.startSession).toBe(25);
    expect(composed.missions[1]!.title).toContain('— Sesión 25:');
    expect(composed.missions[1]!.title).not.toContain('— Sesión 1:');
    expect(composed.missions[2]!.startSession).toBe(49);
    expect(composed.missions[2]!.title).toContain('— Sesión 49:');
    expect(composed.missions[2]!.title).not.toContain('— Sesión 1:');
  });
});
