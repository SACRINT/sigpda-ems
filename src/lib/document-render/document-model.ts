/**
 * document-model.ts — Modelo de Documento Normalizado (DocumentModel) del DocumentRenderPort.
 * SIGPDA-EMS · Una sola fuente de verdad de contenido → N formatos (DOCX / Typst / PDF).
 *
 * Reglas de diseño:
 *  - TODO el contenido visible vive en bloques (`DocBlock`); los adaptadores NO inventan texto
 *    (salvo numeración de página), de modo que la paridad DOCX↔PDF sea verificable por contenido.
 *  - Las columnas de tabla declaran anchos en porcentaje (suma = 100). Los adaptadores los
 *    convierten a DXA fijos (DOCX) o fracciones `fr` (Typst) sin desbordes.
 *  - El modelo es serializable (JSON puro): se puede cachear, firmar y compartir con un worker.
 */

export type DocOrientation = 'portrait' | 'landscape';
export type DocAlign = 'left' | 'center' | 'right';
export type DocumentKind = 'paec' | 'pmc' | 'sisat' | 'sipweb' | 'generic';

export interface DocTableColumn {
  header: string;
  /** Ancho relativo en porcentaje (la suma de todas las columnas debe ser 100 ± 0.5). */
  widthPct: number;
  align?: DocAlign;
}

export interface DocTableRow {
  cells: string[];
  /** Fila destacada (p. ej. Semana 16 de cierre). */
  highlight?: boolean;
}

export type DocBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string; subtitle?: string }
  | { type: 'paragraph'; text: string; bold?: boolean; italic?: boolean; align?: DocAlign }
  | { type: 'bullets'; items: string[] }
  | { type: 'keyValue'; rows: Array<{ label: string; value: string }> }
  | {
      type: 'table';
      id: string;
      caption?: string;
      columns: DocTableColumn[];
      rows: DocTableRow[];
      /** Texto mostrado cuando `rows` está vacío (evita tablas fantasma sin contenido). */
      emptyMessage?: string;
    }
  | { type: 'pageBreak' };

export interface DocSection {
  id: string;
  orientation: DocOrientation;
  blocks: DocBlock[];
}

export interface DocumentModel {
  schemaVersion: 1;
  kind: DocumentKind;
  title: string;
  subtitle?: string;
  locale: 'es-MX';
  metadata: Record<string, string>;
  sections: DocSection[];
}

export interface DocumentModelIssue {
  code:
    | 'EMPTY_TITLE'
    | 'NO_SECTIONS'
    | 'DUPLICATE_SECTION_ID'
    | 'DUPLICATE_TABLE_ID'
    | 'EMPTY_HEADING'
    | 'TABLE_NO_COLUMNS'
    | 'TABLE_WIDTHS_INVALID'
    | 'TABLE_ROW_ARITY'
    | 'CONTENT_GUARD';
  path: string;
  message: string;
}

export class DocumentModelValidationError extends Error {
  constructor(public readonly issues: DocumentModelIssue[]) {
    super(
      `DocumentModel inválido (${issues.length} problema(s)): ` +
        issues
          .slice(0, 5)
          .map((i) => `[${i.code}] ${i.path}: ${i.message}`)
          .join(' | ')
    );
    this.name = 'DocumentModelValidationError';
  }
}

/** Guardia de contenido: devuelve un mensaje si el texto está contaminado, o `null` si es válido. */
export type ContentGuard = (text: string) => string | null;

/** Márgenes de 0.5" (720 DXA) — mismos que los exportadores PAEC/PMC existentes. */
export const DOC_MARGIN_DXA = 720;
export const DOC_PAGE_SHORT_DXA = 12240; // 8.5"
export const DOC_PAGE_LONG_DXA = 15840; // 11"

export function contentWidthDxa(orientation: DocOrientation): number {
  const pageWidth = orientation === 'landscape' ? DOC_PAGE_LONG_DXA : DOC_PAGE_SHORT_DXA;
  return pageWidth - DOC_MARGIN_DXA * 2;
}

/**
 * Convierte anchos porcentuales a DXA enteros cuya suma es EXACTAMENTE `totalDxa`
 * (método del mayor residuo) — garantiza tablas de ancho fijo sin desborde ni holgura.
 */
export function columnWidthsDxa(columns: DocTableColumn[], totalDxa: number): number[] {
  const sumPct = columns.reduce((acc, c) => acc + c.widthPct, 0) || 1;
  const exact = columns.map((c) => (c.widthPct / sumPct) * totalDxa);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = totalDxa - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (const { idx } of order) {
    if (remainder <= 0) break;
    floors[idx]! += 1;
    remainder -= 1;
  }
  return floors;
}

