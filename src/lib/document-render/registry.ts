/**
 * registry.ts — Fábrica y fachada del DocumentRenderPort.
 */

import type { ContentGuard, DocumentModel } from './document-model';
import { DocxRenderAdapter } from './adapters/docx-adapter';
import { TypstPdfRenderAdapter } from './adapters/typst-pdf-adapter';
import { TypstSourceRenderAdapter } from './adapters/typst-source-adapter';
import type { DocumentRenderPort, RenderOptions, RenderResult, RenderTarget } from './types';

export function createDocumentRenderer(target: RenderTarget, guards: ContentGuard[] = []): DocumentRenderPort {
  switch (target) {
    case 'docx':
      return new DocxRenderAdapter(guards);
    case 'typst-source':
      return new TypstSourceRenderAdapter(guards);
    case 'pdf-typst':
      return new TypstPdfRenderAdapter(guards);
    default: {
      const exhaustive: never = target;
      throw new Error(`Destino de render no soportado: ${String(exhaustive)}`);
    }
  }
}

/** Valida el modelo (estructura + guardias de contenido) y lo renderiza al destino indicado. */
export async function renderDocument(
  model: DocumentModel,
  target: RenderTarget,
  options: RenderOptions & { guards?: ContentGuard[] } = {}
): Promise<RenderResult> {
  const { guards, ...renderOptions } = options;
  return createDocumentRenderer(target, guards ?? []).render(model, renderOptions);
}
