/**
 * typst-pdf-adapter.ts — Compila el código fuente Typst del modelo a PDF con el binario oficial.
 * Determinista: SOURCE_DATE_EPOCH fijo (default 0), mismo hash para el mismo modelo.
 *
 * Nota de despliegue: hoy compila con el binario local (`compileTypstSource`). El worker remoto de
 * Fly Machines sigue limitado a `StudentChapter`; despachar fuentes genéricas al worker queda como
 * trabajo posterior (requiere nuevo endpoint) y no forma parte de este adaptador.
 */

import { compileTypstSource } from '@/lib/editorial/typst-compiler';
import { assertValidDocumentModel, type ContentGuard, type DocumentModel } from '../document-model';
import { computeModelFingerprint } from '../fingerprint';
import type { DocumentRenderPort, RenderOptions, RenderResult } from '../types';
import { modelToTypstSource } from './typst-source-adapter';

export class TypstPdfRenderAdapter implements DocumentRenderPort {
  readonly target = 'pdf-typst' as const;

  constructor(private readonly guards: ContentGuard[] = []) {}

  async render(model: DocumentModel, options: RenderOptions = {}): Promise<RenderResult> {
    assertValidDocumentModel(model, this.guards);
    const source = modelToTypstSource(model);
    const compiled = await compileTypstSource(source, undefined, {
      binaryPath: options.typstBinaryPath,
      sourceDateEpoch: options.sourceDateEpoch ?? 0,
    });
    return {
      target: 'pdf-typst',
      mimeType: 'application/pdf',
      extension: 'pdf',
      buffer: compiled.pdfBuffer,
      sha256: compiled.sha256,
      pageCount: compiled.pageCount,
      durationMs: compiled.durationMs,
      engine: compiled.binaryVersion,
      fingerprint: computeModelFingerprint(model),
    };
  }
}
