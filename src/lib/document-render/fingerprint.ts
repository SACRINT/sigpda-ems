/**
 * fingerprint.ts — Huella estructural y de contenido de un DocumentModel.
 * Sirve como contrato de paridad: cualquier formato renderizado debe contener el mismo contenido.
 */

import * as crypto from 'crypto';
import { iterateModelText, type DocumentModel } from './document-model';

export interface DocumentFingerprintTable {
  id: string;
  columns: number;
  rows: number;
}

export interface DocumentFingerprint {
  sectionCount: number;
  tableCount: number;
  tables: DocumentFingerprintTable[];
  wordCount: number;
  /** SHA-256 del texto normalizado del modelo (orden de lectura). */
  textSha256: string;
}

/**
 * Normaliza para comparación entre formatos: minúsculas, NFKD sin diacríticos/ligaduras,
 * solo alfanuméricos. Debe aplicarse IDÉNTICO al texto del modelo y al texto extraído.
 */
export function normalizeForParity(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Palabras significativas (>= 3 caracteres) normalizadas. */
export function parityWords(text: string): string[] {
  return normalizeForParity(text)
    .split(' ')
    .filter((w) => w.length >= 3);
}

export function collectModelWords(model: DocumentModel): string[] {
  const words: string[] = [];
  for (const { text } of iterateModelText(model)) {
    words.push(...parityWords(text));
  }
  return words;
}

export function computeModelFingerprint(model: DocumentModel): DocumentFingerprint {
  const tables: DocumentFingerprintTable[] = [];
  for (const section of model.sections) {
    for (const block of section.blocks) {
      if (block.type === 'table') {
        tables.push({ id: block.id, columns: block.columns.length, rows: block.rows.length });
      }
    }
  }
  const normalizedText: string[] = [];
  for (const { text } of iterateModelText(model)) {
    normalizedText.push(normalizeForParity(text));
  }
  return {
    sectionCount: model.sections.length,
    tableCount: tables.length,
    tables,
    wordCount: collectModelWords(model).length,
    textSha256: crypto.createHash('sha256').update(normalizedText.join('\n'), 'utf8').digest('hex'),
  };
}
