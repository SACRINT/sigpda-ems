/**
 * parity.ts — Arnés de paridad DOCX ↔ PDF a partir del DocumentModel.
 *
 * Verifica, sobre los archivos REALMENTE renderizados:
 *  - cobertura de contenido: fracción de palabras significativas del modelo presentes en el texto extraído;
 *  - estructura DOCX: número de tablas, y filas por tabla (vía HTML de mammoth).
 * Las dependencias de extracción (mammoth, pdf-parse) se cargan bajo demanda para no inflar el bundle.
 */

import { collectModelWords, normalizeForParity, type DocumentFingerprint } from './fingerprint';
import type { DocumentModel } from './document-model';

export interface WordCoverageResult {
  totalUniqueWords: number;
  foundUniqueWords: number;
  coverage: number;
  missingSample: string[];
}

export interface RenderParityReport {
  docx: WordCoverageResult | null;
  pdf: WordCoverageResult | null;
  docxTableCount: number | null;
  docxTableRows: number[] | null;
  expectedTableCount: number;
  issues: string[];
  ok: boolean;
}

export function computeWordCoverage(model: DocumentModel, extractedText: string): WordCoverageResult {
  const expected = new Set(collectModelWords(model));
  const haystackWords = new Set(normalizeForParity(extractedText).split(' ').filter(Boolean));
  // Fallback robusto ante extracción PDF que parte palabras por salto de línea: texto sin espacios.
  const squashed = normalizeForParity(extractedText).replace(/\s+/g, '');
  const missing: string[] = [];
  let found = 0;
  for (const word of expected) {
    if (haystackWords.has(word) || squashed.includes(word)) {
      found++;
    } else {
      missing.push(word);
    }
  }
  const total = expected.size;
  return {
    totalUniqueWords: total,
    foundUniqueWords: found,
    coverage: total === 0 ? 1 : found / total,
    missingSample: missing.slice(0, 25),
  };
}

export async function extractDocxText(buffer: Buffer): Promise<string> {
  const mammoth = (await import('mammoth')).default;
  const res = await mammoth.extractRawText({ buffer });
  return res.value;
}

export async function extractDocxTableStructure(buffer: Buffer): Promise<{ tableCount: number; rowsPerTable: number[] }> {
  const mammoth = (await import('mammoth')).default;
  const { value: html } = await mammoth.convertToHtml({ buffer });
  const tables = html.match(/<table[\s\S]*?<\/table>/g) ?? [];
  return {
    tableCount: tables.length,
    rowsPerTable: tables.map((t) => (t.match(/<tr>/g) ?? []).length),
  };
}

export async function extractPdfText(buffer: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const parsed = await parser.getText();
    return parsed.text;
  } finally {
    await parser.destroy();
  }
}

export interface ParityInput {
  model: DocumentModel;
  fingerprint: DocumentFingerprint;
  docx?: Buffer;
  pdf?: Buffer;
  /** Umbral mínimo de cobertura de palabras (default 0.99). */
  minCoverage?: number;
}

/**
 * Compara los artefactos renderizados contra el modelo. Las tablas "key/value" cuentan como tablas
 * en DOCX; las tablas con `rows.length === 0` se emiten como párrafo y no como tabla.
 */
export async function verifyRenderParity(input: ParityInput): Promise<RenderParityReport> {
  const minCoverage = input.minCoverage ?? 0.99;
  const issues: string[] = [];

  let expectedTableCount = 0;
  const expectedRows: number[] = [];
  for (const section of input.model.sections) {
    for (const block of section.blocks) {
      if (block.type === 'table' && block.rows.length > 0) {
        expectedTableCount++;
        expectedRows.push(block.rows.length + 1); // + fila de encabezado
      } else if (block.type === 'keyValue') {
        expectedTableCount++;
        expectedRows.push(block.rows.length);
      }
    }
  }

  let docxCoverage: WordCoverageResult | null = null;
  let docxTableCount: number | null = null;
  let docxTableRows: number[] | null = null;
  if (input.docx) {
    docxCoverage = computeWordCoverage(input.model, await extractDocxText(input.docx));
    const structure = await extractDocxTableStructure(input.docx);
    docxTableCount = structure.tableCount;
    docxTableRows = structure.rowsPerTable;
    if (docxCoverage.coverage < minCoverage) {
      issues.push(
        `DOCX: cobertura ${(docxCoverage.coverage * 100).toFixed(2)}% < ${(minCoverage * 100).toFixed(0)}% (faltan: ${docxCoverage.missingSample.join(', ')})`
      );
    }
    if (docxTableCount !== expectedTableCount) {
      issues.push(`DOCX: ${docxTableCount} tabla(s), se esperaban ${expectedTableCount}.`);
    } else if (JSON.stringify(docxTableRows) !== JSON.stringify(expectedRows)) {
      issues.push(`DOCX: filas por tabla ${JSON.stringify(docxTableRows)} ≠ esperadas ${JSON.stringify(expectedRows)}.`);
    }
  }

  let pdfCoverage: WordCoverageResult | null = null;
  if (input.pdf) {
    pdfCoverage = computeWordCoverage(input.model, await extractPdfText(input.pdf));
    if (pdfCoverage.coverage < minCoverage) {
      issues.push(
        `PDF: cobertura ${(pdfCoverage.coverage * 100).toFixed(2)}% < ${(minCoverage * 100).toFixed(0)}% (faltan: ${pdfCoverage.missingSample.join(', ')})`
      );
    }
  }

  return {
    docx: docxCoverage,
    pdf: pdfCoverage,
    docxTableCount,
    docxTableRows,
    expectedTableCount,
    issues,
    ok: issues.length === 0,
  };
}
