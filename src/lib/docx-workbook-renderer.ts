/**
 * docx-workbook-renderer.ts — Generador DOCX del Libro-Cuaderno de Trabajo Activo
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Genera el documento Word (.docx) formal para el estudiante (35-80 páginas por bloque):
 * 1. Portada institucional con membrete, escuela, CCT, UAC, bloque y proyecto PAEC.
 * 2. Índice de misiones con estimación de páginas.
 * 3. Misiones didácticas completas con formato editorial (Concepto Cero, Yo Hago, Nosotros Hacemos, Tú Haces).
 * 4. Elementos de cuaderno activo:
 *    - lines: Renglones caligráficos punteados para escritura a mano
 *    - empty_table: Tablas de registro con filas vacías
 *    - code_box: Cajas sombreadas para código/terminal (Consolas)
 *    - checkbox_list: Listas de cotejo con casillas ☐
 *    - drawing_box: Marcos de diagramación y esquemas
 *    - data_recording: Hojas de datos experimentales
 * 5. Matriz de depuración y resiliencia ("¿Qué hacer si falla?")
 * 6. Instrumentos de evaluación formativa NEM tabulares (Rúbrica 4 niveles, Checklist, Metacognición).
 */

import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  AlignmentType,
  BorderStyle,
  WidthType,
  ShadingType,
  VerticalAlign,
  PageBreak,
  Header,
  Footer,
  PageNumber,
  ImageRun,
  type ISectionOptions,
} from 'docx';
import {
  resolveVisualForMission,
  resolveEquipmentVisualForMission,
  type ResolvedEquipmentVisual,
} from '@/lib/visual-engine/visual-asset-manager';
import { svgToPngBuffer } from '@/lib/visual-engine/svg-to-png';
import { extractSvgDimensions } from '@/lib/visual-engine/svg-dimensions';
import { dispatchVisual } from '@/lib/visual-engine/visual-dispatcher';
import { downloadAndProcessImage } from '@/lib/visual-engine/image-downloader';
import { isUnusableResourceUrl, pickCuratedResourceForText } from '@/lib/resources/curated-resources';
import { SCHOOL_YEAR } from '@/lib/config';
import { getRuntimePlatformName } from '@/lib/platform/platform-name-shared';
import type {
  ActiveWorkTextbook,
  MissionSection,
  SessionPlan,
  WorkbookElement,
  TroubleshootItem,
  EvaluationSection,
  ProjectSection,
  LabStepCard,
  ConceptCardItem,
  ProcessFlowStep,
} from '@/types/work-textbook';
import type { Planning, ImageAsset, SecuenciaBloque } from '@/types/planning';
import { getRubricLevelDescriptor } from '@/lib/rubric-helpers';
import {
  resolveMaterialString,
  resolveStepDetails,
  resolveExercise,
  formatRegistrationFormatText,
} from '@/types/workbook-legacy';
import { extractCalloutBox, resolveDemoCalloutTitle, type CalloutBoxData } from '@/lib/visual-engine/callout-box';
import { readMaterialPng } from '@/lib/materials/material-figure-doc';
import { parseMaterialTokensWithFallback, stripMaterialTokens, stripMaterialTokensDeep } from '@/lib/materials/material-tokens';
import crypto from 'crypto';
import QRCode from 'qrcode';
import { getVerificationUrl } from '@/lib/digital-signature';
import { stripWorkbookTags } from '@/lib/guide-engine/workbook-tags';
import { extractComparisonTable, type ComparisonTableData } from '@/lib/visual-engine/comparison-table';
import {
  extractGlossaryTerms,
  stripMarkdown,
  deduplicateMediaAssets,
  extractDiagnosticQuestions,
  buildMetacognitiveTrafficLight,
  sanitizeWorkbookNarratives,
  type GlossaryItem,
} from '@/lib/visual-engine/content-extractor';
import { generateMissionRubric } from '@/lib/visual-engine/mission-rubric-generator';
import {
  generateContraportadaData,
  type ContraportadaData,
  type BookCoverOptions,
} from '@/lib/visual-engine/cover-generator';
import { resolveSchoolIdentity, type SchoolIdentity } from '@/lib/school-identity';
import { logger } from '@/lib/logger';
import { highlightCodeBlock } from '@/lib/visual-engine/code-highlighter';
import { CODE_IDE, STEP_CARDS_DOCX, CONCEPT_CARDS_DOCX, PROCESS_FLOW_DOCX } from '@/lib/visual-engine/design-tokens';
import { buildSessionFallbackTaskText } from '@/lib/session-task-fallback';
import { extractConceptCardsFromMission } from '@/lib/visual-engine/concept-card-renderer';
import { extractProcessFlowSteps } from '@/lib/visual-engine/process-flow-renderer';
import { parseLabStepsFromProse } from '@/lib/guide-engine/lab-step-parser';
import {
  resolveMultipleDigitalToolsForMission,
  generateToolQrPng,
  type DigitalTool,
} from '@/lib/visual-engine/digital-tools-registry';
import {
  formatSolvedExampleBlocks,
  normalizeEditorialText,
  normalizeSolvedExampleSteps,
} from '@/lib/editorial/text-normalization';
import { finalizeVisibleText } from '@/lib/editorial/pedagogical-text-fitter';
import { sanitizeWorkbookTocTitle, sanitizeMissionFocus } from '@/lib/editorial/topic-title-resolver';
import { resolveEditorialDisciplinaryUi } from '@/lib/editorial/disciplinary-ui';
import {
  allocateEditorialScene,
  createBlockSceneTracker,
  extractMissionPrimaryTopicForScene,
  type BlockSceneTracker,
} from '@/lib/visual-engine/scene-allocator';
import {
  createNodeSceneDataUriReader,
  createNodeSceneFileExists,
  ensureCroppedPngDataUri,
} from '@/lib/visual-engine/scene-allocator-node';
import type { EditorialSceneRole } from '@/lib/visual-engine/editorial-scenes-catalog';

export interface DocxDisciplinaryTheme {
  domainId: string;
  primary: string;
  accent: string;
  teal: string;
  tealBg: string;
}

export interface DocxResolvedEditorialScene {
  sceneId: string;
  archetype: EditorialSceneRole | string;
  alt: string;
  pngBuffer: Buffer;
}

const docxSceneFileExists = createNodeSceneFileExists();
const docxSceneDataUriReader = createNodeSceneDataUriReader();
const docxScenePngCache = new Map<string, Buffer>();

export function resolveDocxDisciplinaryTheme(subjectName?: string | null): DocxDisciplinaryTheme {
  const ui = resolveEditorialDisciplinaryUi(subjectName || '');
  return {
    domainId: ui.domainId,
    primary: ui.palette.primary.toUpperCase(),
    accent: ui.palette.accent.toUpperCase(),
    teal: ui.palette.teal.toUpperCase(),
    tealBg: ui.palette.tealBg.toUpperCase(),
  };
}

async function resolveDocxEditorialScenePng(params: {
  subjectName?: string | null;
  role: EditorialSceneRole;
  blockIndex?: number;
  topicHint?: string;
  avoidSceneIds?: readonly string[];
  preferPortadaV2?: boolean;
  tracker?: BlockSceneTracker;
  widthPx: number;
  heightPx: number;
}): Promise<DocxResolvedEditorialScene | null> {
  try {
    const allocated = allocateEditorialScene({
      uacName: params.subjectName || 'Formación Fundamental',
      role: params.role,
      blockNumber: (params.blockIndex ?? 0) + 1,
      topicText: params.topicHint,
      avoidSceneIds: params.avoidSceneIds,
      preferPortadaV2: params.preferPortadaV2,
      tracker: params.tracker,
      fileExists: docxSceneFileExists,
      readDataUri: docxSceneDataUriReader,
    });
    if (!allocated.existsOnDisk || !allocated.dataUri) return null;
    const cacheKey = `${allocated.relativePath}|${params.widthPx}x${params.heightPx}`;
    let pngBuffer = docxScenePngCache.get(cacheKey);
    if (!pngBuffer) {
      const pngUri = await ensureCroppedPngDataUri(allocated.dataUri, params.widthPx, params.heightPx);
      const match = /^data:image\/png;base64,(.+)$/i.exec(pngUri);
      if (!match?.[1]) return null;
      pngBuffer = Buffer.from(match[1], 'base64');
      docxScenePngCache.set(cacheKey, pngBuffer);
    }
    return {
      sceneId: allocated.id,
      archetype: allocated.archetype,
      alt: allocated.alt,
      pngBuffer,
    };
  } catch (e) {
    logger.warn('[docx-workbook-renderer] No se pudo cargar escena editorial arquetipo:', {
      error: e,
      role: params.role,
      subjectName: params.subjectName,
    });
    return null;
  }
}

function rgbToHex(rgb: [number, number, number]): string {
  return rgb.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// ── Paleta de Colores Institucionales MCCEMS ──────────────────────────────────
const C = {
  navy: '1F3864',       // Primario institucional
  midBlue: '2E74B5',    // Secundario
  vino: '800020',       // Vino oficial Puebla
  gold: 'E8A020',       // Acento / Dorado SEP
  darkText: '1E293B',   // Texto principal
  mutedText: '64748B',  // Texto secundario
  lightBg: 'F8FAFC',    // Fondo suave
  tableBg: 'F1F5F9',    // Fondo encabezados de tabla
  border: 'E2E8F0',     // Bordes generales
  white: 'FFFFFF',
};

// Colores temáticos de sección (coincidentes con PDF)
const SECTION_HEX = {
  enganche: '1F3864',
  concepto: '1F3864',
  yoHago: '2563EB',     // Azul (#2563eb)
  hacemos: '7C3AED',    // Púrpura (#7c3aed)
  tuHaces: 'D97706',    // Ámbar (#d97706)
  resiliencia: '800020',// Guinda
  checkpoint: '059669', // Esmeralda (#059669)
  evaluacion: '059669', // Esmeralda (#059669)
  apertura: '1B6B8A',
  cierre: '6B3A1B',
};

const PAGE_W = 12240;   // Carta en DXA (8.5in * 1440)
const MARGIN = 1000;    // Márgenes generosos
const CONTENT_W = PAGE_W - MARGIN * 2;
// Anchos de diagramación editorial de 2 columnas (70% principal / 30% sidebar lateral) (F-70)
const LAYOUT_LEFT_W = 7100;   // ~69.3% del ancho útil (Columna principal de contenido didáctico)
const LAYOUT_RIGHT_W = 3140;  // ~30.7% del ancho útil (Columna lateral / Sidebar de widgets)
const SIDEBAR_CARD_W = 2860;  // Ancho interno de las tarjetas de widgets en el sidebar
// Espaciado editorial unificado de cuerpo (H-2): 8pt tras párrafo + interlineado 1.5; 10pt antes de bloques nuevos
const PARA_SPACING = { after: 160, line: 360 } as const;
const SECTION_GAP_BEFORE = 200;
const DOT_LINE = '· · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · ·';

function thinBorder(color = C.border) {
  const b = { style: BorderStyle.SINGLE, size: 4, color };
  return { top: b, bottom: b, left: b, right: b };
}

function noBorders() {
  const b = { style: BorderStyle.NONE, size: 0, color: 'auto' };
  return { top: b, bottom: b, left: b, right: b };
}

function dottedBorder(color = C.mutedText) {
  const b = { style: BorderStyle.DOTTED, size: 6, color };
  return { top: b, bottom: b, left: b, right: b };
}

function cellPadding() {
  return { top: 120, bottom: 120, left: 160, right: 160 };
}

/**
 * Celda estándar para tablas DOCX
 */
function cell(
  text: string,
  opts: {
    w?: number;
    span?: number;
    bold?: boolean;
    fill?: string;
    color?: string;
    size?: number;
    align?: (typeof AlignmentType)[keyof typeof AlignmentType];
    font?: string;
  } = {}
): TableCell {
  const {
    w,
    span = 1,
    bold = false,
    fill = C.white,
    color = C.darkText,
    size = 20, // 10pt (docx usa medios puntos: 20 = 10pt)
    align = AlignmentType.JUSTIFIED,
    font = 'Calibri',
  } = opts;

  return new TableCell({
    columnSpan: span,
    width: w ? { size: w, type: WidthType.DXA } : undefined,
    shading: { fill, type: ShadingType.CLEAR },
    borders: thinBorder(),
    margins: cellPadding(),
    verticalAlign: VerticalAlign.CENTER,
    children: [
      new Paragraph({
        alignment: align,
        spacing: { before: 70, after: 70, line: 300 },
        children: [new TextRun({ text: normalizeEditorialText(text), bold, size, color, font })],
      }),
    ],
  });
}

/**
 * H-10: reparte el ancho de una tabla DOCX según el volumen de texto de cada columna.
 *  - 2 columnas: 30/70 (o 70/30) si una concentra >60 % del texto, 50/50 si están equilibradas.
 *  - 3+ columnas: proporcional al texto con mínimo 18 % y máximo 50 % por columna.
 * La suma de los anchos devueltos es exactamente `totalW`.
 */
export function computeProportionalWidths(totalW: number, columnTexts: readonly (readonly string[])[]): number[] {
  const n = columnTexts.length;
  if (n === 0) return [];
  if (n === 1) return [totalW];

  const lengths = columnTexts.map((col) => col.reduce((acc, t) => acc + (t ? t.trim().length : 0), 0));
  const sum = lengths.reduce((a, b) => a + b, 0);
  let shares: number[];

  if (sum === 0) {
    shares = columnTexts.map(() => 1 / n);
  } else if (n === 2) {
    const s0 = lengths[0] / sum;
    shares = s0 > 0.6 ? [0.7, 0.3] : s0 < 0.4 ? [0.3, 0.7] : [0.5, 0.5];
  } else {
    const MIN_SHARE = 0.18;
    const MAX_SHARE = 0.5;
    shares = lengths.map((l) => Math.min(MAX_SHARE, Math.max(MIN_SHARE, l / sum)));
    const total = shares.reduce((a, b) => a + b, 0);
    shares = shares.map((s) => s / total);
  }

  const widths = shares.map((s) => Math.floor(totalW * s));
  widths[n - 1] += totalW - widths.reduce((a, b) => a + b, 0);
  return widths;
}

function identidadDelLibro(
  workbook: ActiveWorkTextbook,
  planning?: Planning | null
): SchoolIdentity {
  return resolveSchoolIdentity({
    sectionI: planning?.contentJson?.sectionI,
    cover: workbook.coverData,
  });
}

/**
 * Genera el documento Word (.docx) para el Cuaderno de Trabajo del Bloque.
 */
export async function renderWorkbookToDocx(
  rawWorkbook: ActiveWorkTextbook,
  planning: Planning,
  options: {
    includeAnswerKey?: boolean;
    coverBuffer?: Buffer;
    forceFallbackCover?: boolean;
  } = {}
): Promise<Buffer> {
  const workbook = sanitizeWorkbookNarratives(rawWorkbook);

  const identidad = identidadDelLibro(workbook, planning);
  const coverOpts: BookCoverOptions = {
    plantelNombre: identidad.schoolName,
    cct: identidad.cct,
    uacName: workbook.coverData?.subjectName || workbook.blockName,
    semestre: (() => {
      const raw = workbook.coverData?.semester;
      if (raw === undefined || raw === null) return 'Segundo Semestre';
      const clean = String(raw).replace(/"/g, '').replace(/\bSEMESTRE\b(\s+SEMESTRE\b)+/gi, 'SEMESTRE').trim();
      return /\bsemestre\b/i.test(clean) ? clean : `${clean}° Semestre`;
    })(),
    cicloEscolar: SCHOOL_YEAR,
    blockName: workbook.blockName,
    blockIndex: workbook.blockIndex,
    subsystem: stripMarkdown(stripWorkbookTags(workbook.subsystem || 'BGE')),
    paecProjectName: workbook.coverData?.paecProjectName,
    docente: workbook.coverData?.teacherName,
    forceFallback: options.forceFallbackCover,
  };

  const usedOpenverseAssets: ImageAsset[] = [];
  const uacLabelForTheme =
    workbook.coverData?.subjectName ||
    planning?.uacName ||
    planning?.contentJson?.sectionI?.uacName ||
    workbook.blockName;
  const theme = resolveDocxDisciplinaryTheme(uacLabelForTheme);
  const sceneTracker = createBlockSceneTracker();

  const isConsolidatedSemestral =
    workbook.blockIndex === 99 || workbook.coverData?.blockNumber === 0;

  const parseBlockIndexFromTitle = (title?: string | null): number | null => {
    if (!title) return null;
    const match = /^\s*\[Bloque\s+(III|II|I|\d+)\]/i.exec(title);
    if (!match?.[1]) return null;
    const token = match[1].toUpperCase();
    if (token === 'I') return 0;
    if (token === 'II') return 1;
    if (token === 'III') return 2;
    const parsed = Number.parseInt(token, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed - 1 : null;
  };

  const resolveMissionBlockIndex = (mission: MissionSection): number => {
    if (
      typeof mission.sourceBlockIndex === 'number' &&
      Number.isInteger(mission.sourceBlockIndex) &&
      mission.sourceBlockIndex >= 0 &&
      mission.sourceBlockIndex < 20
    ) {
      return mission.sourceBlockIndex;
    }
    const fromTitle = parseBlockIndexFromTitle(mission.title);
    if (fromTitle !== null) return fromTitle;
    return isConsolidatedSemestral ? 0 : (workbook.blockIndex ?? 0);
  };

  const resolveConsolidatedBlockName = (bIdx: number, sampleMission?: MissionSection): string => {
    if (sampleMission?.sourceBlockName?.trim()) return sampleMission.sourceBlockName.trim();
    const roman = bIdx === 0 ? 'I' : bIdx === 1 ? 'II' : bIdx === 2 ? 'III' : String(bIdx + 1);
    const tocHeader = workbook.tableOfContents?.find(
      (entry) =>
        entry.missionIndex === 0 &&
        new RegExp(`BLOQUE\\s+${roman}\\b`, 'i').test(entry.title || ''),
    );
    if (tocHeader?.title) {
      const cleaned = tocHeader.title
        .replace(/^[\s─—–-]+|[\s─—–-]+$/g, '')
        .replace(new RegExp(`^BLOQUE\\s+${roman}\\s*:\\s*`, 'i'), '')
        .trim();
      if (cleaned.length >= 3) return cleaned;
    }
    return `Bloque ${roman}`;
  };

  // ── 1. Portada Editorial Personalizada (Texto Nativo Editable + Escena V2) ───
  const missionPrimaryTopics = workbook.missions
    .map((m) => extractMissionPrimaryTopicForScene(m))
    .filter(Boolean);
  const blockTopicSummary = [
    ...missionPrimaryTopics,
    ...(missionPrimaryTopics.length === 0
      ? [workbook.blockName || '', workbook.coverData?.title || '', workbook.coverData?.subtitle || '']
      : []),
  ]
    .filter(Boolean)
    .join(' ');
  const coverScene = await resolveDocxEditorialScenePng({
    subjectName: uacLabelForTheme,
    role: 'block_cover',
    blockIndex: isConsolidatedSemestral ? 0 : workbook.blockIndex,
    topicHint: blockTopicSummary,
    preferPortadaV2: true,
    tracker: sceneTracker,
    widthPx: 1080,
    heightPx: 540,
  });
  const coverSectionChildren: (Paragraph | Table)[] = [];
  coverSectionChildren.push(...buildCoverSection(workbook, planning, theme, coverScene));

  // ── 2. Páginas Preliminares (Mi Plantel + TOC) (Fase V4 & V5) ─────────────
  const preliminaryChildren: (Paragraph | Table)[] = [];
  const hasPlantelData = Boolean(
    (workbook.coverData?.schoolName || planning?.contentJson?.sectionI?.schoolName) &&
    (workbook.coverData?.cct || planning?.contentJson?.sectionI?.cct) &&
    (workbook.coverData?.paecProjectName || workbook.projectSection?.communityUtility || planning?.paecContext || planning?.contentJson?.sectionII?.paecConnection)
  );

  if (hasPlantelData) {
    preliminaryChildren.push(...buildDocxPlantelComunidadSection(workbook, planning, theme));
    preliminaryChildren.push(new Paragraph({ spacing: { before: 0, after: 0 }, children: [new PageBreak()] }));
  }

  preliminaryChildren.push(...buildTableOfContents(workbook, theme));

  // ── 3. Páginas Interiores de Contenido Didáctico (Fase V5) ─────────────────
  const bodyChildren: (Paragraph | Table)[] = [];
  const assignedAssetKeys = new Set<string>();
  const missionSceneRoles: readonly EditorialSceneRole[] = ['mission_1', 'mission_2', 'mission_3', 'mission_4'];
  let previousMissionSceneId: string | undefined;
  let currentRenderedBlockIndex: number | null = null;
  let missionPosWithinBlock = 0;
  let activeBlockSceneTracker = createBlockSceneTracker();
  const usedBlockCoverSceneIds: string[] = coverScene?.sceneId ? [coverScene.sceneId] : [];

  for (let i = 0; i < workbook.missions.length; i++) {
    // Paridad Libro ↔ Plan: tokens [[material:...]] de la misión → etiqueta humana ANTES de
    // imprimir (tareas, callouts "IDEA", step-cards y sidebar). projectSection NO se toca:
    // sus tokens se resuelven como figuras de materiales más abajo.
    const mission = stripMaterialTokensDeep(workbook.missions[i]);
    const effectiveBlockIndex = resolveMissionBlockIndex(mission);

    if (effectiveBlockIndex !== currentRenderedBlockIndex) {
      currentRenderedBlockIndex = effectiveBlockIndex;
      missionPosWithinBlock = 0;
      activeBlockSceneTracker = createBlockSceneTracker();

      if (isConsolidatedSemestral) {
        const blockMissions = workbook.missions.filter(
          (candidate) => resolveMissionBlockIndex(candidate) === effectiveBlockIndex,
        );
        const blockNameForDivider = resolveConsolidatedBlockName(effectiveBlockIndex, mission);
        const blockPrimaryTopics = blockMissions
          .map((m) => extractMissionPrimaryTopicForScene(m))
          .filter(Boolean)
          .join(' ');
        const firstMissionTopic = blockMissions[0]
          ? extractMissionPrimaryTopicForScene(blockMissions[0])
          : '';
        const reservedFirstMissionScene =
          effectiveBlockIndex > 0 && blockMissions[0]
            ? allocateEditorialScene({
                uacName: uacLabelForTheme,
                role: missionSceneRoles[0] ?? 'mission_1',
                blockNumber: effectiveBlockIndex + 1,
                topicText: firstMissionTopic,
                avoidSceneIds: previousMissionSceneId ? [previousMissionSceneId] : undefined,
                fileExists: docxSceneFileExists,
              })
            : null;
        const avoidForDivider = [
          ...usedBlockCoverSceneIds,
          ...(reservedFirstMissionScene?.existsOnDisk && reservedFirstMissionScene.id
            ? [reservedFirstMissionScene.id]
            : []),
        ];
        const blockCoverScene = await resolveDocxEditorialScenePng({
          subjectName: uacLabelForTheme,
          role: 'block_cover',
          blockIndex: effectiveBlockIndex,
          topicHint: blockPrimaryTopics || blockNameForDivider,
          avoidSceneIds: avoidForDivider.length > 0 ? avoidForDivider : undefined,
          preferPortadaV2: true,
          widthPx: 1080,
          heightPx: 540,
        });
        if (blockCoverScene?.sceneId) {
          usedBlockCoverSceneIds.push(blockCoverScene.sceneId);
          // Evitar que la primera misión del bloque repita la portadilla recién mostrada
          // (sin expulsar portadas técnicas de hardware hacia ilustraciones V1).
          previousMissionSceneId =
            blockCoverScene.archetype === 'portada' ? undefined : blockCoverScene.sceneId;
        }
        bodyChildren.push(
          ...buildDocxBlockDividerSection({
            blockNumber: effectiveBlockIndex + 1,
            blockName: blockNameForDivider,
            subjectName: uacLabelForTheme,
            missions: blockMissions,
            theme,
            coverScene: blockCoverScene,
          }),
          new Paragraph({ spacing: { before: 0, after: 0 }, children: [new PageBreak()] }),
        );
      }
    }

    const missionPrimaryTopic = extractMissionPrimaryTopicForScene(mission);
    const missionScene = await resolveDocxEditorialScenePng({
      subjectName: uacLabelForTheme,
      role: missionSceneRoles[missionPosWithinBlock % missionSceneRoles.length] ?? 'mission_1',
      blockIndex: effectiveBlockIndex,
      topicHint: missionPrimaryTopic,
      avoidSceneIds: previousMissionSceneId ? [previousMissionSceneId] : undefined,
      tracker: activeBlockSceneTracker,
      widthPx: 1080,
      heightPx: 304,
    });
    missionPosWithinBlock += 1;
    if (missionScene?.sceneId) {
      previousMissionSceneId = missionScene.sceneId;
    }
    const missionElements = await buildMissionContent(
      mission,
      i + 1,
      workbook.subsystem,
      workbook.coverData?.subjectName,
      planning?.id,
      effectiveBlockIndex,
      usedOpenverseAssets,
      assignedAssetKeys,
      isConsolidatedSemestral
        ? resolveConsolidatedBlockName(effectiveBlockIndex, mission)
        : workbook.blockName,
      planning?.sequenceJson || (planning as unknown as { sequence_json?: Record<number, SecuenciaBloque> })?.sequence_json,
      theme,
      missionScene
    );
    bodyChildren.push(...missionElements);
    bodyChildren.push(new Paragraph({ spacing: { before: 0, after: 0 }, children: [new PageBreak()] }));
  }

  // Proyecto Formativo Comunitario
  if (workbook.projectSection) {
    const allWorkbookSessions = Array.from(
      new Set(workbook.missions.flatMap((m) => m.coveredSessions || []))
    ).sort((a, b) => a - b);
    const sessionList = allWorkbookSessions.length > 0 ? allWorkbookSessions : undefined;
    bodyChildren.push(
      ...buildProjectSection(
        workbook.projectSection,
        sessionList,
        workbook.coverData?.subjectName
      )
    );
    bodyChildren.push(new Paragraph({ spacing: { before: 0, after: 0 }, children: [new PageBreak()] }));
  }

  // Evaluación Formativa y Sumativa NEM
  if (workbook.evaluationSection) {
    bodyChildren.push(...buildEvaluationSection(workbook.evaluationSection));
    bodyChildren.push(new Paragraph({ spacing: { before: 0, after: 0 }, children: [new PageBreak()] }));
  }

  // Sello digital y folio SHA-256
  const bookHash = crypto
    .createHash('sha256')
    .update(`${coverOpts.cct}|${coverOpts.uacName}|${coverOpts.cicloEscolar}|sigpda-ems-mccems-2026`)
    .digest('hex');

  // Página de Créditos Institucionales y Atribuciones Creative Commons (Fase V5)
  const uniqueOpenverseAssets = deduplicateMediaAssets(usedOpenverseAssets);
  bodyChildren.push(...buildDocxCreditsSection(uniqueOpenverseAssets, coverOpts, bookHash));

  // ── 4. Contraportada Institucional (Fase V2) ──────────────────────────────
  const contraportadaChildren: (Paragraph | Table)[] = [];
  const contraportadaData = await generateContraportadaData({ ...coverOpts, hash: bookHash }).catch((e) => {
    logger.warn('[docx-workbook-renderer] Error generando contraportada:', { error: e, planningId: planning?.id });
    return null;
  });
  if (contraportadaData) {
    contraportadaChildren.push(...buildDocxContraportada(contraportadaData));
  }

  // ── 5. Ensamblaje Multisección con Aislamiento Estricto de Encabezados (Fase V5) ──
  const rawSubject = stripMarkdown(stripWorkbookTags(workbook.coverData?.subjectName || workbook.blockName || ''));
  const shortSubject = rawSubject.length > 42
    ? rawSubject.slice(0, 39) + '...'
    : rawSubject;

  const rawSchool = stripMarkdown(stripWorkbookTags(workbook.coverData?.schoolName || 'BGE'));
  const schoolSigla = rawSchool
    .replace(/^BACHILLERATO\s+(GENERAL\s+ESTATAL|DIGITAL|TECNOL[OÓ]GICO)\s+/i, '')
    .trim() || 'EMS';
  const cctClean = stripMarkdown(stripWorkbookTags(workbook.coverData?.cct || ''));
  const footerSchoolText = cctClean ? `${schoolSigla} (${cctClean})` : schoolSigla;

  const docSections: ISectionOptions[] = [];

  // Sección 1: Portada (Texto nativo editable, sin encabezado, sin pie)
  docSections.push({
    properties: {
      page: {
        margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
      },
    },
    headers: {},
    footers: {},
    children: coverSectionChildren,
  });

  // Sección 2: Preliminares (Plantel + TOC) — sin headers
  if (preliminaryChildren.length > 0) {
    docSections.push({
      properties: {
        page: {
          margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        },
      },
      headers: {},
      footers: {
        default: new Footer({
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new TextRun({
                  text: `Cuaderno de Aprendizaje Activo · MCCEMS Puebla · ${footerSchoolText}`,
                  size: 16,
                  color: C.mutedText,
                  font: 'Calibri',
                }),
              ],
            }),
          ],
        }),
      },
      children: preliminaryChildren,
    });
  }

  // Sección 3: Contenido Interior (Misiones, Proyecto, Evaluación, Créditos) — Header y Footer institucionales
  docSections.push({
    properties: {
      page: {
        margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
      },
    },
    headers: {
      default: new Header({
        children: [
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            border: {
              bottom: { style: BorderStyle.SINGLE, size: 6, color: theme.accent, space: 4 },
            },
            children: [
              new TextRun({
                text: `${shortSubject} · ${stripMarkdown(stripWorkbookTags(workbook.blockName))} (MCCEMS Puebla)`,
                size: 16,
                color: theme.primary,
                font: 'Calibri',
              }),
            ],
          }),
        ],
      }),
    },
    footers: {
      default: new Footer({
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({
                text: 'Cuaderno de Aprendizaje Activo · Página ',
                size: 16,
                color: C.mutedText,
                font: 'Calibri',
              }),
              new TextRun({
                children: [PageNumber.CURRENT],
                size: 16,
                color: C.mutedText,
                font: 'Calibri',
                bold: true,
              }),
              new TextRun({
                text: ' de ',
                size: 16,
                color: C.mutedText,
                font: 'Calibri',
              }),
              new TextRun({
                children: [PageNumber.TOTAL_PAGES],
                size: 16,
                color: C.mutedText,
                font: 'Calibri',
              }),
              new TextRun({
                text: ` · ${footerSchoolText}`,
                size: 16,
                color: C.mutedText,
                font: 'Calibri',
              }),
            ],
          }),
        ],
      }),
    },
    children: bodyChildren,
  });

  // Sección 4: Contraportada (sin headers ni footers)
  if (contraportadaChildren.length > 0) {
    docSections.push({
      properties: {
        page: {
          margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        },
      },
      headers: {},
      footers: {},
      children: contraportadaChildren,
    });
  }

  const doc = new Document({
    styles: {
      default: {
        document: {
          paragraph: {
            alignment: AlignmentType.JUSTIFIED,
            spacing: { line: 360 },
          },
        },
      },
      paragraphStyles: [
        {
          id: 'Normal',
          name: 'Normal',
          quickFormat: true,
          paragraph: {
            alignment: AlignmentType.JUSTIFIED,
            spacing: { line: 360 },
          },
        },
      ],
    },
    sections: docSections,
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

// ── Constructores de Secciones DOCX ──────────────────────────────────────────

function buildCoverSection(
  workbook: ActiveWorkTextbook,
  planning?: Planning,
  theme?: DocxDisciplinaryTheme,
  coverScene?: DocxResolvedEditorialScene | null
): (Paragraph | Table)[] {
  const cover = workbook.coverData;
  const identidad = identidadDelLibro(workbook, planning);
  const t = theme ?? resolveDocxDisciplinaryTheme(cover?.subjectName || planning?.uacName || workbook.blockName);

  // Caja con borde fino y fondo suave (bloque informativo sincronizado a la paleta disciplinar)
  const infoBox = (children: Paragraph[], fill = t.tealBg): Table =>
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill, type: ShadingType.CLEAR },
              borders: thinBorder(t.teal),
              margins: { top: 120, bottom: 120, left: 220, right: 220 },
              children,
            }),
          ],
        }),
      ],
    });

  const coverElements: (Paragraph | Table)[] = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 40 },
      children: [
        new TextRun({
          text: 'SECRETARÍA DE EDUCACIÓN PÚBLICA DE PUEBLA',
          bold: true,
          size: 24,
          color: t.primary,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: 'DIRECCIÓN DE EDUCACIÓN MEDIA SUPERIOR',
          bold: true,
          size: 19,
          color: t.teal,
          font: 'Arial',
        }),
      ],
    }),

    // Caja: Plantel y CCT
    infoBox([
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 20, after: 40 },
        children: [
          new TextRun({
            text: identidad.schoolName,
            size: 22,
            bold: true,
            color: C.darkText,
            font: 'Arial',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: `Clave C.C.T.: ${identidad.cct} | Subsistema: ${(stripMarkdown(stripWorkbookTags(workbook.subsystem)) || 'BGE').toUpperCase()}`,
            size: 18,
            color: C.mutedText,
            font: 'Calibri',
          }),
        ],
      }),
    ]),
    new Paragraph({ spacing: { after: 120 }, children: [] }),

    // Caja: Título principal (placa de color disciplinar con acento editorial)
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: t.primary, type: ShadingType.CLEAR },
              borders: {
                top: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
                bottom: { style: BorderStyle.SINGLE, size: 24, color: t.accent },
                left: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
                right: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
              },
              margins: { top: 160, bottom: 160, left: 220, right: 220 },
              children: [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 20, after: 60 },
                  children: [
                    new TextRun({
                      text: (cover.title || workbook.blockName || 'CUADERNO DE APRENDIZAJE ACTIVO').toUpperCase(),
                      bold: true,
                      size: 32,
                      color: 'FFFFFF',
                      font: 'Arial',
                    }),
                  ],
                }),
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { after: 20 },
                  children: [
                    new TextRun({
                      text: cover.subtitle || `Bloque Formativo: ${workbook.blockName || ''}`,
                      italics: true,
                      size: 21,
                      color: t.accent,
                      font: 'Arial',
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 120 }, children: [] }),
  ];

  // Escena editorial arquetipo de apertura (sincronía visual con Motor Typst V2)
  if (coverScene) {
    coverElements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: CONTENT_W, type: WidthType.DXA },
                shading: { fill: 'FFFFFF', type: ShadingType.CLEAR },
                borders: {
                  top: { style: BorderStyle.SINGLE, size: 8, color: t.accent },
                  bottom: { style: BorderStyle.SINGLE, size: 8, color: t.accent },
                  left: { style: BorderStyle.SINGLE, size: 4, color: C.border },
                  right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
                },
                margins: { top: 80, bottom: 80, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 40 },
                    children: [
                      new ImageRun({
                        data: coverScene.pngBuffer,
                        transformation: { width: 520, height: 260 },
                        type: 'png',
                      }),
                    ],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 0 },
                    children: [
                      new TextRun({
                        text: coverScene.alt,
                        italics: true,
                        size: 15,
                        color: C.mutedText,
                        font: 'Calibri',
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
      new Paragraph({ spacing: { after: 120 }, children: [] })
    );
  }

  coverElements.push(
    // Caja: UAC, Semestre y Bloque
    infoBox([
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 20, after: 40 },
        children: [
          new TextRun({
            text: `Unidad de Aprendizaje Curricular (UAC): ${cover.subjectName}`,
            bold: true,
            size: 21,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text:
              workbook.blockIndex === 99 || cover.blockNumber === 0
                ? `Semestre: ${cover.semester}° Semestre | Compendio Semestral (Bloques I, II y III)`
                : `Semestre: ${cover.semester}° Semestre | Bloque de Aprendizaje: ${cover.blockNumber}`,
            size: 19,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      }),
    ]),
    new Paragraph({ spacing: { after: 120 }, children: [] }),

    // Caja: Proyecto Comunitario PAEC (fondo dorado suave)
    infoBox([
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 20, after: 40 },
        children: [
          new TextRun({
            text: 'Proyecto Comunitario PAEC',
            bold: true,
            size: 19,
            color: t.primary,
            font: 'Calibri',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: cover.paecProjectName || 'Impacto social y productivo en la comunidad escolar',
            italics: true,
            size: 19,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      }),
    ], 'FEF6E3'),
    new Paragraph({ spacing: { after: 140 }, children: [] }),

    // Caja: Docente y datos del estudiante
    infoBox([
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 20, after: 80 },
        children: [
          new TextRun({
            text: `Docente Titular: ${cover?.teacherName || planning?.contentJson?.sectionI?.teacherName || 'Docente Titular'}`,
            bold: true,
            size: 21,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 80 },
        children: [
          new TextRun({
            text: 'Nombre del Estudiante: ____________________________________________________',
            bold: true,
            size: 19,
            color: t.primary,
            font: 'Calibri',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: `Grupo: _________   Turno: _________   Ciclo Escolar: ${SCHOOL_YEAR}`,
            size: 19,
            color: C.mutedText,
            font: 'Calibri',
          }),
        ],
      }),
    ]),
  );

  return coverElements;
}

