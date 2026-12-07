/**
 * zip-guard.ts — Protección determinista contra Zip-Bombs y Zip-Slip en contenedores OOXML (.xlsx/.docx)
 * SIGPDA-EMS · Seguridad S1 (A6)
 *
 * Inspecciona el directorio central ZIP directamente sobre `Uint8Array` / `DataView`
 * ANTES de descomprimir o invocar `exceljs` / `mammoth` (100% compatible con Node y navegador).
 *
 * Controles:
 * - Límite de número total de entradas (`maxEntries`, por defecto 2,000).
 * - Límite de bytes descomprimidos totales (`maxUncompressedBytes`, por defecto 50 MB).
 * - Límite de ratio de compresión (`maxCompressionRatio`, por defecto 100:1 cuando supera 1 MB).
 * - Soporte de campos ZIP64 (`0x0001`) para evitar evasión con tamaños truncados a `0xFFFFFFFF`.
 * - Bloqueo de rutas Zip-Slip (`..`, rutas absolutas, bytes nulos).
 */

export const DEFAULT_MAX_ZIP_ENTRIES = 2_000;
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_MAX_ZIP_COMPRESSION_RATIO = 100;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1 * 1024 * 1024; // 1 MB

const SIG_EOCD = 0x06054b50;
const SIG_CD_HEADER = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;
const EXTRA_ID_ZIP64 = 0x0001;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

export type UnsafeZipCode =
  | 'INVALID_ZIP'
  | 'ZIP_ENTRY_LIMIT_EXCEEDED'
  | 'ZIP_UNCOMPRESSED_LIMIT_EXCEEDED'
  | 'ZIP_COMPRESSION_RATIO_EXCEEDED'
  | 'ZIP_PATH_TRAVERSAL';

export class UnsafeZipError extends Error {
  readonly code: UnsafeZipCode;
  readonly status: 400 | 413;

  constructor(code: UnsafeZipCode, message: string, status: 400 | 413 = 413) {
    super(message);
    this.name = 'UnsafeZipError';
    this.code = code;
    this.status = status;
  }
}

export interface ZipSafetyOptions {
  maxEntries?: number;
  maxUncompressedBytes?: number;
  maxCompressionRatio?: number;
  format?: 'xlsx' | 'docx' | 'zip';
}

export interface ZipInspectionReport {
  entryCount: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  compressionRatio: number;
}

function readUint64AsSafeNumber(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  if (high > 0x1fffff) {
    return Number.MAX_SAFE_INTEGER;
  }
  return high * 4294967296 + low;
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minEocdSize = 22;
  if (bytes.length < minEocdSize) return -1;
  const maxCommentLen = 65535;
  const searchStart = Math.max(0, bytes.length - minEocdSize - maxCommentLen);

  for (let i = bytes.length - minEocdSize; i >= searchStart; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + minEocdSize + commentLen === bytes.length) {
        return i;
      }
    }
  }
  return -1;
}

function isUnsafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\u0000')) return true;
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return true;
  const parts = normalized.split('/');
  return parts.some((segment) => segment === '..');
}

/**
 * Valida la estructura del archivo ZIP contra bombas de descompresión y Zip-Slip
 * ANTES de pasarlo a `exceljs`, `mammoth` o `JSZip`.
 */
