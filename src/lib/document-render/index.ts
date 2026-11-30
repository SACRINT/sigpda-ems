/**
 * DocumentRenderPort — API pública.
 * Un modelo normalizado → DOCX / código Typst / PDF (Typst), con arnés de paridad y despliegue progresivo.
 */

export * from './document-model';
export * from './fingerprint';
export * from './types';
export * from './registry';
export * from './parity';
export * from './rollout';
export { DocxRenderAdapter, buildDocxDocument } from './adapters/docx-adapter';
export {
  TypstSourceRenderAdapter,
  modelToTypstSource,
  typstStringLiteral,
  typstInline,
} from './adapters/typst-source-adapter';
export { TypstPdfRenderAdapter } from './adapters/typst-pdf-adapter';
export {
  PAEC_CONTENT_GUARDS,
  PaecModelNotNormalizedError,
  type PaecBuildOptions,
} from './mappers/paec-shared';
export {
  buildPaecCurricularCoreModel,
  type PaecCurricularCoreOptions,
} from './mappers/paec-curricular-core';
export { buildPaecFullDocumentModel } from './mappers/paec-full';
export {
  buildPmcDocumentModel,
  PmcModelValidationError,
  PMC_CONTENT_GUARDS,
  type PmcBuildOptions,
} from './mappers/pmc-document';
export {
  buildPipsDocumentModel,
  PIPS_CONTENT_GUARDS,
  type PipsBuildOptions,
} from './mappers/pips-document';
