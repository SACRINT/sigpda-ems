/**
 * scripts/backfill-planning-quality.ts
 * Backfill manual e idempotente + verificación transaccional del trigger (PR 5.3a · Analytics P0)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Reglas operativas estrictas:
 * - Ejecución ESTRICTAMENTE MANUAL (nunca automático en deploy/build).
 * - `--dry-run` (default): solo lectura, 0 escrituras en Neon.
 * - `--test-trigger`: ejecuta la migración SQL y los 4 casos del trigger dentro de
 *   `BEGIN ... ROLLBACK` vía `pg.Client` (0 cambios persistidos en Neon) y mide latencia
 *   sobre la planeación con `workbooks_json` más grande.
 * - `--apply` exige `--confirm-write` (fail-closed antes de conectar a Neon) y verifica que
 *   las 5 columnas `quality_*` y el trigger `update_plannings_updated_at` existan antes de escribir,
 *   confirmando al final `updatedAtMutatedCount === 0`.
 *
 * Uso:
 *   npx tsx scripts/backfill-planning-quality.ts --dry-run
 *   npx tsx scripts/backfill-planning-quality.ts --test-trigger
 *   npx tsx scripts/backfill-planning-quality.ts --apply --confirm-write [--force] [--limit N]
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from 'pg';
import {
  PLANNING_QUALITY_COLUMNS,
  evaluatePlanningQualitySnapshot,
  ingestPlanningQuality,
  mapDbRowToQualityPlanning,
} from '../src/lib/analytics/pipeline';
import { sql } from '../src/lib/db/client';
import type { QualityMetric } from '../src/types/analytics';

export type BackfillMode = 'dry-run' | 'apply' | 'test-trigger';

export interface BackfillCliOptions {
  mode: BackfillMode;
  confirmWrite: boolean;
  force: boolean;
  limit: number | null;
}

export interface BackfillSchemaStatus {
  presentColumns: string[];
  missingColumns: string[];
  allQualityColumnsPresent: boolean;
  triggerFunctionName: string | null;
  safeUpdatedAtTriggerPresent: boolean;
}

export interface BackfillExecutionReport {
  mode: 'dry-run' | 'apply';
  force: boolean;
  limit: number | null;
  writesToNeon: number;
  schemaStatus: BackfillSchemaStatus;
  totalPlanningsInDb: number;
  processedPlannings: number;
  evaluatedCount: number;
  wouldWriteCount?: number;
  wouldSkipByHashCount?: number;
  updatedCount?: number;
  skippedByHashCount?: number;
  updatedAtMutatedCount?: number;
  scoreStats: { min: number; avg: number; max: number } | null;
  statusDistribution: Record<string, number>;
  indicators: {
    retoSituadoApproved: number;
    tresSaberesApproved: number;
    horasBalanceApproved: number;
  };
  errorCount: number;
  errors: Array<{ planningId: string; message: string }>;
}

export interface BackfillRunnerDeps {
  inspectSchemaStatus: () => Promise<BackfillSchemaStatus>;
  fetchPlanningRows: (allQualityColumnsPresent: boolean) => Promise<Array<Record<string, unknown>>>;
  fetchUpdatedAtByIds: (ids: string[]) => Promise<Array<{ id: string; updated_at: string | Date }>>;
  ingestPlanning: (
    planningId: string,
    options: { force: boolean; skipDomainEvent: boolean }
  ) => Promise<QualityMetric | null>;
}

export interface TriggerVerificationReport {
  mode: 'test-trigger';
  migrationFile: string;
  writesPersistedToNeon: 0;
  largestWorkbookSample: {
    planningId: string;
    workbooksJsonBytes: number;
    originalUpdatedAt: string;
  };
  assertions: {
    qualityOnlyPreservesUpdatedAt: boolean;
    explicitUpdatedAtUpdateWorks: boolean;
    contentUpdateAdvancesUpdatedAt: boolean;
    mixedQualityAndContentAdvancesUpdatedAt: boolean;
  };
  latenciesMs: {
    qualityOnlyOnLargestWorkbook: number;
    explicitUpdatedAtOnLargestWorkbook: number;
    contentOnlyUpdate: number;
    mixedQualityAndContentUpdate: number;
  };
  postRollback: {
    schemaUnchanged: boolean;
    testedRowsUpdatedAtUnchanged: boolean;
    dbUntouchedAfterRollback: boolean;
  };
  allPassed: boolean;
}

export function parseBackfillArgs(argv: string[]): BackfillCliOptions {
  const hasDryRun = argv.includes('--dry-run');
  const hasApply = argv.includes('--apply');
  const hasTestTrigger = argv.includes('--test-trigger');

  const modeFlagsCount = Number(hasDryRun) + Number(hasApply) + Number(hasTestTrigger);
  if (modeFlagsCount > 1) {
    throw new Error(
      'No se puede combinar --dry-run, --apply y --test-trigger en la misma ejecución.'
    );
  }

  const confirmWrite = argv.includes('--confirm-write');
  const force = argv.includes('--force');

  let limit: number | null = null;
  const limitIdx = argv.indexOf('--limit');
  if (limitIdx !== -1) {
    const rawLimit = argv[limitIdx + 1];
    const parsed = Number.parseInt(rawLimit ?? '', 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Valor inválido para --limit: "${rawLimit ?? ''}". Debe ser entero > 0.`);
    }
    limit = parsed;
  }

  const mode: BackfillMode = hasApply
    ? 'apply'
    : hasTestTrigger
      ? 'test-trigger'
      : 'dry-run';

  return {
    mode,
    confirmWrite,
    force,
    limit,
  };
}

export function assertBackfillApplyAuthorized(opts: BackfillCliOptions): void {
  if (opts.mode === 'apply' && !opts.confirmWrite) {
    throw new Error(
      'ABORTADO (fail-closed): --apply requiere explícitamente --confirm-write para escribir en Neon.'
    );
  }
}

export function assertBackfillSchemaReady(status: BackfillSchemaStatus): void {
  if (!status.allQualityColumnsPresent) {
    throw new Error(
      `ABORTADO (fail-closed): faltan columnas en public.plannings (${status.missingColumns.join(', ')}). Aplica primero scripts/migrations/2026-12-pr53a-planning-quality-columns.sql.`
    );
  }
  if (!status.safeUpdatedAtTriggerPresent) {
    throw new Error(
      `ABORTADO (fail-closed): el trigger plannings_updated_at usa "${status.triggerFunctionName ?? 'ninguno'}" en lugar de "update_plannings_updated_at". Aplica primero scripts/migrations/2026-12-pr53a-planning-quality-columns.sql para proteger plannings.updated_at.`
    );
  }
}

function loadEnvFileIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export async function inspectSchemaStatus(): Promise<BackfillSchemaStatus> {
  const db = sql();
  const colRows = await db`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'plannings'
      AND column_name = ANY(${[...PLANNING_QUALITY_COLUMNS]})
  `;
  const presentColumns = colRows.map((r) => String(r.column_name)).sort();
  const presentSet = new Set(presentColumns);
  const missingColumns = PLANNING_QUALITY_COLUMNS.filter((c) => !presentSet.has(c));

  const triggerRows = await db`
    SELECT p.proname AS fn_name, t.tgenabled, t.tgtype
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE n.nspname = 'public'
      AND c.relname = 'plannings'
      AND t.tgname = 'plannings_updated_at'
      AND NOT t.tgisinternal
    LIMIT 1
  `;

  const triggerRow = triggerRows[0] as
    | { fn_name?: unknown; tgenabled?: unknown; tgtype?: unknown }
    | undefined;
  const triggerFunctionName = triggerRow ? String(triggerRow.fn_name) : null;
  const triggerEnabled = triggerRow ? String(triggerRow.tgenabled) !== 'D' : false;
  const tgType = triggerRow ? Number(triggerRow.tgtype) : 0;
  // Bitmask pg_trigger.tgtype: 1 = ROW, 2 = BEFORE, 16 = UPDATE
  const triggerIsBeforeRowUpdate =
    (tgType & 1) !== 0 && (tgType & 2) !== 0 && (tgType & 16) !== 0;
  const safeUpdatedAtTriggerPresent =
    triggerFunctionName === 'update_plannings_updated_at' &&
    triggerEnabled &&
    triggerIsBeforeRowUpdate;

  return {
    presentColumns,
    missingColumns,
    allQualityColumnsPresent: missingColumns.length === 0,
    triggerFunctionName,
    safeUpdatedAtTriggerPresent,
  };
}

function createDefaultRunnerDeps(): BackfillRunnerDeps {
  return {
    inspectSchemaStatus,
    async fetchPlanningRows(allQualityColumnsPresent: boolean) {
      const db = sql();
      const rows = allQualityColumnsPresent
        ? await db`
            SELECT
              id,
              teacher_id,
              uac_name,
              semester,
              component,
              curriculum_name,
              metodologia_activa,
              extracted_data,
              paec_context,
              content_json,
              sequence_json,
              quality_score,
              quality_status,
              quality_content_hash,
              quality_evaluated_at,
              updated_at
            FROM plannings
            ORDER BY created_at ASC
          `
        : await db`
            SELECT
              id,
              teacher_id,
              uac_name,
              semester,
              component,
              curriculum_name,
              metodologia_activa,
              extracted_data,
              paec_context,
              content_json,
              sequence_json,
              updated_at
            FROM plannings
            ORDER BY created_at ASC
          `;
      return rows as Array<Record<string, unknown>>;
    },
    async fetchUpdatedAtByIds(ids: string[]) {
      const db = sql();
      const postRows = await db`
        SELECT id, updated_at
        FROM plannings
        WHERE id = ANY(${ids}::uuid[])
      `;
      return postRows as Array<{ id: string; updated_at: string | Date }>;
    },
    async ingestPlanning(planningId: string, options: { force: boolean; skipDomainEvent: boolean }) {
      return ingestPlanningQuality(planningId, undefined, options);
    },
  };
}

export async function runBackfillPlanningQuality(
  opts: BackfillCliOptions,
  deps: BackfillRunnerDeps = createDefaultRunnerDeps()
): Promise<BackfillExecutionReport> {
  if (opts.mode === 'test-trigger') {
    throw new Error('runBackfillPlanningQuality solo acepta modos dry-run o apply.');
  }

  assertBackfillApplyAuthorized(opts);
  const schemaStatus = await deps.inspectSchemaStatus();

  if (opts.mode === 'apply') {
    assertBackfillSchemaReady(schemaStatus);
  }

  const rows = await deps.fetchPlanningRows(schemaStatus.allQualityColumnsPresent);
  const targetRows = opts.limit ? rows.slice(0, opts.limit) : rows;

  const preUpdatedAtById = new Map<string, string>();
  for (const row of targetRows) {
    preUpdatedAtById.set(String(row.id), new Date(String(row.updated_at)).toISOString());
  }

  const statusDistribution: Record<string, number> = {
    excelente: 0,
    aprobada: 0,
    requiere_ajustes: 0,
    insuficiente: 0,
  };

  let evaluatedCount = 0;
  let wouldWriteCount = 0;
  let wouldSkipByHashCount = 0;
  let updatedCount = 0;
  let skippedByHashCount = 0;
  let retoSituadoApproved = 0;
  let tresSaberesApproved = 0;
  let horasBalanceApproved = 0;
  let minScore = Number.POSITIVE_INFINITY;
  let maxScore = Number.NEGATIVE_INFINITY;
  let sumScore = 0;
  const errors: Array<{ planningId: string; message: string }> = [];

  for (const row of targetRows) {
    const planningId = String(row.id);

    try {
      if (opts.mode === 'dry-run') {
        const planning = mapDbRowToQualityPlanning(row);
        const snapshot = evaluatePlanningQualitySnapshot(planning);
        const persistedHash =
          typeof row.quality_content_hash === 'string' ? row.quality_content_hash : null;
        const hashMatches =
          !opts.force &&
          schemaStatus.allQualityColumnsPresent &&
          persistedHash !== null &&
          persistedHash === snapshot.contentHash &&
          row.quality_score !== null &&
          row.quality_score !== undefined &&
          Boolean(row.quality_status);

        if (hashMatches) {
          wouldSkipByHashCount++;
        } else {
          wouldWriteCount++;
        }

        evaluatedCount++;
        const score = snapshot.metric.score;
        sumScore += score;
        if (score < minScore) minScore = score;
        if (score > maxScore) maxScore = score;
        statusDistribution[snapshot.metric.status] =
          (statusDistribution[snapshot.metric.status] || 0) + 1;
        if (snapshot.metric.retoSituadoOk) retoSituadoApproved++;
        if (snapshot.metric.tresSaberesOk) tresSaberesApproved++;
        if (snapshot.metric.horasOk) horasBalanceApproved++;
      } else {
        const metric = await deps.ingestPlanning(planningId, {
          force: opts.force,
          skipDomainEvent: true,
        });
        if (!metric) {
          errors.push({ planningId, message: 'ingestPlanningQuality retornó null' });
          continue;
        }
        evaluatedCount++;
        if (metric.skipped) {
          skippedByHashCount++;
        } else {
          updatedCount++;
        }
        sumScore += metric.score;
        if (metric.score < minScore) minScore = metric.score;
        if (metric.score > maxScore) maxScore = metric.score;
        statusDistribution[metric.status] = (statusDistribution[metric.status] || 0) + 1;
        if (metric.retoSituadoOk) retoSituadoApproved++;
        if (metric.tresSaberesOk) tresSaberesApproved++;
        if (metric.horasOk) horasBalanceApproved++;
      }
    } catch (err) {
      errors.push({
        planningId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let updatedAtMutatedCount = 0;
  if (opts.mode === 'apply' && targetRows.length > 0) {
    const ids = targetRows.map((r) => String(r.id));
    const postRows = await deps.fetchUpdatedAtByIds(ids);
    for (const postRow of postRows) {
      const id = String(postRow.id);
      const afterIso = new Date(String(postRow.updated_at)).toISOString();
      const beforeIso = preUpdatedAtById.get(id);
      if (beforeIso && beforeIso !== afterIso) {
        updatedAtMutatedCount++;
      }
    }
  }

  return {
    mode: opts.mode,
    force: opts.force,
    limit: opts.limit,
    writesToNeon: opts.mode === 'dry-run' ? 0 : updatedCount,
    schemaStatus,
    totalPlanningsInDb: rows.length,
    processedPlannings: targetRows.length,
    evaluatedCount,
    ...(opts.mode === 'dry-run'
      ? {
          wouldWriteCount,
          wouldSkipByHashCount,
        }
      : {
          updatedCount,
          skippedByHashCount,
          updatedAtMutatedCount,
        }),
    scoreStats:
      evaluatedCount > 0
        ? {
            min: minScore,
            avg: Number((sumScore / evaluatedCount).toFixed(2)),
            max: maxScore,
          }
        : null,
    statusDistribution,
    indicators: {
      retoSituadoApproved,
      tresSaberesApproved,
      horasBalanceApproved,
    },
    errorCount: errors.length,
    errors: errors.slice(0, 10),
  };
}

function stripOuterTransactionStatements(sqlText: string): string {
  return sqlText
    .replace(/^\s*BEGIN\s*;\s*$/gim, '')
    .replace(/^\s*COMMIT\s*;\s*$/gim, '')
    .trim();
}

async function runTransactionalTriggerTest(repoRoot: string): Promise<TriggerVerificationReport> {
  const migrationRelPath = path.join(
    'scripts',
    'migrations',
    '2026-12-pr53a-planning-quality-columns.sql'
  );
  const migrationAbsPath = path.join(repoRoot, migrationRelPath);
  const migrationSql = stripOuterTransactionStatements(fs.readFileSync(migrationAbsPath, 'utf8'));

  const preSchema = await inspectSchemaStatus();

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  let testedIds: string[] = [];
  const preUpdatedAtMap = new Map<string, string>();
  let largestWorkbookSample = {
    planningId: '',
    workbooksJsonBytes: 0,
    originalUpdatedAt: '',
  };
  let qualityOnlyPreservesUpdatedAt = false;
  let explicitUpdatedAtUpdateWorks = false;
  let contentUpdateAdvancesUpdatedAt = false;
  let mixedQualityAndContentAdvancesUpdatedAt = false;
  let qualityOnlyLatencyMs = 0;
  let explicitUpdatedAtLatencyMs = 0;
  let contentOnlyLatencyMs = 0;
  let mixedLatencyMs = 0;

  try {
    await client.query('BEGIN');
    await client.query(migrationSql);

    // Seleccionar 3 planeaciones ordenadas por tamaño real de workbooks_json (mayor primero)
    // Se compara `updated_at::text` (precisión de microsegundos en Postgres, inmune a timezone del driver)
    const sampleRes = await client.query<{
      id: string;
      updated_at_raw: string;
      wb_bytes: string;
    }>(`
      SELECT
        id,
        updated_at::text AS updated_at_raw,
        COALESCE(octet_length(workbooks_json::text), 0)::text AS wb_bytes
      FROM public.plannings
      WHERE updated_at < NOW() - INTERVAL '5 seconds'
      ORDER BY COALESCE(octet_length(workbooks_json::text), 0) DESC, created_at ASC
      LIMIT 3
    `);

    if (sampleRes.rows.length < 3) {
      throw new Error(
        `Se requieren al menos 3 planeaciones con updated_at anterior a NOW()-5s para probar todos los casos del trigger (encontradas: ${sampleRes.rows.length}).`
      );
    }

    const [row1, row2, row3] = sampleRes.rows;
    testedIds = [row1.id, row2.id, row3.id];
    for (const r of sampleRes.rows) {
      preUpdatedAtMap.set(r.id, r.updated_at_raw);
    }

    const row1OrigRaw = preUpdatedAtMap.get(row1.id)!;
    const row2OrigRaw = preUpdatedAtMap.get(row2.id)!;
    const row3OrigRaw = preUpdatedAtMap.get(row3.id)!;

    largestWorkbookSample = {
      planningId: row1.id,
      workbooksJsonBytes: Number(row1.wb_bytes),
      originalUpdatedAt: row1OrigRaw,
    };

    // Caso 1: UPDATE solo de columnas quality_* sobre la fila con workbooks_json más grande → conserva OLD.updated_at
    const t1 = performance.now();
    const res1 = await client.query<{ updated_at_raw: string }>(
      `
      UPDATE public.plannings
      SET
        quality_score = 91,
        quality_status = 'excelente',
        quality_checks = '{"retoSituado":{"score":4}}'::jsonb,
        quality_content_hash = repeat('a', 64),
        quality_evaluated_at = NOW()
      WHERE id = $1::uuid
      RETURNING updated_at::text AS updated_at_raw
      `,
      [row1.id]
    );
    qualityOnlyLatencyMs = Number((performance.now() - t1).toFixed(2));
    const afterCase1Raw = res1.rows[0].updated_at_raw;
    qualityOnlyPreservesUpdatedAt = afterCase1Raw === row1OrigRaw;

    // Caso 2: UPDATE explícito solo de updated_at sobre la misma fila → SÍ avanza updated_at a NOW()
    const t2 = performance.now();
    const res2 = await client.query<{ updated_at_raw: string }>(
      `
      UPDATE public.plannings
      SET updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING updated_at::text AS updated_at_raw
      `,
      [row1.id]
    );
    explicitUpdatedAtLatencyMs = Number((performance.now() - t2).toFixed(2));
    const afterCase2Raw = res2.rows[0].updated_at_raw;
    explicitUpdatedAtUpdateWorks = afterCase2Raw !== row1OrigRaw && afterCase2Raw > row1OrigRaw;

    // Caso 3: UPDATE de contenido (uac_name) sin tocar updated_at → SÍ avanza updated_at a NOW()
    const t3 = performance.now();
    const res3 = await client.query<{ updated_at_raw: string }>(
      `
      UPDATE public.plannings
      SET uac_name = uac_name || ' [trigger-test]'
      WHERE id = $1::uuid
      RETURNING updated_at::text AS updated_at_raw
      `,
      [row2.id]
    );
    contentOnlyLatencyMs = Number((performance.now() - t3).toFixed(2));
    const afterCase3Raw = res3.rows[0].updated_at_raw;
    contentUpdateAdvancesUpdatedAt = afterCase3Raw !== row2OrigRaw && afterCase3Raw > row2OrigRaw;

    // Caso 4: UPDATE mixto (contenido + quality_*) sin pasar updated_at → SÍ avanza updated_at a NOW()
    const t4 = performance.now();
    const res4 = await client.query<{ updated_at_raw: string }>(
      `
      UPDATE public.plannings
      SET
        uac_name = uac_name || ' [mixed-test]',
        quality_score = 88,
        quality_evaluated_at = NOW()
      WHERE id = $1::uuid
      RETURNING updated_at::text AS updated_at_raw
      `,
      [row3.id]
    );
    mixedLatencyMs = Number((performance.now() - t4).toFixed(2));
    const afterCase4Raw = res4.rows[0].updated_at_raw;
    mixedQualityAndContentAdvancesUpdatedAt =
      afterCase4Raw !== row3OrigRaw && afterCase4Raw > row3OrigRaw;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }

  // Verificación fuera de la transacción tras ROLLBACK
  const postSchema = await inspectSchemaStatus();
  const schemaUnchanged =
    JSON.stringify(preSchema.presentColumns) === JSON.stringify(postSchema.presentColumns) &&
    preSchema.triggerFunctionName === postSchema.triggerFunctionName;

  let testedRowsUpdatedAtUnchanged = false;
  if (testedIds.length > 0) {
    const db = sql();
    const verifyRows = await db`
      SELECT id, updated_at::text AS updated_at_raw
      FROM plannings
      WHERE id = ANY(${testedIds}::uuid[])
    `;
    testedRowsUpdatedAtUnchanged =
      verifyRows.length === testedIds.length &&
      verifyRows.every((r) => {
        const id = String(r.id);
        return String(r.updated_at_raw) === preUpdatedAtMap.get(id);
      });
  }

  const dbUntouchedAfterRollback = schemaUnchanged && testedRowsUpdatedAtUnchanged;
  const allPassed =
    qualityOnlyPreservesUpdatedAt &&
    explicitUpdatedAtUpdateWorks &&
    contentUpdateAdvancesUpdatedAt &&
    mixedQualityAndContentAdvancesUpdatedAt &&
    dbUntouchedAfterRollback;

  return {
    mode: 'test-trigger',
    migrationFile: migrationRelPath.replace(/\\/g, '/'),
    writesPersistedToNeon: 0,
    largestWorkbookSample,
    assertions: {
      qualityOnlyPreservesUpdatedAt,
      explicitUpdatedAtUpdateWorks,
      contentUpdateAdvancesUpdatedAt,
      mixedQualityAndContentAdvancesUpdatedAt,
    },
    latenciesMs: {
      qualityOnlyOnLargestWorkbook: qualityOnlyLatencyMs,
      explicitUpdatedAtOnLargestWorkbook: explicitUpdatedAtLatencyMs,
      contentOnlyUpdate: contentOnlyLatencyMs,
      mixedQualityAndContentUpdate: mixedLatencyMs,
    },
    postRollback: {
      schemaUnchanged,
      testedRowsUpdatedAtUnchanged,
      dbUntouchedAfterRollback,
    },
    allPassed,
  };
}

async function main(): Promise<void> {
  const opts = parseBackfillArgs(process.argv.slice(2));
  assertBackfillApplyAuthorized(opts);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  loadEnvFileIfPresent(path.join(repoRoot, '.env.local'));
  loadEnvFileIfPresent(path.join(repoRoot, '.env'));

  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL no está configurada en el entorno ni en .env.local.');
  }

  if (opts.mode === 'test-trigger') {
    const triggerReport = await runTransactionalTriggerTest(repoRoot);
    console.log(JSON.stringify(triggerReport, null, 2));
    if (!triggerReport.allPassed) {
      process.exitCode = 1;
    }
    return;
  }

  const report = await runBackfillPlanningQuality(opts);
  console.log(JSON.stringify(report, null, 2));

  if (report.errorCount > 0 || (report.mode === 'apply' && (report.updatedAtMutatedCount ?? 0) > 0)) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