/** Itera todos los textos visibles del modelo en orden de lectura con su ruta. */
export function* iterateModelText(model: DocumentModel): Generator<{ path: string; text: string }> {
  yield { path: 'title', text: model.title };
  if (model.subtitle) yield { path: 'subtitle', text: model.subtitle };
  for (const [si, section] of model.sections.entries()) {
    for (const [bi, block] of section.blocks.entries()) {
      const base = `sections[${si}:${section.id}].blocks[${bi}]`;
      switch (block.type) {
        case 'heading':
          yield { path: `${base}.text`, text: block.text };
          if (block.subtitle) yield { path: `${base}.subtitle`, text: block.subtitle };
          break;
        case 'paragraph':
          yield { path: `${base}.text`, text: block.text };
          break;
        case 'bullets':
          for (const [ii, item] of block.items.entries()) yield { path: `${base}.items[${ii}]`, text: item };
          break;
        case 'keyValue':
          for (const [ri, row] of block.rows.entries()) {
            yield { path: `${base}.rows[${ri}].label`, text: row.label };
            yield { path: `${base}.rows[${ri}].value`, text: row.value };
          }
          break;
        case 'table':
          if (block.caption) yield { path: `${base}.caption`, text: block.caption };
          if (block.rows.length > 0) {
            for (const [ci, col] of block.columns.entries()) yield { path: `${base}.columns[${ci}]`, text: col.header };
            for (const [ri, row] of block.rows.entries()) {
              for (const [ci, cell] of row.cells.entries()) {
                yield { path: `${base}.rows[${ri}].cells[${ci}]`, text: cell };
              }
            }
          } else {
            yield { path: `${base}.emptyMessage`, text: block.emptyMessage ?? 'Sin registros.' };
          }
          break;
        case 'pageBreak':
          break;
      }
    }
  }
}

/** Valida estructura del modelo (sin contenido). Devuelve `[]` cuando es válido. */
export function validateDocumentModel(model: DocumentModel): DocumentModelIssue[] {
  const issues: DocumentModelIssue[] = [];
  if (!model.title || !model.title.trim()) {
    issues.push({ code: 'EMPTY_TITLE', path: 'title', message: 'El documento requiere título.' });
  }
  if (!model.sections || model.sections.length === 0) {
    issues.push({ code: 'NO_SECTIONS', path: 'sections', message: 'El documento no tiene secciones.' });
    return issues;
  }

  const sectionIds = new Set<string>();
  const tableIds = new Set<string>();
  model.sections.forEach((section, si) => {
    if (sectionIds.has(section.id)) {
      issues.push({ code: 'DUPLICATE_SECTION_ID', path: `sections[${si}]`, message: `Sección duplicada '${section.id}'.` });
    }
    sectionIds.add(section.id);

    section.blocks.forEach((block, bi) => {
      const path = `sections[${si}:${section.id}].blocks[${bi}]`;
      if (block.type === 'heading' && !block.text.trim()) {
        issues.push({ code: 'EMPTY_HEADING', path, message: 'Encabezado vacío.' });
      }
      if (block.type === 'table') {
        if (tableIds.has(block.id)) {
          issues.push({ code: 'DUPLICATE_TABLE_ID', path, message: `Tabla duplicada '${block.id}'.` });
        }
        tableIds.add(block.id);
        if (block.columns.length === 0) {
          issues.push({ code: 'TABLE_NO_COLUMNS', path, message: `Tabla '${block.id}' sin columnas.` });
          return;
        }
        const sum = block.columns.reduce((acc, c) => acc + c.widthPct, 0);
        if (Math.abs(sum - 100) > 0.5 || block.columns.some((c) => !(c.widthPct > 0))) {
          issues.push({
            code: 'TABLE_WIDTHS_INVALID',
            path,
            message: `Tabla '${block.id}': anchos suman ${sum.toFixed(2)}% (deben sumar 100% y ser > 0).`,
          });
        }
        block.rows.forEach((row, ri) => {
          if (row.cells.length !== block.columns.length) {
            issues.push({
              code: 'TABLE_ROW_ARITY',
              path: `${path}.rows[${ri}]`,
              message: `Tabla '${block.id}': fila con ${row.cells.length} celda(s), se esperaban ${block.columns.length}.`,
            });
          }
        });
      }
    });
  });
  return issues;
}

/** Aplica guardias de contenido (anti-contaminación) a todos los textos del modelo. */
export function checkContentGuards(model: DocumentModel, guards: ContentGuard[]): DocumentModelIssue[] {
  const issues: DocumentModelIssue[] = [];
  if (guards.length === 0) return issues;
  for (const { path, text } of iterateModelText(model)) {
    for (const guard of guards) {
      const verdict = guard(text);
      if (verdict) {
        issues.push({ code: 'CONTENT_GUARD', path, message: `${verdict}: «${text.slice(0, 80)}»` });
      }
    }
  }
  return issues;
}

export function assertValidDocumentModel(model: DocumentModel, guards: ContentGuard[] = []): void {
  const issues = [...validateDocumentModel(model), ...checkContentGuards(model, guards)];
  if (issues.length > 0) {
    throw new DocumentModelValidationError(issues);
  }
}

/** Utilidad de construcción: texto seguro (nunca `undefined`/`null`/solo espacios). */
export function textOr(value: unknown, fallback = 'Sin información registrada'): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > 0 ? s : fallback;
}

/** Convierte una fecha de proyecto a ISO YYYY-MM-DD determinista, o devuelve `fallback`. */
export function safeIsoDateLabel(raw: unknown, fallback: string, explicitDate?: string): string {
  if (explicitDate && explicitDate.trim()) return explicitDate.trim();
  if (raw) {
    const d = raw instanceof Date ? raw : new Date(String(raw));
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  return fallback;
}
