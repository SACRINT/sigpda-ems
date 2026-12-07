/**
 * docx-helpers.ts — Helpers Compartidos y Primitivas para Generación DOCX
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Módulo unificado para:
 * 1. Paleta institucional homologada con el motor visual (design-tokens.ts).
 * 2. Primitivas de construcción de tablas, celdas, bordes y espaciados de Word.
 * 3. Parser de texto con negritas en línea (parseTextRuns) para Markdown -> DOCX.
 * 4. Conversor estructurado de líneas Markdown a párrafos Word (createParagraphFromLine)
 *    con detección inteligente de fases didácticas (Apertura, Desarrollo, Cierre) y escala multiancho.
 */

import {
  Document,
  Packer,
  Table,
  TableRow,
  TableCell,
  Paragraph,
  TextRun,
  BorderStyle,
  WidthType,
  AlignmentType,
  ShadingType,
  LineRuleType,
  Header,
  Footer,
  PageNumber,
  PageBreak,
  type ITableCellBorders,
  type ISpacingProperties,
} from 'docx';
import {
  PHASE_COLORS_HEX,
  resolveLevel4FillHex,
  resolveLevel4TextHex,
} from '@/lib/visual-engine/design-tokens';
import { resolveHeaderBranding, type BrandingContext } from '@/lib/document-branding';
import { isLandscapeEvaluationType } from '@/lib/planning-extras-types';
import { getRuntimePlatformName } from '@/lib/platform/platform-name-shared';
import { getExtraContentForRender } from '@/lib/materials/material-tokens';
import { parseInlineMarkdownSegments } from '@/lib/utils/inline-markdown';
import { resolveBlockNumber } from '@/lib/curricular-blocks';
import {
  normalizeEditorialText,
  repairExtraPedagogicalArtifacts,
  truncateAtWordBoundary,
} from '@/lib/editorial/text-normalization';

// ── Paleta de Colores Institucionales DOCX (Hexadecimal sin #) ──────────────
export const DOCX_COLORS = {
  dark: '1A1A2E',
  mid: '0F3460',
  accent: 'E65100',
  gold: 'FFD580',
  border: 'CCCCCC',
  borderLight: 'E2E8F0',
  text: '333333',
  textDark: '1A1A1A',
  textMuted: '64748B',
  lightBg: 'F4F6F9',
  altRow: 'F8FAFC',
  white: 'FFFFFF',
  phaseApertura: PHASE_COLORS_HEX.apertura, // 1B6B8A
  phaseDesarrollo: PHASE_COLORS_HEX.desarrollo, // 1B6B3A
  phaseCierre: PHASE_COLORS_HEX.cierre, // 6B3A1B
} as const;

export const C = DOCX_COLORS;

// ── Cajas de color H4 (####): paleta compartida SSoT (design-tokens.LEVEL4_HEX) ──
function resolveLevel4Fill(text: string): string {
  return resolveLevel4FillHex(text, C.mid);
}

// ── Dimensiones estándar en DXA (1/20 de punto) ─────────────────────────────
export const DOCX_DIMENSIONS = {
  PAGE_WIDTH_LETTER: 12240, // 8.5"
  PAGE_HEIGHT_LETTER: 15840, // 11"
  MARGIN_EXTRA: 720, // 0.5"
  MARGIN_WORKBOOK: 1080, // 0.75"
  CONTENT_WIDTH_EXTRA: 10800, // 12240 - 720 * 2
  CONTENT_WIDTH_WORKBOOK: 10080, // 12240 - 1080 * 2
} as const;

/**
 * Crea un conjunto de bordes de celda uniformes con el color y grosor especificados.
 */
export function bdr(color: string = C.border, size = 4): ITableCellBorders {
  const b = { style: BorderStyle.SINGLE, size, color };
  return { top: b, bottom: b, left: b, right: b };
}

/**
 * Genera propiedades de espaciado vertical estándar.
 */
export function sp(before = 60, after = 60): ISpacingProperties {
  return { before, after };
}

/**
 * Interlineado del cuerpo de texto de los extras DOCX: 1.15 (line=276, auto).
 * Antes el cuerpo usaba el default de Word (1.0) y se veía apretado frente al PDF.
 */
export const BODY_LINE_SPACING: ISpacingProperties = {
  line: 276,
  lineRule: LineRuleType.AUTO,
};

