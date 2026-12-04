/**
 * workbook-entry.ts — Helper puro SSoT para versionado de `workbooks_json -> block_N`
 * Separado de `@/lib/db/workbooks` para evitar colisiones con mocks de tests.
 */

import { sanitizeWorkbookResourceUrls } from '@/lib/resources/workbook-sanitizer';
import { logger } from '@/lib/logger';
import type { ActiveWorkTextbook } from '@/types/work-textbook';

export interface BlockWorkbookHistoryEntry {
  version: number;
  lastJobId?: string | null;
  history?: unknown[];
  current?: ActiveWorkTextbook;
}

export interface NextBlockWorkbookEntryResult {
  alreadyPersistedForJob: boolean;
  blockKey: string;
  expectedVersion: number;
  newVersion: number;
  cleanWorkbook: ActiveWorkTextbook;
  blockEntry: BlockWorkbookHistoryEntry;
}

export function prepareNextBlockWorkbookEntry(
  currentWorkbooks: Record<string, Partial<BlockWorkbookHistoryEntry>> | null | undefined,
  blockIndex: number,
  workbook: ActiveWorkTextbook,
  jobId?: string
): NextBlockWorkbookEntryResult {
  const { sanitized: cleanWorkbook, replacedCount } = sanitizeWorkbookResourceUrls(workbook);
  if (replacedCount > 0) {
    logger.warn(
      `[saveBlockWorkbook] Write-gate sanea ${replacedCount} URLs de búsqueda genérica en workbook b${blockIndex}`
    );
  }

  const blockKey = `block_${blockIndex}`;
  const workbooksMap = currentWorkbooks || {};
  const existingBlockData = workbooksMap[blockKey] || { version: 0, history: [] };

  if (jobId && existingBlockData.lastJobId === jobId && existingBlockData.current) {
    return {
      alreadyPersistedForJob: true,
      blockKey,
      expectedVersion: existingBlockData.version || 0,
      newVersion: existingBlockData.version || 1,
      cleanWorkbook: existingBlockData.current,
      blockEntry: {
        version: existingBlockData.version || 1,
        lastJobId: existingBlockData.lastJobId || null,
        current: existingBlockData.current,
        history: existingBlockData.history || [],
      },
    };
  }

  const expectedVersion = existingBlockData.version || 0;
  const newVersion = expectedVersion + 1;
  workbook.version = newVersion;
  cleanWorkbook.version = newVersion;

  const historyItem = existingBlockData.current
    ? {
        version: existingBlockData.version,
        jobId: existingBlockData.lastJobId || null,
        generatedAt: existingBlockData.current.generatedAt,
        totalPages: existingBlockData.current.totalPages,
        totalWords: existingBlockData.current.totalWords,
        qualityScore: existingBlockData.current.qualityScore,
        qualityWarning: existingBlockData.current.qualityWarning,
      }
    : null;

  const updatedHistory = [...(existingBlockData.history || [])];
  if (historyItem) {
    updatedHistory.push(historyItem);
  }

  return {
    alreadyPersistedForJob: false,
    blockKey,
    expectedVersion,
    newVersion,
    cleanWorkbook,
    blockEntry: {
      version: newVersion,
      lastJobId: jobId || null,
      current: cleanWorkbook,
      history: updatedHistory,
    },
  };
}
