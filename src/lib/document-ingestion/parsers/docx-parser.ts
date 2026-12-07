/**
 * docx-parser.ts
 * Parser nativo para documentos de Microsoft Word (.docx) usando mammoth.js y cheerio.
 * 100% JavaScript puro, cero dependencias binarias, compatible con Vercel Serverless.
 *
 * Características avanzadas (PMC-EXTRACT v6.4):
 * - Reconstruye tablas bidimensionales respetando rowspan y colspan.
 * - Soporta listas automáticas de Word (<ol start="x"><li>) preservando su índice real.
 * - Evita duplicación de celdas fusionadas usando Set<Element>.
 * - Exporta rejilla de celdas (GridCell[]) y Markdown enriquecido con anclas ⟦T·R·C⟧.
 */

import mammoth from 'mammoth';
import * as cheerio from 'cheerio';
import type { GridCell, IngestedDocument } from '../types';
import { assertSafeZipArchive } from '@/lib/security/zip-guard';

const MAX_DOCX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

export type { GridCell };

const DOCX_MONTHS_ES =
  'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre';
const DOCX_META_MARKER_REGEX = new RegExp(
  `^\\s*(?:meta\\s*)?(\\d{1,2})\\s*[.)\\-:]\\s+(?!(?:${DOCX_MONTHS_ES})\\b)(.*)$`,
  'i'
);

/**
 * Parsea el HTML generado por Mammoth a Markdown estructurado con tablas normalizadas.
 */