/**
 * Parsea una cadena con formato Markdown de negritas (**texto**) y cursivas (*texto*) y genera TextRun de Word.
 */
export function parseTextRuns(
  text: string,
  size = 18,
  color: string = C.text,
  forceBold = false,
  font = 'Arial'
): TextRun[] {
  if (!text) return [];
  const normalized = normalizeEditorialText(text);
  const segments = parseInlineMarkdownSegments(normalized);
  return segments.map((seg) => new TextRun({
    text: seg.text,
    bold: seg.bold || forceBold,
    italics: seg.italic || undefined,
    size,
    color,
    font,
  }));
}

export interface TableCellOptions {
  fill?: string;
  width?: number;
  bold?: boolean;
  align?: (typeof AlignmentType)[keyof typeof AlignmentType];
  size?: number;
  color?: string;
  borders?: ITableCellBorders;
  colSpan?: number;
  margins?: { top?: number; bottom?: number; left?: number; right?: number };
}

/**
 * Construye una celda de tabla (TableCell) tipada y estilizada.
 */
export function tc(
  content: string | Paragraph | Paragraph[],
  opts: TableCellOptions = {}
): TableCell {
  const {
    fill,
    width,
    bold = false,
    align = AlignmentType.LEFT,
    size = 17,
    color = C.text,
    borders = bdr(C.borderLight),
    colSpan,
    margins = { top: 80, bottom: 80, left: 140, right: 140 },
  } = opts;

  let children: Paragraph[];
  if (Array.isArray(content)) {
    children = content;
  } else if (content instanceof Paragraph) {
    children = [content];
  } else {
    children = [
      new Paragraph({
        alignment: align,
        spacing: { before: 20, after: 20 },
        children: parseTextRuns(content, size, color, bold),
      }),
    ];
  }

  return new TableCell({
    width: width ? { size: width, type: WidthType.DXA } : undefined,
    columnSpan: colSpan,
    shading: fill ? { fill, type: ShadingType.CLEAR } : undefined,
    borders,
    margins,
    children,
  });
}

/**
 * Construye una celda de encabezado de tabla con estilo institucional oscuro.
 */
export function tcH(text: string, width?: number, opts: TableCellOptions = {}): TableCell {
  return tc(text, {
    fill: opts.fill || C.dark,
    color: opts.color || C.white,
    bold: true,
    size: opts.size || 18,
    width,
    borders: opts.borders || bdr(C.dark),
    ...opts,
  });
}

export interface ParagraphLineOptions {
  size?: number;
  color?: string;
  scale?: number;
  contentWidth?: number;
}

/**
 * Convierte una línea de Markdown en un párrafo estructurado de Word,
 * reconociendo encabezados de nivel 1, 2, 3, listas con viñetas, listas numeradas
 * y aplicando colores institucionales de fase didáctica.
 */