/**
 * Portadilla separadora de bloque formativo para el Compendio Semestral consolidado (blockIndex: 99).
 * Proporciona identidad visual propia a cada bloque (Bloque I, II y III) con su portada editorial V2
 * y el mapa de misiones que lo integran.
 */
function buildDocxBlockDividerSection(params: {
  blockNumber: number;
  blockName: string;
  subjectName: string;
  missions: MissionSection[];
  theme: DocxDisciplinaryTheme;
  coverScene?: DocxResolvedEditorialScene | null;
}): (Paragraph | Table)[] {
  const { blockNumber, blockName, subjectName, missions, theme: t, coverScene } = params;
  const roman = blockNumber === 1 ? 'I' : blockNumber === 2 ? 'II' : blockNumber === 3 ? 'III' : String(blockNumber);
  const cleanBlockName = normalizeEditorialText(stripMarkdown(stripWorkbookTags(blockName)));
  const elements: (Paragraph | Table)[] = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 240, after: 60 },
      children: [
        new TextRun({
          text: `${normalizeEditorialText(stripMarkdown(stripWorkbookTags(subjectName))).toUpperCase()} · MCCEMS PUEBLA`,
          bold: true,
          size: 18,
          color: t.teal,
          font: 'Arial',
        }),
      ],
    }),
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: t.primary, type: ShadingType.CLEAR },
              borders: {
                top: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
                bottom: { style: BorderStyle.SINGLE, size: 24, color: t.accent },
                left: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
                right: { style: BorderStyle.SINGLE, size: 8, color: t.primary },
              },
              margins: { top: 200, bottom: 200, left: 240, right: 240 },
              children: [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 0, after: 60 },
                  children: [
                    new TextRun({
                      text: `BLOQUE FORMATIVO ${roman}`,
                      bold: true,
                      size: 36,
                      color: C.white,
                      font: 'Arial',
                    }),
                  ],
                }),
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 0, after: 0 },
                  children: [
                    new TextRun({
                      text: cleanBlockName,
                      size: 22,
                      color: 'F1F5F9',
                      font: 'Calibri',
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 180 }, children: [] }),
  ];

  if (coverScene) {
    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: CONTENT_W, type: WidthType.DXA },
                shading: { fill: C.white, type: ShadingType.CLEAR },
                borders: {
                  top: { style: BorderStyle.SINGLE, size: 8, color: t.accent },
                  bottom: { style: BorderStyle.SINGLE, size: 8, color: t.accent },
                  left: { style: BorderStyle.SINGLE, size: 4, color: C.border },
                  right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
                },
                margins: { top: 80, bottom: 80, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 40 },
                    children: [
                      new ImageRun({
                        data: coverScene.pngBuffer,
                        transformation: { width: 520, height: 260 },
                        type: 'png',
                      }),
                    ],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 0 },
                    children: [
                      new TextRun({
                        text: `Portadilla Bloque ${roman} · ${coverScene.alt}`,
                        italics: true,
                        size: 15,
                        color: C.mutedText,
                        font: 'Calibri',
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
      new Paragraph({ spacing: { after: 180 }, children: [] }),
    );
  }

  if (missions.length > 0) {
    const missionRows = missions.map((m, idx) => {
      const cleanTitle = finalizeVisibleText(
        sanitizeWorkbookTocTitle(m.title, m.sessionTopic),
        { fallback: `Misión ${idx + 1}`, ensurePeriod: false },
      );
      return new Paragraph({
        spacing: { before: 40, after: 60 },
        children: [
          new TextRun({
            text: `Misión ${idx + 1}: `,
            bold: true,
            size: 19,
            color: t.primary,
            font: 'Calibri',
          }),
          new TextRun({
            text: cleanTitle,
            size: 19,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      });
    });

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: CONTENT_W, type: WidthType.DXA },
                shading: { fill: t.tealBg, type: ShadingType.CLEAR },
                borders: thinBorder(t.teal),
                margins: { top: 140, bottom: 140, left: 220, right: 220 },
                children: [
                  new Paragraph({
                    spacing: { before: 0, after: 80 },
                    children: [
                      new TextRun({
                        text: `Ruta de Aprendizaje del Bloque ${roman}`,
                        bold: true,
                        size: 20,
                        color: t.primary,
                        font: 'Arial',
                      }),
                    ],
                  }),
                  ...missionRows,
                ],
              }),
            ],
          }),
        ],
      }),
    );
  }

  return elements;
}

/**
 * Construye la sección de créditos institucionales y atribuciones Creative Commons en DOCX (Fase V5).
 */
function buildDocxCreditsSection(
  uniqueAssets: ImageAsset[],
  coverOpts: BookCoverOptions,
  bookHash: string
): (Paragraph | Table)[] {
  const elements: (Paragraph | Table)[] = [];

  // Título
  elements.push(
    new Paragraph({
      spacing: { before: 240, after: 120 },
      children: [
        new TextRun({
          text: 'Créditos Institucionales y Atribuciones de Propiedad Intelectual',
          bold: true,
          size: 24, // 12pt
          color: C.navy,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 160 },
      children: [
        new TextRun({
          text: 'Cuaderno de Aprendizaje Activo diseñado e impreso en estricto apego a los principios del Marco Curricular Común de la Educación Media Superior (MCCEMS 2026-2027) y la Nueva Escuela Mexicana (NEM). Los recursos didácticos, esquemas formativos y materiales de apoyo integran derechos de autor y licenciamientos abiertos con fines exclusivamente educativos.',
          size: 18,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    })
  );

  // Atribuciones Openverse
  elements.push(
    new Paragraph({
      spacing: { before: 160, after: 80 },
      children: [
        new TextRun({
          text: 'Recursos Visuales y Atribuciones Creative Commons',
          bold: true,
          size: 20,
          color: C.midBlue,
          font: 'Calibri',
        }),
      ],
    })
  );

  if (uniqueAssets.length > 0) {
    const headerRow = new TableRow({
      tableHeader: true,
      children: [
        cell('Ref.', { w: 800, bold: true, fill: C.navy, color: C.white, size: 16 }),
        cell('Título de la Obra', { w: 3100, bold: true, fill: C.navy, color: C.white, size: 16 }),
        cell('Autor / Creador', { w: 2400, bold: true, fill: C.navy, color: C.white, size: 16 }),
        cell('Licencia CC', { w: 1540, bold: true, fill: C.navy, color: C.white, size: 16 }),
        cell('Fuente / Repositorio', { w: 2400, bold: true, fill: C.navy, color: C.white, size: 16 }),
      ],
    });

    const bodyRows = uniqueAssets.map((asset, idx) => {
      const cleanTitle = stripMarkdown(asset.title || 'Fotografía didáctica');
      const cleanCreator = stripMarkdown(asset.creator || 'Autor no especificado');
      const cleanLic = stripMarkdown(asset.license || 'CC BY-SA');
      const rawSource = asset.sourceUrl || asset.externalId || 'Openverse';
      let cleanSource = stripMarkdown(rawSource);
      try {
        if (cleanSource.startsWith('http://') || cleanSource.startsWith('https://')) {
          const parsed = new URL(cleanSource);
          cleanSource = `${parsed.hostname}${parsed.pathname.length > 15 ? parsed.pathname.slice(0, 15) + '...' : parsed.pathname}`;
        }
      } catch {
        if (cleanSource.length > 30) {
          cleanSource = `${cleanSource.slice(0, 27)}...`;
        }
      }
      return new TableRow({
        children: [
          cell(`Fig. ${idx + 1}`, { w: 800, bold: true, size: 16 }),
          cell(cleanTitle, { w: 3100, size: 16 }),
          cell(cleanCreator, { w: 2400, size: 16 }),
          cell(cleanLic, { w: 1540, size: 16 }),
          cell(cleanSource, { w: 2400, size: 16 }),
        ],
      });
    });

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        borders: thinBorder(),
        rows: [headerRow, ...bodyRows],
      })
    );
  } else {
    elements.push(
      new Paragraph({
        spacing: { after: 140 },
        children: [
          new TextRun({
            text: `Iconografía Vectorial Pedagógica: Todos los organizadores gráficos, diagramas de flujo y esquemas visuales integrados en este cuaderno didáctico fueron modelados y renderizados directamente por el motor didáctico ${getRuntimePlatformName()} bajo el Marco Curricular Común de la EMS.`,
            italics: true,
            size: 18,
            color: C.mutedText,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  // Directorio Institucional
  elements.push(
    new Paragraph({
      spacing: { before: 200, after: 80 },
      children: [
        new TextRun({
          text: 'Directorio Institucional y Producción Editorial',
          bold: true,
          size: 20,
          color: C.navy,
          font: 'Calibri',
        }),
      ],
    })
  );

  const credRows = [
    ['Dirección General:', 'Secretaría de Educación Pública del Estado de Puebla'],
    ['Subsecretaría:', 'Subsecretaría de Educación Media Superior'],
    ['Dirección de Área:', 'Dirección de Educación Media Superior'],
    ['Plataforma:', `Sistema Integral de Gestión Pedagógica y Docente Activa (${getRuntimePlatformName()})`],
    ['Plantel Educativo:', `${coverOpts.plantelNombre} (CCT: ${coverOpts.cct})`],
    [
      'Unidad de Aprendizaje:',
      coverOpts.blockIndex === 99
        ? `${coverOpts.uacName} · Compendio Semestral (Bloques I–III)`
        : `${coverOpts.uacName} · Bloque ${(coverOpts.blockIndex ?? 0) + 1}`,
    ],
    ['Docente Titular:', coverOpts.docente || 'Academia Docente'],
    ['Ciclo Escolar:', coverOpts.cicloEscolar || SCHOOL_YEAR],
  ];

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      borders: {
        top: { style: BorderStyle.NONE },
        bottom: { style: BorderStyle.NONE },
        left: { style: BorderStyle.NONE },
        right: { style: BorderStyle.NONE },
      },
      rows: credRows.map(([label, val]) =>
        new TableRow({
          children: [
            cell(label, { w: 3200, bold: true, color: C.navy, size: 16 }),
            cell(val, { w: CONTENT_W - 3200, size: 16 }),
          ],
        })
      ),
    })
  );

  // Sello SHA-256
  elements.push(
    new Paragraph({
      spacing: { before: 200, after: 40 },
      children: [
        new TextRun({
          text: 'Folio Digital de Autenticidad Criptográfica (SHA-256):',
          bold: true,
          size: 16,
          color: C.navy,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: bookHash,
          size: 14,
          color: C.mutedText,
          font: 'Courier New',
        }),
      ],
    })
  );

  return elements;
}

/**
 * Construye la sección de contraportada institucional en DOCX con QR y sello (Fase V2).
 */
function buildDocxContraportada(data: ContraportadaData): (Paragraph | Table)[] {
  const elements: (Paragraph | Table)[] = [];

  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 240, after: 80 },
      children: [
        new TextRun({
          text: `SISTEMA INTEGRAL DE GESTIÓN Y PLANEACIÓN DIDÁCTICA AUTÓNOMA (${getRuntimePlatformName()})`,
          bold: true,
          size: 20,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 240 },
      children: [
        new TextRun({
          text: 'FICHA DE ACREDITACIÓN CURRICULAR Y VALIDACIÓN INSTITUCIONAL',
          bold: true,
          size: 17,
          color: C.gold,
          font: 'Arial',
        }),
      ],
    })
  );

  const tableRows: TableRow[] = [
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.navy, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'PLANTEL', bold: true, size: 16, color: C.white, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: data.plantelNombre, bold: true, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'CLAVE C.C.T.', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: data.cct, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'SUBSISTEMA', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: `${stripMarkdown(stripWorkbookTags(data.subsystem))} · BACHILLERATO ESTATAL PUEBLA`, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'ASIGNATURA (UAC)', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: data.uacName, bold: true, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'SEMESTRE / CICLO', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: `${data.semestre} · CICLO ESCOLAR ${data.cicloEscolar}`, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'DOCENTE TITULAR', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: data.docente, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          width: { size: 3000, type: WidthType.DXA },
          shading: { fill: C.lightBg, type: ShadingType.CLEAR },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: 'PROYECTO PAEC', bold: true, size: 16, color: C.navy, font: 'Arial' }),
              ],
            }),
          ],
        }),
        new TableCell({
          width: { size: 6500, type: WidthType.DXA },
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: data.paecProjectName, size: 16, color: C.darkText, font: 'Calibri' }),
              ],
            }),
          ],
        }),
      ],
    }),
  ];

  elements.push(
    new Table({
      rows: tableRows,
      width: { size: 9500, type: WidthType.DXA },
      alignment: AlignmentType.CENTER,
      margins: { top: 100, bottom: 100, left: 140, right: 140 },
    })
  );

  // QR Code Image
  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 260, after: 100 },
      children: [
        new ImageRun({
          data: data.qrBuffer,
          transformation: { width: 140, height: 140 },
          type: 'png',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 60 },
      children: [
        new TextRun({
          text: 'FOLIO DE CONTROL CRIPTOGRÁFICO INSTITUCIONAL:',
          bold: true,
          size: 16,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 60 },
      children: [
        new TextRun({
          text: data.hash.slice(0, 36) + '...',
          size: 15,
          color: C.midBlue,
          font: 'Consolas',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 200 },
      children: [
        new TextRun({
          text: `Enlace de validación: ${data.verificationUrl}`,
          italics: true,
          size: 14,
          color: C.mutedText,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 100 },
      children: [
        new TextRun({
          text: 'Documento generado conforme a los lineamientos del MCCEMS 2026-2027 · MCCEMS Puebla.',
          size: 14,
          color: C.mutedText,
          font: 'Calibri',
        }),
      ],
    })
  );

  return elements;
}

function buildDocxPlantelComunidadSection(
  workbook: ActiveWorkTextbook,
  planning: Planning | null | undefined,
  theme?: DocxDisciplinaryTheme
): (Paragraph | Table)[] {
  const t = theme ?? resolveDocxDisciplinaryTheme(workbook.coverData?.subjectName || planning?.uacName || workbook.blockName);
  const elements: (Paragraph | Table)[] = [];

  elements.push(
    new Paragraph({
      spacing: { before: 180, after: 120 },
      children: [
        new TextRun({
          text: 'IDENTIDAD DEL PLANTEL Y VINCULACIÓN COMUNITARIA',
          bold: true,
          size: 28, // 14pt
          color: t.primary,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 200 },
      children: [
        new TextRun({
          text: `DIRECCIÓN DE BACHILLERATOS ESTATALES Y PREPARATORIA ABIERTA · MCCEMS ${SCHOOL_YEAR}`,
          bold: true,
          size: 18,
          color: t.accent,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 240 },
      children: [
        new TextRun({
          text: 'Ficha técnica de contextualización escolar y articulación didáctica del Proyecto de Aula, Escuela y Comunidad (PAEC):',
          size: 20,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    })
  );

  const identidad = identidadDelLibro(workbook, planning);
  const schoolName = stripMarkdown(stripWorkbookTags(identidad.schoolName));
  const cct = stripMarkdown(stripWorkbookTags(identidad.cct));
  const subsystem = stripMarkdown(stripWorkbookTags(workbook.subsystem || planning?.contentJson?.sectionI?.subsystem || 'BGE')).toUpperCase();
  const municipality = stripMarkdown(stripWorkbookTags(identidad.municipality));
  const teacherName = stripMarkdown(stripWorkbookTags(workbook.coverData?.teacherName || planning?.contentJson?.sectionI?.teacherName || 'Academia Docente del Plantel'));
  const subjectName = stripMarkdown(stripWorkbookTags(workbook.coverData?.subjectName || workbook.blockName || planning?.uacName || 'Formación Fundamental'));
  const semesterStr = workbook.coverData?.semester !== undefined ? `${workbook.coverData.semester}° Semestre` : 'Segundo Semestre';
  const paecProjectName = stripMarkdown(stripWorkbookTags(workbook.coverData?.paecProjectName || workbook.projectSection?.artifactName || planning?.paecContext || 'Transformación Productiva y Social Comunitaria'));
  const paecChallenge = stripMarkdown(stripWorkbookTags(workbook.projectSection?.communityUtility || planning?.paecContext || 'Atención prioritaria al desarrollo comunitario y sustentabilidad local.'));

  // Tabla 1: Ficha Institucional
  elements.push(
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            cell('Dato Institucional', { w: 3200, bold: true, fill: C.navy, color: C.white }),
            cell('Información Oficial Registrada', { w: 6400, bold: true, fill: C.navy, color: C.white }),
          ],
        }),
        new TableRow({ children: [cell('Plantel Educativo:', { bold: true, color: C.navy }), cell(schoolName)] }),
        new TableRow({ children: [cell('Clave CCT:', { bold: true, color: C.navy }), cell(cct)] }),
        new TableRow({ children: [cell('Subsistema:', { bold: true, color: C.navy }), cell(subsystem)] }),
        new TableRow({ children: [cell('Municipio / Región:', { bold: true, color: C.navy }), cell(municipality)] }),
        new TableRow({ children: [cell('Asignatura (UAC):', { bold: true, color: C.navy }), cell(subjectName)] }),
        new TableRow({ children: [cell('Semestre y Ciclo:', { bold: true, color: C.navy }), cell(`${semesterStr} · ${SCHOOL_YEAR}`)] }),
        new TableRow({ children: [cell('Docente Titular:', { bold: true, color: C.navy }), cell(teacherName)] }),
      ],
    }),
    new Paragraph({ spacing: { before: 240, after: 120 } })
  );

  // Tabla 2: Proyecto PAEC
  elements.push(
    new Paragraph({
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: 'Proyecto de Aula, Escuela y Comunidad (PAEC) — Eje Articulador Territorial:',
          bold: true,
          size: 20,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            cell('Eje del Proyecto Comunitario', { w: 3200, bold: true, fill: C.vino, color: C.white }),
            cell('Diagnóstico y Desafío Situado', { w: 6400, bold: true, fill: C.vino, color: C.white }),
          ],
        }),
        new TableRow({ children: [cell('Denominación del Proyecto:', { bold: true, color: C.vino }), cell(paecProjectName)] }),
        new TableRow({ children: [cell('Problemática / Desafío:', { bold: true, color: C.vino }), cell(paecChallenge)] }),
        new TableRow({
          children: [
            cell('Articulación Formativa:', { bold: true, color: C.vino }),
            cell('Las misiones didácticas de este libro activo proveen el andamiaje experimental y técnico para transformar positivamente la comunidad.'),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { before: 280, after: 160 } })
  );

  // Bloque de Firmas
  elements.push(
    new Paragraph({
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: 'Validación Colegiada y Autorización Escolar:',
          bold: true,
          size: 18,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            cell('Docente Titular de la UAC\n\n_______________________\nFirma y Fecha de Aplicación', { w: 3200, align: AlignmentType.CENTER }),
            cell('Presidente de Academia\n\n_______________________\nValidación Pedagógica Colegiada', { w: 3200, align: AlignmentType.CENTER }),
            cell('Dirección del Plantel\n\n_______________________\nSello Oficial CCT y Resguardo', { w: 3200, align: AlignmentType.CENTER }),
          ],
        }),
      ],
    })
  );

  return elements;
}

function buildDocxGlossaryTable(terms: GlossaryItem[]): (Paragraph | Table)[] {
  const elements: (Paragraph | Table)[] = [];

  elements.push(
    new Paragraph({
      spacing: { before: 200, after: 100 },
      children: [
        new TextRun({
          text: 'GLOSARIO CONCEPTUAL CLAVE DE LA MISIÓN (MCCEMS)',
          bold: true,
          size: 19,
          color: C.vino,
          font: 'Arial',
        }),
      ],
    })
  );

  const rows: TableRow[] = [
    new TableRow({
      children: [
        cell('Término Clave', { w: 2800, bold: true, fill: C.vino, color: C.white }),
        cell('Definición y Contexto Operativo', { w: 6800, bold: true, fill: C.vino, color: C.white }),
      ],
    }),
  ];

  for (const item of terms) {
    rows.push(
      new TableRow({
        children: [
          cell(item.term, { bold: true, color: C.navy }),
          cell(item.definition),
        ],
      })
    );
  }

  elements.push(
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows,
    }),
    new Paragraph({ spacing: { after: 160 } })
  );

  return elements;
}