export function assertSafeZipArchive(
  input: Uint8Array | Buffer | ArrayBuffer,
  options: ZipSafetyOptions = {}
): ZipInspectionReport {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_MAX_ZIP_COMPRESSION_RATIO;

  if (bytes.length < 22) {
    throw new UnsafeZipError('INVALID_ZIP', 'El archivo ZIP/OOXML es demasiado pequeño o está corrupto.', 400);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== SIG_LOCAL_HEADER && view.getUint32(0, true) !== SIG_EOCD) {
    throw new UnsafeZipError('INVALID_ZIP', 'Firma ZIP inválida en el archivo proporcionado.', 400);
  }

  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) {
    throw new UnsafeZipError('INVALID_ZIP', 'No se encontró el directorio central del contenedor ZIP.', 400);
  }

  const totalEntries16 = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  // Si EOCD marca ZIP64 en número de entradas o tamaño/offset, rechazar si excede límites
  if (totalEntries16 === UINT16_MAX || cdSize === UINT32_MAX || cdOffset === UINT32_MAX) {
    throw new UnsafeZipError(
      'ZIP_UNCOMPRESSED_LIMIT_EXCEEDED',
      'Contenedor ZIP64 sobredimensionado rechazado por protección contra zip-bomb.',
      413
    );
  }

  if (totalEntries16 > maxEntries) {
    throw new UnsafeZipError(
      'ZIP_ENTRY_LIMIT_EXCEEDED',
      `El archivo excede el límite de ${maxEntries} entradas internas permitidas.`,
      413
    );
  }

  if (cdOffset + cdSize > bytes.length) {
    throw new UnsafeZipError('INVALID_ZIP', 'El directorio central ZIP apunta fuera de los límites del archivo.', 400);
  }

  const decoder = new TextDecoder('utf-8');
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let entryCount = 0;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;

  while (cursor < cdEnd) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== SIG_CD_HEADER) {
      throw new UnsafeZipError('INVALID_ZIP', 'Cabecera corrupta en el directorio central ZIP.', 400);
    }

    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new UnsafeZipError(
        'ZIP_ENTRY_LIMIT_EXCEEDED',
        `El archivo excede el límite de ${maxEntries} entradas internas permitidas.`,
        413
      );
    }

    let compressedSize = view.getUint32(cursor + 20, true);
    let uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const nextCursor = extraStart + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new UnsafeZipError('INVALID_ZIP', 'Entrada ZIP truncada en el directorio central.', 400);
    }

    const entryName = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    if (isUnsafeZipPath(entryName)) {
      throw new UnsafeZipError(
        'ZIP_PATH_TRAVERSAL',
        'El archivo contiene rutas internas inválidas (path traversal) y fue rechazado.',
        400
      );
    }

    // Parsear campo extra ZIP64 si los tamaños de 32 bits están saturados
    if (uncompressedSize === UINT32_MAX || compressedSize === UINT32_MAX) {
      let extraPos = extraStart;
      const extraEnd = extraStart + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true);
        const dataSize = view.getUint16(extraPos + 2, true);
        const fieldDataStart = extraPos + 4;
        if (fieldDataStart + dataSize > extraEnd) break;
        if (headerId === EXTRA_ID_ZIP64) {
          let z64Pos = fieldDataStart;
          if (uncompressedSize === UINT32_MAX && z64Pos + 8 <= fieldDataStart + dataSize) {
            uncompressedSize = readUint64AsSafeNumber(view, z64Pos);
            z64Pos += 8;
          }
          if (compressedSize === UINT32_MAX && z64Pos + 8 <= fieldDataStart + dataSize) {
            compressedSize = readUint64AsSafeNumber(view, z64Pos);
          }
          break;
        }
        extraPos = fieldDataStart + dataSize;
      }
    }

    totalCompressedBytes += compressedSize;
    totalUncompressedBytes += uncompressedSize;

    if (totalUncompressedBytes > maxUncompressedBytes) {
      const maxMb = Math.round((maxUncompressedBytes / (1024 * 1024)) * 10) / 10;
      throw new UnsafeZipError(
        'ZIP_UNCOMPRESSED_LIMIT_EXCEEDED',
        `El contenido descomprimido excede el límite seguro de ${maxMb} MB (posible zip-bomb).`,
        413
      );
    }

    if (
      uncompressedSize >= RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > maxCompressionRatio
    ) {
      throw new UnsafeZipError(
        'ZIP_COMPRESSION_RATIO_EXCEEDED',
        `El archivo presenta una tasa de compresión anómala (> ${maxCompressionRatio}:1) y fue rechazado por seguridad.`,
        413
      );
    }

    cursor = nextCursor;
  }

  const effectiveCompressed = Math.max(totalCompressedBytes, bytes.length, 1);
  const compressionRatio = totalUncompressedBytes / effectiveCompressed;

  if (
    totalUncompressedBytes >= RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
    compressionRatio > maxCompressionRatio
  ) {
    throw new UnsafeZipError(
      'ZIP_COMPRESSION_RATIO_EXCEEDED',
      `El archivo presenta una tasa de compresión total anómala (> ${maxCompressionRatio}:1) y fue rechazado por seguridad.`,
      413
    );
  }

  return {
    entryCount,
    totalCompressedBytes,
    totalUncompressedBytes,
    compressionRatio,
  };
}