export function createParagraphFromLine(
  line: string,
  opts: ParagraphLineOptions = {}
): Paragraph {
  const baseSize = opts.size || 18;
  const textColor = opts.color || C.text;
  const scale = opts.scale || 1.0;

  // H1 (# Titulo)
  if (line.startsWith('# ')) {
    const text = line.replace(/^#\s+/, '');
    return new Paragraph({
      spacing: { before: Math.round(240 * scale), after: Math.round(100 * scale) },
      border: {
        bottom: { style: BorderStyle.SINGLE, size: 8, color: C.accent, space: 1 },
      },
      children: parseTextRuns(text, Math.round(24 * scale), C.dark, true),
    });
  }

  // H2 (## Seccion / Momento)
  if (line.startsWith('## ')) {
    const text = line.replace(/^##\s+/, '');
    const lower = text.toLowerCase();
    let headingColor: string = C.mid;
    if (lower.includes('apertura') || lower.includes('activacion')) {
      headingColor = C.phaseApertura;
    } else if (lower.includes('desarrollo') || lower.includes('ejecucion') || lower.includes('ejecución')) {
      headingColor = C.phaseDesarrollo;
    } else if (lower.includes('cierre') || lower.includes('conclusion') || lower.includes('conclusión')) {
      headingColor = C.phaseCierre;
    }

    return new Paragraph({
      spacing: { before: Math.round(200 * scale), after: Math.round(80 * scale) },
      children: parseTextRuns(text, Math.round(20 * scale), headingColor, true),
    });
  }

  // H3 (### Subseccion / Fase)
  if (line.startsWith('### ')) {
    const text = line.replace(/^###\s+/, '');
    const lower = text.toLowerCase();
    let headingColor: string = C.mid;
    if (lower.includes('apertura')) {
      headingColor = C.phaseApertura;
    } else if (lower.includes('desarrollo') || lower.includes('ejecucion')) {
      headingColor = C.phaseDesarrollo;
    } else if (lower.includes('cierre') || lower.includes('conclusion')) {
      headingColor = C.phaseCierre;
    }

    return new Paragraph({
      spacing: { before: Math.round(160 * scale), after: Math.round(60 * scale) },
      children: parseTextRuns(text, Math.round(18 * scale), headingColor, true),
    });
  }

  // Cajas de color H4 (####) — bloques de sesión del solucionario (A–E)
  if (line.startsWith('#### ')) {
    const text = line.replace(/^####\s+/, '');
    const fill = resolveLevel4Fill(text);
    // Los espacios en blanco no separables preservan el padding interior de la caja
    // (el shading del párrafo ocupa el ancho completo de la columna de texto).
    const padded = `\u00A0\u00A0${text}\u00A0\u00A0`;
    return new Paragraph({
      spacing: { before: Math.round(150 * scale), after: Math.round(70 * scale) },
      shading: { fill, type: ShadingType.CLEAR },
      children: parseTextRuns(padded, Math.round(17 * scale), resolveLevel4TextHex(text), true),
    });
  }

  // Viñetas (- / * / •)
  if (line.startsWith('- ') || line.startsWith('* ') || line.startsWith('• ')) {
    const content = line.replace(/^[-*•]\s+/, '');
    return new Paragraph({
      spacing: {
        before: Math.round(40 * scale),
        after: Math.round(40 * scale),
        ...BODY_LINE_SPACING,
      },
      children: [
        new TextRun({ text: '•  ', size: baseSize, color: C.mid, font: 'Arial', bold: true }),
        ...parseTextRuns(content, baseSize, textColor),
      ],
    });
  }

  // Listas numeradas (1. / 2. / etc.)
  const numMatch = line.match(/^(\d+)\.\s(.*)/);
  if (numMatch) {
    const num = numMatch[1];
    const content = numMatch[2];
    return new Paragraph({
      spacing: {
        before: Math.round(40 * scale),
        after: Math.round(40 * scale),
        ...BODY_LINE_SPACING,
      },
      children: [
        new TextRun({ text: `${num}.  `, bold: true, size: baseSize, color: C.mid, font: 'Arial' }),
        ...parseTextRuns(content, baseSize, textColor),
      ],
    });
  }

  // Citas pedagógicas (> Cita / Nota)
  if (line.startsWith('> ')) {
    const quoteContent = line.replace(/^>\s*/, '');
    return new Paragraph({
      spacing: { before: Math.round(80 * scale), after: Math.round(80 * scale), ...BODY_LINE_SPACING },
      border: {
        left: { style: BorderStyle.SINGLE, size: 16, color: C.accent, space: 6 },
      },
      children: parseTextRuns(quoteContent, baseSize, C.textDark, false),
    });
  }

  // Párrafo normal de cuerpo
  return new Paragraph({
    spacing: {
      before: Math.round(60 * scale),
      after: Math.round(60 * scale),
      ...BODY_LINE_SPACING,
    },
    children: parseTextRuns(line, baseSize, textColor),
  });
}

/**
 * Convierte encabezados y filas Markdown en una tabla Word estilizada con distribución
 * inteligente de columnas para rúbricas (5 cols) y listas de cotejo (4 cols).
 */
export function createMarkdownTable(
  headers: string[],
  rows: string[][],
  contentWidth: number = DOCX_DIMENSIONS.CONTENT_WIDTH_EXTRA
): Table {
  const colCount = Math.max(headers.length, 1);
  const colWidths: number[] = [];

  if (colCount === 5) {
    // Rúbrica analítica: Criterio amplio (24%) + 4 niveles de desempeño equilibrados (19% c/u)
    const c1 = Math.floor(contentWidth * 0.24);
    const rest = Math.floor((contentWidth - c1) / 4);
    colWidths.push(c1, rest, rest, rest, contentWidth - c1 - rest * 3);
  } else if (colCount === 4) {
    // Lista de cotejo: Indicador (50%) + Sí (12%) + No (12%) + Observaciones (26%)
    const c1 = Math.floor(contentWidth * 0.5);
    const c2 = Math.floor(contentWidth * 0.12);
    colWidths.push(c1, c2, c2, contentWidth - c1 - c2 * 2);
  } else {
    // Distribución equitativa
    const equalWidth = Math.floor(contentWidth / colCount);
    for (let i = 0; i < colCount - 1; i++) {
      colWidths.push(equalWidth);
    }
    colWidths.push(contentWidth - equalWidth * (colCount - 1));
  }

  const headerRow = new TableRow({
    tableHeader: true,
    children: headers.map((h, i) =>
      tcH(h, colWidths[i] || Math.floor(contentWidth / colCount), {
        fill: C.mid,
        color: C.white,
        align: AlignmentType.CENTER,
      })
    ),
  });

  const dataRows = rows.map((row, rIdx) => {
    const isAlt = rIdx % 2 === 1;
    return new TableRow({
      height: { value: 450, rule: 'atLeast' },
      children: row.map((cellText, cIdx) => {
        const isNumOrCheck = cellText === 'Sí' || cellText === 'No' || cellText.match(/^\d+%/);
        return tc(cellText, {
          width: colWidths[cIdx] || Math.floor(contentWidth / colCount),
          fill: isAlt ? C.altRow : C.white,
          align: isNumOrCheck ? AlignmentType.CENTER : AlignmentType.LEFT,
          borders: bdr(C.borderLight),
        });
      }),
    });
  });

  return new Table({
    width: { size: contentWidth, type: WidthType.DXA },
    columnWidths: colWidths,
    rows: [headerRow, ...dataRows],
  });
}

export const createWordTable = createMarkdownTable;

// ── Listas de ítems cortos en 2 columnas (materiales / insumos / casillas) ───

/** Ítems más largos que este umbral conservan la columna completa. */
export const TWO_COL_ITEM_MAX_CHARS = 110;
/** Mínimo de ítems consecutivos para repartir la lista en 2 columnas. */
export const TWO_COL_ITEM_MIN = 3;

export type ExtraItemKind = 'bullet' | 'check';

const ITEM_KIND_CHECK = /^(\[[ xX]\]|\(\s*\))\s*\S/;
const ITEM_KIND_BULLET = /^[-*•]\s+\S/;

export function detectExtraItemKind(line: string): ExtraItemKind | null {
  if (ITEM_KIND_CHECK.test(line)) return 'check';
  if (ITEM_KIND_BULLET.test(line)) return 'bullet';
  return null;
}

export function extraItemText(line: string, kind: ExtraItemKind): string {
  return kind === 'check'
    ? line.replace(/^(\[[ xX]\]|\(\s*\))\s*/, '')
    : line.replace(/^[-*•]\s+/, '');
}

const NO_BORDERS: ITableCellBorders = {
  top: { style: BorderStyle.NONE, size: 0, color: C.white },
  bottom: { style: BorderStyle.NONE, size: 0, color: C.white },
  left: { style: BorderStyle.NONE, size: 0, color: C.white },
  right: { style: BorderStyle.NONE, size: 0, color: C.white },
};

function twoColItemCell(text: string, width: number, kind: ExtraItemKind): TableCell {
  const marker = kind === 'check' ? '☐  ' : '•  ';
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    borders: NO_BORDERS,
    margins: { top: 20, bottom: 20, left: 0, right: 80 },
    children: [
      new Paragraph({
        spacing: { before: 0, after: 20, ...BODY_LINE_SPACING },
        children: [
          new TextRun({
            text: marker,
            size: 18,
            color: kind === 'check' ? C.mid : C.accent,
            font: 'Arial',
            bold: true,
          }),
          ...parseTextRuns(text, 18, C.text),
        ],
      }),
    ],
  });
}

/**
 * Reparte una lista de ítems cortos (materiales, insumos, casillas) en 2 columnas
 * mediante una tabla invisible de 2 celdas por fila, en lugar de una lista de
 * 1 ítem por renglón a ancho completo.
 */
export function createTwoColumnItemList(
  items: string[],
  kind: ExtraItemKind = 'bullet',
  contentWidth: number = DOCX_DIMENSIONS.CONTENT_WIDTH_EXTRA
): Table {
  const colGap = 160;
  const colW = Math.floor((contentWidth - colGap) / 2);
  const rightW = contentWidth - colW;
  const rows: TableRow[] = [];
  for (let i = 0; i < items.length; i += 2) {
    const right =
      i + 1 < items.length
        ? twoColItemCell(items[i + 1], rightW, kind)
        : new TableCell({
            width: { size: rightW, type: WidthType.DXA },
            borders: NO_BORDERS,
            children: [new Paragraph({ spacing: { before: 0, after: 0 } })],
          });
    rows.push(new TableRow({ children: [twoColItemCell(items[i], colW, kind), right] }));
  }
  return new Table({
    width: { size: contentWidth, type: WidthType.DXA },
    columnWidths: [colW, rightW],
    rows,
  });
}

/**
 * Compila un recurso extra individual o en cascada a un documento Buffer DOCX
 * con banner institucional, tablas enriquecidas, orientación adaptativa (Landscape para rúbricas)
 * y encabezado/pie de página normativo de SEMS Puebla.
 */

function isLandscapeExtra(extra: { type: string; title: string }): boolean {
  return isLandscapeEvaluationType(extra.type, extra.title);
}

interface ExtraDocxLayout {
  pageW: number;
  pageH: number;
  contentW: number;
  landscape: boolean;
}

function resolveExtraDocxLayout(extras: Array<{ type: string; title: string }>): ExtraDocxLayout {
  const landscape = extras.some((ex) => isLandscapeExtra(ex));
  return {
    landscape,
    pageW: landscape ? DOCX_DIMENSIONS.PAGE_HEIGHT_LETTER : DOCX_DIMENSIONS.PAGE_WIDTH_LETTER,
    pageH: landscape ? DOCX_DIMENSIONS.PAGE_WIDTH_LETTER : DOCX_DIMENSIONS.PAGE_HEIGHT_LETTER,
    contentW: landscape ? 14400 : DOCX_DIMENSIONS.CONTENT_WIDTH_EXTRA,
  };
}

interface ExtraDocxBody {
  children: (Paragraph | Table)[];
  branding: ReturnType<typeof resolveHeaderBranding>;
  title: string;
}

/** Construye solo el cuerpo (banner + markdown parseado) de un extra con el layout dado. */
function buildExtraDocxBody(
  extra: { type: string; title: string; content_text: string },
  context: BrandingContext | undefined,
  layout: ExtraDocxLayout
): ExtraDocxBody {
  const title = normalizeEditorialText(extra.title || 'Recurso Didáctico Oficial') || 'Recurso Didáctico Oficial';
  const rawContent = repairExtraPedagogicalArtifacts(getExtraContentForRender(extra), {
    type: extra.type,
    title,
  });
  const lines = rawContent.split('\n');

  const branding = resolveHeaderBranding(extra.type, context);
  const contentW = layout.contentW;

  const children: (Paragraph | Table)[] = [];

  // Banner institucional de portada
  children.push(
    new Table({
      width: { size: contentW, type: WidthType.DXA },
      columnWidths: [contentW],
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: contentW, type: WidthType.DXA },
              shading: { fill: C.dark, type: ShadingType.CLEAR },
              borders: bdr(C.dark, 8),
              margins: { top: 180, bottom: 180, left: 240, right: 240 },
              children: [
                ...(branding.topSup
                  ? [
                      new Paragraph({
                        alignment: AlignmentType.CENTER,
                        spacing: { before: 0, after: 60 },
                        children: [
                          new TextRun({
                            text: branding.topSup,
                            size: 15,
                            color: 'B0C4DE',
                            font: 'Arial',
                          }),
                        ],
                      }),
                    ]
                  : []),
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 0, after: 40 },
                  children: [
                    new TextRun({
                      text: branding.typeLabel,
                      bold: true,
                      size: 26,
                      color: C.gold,
                      font: 'Arial',
                    }),
                  ],
                }),
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { before: 0, after: 40 },
                  children: [
                    new TextRun({
                      text: title,
                      bold: true,
                      size: 20,
                      color: 'DDEEFC',
                      font: 'Arial',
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

  children.push(new Paragraph({ spacing: { before: 120, after: 120 } }));

  /** Racha de ítems cortos consecutivos → candidata a 2 columnas. */
  const collectItemRun = (
    start: number
  ): { items: string[]; kind: ExtraItemKind; next: number } | null => {
    const kind = detectExtraItemKind(lines[start].trim());
    if (!kind) return null;
    const items: string[] = [];
    let idx = start;
    while (idx < lines.length) {
      const raw = lines[idx].trim();
      const itemKind = detectExtraItemKind(raw);
      if (itemKind !== kind) break;
      const text = extraItemText(raw, kind);
      if (text.length > TWO_COL_ITEM_MAX_CHARS) break;
      items.push(text);
      idx++;
    }
    if (items.length < TWO_COL_ITEM_MIN) return null;
    return { items, kind, next: idx };
  };

  // Parse Markdown lines y tablas
  let inTable = false;
  let tableHeaders: string[] = [];
  let tableData: string[][] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('|')) {
      if (line.match(/^\|[\s:-|]*$/)) {
        continue; // Separador |---|---|
      }

      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c: string) => c.trim());

      if (!inTable) {
        inTable = true;
        tableHeaders = cells;
        tableData = [];
      } else {
        tableData.push(cells);
      }
    } else {
      if (inTable) {
        children.push(createWordTable(tableHeaders, tableData, contentW));
        children.push(new Paragraph({ spacing: { before: 80, after: 80 } }));
        inTable = false;
      }

      if (line.trim() === '<!-- pagebreak -->' || line.trim() === '[[pagebreak]]') {
        children.push(new Paragraph({ children: [new PageBreak()] }));
        continue;
      }

      if (line !== '') {
        const run = collectItemRun(i);
        if (run) {
          children.push(createTwoColumnItemList(run.items, run.kind, contentW));
          i = run.next - 1;
        } else {
          children.push(createParagraphFromLine(line, { contentWidth: contentW }));
        }
      }
    }
  }

  if (inTable) {
    children.push(createWordTable(tableHeaders, tableData, contentW));
  }

  return { children, branding, title };
}

function buildExtraDocxSection(layout: ExtraDocxLayout) {
  return {
    properties: {
      page: {
        size: { width: layout.pageW, height: layout.pageH },
        margin: {
          top: DOCX_DIMENSIONS.MARGIN_EXTRA,
          right: DOCX_DIMENSIONS.MARGIN_EXTRA,
          bottom: DOCX_DIMENSIONS.MARGIN_EXTRA,
          left: DOCX_DIMENSIONS.MARGIN_EXTRA,
        },
      },
    },
  };
}

export async function buildExtraDocx(
  extra: { type: string; title: string; content_text: string; keyIndex?: number | null },
  context?: BrandingContext
): Promise<Buffer> {
  const layout = resolveExtraDocxLayout([extra]);
  const { children, branding, title } = buildExtraDocxBody(extra, context, layout);

  const doc = new Document({
    styles: { default: { document: { run: { font: 'Arial', size: 18 } } } },
    sections: [
      {
        ...buildExtraDocxSection(layout),
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                spacing: { before: 0, after: 60 },
                border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: C.accent, space: 1 } },
                children: [
                  new TextRun({
                    text: [
                      branding.topSup,
                      branding.shortLabel,
                      extra.type === 'lesson_plan'
                        ? (extra.keyIndex != null ? `Bloque ${resolveBlockNumber(extra.keyIndex)}` : '')
                        : truncateAtWordBoundary(title, 68),
                    ].filter(Boolean).join(' | '),
                    size: 14,
                    color: '777777',
                    font: 'Arial',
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
                border: { top: { style: BorderStyle.SINGLE, size: 4, color: C.accent, space: 1 } },
                spacing: { before: 60 },
                children: [
                  new TextRun({ text: 'Página ', size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ text: ' de ', size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ text: ` | ${getRuntimePlatformName()} MCCEMS`, size: 14, color: '777777', font: 'Arial' }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

/**
 * Combina N extras (mismo tipo, cualquier cantidad de bloques) en UN SOLO documento .docx:
 * cada documento conserva su banner institucional y se separa con salto de página.
 * La orientación se unifica (landscape si alguno es rúbrica).
 */
export async function buildCombinedExtraDocx(
  extras: Array<{ type: string; title: string; content_text: string }>,
  context?: BrandingContext,
  combinedTitle?: string
): Promise<Buffer> {
  if (extras.length === 0) {
    throw new Error('buildCombinedExtraDocx: lista de extras vacía');
  }

  const layout = resolveExtraDocxLayout(extras);
  const firstBranding = resolveHeaderBranding(extras[0].type, context);
  const docTitle = normalizeEditorialText(
    combinedTitle ||
      `${firstBranding.typeLabel} · ${extras.length} documentos (todos los bloques)`
  );

  const children: (Paragraph | Table)[] = [];

  // Cuando hay múltiples documentos (compilado semestral), insertar carátula e índice de contenido (TOC)
  if (extras.length > 1) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 200, after: 80 },
        children: [
          new TextRun({
            text: docTitle.toUpperCase(),
            bold: true,
            size: 24,
            color: C.accent,
            font: 'Arial',
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 180 },
        children: [
          new TextRun({
            text: `ÍNDICE DE CONTENIDO · COMPILADO DE ${extras.length} DOCUMENTOS`,
            bold: true,
            size: 16,
            color: '555555',
            font: 'Arial',
          }),
        ],
      })
    );

    const tocRows = [
      new TableRow({
        tableHeader: true,
        children: [
          new TableCell({
            width: { size: 10, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: C.accent },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: '#', bold: true, size: 16, color: 'FFFFFF', font: 'Arial' })],
              }),
            ],
          }),
          new TableCell({
            width: { size: 90, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: C.accent },
            children: [
              new Paragraph({
                children: [new TextRun({ text: 'DOCUMENTO / SESIÓN REGISTRADA', bold: true, size: 16, color: 'FFFFFF', font: 'Arial' })],
              }),
            ],
          }),
        ],
      }),
      ...extras.map((extra, idx) =>
        new TableRow({
          children: [
            new TableCell({
              width: { size: 10, type: WidthType.PERCENTAGE },
              shading: { type: ShadingType.CLEAR, fill: idx % 2 === 0 ? 'F9FAFB' : 'FFFFFF' },
              children: [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  children: [new TextRun({ text: String(idx + 1), size: 14, font: 'Arial' })],
                }),
              ],
            }),
            new TableCell({
              width: { size: 90, type: WidthType.PERCENTAGE },
              shading: { type: ShadingType.CLEAR, fill: idx % 2 === 0 ? 'F9FAFB' : 'FFFFFF' },
              children: [
                new Paragraph({
                  children: [
                    new TextRun({
                      text: normalizeEditorialText(extra.title || `Documento ${idx + 1}`),
                      size: 14,
                      font: 'Arial',
                    }),
                  ],
                }),
              ],
            }),
          ],
        })
      ),
    ];

    children.push(
      new Table({
        rows: tocRows,
        width: { size: 100, type: WidthType.PERCENTAGE },
      })
    );
  }

  extras.forEach((extra, idx) => {
    if (idx > 0 || extras.length > 1) {
      children.push(
        new Paragraph({
          pageBreakBefore: true,
          spacing: { before: 0, after: 0 },
        })
      );
    }
    const body = buildExtraDocxBody(extra, context, layout);
    children.push(...body.children);
  });

  const doc = new Document({
    styles: { default: { document: { run: { font: 'Arial', size: 18 } } } },
    sections: [
      {
        ...buildExtraDocxSection(layout),
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                spacing: { before: 0, after: 60 },
                border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: C.accent, space: 1 } },
                children: [
                  new TextRun({
                    text: [firstBranding.topSup, firstBranding.shortLabel, truncateAtWordBoundary(docTitle, 68)]
                      .filter(Boolean)
                      .join(' | '),
                    size: 14,
                    color: '777777',
                    font: 'Arial',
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
                border: { top: { style: BorderStyle.SINGLE, size: 4, color: C.accent, space: 1 } },
                spacing: { before: 60 },
                children: [
                  new TextRun({ text: 'Página ', size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ text: ' de ', size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 14, color: '777777', font: 'Arial' }),
                  new TextRun({ text: ` | ${getRuntimePlatformName()} MCCEMS`, size: 14, color: '777777', font: 'Arial' }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}


