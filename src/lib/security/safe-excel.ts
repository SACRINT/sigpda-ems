/**
 * safe-excel.ts — Ingesta y Generación Segura de Excel mediante `exceljs`
 * SIGPDA-EMS · Seguridad P1 (A-4: reemplazo seguro de `xlsx` sin parche)
 *
 * Controles defensivos:
 * - Elimina el uso de `xlsx` (prototype pollution / ReDoS sin parche).
 * - Valida tamaño máximo de archivo (20 MB por defecto para Excel, 25 MB para PDF).
 * - Rechaza archivos con macros (`.xlsm`/`.xlsb`/`.xltm` o presencia de `vbaProject.bin`).
 * - Rechaza formato binario legado OLE2 `.xls` con guía clara al usuario.
 * - Aplica límites estrictos de hojas, filas por hoja y presupuesto de timeout.
 * - Construye registros con objetos sin prototipo / claves bloqueadas (`__proto__`, `constructor`, `prototype`).
 */

import ExcelJS from 'exceljs';
import { assertSafeZipArchive, UnsafeZipError } from './zip-guard';

export const MAX_EXCEL_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_PDF_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_EXCEL_SHEETS = 20;
export const MAX_EXCEL_ROWS_PER_SHEET = 10_000;
export const MAX_EXCEL_PARSE_TIMEOUT_MS = 15_000;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MACRO_EXTENSIONS = ['.xlsm', '.xlsb', '.xltm', '.xla', '.xlam'];

export class UnsafeExcelError extends Error {
  readonly status: 400 | 408 | 413;
  readonly code:
    | 'FILE_TOO_LARGE'
    | 'MACRO_NOT_ALLOWED'
    | 'LEGACY_XLS_UNSUPPORTED'
    | 'SHEET_LIMIT_EXCEEDED'
    | 'ROW_LIMIT_EXCEEDED'
    | 'PARSE_TIMEOUT'
    | 'ZIP_BOMB_DETECTED'
    | 'INVALID_EXCEL';

  constructor(
    code: UnsafeExcelError['code'],
    message: string,
    status: 400 | 408 | 413 = 400
  ) {
    super(message);
    this.name = 'UnsafeExcelError';
    this.code = code;
    this.status = status;
  }
}

export function assertUploadWithinLimit(
  file: { size: number; name?: string },
  maxBytes: number = MAX_PDF_UPLOAD_BYTES
): { ok: true } | { ok: false; status: 413; error: string } {
  if (file.size > maxBytes) {
    const maxMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      status: 413,
      error: `El archivo excede el límite máximo permitido de ${maxMb} MB.`,
    };
  }
  return { ok: true };
}

export interface SafeExcelSheet {
  name: string;
  rows: unknown[][];
  records: Record<string, unknown>[];
}

export interface SafeExcelWorkbookResult {
  sheets: SafeExcelSheet[];
}

export interface SafeExcelReadOptions {
  filename?: string;
  maxBytes?: number;
  maxSheets?: number;
  maxRowsPerSheet?: number;
  timeoutMs?: number;
  /** Permite inyectar la fábrica de Workbook (p. ej. bundle browser de exceljs en pruebas). */
  createWorkbook?: () => ExcelJS.Workbook;
}

function toUint8Array(input: Buffer | Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

function isOle2LegacyXls(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

function isZipArchive(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

function containsAsciiToken(bytes: Uint8Array, token: string): boolean {
  const needle = new TextEncoder().encode(token);
  if (needle.length === 0 || bytes.length < needle.length) return false;
  const limit = bytes.length - needle.length;
  for (let i = 0; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      // Comparación case-insensitive ASCII
      const a = bytes[i + j];
      const b = needle[j];
      const aLower = a >= 65 && a <= 90 ? a + 32 : a;
      const bLower = b >= 65 && b <= 90 ? b + 32 : b;
      if (aLower !== bLower) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function extractSafeCellValue(value: ExcelJS.CellValue): unknown {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    // RichText: { richText: [{ text: '...' }] }
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part?.text ?? '').join('');
    }
    // Fórmula evaluada: { formula: '...', result: ... }
    if ('result' in value) {
      return extractSafeCellValue(value.result as ExcelJS.CellValue);
    }
    // Hipervínculo: { text: '...', hyperlink: '...' }
    if ('text' in value && typeof value.text === 'string') {
      return value.text;
    }
    if ('error' in value) {
      return '';
    }
  }
  return String(value);
}

/**
 * Convierte una matriz 2D (fila 0 = encabezados) a arreglo de registros sin riesgo de prototype pollution.
 */
export function rowsToSafeRecords(rows: unknown[][]): Record<string, unknown>[] {
  if (rows.length < 2) return [];
  const headerRow = rows[0] || [];
  const headers = headerRow.map((cell, idx) => {
    const raw = String(cell ?? '').trim();
    if (!raw || FORBIDDEN_OBJECT_KEYS.has(raw)) {
      return `__EMPTY_${idx}`;
    }
    return raw;
  });

  const records: Record<string, unknown>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const hasAnyValue = row.some((c) => c !== '' && c !== null && c !== undefined);
    if (!hasAnyValue) continue;

    const record: Record<string, unknown> = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key || FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      record[key] = c < row.length && row[c] !== undefined && row[c] !== null ? row[c] : '';
    }
    records.push(record);
  }
  return records;
}

