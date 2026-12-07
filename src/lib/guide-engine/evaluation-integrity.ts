/**
 * evaluation-integrity.ts — Primitivas puras de integridad y hash SSoT (PR 5.1)
 * Módulo neutral sin dependencias hacia `material-review` o `session-micro-instrument-builder`
 * para evitar ciclos de importación.
 */

import { createHash } from 'crypto';
import { hasIncompletePlaceholder } from './quality/no-generic-content';

export const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\bundefined\b/i,
  /\[completar[^\]]*\]/i,
  /\$\{[^}]*\}/,
  /modelo\s+por\s+construir/i,
  /por\s+completar\s+en\s+el\s+libro/i,
];

/**
 * Detecta marcadores incompletos o placeholders en texto generado/persistido.
 */
export function findPlaceholderToken(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[0];
  }
  if (hasIncompletePlaceholder(text)) {
    const ellipsisMatch = text.match(/\[\s*\.\.\.\s*\]/);
    return ellipsisMatch ? ellipsisMatch[0] : '[placeholder]';
  }
  return null;
}

/**
 * SHA-256 normalizado (LF) en UTF-8.
 */
export function sha256Utf8(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/**
 * Calcula un hash determinista (independiente del orden UUID/timestamp de SQL)
 * del conjunto de documentos evaluativos a persistir en `planning_extras`.
 */
export function computeEvaluationExtrasHash(
  docs: ReadonlyArray<{ extraType: string; title: string; contentText: string }>
): string {
  const canonicalPayload = docs
    .map((doc) => ({
      extraType: doc.extraType.trim(),
      title: doc.title.trim(),
      contentHash: sha256Utf8(doc.contentText),
    }))
    .sort((a, b) =>
      `${a.extraType}::${a.title}::${a.contentHash}`.localeCompare(
        `${b.extraType}::${b.title}::${b.contentHash}`
      )
    );
  return sha256Utf8(JSON.stringify(canonicalPayload));
}
