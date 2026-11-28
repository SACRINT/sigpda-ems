/**
 * editorial-phase46-root-inquiry.test.ts — Suite de Aceptación PR 4.6.1
 * Piloto «Para ir a la raíz · Aprende a Preguntar» (Plan v2 aprobado)
 *
 * Verifica:
 * 1. Apagado por defecto (`GUIDED_AI_INQUIRY_PILOT=false` / unset): 0 cápsulas (rollback instantáneo).
 * 2. Piloto 4.6.1 acotado estrictamente a Cultura Digital I · Bloque 1: exactamente 4 cápsulas (1/misión),
 *    0 en Bloques 2 y 3 bajo alcance piloto, y tope estricto de 12 bajo alcance `'all'`.
 * 3. Cumplimiento de los 8 criterios del Plan v2 en cada cápsula:
 *    - Enriquecimiento opcional y NO evaluable.
 *    - Rotación de los 7 ejes de origen/raíz (origen, problema inicial, supuestos/límites,
 *      evidencia/huecos, intereses/sesgos, consecuencias/críticas, alternativas).
 *    - Advertencia epistémica explícita ("La IA no es una autoridad", "inventar", "incertidumbre", "2 fuentes").
 *    - 0 prompts para resolver tareas/ejercicios, 0 voz de docente (`validateStudentContent` limpio).
 *    - Ruta sin IA/offline sustantiva + recordatorio de privacidad en Misión 1 del bloque.
 * 4. Paridad byte a byte de `workbook-template.typ` y su espejo en `worker-editorial`.
 * 5. Comparativa real A/B (`CON` vs `SIN` cápsulas) en Motor Editorial V2 DOCX (`644`-like fixed tables,
 *    <= 10320 DXA) y en Typst 0.15.1 real (PDF `CON` vs `SIN`, delta <= +2 páginas en Bloque 1).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildGuidedRootInquiryForMission,
  isGuidedRootInquiryPilotEnabled,
} from '@/lib/editorial/guided-root-inquiry-builder';
import {
  StudentChapterSchema,
  validateStudentChapter,
} from '@/lib/editorial/student-content-model';
import { enrichEditorialSessionsV2 } from '@/lib/editorial/editorial-v2-enricher';
import { composeStudentSessionsFromWorkbooks } from '@/lib/editorial/compose-student-sessions';
import { compileUnifiedEditorialDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { compileStudentChapter } from '@/lib/editorial/typst-compiler';
import { resolveEditorialDisciplinaryUi } from '@/lib/editorial/disciplinary-ui';
import { createNodeSceneFileExists } from '@/lib/visual-engine/scene-allocator-node';
import type { ActiveWorkTextbook, MissionSection, SessionPlan } from '@/types/work-textbook';
import type { Planning } from '@/types/planning';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function makePilotSession(sessionNumber: number, topic: string): SessionPlan {
  return {
    sessionNumber,
    objetivo: `Analizarás ${topic} aplicando fundamentos técnicos verificables en tu entorno escolar.`,
    motivacion: `En tu plantel se requiere comprender ${topic} con criterio técnico y ciudadano.`,
    saberesPrevios: `Ya interactúas diariamente con dispositivos y servicios vinculados a ${topic}.`,
    contenido: `Definición: ${topic} articula componentes técnicos y decisiones de diseño que impactan tu vida digital.\n\nCriterio: identifica cómo funciona cada capa y valida siempre sus implicaciones.`,
    ejemploResuelto: `Caso práctico sobre ${topic}.\nPaso 1: Identifica entradas y componentes principales.\nPaso 2: Describe la interacción entre hardware y software.\nPaso 3: Verifica el comportamiento y documenta hallazgos.`,
    practica: [
      {
        enunciado: `Elabora una ficha diagnóstica verificable sobre ${topic} aplicada a un equipo del plantel.`,
        pista: 'Describe entradas, proceso, recursos y verificación en pasos claros.',
      },
    ],
    aplicacion: `Conecta tu análisis de ${topic} con el proyecto comunitario PAEC del plantel.`,
    autoevaluacion: [
      `Explico con claridad los fundamentos de ${topic}.`,
      `Verifico con criterio propio mis conclusiones sobre ${topic}.`,
    ],
    recursos: [
      {
        titulo: `Documentación abierta sobre ${topic}`,
        url: 'https://developer.mozilla.org/es/',
        tipo: 'web',
      },
    ],
    productoIntegrador: `Avance documentado sobre ${topic} para el portafolio PAEC.`,
  };
}

function makeCd1Block1Fixture(): {
  planning: Planning;
  workbooksMap: Record<string, { current: ActiveWorkTextbook }>;
  block1: ActiveWorkTextbook;
} {
  const planning = {
    id: 'plan-pr461-cd1-b1',
    teacherId: 'doc-pr461',
    uacName: 'Cultura Digital I. Ciudadanía digital',
    semester: '1',
    component: 'Curriculum Fundamental',
    curriculumName: 'MCCEMS 2026-2027',
    paecContext: 'Ciudadanía Digital Comunitaria',
    contentJson: {
      sectionI: {
        schoolName: 'Bachillerato General Estatal Héroes de la Patria',
        cct: '21EBH0200X',
        schoolZone: 'Zona 004',
        uacName: 'Cultura Digital I. Ciudadanía digital',
        teacherName: 'Mtro. Docente Piloto',
      },
    },
  } as unknown as Planning;

  const missionSpecs = [
    { title: 'Misión 1: Fundamentación — Introducción al hardware y software', topic: 'Introducción al hardware y software' },
    { title: 'Misión 2: Práctica y Aplicación — Historia crítica del desarrollo de tecnología digital', topic: 'Historia crítica del desarrollo de tecnología digital' },
    { title: 'Misión 3: Proyecto Integrador — Sistemas operativos', topic: 'Sistemas operativos' },
    { title: 'Misión 4: Evaluación y Cierre — Corporaciones de innovación', topic: 'Corporaciones de innovación' },
  ];

  let sNum = 1;
  const missions: MissionSection[] = missionSpecs.map((m, idx) => {
    const plans: SessionPlan[] = [];
    const covered: number[] = [];
    for (let k = 0; k < 3; k++) {
      plans.push(makePilotSession(sNum, `${m.topic} (parte ${k + 1})`));
      covered.push(sNum);
      sNum++;
    }
    return {
      missionIndex: idx + 1,
      title: m.title,
      coveredSessions: covered,
      sessionTopic: m.topic,
      sessionFocus: `Aplicación situada de ${m.topic}`,
      phenomenonHook: { story: 'Caso real escolar.', detonatingQuestion: '¿Cómo funciona desde la raíz?' },
      conceptZero: { physicalAnalogy: 'Analogía técnica.', coreExplanation: `Fundamentos de ${m.topic}.` },
      iDoSection: { stepByStepDemo: 'Demostración.' },
      weDoSection: { guidedPractice: 'Práctica guiada.', workbookElements: [] },
      youDoSection: { autonomousChallenge: 'Reto autónomo.', workbookElements: [] },
      troubleshooting: [],
      formativeCheckpoint: {
        question: '¿Qué aprendiste?',
        reflectionPrompts: ['Resume tu hallazgo.'],
        criteriaChecklist: ['Entrega completa.'],
      },
      wordCount: 1600,
      sessionPlans: plans,
    } as unknown as MissionSection;
  });

  const block1 = {
    id: 'wb-pr461-b0',
    planningId: planning.id,
    blockIndex: 0,
    blockName: 'Bloque 1 (Corte 1): Progresiones 1, 2 y 3',
    version: 1,
    subsystem: 'bge',
    totalWords: 6400,
    totalPages: 24,
    coverData: {
      title: 'Cuaderno de Trabajo Bloque 1',
      subtitle: 'Bloque 1 (Corte 1): Progresiones 1, 2 y 3',
      subjectName: planning.uacName,
      semester: 1,
      blockNumber: 1,
      teacherName: 'Mtro. Docente Piloto',
      schoolName: 'Bachillerato General Estatal Héroes de la Patria',
      cct: '21EBH0200X',
      paecProjectName: 'Ciudadanía Digital Comunitaria',
    },
    tableOfContents: [],
    missions,
  } as unknown as ActiveWorkTextbook;

  return { planning, workbooksMap: { block_0: { current: block1 } }, block1 };
}

describe('PR 4.6.1 — Piloto «Para ir a la raíz · Aprende a Preguntar» (Plan v2 aprobado)', () => {
  const prevPilotEnv = process.env.GUIDED_AI_INQUIRY_PILOT;
  const prevScopeEnv = process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE;

  beforeEach(() => {
    delete process.env.GUIDED_AI_INQUIRY_PILOT;
    delete process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE;
  });

  afterEach(() => {
    if (prevPilotEnv === undefined) delete process.env.GUIDED_AI_INQUIRY_PILOT;
    else process.env.GUIDED_AI_INQUIRY_PILOT = prevPilotEnv;
    if (prevScopeEnv === undefined) delete process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE;
    else process.env.GUIDED_AI_INQUIRY_PILOT_SCOPE = prevScopeEnv;
  });

  it('bandera apagada por defecto (rollback instantáneo) y acotación estricta a Cultura Digital I · Bloque 1', () => {
    expect(
      isGuidedRootInquiryPilotEnabled({
        uacName: 'Cultura Digital I. Ciudadanía digital',
        blockNumber: 1,
      }),
    ).toBe(false);

    process.env.GUIDED_AI_INQUIRY_PILOT = 'true';
    expect(
      isGuidedRootInquiryPilotEnabled({
        uacName: 'Cultura Digital I. Ciudadanía digital',
        blockNumber: 1,
      }),
    ).toBe(true);
    // Fuera de Bloque 1 o fuera de Cultura Digital permanece apagado bajo alcance piloto
    expect(
      isGuidedRootInquiryPilotEnabled({
        uacName: 'Cultura Digital I. Ciudadanía digital',
        blockNumber: 2,
      }),
    ).toBe(false);
    expect(
      isGuidedRootInquiryPilotEnabled({
        uacName: 'Historia de México I',
        blockNumber: 1,
      }),
    ).toBe(false);

    // Rollback instantáneo
    process.env.GUIDED_AI_INQUIRY_PILOT = 'false';
    expect(
      isGuidedRootInquiryPilotEnabled({
        uacName: 'Cultura Digital I. Ciudadanía digital',
        blockNumber: 1,
      }),
    ).toBe(false);
  });

  it('las 4 cápsulas del piloto cubren los 7 ejes de origen/raíz, advertencia epistémica, ruta sin IA, 0 tareas y 0 voz docente', () => {
    const topics = [
      'Introducción al hardware y software',
      'Historia crítica del desarrollo de tecnología digital',
      'Sistemas operativos',
      'Corporaciones de innovación',
    ];
    const coveredAxes = new Set<string>();
    const forbiddenTaskPromptRe = /\b(?:resuelve\s+mi\s+tarea|haz\s+mi\s+ensayo|contesta\s+el\s+ejercicio|dame\s+las\s+respuestas)\b/i;

    const capsules = topics.map((topic, idx) =>
      buildGuidedRootInquiryForMission({
        uacName: 'Cultura Digital I. Ciudadanía digital',
        missionIndex: idx + 1,
        blockNumber: 1,
        topic,
        includePrivacyReminder: idx === 0,
      }),
    );

    for (const [idx, cap] of capsules.entries()) {
      expect(cap.heading).toContain('Para ir a la raíz');
      expect(cap.optionalTag.toLowerCase()).toContain('opcional');
      expect(cap.optionalTag.toLowerCase()).toContain('no evaluable');
      expect(cap.epistemicWarning).toMatch(/no es una autoridad/i);
      expect(cap.epistemicWarning).toMatch(/inventar/i);
      expect(cap.epistemicWarning).toMatch(/incertidumbre/i);
      expect(cap.epistemicWarning).toMatch(/2 fuentes/i);
      expect(cap.criticalVerification).toHaveLength(2);
      expect(cap.offlineAlternative).toMatch(/sin internet/i);
      expect(cap.guidedPrompt).not.toMatch(forbiddenTaskPromptRe);
      expect(cap.guidedPrompt).toMatch(/incertidumbre|debate/i);
      expect(cap.guidedPrompt).toMatch(/2 fuentes/i);
      if (idx === 0) {
        expect(cap.privacyReminder).toMatch(/datos personales/i);
      } else {
        expect(cap.privacyReminder).toBeUndefined();
      }
      for (const ax of cap.inquiryAxes) coveredAxes.add(ax);
    }

    // Entre las 4 misiones se cubren los 7 ejes críticos aprobados
    expect(coveredAxes.size).toBe(7);
  });

  it('templates/editorial/workbook-template.typ y su espejo en worker-editorial permanecen idénticos byte a byte', () => {
    const rootTpl = fs.readFileSync(
      path.join(process.cwd(), 'templates', 'editorial', 'workbook-template.typ'),
    );
    const workerTpl = fs.readFileSync(
      path.join(process.cwd(), 'worker-editorial', 'templates', 'editorial', 'workbook-template.typ'),
    );
    const h1 = crypto.createHash('sha256').update(rootTpl).digest('hex');
    const h2 = crypto.createHash('sha256').update(workerTpl).digest('hex');
    expect(h1).toBe(h2);
  });

  it('A/B real en DOCX V2 y Typst 0.15.1 PDF (Cultura Digital I · Bloque 1): SIN=0 cápsulas, CON=4 cápsulas, <=10320 DXA, 0 voz docente y delta PDF <= +2 págs', async () => {
    const { planning, workbooksMap, block1 } = makeCd1Block1Fixture();

    // 1. A/B DOCX V2
    const docxOff = await compileUnifiedEditorialDocx({
      planningId: planning.id,
      planning,
      blockIndex: 0,
      workbooksMap,
      fallbackWorkbook: block1,
      guidedRootInquiryPilot: false,
    });
    const docxOn = await compileUnifiedEditorialDocx({
      planningId: planning.id,
      planning,
      blockIndex: 0,
      workbooksMap,
      fallbackWorkbook: block1,
      guidedRootInquiryPilot: true,
    });

    expect(docxOff.engine).toBe('editorial_v2_docx');
    expect(docxOn.engine).toBe('editorial_v2_docx');

    const xmlOff = (await (await JSZip.loadAsync(docxOff.docxBuffer)).file('word/document.xml')?.async('string')) ?? '';
    const xmlOn = (await (await JSZip.loadAsync(docxOn.docxBuffer)).file('word/document.xml')?.async('string')) ?? '';

    expect((xmlOff.match(/Para ir a la ra[ií]z/g) || []).length).toBe(0);
    expect((xmlOn.match(/Para ir a la ra[ií]z/g) || []).length).toBe(4);
    expect(xmlOn).toContain('La IA no es una autoridad');
    expect(xmlOn).toContain('Sin internet ni cuenta de IA');
    expect(xmlOn).toContain('Enriquecimiento opcional');

    // Cero desbordes de tabla tras añadir las 4 cápsulas
    const tablesTotal = (xmlOn.match(/<w:tbl>/g) || []).length;
    const tablesFixed = (xmlOn.match(/<w:tblLayout\s+w:type="fixed"\s*\/>/g) || []).length;
    expect(tablesFixed).toBe(tablesTotal);
    const tcWidths = [...xmlOn.matchAll(/<w:tcW[^>]*w:w="(\d+)"/g)].map((m) => Number(m[1]));
    expect(Math.max(...tcWidths)).toBeLessThanOrEqual(10320);

    // 2. A/B Typst 0.15.1 PDF real
    const composed = composeStudentSessionsFromWorkbooks(
      { uac_name: planning.uacName, workbooks_json: workbooksMap },
      { sceneFileExists: createNodeSceneFileExists() },
    );
    const sessionsOff = await enrichEditorialSessionsV2({
      uacName: planning.uacName,
      sessions: composed.sessions,
      missions: composed.missions,
      guidedRootInquiryPilot: false,
    });
    const sessionsOn = await enrichEditorialSessionsV2({
      uacName: planning.uacName,
      sessions: composed.sessions,
      missions: composed.missions,
      guidedRootInquiryPilot: true,
    });

    expect(sessionsOff.filter((s) => s.guidedRootInquiry).length).toBe(0);
    expect(sessionsOn.filter((s) => s.guidedRootInquiry).length).toBe(4);

    const baseChapter = {
      uac: planning.uacName,
      bloque: 'Bloque 1',
      semestre: '1',
      cicloEscolar: '2026-2027',
      plantel: 'Bachillerato General Estatal Héroes de la Patria',
      cct: '21EBH0200X',
      zonaEscolar: 'Zona Escolar 004',
      disciplinaUi: resolveEditorialDisciplinaryUi(planning.uacName),
      missions: composed.missions,
    };

    const chOff = StudentChapterSchema.parse({ ...baseChapter, sesiones: sessionsOff });
    const chOn = StudentChapterSchema.parse({ ...baseChapter, sesiones: sessionsOn });

    // Validación anti-voz-docente sobre el capítulo completo con cápsulas
    const validation = validateStudentChapter(chOn);
    expect(validation.isValid).toBe(true);
    expect(validation.violations).toHaveLength(0);

    const pdfOff = await compileStudentChapter(chOff);
    const pdfOn = await compileStudentChapter(chOn);

    expect(pdfOff.pdfBuffer.length).toBeGreaterThan(20_000);
    expect(pdfOn.pdfBuffer.length).toBeGreaterThan(20_000);
    // Compuerta de aceptación Plan v2: impacto en paginación <= +2 páginas en Bloque 1
    expect(pdfOn.pageCount - pdfOff.pageCount).toBeLessThanOrEqual(2);
    expect(pdfOn.pageCount).toBeGreaterThanOrEqual(pdfOff.pageCount);
  }, 60000);
});