/**
 * Parser CSV RFC 4180 ligero y libre de prototype pollution (para ingestas .csv sin `xlsx`).
 */
export function parseCsvToRows(text: string, maxRows: number = MAX_EXCEL_ROWS_PER_SHEET): unknown[][] {
  const cleaned = text.replace(/^\uFEFF/, '');
  const rows: unknown[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleaned[i + 1] === '\n') i++;
      currentRow.push(currentField);
      currentField = '';
      if (currentRow.some((cell) => cell.trim() !== '')) {
        rows.push(currentRow);
        if (rows.length > maxRows) {
          throw new UnsafeExcelError(
            'ROW_LIMIT_EXCEEDED',
            `El archivo CSV excede el máximo de ${maxRows} filas permitidas.`
          );
        }
      }
      currentRow = [];
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    if (currentRow.some((cell) => cell.trim() !== '')) {
      rows.push(currentRow);
    }
  }

  return rows;
}

/**
 * Lee un archivo `.xlsx` o `.csv` de forma segura con `exceljs` aplicando límites de tamaño,
 * macros, hojas, filas y timeout.
 */
export async function readExcelSheetsSafe(
  input: Buffer | Uint8Array | ArrayBuffer,
  options: SafeExcelReadOptions = {}
): Promise<SafeExcelWorkbookResult> {
  const maxBytes = options.maxBytes ?? MAX_EXCEL_UPLOAD_BYTES;
  const maxSheets = options.maxSheets ?? MAX_EXCEL_SHEETS;
  const maxRowsPerSheet = options.maxRowsPerSheet ?? MAX_EXCEL_ROWS_PER_SHEET;
  const timeoutMs = options.timeoutMs ?? MAX_EXCEL_PARSE_TIMEOUT_MS;
  const lowerName = (options.filename || '').trim().toLowerCase();

  if (lowerName && MACRO_EXTENSIONS.some((ext) => lowerName.endsWith(ext))) {
    throw new UnsafeExcelError(
      'MACRO_NOT_ALLOWED',
      'No se permiten libros de Excel con macros (.xlsm/.xlsb). Guarda el archivo como .xlsx sin macros.'
    );
  }

  const bytes = toUint8Array(input);
  if (bytes.byteLength > maxBytes) {
    throw new UnsafeExcelError(
      'FILE_TOO_LARGE',
      `El archivo excede el límite máximo de ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      413
    );
  }

  if (isOle2LegacyXls(bytes) || lowerName.endsWith('.xls')) {
    throw new UnsafeExcelError(
      'LEGACY_XLS_UNSUPPORTED',
      'El formato binario legado .xls no es admitido por seguridad. Guarda el archivo en formato .xlsx o .csv.'
    );
  }

  // CSV directo (por extensión o por contenido texto no-ZIP)
  const isCsv = lowerName.endsWith('.csv') || !isZipArchive(bytes);
  if (isCsv) {
    const text = new TextDecoder('utf-8').decode(bytes);
    const rows = parseCsvToRows(text, maxRowsPerSheet);
    return {
      sheets: [
        {
          name: 'CSV',
          rows,
          records: rowsToSafeRecords(rows),
        },
      ],
    };
  }

  // Bloqueo de macros embebidas en contenedores OOXML (.xlsx disfrazados de .xlsm)
  if (containsAsciiToken(bytes, 'vbaproject.bin')) {
    throw new UnsafeExcelError(
      'MACRO_NOT_ALLOWED',
      'El archivo contiene código VBA/macros (vbaProject.bin) y fue rechazado por seguridad.'
    );
  }

  // A6: Protección contra zip-bomb y zip-slip antes de inflar el contenedor OOXML con ExcelJS
  try {
    assertSafeZipArchive(bytes, { format: 'xlsx' });
  } catch (zipErr) {
    if (zipErr instanceof UnsafeZipError) {
      throw new UnsafeExcelError(
        zipErr.code === 'INVALID_ZIP' ? 'INVALID_EXCEL' : 'ZIP_BOMB_DETECTED',
        zipErr.message,
        zipErr.status
      );
    }
    throw zipErr;
  }

  const workbook = options.createWorkbook ? options.createWorkbook() : new ExcelJS.Workbook();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    const isNodeBuffer =
      typeof Buffer !== 'undefined' &&
      typeof Buffer.isBuffer === 'function' &&
      Buffer.isBuffer(input);
    const loadInput = isNodeBuffer
      ? input
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

    await Promise.race([
      workbook.xlsx.load(loadInput as Parameters<typeof workbook.xlsx.load>[0]),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(
            new UnsafeExcelError(
              'PARSE_TIMEOUT',
              `El procesamiento del archivo Excel excedió el límite de ${Math.round(timeoutMs / 1000)} segundos.`,
              408
            )
          );
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (err instanceof UnsafeExcelError) throw err;
    throw new UnsafeExcelError(
      'INVALID_EXCEL',
      err instanceof Error ? `No se pudo leer el archivo Excel: ${err.message}` : 'Archivo Excel inválido.'
    );
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }

  if (workbook.worksheets.length > maxSheets) {
    throw new UnsafeExcelError(
      'SHEET_LIMIT_EXCEEDED',
      `El archivo excede el máximo de ${maxSheets} hojas permitidas.`
    );
  }

  const sheets: SafeExcelSheet[] = [];

  for (const worksheet of workbook.worksheets) {
    if (worksheet.rowCount > maxRowsPerSheet) {
      throw new UnsafeExcelError(
        'ROW_LIMIT_EXCEEDED',
        `La hoja "${worksheet.name}" excede el límite de ${maxRowsPerSheet} filas permitidas.`
      );
    }

    const rows: unknown[][] = [];
    const maxCols = Math.min(Math.max(worksheet.columnCount, 1), 200);

    worksheet.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length >= maxRowsPerSheet) {
        throw new UnsafeExcelError(
          'ROW_LIMIT_EXCEEDED',
          `La hoja "${worksheet.name}" excede el límite de ${maxRowsPerSheet} filas permitidas.`
        );
      }

      const arr: unknown[] = [];
      const rowColCount = Math.min(Math.max(row.cellCount, maxCols), 200);
      for (let c = 1; c <= rowColCount; c++) {
        arr.push(extractSafeCellValue(row.getCell(c).value));
      }

      // Recortar celdas vacías al final manteniendo índices de columna alineados
      while (arr.length > 0 && arr[arr.length - 1] === '') {
        arr.pop();
      }
      if (arr.length > 0) {
        rows.push(arr);
      }
    });

    sheets.push({
      name: worksheet.name,
      rows,
      records: rowsToSafeRecords(rows),
    });
  }

  return { sheets };
}

export interface SafeExcelSheetWriteSpec {
  name: string;
  rows: unknown[][];
  colWidths?: number[];
}

/**
 * Construye un libro `.xlsx` en memoria usando `exceljs` (sin `xlsx`).
 */
export async function buildExcelBufferSafe(
  sheetSpecs: SafeExcelSheetWriteSpec[]
): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  for (const spec of sheetSpecs) {
    const ws = workbook.addWorksheet(spec.name);
    for (const row of spec.rows) {
      ws.addRow(row);
    }
    if (spec.colWidths) {
      spec.colWidths.forEach((width, idx) => {
        ws.getColumn(idx + 1).width = width;
      });
    }
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer as ArrayBuffer);
}

/**
 * Dispara la descarga de un archivo `.xlsx` en el navegador a partir de un buffer `exceljs`.
 */
export function downloadExcelInBrowser(buffer: Uint8Array, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const arrayBuffer = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  ) as ArrayBuffer;
  const blob = new Blob([arrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
