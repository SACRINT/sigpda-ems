/**
 * rollout.ts — Control de despliegue progresivo (Opt-in / Feature Flag / Fallback seguro)
 * para rutas HTTP de exportación DOCX/PDF sobre `DocumentRenderPort`.
 *
 * Contratos garantizados:
 *  - Por defecto devuelve `'legacy'`, preservando intactos los generadores actuales y sus golden baselines.
 *  - `?engine=unified` (o `UNIFIED_DOC_ENGINE_ENABLED=true`): usa `DocumentRenderPort` en DOCX/PDF.
 *  - Si en un entorno serverless no existe binario `typst`, `?engine=unified` degrada limpiamente al
 *    generador legado con cabecera `X-Render-Engine: legacy-fallback` (mientras `?engine=unified-strict`
 *    responde HTTP 503 explícito y `?engine=typst-source` devuelve el fuente `.typ` determinista).
 */

import { NextResponse } from 'next/server';
import { isTypstAvailable } from '@/lib/editorial/typst-compiler';
import { logger } from '@/lib/logger';
import {
  DocumentModelValidationError,
  type ContentGuard,
  type DocumentModel,
} from './document-model';
import { createDocumentRenderer } from './registry';

export type RequestedDocumentEngine = 'legacy' | 'unified' | 'unified-strict' | 'typst-source';

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on', 'enabled']);

export function resolveRequestedDocumentEngine(
  request: Request | { url?: string; nextUrl?: URL },
  env: Record<string, string | undefined> = process.env
): RequestedDocumentEngine {
  let param: string | null = null;
  if ('nextUrl' in request && request.nextUrl instanceof URL) {
    param = request.nextUrl.searchParams.get('engine');
  } else if (request.url) {
    try {
      param = new URL(request.url).searchParams.get('engine');
    } catch {
      param = null;
    }
  }

  const normalized = (param ?? '').trim().toLowerCase();
  if (normalized === 'legacy') return 'legacy';
  if (normalized === 'unified-strict') return 'unified-strict';
  if (normalized === 'typst-source') return 'typst-source';
  if (normalized === 'unified') return 'unified';

  const flag = (env.UNIFIED_DOC_ENGINE_ENABLED ?? '').trim().toLowerCase();
  return TRUTHY_ENV.has(flag) ? 'unified' : 'legacy';
}

export interface ServeUnifiedExportParams {
  engine: RequestedDocumentEngine;
  format: 'docx' | 'pdf';
  filenameBase: string;
  /** Cuando true, usa `encodeURIComponent` en `Content-Disposition` (paridad con rutas PDF). */
  encodeFilename?: boolean;
  buildModel: () => DocumentModel;
  guards?: ContentGuard[];
  legacyRender: () => Promise<Buffer>;
  extraHeaders?: Record<string, string>;
}

function buildDisposition(filename: string, encodeFilename: boolean): string {
  return encodeFilename
    ? `attachment; filename="${encodeURIComponent(filename)}"`
    : `attachment; filename="${filename}"`;
}

export async function serveUnifiedExportResponse(params: ServeUnifiedExportParams): Promise<NextResponse> {
  const {
    engine,
    format,
    filenameBase,
    encodeFilename = format === 'pdf',
    buildModel,
    guards = [],
    legacyRender,
    extraHeaders = {},
  } = params;

  const ext = format === 'docx' ? 'docx' : 'pdf';
  const legacyContentType =
    format === 'docx'
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf';

  if (engine === 'legacy') {
    const buffer = await legacyRender();
    const uint8 = new Uint8Array(buffer);
    return new NextResponse(uint8, {
      status: 200,
      headers: {
        'Content-Type': legacyContentType,
        'Content-Disposition': buildDisposition(`${filenameBase}.${ext}`, encodeFilename),
        'Content-Length': String(uint8.byteLength),
        'X-Render-Engine': 'legacy',
        ...extraHeaders,
      },
    });
  }

  try {
    if (engine === 'typst-source') {
      const model = buildModel();
      const res = await createDocumentRenderer('typst-source', guards).render(model);
      const uint8 = new Uint8Array(res.buffer);
      return new NextResponse(uint8, {
        status: 200,
        headers: {
          'Content-Type': res.mimeType,
          'Content-Disposition': buildDisposition(`${filenameBase}.typ`, encodeFilename),
          'Content-Length': String(uint8.byteLength),
          'X-Render-Engine': 'unified-typst-source',
          'X-Document-Fingerprint': res.fingerprint.textSha256,
          'X-Artifact-Sha256': res.sha256,
          ...extraHeaders,
        },
      });
    }

    if (format === 'docx') {
      const model = buildModel();
      const res = await createDocumentRenderer('docx', guards).render(model);
      const uint8 = new Uint8Array(res.buffer);
      return new NextResponse(uint8, {
        status: 200,
        headers: {
          'Content-Type': res.mimeType,
          'Content-Disposition': buildDisposition(`${filenameBase}.docx`, encodeFilename),
          'Content-Length': String(uint8.byteLength),
          'X-Render-Engine': 'unified-docx',
          'X-Document-Fingerprint': res.fingerprint.textSha256,
          'X-Artifact-Sha256': res.sha256,
          ...extraHeaders,
        },
      });
    }

    const typstAvailable = await isTypstAvailable();
    if (!typstAvailable) {
      if (engine === 'unified-strict') {
        return NextResponse.json(
          {
            error: 'El compilador Typst no está disponible en este entorno de ejecución.',
            code: 'TYPST_BINARY_UNAVAILABLE',
          },
          {
            status: 503,
            headers: {
              'X-Render-Engine': 'unified-unavailable',
              ...extraHeaders,
            },
          }
        );
      }

      logger.warn('[DocumentRenderPort] Binario Typst no disponible; usando fallback legado jsPDF.');
      const fallbackBuffer = await legacyRender();
      const uint8 = new Uint8Array(fallbackBuffer);
      return new NextResponse(uint8, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': buildDisposition(`${filenameBase}.pdf`, encodeFilename),
          'Content-Length': String(uint8.byteLength),
          'X-Render-Engine': 'legacy-fallback',
          'X-Render-Fallback-Reason': 'typst-unavailable',
          ...extraHeaders,
        },
      });
    }

    const model = buildModel();
    const res = await createDocumentRenderer('pdf-typst', guards).render(model);
    const uint8 = new Uint8Array(res.buffer);
    return new NextResponse(uint8, {
      status: 200,
      headers: {
        'Content-Type': res.mimeType,
        'Content-Disposition': buildDisposition(`${filenameBase}.pdf`, encodeFilename),
        'Content-Length': String(uint8.byteLength),
        'X-Render-Engine': 'unified-typst',
        'X-Document-Fingerprint': res.fingerprint.textSha256,
        'X-Artifact-Sha256': res.sha256,
        ...(typeof res.pageCount === 'number' ? { 'X-Render-Pages': String(res.pageCount) } : {}),
        ...extraHeaders,
      },
    });
  } catch (error) {
    if (error instanceof DocumentModelValidationError) {
      return NextResponse.json(
        {
          error: error.message,
          code: 'DOCUMENT_MODEL_VALIDATION_FAILED',
          issues: error.issues,
        },
        { status: 422 }
      );
    }
    throw error;
  }
}