/**
 * Glosario compacto para el sidebar DOCX (paridad con el widget de glosario del PDF).
 * Apila término + definición en una caja estrecha en vez de una tabla ancha.
 */
function buildDocxSidebarGlossary(terms: GlossaryItem[], targetWidth: number = SIDEBAR_CARD_W): (Paragraph | Table)[] {
  const children: Paragraph[] = [
    new Paragraph({
      spacing: { before: 20, after: 40 },
      children: [
        new TextRun({
          text: 'GLOSARIO CLAVE',
          bold: true,
          size: 14,
          color: C.vino,
          font: 'Arial',
        }),
      ],
    }),
  ];
  const limited = terms.slice(0, 4);
  for (const item of limited) {
    children.push(
      new Paragraph({
        spacing: { before: 20, after: 10 },
        children: [
          new TextRun({ text: item.term, bold: true, size: 14, color: C.navy, font: 'Calibri' }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 40, line: 264 },
        children: [
          new TextRun({ text: item.definition, size: 12, color: C.darkText, font: 'Calibri' }),
        ],
      })
    );
  }

  const table = new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: targetWidth, type: WidthType.DXA },
            shading: { fill: 'FDF2F5', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.SINGLE, size: 16, color: C.vino },
              right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
            },
            margins: { top: 80, bottom: 80, left: 140, right: 100 },
            children,
          }),
        ],
      }),
    ],
  });

  return [table, new Paragraph({ spacing: { after: 100 } })];
}

async function buildDocxMissionQrBox(verificationUrl: string, hashMission: string): Promise<Table> {
  let qrBuffer: Buffer | null = null;
  try {
    qrBuffer = await QRCode.toBuffer(verificationUrl, {
      type: 'png',
      margin: 1,
      width: 140,
      color: { dark: '#1F3864', light: '#FFFFFF' },
    });
  } catch (err) {
    logger.warn('[docx-workbook-renderer] Error generando QR de misión:', err);
  }

  const qrCellChildren: Paragraph[] = [];
  if (qrBuffer) {
    qrCellChildren.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new ImageRun({
            data: qrBuffer,
            transformation: { width: 75, height: 75 },
            type: 'png',
          }),
        ],
      })
    );
  } else {
    qrCellChildren.push(new Paragraph({ text: '[QR]' }));
  }

  const textCellChildren: Paragraph[] = [
    new Paragraph({
      spacing: { before: 40, after: 40 },
      children: [
        new TextRun({
          text: 'VERIFICACIÓN Y TRAZABILIDAD CURRICULAR (MCCEMS)',
          bold: true,
          size: 17,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 40 },
      children: [
        new TextRun({
          text: 'Verifica este material didáctico · Escanea el código QR para constatar la autoría oficial docente y trazabilidad formativa según los lineamientos de la Nueva Escuela Mexicana.',
          size: 15,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { ...PARA_SPACING },
      children: [
        new TextRun({
          text: `Sello Digital: ${hashMission.slice(0, 24)}... · MCCEMS Puebla · ${SCHOOL_YEAR}`,
          italics: true,
          size: 13,
          color: C.mutedText,
          font: 'Consolas',
        }),
      ],
    }),
  ];

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: 1800, type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            shading: { fill: C.lightBg, type: ShadingType.CLEAR, color: 'auto' },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.SINGLE, size: 16, color: C.navy },
              right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
            },
            children: qrCellChildren,
          }),
          new TableCell({
            width: { size: 7800, type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            shading: { fill: C.lightBg, type: ShadingType.CLEAR, color: 'auto' },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
              right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
            },
            children: textCellChildren,
          }),
        ],
      }),
    ],
  });
}

function buildTableOfContents(
  workbook: ActiveWorkTextbook,
  theme?: DocxDisciplinaryTheme
): (Paragraph | Table)[] {
  const t = theme ?? resolveDocxDisciplinaryTheme(workbook.coverData?.subjectName || workbook.blockName);
  const items: (Paragraph | Table)[] = [
    new Paragraph({
      spacing: { before: 200, after: 200 },
      children: [
        new TextRun({
          text: 'ÍNDICE DE MISIONES FORMATIVAS',
          bold: true,
          size: 32, // 16pt
          color: t.primary,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 300 },
      children: [
        new TextRun({
          text: 'El presente libro de trabajo activo está estructurado en misiones didácticas progresivas diseñadas para acompañar cada sesión en el aula y taller.',
          size: 22,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  const rows: TableRow[] = [
    new TableRow({
      children: [
        cell('Misión', { w: 1500, bold: true, fill: t.primary, color: C.white }),
        cell('Título y Desafío Didáctico', { w: 5500, bold: true, fill: t.primary, color: C.white }),
        cell('Sesiones Cubiertas', { w: 2200, bold: true, fill: t.primary, color: C.white }),
        cell('Páginas Est.', { w: 1500, bold: true, fill: t.primary, color: C.white, align: AlignmentType.CENTER }),
      ],
    }),
  ];

  const tocItems =
    workbook.tableOfContents ||
    workbook.missions.map((m, i) => {
      const cov = m.coveredSessions;
      const range = cov && cov.length > 0
        ? (cov.length === 1 ? `Sesión ${cov[0]}` : `Sesiones ${cov[0]} a ${cov[cov.length - 1]}`)
        : `Sesiones ${i * 2 + 1} a ${i * 2 + 2}`;
      return {
        missionIndex: i + 1,
        title: m.title,
        sessionsRange: range,
        pageEstimate: cov && cov.length > 2 ? Math.max(6, cov.length * 2) : 6,
      };
    });

  tocItems.forEach((item) => {
    const matchedMission = workbook.missions.find((m) => m.missionIndex === item.missionIndex);
    const cleanTitle = stripMarkdown(stripWorkbookTags(
      sanitizeWorkbookTocTitle(item.title, matchedMission?.sessionTopic)
    ));
    rows.push(
      new TableRow({
        children: [
          cell(item.missionIndex > 0 ? `Misión ${item.missionIndex}` : 'Bloque', {
            bold: true,
            color: item.missionIndex > 0 ? C.midBlue : C.navy,
          }),
          cell(cleanTitle),
          cell(stripMarkdown(stripWorkbookTags(item.sessionsRange || ''))),
          cell(`${item.pageEstimate} págs.`, { align: AlignmentType.CENTER }),
        ],
      })
    );
  });

  if (workbook.projectSection) {
    rows.push(
      new TableRow({
        children: [
          cell('Proyecto PAEC', { bold: true, color: C.navy }),
          cell(workbook.projectSection.artifactName || 'Proyecto Integrador Comunitario'),
          cell('Fases 1 y 2'),
          cell('—', { align: AlignmentType.CENTER }),
        ],
      })
    );
  }

  if (workbook.evaluationSection) {
    rows.push(
      new TableRow({
        children: [
          cell('Evaluación NEM', { bold: true, color: C.navy }),
          cell('Evaluación Formativa y Autovaloración'),
          cell('Sumativa'),
          cell('—', { align: AlignmentType.CENTER }),
        ],
      })
    );
  }

  items.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows,
    })
  );

  return items;
}

/**
 * 1. Tabla Comparativa DOCX: renderiza pares comparativos o cuadros de contraste
 */
function buildDocxComparisonTable(compTable: ComparisonTableData): (Paragraph | Table)[] {
  // H-10: 2 columnas con ancho 30/70 (o 70/30) cuando una concentra >60 % del texto; 50/50 si están equilibradas
  const [cmpW0, cmpW1] = computeProportionalWidths(CONTENT_W, [
    [compTable.headers[0], ...compTable.rows.map((r) => r[0])],
    [compTable.headers[1], ...compTable.rows.map((r) => r[1])],
  ]);
  const rows: TableRow[] = [
    new TableRow({
      children: [
        cell(compTable.headers[0], { w: cmpW0, bold: true, fill: C.midBlue, color: C.white }),
        cell(compTable.headers[1], { w: cmpW1, bold: true, fill: C.midBlue, color: C.white }),
      ],
    }),
  ];

  compTable.rows.forEach((r, idx) => {
    const rowBg = idx % 2 === 1 ? C.lightBg : C.white;
    rows.push(
      new TableRow({
        children: [
          cell(r[0], { w: cmpW0, bold: true, fill: rowBg }),
          cell(r[1], { w: cmpW1, fill: rowBg }),
        ],
      })
    );
  });

  const result: (Paragraph | Table)[] = [];
  if (compTable.title) {
    result.push(
      new Paragraph({
        spacing: { before: 180, after: 80 },
        children: [
          new TextRun({
            text: compTable.title,
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Arial',
          }),
        ],
      })
    );
  }

  result.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows,
    })
  );

  if (compTable.caption) {
    const rawCaption = compTable.caption.trim();
    const cleanCaption = rawCaption.length > 120 ? `${rawCaption.slice(0, 117)}...` : rawCaption;
    result.push(
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { before: 60, after: 120 },
        children: [
          new TextRun({
            text: cleanCaption,
            italics: true,
            size: 16,
            color: C.mutedText,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  return result;
}

/**
 * 2. Cajas de Llamado (Callout Box) DOCX: tarjeta con fondo suave y cinta lateral
 */
function buildDocxCalloutBox(
  callout: Partial<CalloutBoxData> & { title: string; body?: string },
  targetWidth: number = CONTENT_W
): Table {
  const accentHex = (callout.accent || '#2563eb').replace('#', '');
  const bgHex = (callout.bgHex || 'EFF6FF').replace('#', '');

  const cleanTitle = stripMarkdown(callout.title).toUpperCase();
  const cleanBody = stripMarkdown(callout.body || callout.content);
  const cleanTakeaway = callout.keyTakeaway ? stripMarkdown(callout.keyTakeaway) : '';

  const childrenParagraphs: Paragraph[] = [
    new Paragraph({
      spacing: { before: 60, after: 60 },
      children: [
        new TextRun({
          text: `[ ${callout.icon || '•'} ${cleanTitle} ]`,
          bold: true,
          size: 18,
          color: accentHex,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.JUSTIFIED,
      spacing: { after: cleanTakeaway ? 60 : 60, line: 320 },
      children: [
        new TextRun({
          text: cleanBody,
          size: 20,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  if (cleanTakeaway) {
    childrenParagraphs.push(
      new Paragraph({
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: `• Clave: ${cleanTakeaway}`,
            bold: true,
            italics: true,
            size: 18,
            color: accentHex,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  return new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: targetWidth, type: WidthType.DXA },
            // ShadingType.CLEAR + fill es la forma canónica de fondo sólido en Word (SOLID pintaría el color de primer plano).
            shading: { fill: bgHex, type: ShadingType.CLEAR, color: 'auto' },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
              left: { style: BorderStyle.SINGLE, size: 48, color: accentHex },
              right: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
            },
            margins: { top: 120, bottom: 120, left: 180, right: 180 },
            children: childrenParagraphs,
          }),
        ],
      }),
    ],
  });
}

/**
 * 2b. Widgets visuales con paridad PDF: IDEA FUERZA, ESTUDIO ACTIVO, MISIÓN SÍNTESIS (F-70)
 */
function buildDocxIdeaFuerzaBox(analogy: string, targetWidth: number = SIDEBAR_CARD_W): Table {
  return buildDocxCalloutBox({
    type: 'idea_clave',
    title: 'IDEA FUERZA: ANALOGÍA FÍSICA COTIDIANA',
    icon: '⚡',
    body: analogy,
    accent: 'B45309',
    bgHex: 'FEF3C7',
    keyTakeaway: 'Vincula este principio intuitivo con el modelo matemático o experimental formal.',
  }, targetWidth);
}

function buildDocxStudyTipBox(tip?: string, targetWidth: number = SIDEBAR_CARD_W): Table {
  return buildDocxCalloutBox({
    type: 'tip_taller',
    title: 'ESTUDIO ACTIVO: CONSEJO METACOGNITIVO',
    icon: '💡',
    body: tip || 'Registra tus observaciones de inmediato y contrasta los datos empíricos con la teoría antes de emitir conclusiones.',
    accent: '0369A1',
    bgHex: 'E0F2FE',
    keyTakeaway: 'La autorregulación y la contrastación constante garantizan el aprendizaje profundo.',
  }, targetWidth);
}

function buildDocxMissionSynthesisBox(missionNumber: number, targetWidth: number = SIDEBAR_CARD_W): Table {
  return buildDocxCalloutBox({
    type: 'pro_tip',
    title: `MISIÓN ${missionNumber} · SÍNTESIS Y CONSOLIDACIÓN`,
    icon: '📌',
    body: 'Integra los hallazgos del modelado docente, la práctica colaborativa y tus retos autónomos en tu portafolio de evidencias de aprendizaje.',
    accent: '1E3A8A',
    bgHex: 'F1F5F9',
    keyTakeaway: 'Evidencia lista para evaluación formativa y retroalimentación docente NEM.',
  }, targetWidth);
}

/**
 * 2c. Badge superior del sidebar lateral (F-70: Paridad con drawSidebarHeaderBadge en column-flow-manager)
 */
function buildDocxSidebarHeaderBadge(
  title: string,
  subtitle: string,
  accentHex: string = '1E3A8A',
  targetWidth: number = SIDEBAR_CARD_W
): Table {
  return new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: targetWidth, type: WidthType.DXA },
            shading: { fill: 'F8FAFC', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 12, color: accentHex.replace('#', '') },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
            },
            margins: { top: 80, bottom: 80, left: 100, right: 100 },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 20 },
                children: [
                  new TextRun({
                    text: title.toUpperCase(),
                    bold: true,
                    size: 16,
                    color: accentHex.replace('#', ''),
                    font: 'Arial',
                  }),
                ],
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 0 },
                children: [
                  new TextRun({
                    text: subtitle,
                    italics: true,
                    size: 14,
                    color: '64748B',
                    font: 'Calibri',
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

/**
 * 2d. Layout editorial de 2 columnas (70% principal / 30% sidebar) con línea separadora vertical (F-70).
 * Emula la diagramación lateral de column-flow-manager.ts del PDF en DOCX.
 * FIX MULTIPÁGINA: el contenido principal se trocea en filas de ~6 elementos con `cantSplit`,
 * de modo que NINGUNA fila se estira por 2+ páginas. El sidebar aparece solo en la primera fila.
 */
function buildDocxTwoColumnLayout(
  mainChildren: (Paragraph | Table)[],
  sidebarChildren: (Paragraph | Table)[],
  leftWidth: number = LAYOUT_LEFT_W,
  rightWidth: number = LAYOUT_RIGHT_W
): Table {
  const CHUNK_SIZE = 6;
  const chunks: (Paragraph | Table)[][] = [];
  for (let i = 0; i < mainChildren.length; i += CHUNK_SIZE) {
    chunks.push(mainChildren.slice(i, i + CHUNK_SIZE));
  }
  if (chunks.length === 0) chunks.push([]);

  const leftCell = (children: (Paragraph | Table)[]): TableCell =>
    new TableCell({
      width: { size: leftWidth, type: WidthType.DXA },
      margins: { top: 60, bottom: 60, left: 0, right: 140 },
      borders: {
        top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        bottom: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        right: { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1' }, // Separador vertical idéntico al PDF
      },
      children: children.length > 0 ? children : [new Paragraph({})],
    });

  const rightCell = (children: (Paragraph | Table)[]): TableCell =>
    new TableCell({
      width: { size: rightWidth, type: WidthType.DXA },
      margins: { top: 60, bottom: 60, left: 140, right: 0 },
      borders: {
        top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        bottom: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
        right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
      },
      children: children.length > 0 ? children : [new Paragraph({})],
    });

  const rows = chunks.map(
    (chunk, idx) =>
      new TableRow({
        cantSplit: true, // La fila nunca cruza páginas: evita columnas eternas de 2+ páginas
        children: [
          leftCell(chunk),
          rightCell(idx === 0 && sidebarChildren.length > 0 ? sidebarChildren : []),
        ],
      })
  );

  return new Table({
    width: { size: leftWidth + rightWidth, type: WidthType.DXA },
    rows,
  });
}

/**
 * Umbral de palabras por encima del cual un bloque dejaría de usar 2 columnas.
 * Fijado a Infinity para forzar SIEMPRE layout de 2 columnas 70/30 (paridad con el PDF,
 * que nunca colapsa). El sidebar se llena con equipo + herramientas digitales + widgets.
 */
const TWO_COLUMN_WORD_LIMIT = Infinity;

/** Cuenta palabras aproximadas de textos sueltos o listas de textos (ignora vacíos). */
function countWords(...texts: Array<string | readonly string[] | null | undefined>): number {
  let total = 0;
  for (const t of texts) {
    if (!t) continue;
    const parts = typeof t === 'string' ? [t] : t;
    for (const p of parts) {
      if (typeof p !== 'string') continue;
      const trimmed = p.trim();
      if (trimmed.length > 0) total += trimmed.split(/\s+/).length;
    }
  }
  return total;
}

/**
 * Layout adaptativo (H-6): con texto largo la columna principal se renderiza a ancho completo
 * y los widgets del sidebar se apilan debajo como cajas inline; con texto corto se usan 2 columnas 70/30.
 */
function buildDocxAdaptiveLayout(
  mainChildren: (Paragraph | Table)[],
  sidebarChildren: (Paragraph | Table)[],
  wide: boolean
): (Paragraph | Table)[] {
  if (!wide) return [buildDocxTwoColumnLayout(mainChildren, sidebarChildren)];
  return [
    ...mainChildren,
    ...sidebarChildren.flatMap((child) => [child, new Paragraph({ spacing: { after: 80 }, children: [] })]),
  ];
}

/**
 * Ficha Técnica de Equipamiento / Material Didáctico DOCX (Nivel 1 Contextual)
 */
function buildDocxEquipmentCard(
  equipmentVisual: ResolvedEquipmentVisual,
  targetWidth: number = CONTENT_W
): (Paragraph | Table)[] {
  const { detected, buffer, caption, format } = equipmentVisual;
  const imgW = Math.min(170, Math.floor(targetWidth * 0.32) - 40);
  const imageRun = new ImageRun({
    data: buffer,
    transformation: { width: imgW, height: Math.round(imgW * 0.7) },
    type: format.toLowerCase() === 'png' ? 'png' : 'jpg',
  });

  const textParagraphs: Paragraph[] = [
    new Paragraph({
      spacing: { before: 40, after: 30 },
      children: [
        new TextRun({
          text: `[ FICHA TÉCNICA · ${detected.category.toUpperCase().replace(/_/g, ' ')} ]`,
          bold: true,
          size: 16,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 40 },
      children: [
        new TextRun({
          text: detected.name.toUpperCase(),
          bold: true,
          size: 20,
          color: C.midBlue,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.JUSTIFIED,
      spacing: { after: 40, line: 300 },
      children: [
        new TextRun({
          text: `Función didáctica: ${detected.technicalRole}`,
          size: 18,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  if (detected.safetyRule) {
    textParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 40 },
        children: [
          new TextRun({
            text: `⚠️ Seguridad y Protocolo: ${detected.safetyRule}`,
            bold: true,
            italics: true,
            size: 16,
            color: C.gold,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  textParagraphs.push(
    new Paragraph({
      spacing: { ...PARA_SPACING },
      children: [
        new TextRun({
          text: caption,
          italics: true,
          size: 14,
          color: C.mutedText,
          font: 'Calibri',
        }),
      ],
    })
  );

  const table = new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: Math.floor(targetWidth * 0.32), type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            shading: { fill: C.white, type: ShadingType.CLEAR, color: 'auto' },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.SINGLE, size: 16, color: C.navy },
              right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
            },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [imageRun],
              }),
            ],
          }),
          new TableCell({
            width: { size: Math.floor(targetWidth * 0.68), type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            shading: { fill: C.lightBg, type: ShadingType.CLEAR, color: 'auto' },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
              right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
            },
            children: textParagraphs,
          }),
        ],
      }),
    ],
  });

  return [
    table,
    new Paragraph({ spacing: { after: 120 } }),
  ];
}

/**
 * Tarjeta "HERRAMIENTA DIGITAL · MCCEMS" (GeoGebra + QR) para el sidebar DOCX.
 * Paridad con drawDigitalToolCardWidget del PDF.
 */
async function buildDocxDigitalToolCard(
  tool: DigitalTool,
  targetWidth: number = SIDEBAR_CARD_W
): Promise<(Paragraph | Table)[]> {
  const ACCENT_DIGITAL = '2563EB';
  let qrRun: ImageRun | null = null;
  try {
    const qrBuf = await generateToolQrPng(tool.url);
    qrRun = new ImageRun({
      data: qrBuf,
      transformation: { width: 62, height: 62 },
      type: 'png',
    });
  } catch {
    qrRun = null;
  }

  const textW = Math.floor(targetWidth * 0.62);
  const qrW = Math.floor(targetWidth * 0.38);

  const leftCellChildren: Paragraph[] = [
    new Paragraph({
      spacing: { before: 20, after: 40 },
      children: [
        new TextRun({
          text: 'HERRAMIENTA DIGITAL · MCCEMS',
          bold: true,
          size: 13,
          color: ACCENT_DIGITAL,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 30 },
      children: [
        new TextRun({
          text: tool.name,
          bold: true,
          size: 18,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 30 },
      children: [
        new TextRun({
          text: tool.platforms.join(' · '),
          size: 12,
          color: C.mutedText,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 30, line: 276 },
      children: [
        new TextRun({
          text: tool.description,
          size: 14,
          color: C.darkText,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 10 },
      children: [
        new TextRun({
          text: 'Escanea el QR para interactuar',
          bold: true,
          size: 12,
          color: ACCENT_DIGITAL,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  const table = new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: textW, type: WidthType.DXA },
            shading: { fill: 'F4F6FA', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.SINGLE, size: 16, color: ACCENT_DIGITAL },
              right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
            },
            margins: { top: 80, bottom: 80, left: 140, right: 80 },
            children: leftCellChildren,
          }),
          new TableCell({
            width: { size: qrW, type: WidthType.DXA },
            shading: { fill: 'F4F6FA', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: C.border },
              left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
              right: { style: BorderStyle.SINGLE, size: 4, color: C.border },
            },
            margins: { top: 80, bottom: 80, left: 60, right: 100 },
            verticalAlign: VerticalAlign.CENTER,
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: qrRun ? [qrRun] : [],
              }),
            ],
          }),
        ],
      }),
    ],
  });

  return [table, new Paragraph({ spacing: { after: 100 } })];
}

/**
 * Separador vertical previo a encabezados de sección (H-2): 10pt de aire antes de cada bloque nuevo.
 */
function sectionGap(): Paragraph {
  return new Paragraph({ spacing: { before: SECTION_GAP_BEFORE, after: 0 }, children: [] });
}

/**
 * Oscurece un color hex (RRGGBB) multiplicando sus canales; usado para el filete inferior del ribbon.
 */
function darkenHex(hex: string, factor = 0.72): string {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return clean;
  const ch = [0, 2, 4].map((i) =>
    Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(i, i + 2), 16) * factor)))
      .toString(16)
      .padStart(2, '0')
  );
  return ch.join('').toUpperCase();
}

/**
 * 3. Cintas de Encabezado de Sección DOCX (paridad con los ribbons del PDF):
 *    fondo sólido de color temático, texto blanco y badge con fondo contrastante.
 */
function buildDocxSectionHeader(
  title: string,
  colorHex: string = C.navy,
  badge?: string,
  targetWidth: number = CONTENT_W
): Table {
  const accent = colorHex.replace('#', '');
  const lightBg = 'F4F6FA'; // caja clara tipo tarjeta (paridad con el ribbon del PDF)

  const runs: TextRun[] = [
    new TextRun({
      text: title.toUpperCase(),
      bold: true,
      size: 22,
      color: accent,
      font: 'Arial',
    }),
  ];
  if (badge) {
    runs.push(
      new TextRun({ text: '   ', size: 18, font: 'Calibri' }),
      new TextRun({
        text: ` ${badge.toUpperCase()} `,
        bold: true,
        size: 15,
        color: 'FFFFFF',
        font: 'Calibri',
        shading: { type: ShadingType.CLEAR, fill: accent, color: 'auto' },
      })
    );
  }

  return new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: targetWidth, type: WidthType.DXA },
            shading: { fill: lightBg, type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
              bottom: { style: BorderStyle.SINGLE, size: 8, color: accent },
              left: { style: BorderStyle.SINGLE, size: 36, color: accent },
              right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
            },
            margins: { top: 130, bottom: 130, left: 240, right: 220 },
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                alignment: AlignmentType.LEFT,
                children: runs,
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

function getSessionMetaFromSequence(
  sequenceJson: Record<number, SecuenciaBloque> | null | undefined,
  sessionNum: number,
  blockIndex?: number,
  fallbackPhase: string = 'Desarrollo',
  fallbackTitle: string = ''
): { phase: string; title: string; teachingActivity?: string; learningActivity?: string; evidence?: string; evaluation?: string } {
  if (sequenceJson && typeof sequenceJson === 'object') {
    let targetBlock: SecuenciaBloque | undefined;
    if (blockIndex !== undefined && sequenceJson[blockIndex]) {
      targetBlock = sequenceJson[blockIndex];
    } else if (blockIndex === undefined && Object.keys(sequenceJson).length === 1) {
      const singleKey = Number(Object.keys(sequenceJson)[0]);
      targetBlock = sequenceJson[singleKey];
    }

    if (targetBlock && Array.isArray(targetBlock.sessions)) {
      const match = targetBlock.sessions.find((s) => s.sessionNum === sessionNum);
      if (match) {
        return {
          phase: match.phase || fallbackPhase,
          title: match.title || fallbackTitle,
          teachingActivity: match.teachingActivity,
          learningActivity: match.learningActivity,
          evidence: match.evidence,
          evaluation: match.evaluation,
        };
      }
    }
  }
  return {
    phase: fallbackPhase,
    title: fallbackTitle,
  };
}

type SessionMeta = ReturnType<typeof getSessionMetaFromSequence>;

function getPhaseColorHex(phase: string): string {
  const p = (phase || '').toLowerCase();
  if (p.includes('apertura')) return '1B6B8A';
  if (p.includes('cierre') || p.includes('conclusi')) return '6B3A1B';
  return '1B6B3A';
}

function distributeItems<T>(items: T[], bucketCount: number): T[][] {
  const count = Math.max(1, bucketCount);
  const buckets: T[][] = Array.from({ length: count }, () => []);
  if (!items || items.length === 0 || bucketCount <= 0) return buckets;
  items.forEach((item, idx) => {
    buckets[idx % count].push(item);
  });
  return buckets;
}

function extractTaskStrings(rawText: string, defaultTaskCount: number = 3): string[] {
  if (!rawText) return [];
  const cleanText = stripMarkdown(rawText);
  if (!cleanText) return [];
  const lines = cleanText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tasks: string[] = [];

  for (const line of lines) {
    const taskMatch = line.match(/^(\d+[\.\)]|[-*•])\s*(.+)$/);
    if (taskMatch && taskMatch[2].length > 10) {
      tasks.push(taskMatch[2]);
    }
  }

  if (tasks.length === 0) {
    for (const line of lines) {
      if (line.length > 25 && !line.startsWith('#')) {
        tasks.push(line);
      }
      if (tasks.length >= defaultTaskCount) break;
    }
  }
  return tasks;
}

/**
 * Convierte texto multipárrafo (separado por \n\n) en párrafos DOCX individuales
 * con espaciado editorial, en paridad con parseParagraphs del PDF (printMainParagraph).
 * Protege "Paso N:", listas numeradas y viñetas forzando salto de párrafo antes.
 */
function buildDocxBodyParagraphs(
  rawText: string | null | undefined,
  options: {
    size?: number;
    color?: string;
    font?: string;
    alignment?: (typeof AlignmentType)[keyof typeof AlignmentType];
    line?: number;
    after?: number;
    before?: number;
  } = {}
): Paragraph[] {
  const cleanText = stripMarkdown(rawText || '');
  if (!cleanText) return [];

  const {
    size = 22,
    color = C.darkText,
    font = 'Calibri',
    alignment = AlignmentType.JUSTIFIED,
    line = 360,
    after = 200,
    before = 0,
  } = options;

  // Proteger inicios de paso/lista/viñeta forzando salto de párrafo (paridad PDF parseParagraphs)
  const protectedText = cleanText
    .replace(/(?:^|\n|\.\s+)(Paso\s+\d+\s*[:\-])/gi, '\n\n$1')
    .replace(/(?:^|\n)(\d+[\.\)]\s+)/g, '\n\n$1')
    .replace(/(?:^|\n)([•\-\*]\s+)/g, '\n\n$1');

  // Dividir por saltos simples O dobles (\n también separa párrafos en prosa)
  const initialParagraphs = protectedText
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  // Partir Muros de texto: un párrafo muy largo se divide en trozos por oraciones
  const MAX_PARA_CHARS = 480;
  const rawParagraphs: string[] = [];
  for (const p of initialParagraphs) {
    if (p.length <= MAX_PARA_CHARS) {
      rawParagraphs.push(p);
      continue;
    }
    const sentences = p.split(/(?<=[.!?])\s+/).filter(Boolean);
    let buf = '';
    for (const s of sentences) {
      if (buf && buf.length + s.length + 1 > MAX_PARA_CHARS) {
        rawParagraphs.push(buf.trim());
        buf = s;
      } else {
        buf = buf ? `${buf} ${s}` : s;
      }
    }
    if (buf.trim()) rawParagraphs.push(buf.trim());
  }

  return rawParagraphs.map(
    (p, idx) =>
      new Paragraph({
        alignment,
        spacing: {
          before: idx === 0 ? before : 0,
          after,
          line,
        },
        children: [new TextRun({ text: p, size, color, font })],
      })
  );
}

/** Etiqueta de fase de sesión (INICIO / DESARROLLO / CIERRE) con fondo suave — ancla visual dentro de cada sesión. */
function buildDocxSessionPhaseLabel(label: string, colorHex: string): Paragraph {
  return new Paragraph({
    spacing: { before: 120, after: 60 },
    shading: { fill: 'F1F5F9', type: ShadingType.CLEAR },
    border: { left: { style: BorderStyle.SINGLE, size: 24, color: colorHex } },
    children: [
      new TextRun({ text: `  ${label}`, bold: true, size: 19, color: colorHex, font: 'Arial' }),
    ],
  });
}

/** Línea de estudiante: lead en negrita + cuerpo justificado (voz al estudiante, sin etiqueta de rol). */
function buildDocxStudentLead(lead: string, text: string, after: number = 120): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after, line: 340 },
    children: [
      new TextRun({ text: `${lead} `, bold: true, size: 21, color: C.navy, font: 'Calibri' }),
      new TextRun({ text, size: 21, color: C.darkText, font: 'Calibri' }),
    ],
  });
}

/** Ítem de autoevaluación / checklist (viñeta con casilla) justificado. */
function buildDocxCheckItem(text: string): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: 60, line: 320 },
    indent: { left: 240 },
    children: [
      new TextRun({ text: '☐ ', size: 21, color: C.navy, font: 'Calibri' }),
      new TextRun({ text, size: 21, color: C.darkText, font: 'Calibri' }),
    ],
  });
}

