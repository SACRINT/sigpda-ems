/**
 * route.ts — Download Proxy para el Motor Editorial
 * SIGPDA-EMS · Motor Editorial de Alta Gama
 *
 * Ruta: GET /api/pdf/libro-editorial/[id]/download
 *
 * Motivo: en desarrollo local (sin BLOB_READ_WRITE_TOKEN) el PDF se persiste en
 * un directorio temporal y `pdf_storage_path` queda como `local://<archivo>`.
 * Ese esquema lo entiende la app pero NO el navegador (abre una pestaña en
 * blanco). Esta ruta resuelve el `local://` leyendo el archivo y devolviéndolo
 * como descarga; para rutas remotas (Vercel Blob) solo redirige.
 */

import { NextRequest, NextResponse } from 'next/server';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getPlanningById } from '@/lib/db';
import { featureFlags } from '@/lib/platform/feature-flags';
import {
  getDownloadableEditorialBookForPlanning,
  getEditorialBookByPlanningAndHash,
  getEditorialBookById,
} from '@/lib/editorial/editorial-db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

type RouteCtx = { params: Promise<{ id: string }> };

const LOCAL_BLOB_DIR = path.resolve(os.tmpdir(), 'sigpda_editorial_blobs');

export async function GET(request: NextRequest, { params }: RouteCtx) {
  try {
    if (!featureFlags.isEnabled('EDITORIAL_PUBLISHER_ENGINE')) {
      return NextResponse.json(
        { error: 'El Motor Editorial se encuentra inactivo.', code: 'FEATURE_DISABLED' },
        { status: 403 },
      );
    }

    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) {
      return authGuard.response;
    }
    const { principal } = authGuard;

    const rateLimited = await enforceRateLimit(request, 'pdf_export', {
      userIdentifier: principal.id,
    });
    if (rateLimited) return rateLimited;

    const { id: planningId } = await params;

    // A1: Verificar propiedad de la planeación ANTES de consultar editorial_books (sin oracle)
    const planning = await getPlanningById(planningId);
    const isOwner = planning?.teacher_id === principal.id;
    if (!planning) {
      return NextResponse.json({ error: 'Planeación no encontrada', code: 'NOT_FOUND' }, { status: 404 });
    }
    if (!isOwner && !principal.isAdmin) {
      return NextResponse.json({ error: 'No autorizado para descargar este libro', code: 'FORBIDDEN' }, { status: 403 });
    }

    const url = new URL(request.url);
    const contentHash = url.searchParams.get('contentHash');
    const bookId = url.searchParams.get('bookId');

    let book = null;
    if (bookId) {
      book = await getEditorialBookById(bookId);
      if (book && book.planning_id !== planningId) {
        return NextResponse.json(
          { error: 'No autorizado para descargar este libro', code: 'FORBIDDEN' },
          { status: 403 },
        );
      }
    } else if (contentHash) {
      book = await getEditorialBookByPlanningAndHash(planningId, contentHash);
    } else {
      // Sin filtro explícito: copia descargable del contenido vigente (prioriza Vercel Blob
      // sobre `local://` huérfanos ilegibles desde esta instancia).
      book = await getDownloadableEditorialBookForPlanning(planningId);
    }

    if (!book || book.status !== 'completed' || !book.pdf_storage_path) {
      return NextResponse.json(
        { error: 'No se encontró un libro editorial descargable para esta planeación', code: 'NOT_FOUND' },
        { status: 404 },
      );
    }

    // El nombre visible en la descarga deriva del path persistido (UAC + bloque).
    const filename = path.basename(book.pdf_storage_path);

    // 1. Fallback local (desarrollo/CI): servir el archivo desde el disco validando contención.
    if (book.pdf_storage_path.startsWith('local://')) {
      const localFile = path.resolve(LOCAL_BLOB_DIR, filename);
      if (!localFile.startsWith(LOCAL_BLOB_DIR + path.sep)) {
        return NextResponse.json({ error: 'Ruta de archivo inválida', code: 'INVALID_PATH' }, { status: 400 });
      }
      try {
        const buffer = await fs.promises.readFile(localFile);
        return new NextResponse(new Uint8Array(buffer), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
            'Content-Length': String(buffer.length),
            'Cache-Control': 'no-store',
          },
        });
      } catch (readErr) {
        logger.warn('[api/pdf/libro-editorial/download] Archivo local no encontrado:', {
          planningId,
          localFile,
          error: readErr instanceof Error ? readErr.message : String(readErr),
        });
        return NextResponse.json(
          { error: 'El PDF local ya no está disponible. Vuelve a exportar el libro.', code: 'LOCAL_FILE_MISSING' },
          { status: 404 },
        );
      }
    }

    // 2. Almacenamiento remoto (Vercel Blob): validar protocolo HTTPS antes de redirigir.
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(book.pdf_storage_path);
    } catch {
      return NextResponse.json({ error: 'Enlace de descarga inválido', code: 'INVALID_STORAGE_URL' }, { status: 400 });
    }
    if (parsedTarget.protocol !== 'https:') {
      return NextResponse.json({ error: 'Enlace de descarga no seguro', code: 'INVALID_STORAGE_URL' }, { status: 400 });
    }

    return NextResponse.redirect(parsedTarget.toString(), 302);
  } catch (error) {
    logger.error('[api/pdf/libro-editorial/download] Error:', { error });
    return NextResponse.json({ success: false, error: 'Error descargando el libro editorial' }, { status: 500 });
  }
}
