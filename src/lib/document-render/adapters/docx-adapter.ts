/**
 * docx-adapter.ts — Adaptador DOCX del DocumentRenderPort.
 * Tablas de ancho FIJO (`layout: fixed`, columnWidths exactos que suman el ancho de contenido),
 * filas sin partir entre páginas, encabezado repetido y orientación por sección.
 */

import * as crypto from 'crypto';
import JSZip from 'jszip';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  PageNumber,
  PageOrientation,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import {
  DOC_MARGIN_DXA,
  DOC_PAGE_LONG_DXA,
  DOC_PAGE_SHORT_DXA,
  assertValidDocumentModel,
  columnWidthsDxa,
  contentWidthDxa,
  type ContentGuard,
  type DocAlign,
  type DocBlock,
  type DocSection,
  type DocumentModel,
} from '../document-model';
import { computeModelFingerprint } from '../fingerprint';
import type { DocumentRenderPort, RenderOptions, RenderResult } from '../types';

const FONT = 'Arial';
const COLOR = {
  dark: '1F3A5F',
  text: '1F2937',
  muted: '5B6573',
  border: 'B8C2CC',
  alt: 'F3F6FA',
  white: 'FFFFFF',
  highlight: 'FFF4D6',
} as const;

const CELL_MARGINS = { top: 60, bottom: 60, left: 90, right: 90 };

function alignOf(align?: DocAlign) {
  if (align === 'center') return AlignmentType.CENTER;
  if (align === 'right') return AlignmentType.RIGHT;
  return AlignmentType.LEFT;
}

function runsFromText(
  text: string,
  style: { bold?: boolean; italics?: boolean; size?: number; color?: string }
): TextRun[] {
  const lines = String(text ?? '').split('\n');
  return lines.map(
    (line, idx) =>
      new TextRun({
        text: line,
        break: idx > 0 ? 1 : undefined,
        bold: style.bold,
        italics: style.italics,
        size: style.size ?? 18,
        color: style.color ?? COLOR.text,
        font: FONT,
      })
  );
}

function cellBorders() {
  const side = { style: BorderStyle.SINGLE, size: 4, color: COLOR.border };
  return { top: side, bottom: side, left: side, right: side };
}

function buildCell(
  text: string,
  widthDxa: number,
  opts: { header?: boolean; fill?: string; bold?: boolean; align?: DocAlign; size?: number }
): TableCell {
  return new TableCell({
    width: { size: widthDxa, type: WidthType.DXA },
    shading: { fill: opts.fill ?? COLOR.white, type: ShadingType.CLEAR, color: 'auto' },
    borders: cellBorders(),
    margins: CELL_MARGINS,
    children: [
      new Paragraph({
        alignment: opts.header ? AlignmentType.CENTER : alignOf(opts.align),
        spacing: { before: 15, after: 15 },
        children: runsFromText(text, {
          bold: opts.header ? true : opts.bold,
          color: opts.header ? COLOR.white : COLOR.text,
          size: opts.size ?? 17,
        }),
      }),
    ],
  });
}

function buildTable(block: Extract<DocBlock, { type: 'table' }>, section: DocSection): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [];
  if (block.caption) {
    out.push(
      new Paragraph({
        spacing: { before: 120, after: 60 },
        children: runsFromText(block.caption, { bold: true, size: 20, color: COLOR.dark }),
      })
    );
  }

  if (block.rows.length === 0) {
    out.push(
      new Paragraph({
        spacing: { before: 60, after: 60 },
        children: runsFromText(block.emptyMessage ?? 'Sin registros.', { italics: true, size: 18, color: COLOR.muted }),
      })
    );
    return out;
  }

  const total = contentWidthDxa(section.orientation);
  const widths = columnWidthsDxa(block.columns, total);

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: block.columns.map((col, i) => buildCell(col.header, widths[i]!, { header: true, fill: COLOR.dark })),
  });

  const bodyRows = block.rows.map(
    (row, rIdx) =>
      new TableRow({
        cantSplit: true,
        children: row.cells.map((cell, i) =>
          buildCell(cell, widths[i]!, {
            fill: row.highlight ? COLOR.highlight : rIdx % 2 === 1 ? COLOR.alt : COLOR.white,
            bold: row.highlight,
            align: block.columns[i]?.align,
          })
        ),
      })
  );

  out.push(
    new Table({
      width: { size: total, type: WidthType.DXA },
      columnWidths: widths,
      layout: TableLayoutType.FIXED,
      rows: [headerRow, ...bodyRows],
    })
  );
  out.push(new Paragraph({ spacing: { before: 60, after: 60 }, children: [] }));
  return out;
}

function headingLevel(level: 1 | 2 | 3) {
  return level === 1 ? HeadingLevel.HEADING_1 : level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3;
}