/** Recurso de ampliación (título + URL resiliente sin 404) como línea justificada. */
function buildDocxResourceLine(titulo: string, url: string, tipo: string): Paragraph {
  const icono = tipo === 'video' ? '🎬' : tipo === 'lectura' ? '📄' : '🌐';
  const rawUrl = (url || '').trim();
  let safeUrl = rawUrl;
  if (isUnusableResourceUrl(rawUrl)) {
    const curated = pickCuratedResourceForText(
      `${titulo} ${tipo}`,
      tipo === 'video' ? 'video' : tipo === 'lectura' ? 'lectura' : 'web'
    );
    safeUrl = curated.url;
  }
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: 40, line: 300 },
    indent: { left: 240 },
    children: [
      new TextRun({ text: `${icono} `, size: 20, font: 'Calibri' }),
      new TextRun({ text: titulo, size: 20, color: C.darkText, font: 'Calibri' }),
      new TextRun({ text: ` — ${safeUrl}`, size: 18, color: '2563EB', font: 'Calibri' }),
    ],
  });
}

/** Divide texto en oraciones útiles (>= 40 chars) para rotar contenido entre sesiones. */
function splitIntoSentences(text: string | null | undefined): string[] {
  return (text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 40);
}

/** Selecciona una oración rotando por índice de sesión (garantiza variedad entre sesiones intermedias). */
function rotateSentence(sentences: string[], sessionIdx: number): string {
  if (sentences.length === 0) return '';
  return sentences[sessionIdx % sentences.length];
}

function buildDocxSingleTask(
  taskText: string,
  taskIdx: number,
  targetWidth: number = CONTENT_W,
  pista?: string
): (Paragraph | Table)[] {
  const taskChildren: (TextRun | TextRun[])[] = [
    new TextRun({ text: `[  ] Tarea ${taskIdx}: `, bold: true, size: 21, color: C.darkText, font: 'Calibri' }),
    new TextRun({ text: taskText, size: 21, color: C.darkText, font: 'Calibri' }),
  ];
  const taskParagraphs: Paragraph[] = [
    new Paragraph({
      alignment: AlignmentType.JUSTIFIED,
      spacing: { before: SECTION_GAP_BEFORE, after: pista ? 40 : 120 },
      children: taskChildren as never,
    }),
  ];
  if (pista && pista.trim()) {
    taskParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 120 },
        indent: { left: 240 },
        children: [
          new TextRun({ text: '💡 Pista: ', bold: true, size: 19, color: '64748B', font: 'Calibri' }),
          new TextRun({ text: pista.trim(), size: 19, color: '64748B', italics: true, font: 'Calibri' }),
        ],
      })
    );
  }
  return [
    ...taskParagraphs,
    new Table({
      width: { size: targetWidth, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: targetWidth, type: WidthType.DXA },
              shading: { fill: 'FAFAFA', type: ShadingType.CLEAR },
              borders: dottedBorder(),
              margins: cellPadding(),
              children: [
                new Paragraph({
                  spacing: { before: 40, after: 40 },
                  children: [new TextRun({ text: DOT_LINE, size: 18, color: C.border, font: 'Calibri' })],
                }),
                new Paragraph({
                  spacing: { before: 40, after: 40 },
                  children: [new TextRun({ text: DOT_LINE, size: 18, color: C.border, font: 'Calibri' })],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 100 } }),
  ];
}

/**
 * 3B. Separador Institucional de Sesión DOCX (con badge de color y título real)
 */
function buildDocxSessionDivider(
  sessionNumber: number,
  phaseLabel: string,
  colorHex: string = '1B6B8A',
  durationMin: number = 50,
  sessionTitle?: string
): Table {
  const badgeW = 3200;
  const contentCellW = CONTENT_W - badgeW;
  const cleanTitle = sessionTitle ? stripMarkdown(stripWorkbookTags(sessionTitle)).trim() : '';

  return new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: badgeW, type: WidthType.DXA },
            shading: { fill: colorHex, type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
              bottom: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
              left: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
              right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
            },
            margins: { top: 100, bottom: 100, left: 140, right: 140 },
            verticalAlign: VerticalAlign.CENTER,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [
                  new TextRun({
                    text: `⏱️ SESIÓN ${sessionNumber} (${durationMin} MIN)`,
                    bold: true,
                    size: 20,
                    color: C.white,
                    font: 'Arial',
                  }),
                ],
              }),
            ],
          }),
          new TableCell({
            width: { size: contentCellW, type: WidthType.DXA },
            shading: { fill: 'F8FAFC', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
              bottom: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
              left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
              right: { style: BorderStyle.SINGLE, size: 6, color: colorHex },
            },
            margins: { top: 100, bottom: 100, left: 160, right: 160 },
            verticalAlign: VerticalAlign.CENTER,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [
                  new TextRun({
                    text: `FASE: ${phaseLabel.toUpperCase()}`,
                    bold: true,
                    size: 20,
                    color: colorHex,
                    font: 'Arial',
                  }),
                  ...(cleanTitle
                    ? [
                        new TextRun({
                          text: `  ·  ${cleanTitle}`,
                          italics: true,
                          size: 19,
                          color: C.darkText,
                          font: 'Calibri',
                        }),
                      ]
                    : []),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

/**
 * 3C. Sección de Evaluación Diagnóstica DOCX (Paridad con PDF drawDiagnosticSection)
 */
function buildDocxDiagnosticSection(diagnostic: { context?: string; questions: string[] }): (Paragraph | Table)[] {
  const diagContext = stripMarkdown(diagnostic.context || '');
  const diagQs = diagnostic.questions.slice(0, 3);
  const elements: (Paragraph | Table)[] = [];

  const cellChildren: Paragraph[] = [
    new Paragraph({
      spacing: { before: 40, after: 60 },
      children: [
        new TextRun({
          text: 'EVALUACIÓN DIAGNÓSTICA: SABERES PREVIOS SITUADOS',
          bold: true,
          size: 20,
          color: '2563EB',
          font: 'Arial',
        }),
      ],
    }),
  ];

  if (diagContext) {
    cellChildren.push(
      new Paragraph({
        spacing: { after: 80, line: 320 },
        children: [
          new TextRun({
            text: diagContext,
            size: 20,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  diagQs.forEach((q, idx) => {
    cellChildren.push(
      new Paragraph({
        spacing: { before: 60, after: 40 },
        children: [
          new TextRun({ text: `${idx + 1}. `, bold: true, size: 20, color: C.navy, font: 'Calibri' }),
          new TextRun({ text: stripMarkdown(q), size: 20, color: C.darkText, font: 'Calibri' }),
        ],
      }),
      new Paragraph({
        spacing: { after: 60 },
        children: [new TextRun({ text: DOT_LINE, size: 18, color: '94A3B8', font: 'Consolas' })],
      })
    );
  });

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: 'EFF6FF', type: ShadingType.CLEAR },
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                left: { style: BorderStyle.SINGLE, size: 24, color: '2563EB' },
                right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              },
              margins: { top: 120, bottom: 120, left: 180, right: 180 },
              children: cellChildren,
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 120 } })
  );

  return elements;
}

/**
 * 3D. Semáforo Metacognitivo DOCX (Paridad con PDF drawMetacognitiveLight)
 */
function buildDocxMetacognitiveLight(trafficLight: { green: string; yellow: string; red: string }): (Paragraph | Table)[] {
  const colW = Math.floor(CONTENT_W / 3);

  const headerTable = new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: CONTENT_W, type: WidthType.DXA },
            shading: { fill: 'F1F5F9', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.NONE },
              bottom: { style: BorderStyle.SINGLE, size: 6, color: '059669' },
              left: { style: BorderStyle.SINGLE, size: 24, color: '059669' },
              right: { style: BorderStyle.NONE },
            },
            margins: { top: 80, bottom: 80, left: 180, right: 180 },
            children: [
              new Paragraph({
                spacing: { before: 30, after: 30 },
                children: [
                  new TextRun({
                    text: 'SEMÁFORO DE APRENDIZAJE: AUTOEVALUACIÓN METACOGNITIVA',
                    bold: true,
                    size: 20,
                    color: '059669',
                    font: 'Arial',
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });

  const bodyTable = new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          cell('🟢 LO LOGRÉ', { w: colW, bold: true, fill: 'DCFCE7', color: '15803D', align: AlignmentType.CENTER }),
          cell('🟡 EN PROCESO', { w: colW, bold: true, fill: 'FEF9C3', color: 'A16207', align: AlignmentType.CENTER }),
          cell('🔴 NECESITO APOYO', { w: colW, bold: true, fill: 'FEE2E2', color: 'B91C1C', align: AlignmentType.CENTER }),
        ],
      }),
      new TableRow({
        children: [
          cell(stripMarkdown(trafficLight.green), { w: colW, size: 18, color: C.darkText }),
          cell(stripMarkdown(trafficLight.yellow), { w: colW, size: 18, color: C.darkText }),
          cell(stripMarkdown(trafficLight.red), { w: colW, size: 18, color: C.darkText }),
        ],
      }),
      new TableRow({
        children: [
          cell('[   ] Marcar', { w: colW, size: 18, align: AlignmentType.CENTER, color: '15803D', bold: true }),
          cell('[   ] Marcar', { w: colW, size: 18, align: AlignmentType.CENTER, color: 'A16207', bold: true }),
          cell('[   ] Marcar', { w: colW, size: 18, align: AlignmentType.CENTER, color: 'B91C1C', bold: true }),
        ],
      }),
    ],
  });

  return [headerTable, bodyTable, new Paragraph({ spacing: { after: 120 } })];
}

/**
 * 3E. Rúbrica Analítica Formativa de la Misión DOCX (Paridad con PDF drawMissionRubricTable)
 */
function buildDocxMissionRubricTable(rubric: import('@/types/work-textbook').EvaluationRubricCriterion[]): (Paragraph | Table)[] {
  if (!rubric || rubric.length === 0) return [];

  const elements: (Paragraph | Table)[] = [];

  elements.push(
    new Paragraph({
      spacing: { before: 180, after: 80 },
      children: [
        new TextRun({
          text: 'RÚBRICA FORMATIVA ANALÍTICA DE LA MISIÓN (MCCEMS)',
          bold: true,
          size: 22,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    })
  );

  const colW1 = Math.floor(CONTENT_W * 0.24);
  const colWRem = Math.floor(CONTENT_W * 0.19);

  const rows: TableRow[] = [
    new TableRow({
      children: [
        cell('Criterio y Ponderación', { w: colW1, bold: true, fill: C.navy, color: C.white }),
        cell('Sobresaliente (10-9)', { w: colWRem, bold: true, fill: C.navy, color: C.white }),
        cell('Notable (8-7)', { w: colWRem, bold: true, fill: C.navy, color: C.white }),
        cell('Suficiente (6-5)', { w: colWRem, bold: true, fill: C.navy, color: C.white }),
        cell('Requiere Apoyo (4-1)', { w: colWRem, bold: true, fill: C.navy, color: C.white }),
      ],
    }),
  ];

  rubric.forEach((crit) => {
    rows.push(
      new TableRow({
        children: [
          cell(`${crit.criterion}\n(${crit.weightPercent}%)`, { bold: true }),
          cell(getRubricLevelDescriptor(crit.levels, 'sobresaliente')),
          cell(getRubricLevelDescriptor(crit.levels, 'notable')),
          cell(getRubricLevelDescriptor(crit.levels, 'suficiente')),
          cell(getRubricLevelDescriptor(crit.levels, 'insuficiente')),
        ],
      })
    );
  });

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows,
    }),
    new Paragraph({ spacing: { after: 120 } })
  );

  return elements;
}

