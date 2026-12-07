/**
 * image-downloader.ts — Descargador y Optimizador Raster Seguro para Activos Openverse / Web
 * SIGPDA-EMS · Motor Visual Editorial 2026-2027 · Seguridad S1 (A7: Anti-SSRF)
 *
 * Controles defensivos:
 * - Solo protocolo HTTPS (puerto 443) y credenciales vacías.
 * - Allowlist estricta de dominios de medios educativos/abiertos y Vercel Blob.
 * - Resolución DNS obligatoria con bloqueo de rangos IPv4/IPv6 privados, loopback,
 *   link-local y metadatos cloud (`169.254.169.254`, `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `::1`, `fc00::/7`, `fe80::/10`).
 * - Redirecciones controladas manualmente (`redirect: 'manual'`, máx 2 saltos revalidando allowlist + DNS en cada salto).
 * - Tope de tamaño en `Content-Length` y lectura streaming (`MAX_IMAGE_BYTES = 10 MB`).
 * - Bloqueo estricto de `image/svg+xml` / `<svg` / HTML y validación de magic bytes raster.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import sharp from 'sharp';
import { logger } from '@/lib/logger';

export interface ProcessedImageResult {
  buffer: Buffer;
  width: number;
  height: number;
  format: 'JPEG';
}

export const MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_REDIRECT_HOPS = 2;

const ALLOWED_EXACT_HOSTS = new Set([
  'upload.wikimedia.org',
  'commons.wikimedia.org',
  'api.openverse.org',
  'images.unsplash.com',
  'images.pexels.com',
  'cdn.pixabay.com',
  'pixabay.com',
  'cdn.stocksnap.io',
  'images.rawpixel.com',
  'images.phylopic.org',
  'images.metmuseum.org',
  'ids.si.edu',
  'collections.si.edu',
  'npgallery.nps.gov',
  'images-assets.nasa.gov',
]);

const ALLOWED_HOST_SUFFIXES = [
  '.staticflickr.com',
  '.openverse.org',
  '.openverse.engineering',
  '.public.blob.vercel-storage.com',
  '.blob.vercel-storage.com',
  '.wikimedia.org',
];

const ALLOWED_RASTER_CONTENT_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
]);

const memoryImageCache = new Map<string, ProcessedImageResult>();

export function clearImageDownloaderCacheForTests(): void {
  memoryImageCache.clear();
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  if (num === null) return true;
  const first = (num >>> 24) & 0xff;
  const second = (num >>> 16) & 0xff;
  const third = (num >>> 8) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (first === 127) return true; // 127.0.0.0/8 (loopback)
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 192 && second === 0 && third === 0) return true; // 192.0.0.0/24
  if (first === 192 && second === 0 && third === 2) return true; // 192.0.2.0/24
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15
  if (first === 198 && second === 51 && third === 100) return true; // 198.51.100.0/24
  if (first === 203 && second === 0 && third === 113) return true; // 203.0.113.0/24
  if (first >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/**
 * Retorna `true` si la IP (IPv4 o IPv6) pertenece a un rango privado, loopback,
 * link-local, metadatos cloud o reservado (bloqueado contra SSRF).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ipVersion === 6) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped IPv6 (ej. ::ffff:127.0.0.1 o ::ffff:169.254.169.254)
    const v4Mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4Mapped) {
      return isPrivateOrReservedIpv4(v4Mapped[1]);
    }
    // IPv4-mapped hex form ::ffff:7f00:1
    const v4HexMapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4HexMapped) {
      const hi = parseInt(v4HexMapped[1], 16);
      const lo = parseInt(v4HexMapped[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIpv4(dotted);
    }
    // ULA fc00::/7 (fc.. / fd..)
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
    // Multicast ff00::/8
    if (/^ff[0-9a-f]{2}:/.test(ip)) return true;
    // Discard / documentation / loopback-like leading zeros
    if (ip.startsWith('0:') || ip.startsWith('0000:') || ip.startsWith('2001:db8:')) return true;
    return false;
  }
  return true;
}

export function isAllowedImageHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host || net.isIP(host) !== 0) return false;
  // Rechazar IP decimales/octales/hex camufladas (ej. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return false;

  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

export type ImageUrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

export function validateRemoteImageUrl(rawUrl: string): ImageUrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, reason: 'URL vacía o inválida' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'URL malformada' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Solo se permiten URLs HTTPS para imágenes remotas' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'No se permiten credenciales incrustadas en la URL' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { ok: false, reason: 'Puerto no permitido para descarga de imágenes' };
  }

  if (!isAllowedImageHost(parsed.hostname)) {
    return { ok: false, reason: `Host no permitido en allowlist: ${parsed.hostname}` };
  }

  return { ok: true, url: parsed };
}

async function assertPublicDnsResolution(hostname: string): Promise<boolean> {
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.every((rec) => !isPrivateOrReservedIp(rec.address));
  } catch {
    return false;
  }
}

function isAllowedRasterBuffer(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // Rechazar explícitamente SVG / XML / HTML aunque vengan con Content-Type falsificado
  const headText = buf.subarray(0, Math.min(256, buf.length)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.includes('<svg')
  ) {
    return false;
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  // AVIF / ISO BMFF: ....ftyp
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true;

  return false;
}

async function readResponseWithByteCap(response: Response, maxBytes: number): Promise<Buffer | null> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }

  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) return null;
    return Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

/**
 * Descarga una imagen remota bajo controles anti-SSRF estrictos y la normaliza a JPEG.
 * Incluye caché en memoria por URL y timeout de seguridad para no frenar la compilación.
 */
