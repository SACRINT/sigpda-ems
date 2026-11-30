/**
 * types.ts — Contrato del DocumentRenderPort (puerto + resultado de render).
 */

import type { DocumentModel } from './document-model';
import type { DocumentFingerprint } from './fingerprint';

export type RenderTarget = 'docx' | 'typst-source' | 'pdf-typst';

export interface RenderOptions {
  /** Fija SOURCE_DATE_EPOCH para PDFs deterministas (default 0). */
  sourceDateEpoch?: number | string;
  /** Ruta explícita al binario de Typst (si no, se resuelve automáticamente). */
  typstBinaryPath?: string;
}

export interface RenderResult {
  target: RenderTarget;
  mimeType: string;
  extension: 'docx' | 'typ' | 'pdf';
  buffer: Buffer;
  sha256: string;
  /** Solo para `pdf-typst`. */
  pageCount?: number;
  durationMs: number;
  /** Identificador legible del motor (`docx`, `typst@0.15.1`, ...). */
  engine: string;
  /** Solo para `pdf-typst`: indica si compiló en el worker remoto o localmente. */
  executionSource?: 'remote_worker' | 'local_fallback';
  fingerprint: DocumentFingerprint;
}

export interface DocumentRenderPort {
  readonly target: RenderTarget;
  render(model: DocumentModel, options?: RenderOptions): Promise<RenderResult>;
}