function buildBlock(block: DocBlock, section: DocSection): (Paragraph | Table)[] {
  switch (block.type) {
    case 'heading': {
      const size = block.level === 1 ? 28 : block.level === 2 ? 24 : 21;
      const nodes: Paragraph[] = [
        new Paragraph({
          heading: headingLevel(block.level),
          spacing: { before: 200, after: block.subtitle ? 40 : 100 },
          keepNext: true,
          children: runsFromText(block.text, { bold: true, size, color: COLOR.dark }),
        }),
      ];
      if (block.subtitle) {
        nodes.push(
          new Paragraph({
            spacing: { before: 0, after: 100 },
            children: runsFromText(block.subtitle, { italics: true, size: 18, color: COLOR.muted }),
          })
        );
      }
      return nodes;
    }
    case 'paragraph':
      return [
        new Paragraph({
          alignment: alignOf(block.align),
          spacing: { before: 40, after: 80 },
          children: runsFromText(block.text, { bold: block.bold, italics: block.italic, size: 20 }),
        }),
      ];
    case 'bullets':
      return block.items.map(
        (item) =>
          new Paragraph({
            bullet: { level: 0 },
            spacing: { before: 20, after: 20 },
            children: runsFromText(item, { size: 20 }),
          })
      );
    case 'keyValue': {
      const total = contentWidthDxa(section.orientation);
      const labelW = Math.round(total * 0.28);
      const widths = [labelW, total - labelW];
      return [
        new Table({
          width: { size: total, type: WidthType.DXA },
          columnWidths: widths,
          layout: TableLayoutType.FIXED,
          rows: block.rows.map(
            (row) =>
              new TableRow({
                cantSplit: true,
                children: [
                  buildCell(row.label, widths[0]!, { fill: COLOR.alt, bold: true, size: 18 }),
                  buildCell(row.value, widths[1]!, { size: 18 }),
                ],
              })
          ),
        }),
        new Paragraph({ spacing: { before: 60, after: 60 }, children: [] }),
      ];
    }
    case 'table':
      return buildTable(block, section);
    case 'pageBreak':
      return [new Paragraph({ pageBreakBefore: true, children: [] })];
  }
}

export function buildDocxDocument(model: DocumentModel): Document {
  const sections = model.sections.map((section, sIdx) => {
    const children: (Paragraph | Table)[] = [];
    if (sIdx === 0) {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 0, after: model.subtitle ? 40 : 160 },
          children: runsFromText(model.title, { bold: true, size: 36, color: COLOR.dark }),
        })
      );
      if (model.subtitle) {
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 0, after: 160 },
            children: runsFromText(model.subtitle, { italics: true, size: 22, color: COLOR.muted }),
          })
        );
      }
    }
    for (const block of section.blocks) children.push(...buildBlock(block, section));

    return {
      properties: {
        page: {
          size: {
            // docx intercambia ancho/alto internamente cuando la orientación es horizontal
            width: DOC_PAGE_SHORT_DXA,
            height: DOC_PAGE_LONG_DXA,
            orientation: section.orientation === 'landscape' ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
          },
          margin: { top: DOC_MARGIN_DXA, right: DOC_MARGIN_DXA, bottom: DOC_MARGIN_DXA, left: DOC_MARGIN_DXA },
        },
      },
      footers: {
        default: new Footer({
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new TextRun({
                  children: ['Página ', PageNumber.CURRENT, ' de ', PageNumber.TOTAL_PAGES],
                  size: 16,
                  color: COLOR.muted,
                  font: FONT,
                }),
              ],
            }),
          ],
        }),
      },
      children,
    };
  });

  return new Document({
    creator: 'SIGPDA-EMS',
    title: model.title,
    description: model.subtitle ?? model.kind,
    sections,
  });
}

const DETERMINISTIC_CORE_ISO = '1980-01-01T00:00:00Z';
const DETERMINISTIC_ZIP_DATE = new Date(Date.UTC(1980, 0, 1, 0, 0, 0));

/** Fija `dcterms:created/modified` y mtimes ZIP para lograr DOCX bit-a-bit determinista. */
async function stabilizeDocxBuffer(rawBuffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(rawBuffer);
  const coreEntry = zip.file('docProps/core.xml');
  if (coreEntry) {
    const coreXml = await coreEntry.async('string');
    const fixedXml = coreXml
      .replace(/(<dcterms:created\b[^>]*>)[^<]*(<\/dcterms:created>)/g, `$1${DETERMINISTIC_CORE_ISO}$2`)
      .replace(/(<dcterms:modified\b[^>]*>)[^<]*(<\/dcterms:modified>)/g, `$1${DETERMINISTIC_CORE_ISO}$2`);
    zip.file('docProps/core.xml', fixedXml);
  }
  for (const entry of Object.values(zip.files)) {
    entry.date = DETERMINISTIC_ZIP_DATE;
  }
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

export class DocxRenderAdapter implements DocumentRenderPort {
  readonly target = 'docx' as const;

  constructor(private readonly guards: ContentGuard[] = []) {}

  async render(model: DocumentModel, _options: RenderOptions = {}): Promise<RenderResult> {
    void _options;
    const started = Date.now();
    assertValidDocumentModel(model, this.guards);
    const rawBuffer = Buffer.from(await Packer.toBuffer(buildDocxDocument(model)));
    const buffer = await stabilizeDocxBuffer(rawBuffer);
    return {
      target: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      extension: 'docx',
      buffer,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      durationMs: Date.now() - started,
      engine: 'docx',
      fingerprint: computeModelFingerprint(model),
    };
  }
}
