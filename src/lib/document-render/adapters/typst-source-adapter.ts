/**
 * typst-source-adapter.ts — Adaptador DocumentModel → código fuente Typst (puro y determinista).
 *
 * Seguridad de escape: TODO texto del modelo se emite como literal de cadena Typst (`#"..."`),
 * nunca como markup. Así `#`, `$`, `*`, `_`, `<`, `@`, `[`, `]`, `\`, `"`, `~` o `=` al inicio de
 * línea no pueden alterar la estructura del documento ni inyectar código.
 */

import * as crypto from 'crypto';
import {
  assertValidDocumentModel,
  type ContentGuard,
  type DocAlign,
  type DocBlock,
  type DocOrientation,
  type DocSection,
  type DocumentModel,
} from '../document-model';
import { computeModelFingerprint } from '../fingerprint';
import type { DocumentRenderPort, RenderOptions, RenderResult } from '../types';

const COLORS = {
  dark: '#1F3A5F',
  border: '#B8C2CC',
  alt: '#F3F6FA',
  highlight: '#FFF4D6',
  muted: '#5B6573',
} as const;

/** Literal de cadena Typst (`"..."`) con escapes completos. */
export function typstStringLiteral(raw: string): string {
  const escaped = String(raw ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

/** Inserta texto en modo markup, respetando saltos de línea con `#linebreak()`. */
export function typstInline(raw: string): string {
  const parts = String(raw ?? '').split('\n');
  return parts.map((p) => `#${typstStringLiteral(p)}`).join(' #linebreak() ');
}

function alignKeyword(align?: DocAlign): string {
  if (align === 'center') return 'center';
  if (align === 'right') return 'right';
  return 'left';
}

function pageSetup(orientation: DocOrientation): string {
  return `flipped: ${orientation === 'landscape' ? 'true' : 'false'}`;
}

function renderTable(block: Extract<DocBlock, { type: 'table' }>): string {
  const lines: string[] = [];
  if (block.caption) {
    lines.push(`#block(above: 8pt, below: 4pt, breakable: false)[#text(size: 10pt, weight: "bold", fill: rgb("${COLORS.dark}"))[${typstInline(block.caption)}]]`);
  }
  if (block.rows.length === 0) {
    lines.push(`#text(style: "italic", fill: rgb("${COLORS.muted}"))[${typstInline(block.emptyMessage ?? 'Sin registros.')}]`);
    return lines.join('\n');
  }

  const total = block.columns.reduce((acc, c) => acc + c.widthPct, 0) || 100;
  const columns = block.columns.map((c) => `${((c.widthPct / total) * 100).toFixed(3)}fr`).join(', ');
  const aligns = block.columns.map((c) => alignKeyword(c.align)).join(', ');

  const header = block.columns
    .map(
      (c) =>
        `table.cell(fill: rgb("${COLORS.dark}"), align: center)[#text(fill: white, weight: "bold", size: 8pt)[${typstInline(c.header)}]]`
    )
    .join(',\n    ');

  const body = block.rows
    .map((row, rIdx) => {
      const fill = row.highlight ? COLORS.highlight : rIdx % 2 === 1 ? COLORS.alt : '#FFFFFF';
      return row.cells
        .map((cell) => {
          const content = row.highlight ? `#strong[${typstInline(cell)}]` : typstInline(cell);
          return `table.cell(fill: rgb("${fill}"))[${content}]`;
        })
        .join(',\n    ');
    })
    .join(',\n    ');

  lines.push(`#table(
  columns: (${columns}),
  inset: 4pt,
  stroke: 0.5pt + rgb("${COLORS.border}"),
  align: (${aligns}),
  table.header(
    ${header}
  ),
    ${body}
)`);
  lines.push('#v(4pt)');
  return lines.join('\n');
}

function renderBlock(block: DocBlock): string {
  switch (block.type) {
    case 'heading': {
      const marks = '='.repeat(block.level);
      const sub = block.subtitle
        ? `\n#text(style: "italic", size: 9pt, fill: rgb("${COLORS.muted}"))[${typstInline(block.subtitle)}]\n#v(2pt)`
        : '';
      return `${marks} ${typstInline(block.text)}${sub}`;
    }
    case 'paragraph': {
      let body = typstInline(block.text);
      if (block.bold) body = `#strong[${body}]`;
      if (block.italic) body = `#emph[${body}]`;
      return `#align(${alignKeyword(block.align)})[${body}]\n#v(2pt)`;
    }
    case 'bullets':
      return `#list(${block.items.map((i) => `[${typstInline(i)}]`).join(', ')})`;
    case 'keyValue': {
      const cells = block.rows
        .map(
          (r) =>
            `table.cell(fill: rgb("${COLORS.alt}"))[#strong[${typstInline(r.label)}]],\n    [${typstInline(r.value)}]`
        )
        .join(',\n    ');
      return `#table(\n  columns: (28fr, 72fr),\n  inset: 4pt,\n  stroke: 0.5pt + rgb("${COLORS.border}"),\n    ${cells}\n)\n#v(4pt)`;
    }
    case 'table':
      return renderTable(block);
    case 'pageBreak':
      return '#pagebreak()';
  }
}

function renderSection(section: DocSection, index: number, previous?: DocSection): string {
  const chunks: string[] = [];
  if (index > 0) {
    // Cambiar `flipped` mediante `#set page` abre página nueva; si no cambia, forzamos salto explícito.
    if (previous && previous.orientation !== section.orientation) {
      chunks.push(`#set page(${pageSetup(section.orientation)})`);
    } else {
      chunks.push('#pagebreak()');
    }
  }
  for (const block of section.blocks) chunks.push(renderBlock(block));
  return chunks.join('\n\n');
}

/** Genera el código fuente Typst completo del documento. */
export function modelToTypstSource(model: DocumentModel): string {
  const first = model.sections[0]!;
  const header = `// Generado por DocumentRenderPort (typst-source) — NO editar manualmente.
#set document(title: ${typstStringLiteral(model.title)}, author: "SIGPDA-EMS", date: none)
#set text(font: ("Liberation Sans", "Arial", "Libertinus Serif"), size: 9pt, lang: "es", region: "MX")
#set par(leading: 0.55em, justify: false)
#set page(
  paper: "us-letter",
  margin: 0.5in,
  ${pageSetup(first.orientation)},
  footer: context [
    #align(center)[#text(size: 8pt, fill: rgb("${COLORS.muted}"))[#counter(page).display() / #counter(page).final().first()]]
  ],
)
#show heading.where(level: 1): it => block(width: 100%, above: 10pt, below: 6pt, fill: rgb("${COLORS.dark}"), inset: 7pt, radius: 3pt, breakable: false)[#text(fill: white, size: 13pt, weight: "bold")[#it.body]]
#show heading.where(level: 2): it => block(above: 8pt, below: 4pt)[#text(fill: rgb("${COLORS.dark}"), size: 11pt, weight: "bold")[#it.body]]
#show heading.where(level: 3): it => block(above: 6pt, below: 3pt)[#text(size: 10pt, weight: "bold")[#it.body]]
`;

  const titleBlock = [
    `#align(center)[#text(size: 18pt, weight: "bold", fill: rgb("${COLORS.dark}"))[${typstInline(model.title)}]]`,
    model.subtitle
      ? `#align(center)[#text(size: 11pt, style: "italic", fill: rgb("${COLORS.muted}"))[${typstInline(model.subtitle)}]]`
      : '',
    '#v(8pt)',
  ]
    .filter(Boolean)
    .join('\n');

  const body = model.sections
    .map((section, idx) => renderSection(section, idx, model.sections[idx - 1]))
    .join('\n\n');

  return `${header}\n${titleBlock}\n\n${body}\n`;
}

export class TypstSourceRenderAdapter implements DocumentRenderPort {
  readonly target = 'typst-source' as const;

  constructor(private readonly guards: ContentGuard[] = []) {}

  async render(model: DocumentModel, _options: RenderOptions = {}): Promise<RenderResult> {
    void _options;
    const started = Date.now();
    assertValidDocumentModel(model, this.guards);
    const source = modelToTypstSource(model);
    const buffer = Buffer.from(source, 'utf8');
    return {
      target: 'typst-source',
      mimeType: 'text/plain; charset=utf-8',
      extension: 'typ',
      buffer,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      durationMs: Date.now() - started,
      engine: 'typst-source',
      fingerprint: computeModelFingerprint(model),
    };
  }
}