export async function downloadAndProcessImage(
  url: string,
  timeoutMs = 5000
): Promise<ProcessedImageResult | null> {
  const initialValidation = validateRemoteImageUrl(url);
  if (!initialValidation.ok) {
    logger.warn(`[ImageDownloader] URL bloqueada (${initialValidation.reason}): ${url}`);
    return null;
  }

  const normalizedKey = initialValidation.url.toString();

  // 1. Verificar caché en memoria de la sesión
  if (memoryImageCache.has(normalizedKey)) {
    return memoryImageCache.get(normalizedKey)!;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = initialValidation.url;
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const dnsSafe = await assertPublicDnsResolution(currentUrl.hostname);
      if (!dnsSafe) {
        logger.warn(`[ImageDownloader] Bloqueo SSRF DNS/IP privada para host: ${currentUrl.hostname}`);
        clearTimeout(timer);
        return null;
      }

      response = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': 'SIGPDA-EMS-VisualEngine/1.0 (SEMS-Puebla; EducacionMediaSuperior)',
          Accept: 'image/jpeg,image/png,image/webp,image/avif,image/gif;q=0.8',
        },
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || hop === MAX_REDIRECT_HOPS) {
          logger.warn(`[ImageDownloader] Redirección bloqueada (${response.status}) en ${currentUrl.hostname}`);
          clearTimeout(timer);
          return null;
        }
        let nextTarget: string;
        try {
          nextTarget = new URL(location, currentUrl).toString();
        } catch {
          clearTimeout(timer);
          return null;
        }
        const hopValidation = validateRemoteImageUrl(nextTarget);
        if (!hopValidation.ok) {
          logger.warn(`[ImageDownloader] Redirección a destino no permitido (${hopValidation.reason})`);
          clearTimeout(timer);
          return null;
        }
        currentUrl = hopValidation.url;
        continue;
      }

      break;
    }

    clearTimeout(timer);

    if (!response || !response.ok) {
      logger.warn(`[ImageDownloader] HTTP ${response?.status ?? 'ERR'} al descargar imagen: ${normalizedKey}`);
      return null;
    }

    const rawContentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (rawContentType && !ALLOWED_RASTER_CONTENT_TYPES.has(rawContentType)) {
      logger.warn(`[ImageDownloader] Content-Type rechazado (${rawContentType}): ${normalizedKey}`);
      return null;
    }

    const rawBuffer = await readResponseWithByteCap(response, MAX_IMAGE_DOWNLOAD_BYTES);
    if (!rawBuffer || rawBuffer.length < 100) {
      logger.warn(`[ImageDownloader] Imagen vacía, corrupta o excede límite de 10 MB: ${normalizedKey}`);
      return null;
    }

    if (!isAllowedRasterBuffer(rawBuffer)) {
      logger.warn(`[ImageDownloader] Formato binario rechazado (no raster o SVG): ${normalizedKey}`);
      return null;
    }

    // Normalizar con sharp: redimensionar proporcionalmente a máx 1200x900, fondo blanco si es transparente, JPEG 85%
    const image = sharp(rawBuffer);
    const metadata = await image.metadata();
    if (metadata.format === 'svg') {
      logger.warn(`[ImageDownloader] SVG detectado por sharp y rechazado: ${normalizedKey}`);
      return null;
    }

    const jpegBuffer = await image
      .resize({
        width: 1200,
        height: 900,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#FFFFFF' })
      .jpeg({ quality: 85 })
      .toBuffer();

    const processedMeta = await sharp(jpegBuffer).metadata();
    const width = processedMeta.width || metadata.width || 800;
    const height = processedMeta.height || metadata.height || 600;

    const result: ProcessedImageResult = {
      buffer: jpegBuffer,
      width,
      height,
      format: 'JPEG',
    };

    memoryImageCache.set(normalizedKey, result);
    return result;
  } catch (err: unknown) {
    clearTimeout(timer);
    const errObj = err as { name?: string; message?: string } | null;
    if (errObj?.name === 'AbortError') {
      logger.warn(`[ImageDownloader] Timeout (${timeoutMs}ms) al descargar imagen: ${normalizedKey}`);
    } else {
      logger.warn(`[ImageDownloader] Error al procesar imagen remota (${normalizedKey}):`, errObj?.message || err);
    }
    return null;
  }
}