/**
 * 4. Tareas con Casillas [  ] y Renglones Punteados para Respuesta Escrita
 */
function buildDocxPracticeTasks(rawText: string, defaultTaskCount: number = 3): (Paragraph | Table)[] {
  if (!rawText) return [];

  // Paridad Libro ↔ Plan: los tokens [[material:...]] de mission.* no llegan al estudiante.
  const cleanText = stripMarkdown(stripMaterialTokens(rawText));
  if (!cleanText) return [];
  const lines = cleanText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tasks: string[] = [];

  for (const line of lines) {
    const taskMatch = line.match(/^(\d+[\.\)]|[-*•])\s*(.+)$/);
    if (taskMatch && taskMatch[2].length > 10) {
      tasks.push(taskMatch[2]);
    }
  }

  if (tasks.length === 0) {
    for (const line of lines) {
      if (line.length > 25) {
        tasks.push(line);
      }
      if (tasks.length >= defaultTaskCount) break;
    }
  }

  const selectedTasks = tasks;
  if (selectedTasks.length === 0) {
    return [
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 150, line: 360 },
        children: [new TextRun({ text: cleanText, size: 22, color: C.darkText, font: 'Calibri' })],
      }),
    ];
  }

  const elements: (Paragraph | Table)[] = [];

  for (let idx = 0; idx < selectedTasks.length; idx++) {
    const taskText = selectedTasks[idx];
    elements.push(
      new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { before: SECTION_GAP_BEFORE, after: 120 },
        children: [
          new TextRun({ text: `[  ] Tarea ${idx + 1}: `, bold: true, size: 21, color: C.darkText, font: 'Calibri' }),
          new TextRun({ text: taskText, size: 21, color: C.darkText, font: 'Calibri' }),
        ],
      }),
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: DOT_LINE, size: 18, color: '94A3B8', font: 'Consolas' })],
      }),
      new Paragraph({
        spacing: { after: 160 },
        children: [new TextRun({ text: DOT_LINE, size: 18, color: '94A3B8', font: 'Consolas' })],
      })
    );
  }

  return elements;
}

/**
 * Renderiza la cuadrícula de tarjetas de paso de laboratorio en DOCX (2 columnas)
 */
function buildDocxStepCardGrid(cards: LabStepCard[], targetWidth: number = CONTENT_W): Table {
  const colW = Math.floor(targetWidth / 2);
  const rows: TableRow[] = [];

  for (let idx = 0; idx < cards.length; idx += 2) {
    const leftCard = cards[idx];
    const rightCard = cards[idx + 1] as LabStepCard | undefined;

    const renderCardCell = (card: LabStepCard) => {
      const cellChildren: Paragraph[] = [
        new Paragraph({
          spacing: { before: 40, after: 40 },
          children: [
            new TextRun({
              text: `● Paso ${card.stepNumber}: `,
              bold: true,
              size: 20, // 10pt
              color: STEP_CARDS_DOCX.badgeBg,
              font: 'Calibri',
            }),
            new TextRun({
              text: card.title || `Paso ${card.stepNumber}`,
              bold: true,
              size: 20,
              color: C.darkText,
              font: 'Calibri',
            }),
          ],
        }),
        new Paragraph({
          spacing: { before: 30, after: 60, line: 300 },
          children: [
            new TextRun({
              text: card.actionDescription || '',
              size: 18, // 9pt
              color: STEP_CARDS_DOCX.descText,
              font: 'Calibri',
            }),
          ],
        }),
      ];

      if (card.codeSnippet) {
        const codeLines = card.codeSnippet.split(/\r?\n/).slice(0, 8);
        for (const cLine of codeLines) {
          cellChildren.push(
            new Paragraph({
              spacing: { before: 10, after: 10 },
              shading: { fill: STEP_CARDS_DOCX.codeBg, type: ShadingType.CLEAR },
              children: [
                new TextRun({
                  text: `  ${cLine}`,
                  font: 'Consolas',
                  size: 16,
                  color: STEP_CARDS_DOCX.codeColor,
                }),
              ],
            })
          );
        }
      }

      if (card.expectedOutput) {
        cellChildren.push(
          new Paragraph({
            spacing: { before: 40, after: 40 },
            children: [
              new TextRun({
                text: '✓ Salida: ',
                bold: true,
                size: 16,
                color: STEP_CARDS_DOCX.outputLabel,
                font: 'Calibri',
              }),
              new TextRun({
                text: card.expectedOutput,
                size: 16,
                color: STEP_CARDS_DOCX.outputText,
                font: 'Calibri',
              }),
            ],
          })
        );
      }

      if (card.tipOrNote) {
        cellChildren.push(
          new Paragraph({
            spacing: { before: 30, after: 30 },
            children: [
              new TextRun({
                text: '💡 Tip: ',
                bold: true,
                size: 16,
                color: STEP_CARDS_DOCX.tipLabel,
                font: 'Calibri',
              }),
              new TextRun({
                text: card.tipOrNote,
                size: 16,
                color: STEP_CARDS_DOCX.tipText,
                font: 'Calibri',
              }),
            ],
          })
        );
      }

      return new TableCell({
        width: { size: colW, type: WidthType.DXA },
        shading: { fill: STEP_CARDS_DOCX.cardBg, type: ShadingType.CLEAR },
        borders: thinBorder(STEP_CARDS_DOCX.cardBorder),
        margins: { top: 100, bottom: 100, left: 140, right: 140 },
        children: cellChildren,
      });
    };

    const cells: TableCell[] = [renderCardCell(leftCard)];
    if (rightCard) {
      cells.push(renderCardCell(rightCard));
    } else {
      cells.push(
        new TableCell({
          width: { size: colW, type: WidthType.DXA },
          borders: noBorders(),
          children: [new Paragraph({})],
        })
      );
    }

    rows.push(new TableRow({ children: cells }));
  }

  return new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows,
  });
}

interface ConceptBadgeStyle {
  bg: string;
  text: string;
  accent: string;
  icon: string;
}

const CONCEPT_CARD_SOFT_BG = 'F8FAFC';

/** Paleta de badges DOCX de las tarjetas de concepto (paridad con las cápsulas de color del PDF). */
const CONCEPT_BADGE_STYLES: Record<'analogy' | 'concept' | 'apply' | 'default', ConceptBadgeStyle> = {
  analogy: { bg: 'FED7AA', text: '9A3412', accent: 'F97316', icon: '🔍' },
  concept: { bg: 'BFDBFE', text: '1E40AF', accent: '3B82F6', icon: '📐' },
  apply: { bg: 'BBF7D0', text: '166534', accent: '22C55E', icon: '✅' },
  default: { bg: 'E0E7FF', text: '3730A3', accent: '6366F1', icon: '📌' },
};

const CONCEPT_CARD_LONG_TEXT_WORDS = 200;
export const MIN_CONCEPT_CARD_COL_W = 2800; // DXA (~4.94 cm) — Umbral mínimo legible por columna de tarjeta (REG-5)

export function buildDocxConceptCardsGrid(cards: ConceptCardItem[], targetWidth: number = CONTENT_W): Table {
  let numCols = cards.length >= 3 ? 3 : Math.min(cards.length, 2);
  const maxWords = cards.length > 0 ? Math.max(...cards.map((c) => (c.description || '').split(/\s+/).length)) : 0;
  if (maxWords > CONCEPT_CARD_LONG_TEXT_WORDS) {
    numCols = 1;
  }
  while (numCols > 1 && Math.floor(targetWidth / numCols) < MIN_CONCEPT_CARD_COL_W) {
    numCols--;
  }
  const colW = Math.floor(targetWidth / numCols);
  const rows: TableRow[] = [];

  for (let idx = 0; idx < cards.length; idx += numCols) {
    const rowCards = cards.slice(idx, idx + numCols);
    const cells: TableCell[] = rowCards.map((card) => {
      const cellChildren: Paragraph[] = [];

      // 1. Badge superior de color (fondo suave + texto oscuro + icono), paridad con las cápsulas del PDF
      const badgeUpper = (card.badge || 'CONCEPTO').toUpperCase();
      let badgeStyle: ConceptBadgeStyle = CONCEPT_BADGE_STYLES.default;
      if (badgeUpper.includes('ANALOG')) badgeStyle = CONCEPT_BADGE_STYLES.analogy;
      else if (badgeUpper.includes('CONCEP')) badgeStyle = CONCEPT_BADGE_STYLES.concept;
      else if (badgeUpper.includes('APLIC') || badgeUpper.includes('CRITER')) badgeStyle = CONCEPT_BADGE_STYLES.apply;

      cellChildren.push(
        new Paragraph({
          spacing: { before: 40, after: 80 },
          shading: { type: ShadingType.CLEAR, fill: badgeStyle.bg, color: 'auto' },
          children: [
            new TextRun({
              text: ` ${badgeStyle.icon} ${card.badge || 'CONCEPTO'} `,
              bold: true,
              size: 17,
              color: badgeStyle.text,
              font: 'Calibri',
            }),
          ],
        })
      );

      // 2. Miniatura si existe materialSlug
      if (card.materialSlug) {
        const pngBuffer = readMaterialPng(card.materialSlug);
        if (pngBuffer) {
          cellChildren.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 20, after: 30 },
              children: [
                new ImageRun({
                  data: pngBuffer,
                  transformation: { width: 70, height: 70 },
                  type: 'png',
                }),
              ],
            })
          );
        }
      }

      // 3. Título (con fondo suave de acento, paridad con las barras de título del PDF)
      cellChildren.push(
        new Paragraph({
          spacing: { before: 20, after: 40 },
          shading: { fill: 'EEF2FF', type: ShadingType.CLEAR },
          children: [
            new TextRun({
              text: ` ${card.title || 'Concepto Clave'}`,
              bold: true,
              size: 20,
              color: CONCEPT_CARDS_DOCX.titleText,
              font: 'Calibri',
            }),
          ],
        }),
        // 4. Descripción (justificada explícitamente; no confiar en docDefaults dentro de celdas)
        new Paragraph({
          alignment: AlignmentType.JUSTIFIED,
          spacing: { before: 20, after: 60, line: 300 },
          children: [
            new TextRun({
              text: stripMarkdown(card.description || ''),
              size: 18,
              color: CONCEPT_CARDS_DOCX.descText,
              font: 'Calibri',
            }),
          ],
        })
      );

      // 5. Ejemplo opcional (justificado)
      if (card.example && card.example.trim().length > 0) {
        cellChildren.push(
          new Paragraph({
            alignment: AlignmentType.JUSTIFIED,
            spacing: { before: 40, after: 30 },
            shading: { fill: CONCEPT_CARDS_DOCX.exampleBg, type: ShadingType.CLEAR },
            children: [
              new TextRun({
                text: 'Ejemplo: ',
                bold: true,
                size: 16,
                color: CONCEPT_CARDS_DOCX.exampleLabel,
                font: 'Calibri',
              }),
              new TextRun({
                text: stripMarkdown(card.example),
                size: 16,
                color: CONCEPT_CARDS_DOCX.exampleText,
                font: 'Calibri',
              }),
            ],
          })
        );
      }

      return new TableCell({
        width: { size: colW, type: WidthType.DXA },
        shading: { fill: CONCEPT_CARD_SOFT_BG, type: ShadingType.CLEAR, color: 'auto' },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 8, color: badgeStyle.accent },
          bottom: { style: BorderStyle.SINGLE, size: 8, color: badgeStyle.accent },
          left: { style: BorderStyle.SINGLE, size: 8, color: badgeStyle.accent },
          right: { style: BorderStyle.SINGLE, size: 8, color: badgeStyle.accent },
        },
        margins: { top: 100, bottom: 100, left: 120, right: 120 },
        children: cellChildren,
      });
    });

    while (cells.length < numCols) {
      cells.push(
        new TableCell({
          width: { size: colW, type: WidthType.DXA },
          borders: noBorders(),
          children: [new Paragraph({})],
        })
      );
    }

    rows.push(new TableRow({ cantSplit: true, children: cells }));
  }

  return new Table({
    width: { size: targetWidth, type: WidthType.DXA },
    rows,
  });
}

function buildDocxProcessFlowBanner(steps: ProcessFlowStep[], title?: string): Table {
  const n = steps.length;
  const arrowWidthDxa = 360;
  const totalArrowDxa = (n - 1) * arrowWidthDxa;
  const availWidthDxa = CONTENT_W - totalArrowDxa;
  const nodeWidthDxa = Math.floor(availWidthDxa / n);

  const cells: TableCell[] = [];

  for (let i = 0; i < n; i++) {
    const step = steps[i];
    const nodeChildren: Paragraph[] = [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 40, after: 20 },
        children: [
          new TextRun({
            text: `[Etapa ${step.stepNumber}]`,
            bold: true,
            size: 16,
            color: PROCESS_FLOW_DOCX.numberBg,
            font: 'Calibri',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 10, after: 20 },
        children: [
          new TextRun({
            text: step.title,
            bold: true,
            size: 18,
            color: PROCESS_FLOW_DOCX.titleText,
            font: 'Calibri',
          }),
        ],
      }),
    ];

    if (step.subtitle) {
      nodeChildren.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 10, after: 30 },
          children: [
            new TextRun({
              text: step.subtitle,
              size: 14,
              color: PROCESS_FLOW_DOCX.subtitleText,
              font: 'Calibri',
            }),
          ],
        })
      );
    }

    cells.push(
      new TableCell({
        width: { size: nodeWidthDxa, type: WidthType.DXA },
        shading: { fill: PROCESS_FLOW_DOCX.nodeBg, type: ShadingType.CLEAR },
        borders: thinBorder(PROCESS_FLOW_DOCX.nodeBorder),
        margins: { top: 80, bottom: 80, left: 80, right: 80 },
        children: nodeChildren,
      })
    );

    if (i < n - 1) {
      cells.push(
        new TableCell({
          width: { size: arrowWidthDxa, type: WidthType.DXA },
          borders: noBorders(),
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 80, after: 80 },
              children: [
                new TextRun({
                  text: '➔',
                  size: 22,
                  color: PROCESS_FLOW_DOCX.arrowColor,
                }),
              ],
            }),
          ],
        })
      );
    }
  }

  const rows: TableRow[] = [];

  if (title && title.trim().length > 0) {
    const totalCols = n + (n - 1);
    rows.push(
      new TableRow({
        children: [
          new TableCell({
            width: { size: CONTENT_W, type: WidthType.DXA },
            columnSpan: totalCols,
            shading: { fill: PROCESS_FLOW_DOCX.bannerBg, type: ShadingType.CLEAR },
            borders: thinBorder(PROCESS_FLOW_DOCX.bannerBorder),
            margins: { top: 60, bottom: 40, left: 100, right: 100 },
            children: [
              new Paragraph({
                spacing: { before: 20, after: 20 },
                children: [
                  new TextRun({
                    text: title.toUpperCase(),
                    bold: true,
                    size: 18,
                    color: PROCESS_FLOW_DOCX.bannerTitle,
                    font: 'Calibri',
                  }),
                ],
              }),
            ],
          }),
        ],
      })
    );
  }

  rows.push(new TableRow({ children: cells }));

  return new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    rows,
  });
}

