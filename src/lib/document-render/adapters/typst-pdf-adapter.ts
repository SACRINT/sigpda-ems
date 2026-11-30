/**
 * typst-pdf-adapter.ts — Compila el código fuente Typst del modelo a PDF mediante Typst.
 * Determinista: SOURCE_DATE_EPOCH fijo (default 0), mismo hash para el mismo modelo.
 *
 * Ejecución: despacha al worker editorial remoto (`POST /compile-source`) cuando `EDITORIAL_WORKER_URL`
 * está configurado, o compila localmente con `compileTypstSource` si el binario `typst` existe.
 */

import { dispatchTypstSourceToWorker } from '@/lib/editorial/worker-client';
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
    const compiled = await dispatchTypstSourceToWorker(source, {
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
      executionSource: compiled.source,
      fingerprint: computeModelFingerprint(model),
    };
  }
}