export function convertDocxHtmlToMarkdown(rawHtml: string): {
  fullMarkdown: string;
  grid: GridCell[];
  structuredMarkdown: string;
} {
  const $ = cheerio.load(rawHtml);
  const grid: GridCell[] = [];
  const markdownBlocks: string[] = [];

  $('table').each((tIdx, table) => {
    const tableNum = tIdx + 1;
    type CellNode = Parameters<typeof $>[0];
    const matrix: (CellNode | null)[][] = [];
    const headers: string[] = [];
    const processedCells = new Set<CellNode>();

    // 1. Mapeo matricial bidimensional con inicialización defensiva
    $(table).find('tr').each((rIdx, tr) => {
      if (!matrix[rIdx]) matrix[rIdx] = [];
      let cPointer = 0;

      $(tr).find('th, td').each((_, cell) => {
        while (matrix[rIdx][cPointer]) cPointer++;

        const rowspan = parseInt($(cell).attr('rowspan') || '1', 10);
        const colspan = parseInt($(cell).attr('colspan') || '1', 10);

        for (let r = 0; r < rowspan; r++) {
          const targetRow = rIdx + r;
          if (!matrix[targetRow]) matrix[targetRow] = [];
          for (let c = 0; c < colspan; c++) {
            matrix[targetRow][cPointer + c] = cell;
          }
        }
        cPointer += colspan;
      });
    });

    // 2. Extraer nombres de encabezados de la fila 0
    if (matrix.length > 0) {
      matrix[0].forEach((cell) => {
        if (cell) {
          headers.push(
            $(cell)
              .text()
              .toLowerCase()
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .trim()
          );
        } else {
          headers.push('');
        }
      });
    }

    // 3. Extraer celdas únicas con ítems normalizados
    for (let r = 1; r < matrix.length; r++) {
      for (let c = 0; c < (matrix[r]?.length || 0); c++) {
        const cell = matrix[r][c];
        if (!cell || processedCells.has(cell)) continue;
        processedCells.add(cell);

        const cellEl = $(cell);
        const cellItems: { index: number | null; text: string }[] = [];
        const rowspan = parseInt(cellEl.attr('rowspan') || '1', 10);
        const colspan = parseInt(cellEl.attr('colspan') || '1', 10);

        // Listas automáticas de Word <ol> con atributo start
        if (cellEl.find('ol, ul').length > 0) {
          cellEl.find('ol, ul').each((_, list) => {
            const isOl = list.tagName.toLowerCase() === 'ol';
            const startVal = isOl ? parseInt($(list).attr('start') || '1', 10) : 1;

            $(list).find('> li').each((liIdx, li) => {
              const itemText = $(li).text().trim();
              if (itemText) {
                cellItems.push({
                  index: isOl ? startVal + liIdx : null,
                  text: itemText
                });
              }
            });
          });
        } else {
          // Párrafos y saltos
          const rawLines = cellEl.html()?.split(/<\/p>|<br\s*\/?>/i) || [cellEl.text()];
          rawLines.forEach((line) => {
            const text = $('<div>').html(line).text().trim();
            if (text) {
              const markerMatch = text.match(DOCX_META_MARKER_REGEX);
              if (markerMatch) {
                cellItems.push({ index: parseInt(markerMatch[1], 10), text: markerMatch[2].trim() });
              } else {
                cellItems.push({ index: null, text });
              }
            }
          });
        }

        grid.push({
          tableIndex: tableNum,
          originRow: r,
          originCol: c,
          rowSpan: rowspan,
          colSpan: colspan,
          headerName: headers[c] || '',
          rawText: cellEl.text().trim(),
          items: cellItems
        });
      }
    }

    // 4. Construir representación de tabla Markdown estructurada con anclas de celda
    const headerRow = `| ${headers.map((h) => h || 'Columna').join(' | ')} |`;
    const separatorRow = `| ${headers.map(() => '---').join(' | ')} |`;
    const dataRows: string[] = [];

    for (let r = 1; r < matrix.length; r++) {
      const rowCols: string[] = [];
      const colLimit = matrix[0]?.length || matrix[r]?.length || 0;
      for (let c = 0; c < colLimit; c++) {
        const cell = matrix[r]?.[c];
        if (!cell) {
          rowCols.push('');
          continue;
        }
        const cellEl = $(cell).clone();
        cellEl.find('br').replaceWith(' ');
        cellEl.find('p, li, div, h1, h2, h3, h4, h5, h6').each((_, el) => {
          $(el).append(' ');
        });
        const cellText = cellEl
          .text()
          .replace(/\s+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim();
        const anchor = `⟦T${String(tableNum).padStart(2, '0')}·R${String(r).padStart(2, '0')}·C${String(c).padStart(2, '0')}⟧`;
        rowCols.push(`${anchor} ${cellText}`);
      }
      dataRows.push(`| ${rowCols.join(' | ')} |`);
    }

    const mdTable = `\n\n### Tabla ${tableNum}\n${headerRow}\n${separatorRow}\n${dataRows.join('\n')}\n\n`;
    markdownBlocks.push(mdTable);
    $(table).replaceWith(`<div class="__markdown_table__">${mdTable}</div>`);
  });

  // Convertir encabezados y textos fuera de tablas
  $('h1').each((_, el) => {
    $(el).replaceWith(`\n\n# ${$(el).text().trim()}\n\n`);
  });
  $('h2').each((_, el) => {
    $(el).replaceWith(`\n\n## ${$(el).text().trim()}\n\n`);
  });
  $('h3').each((_, el) => {
    $(el).replaceWith(`\n\n### ${$(el).text().trim()}\n\n`);
  });
  $('h4').each((_, el) => {
    $(el).replaceWith(`\n\n#### ${$(el).text().trim()}\n\n`);
  });
  $('li').each((_, el) => {
    $(el).replaceWith(`\n- ${$(el).text().trim()}`);
  });
  $('p').each((_, el) => {
    $(el).replaceWith(`\n\n${$(el).text().trim()}\n\n`);
  });

  let fullMarkdown = $('body').text() || $('html').text() || $.text();
  fullMarkdown = fullMarkdown.replace(/\n{3,}/g, '\n\n').trim();

  return {
    fullMarkdown,
    grid,
    structuredMarkdown: markdownBlocks.join('\n\n'),
  };
}

export function parseHtmlToNormalizedGrid(rawHtml: string): { grid: GridCell[]; structuredMarkdown: string } {
  const result = convertDocxHtmlToMarkdown(rawHtml);
  return { grid: result.grid, structuredMarkdown: result.structuredMarkdown };
}

export async function parseDocxDocument(buffer: Buffer): Promise<IngestedDocument> {
  if (buffer.length > MAX_DOCX_UPLOAD_BYTES) {
    throw new Error('El archivo Word (.docx) excede el límite máximo de 25 MB.');
  }

  // A6: Inspección del directorio central ZIP antes de inflar con mammoth (anti zip-bomb / zip-slip)
  assertSafeZipArchive(buffer, { format: 'docx' });

  // 1. Extraer a HTML limpio con mammoth
  const htmlResult = await mammoth.convertToHtml(
    { buffer },
    {
      convertImage: mammoth.images?.inline
        ? mammoth.images.inline(() => Promise.resolve({ src: '' }))
        : undefined,
    }
  );
  const rawHtml = htmlResult.value || '';

  // 2. Extraer texto plano continuo
  const textResult = await mammoth.extractRawText({ buffer });
  const fullText = textResult.value.trim();

  if (!fullText || fullText.length < 20) {
    throw new Error('El archivo Word (.docx) no contiene texto legible o está vacío.');
  }

  // 3. Procesar cuadrícula bidimensional de tablas e inyectar tablas markdown en-línea preservando filas horizontales exactas
  const { fullMarkdown, grid } = convertDocxHtmlToMarkdown(rawHtml);
  const finalMarkdown = fullMarkdown.length > 50 ? fullMarkdown : fullText;

  // Desglosar por secciones a partir del markdown canónico
  const sectionChunks = finalMarkdown.split(/\n(?=#+\s)/g);
  const pages = sectionChunks.map((chunk: string, idx: number) => ({
    pageNumber: idx + 1,
    rawText: chunk.replace(/[#*`|_\-]/g, ' ').replace(/\s+/g, ' ').trim(),
    markdown: chunk.trim(),
    hasTables: chunk.includes('|'),
  }));

  return {
    markdown: finalMarkdown,
    fullText,
    totalPages: Math.max(1, pages.length),
    pages,
    ...(grid.length > 0 ? { grid } : {}),
    metadata: {
      format: 'docx',
      wordCount: fullText.split(/\s+/).filter(Boolean).length,
      charCount: fullText.length,
      ocrApplied: false,
    },
  };
}