async function buildMissionContent(
  mission: MissionSection,
  missionNumber: number,
  subsystem: string,
  subjectName?: string,
  planningId?: string,
  blockIndex?: number,
  openverseCollector?: ImageAsset[],
  assignedAssetKeys?: Set<string>,
  blockName?: string,
  sequenceJson?: Record<number, SecuenciaBloque> | null,
  theme?: DocxDisciplinaryTheme,
  missionScene?: DocxResolvedEditorialScene | null
): Promise<(Paragraph | Table)[]> {
  const t = theme ?? resolveDocxDisciplinaryTheme(subjectName || blockName);
  const elements: (Paragraph | Table)[] = [];

  const cleanMissionTitle = stripMarkdown(stripWorkbookTags(
    sanitizeWorkbookTocTitle(mission.title, mission.sessionTopic)
  ));

  // Encabezado de la Misión (banner de color disciplinar a ancho completo, paridad con Typst V2)
  const missionSessionsStr = mission.coveredSessions?.join(', ') || `${missionNumber * 2 - 1}-${missionNumber * 2}`;
  const bannerBorders = {
    top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
    bottom: { style: BorderStyle.SINGLE, size: 24, color: t.accent },
    left: { style: BorderStyle.NONE, size: 0, color: 'auto' },
    right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
  };
  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: 900, type: WidthType.DXA },
              shading: { fill: darkenHex(t.primary, 0.82), type: ShadingType.CLEAR },
              borders: bannerBorders,
              margins: { top: 100, bottom: 100, left: 120, right: 120 },
              verticalAlign: VerticalAlign.CENTER,
              children: [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 0, after: 0 },
                  children: [
                    new TextRun({
                      text: String(missionNumber).padStart(2, '0'),
                      bold: true,
                      size: 48,
                      color: 'FFFFFF',
                      font: 'Arial',
                    }),
                  ],
                }),
              ],
            }),
            new TableCell({
              width: { size: CONTENT_W - 900, type: WidthType.DXA },
              shading: { fill: t.primary, type: ShadingType.CLEAR },
              borders: bannerBorders,
              margins: { top: 100, bottom: 100, left: 220, right: 200 },
              children: [
                new Paragraph({
                  spacing: { before: 20, after: 40 },
                  children: [
                    new TextRun({
                      text: `MISIÓN ${missionNumber}: ${cleanMissionTitle.toUpperCase()}`,
                      bold: true,
                      size: 28,
                      color: 'FFFFFF',
                      font: 'Arial',
                    }),
                  ],
                }),
                new Paragraph({
                  spacing: { before: 0, after: 20 },
                  children: [
                    new TextRun({
                      text: `Sesiones ${missionSessionsStr} · Enfoque: ${sanitizeMissionFocus(mission.sessionFocus)}`,
                      size: 18,
                      color: 'FFFFFF',
                      font: 'Calibri',
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 120 }, children: [] })
  );

  // Banda panorámica editorial de apertura de misión (escena arquetipo sin estiramiento)
  if (missionScene) {
    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: CONTENT_W, type: WidthType.DXA },
                shading: { fill: t.tealBg, type: ShadingType.CLEAR },
                borders: {
                  top: { style: BorderStyle.NONE, size: 0, color: 'auto' },
                  bottom: { style: BorderStyle.SINGLE, size: 6, color: t.teal },
                  left: { style: BorderStyle.SINGLE, size: 18, color: t.accent },
                  right: { style: BorderStyle.NONE, size: 0, color: 'auto' },
                },
                margins: { top: 60, bottom: 60, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 30 },
                    children: [
                      new ImageRun({
                        data: missionScene.pngBuffer,
                        transformation: { width: 540, height: 152 },
                        type: 'png',
                      }),
                    ],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 0, after: 0 },
                    children: [
                      new TextRun({
                        text: `Escena de apertura · ${missionScene.alt}`,
                        italics: true,
                        size: 14,
                        color: C.mutedText,
                        font: 'Calibri',
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
      new Paragraph({ spacing: { after: 140 }, children: [] })
    );
  }

  const coveredSessions = (mission.coveredSessions && mission.coveredSessions.length > 0)
    ? mission.coveredSessions
    : [missionNumber * 2 - 1, missionNumber * 2];
  const totalSessionsCount = coveredSessions.length;

  // ════════════════════════════════════════════════════════════════════════
  // Fase D (alineación total libro ↔ solucionario): el flujo de la sesión del
  // estudiante se imprime tras CADA divisor de sesión (s1, s2, intermedias y
  // última), no solo en las intermedias de misiones grandes.
  // ════════════════════════════════════════════════════════════════════════
  const conceptSentences = splitIntoSentences(mission.conceptZero?.coreExplanation);
  const narrativeSentences = splitIntoSentences(mission.conceptZero?.narrativeExplanation);
  const diagQuestions: string[] = (mission.diagnosticEvaluation?.questions || []).map((q) => q.trim()).filter((q) => q.length >= 15);
  const reflPrompts: string[] = (mission.formativeCheckpoint?.reflectionPrompts || []).map((p) => p.trim()).filter((p) => p.length >= 15);
  const criteriaItems: string[] = (mission.formativeCheckpoint?.criteriaChecklist || []).map((c) => c.trim()).filter((c) => c.length >= 10);
  const topicLabel = finalizeVisibleText(
    sanitizeWorkbookTocTitle(mission.sessionTopic || mission.sessionFocus || mission.title, mission.sessionTopic),
    { fallback: 'la misión', ensurePeriod: false }
  );

  // ── Figura visual por sesión: SVG vectorial determinista (offline, sin red/BD)
  //    rasterizado con sharp a PNG con canal alfa transparente. Nunca rompe el render.
  const pushSessionFigure = async (
    target: (Paragraph | Table)[],
    sNum: number,
    topic: string,
    context: string
  ): Promise<void> => {
    try {
      const visual = dispatchVisual({
        subject: subjectName || 'Formación Fundamental',
        topic,
        context,
        scope: 'session',
        sessionNumber: sNum,
        missionNumber,
      });
      if (!visual || visual.metadata?.isFallback) return;
      const img = await svgToPngBuffer(visual.svg);
      if (!img) return;
      target.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 60 },
          children: [
            new ImageRun({
              data: img.buffer,
              transformation: { width: 340, height: Math.round(340 * (extractSvgDimensions(visual.svg).height / extractSvgDimensions(visual.svg).width)) },
              type: img.format.toLowerCase() === 'png' ? 'png' : 'jpg',
            }),
          ],
        }),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 120 },
          children: [
            new TextRun({
              text: `Figura S${sNum} - ${topic}`,
              italics: true,
              size: 16,
              color: C.mutedText,
              font: 'Calibri',
            }),
          ],
        })
      );
    } catch (sessionFigureErr) {
      logger.warn('[docx-workbook] Figura de sesión omitida:', { error: String(sessionFigureErr) });
    }
  };

  /**
   * Imprime el flujo completo de la sesión del estudiante desde su sessionPlan
   * (voz "tú"): objetivo, motivación, saberes, teoría, ejemplo, práctica con
   * ENUNCIADOS EXACTOS del libro, aplicación, producto, autoevaluación y recursos.
   * Fase D: se invoca tras el divisor de CADA sesión (s1, s2, intermedias, última).
   * `plan` null → fallbacks deterministas de la misión.
   */
  const renderStudentPlanFlow = async (
    target: (Paragraph | Table)[],
    plan: SessionPlan | null,
    sNum: number,
    sMeta: SessionMeta,
    phaseColor: string,
    contentW: number,
    rotation: number,
    assignedTasks?: string[],
    assignedElems?: WorkbookElement[],
  ): Promise<void> => {
    // ══════════════════════════════════════════════════════════════
    // LIBRO PARA EL ESTUDIANTE (autodidacta). Voz en "tú", sin roles de docente.
    // ══════════════════════════════════════════════════════════════
    // Paridad Libro ↔ Plan: los tokens [[material:...]] se traducen a la etiqueta
    // humana del catálogo (mismo texto que imprime el plan de clase).
    plan = plan ? stripMaterialTokensDeep(plan) : plan;
    const subLabel = (t: string): Paragraph =>
      new Paragraph({
        spacing: { before: 100, after: 50 },
        children: [new TextRun({ text: t, bold: true, size: 22, color: phaseColor, font: 'Calibri' })],
      });

    // ── EMPIEZA AQUÍ (~10 min): objetivo + motivación + saberes previos ──
    target.push(buildDocxSessionPhaseLabel('✨ EMPIEZA AQUÍ · Objetivo y motivación (~10 min)', phaseColor));

    target.push(buildDocxStudentLead('Lo que vas a aprender:', plan?.objetivo
      || `En la sesión ${sNum} vas a estudiar "${topicLabel}" y aprenderás a aplicarlo en situaciones reales de tu comunidad.`));

    const motivFallback = mission.phenomenonHook?.detonatingQuestion
      ? `Imagina un caso real de tu comunidad donde aparece "${topicLabel}". En la sesión anterior (${sNum - 1}) ya viste bases del tema; hoy vas a ver cómo se usa en un problema cercano a ti. Pregúntate: "${mission.phenomenonHook.detonatingQuestion}"`
      : `Piensa en una situación de la vida diaria donde se aplica "${topicLabel}". Hoy vas a aprender a resolverla paso a paso y a explicar por qué importa en tu comunidad.`;
    target.push(buildDocxStudentLead('Imagina esto:', plan?.motivacion || motivFallback));

    const saberesFallback = diagQuestions.length > 0
      ? `Antes de empezar, responde en tu cuaderno: ${diagQuestions[rotation % diagQuestions.length]} Escribe lo que recuerdes; sirve como punto de partida.`
      : `Anota en tu cuaderno 2 ideas que recuerdes de la sesión anterior sobre "${topicLabel}" y 1 duda que te quede. Ese es tu punto de partida.`;
    target.push(buildDocxStudentLead('Sabes que ya:', plan?.saberesPrevios || saberesFallback, 160));

    // ── APRENDE Y PRACTICA (~30 min): teoría real + ejemplo + práctica + aplicación ──
    target.push(buildDocxSessionPhaseLabel('📖 APRENDE Y PRACTICA · Conceptos, ejemplo y ejercicios (~30 min)', phaseColor));

    const conceptLine = rotateSentence(conceptSentences.length > 0 ? conceptSentences : narrativeSentences, rotation);
    const theoryPool = [...conceptSentences, ...narrativeSentences];
    let theoryFallback: string;
    if (theoryPool.length === 0) {
      theoryFallback = `En la sesión ${sNum} vas a estudiar "${topicLabel}". Este tema te permite entender cómo se aplica en situaciones reales. Lee con atención, toma notas en tu cuaderno y trata de explicar cada idea con tus palabras.`;
    } else {
      const picked: string[] = [];
      for (let i = 0; i < theoryPool.length && picked.length < 6; i++) {
        picked.push(theoryPool[(rotation + i) % theoryPool.length]);
      }
      const mid = Math.ceil(picked.length / 2);
      theoryFallback = [picked.slice(0, mid).join(' '), picked.slice(mid).join(' ')].filter(Boolean).join('\n\n');
    }
    target.push(subLabel('Nuevos conceptos'));
    target.push(...buildDocxBodyParagraphs(plan?.contenido || (conceptLine ? `${conceptLine}\n\n${theoryFallback}` : theoryFallback), { after: 140 }));

    const exampleFallback = mission.conceptZero?.solvedExample?.problemStatement
      ? `Observa el ejemplo resuelto: "${mission.conceptZero.solvedExample.problemStatement}" Sigue el procedimiento paso a paso en tu cuaderno y anota cada cálculo.`
      : mission.conceptZero?.physicalAnalogy
        ? `Conéctalo con lo que ya conoces: "${mission.conceptZero.physicalAnalogy}" Ahora traduce esa analogía al tema "${topicLabel}" y escríbela con tus palabras.`
        : `Elabora un ejemplo propio de "${topicLabel}" con datos numéricos concretos, resuélvelo paso a paso y verifica el resultado.`;
    target.push(subLabel('Ejemplo resuelto'));
    target.push(...buildDocxBodyParagraphs(formatSolvedExampleBlocks(plan?.ejemploResuelto || exampleFallback), { after: 140 }));

    // Figura visual de la sesión (vector determinista con alfa transparente)
    const sessionFigureContext = [
      plan ? (plan.contenido || '') : (conceptLine ? `${conceptLine} ${theoryFallback}` : theoryFallback),
      plan ? (plan.ejemploResuelto || '') : exampleFallback,
      topicLabel,
    ].filter(Boolean).join(' ');
    await pushSessionFigure(
      target,
      sNum,
      sMeta.title || topicLabel,
      sessionFigureContext
    );

    target.push(subLabel('Practica'));
    if (plan?.practica && plan.practica.length > 0) {
      for (let tIdx = 0; tIdx < plan.practica.length; tIdx++) {
        const item = plan.practica[tIdx];
        target.push(...buildDocxSingleTask(item.enunciado, tIdx + 1, contentW, item.pista || undefined));
      }
    } else if (assignedTasks && assignedTasks.length > 0) {
      for (let tIdx = 0; tIdx < assignedTasks.length; tIdx++) {
        target.push(...buildDocxSingleTask(assignedTasks[tIdx], tIdx + 1, contentW));
      }
    } else {
      const fallbackTaskText = buildSessionFallbackTaskText(mission, sNum, sMeta);
      target.push(...buildDocxSingleTask(fallbackTaskText, 1, contentW));
    }

    if (assignedElems && assignedElems.length > 0) {
      for (const el of assignedElems) {
        target.push(...renderWorkbookElement(el));
      }
    }

    const appFallback = mission.realLifeConnection?.householdApplication
      ? `Ahora lleva lo aprendido a tu contexto real: ${mission.realLifeConnection.householdApplication} Documenta la evidencia (foto, esquema o nota) en tu cuaderno.`
      : `Aplica lo aprendido a una situación nueva de "${topicLabel}" y registra en tu cuaderno el procedimiento y el resultado.`;
    target.push(subLabel('Aplica en tu vida'));
    target.push(...buildDocxBodyParagraphs(plan?.aplicacion || appFallback, { after: 160 }));

    // ── TU PRODUCTO (~10 min): avance del producto + autoevaluación + recursos ──
    target.push(buildDocxSessionPhaseLabel('🏁 TU PRODUCTO · Avance y autoevaluación (~10 min)', phaseColor));

    target.push(buildDocxStudentLead('Tu producto de hoy:', plan?.productoIntegrador
      || `Agrega a tu producto integrador el avance de esta sesión: deja registrado en tu cuaderno o portafolio lo que produjiste, con evidencia legible y fechada.`));

    target.push(subLabel('Autoevaluación'));
    const autoevalItems: string[] = plan?.autoevaluacion && plan.autoevaluacion.length > 0
      ? plan.autoevaluacion
      : [
          mission.formativeCheckpoint?.question?.trim() || `¿Puedo explicar con mis palabras el concepto central de "${topicLabel}"?`,
          reflPrompts.length > 0 ? reflPrompts[rotation % reflPrompts.length] : `¿Logré resolver la práctica sin copiar el ejemplo?`,
          criteriaItems.length > 0 ? criteriaItems[rotation % criteriaItems.length] : `¿Registré mi trabajo con evidencia fechada en el cuaderno?`,
        ].filter((q) => q.length >= 10);
    for (const item of autoevalItems) {
      target.push(buildDocxCheckItem(item));
    }

    if (plan?.recursos && plan.recursos.length > 0) {
      target.push(subLabel('Para saber más'));
      for (const r of plan.recursos) {
        target.push(buildDocxResourceLine(r.titulo, r.url, r.tipo));
      }
    }
  };

  // ── Sesión 1: Apertura y Fundamento ───────────────────────────────────────────
  const s1 = coveredSessions[0];
  const s1Meta = getSessionMetaFromSequence(
    sequenceJson,
    s1,
    blockIndex,
    totalSessionsCount === 1 ? 'Apertura y Cierre' : 'Apertura',
    'Apertura y Modelado Conceptual'
  );
  elements.push(buildDocxSessionDivider(s1, s1Meta.phase, getPhaseColorHex(s1Meta.phase), 50, s1Meta.title));

  // Fase D: flujo de la Sesión 1 desde su sessionPlan (libro ↔ solucionario)
  const planS1 = mission.sessionPlans?.find((p) => p.sessionNumber === s1);
  if (planS1) {
    await renderStudentPlanFlow(elements, planS1, s1, s1Meta, getPhaseColorHex(s1Meta.phase), CONTENT_W, 0);
  } else {
    logger.warn('[docx-workbook] Fallback determinista de sesión (sin sessionPlan):', {
      blockIndex,
      missionIndex: mission.missionIndex,
      sessionNumber: s1,
      sessionPlansCount: mission.sessionPlans?.length ?? 0,
      section: 'apertura',
    });
  }

  // ── Evaluación Diagnóstica de Saberes Previos Situados (Paridad con PDF) ────
  const diagEval = mission.diagnosticEvaluation ||
    extractDiagnosticQuestions(
      `${mission.phenomenonHook?.story || ''} ${mission.conceptZero?.coreExplanation || ''}`,
      subjectName || 'la asignatura'
    );
  if (diagEval && diagEval.questions && diagEval.questions.length > 0) {
    elements.push(...buildDocxDiagnosticSection(diagEval));
  }

  // ── Resolución temprana de equipo + herramientas digitales para el sidebar de Apertura ──
  let aperturaEquipmentVisual: ResolvedEquipmentVisual | null = null;
  if (subjectName) {
    try {
      aperturaEquipmentVisual = await resolveEquipmentVisualForMission(mission, subjectName, {
        preferSidebar: true,
      });
      if (aperturaEquipmentVisual?.mediaAsset && openverseCollector) {
        openverseCollector.push(aperturaEquipmentVisual.mediaAsset);
      }
    } catch (err) {
      logger.warn('[docx-workbook-renderer] Error resolviendo equipo contextual:', err);
    }
  }
  const digitalToolsText = `${mission.title || ''} ${mission.phenomenonHook?.story || ''} ${mission.conceptZero?.coreExplanation || ''}`;
  const resolvedDigitalTools = subjectName
    ? resolveMultipleDigitalToolsForMission(subjectName, mission.title || '', digitalToolsText, 2)
    : [];

  // ══════════════════════════════════════════════════════════════════════════════
  // FASE 1: APERTURA (Enganche Situado y Concepto Cero en Layout de 2 Columnas 70/30)
  // ══════════════════════════════════════════════════════════════════════════════
  const aperturaMain: (Paragraph | Table)[] = [];
  const aperturaSidebar: (Paragraph | Table)[] = [];
  // Paridad con PDF: TWO_COLUMN_WORD_LIMIT=Infinity fuerza SIEMPRE 2 columnas 70/30 (aperturaWide=false);
  // el sidebar se llena con equipo + herramientas digitales + widgets en vez de colapsar a ancho completo.
  const aperturaWide = countWords(mission.phenomenonHook?.story, mission.phenomenonHook?.detonatingQuestion, mission.conceptZero?.physicalAnalogy, mission.conceptZero?.coreExplanation, mission.conceptZero?.narrativeExplanation, mission.conceptZero?.solvedExample?.problemStatement, mission.conceptZero?.solvedExample?.solutionSteps, mission.conceptZero?.solvedExample?.interpretation) > TWO_COLUMN_WORD_LIMIT;
  const aperturaW = aperturaWide ? CONTENT_W : LAYOUT_LEFT_W;
  const aperturaSideW = aperturaWide ? CONTENT_W : SIDEBAR_CARD_W;

  // Sidebar de Apertura: Badge temático + Ficha de Equipo + Herramientas Digitales + Idea Fuerza (paridad PDF)
  aperturaSidebar.push(
    buildDocxSidebarHeaderBadge(
      `MISIÓN ${missionNumber} · APERTURA`,
      'Marco Curricular Común EMS',
      SECTION_HEX.enganche,
      aperturaSideW
    )
  );

  // Ficha de equipo (calculadora/geo) al sidebar — paridad con PDF (preferSidebar).
  // Nota: con preferSidebar:true, isHero es siempre false (ver visual-asset-manager.ts), por lo que
  // la ficha SIEMPRE va al sidebar y la ruta "hero" de imagen grande ya no existe en DOCX.
  if (aperturaEquipmentVisual) {
    aperturaSidebar.push(...buildDocxEquipmentCard(aperturaEquipmentVisual, aperturaSideW));
  }
  // Tarjetas de herramientas digitales (GeoGebra + QR) — paridad con PDF
  for (const tool of resolvedDigitalTools) {
    aperturaSidebar.push(...(await buildDocxDigitalToolCard(tool, aperturaSideW)));
  }
  // Glosario compacto al sidebar — paridad con PDF
  const sidebarGlossaryTerms = extractGlossaryTerms(mission.conceptZero?.coreExplanation || '');
  if (sidebarGlossaryTerms && sidebarGlossaryTerms.length > 0) {
    aperturaSidebar.push(...buildDocxSidebarGlossary(sidebarGlossaryTerms, aperturaSideW));
  }

  const conceptFullText = `${mission.conceptZero.physicalAnalogy || ''}\n${mission.conceptZero.coreExplanation || ''}\n${mission.conceptZero.narrativeExplanation || ''}`;

  if (mission.conceptZero?.physicalAnalogy) {
    aperturaSidebar.push(buildDocxIdeaFuerzaBox(mission.conceptZero.physicalAnalogy, aperturaSideW));
  } else {
    const conceptCallout = extractCalloutBox(conceptFullText, {
      missionNumber,
      defaultType: 'idea_clave',
      defaultTitle: 'Idea Clave de la Misión',
      defaultSubjectName: subjectName,
    });
    if (conceptCallout) {
      aperturaSidebar.push(buildDocxCalloutBox(conceptCallout, aperturaSideW));
    }
  }

  // 1. Enganche Situado
  aperturaMain.push(
    sectionGap(),
    buildDocxSectionHeader('📖 1. Enganche y Desafío Situado en la Comunidad', SECTION_HEX.enganche, '[SITUACIÓN REAL]', aperturaW),
    // Texto multipárrafo dividido en párrafos individuales con espaciado (paridad PDF parseParagraphs)
    ...buildDocxBodyParagraphs(mission.phenomenonHook.story, { before: 100, after: 200 }),
    new Paragraph({
      spacing: { before: 100, after: 250 },
      children: [
        new TextRun({
          text: 'Pregunta Detonadora: ',
          bold: true,
          size: 22,
          color: C.gold,
          font: 'Calibri',
        }),
        new TextRun({
          text: mission.phenomenonHook.detonatingQuestion,
          italics: true,
          bold: true,
          size: 22,
          color: C.navy,
          font: 'Calibri',
        }),
      ],
    }),
    sectionGap(),
    buildDocxSectionHeader('💡 2. Concepto Cero: Analogía Intuitiva y Fundamento', SECTION_HEX.concepto, '[LEO Y COMPRENDO]', aperturaW)
  );

  const conceptCards = extractConceptCardsFromMission(mission, subjectName);
  if (conceptCards.length >= 2) {
    const maxWords = Math.max(...conceptCards.map((c) => (c.description || '').split(/\s+/).length));
    const targetW = maxWords > CONCEPT_CARD_LONG_TEXT_WORDS ? CONTENT_W : aperturaW;
    aperturaMain.push(buildDocxConceptCardsGrid(conceptCards, targetW));
  } else {
    // Degradación histórica D9: párrafos directos
    aperturaMain.push(
      new Paragraph({
        spacing: { before: 100, after: 150, line: 360 },
        children: [
          new TextRun({
            text: `Analogía Cotidiana: ${mission.conceptZero.physicalAnalogy}`,
            italics: true,
            size: 22,
            color: C.darkText,
            font: 'Calibri',
          }),
        ],
      }),
      // coreExplanation multipárrafo dividido con espaciado (paridad PDF)
      ...buildDocxBodyParagraphs(mission.conceptZero.coreExplanation, { after: 250 })
    );
  }

  if (mission.conceptZero.narrativeExplanation) {
    aperturaMain.push(
      // narrativeExplanation multipárrafo dividido con espaciado (paridad PDF)
      ...buildDocxBodyParagraphs(mission.conceptZero.narrativeExplanation, { after: 200 })
    );
  }

  if (mission.conceptZero.solvedExample) {
    const ex = mission.conceptZero.solvedExample;
    aperturaMain.push(
      new Paragraph({
        spacing: { before: 180, after: 80 },
        children: [
          new TextRun({
            text: 'Ejemplo Modelo Resuelto Paso a Paso (CPA / NEM):',
            bold: true,
            size: 24,
            color: C.navy,
            font: 'Arial',
          }),
        ],
      }),
      new Paragraph({
        spacing: { after: 80, line: 340 },
        children: [
          new TextRun({ text: 'Problema: ', bold: true, size: 21, color: C.darkText, font: 'Calibri' }),
          new TextRun({ text: ex.problemStatement, size: 21, color: C.darkText, font: 'Calibri' }),
        ],
      })
    );

    const normalizedSteps = normalizeSolvedExampleSteps(ex.solutionSteps);
    for (let sIdx = 0; sIdx < normalizedSteps.length; sIdx++) {
      aperturaMain.push(
        new Paragraph({
          spacing: { after: 50, line: 320 },
          children: [
            new TextRun({ text: `• Paso ${sIdx + 1}: `, bold: true, size: 20, color: C.midBlue, font: 'Calibri' }),
            new TextRun({ text: normalizedSteps[sIdx], size: 20, color: C.darkText, font: 'Calibri' }),
          ],
        })
      );
    }

    if (ex.interpretation) {
      aperturaMain.push(
        new Paragraph({
          spacing: { before: 80, after: 150, line: 320 },
          children: [
            new TextRun({ text: 'Conclusión pedagógica: ', bold: true, italics: true, size: 20, color: C.navy, font: 'Calibri' }),
            new TextRun({ text: ex.interpretation, italics: true, size: 20, color: C.darkText, font: 'Calibri' }),
          ],
        })
      );
    }
  }

  elements.push(...buildDocxAdaptiveLayout(aperturaMain, aperturaSidebar, aperturaWide));

  if (mission.conceptZero.contrastTable && mission.conceptZero.contrastTable.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 180, after: 80 },
        children: [
          new TextRun({
            text: 'Matriz de Contrastación Conceptual y Prevención de Errores:',
            bold: true,
            size: 24,
            color: C.navy,
            font: 'Arial',
          }),
        ],
      })
    );

    const ctRowsData = mission.conceptZero.contrastTable;
    const ctTitles = ['Concepto Técnico Válido', 'Error Frecuente / Concepto Erróneo', 'Fundamentación'];
    // H-10: anchos proporcionales al contenido real de cada columna (mínimo 18 % por columna)
    const ctWidths = computeProportionalWidths(CONTENT_W, [
      [ctTitles[0], ...ctRowsData.map((r) => r.correctConcept)],
      [ctTitles[1], ...ctRowsData.map((r) => r.commonMisconception)],
      [ctTitles[2], ...ctRowsData.map((r) => r.reasoning)],
    ]);
    const ctCols = ctTitles.map((title, i) => ({ title, w: ctWidths[i] }));

    const ctRows: TableRow[] = [
      new TableRow({
        children: ctCols.map((c) => cell(c.title, { w: c.w, bold: true, fill: C.midBlue, color: C.white })),
      }),
    ];

    ctRowsData.forEach((row) => {
      ctRows.push(
        new TableRow({
          children: [
            cell(row.correctConcept, { w: ctCols[0].w, bold: true }),
            cell(row.commonMisconception, { w: ctCols[1].w, color: 'C0392B' }),
            cell(row.reasoning, { w: ctCols[2].w }),
          ],
        })
      );
    });

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: ctRows,
      })
    );
  } else {
    // Si no cuenta con contrastTable explícita de IA, generar matriz de contraste comparativa si detecta pares reales
    const compTable = extractComparisonTable(conceptFullText, cleanMissionTitle, subjectName);
    if (compTable) {
      elements.push(...buildDocxComparisonTable(compTable));
    }
  }

  // ── 2.05 Glosario Conceptual Clave de la Misión (Fase V4) ───────────────────
  const glossaryTerms = extractGlossaryTerms(mission.conceptZero?.coreExplanation || '');
  if (glossaryTerms && glossaryTerms.length >= 2) {
    elements.push(...buildDocxGlossaryTable(glossaryTerms));
  }

  // ── 2.1 Gráfico Determinístico / Fotografía Situacional Activa ────────────
  if (subjectName) {
    const contextText = [
      mission.phenomenonHook?.story,
      mission.phenomenonHook?.detonatingQuestion,
      mission.conceptZero?.physicalAnalogy,
      mission.conceptZero?.coreExplanation,
      mission.conceptZero?.narrativeExplanation,
      mission.iDoSection?.stepByStepDemo,
      mission.weDoSection?.guidedPractice,
      mission.youDoSection?.autonomousChallenge,
    ].filter(Boolean).join('\n\n');
    const resolvedVisual = await resolveVisualForMission({
      planningId,
      uacName: subjectName,
      blockIndex: blockIndex ?? 0,
      missionIndex: missionNumber,
      missionTitle: mission.title,
      contextText,
      preferOpenverseMedia: true,
      usedAssetIds: assignedAssetKeys,
    });
    if (resolvedVisual) {
      if (resolvedVisual.type === 'material_png' && resolvedVisual.materialSlug) {
        const pngBuffer = readMaterialPng(resolvedVisual.materialSlug);
        if (pngBuffer) {
          const caption = resolvedVisual.materialAltText || resolvedVisual.caption;
          elements.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 200, after: 80 },
              children: [
                new ImageRun({
                  data: pngBuffer,
                  transformation: { width: 320, height: 320 },
                  type: 'png',
                }),
              ],
            }),
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 180 },
              children: [
                new TextRun({
                  text: caption,
                  italics: true,
                  size: 16, // 8pt
                  color: C.mutedText,
                  font: 'Calibri',
                }),
              ],
            })
          );
        } else {
          // Omitir fallback sintético sin datos reales
          const vectorResult = dispatchVisual(subjectName, mission.title, contextText, missionNumber);
          if (vectorResult && !vectorResult.metadata?.isFallback) {
            const imgResult = await svgToPngBuffer(vectorResult.svg);
            if (imgResult) {
              const fallbackCaption = `Figura M${missionNumber}.1 — Representación gráfica del modelo cuantitativo`;
              elements.push(
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 200, after: 80 },
                  children: [
                    new ImageRun({
                      data: imgResult.buffer,
                      transformation: { width: 440, height: Math.round(440 * (extractSvgDimensions(vectorResult.svg).height / extractSvgDimensions(vectorResult.svg).width)) },
                      type: imgResult.format.toLowerCase() === 'png' ? 'png' : 'jpg',
                    }),
                  ],
                }),
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { after: 180 },
                  children: [
                    new TextRun({
                      text: fallbackCaption,
                      italics: true,
                      size: 16,
                      color: C.mutedText,
                      font: 'Calibri',
                    }),
                  ],
                })
              );
            }
          }
        }
      } else if (resolvedVisual.type === 'vector_svg' && resolvedVisual.svg) {
        const imgResult = await svgToPngBuffer(resolvedVisual.svg);
        if (imgResult) {
          elements.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 200, after: 80 },
              children: [
                new ImageRun({
                  data: imgResult.buffer,
                  transformation: { width: 500, height: Math.round(500 * (extractSvgDimensions(resolvedVisual.svg).height / extractSvgDimensions(resolvedVisual.svg).width)) },
                  type: imgResult.format.toLowerCase() === 'png' ? 'png' : 'jpg',
                }),
              ],
            }),
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 180 },
              children: [
                new TextRun({
                  text: resolvedVisual.caption,
                  italics: true,
                  size: 16, // 8pt
                  color: C.mutedText,
                  font: 'Calibri',
                }),
              ],
            })
          );
        }
      } else if (resolvedVisual.type === 'openverse_media' && resolvedVisual.mediaAsset) {
        const imgUrl = resolvedVisual.mediaAsset.thumbnailUrl || resolvedVisual.mediaAsset.imageUrl;
        const imgResult = await downloadAndProcessImage(imgUrl);
        if (imgResult) {
          if (openverseCollector) {
            openverseCollector.push(resolvedVisual.mediaAsset);
          }
          const ratio = imgResult.height / imgResult.width;
          const targetWidth = 500;
          const targetHeight = Math.round(Math.min(380, Math.max(200, targetWidth * (ratio || 0.65))));

          elements.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 200, after: 80 },
              children: [
                new ImageRun({
                  data: imgResult.buffer,
                  transformation: { width: targetWidth, height: targetHeight },
                  type: 'jpg',
                }),
              ],
            }),
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 180 },
              children: [
                new TextRun({
                  text: resolvedVisual.caption,
                  italics: true,
                  size: 16, // 8pt
                  color: C.mutedText,
                  font: 'Calibri',
                }),
              ],
            })
          );
        }
      }
    }
  }

  // Si la misión abarca 3 o más sesiones, la Sesión 2 inicia en el Modelado Docente
  if (totalSessionsCount >= 3) {
    const s2 = coveredSessions[1];
    const s2Meta = getSessionMetaFromSequence(sequenceJson, s2, blockIndex, 'Desarrollo', 'Modelado y Práctica Guiada');
    elements.push(buildDocxSessionDivider(s2, s2Meta.phase, getPhaseColorHex(s2Meta.phase), 50, s2Meta.title));

    // Fase D: flujo de la Sesión 2 desde su sessionPlan (libro ↔ solucionario)
    const planS2 = mission.sessionPlans?.find((p) => p.sessionNumber === s2);
    if (planS2) {
      await renderStudentPlanFlow(elements, planS2, s2, s2Meta, getPhaseColorHex(s2Meta.phase), CONTENT_W, 1);
    } else {
      logger.warn('[docx-workbook] Fallback determinista de sesión (sin sessionPlan):', {
        blockIndex,
        missionIndex: mission.missionIndex,
        sessionNumber: s2,
        sessionPlansCount: mission.sessionPlans?.length ?? 0,
        section: 'modelado',
      });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // FASE 2: DESARROLLO (Yo Hago + Nosotros Hacemos en Layout de 2 Columnas 70/30)
  // ══════════════════════════════════════════════════════════════════════════════
  const desarrolloMain: (Paragraph | Table)[] = [];
  const desarrolloSidebar: (Paragraph | Table)[] = [];
  // H-6: texto largo (> 400 palabras) => ancho completo con widgets inline; si no, 2 columnas 70/30
  const desarrolloWide = countWords(mission.iDoSection?.stepByStepDemo, mission.weDoSection?.guidedPractice) > TWO_COLUMN_WORD_LIMIT;
  const desarrolloW = desarrolloWide ? CONTENT_W : LAYOUT_LEFT_W;
  const desarrolloSideW = desarrolloWide ? CONTENT_W : SIDEBAR_CARD_W;

  // Sidebar de Desarrollo: Badge temático + Widget ESTUDIO ACTIVO (F-70)
  desarrolloSidebar.push(
    buildDocxSidebarHeaderBadge(
      `MISIÓN ${missionNumber} · DESARROLLO`,
      'Protocolo de Taller y Práctica',
      SECTION_HEX.yoHago,
      desarrolloSideW
    ),
    buildDocxStudyTipBox(undefined, desarrolloSideW)
  );

  // 3. Yo Hago (Demostración)
  desarrolloMain.push(
    sectionGap(),
    buildDocxSectionHeader('👨‍🏫 3. Yo Hago: Demostración y Protocolo Guiado por el Docente', SECTION_HEX.yoHago, '[MODELO DOCENTE]', desarrolloW)
  );

  const labSteps = parseLabStepsFromProse(mission.iDoSection.stepByStepDemo);
  if (labSteps.length >= 3) {
    desarrolloMain.push(buildDocxStepCardGrid(labSteps, desarrolloW));
  } else {
    // stepByStepDemo multipárrafo dividido con espaciado (paridad PDF parseParagraphs)
    desarrolloMain.push(
      ...buildDocxBodyParagraphs(mission.iDoSection.stepByStepDemo, { before: 100, after: 200 })
    );
  }

  // Tip metodológico / seguridad contextualizado a la asignatura
  const demoCallout = extractCalloutBox(mission.iDoSection.stepByStepDemo || '', {
    missionNumber,
    defaultType: 'tip_taller',
    defaultTitle: resolveDemoCalloutTitle(subjectName),
    defaultSubjectName: subjectName,
  });
  if (demoCallout) {
    desarrolloMain.push(buildDocxCalloutBox(demoCallout, desarrolloW));
  }

  // 4. Nosotros Hacemos (Práctica Colaborativa) y Distribución de Sesiones
  if (totalSessionsCount <= 3) {
    // Si la misión abarca exactamente 2 sesiones (caso estándar), la Sesión 2 inicia en la Práctica Guiada
    if (totalSessionsCount === 2) {
      const s2 = coveredSessions[1];
      const s2Meta = getSessionMetaFromSequence(sequenceJson, s2, blockIndex, 'Desarrollo', 'Práctica Guiada, Reto y Cierre');
      desarrolloMain.push(buildDocxSessionDivider(s2, s2Meta.phase, getPhaseColorHex(s2Meta.phase), 50, s2Meta.title));

      // Fase D: flujo de la Sesión 2 desde su sessionPlan (libro ↔ solucionario)
      const planS2 = mission.sessionPlans?.find((p) => p.sessionNumber === s2);
      if (planS2) {
        await renderStudentPlanFlow(desarrolloMain, planS2, s2, s2Meta, getPhaseColorHex(s2Meta.phase), desarrolloW, 1);
      } else {
        logger.warn('[docx-workbook] Fallback determinista de sesión (sin sessionPlan):', {
          blockIndex,
          missionIndex: mission.missionIndex,
          sessionNumber: s2,
          sessionPlansCount: mission.sessionPlans?.length ?? 0,
          section: 'practica-guiada',
        });
      }
    }

    desarrolloMain.push(
      sectionGap(),
      buildDocxSectionHeader('👥 4. Nosotros Hacemos: Práctica Guiada y Cuaderno Activo', SECTION_HEX.hacemos, '[TRABAJO EN EQUIPO]', desarrolloW)
    );
    await pushSessionFigure(
      desarrolloMain,
      coveredSessions[1] ?? coveredSessions[0] ?? 1,
      mission.sessionTopic || mission.title,
      `${mission.conceptZero.coreExplanation || ''} ${mission.sessionFocus || ''}`
    );
    desarrolloMain.push(...buildDocxPracticeTasks(mission.weDoSection.guidedPractice));

    if (mission.weDoSection.workbookElements) {
      for (const el of mission.weDoSection.workbookElements) {
        desarrolloMain.push(...renderWorkbookElement(el));
      }
    }
  } else {
    // Misión con >= 4 sesiones: distribuir tareas y elementos entre las sesiones intermedias (coveredSessions[2..totalSessionsCount-2])
    const midSessions = coveredSessions.slice(2, totalSessionsCount - 1);
    const allWeDoTasks = extractTaskStrings(mission.weDoSection.guidedPractice);
    const allWeDoElements = mission.weDoSection.workbookElements || [];
    const taskBuckets = distributeItems(allWeDoTasks, midSessions.length);
    const elemBuckets = distributeItems(allWeDoElements, midSessions.length);

    desarrolloMain.push(
      sectionGap(),
      buildDocxSectionHeader('👥 4. Nosotros Hacemos: Práctica Guiada y Cuaderno Activo', SECTION_HEX.hacemos, '[TRABAJO EN EQUIPO]', desarrolloW)
    );

    for (let mIdx = 0; mIdx < midSessions.length; mIdx++) {
      const sNum = midSessions[mIdx];
      const sMeta = getSessionMetaFromSequence(
        sequenceJson,
        sNum,
        blockIndex,
        'Desarrollo',
        `Práctica Colaborativa y Taller de Aplicación (Sesión ${sNum})`
      );
      const phaseColor = getPhaseColorHex(sMeta.phase);
      desarrolloMain.push(buildDocxSessionDivider(sNum, sMeta.phase, phaseColor, 50, sMeta.title));

      // Plan de sesión generado por IA (Opción B) — priorizado sobre el fallback determinista
      const plan = mission.sessionPlans?.find((p) => p.sessionNumber === sNum);
      if (!plan) {
        // Fase C (anti-fallback silencioso): el contenido de esta sesión sale de los
        // pools deterministas de la misión, no de su sessionPlan.
        logger.warn('[docx-workbook] Fallback determinista de sesión (sin sessionPlan):', {
          blockIndex,
          missionIndex: mission.missionIndex,
          sessionNumber: sNum,
          sessionPlansCount: mission.sessionPlans?.length ?? 0,
        });
      }

      // LIBRO PARA EL ESTUDIANTE — flujo completo desde sessionPlan (misma
      // impresión que s1/s2/última; ver renderStudentPlanFlow — Fase D).
      await renderStudentPlanFlow(
        desarrolloMain,
        plan ?? null,
        sNum,
        sMeta,
        phaseColor,
        desarrolloW,
        mIdx,
        taskBuckets[mIdx],
        elemBuckets[mIdx],
      );
    }
  }

  // Agregamos layout de 2 columnas de Desarrollo
  elements.push(...buildDocxAdaptiveLayout(desarrolloMain, desarrolloSidebar, desarrolloWide));

  // 5. Tú Haces (Reto Autónomo)
  if (totalSessionsCount >= 3) {
    const lastSession = coveredSessions[totalSessionsCount - 1];
    const lastMeta = getSessionMetaFromSequence(sequenceJson, lastSession, blockIndex, 'Cierre', 'Reto Autónomo y Cierre Formativo');
    elements.push(buildDocxSessionDivider(lastSession, lastMeta.phase, getPhaseColorHex(lastMeta.phase), 50, lastMeta.title));

    // Fase D: flujo de la última sesión desde su sessionPlan (libro ↔ solucionario)
    const planLast = mission.sessionPlans?.find((p) => p.sessionNumber === lastSession);
    if (planLast) {
      await renderStudentPlanFlow(elements, planLast, lastSession, lastMeta, getPhaseColorHex(lastMeta.phase), CONTENT_W, 2);
    } else {
      logger.warn('[docx-workbook] Fallback determinista de sesión (sin sessionPlan):', {
        blockIndex,
        missionIndex: mission.missionIndex,
        sessionNumber: lastSession,
        sessionPlansCount: mission.sessionPlans?.length ?? 0,
        section: 'cierre',
      });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // FASE 3: CIERRE Y RETO AUTÓNOMO (Tú Haces + Checkpoint en Layout de 2 Columnas 70/30)
  // ══════════════════════════════════════════════════════════════════════════════
  const cierreMain: (Paragraph | Table)[] = [];
  const cierreSidebar: (Paragraph | Table)[] = [];
  // H-6: texto largo (> 400 palabras) => ancho completo con widgets inline; si no, 2 columnas 70/30
  const cierreWide = countWords(mission.youDoSection?.autonomousChallenge, mission.formativeCheckpoint?.question, mission.formativeCheckpoint?.reflectionPrompts, mission.formativeCheckpoint?.criteriaChecklist) > TWO_COLUMN_WORD_LIMIT;
  const cierreW = cierreWide ? CONTENT_W : LAYOUT_LEFT_W;
  const cierreSideW = cierreWide ? CONTENT_W : SIDEBAR_CARD_W;

  // Sidebar de Cierre: Badge temático + Widget MISIÓN SÍNTESIS (F-70)
  cierreSidebar.push(
    buildDocxSidebarHeaderBadge(
      `MISIÓN ${missionNumber} · SÍNTESIS`,
      'Consolidación de Evidencias',
      SECTION_HEX.tuHaces,
      cierreSideW
    ),
    buildDocxMissionSynthesisBox(missionNumber, cierreSideW)
  );

  cierreMain.push(
    sectionGap(),
    buildDocxSectionHeader('✏️ 5. Tú Haces: Reto Autónomo de Aplicación Real', SECTION_HEX.tuHaces, '[HAGO Y RESUELVO]', cierreW),
    ...buildDocxPracticeTasks(mission.youDoSection.autonomousChallenge)
  );

  if (mission.youDoSection.workbookElements) {
    for (const el of mission.youDoSection.workbookElements) {
      cierreMain.push(...renderWorkbookElement(el));
    }
  }

  // 7. Checkpoint Formativo
  if (mission.formativeCheckpoint) {
    cierreMain.push(
      sectionGap(),
      buildDocxSectionHeader('🎯 7. Punto de Control Formativo (Metacognición y Criterios)', SECTION_HEX.checkpoint, '[MI ENTREGA]', cierreW),
      new Paragraph({
        spacing: { before: 100, after: 100 },
        children: [
          new TextRun({
            text: `Pregunta de autoevaluación: ${mission.formativeCheckpoint.question}`,
            bold: true,
            size: 22,
            color: C.midBlue,
            font: 'Calibri',
          }),
        ],
      })
    );

    if (mission.formativeCheckpoint.reflectionPrompts) {
      mission.formativeCheckpoint.reflectionPrompts.forEach((prompt) => {
        cierreMain.push(
          new Paragraph({
            spacing: { ...PARA_SPACING },
            children: [
              new TextRun({ text: `• ${prompt}`, size: 20, font: 'Calibri' }),
            ],
          })
        );
      });
    }

    if (mission.formativeCheckpoint.criteriaChecklist) {
      cierreMain.push(
        new Paragraph({
          spacing: { before: 100, after: 60 },
          children: [
            new TextRun({ text: 'Criterios de Verificación:', bold: true, size: 20, font: 'Calibri' }),
          ],
        })
      );
      mission.formativeCheckpoint.criteriaChecklist.forEach((crit) => {
        cierreMain.push(
          new Paragraph({
            spacing: { after: 120 },
            children: [
              new TextRun({ text: `☐ ${crit}`, size: 20, font: 'Calibri' }),
            ],
          })
        );
      });
    }
  }

  // Agregamos layout de 2 columnas de Cierre
  elements.push(...buildDocxAdaptiveLayout(cierreMain, cierreSidebar, cierreWide));

  // 6. Troubleshooting (Zona de Depuración) — Se despliega a ancho completo
  if (mission.troubleshooting && mission.troubleshooting.length > 0) {
    elements.push(
      sectionGap(),
      buildDocxSectionHeader('⚠️ 6. Matriz de Resiliencia y Depuración: "¿Qué hacer si falla?"', SECTION_HEX.resiliencia, '[ERROR COMÚN]'),
      buildTroubleshootTable(mission.troubleshooting)
    );
  }

  // ── Semáforo de Aprendizaje Metacognitivo (Paridad con PDF) ─────────────
  const trafficLight = mission.metacognitiveTrafficLight ||
    buildMetacognitiveTrafficLight(mission.title, subjectName || 'la asignatura');
  if (trafficLight) {
    elements.push(...buildDocxMetacognitiveLight(trafficLight));
  }

  // ── Rúbrica Analítica Formativa de la Misión MCCEMS (Paridad con PDF) ────
  const missionExtra = mission as unknown as Record<string, unknown>;
  const missionRubric =
    (Array.isArray(missionExtra.missionRubric) ? (missionExtra.missionRubric as import('@/types/work-textbook').EvaluationRubricCriterion[]) : undefined) ||
    generateMissionRubric(mission, subjectName, blockName);
  if (missionRubric && missionRubric.length > 0) {
    elements.push(...buildDocxMissionRubricTable(missionRubric));
  }

  // ── Cierre de Misión: QR Institucional de Validación y Sello Curricular (Fase V4) ──
  const hashMission = crypto
    .createHash('sha256')
    .update(`${planningId || 'sigpda'}|${blockIndex ?? 0}|${missionNumber}`)
    .digest('hex');
  const missionVerificationUrl = getVerificationUrl(hashMission);
  elements.push(await buildDocxMissionQrBox(missionVerificationUrl, hashMission));

  return elements;
}

function renderWorkbookElement(element: WorkbookElement): (Paragraph | Table)[] {
  const items: (Paragraph | Table)[] = [];

  if (element.title) {
    items.push(
      new Paragraph({
        spacing: { before: 150, after: 60 },
        children: [
          new TextRun({
            text: `[Actividad] ${stripMarkdown(stripWorkbookTags(element.title))}`,
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  if (element.instruction) {
    items.push(
      new Paragraph({
        spacing: { after: 120 },
        children: [
          new TextRun({
            text: `Instrucción: ${element.instruction}`,
            italics: true,
            size: 20,
            color: C.mutedText,
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  switch (element.type) {
    case 'lines': {
      const rowCount = element.config?.rows || 4;
      for (let i = 0; i < rowCount; i++) {
        items.push(
          new Paragraph({
            spacing: { before: 60, after: 60 },
            children: [
              new TextRun({
                text: `${i + 1}. .....................................................................................................................................................................`,
                color: C.mutedText,
                size: 18,
                font: 'Consolas',
              }),
            ],
          })
        );
      }
      break;
    }

    case 'checkbox_list': {
      const cbs = element.config?.checkboxes?.length
        ? element.config.checkboxes
        : [
            'He verificado los requerimientos antes de iniciar.',
            'Los resultados coinciden con los parámetros especificados.',
            'El espacio de trabajo quedó limpio y ordenado.',
          ];
      cbs.forEach((cb) => {
        items.push(
          new Paragraph({
            spacing: { before: 40, after: 40 },
            children: [
              new TextRun({ text: `☐  ${stripMarkdown(stripWorkbookTags(cb))}`, size: 20, font: 'Calibri' }),
            ],
          })
        );
      });
      break;
    }

    case 'empty_table':
    case 'data_recording': {
      const rawCols = element.config?.cols?.length
        ? element.config.cols
        : ['Aspecto / Variable', 'Descripción / Parámetro', 'Observación / Registro'];
      const cols = rawCols.map((col) => stripMarkdown(stripWorkbookTags(col)));
      const sampleRows = element.config?.sampleRows || 4;
      const colWidth = Math.floor(CONTENT_W / cols.length);

      const tableRows: TableRow[] = [
        new TableRow({
          children: cols.map((col) =>
            cell(col, { w: colWidth, bold: true, fill: C.tableBg, color: C.navy })
          ),
        }),
      ];

      for (let r = 0; r < sampleRows; r++) {
        tableRows.push(
          new TableRow({
            children: cols.map(() => cell(' ', { w: colWidth, fill: C.white })),
          })
        );
      }

      items.push(
        new Table({
          width: { size: CONTENT_W, type: WidthType.DXA },
          rows: tableRows,
        })
      );
      break;
    }

    case 'code_box': {
      const rawCode = element.config?.initialCode || '';
      const isRealCode = rawCode.trim().length > 0 && !rawCode.startsWith('// Escribe');
      const firstLine = rawCode.split('\n').find((l) => l.trim().length > 0) || '';
      const detectedLanguage: 'python' | 'bash' = /^\s*\$/.test(firstLine) ? 'bash' : 'python';
      const defaultTitle = detectedLanguage === 'bash' ? 'Terminal de Comandos / Bash' : 'Editor de Código Python';
      const boxTitle = element.title ? `Editor de Código — ${element.title}` : defaultTitle;

      if (isRealCode) {
        const highlightedLines = highlightCodeBlock(rawCode, detectedLanguage);
        items.push(
          new Table({
            width: { size: CONTENT_W, type: WidthType.DXA },
            rows: [
              // Barra superior estilo IDE
              new TableRow({
                children: [
                  new TableCell({
                    width: { size: CONTENT_W, type: WidthType.DXA },
                    shading: { fill: rgbToHex(CODE_IDE.gutterBg), type: ShadingType.CLEAR },
                    borders: thinBorder(rgbToHex(CODE_IDE.border)),
                    margins: { top: 80, bottom: 80, left: 140, right: 140 },
                    children: [
                      new Paragraph({
                        spacing: { before: 40, after: 40 },
                        children: [
                          new TextRun({
                            text: `● ● ●  ${boxTitle}`,
                            font: 'Consolas',
                            size: 16, // 8pt
                            color: rgbToHex(CODE_IDE.baseText),
                          }),
                        ],
                      }),
                    ],
                  }),
                ],
              }),
              // Cuerpo del editor con gutter y resaltado sintáctico
              new TableRow({
                children: [
                  new TableCell({
                    width: { size: CONTENT_W, type: WidthType.DXA },
                    shading: { fill: rgbToHex(CODE_IDE.editorBg), type: ShadingType.CLEAR },
                    borders: thinBorder(rgbToHex(CODE_IDE.border)),
                    margins: { top: 100, bottom: 100, left: 140, right: 140 },
                    children: highlightedLines.map((hLine) => {
                      const lineRuns: TextRun[] = [
                        new TextRun({
                          text: `${String(hLine.lineNumber).padStart(2, ' ')}  `,
                          font: 'Consolas',
                          size: 17,
                          color: rgbToHex(CODE_IDE.gutterText),
                        }),
                      ];
                      for (const t of hLine.tokens) {
                        lineRuns.push(
                          new TextRun({
                            text: t.text,
                            font: 'Consolas',
                            size: 17,
                            color: rgbToHex(t.color),
                            bold: t.bold,
                            italics: t.italic || false,
                          })
                        );
                      }
                      return new Paragraph({
                        spacing: { before: 15, after: 15 },
                        children: lineRuns,
                      });
                    }),
                  }),
                ],
              }),
            ],
          })
        );
      } else {
        // Caja vacía print-friendly para resolver con pluma en papel
        const emptyLines = Array.from({ length: 10 }, (_, i) => i + 1);
        items.push(
          new Table({
            width: { size: CONTENT_W, type: WidthType.DXA },
            rows: [
              new TableRow({
                children: [
                  new TableCell({
                    width: { size: CONTENT_W, type: WidthType.DXA },
                    shading: { fill: rgbToHex(CODE_IDE.gutterBg), type: ShadingType.CLEAR },
                    borders: thinBorder(rgbToHex(CODE_IDE.border)),
                    margins: { top: 80, bottom: 80, left: 140, right: 140 },
                    children: [
                      new Paragraph({
                        spacing: { before: 40, after: 40 },
                        children: [
                          new TextRun({
                            text: `● ● ●  ${boxTitle} (Área de desarrollo del estudiante)`,
                            font: 'Consolas',
                            size: 16,
                            color: rgbToHex(CODE_IDE.baseText),
                          }),
                        ],
                      }),
                    ],
                  }),
                ],
              }),
              new TableRow({
                children: [
                  new TableCell({
                    width: { size: CONTENT_W, type: WidthType.DXA },
                    shading: { fill: rgbToHex(CODE_IDE.editorEmptyBg), type: ShadingType.CLEAR },
                    borders: thinBorder(rgbToHex(CODE_IDE.emptyLineRule)),
                    margins: { top: 100, bottom: 100, left: 140, right: 140 },
                    children: emptyLines.map((lineNum) =>
                      new Paragraph({
                        spacing: { before: 30, after: 30 },
                        children: [
                          new TextRun({
                            text: `${String(lineNum).padStart(2, ' ')} | `,
                            font: 'Consolas',
                            size: 17,
                            color: rgbToHex(CODE_IDE.gutterText),
                          }),
                          new TextRun({
                            text: '                                                                                  ',
                            font: 'Consolas',
                            size: 17,
                            color: rgbToHex(CODE_IDE.emptyLineRule),
                          }),
                        ],
                      })
                    ),
                  }),
                ],
              }),
            ],
          })
        );
      }
      break;
    }

    case 'drawing_box': {
      items.push(
        new Table({
          width: { size: CONTENT_W, type: WidthType.DXA },
          rows: [
            new TableRow({
              children: [
                new TableCell({
                  width: { size: CONTENT_W, type: WidthType.DXA },
                  shading: { fill: C.lightBg, type: ShadingType.CLEAR },
                  borders: dottedBorder(),
                  margins: { top: 600, bottom: 600, left: 200, right: 200 },
                  children: [
                    new Paragraph({
                      alignment: AlignmentType.CENTER,
                      spacing: { before: 100, after: 100 },
                      children: [
                        new TextRun({
                          text: '[ Espacio reservado para esquema, diagrama o boceto a mano ]',
                          italics: true,
                          size: 20,
                          color: C.mutedText,
                          font: 'Calibri',
                        }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        })
      );
      break;
    }
  }

  return items;
}

function buildTroubleshootTable(items: TroubleshootItem[]): Table {
  const colW1 = Math.floor(CONTENT_W * 0.25);
  const colW2 = Math.floor(CONTENT_W * 0.25);
  const colW3 = Math.floor(CONTENT_W * 0.30);
  const colW4 = Math.floor(CONTENT_W * 0.20);

  const rows: TableRow[] = [
    new TableRow({
      children: [
        cell('Síntoma / Falla Observable', { w: colW1, bold: true, fill: C.navy, color: C.white }),
        cell('Causa Técnica Subyacente', { w: colW2, bold: true, fill: C.navy, color: C.white }),
        cell('Pasos de Solución Metódica', { w: colW3, bold: true, fill: C.navy, color: C.white }),
        cell('Tip de Prevención Futura', { w: colW4, bold: true, fill: C.navy, color: C.white }),
      ],
    }),
  ];

  items.forEach((t) => {
    const steps = Array.isArray(t.solutionSteps) ? t.solutionSteps.join('; ') : String(t.solutionSteps || t.solution || '');
    rows.push(
      new TableRow({
        children: [
          cell(t.symptom, { bold: true, color: C.midBlue }),
          cell(t.rootCause || t.cause || 'Desajuste de parámetros'),
          cell(steps),
          cell(t.preventionTip || t.prevention || 'Revisar manual antes de operar'),
        ],
      })
    );
  });

  return new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    rows,
  });
}

function buildProjectSection(
  project: ProjectSection,
  sessionList?: number[],
  uacName?: string
): (Paragraph | Table)[] {
  // Paridad Libro ↔ Plan: tokens [[material:...]] de fases/instrucciones/cronograma →
  // etiqueta humana. requiredMaterials se conserva crudo: de ahí se resuelven las
  // figuras de materiales (T-IMG-06).
  const rawRequiredMaterials = project.requiredMaterials;
  project = stripMaterialTokensDeep(project);
  project.requiredMaterials = rawRequiredMaterials;

  const elements: (Paragraph | Table)[] = [
    new Paragraph({
      spacing: { before: 200, after: 100 },
      children: [
        new TextRun({
          text: 'PROYECTO FORMATIVO INTEGRADOR: ARTEFACTO COMUNITARIO',
          bold: true,
          size: 32,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 150 },
      children: [
        new TextRun({
          text: `Artefacto o Producto Central: ${project.artifactName}`,
          bold: true,
          size: 24,
          color: C.midBlue,
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 250, line: 360 },
      children: [
        new TextRun({
          text: `Impacto y Utilidad Comunitaria (PAEC): ${project.communityUtility}`,
          size: 22,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  // Objetivos de Aprendizaje
  if (project.learningObjectives && project.learningObjectives.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 150, after: 80 },
        children: [
          new TextRun({
            text: 'Objetivos Formativos y de Aprendizaje del Proyecto:',
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
    for (const obj of project.learningObjectives) {
      elements.push(
        new Paragraph({
          spacing: { after: 50 },
          children: [
            new TextRun({ text: `[✓]  ${obj}`, size: 20, font: 'Calibri' }),
          ],
        })
      );
    }
  }

  // Materiales e Insumos
  if (project.requiredMaterials && project.requiredMaterials.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 150, after: 80 },
        children: [
          new TextRun({
            text: 'Materiales, Herramientas e Insumos Requeridos:',
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
    for (const mat of project.requiredMaterials) {
      const matStr = resolveMaterialString(mat);
      const cleanMat = stripMaterialTokens(matStr);
      elements.push(
        new Paragraph({
          spacing: { after: 50 },
          children: [
            new TextRun({ text: `☐  ${cleanMat}`, size: 20, font: 'Calibri' }),
          ],
        })
      );
    }

    // Figuras de materiales resueltas con ImageRun y readMaterialPng (T-IMG-06)
    const allTokens = project.requiredMaterials.flatMap((mat) =>
      parseMaterialTokensWithFallback(resolveMaterialString(mat), { uacName })
    );
    const uniqueTokens = Array.from(new Map(allTokens.map((t) => [t.slug, t])).values());

    if (uniqueTokens.length > 0) {
      const figureCells: TableCell[] = [];
      const cols = Math.min(uniqueTokens.length, 3);
      const colWidthDxa = Math.floor(CONTENT_W / cols);

      for (const tok of uniqueTokens) {
        const pngBuffer = readMaterialPng(tok.slug);
        if (!pngBuffer) continue;

        const caption = tok.item?.altText || tok.label;
        const cellChildren: Paragraph[] = [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 80, after: 40 },
            children: [
              new ImageRun({
                data: pngBuffer,
                transformation: { width: 100, height: 100 },
                type: 'png',
              }),
            ],
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 80 },
            children: [
              new TextRun({
                text: caption,
                size: 16,
                font: 'Calibri',
                color: C.mutedText,
                italics: true,
              }),
            ],
          }),
        ];

        figureCells.push(
          new TableCell({
            width: { size: colWidthDxa, type: WidthType.DXA },
            shading: { fill: 'F8FAFC', type: ShadingType.CLEAR },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
              left: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
              right: { style: BorderStyle.SINGLE, size: 4, color: 'E2E8F0' },
            },
            children: cellChildren,
          })
        );
      }

      if (figureCells.length > 0) {
        const rows: TableRow[] = [];
        for (let i = 0; i < figureCells.length; i += cols) {
          rows.push(
            new TableRow({
              children: figureCells.slice(i, i + cols),
            })
          );
        }

        elements.push(
          new Paragraph({ spacing: { before: 100, after: 60 } }),
          new Table({
            width: { size: CONTENT_W, type: WidthType.DXA },
            rows,
          })
        );
      }
    }
  }

  // Pasos de Ejecución Procedimental
  if (project.executionSteps && project.executionSteps.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 150, after: 80 },
        children: [
          new TextRun({
            text: 'Secuencia Procedimental de Construcción:',
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
    for (const step of project.executionSteps) {
      const { stepText } = resolveStepDetails(step);
      elements.push(
        new Paragraph({
          spacing: { after: 50 },
          children: [
            new TextRun({ text: stepText, size: 20, font: 'Calibri' }),
          ],
        })
      );
    }
  }

  // Cronograma de Fases
  elements.push(
    new Paragraph({
      spacing: { before: 180, after: 100 },
      children: [
        new TextRun({
          text: 'Cronograma de Fases de Construcción y Entregables:',
          bold: true,
          size: 22,
          color: C.navy,
          font: 'Calibri',
        }),
      ],
    })
  );

  if (project.phases && project.phases.length > 0) {
    // ── Flujo de Procesos y Fases (Fase 4: Process Flow Banner 100% Offline) ───
    const processSteps = extractProcessFlowSteps(project.phases);
    if (processSteps.length >= 2) {
      elements.push(buildDocxProcessFlowBanner(processSteps, 'Ruta de Desarrollo del Proyecto'));
    }

    const colW1 = Math.floor(CONTENT_W * 0.15);
    const colW2 = Math.floor(CONTENT_W * 0.30);
    const colW3 = Math.floor(CONTENT_W * 0.15);
    const colW4 = Math.floor(CONTENT_W * 0.40);

    const phaseRows: TableRow[] = [
      new TableRow({
        children: [
          cell('Fase', { w: colW1, bold: true, fill: C.navy, color: C.white }),
          cell('Título de la Etapa', { w: colW2, bold: true, fill: C.navy, color: C.white }),
          cell('Horas', { w: colW3, bold: true, fill: C.navy, color: C.white, align: AlignmentType.CENTER }),
          cell('Entregables y Criterios', { w: colW4, bold: true, fill: C.navy, color: C.white }),
        ],
      }),
    ];

    project.phases.forEach((p) => {
      phaseRows.push(
        new TableRow({
          children: [
            cell(`Fase ${p.phaseNum}`, { bold: true, color: C.midBlue }),
            cell(p.title),
            cell(`${p.allocatedHours} hrs`, { align: AlignmentType.CENTER }),
            cell(`${(p.deliverables || []).join(', ')} — ${p.instructions}`),
          ],
        })
      );
    });

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: phaseRows,
      })
    );
  }

  // Criterios de Entrega y Aceptación
  const criteriaList = [
    ...(project.acceptanceCriteria || []).map((c) => `[Criterio de Aceptación] ${c}`),
    ...(project.deliveryCriteria || []).map((d) => `[Condición de Entrega] ${d}`),
  ];
  if (criteriaList.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 180, after: 80 },
        children: [
          new TextRun({
            text: 'Criterios de Aceptación y Condiciones de Entrega Final:',
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
    for (const crit of criteriaList) {
      elements.push(
        new Paragraph({
          spacing: { after: 50 },
          children: [
            new TextRun({ text: `• ${crit}`, size: 20, font: 'Calibri' }),
          ],
        })
      );
    }
  }

  // Bitácora de Campo
  if (project.registrationFormat) {
    elements.push(
      new Paragraph({
        spacing: { before: 180, after: 80 },
        children: [
          new TextRun({
            text: 'Bitácora Técnica de Campo y Registro de Avances en Portafolio:',
            bold: true,
            size: 22,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );
    const regFormatText = formatRegistrationFormatText(project.registrationFormat, 'docx');

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: [
          new TableRow({
            children: [
              cell(regFormatText, {
                fill: C.lightBg,
                size: 18,
                font: 'Consolas',
              }),
            ],
          }),
        ],
      })
    );

    // Tabla de registro de bitácora y firmas de asesoría docente
    const logColW1 = Math.floor(CONTENT_W * 0.22);
    const logColW2 = Math.floor(CONTENT_W * 0.40);
    const logColW3 = Math.floor(CONTENT_W * 0.20);
    const logColW4 = Math.floor(CONTENT_W * 0.18);

    const logRows: TableRow[] = [
      new TableRow({
        children: [
          cell('Sesión / Fecha', { w: logColW1, bold: true, fill: C.midBlue, color: C.white }),
          cell('Actividad Procedimental Desarrollada', { w: logColW2, bold: true, fill: C.midBlue, color: C.white }),
          cell('Evidencia Obtenida', { w: logColW3, bold: true, fill: C.midBlue, color: C.white }),
          cell('Firma y Sello Docente', { w: logColW4, bold: true, fill: C.midBlue, color: C.white, align: AlignmentType.CENTER }),
        ],
      }),
    ];

    const effectiveSessions = (sessionList && sessionList.length > 0)
      ? sessionList
      : [1, 2, 3, 4, 5];

    for (const s of effectiveSessions) {
      logRows.push(
        new TableRow({
          children: [
            cell(`Sesión ${s}: ___/___/2026`, { w: logColW1 }),
            cell(' ', { w: logColW2 }),
            cell(' ', { w: logColW3 }),
            cell(' ', { w: logColW4 }),
          ],
        })
      );
    }

    elements.push(
      new Paragraph({ spacing: { before: 100 } }),
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: logRows,
      })
    );
  }

  return elements;
}

function buildEvaluationSection(evalSection: EvaluationSection): (Paragraph | Table)[] {
  evalSection = stripMaterialTokensDeep(evalSection);
  const elements: (Paragraph | Table)[] = [
    new Paragraph({
      spacing: { before: 200, after: 100 },
      children: [
        new TextRun({
          text: 'INSTRUMENTOS OFICIALES DE EVALUACIÓN FORMATIVA Y SUMATIVA (NEM)',
          bold: true,
          size: 32,
          color: C.navy,
          font: 'Arial',
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 200 },
      children: [
        new TextRun({
          text: '1. Rúbrica Analítica por Niveles de Desempeño Oficiales (MCCEMS):',
          bold: true,
          size: 24,
          color: C.midBlue,
          font: 'Calibri',
        }),
      ],
    }),
  ];

  // Rúbrica
  const rubricCols = [
    { title: 'Criterio y Ponderación', w: Math.floor(CONTENT_W * 0.24) },
    { title: 'Sobresaliente (10-9)', w: Math.floor(CONTENT_W * 0.19) },
    { title: 'Notable (8-7)', w: Math.floor(CONTENT_W * 0.19) },
    { title: 'Suficiente (6-5)', w: Math.floor(CONTENT_W * 0.19) },
    { title: 'Insuficiente (4-1)', w: Math.floor(CONTENT_W * 0.19) },
  ];

  const rubricRows: TableRow[] = [
    new TableRow({
      children: rubricCols.map((col) =>
        cell(col.title, { w: col.w, bold: true, fill: C.navy, color: C.white })
      ),
    }),
  ];

  evalSection.rubric.forEach((crit) => {
    rubricRows.push(
      new TableRow({
        children: [
          cell(`${crit.criterion}\n(Ponderación: ${crit.weightPercent}%)`, { bold: true }),
          cell(getRubricLevelDescriptor(crit.levels, 'sobresaliente')),
          cell(getRubricLevelDescriptor(crit.levels, 'notable')),
          cell(getRubricLevelDescriptor(crit.levels, 'suficiente')),
          cell(getRubricLevelDescriptor(crit.levels, 'insuficiente')),
        ],
      })
    );
  });

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: rubricRows,
    })
  );

  // Lista de Cotejo
  if (evalSection.checklist && evalSection.checklist.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 300, after: 150 },
        children: [
          new TextRun({
            text: '2. Lista de Verificación Técnica del Entregable:',
            bold: true,
            size: 24,
            color: C.navy,
            font: 'Calibri',
          }),
        ],
      })
    );

    const chkCols = [
      { title: 'Reactivo Observable', w: Math.floor(CONTENT_W * 0.60) },
      { title: 'Categoría', w: Math.floor(CONTENT_W * 0.20) },
      { title: 'Cumple (Sí / No)', w: Math.floor(CONTENT_W * 0.20) },
    ];

    const chkRows: TableRow[] = [
      new TableRow({
        children: chkCols.map((c) =>
          cell(c.title, { w: c.w, bold: true, fill: C.midBlue, color: C.white })
        ),
      }),
    ];

    evalSection.checklist.forEach((item) => {
      chkRows.push(
        new TableRow({
          children: [
            cell(item.item),
            cell(item.category || 'General'),
            cell('[  ] Sí   [  ] No', { align: AlignmentType.CENTER }),
          ],
        })
      );
    });

    elements.push(
      new Table({
        width: { size: CONTENT_W, type: WidthType.DXA },
        rows: chkRows,
      })
    );
  }

  // 3. Evaluación Formativa Escalonada por Niveles de Dominio (Tiered Exercises)
  if (evalSection.tieredExercises && evalSection.tieredExercises.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 300, after: 120 },
        children: [
          new TextRun({
            text: '3. Evaluación Formativa Escalonada por Niveles de Dominio Cognitivo:',
            bold: true,
            size: 26,
            color: C.navy,
            font: 'Arial',
          }),
        ],
      })
    );

    for (const tier of evalSection.tieredExercises || []) {
      const isBasico = tier.level === 'basico' || (tier.level as string) === 'básico';
      const isIntermedio = tier.level === 'intermedio';
      const tierColor =
        isBasico ? C.midBlue : isIntermedio ? C.gold : C.navy;
      const lvlLabel = (tier.levelName || (tier.level ? `Nivel ${tier.level}` : 'Nivel')).toUpperCase();

      elements.push(
        new Paragraph({
          spacing: { before: 180, after: 60 },
          children: [
            new TextRun({
              text: `▸ ${lvlLabel}`,
              bold: true,
              size: 22,
              color: tierColor,
              font: 'Calibri',
            }),
          ],
        })
      );

      if (tier.description) {
        elements.push(
          new Paragraph({
            spacing: { after: 100 },
            children: [
              new TextRun({
                text: tier.description,
                italics: true,
                size: 20,
                color: C.mutedText,
                font: 'Calibri',
              }),
            ],
          })
        );
      }

      for (let i = 0; i < (tier.exercises || []).length; i++) {
        const normEx = resolveExercise(tier.exercises[i], i + 1);

        elements.push(
          new Paragraph({
            spacing: { before: 100, after: 40 },
            children: [
              new TextRun({
                text: `Ejercicio ${normEx.number}: `,
                bold: true,
                size: 20,
                color: C.navy,
                font: 'Calibri',
              }),
              new TextRun({
                text: normEx.statement,
                size: 20,
                font: 'Calibri',
              }),
            ],
          })
        );

        if (normEx.contextOrData) {
          elements.push(
            new Paragraph({
              spacing: { after: 40 },
              children: [
                new TextRun({ text: 'Datos/Contexto: ', bold: true, size: 18, color: C.mutedText, font: 'Calibri' }),
                new TextRun({ text: normEx.contextOrData, size: 18, color: C.mutedText, font: 'Calibri' }),
              ],
            })
          );
        }

        if (normEx.hint) {
          elements.push(
            new Paragraph({
              spacing: { after: 40 },
              children: [
                new TextRun({ text: 'Pista: ', italics: true, bold: true, size: 18, color: C.midBlue, font: 'Calibri' }),
                new TextRun({ text: normEx.hint, italics: true, size: 18, color: C.midBlue, font: 'Calibri' }),
              ],
            })
          );
        }

        if (normEx.expectedOutputOrCriteria) {
          elements.push(
            new Paragraph({
              spacing: { after: 60 },
              children: [
                new TextRun({ text: 'Criterio esperado: ', bold: true, size: 18, color: C.darkText, font: 'Calibri' }),
                new TextRun({ text: normEx.expectedOutputOrCriteria, size: 18, color: C.darkText, font: 'Calibri' }),
              ],
            })
          );
        }

        // Renglones caligráficos para resolución
        const lineRows: TableRow[] = [];
        for (let l = 0; l < 3; l++) {
          lineRows.push(
            new TableRow({
              children: [
                new TableCell({
                  width: { size: CONTENT_W, type: WidthType.DXA },
                  borders: dottedBorder(),
                  margins: cellPadding(),
                  children: [new Paragraph({ spacing: { before: 80, after: 80 }, children: [] })],
                }),
              ],
            })
          );
        }
        elements.push(
          new Table({
            width: { size: CONTENT_W, type: WidthType.DXA },
            rows: lineRows,
          })
        );
      }
    }
  }

  // 4. Cuestionario de Juicio Crítico
  if (evalSection.criticalThinkingQuiz && evalSection.criticalThinkingQuiz.length > 0) {
    elements.push(
      new Paragraph({
        spacing: { before: 250, after: 100 },
        children: [
          new TextRun({
            text: '4. Cuestionario Formativo de Juicio Crítico y Transferencia:',
            bold: true,
            size: 24,
            color: C.navy,
            font: 'Arial',
          }),
        ],
      })
    );

    for (const q of evalSection.criticalThinkingQuiz) {
      elements.push(
        new Paragraph({
          spacing: { before: 100, after: 40 },
          children: [
            new TextRun({
              text: `Pregunta ${q.questionNumber}: `,
              bold: true,
              size: 20,
              color: C.navy,
              font: 'Calibri',
            }),
            new TextRun({
              text: q.question,
              size: 20,
              font: 'Calibri',
            }),
          ],
        })
      );

      if (q.scenario) {
        elements.push(
          new Paragraph({
            spacing: { after: 60 },
            children: [
              new TextRun({ text: 'Escenario: ', italics: true, bold: true, size: 18, color: C.mutedText, font: 'Calibri' }),
              new TextRun({ text: q.scenario, italics: true, size: 18, color: C.mutedText, font: 'Calibri' }),
            ],
          })
        );
      }

      // Renglones de respuesta
      const ansRows: TableRow[] = [];
      for (let l = 0; l < 3; l++) {
        ansRows.push(
          new TableRow({
            children: [
              new TableCell({
                width: { size: CONTENT_W, type: WidthType.DXA },
                borders: dottedBorder(),
                margins: cellPadding(),
                children: [new Paragraph({ spacing: { before: 80, after: 80 }, children: [] })],
              }),
            ],
          })
        );
      }
      elements.push(
        new Table({
          width: { size: CONTENT_W, type: WidthType.DXA },
          rows: ansRows,
        })
      );
    }
  }

  // 5. Reflexión Metacognitiva y Autoevaluación Formativa
  if (evalSection.metacognitiveReflection) {
    const meta = evalSection.metacognitiveReflection;
    const hasPrompts = meta.prompts && meta.prompts.length > 0;
    const hasScale = meta.selfAssessmentScale && meta.selfAssessmentScale.length > 0;

    if (hasPrompts || hasScale) {
      elements.push(
        new Paragraph({
          spacing: { before: 250, after: 100 },
          children: [
            new TextRun({
              text: '5. Reflexión Metacognitiva y Autoevaluación del Aprendiz:',
              bold: true,
              size: 24,
              color: C.navy,
              font: 'Arial',
            }),
          ],
        })
      );

      if (hasPrompts) {
        for (const prompt of meta.prompts) {
          elements.push(
            new Paragraph({
              spacing: { before: 100, after: 40 },
              children: [
                new TextRun({
                  text: `• ${prompt}`,
                  size: 20,
                  color: C.darkText,
                  font: 'Calibri',
                }),
              ],
            })
          );

          // 3 renglones de respuesta
          const metaRows: TableRow[] = [];
          for (let l = 0; l < 3; l++) {
            metaRows.push(
              new TableRow({
                children: [
                  new TableCell({
                    width: { size: CONTENT_W, type: WidthType.DXA },
                    borders: dottedBorder(),
                    margins: cellPadding(),
                    children: [new Paragraph({ spacing: { before: 80, after: 80 }, children: [] })],
                  }),
                ],
              })
            );
          }
          elements.push(
            new Table({
              width: { size: CONTENT_W, type: WidthType.DXA },
              rows: metaRows,
            })
          );
        }
      }

      if (hasScale) {
        elements.push(
          new Paragraph({
            spacing: { before: 150, after: 80 },
            children: [
              new TextRun({
                text: 'Escala de Autovaloración Formativa (1: En desarrollo, 5: Dominio consolidado):',
                bold: true,
                size: 20,
                color: C.navy,
                font: 'Calibri',
              }),
            ],
          })
        );

        const scaleCols = [
          { title: 'Dimensión del Aprendizaje', w: Math.floor(CONTENT_W * 0.35) },
          { title: 'Criterio de Desempeño Autoevaluado', w: Math.floor(CONTENT_W * 0.45) },
          { title: 'Autovaloración', w: Math.floor(CONTENT_W * 0.20) },
        ];

        const scaleRows: TableRow[] = [
          new TableRow({
            children: scaleCols.map((col) =>
              cell(col.title, { w: col.w, bold: true, fill: C.navy, color: C.white })
            ),
          }),
        ];

        meta.selfAssessmentScale!.forEach((item) => {
          scaleRows.push(
            new TableRow({
              children: [
                cell(item.dimension, { bold: true }),
                cell(item.description),
                cell('[ 1 ]  [ 2 ]  [ 3 ]  [ 4 ]  [ 5 ]', { align: AlignmentType.CENTER }),
              ],
            })
          );
        });

        elements.push(
          new Table({
            width: { size: CONTENT_W, type: WidthType.DXA },
            rows: scaleRows,
          })
        );
      }
    }
  }

  // 6. SECCIÓN V-B: BITÁCORA FORMATIVA Y REGULADORA (50-20-30)
  elements.push(
    new Paragraph({
      spacing: { before: 360, after: 120 },
      children: [
        new TextRun({
          text: 'SECCIÓN V-B: BITÁCORA FORMATIVA Y REGULADORA (50-20-30)',
          bold: true,
          size: 20,
          color: C.navy,
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 80, after: 140 },
      children: [
        new TextRun({
          text: 'Instrumento Oficial de Seguimiento Continuo (50% Proceso | 20% Colectivo | 30% Individual):',
          bold: true,
          size: 16,
          color: C.navy,
        }),
      ],
    })
  );

  // Tabla explicativa 50-20-30
  const bitacoraExplainCols = [
    { title: 'Componente (50-20-30)', w: Math.floor(CONTENT_W * 0.25) },
    { title: 'Tipo de Evidencia e Instrumento', w: Math.floor(CONTENT_W * 0.32) },
    { title: 'Ponderación', w: Math.floor(CONTENT_W * 0.15) },
    { title: 'Criterios Observables', w: Math.floor(CONTENT_W * 0.28) },
  ];

  const bitacoraExplainRows: TableRow[] = [
    new TableRow({
      children: bitacoraExplainCols.map((col) =>
        cell(col.title, { w: col.w, bold: true, fill: C.navy, color: C.white })
      ),
    }),
    new TableRow({
      children: [
        cell('Nivel de Proceso (50%)', { bold: true }),
        cell('Observación continua en aula y diálogo reflexivo'),
        cell('50%', { align: AlignmentType.CENTER, bold: true }),
        cell('Participativo (1), Dialogante (2), Cuestionador (3), Apoyo mutuo (4)'),
      ],
    }),
    new TableRow({
      children: [
        cell('Evidencia Colectiva (20%)', { bold: true }),
        cell('Prototipo técnico, maqueta, friso o reporte grupal'),
        cell('20%', { align: AlignmentType.CENTER, bold: true }),
        cell('Colaboración, rigor técnico, aplicación comunitaria'),
      ],
    }),
    new TableRow({
      children: [
        cell('Evidencia Individual (30%)', { bold: true }),
        cell('Bitácora reflexiva del estudiante + Ticket de Salida'),
        cell('30%', { align: AlignmentType.CENTER, bold: true }),
        cell('Metacognición, apropiación conceptual, transferencia'),
      ],
    }),
  ];

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: bitacoraExplainRows,
    }),
    new Paragraph({
      spacing: { before: 240, after: 120 },
      children: [
        new TextRun({
          text: 'Registro Diario de Proceso y Evaluación Formativa (Hoja de Campo):',
          bold: true,
          size: 16,
          color: C.navy,
        }),
      ],
    })
  );

  // Tabla Hoja de Campo
  const campoCols = [
    { title: 'No', w: Math.floor(CONTENT_W * 0.06) },
    { title: 'Nombre del Estudiante', w: Math.floor(CONTENT_W * 0.30) },
    { title: '50% Proceso (1-2-3-4)', w: Math.floor(CONTENT_W * 0.20) },
    { title: '20% Colect.', w: Math.floor(CONTENT_W * 0.12) },
    { title: '30% Indiv.', w: Math.floor(CONTENT_W * 0.12) },
    { title: 'Notas de Acompañamiento', w: Math.floor(CONTENT_W * 0.20) },
  ];

  const campoRows: TableRow[] = [
    new TableRow({
      children: campoCols.map((col) =>
        cell(col.title, { w: col.w, bold: true, fill: C.navy, color: C.white })
      ),
    }),
  ];

  const estudiantesEjemplo = [
    ['01', 'Morales Soto, Alan', '[X]   [X]   [ ]   [X]', '9.5', '8.5', 'Demuestra gran iniciativa técnica y apoyo a pares'],
    ['02', 'García Hernández, Sofia', '[X]   [X]   [X]   [X]', '10.0', '9.0', 'Excelente pensamiento crítico y argumentación'],
    ['03', 'López Martínez, Carlos', '[ ]   [X]   [ ]   [X]', '8.0', '7.5', 'Requiere andamiaje en formulación de preguntas'],
    ['04', 'Sánchez Pérez, Valeria', '[X]   [X]   [X]   [X]', '9.5', '9.5', 'Liderazgo en medición de laboratorio y reporte'],
    ['05', 'Ramírez Castro, Diego', '[X]   [ ]   [X]   [ ]', '7.5', '8.0', 'Fortalecer escucha activa en trabajo colaborativo'],
  ];

  estudiantesEjemplo.forEach((row) => {
    campoRows.push(
      new TableRow({
        children: [
          cell(row[0], { align: AlignmentType.CENTER }),
          cell(row[1], { bold: true }),
          cell(row[2], { align: AlignmentType.CENTER }),
          cell(row[3], { align: AlignmentType.CENTER }),
          cell(row[4], { align: AlignmentType.CENTER }),
          cell(row[5]),
        ],
      })
    );
  });

  elements.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      rows: campoRows,
    }),
    new Paragraph({
      spacing: { before: 240, after: 80 },
      children: [
        new TextRun({
          text: 'TICKET DE SALIDA (Evaluación Reguladora al Cierre de Sesión):',
          bold: true,
          size: 16,
          color: C.navy,
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 40, after: 160 },
      children: [
        new TextRun({
          text: 'Pregunta detonadora: ¿Cuál fue el fenómeno central analizado hoy, qué error detectaste y cómo lo aplicas en tu vida diaria?',
          size: 15,
          color: C.darkText,
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 80, after: 80 },
      children: [
        new TextRun({
          text: '_________________________________________________________________________________',
          color: 'C8D4E4',
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 80, after: 160 },
      children: [
        new TextRun({
          text: '_________________________________________________________________________________',
          color: 'C8D4E4',
        }),
      ],
    })
  );

  return elements;
}
