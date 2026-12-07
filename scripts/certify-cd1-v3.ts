#!/usr/bin/env node
/**
 * certify-cd1-v3.ts — Orquestador de Preparación, Backup/Rollback y Certificación CD1 v3 (PR 4.7.4)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Modos:
 *   --backup               100 % SOLO LECTURA sobre Neon: toma snapshot íntegro de CD1 y tablas satélite
 *                          (plannings, planning_extras, editorial_books, generation_jobs) en disco
 *                          fuera del repositorio y genera script SQL transaccional de rollback de planeación
 *                          (cubre plannings + planning_extras).
 *   --dry-run              100 % SOLO LECTURA sobre Neon (0 escrituras, 0 llamadas a juez IA):
 *                          valida preflight fail-closed (matchesExpected3x54, templateMatches,
 *                          QUALITY_GATE_V3_ENABLED, geminiKeyPoolSize > 0, droppedSessions === 0).
 *                          Aborta con exit code 2 si cualquier gate falla.
 *   --apply --confirm-write
 *                          Regenera secuencialmente los 3 bloques (0, 1, 2) / 54 sesiones de CD1
 *                          mediante `generateBlockWorkTextbook` + `judgeWorkbookSemanticQuality(mode='all', failClosed=true)`
 *                          + `saveBlockWorkbook`, sin ejecutar `cascadeBlockMaterials` ni crear jobs/editorial_books.
 *                          Write-set exacto en CD1:
 *                            - `plannings.workbooks_json` (bloques 0, 1, 2)
 *                            - `plannings.workbook_progress` (progreso de orquestación)
 *                            - `plannings.updated_at`
 *                          Efectos operacionales/caché NO revertidos por el rollback SQL:
 *                            - `api_keys` (`usage_count`, `last_used_at`, `error_count`, `last_error_at` por rotación LLM)
 *                            - `educational_canonical_seeds` (upsert best-effort si score >= 80 en saveCanonicalSeed)
 *                          Antes de escribir ejecuta backup previo + todos los gates fail-closed del dry-run.
 *   --test-rollback        Ejecuta el script SQL de rollback generado dentro de BEGIN ... ROLLBACK sobre Neon
 *                          para verificar restauración semántica en DB sin persistir cambios (0 mutaciones netas).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import { Client } from 'pg';
import { featureFlags } from '../src/lib/platform/feature-flags';
import { resolveCurricularBlocks } from '../src/lib/curricular-blocks';
import { extractCurriculumContext } from '../src/lib/guide-engine/curriculum-context-agent';
import { buildBlockBlueprint } from '../src/lib/guide-engine/blueprint-architect-agent';
import {
  computeContentBudget,
  resolveMissionBudgetsForBlueprint,
  resolveWeeklyHours,
} from '../src/lib/guide-engine/content-budget';
import { resolveSchoolIdentity } from '../src/lib/school-identity';
import { composeStudentSessionsFromWorkbooks } from '../src/lib/editorial/compose-student-sessions';
import {
  isWorkbookFullyV3,
  resolveWorkbookContractVersion,
} from '../src/lib/editorial/student-content-model';
import { resolveEditorialTemplateVersion } from '../src/lib/editorial/template-version';
import { fetchEditorialWorkerTemplateVersion } from '../src/lib/editorial/worker-client';
import { getActiveKeyPoolSize } from '../src/lib/ai-provider';
import { generateBlockWorkTextbook } from '../src/lib/guide-engine/block-guide-orchestrator';
import { saveBlockWorkbook } from '../src/lib/db';
import {
  judgeWorkbookSemanticQuality,
  type FailedSessionJudgeDetail,
} from '../src/lib/guide-engine/quality/semantic-quality-judge';
import {
  IncompleteSessionPlansError,
  type WriterOutput,
} from '../src/lib/guide-engine/writers/writer-contract';
import {
  RepairBudgetExhaustedError,
  SessionDensityDeficiencyError,
} from '../src/lib/guide-engine/writers/session-shard';
import { GenericContentError } from '../src/lib/guide-engine/quality/no-generic-content';
import { isTransientCapacityError } from '../src/lib/guide-engine/writer-scheduler';
import type { ActiveWorkTextbook, SessionPlan } from '../src/types/work-textbook';

const TARGET_CD1_ID = '72c2df6d-0d4b-4acc-b829-a8fe03418aa9';
const ROOT = path.resolve(process.cwd());
const DEFAULT_BACKUP_DIR = path.join(os.tmpdir(), 'sigpda-pr-4.7.4-backups');

function loadEnvLocal(): void {
  const envPath = path.join(ROOT, '.env.local');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvLocal();

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toHexSqlDecode(value: unknown): string {
  const hex = Buffer.from(JSON.stringify(value ?? null), 'utf8').toString('hex');
  return `convert_from(decode('${hex}', 'hex'), 'UTF8')::jsonb`;
}

function sqlLiteralText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  const hex = Buffer.from(String(value), 'utf8').toString('hex');
  return `convert_from(decode('${hex}', 'hex'), 'UTF8')`;
}

function assertSafeOutDir(outDir: string): void {
  const resolvedOut = path.resolve(outDir);
  const rel = path.relative(ROOT, resolvedOut);
  const insideRepo = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (insideRepo) {
    throw new Error(
      `--out-dir debe estar fuera del repositorio Git para no ensuciar commits (recibido: ${resolvedOut})`,
    );
  }
}

interface PreflightGates {
  matchesExpected3x54: boolean;
  templateMatches: boolean;
  qualityGateV3Enabled: boolean;
  geminiKeyPoolSizePositive: boolean;
  droppedSessionsZero: boolean;
}

function evaluateFailClosedGates(gates: PreflightGates): { passed: boolean; failed: string[] } {
  const failed: string[] = [];
  if (!gates.matchesExpected3x54) failed.push('matchesExpected3x54 !== true');
  if (!gates.templateMatches) failed.push('templateMatches !== true');
  if (!gates.qualityGateV3Enabled) failed.push('QUALITY_GATE_V3_ENABLED !== true');
  if (!gates.geminiKeyPoolSizePositive) failed.push('geminiKeyPoolSize <= 0');
  if (!gates.droppedSessionsZero) failed.push('droppedSessions !== 0');
  return { passed: failed.length === 0, failed };
}

async function inspectTargetState(planningId: string) {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL no definida en entorno ni .env.local');
  }
  const sql = neon(process.env.DATABASE_URL);

  const planningRows = await sql`
    SELECT id, teacher_id, uac_name, semester, component, curriculum_name,
           paec_context, extracted_data, content_json, sequence_json,
           evaluation_json, workbooks_json, workbook_progress,
           status, metodologia_activa, created_at, updated_at,
           encode(sha256(convert_to(workbooks_json::text, 'UTF8')), 'hex') AS pg_workbooks_text_sha256
    FROM plannings
    WHERE id = ${planningId}::uuid
  `;
  if (planningRows.length !== 1) {
    throw new Error(`No se encontró CD1 con id=${planningId} (rows=${planningRows.length})`);
  }

  const row = planningRows[0] as Record<string, unknown>;
  const pgWorkbooksTextSha256 = String(row.pg_workbooks_text_sha256 || '');
  const rawPlanning = { ...row };
  delete rawPlanning.pg_workbooks_text_sha256;

  const teacherRows = await sql`
    SELECT id, name, school_name, cct, municipality, subsystem
    FROM teachers
    WHERE id = ${String(rawPlanning.teacher_id)}::uuid
  `;
  const teacher = (teacherRows[0] ?? null) as Record<string, unknown> | null;

  const extrasRows = await sql`
    SELECT *
    FROM planning_extras
    WHERE planning_id = ${planningId}::uuid
    ORDER BY created_at ASC, id ASC
  `;

  const editorialBooksRows = await sql`
    SELECT *
    FROM editorial_books
    WHERE planning_id = ${planningId}::uuid
    ORDER BY created_at DESC
  `;

  const jobsRows = await sql`
    SELECT *
    FROM generation_jobs
    WHERE planning_id = ${planningId}::uuid
    ORDER BY created_at DESC
  `;

  const wbMap = (rawPlanning.workbooks_json ?? {}) as Record<
    string,
    { current?: Record<string, unknown>; history?: unknown[] } | undefined
  >;
  const blockKeys = Object.keys(wbMap)
    .filter((k) => /^block_\d+$/.test(k))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));

  const blocksSummary = blockKeys.map((k) => {
    const cur = wbMap[k]?.current as Record<string, unknown> | undefined;
    const hist = Array.isArray(wbMap[k]?.history) ? wbMap[k]!.history! : [];
    const missions = Array.isArray(cur?.missions) ? (cur!.missions as Array<Record<string, unknown>>) : [];
    const sessionPlans = missions.flatMap((m) =>
      Array.isArray(m?.sessionPlans) ? (m.sessionPlans as Array<Record<string, unknown>>) : [],
    );
    return {
      blockKey: k,
      workbookId: cur?.id ?? null,
      version: cur?.version ?? null,
      contractVersionResolved: resolveWorkbookContractVersion(cur as never),
      fullyV3: isWorkbookFullyV3(cur as never),
      missionsCount: missions.length,
      sessionsCount: sessionPlans.length,
      totalWords: cur?.totalWords ?? null,
      qualityScore: cur?.qualityScore ?? null,
      historyEntries: hist.length,
      currentSha256Node: sha256(JSON.stringify(cur ?? null)),
    };
  });

  const composed = composeStudentSessionsFromWorkbooks({
    uac_name: String(rawPlanning.uac_name || ''),
    workbooks_json: wbMap as never,
  });

  const nodeWorkbooksJsonSha256 = sha256(JSON.stringify(rawPlanning.workbooks_json ?? null));

  return {
    sql,
    rawPlanning,
    teacher,
    extrasRows: extrasRows as Array<Record<string, unknown>>,
    editorialBooksRows: editorialBooksRows as Array<Record<string, unknown>>,
    jobsRows: jobsRows as Array<Record<string, unknown>>,
    blocksSummary,
    composed,
    hashes: {
      nodeWorkbooksJsonSha256,
      postgresWorkbooksTextSha256: pgWorkbooksTextSha256,
      hashSemanticsNote:
        'nodeWorkbooksJsonSha256 = SHA-256 de JSON.stringify(workbooks_json) en Node; ' +
        'postgresWorkbooksTextSha256 = SHA-256 de workbooks_json::text en PostgreSQL. ' +
        'El rollback restaura un valor JSONB semánticamente equivalente en Postgres.',
    },
  };
}

function buildPlanningRollbackSql(
  state: Awaited<ReturnType<typeof inspectTargetState>>,
  backedUpAt: string,
): string {
  const { rawPlanning, extrasRows, hashes } = state;
  const id = String(rawPlanning.id);

  const lines: string[] = [
    `-- Rollback transaccional verificable de planeación y derivados para CD1 ${id} (${String(rawPlanning.uac_name)})`,
    `-- Generado: ${backedUpAt}`,
    `-- nodeWorkbooksJsonSha256: ${hashes.nodeWorkbooksJsonSha256}`,
    `-- postgresWorkbooksTextSha256: ${hashes.postgresWorkbooksTextSha256}`,
    `-- Alcance del rollback SQL: restaura plannings (workbooks_json, workbook_progress, sequence_json, evaluation_json, status, updated_at) y planning_extras.`,
    `-- Efectos operacionales/caché NO revertidos por este SQL: api_keys (rotación Gemini) y educational_canonical_seeds (caché canónico best-effort si score >= 80).`,
    `-- Tablas solo de snapshot (no escritas por --apply): editorial_books, generation_jobs.`,
    `BEGIN;`,
    ``,
    `-- 1. Restaurar plannings (workbooks_json, workbook_progress, sequence_json, evaluation_json, status, updated_at)`,
    `UPDATE plannings`,
    `SET`,
    `  workbooks_json = ${toHexSqlDecode(rawPlanning.workbooks_json)},`,
    `  workbook_progress = ${toHexSqlDecode(rawPlanning.workbook_progress)},`,
    `  sequence_json = ${toHexSqlDecode(rawPlanning.sequence_json)},`,
    `  evaluation_json = ${toHexSqlDecode(rawPlanning.evaluation_json)},`,
    `  status = ${sqlLiteralText(rawPlanning.status)},`,
    `  updated_at = ${sqlLiteralText(new Date(rawPlanning.updated_at as string | Date).toISOString())}::timestamptz`,
    `WHERE id = '${id}'::uuid;`,
    ``,
    `-- 2. Restaurar exactamente las ${extrasRows.length} filas originales de planning_extras`,
    `DELETE FROM planning_extras WHERE planning_id = '${id}'::uuid;`,
  ];

  for (const extra of extrasRows) {
    const keyIdxSql =
      typeof extra.key_index === 'number' ? String(extra.key_index) : 'NULL';
    const createdAtIso = new Date(extra.created_at as string | Date).toISOString();
    lines.push(
      `INSERT INTO planning_extras (id, planning_id, type, title, key_index, content_text, created_at) VALUES (` +
        `'${String(extra.id)}'::uuid, ` +
        `'${id}'::uuid, ` +
        `${sqlLiteralText(extra.type)}, ` +
        `${sqlLiteralText(extra.title)}, ` +
        `${keyIdxSql}, ` +
        `${sqlLiteralText(extra.content_text)}, ` +
        `${sqlLiteralText(createdAtIso)}::timestamptz` +
        `);`,
    );
  }

  lines.push(
    ``,
    `COMMIT;`,
    ``,
    `-- Verificación post-rollback:`,
    `-- SELECT id, encode(sha256(convert_to(workbooks_json::text, 'UTF8')), 'hex') AS pg_sha, status FROM plannings WHERE id = '${id}'::uuid;`,
    `-- SELECT COUNT(*) AS planning_extras_count FROM planning_extras WHERE planning_id = '${id}'::uuid;`,
    ``,
  );

  return lines.join('\n');
}

const ROLLBACK_SCOPE = 'plannings_and_planning_extras_only';
const UNREVERTED_OPERATIONAL_SIDE_EFFECTS = [
  'api_keys (usage_count, last_used_at, error_count, last_error_at por rotación Gemini)',
  'educational_canonical_seeds (upsert caché canónico best-effort si qualityScore >= 80 en saveCanonicalSeed)',
] as const;
const SNAPSHOT_ONLY_TABLES = ['editorial_books', 'generation_jobs'] as const;

function splitPostgresStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let buf = '';
  let i = 0;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  while (i < sqlText.length) {
    const ch = sqlText[i]!;
    const next = sqlText[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (sqlText.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
      } else {
        buf += ch;
        i += 1;
      }
      continue;
    }

    if (inSingleQuote) {
      buf += ch;
      if (ch === "'" && next === "'") {
        buf += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      buf += ch;
      i += 1;
      continue;
    }

    if (ch === '$') {
      const slice = sqlText.slice(i);
      const match = slice.match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        dollarTag = match[0];
        buf += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }

    if (ch === ';') {
      const trimmed = buf.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      buf = '';
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  const tail = buf.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }

  return statements.filter(
    (stmt) => !/^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK)\b/i.test(stmt),
  );
}

interface RollbackExecutionResult {
  mode: 'dry_run_rollback' | 'commit_rollback';
  sqlRollbackPath: string;
  planningId: string;
  rollbackScope: string;
  unrevertedOperationalSideEffects: readonly string[];
  statementsExecuted: number;
  verifiedInsideTransaction: {
    pgWorkbooksTextSha256: string;
    expectedPgWorkbooksTextSha256: string;
    pgShaMatchesBackup: boolean;
    status: string;
    updatedAtIso: string;
    planningExtrasCount: number;
    expectedExtrasCount: number;
    extrasCountMatchesBackup: boolean;
  };
  transactionEndedWith: 'ROLLBACK' | 'COMMIT';
  postTransactionCheck: {
    pgWorkbooksTextSha256: string;
    updatedAtIso: string;
    planningExtrasCount: number;
    dbUntouchedAfterRollback: boolean | null;
  };
}

async function executeSqlRollbackTransaction(params: {
  sqlRollbackPath: string;
  planningId: string;
  expectedPgSha: string;
  expectedExtrasCount: number;
  expectedUpdatedAtIso?: string;
  commit: boolean;
}): Promise<RollbackExecutionResult> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL no definida para ejecutar rollback transaccional.');
  }

  const sqlText = fs.readFileSync(params.sqlRollbackPath, 'utf8');
  const statements = splitPostgresStatements(sqlText);
  if (statements.length < 2) {
    throw new Error(
      `Script de rollback SQL inválido o incompleto en ${params.sqlRollbackPath} (sentencias=${statements.length})`,
    );
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  let verifiedInsideTransaction: RollbackExecutionResult['verifiedInsideTransaction'] | null = null;

  try {
    await client.query('BEGIN');
    for (const stmt of statements) {
      await client.query(stmt);
    }

    const planningCheck = await client.query<{
      pg_sha: string;
      status: string;
      updated_at: Date | string;
    }>(
      `SELECT encode(sha256(convert_to(workbooks_json::text, 'UTF8')), 'hex') AS pg_sha, status, updated_at
       FROM plannings WHERE id = $1::uuid`,
      [params.planningId],
    );
    if (planningCheck.rows.length !== 1) {
      throw new Error(
        `Verificación in-tx de rollback falló: plannings rows=${planningCheck.rows.length}`,
      );
    }
    const row = planningCheck.rows[0]!;

    const extrasCheck = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM planning_extras WHERE planning_id = $1::uuid`,
      [params.planningId],
    );
    const extrasCount = Number(extrasCheck.rows[0]?.cnt ?? -1);
    const pgShaMatchesBackup = row.pg_sha === params.expectedPgSha;
    const extrasCountMatchesBackup = extrasCount === params.expectedExtrasCount;

    verifiedInsideTransaction = {
      pgWorkbooksTextSha256: row.pg_sha,
      expectedPgWorkbooksTextSha256: params.expectedPgSha,
      pgShaMatchesBackup,
      status: String(row.status),
      updatedAtIso: new Date(row.updated_at).toISOString(),
      planningExtrasCount: extrasCount,
      expectedExtrasCount: params.expectedExtrasCount,
      extrasCountMatchesBackup,
    };

    if (!pgShaMatchesBackup || !extrasCountMatchesBackup) {
      throw new Error(
        `Verificación in-tx del rollback no coincide con el backup: ` +
          `pgSha=${row.pg_sha} (esperado ${params.expectedPgSha}), ` +
          `extras=${extrasCount} (esperado ${params.expectedExtrasCount})`,
      );
    }

    await client.query(params.commit ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error inside error unwind
    }
    throw err;
  }

  try {
    const postPlanning = await client.query<{
      pg_sha: string;
      updated_at: Date | string;
    }>(
      `SELECT encode(sha256(convert_to(workbooks_json::text, 'UTF8')), 'hex') AS pg_sha, updated_at
       FROM plannings WHERE id = $1::uuid`,
      [params.planningId],
    );
    const postExtras = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM planning_extras WHERE planning_id = $1::uuid`,
      [params.planningId],
    );
    const postRow = postPlanning.rows[0]!;
    const postUpdatedAtIso = new Date(postRow.updated_at).toISOString();
    const postExtrasCount = Number(postExtras.rows[0]?.cnt ?? -1);

    return {
      mode: params.commit ? 'commit_rollback' : 'dry_run_rollback',
      sqlRollbackPath: params.sqlRollbackPath,
      planningId: params.planningId,
      rollbackScope: ROLLBACK_SCOPE,
      unrevertedOperationalSideEffects: UNREVERTED_OPERATIONAL_SIDE_EFFECTS,
      statementsExecuted: statements.length,
      verifiedInsideTransaction: verifiedInsideTransaction!,
      transactionEndedWith: params.commit ? 'COMMIT' : 'ROLLBACK',
      postTransactionCheck: {
        pgWorkbooksTextSha256: postRow.pg_sha,
        updatedAtIso: postUpdatedAtIso,
        planningExtrasCount: postExtrasCount,
        dbUntouchedAfterRollback: params.commit
          ? null
          : postRow.pg_sha === params.expectedPgSha &&
            postExtrasCount === params.expectedExtrasCount &&
            (!params.expectedUpdatedAtIso || postUpdatedAtIso === params.expectedUpdatedAtIso),
      },
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

function writeBackupSnapshot(
  state: Awaited<ReturnType<typeof inspectTargetState>>,
  outDir: string,
) {
  assertSafeOutDir(outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const { rawPlanning, extrasRows, editorialBooksRows, jobsRows, blocksSummary, composed, hashes } = state;
  const planningId = String(rawPlanning.id);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backedUpAt = new Date().toISOString();
  const jsonPath = path.join(outDir, `cd1-${planningId}-backup-${stamp}.json`);
  const sqlRollbackPath = path.join(outDir, `cd1-${planningId}-rollback-${stamp}.sql`);

  const backupPayload = {
    schemaVersion: 3,
    purpose: 'PR 4.7.4 pre-certification verifiable backup & plannings/planning_extras rollback snapshot',
    rollbackScope: ROLLBACK_SCOPE,
    unrevertedOperationalSideEffects: UNREVERTED_OPERATIONAL_SIDE_EFFECTS,
    snapshotOnlyTables: SNAPSHOT_ONLY_TABLES,
    backedUpAt,
    planningId,
    uacName: rawPlanning.uac_name,
    semester: rawPlanning.semester,
    status: rawPlanning.status,
    updatedAt: rawPlanning.updated_at,
    hashes,
    blocks: blocksSummary,
    counts: {
      blocksCount: blocksSummary.length,
      totalSessions: composed.sessions.length,
      droppedSessions: composed.dropped.length,
      planningExtrasCount: extrasRows.length,
      editorialBooksCount: editorialBooksRows.length,
      generationJobsCount: jobsRows.length,
    },
    snapshot: {
      planning: rawPlanning,
      planning_extras: extrasRows,
      editorial_books: editorialBooksRows,
      generation_jobs: jobsRows,
    },
  };

  fs.writeFileSync(jsonPath, JSON.stringify(backupPayload, null, 2), 'utf8');
  const jsonFileSha256 = sha256(fs.readFileSync(jsonPath));

  const rollbackSql = buildPlanningRollbackSql(state, backedUpAt);
  fs.writeFileSync(sqlRollbackPath, rollbackSql, 'utf8');
  const sqlFileSha256 = sha256(fs.readFileSync(sqlRollbackPath));

  const parsedBack = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
    counts: { planningExtrasCount: number };
    snapshot: { planning: { workbooks_json: unknown }; planning_extras: unknown[] };
  };
  const roundtripNodeSha = sha256(JSON.stringify(parsedBack.snapshot.planning.workbooks_json ?? null));
  if (
    roundtripNodeSha !== hashes.nodeWorkbooksJsonSha256 ||
    parsedBack.snapshot.planning_extras.length !== extrasRows.length
  ) {
    throw new Error(
      `Fallo verificación de roundtrip del backup: sha=${roundtripNodeSha} vs ${hashes.nodeWorkbooksJsonSha256}, extras=${parsedBack.snapshot.planning_extras.length} vs ${extrasRows.length}`,
    );
  }

  return {
    jsonPath,
    jsonBytes: fs.statSync(jsonPath).size,
    jsonFileSha256,
    sqlRollbackPath,
    sqlBytes: fs.statSync(sqlRollbackPath).size,
    sqlFileSha256,
    ...hashes,
    rollbackScope: ROLLBACK_SCOPE,
    rollbackCovers: [
      'plannings.workbooks_json',
      'plannings.workbook_progress',
      'plannings.sequence_json',
      'plannings.evaluation_json',
      'plannings.status',
      'plannings.updated_at',
      'planning_extras (DELETE + INSERT de las 81 filas originales)',
    ],
    unrevertedOperationalSideEffects: UNREVERTED_OPERATIONAL_SIDE_EFFECTS,
    snapshotOnlyTables: SNAPSHOT_ONLY_TABLES,
    roundtripVerified: true,
  };
}

async function buildDryRunPlan(state: Awaited<ReturnType<typeof inspectTargetState>>) {
  const { rawPlanning, teacher, blocksSummary, composed } = state;
  const planningForBlueprint = {
    id: String(rawPlanning.id),
    teacherId: String(rawPlanning.teacher_id),
    uacName: String(rawPlanning.uac_name),
    semester: Number(rawPlanning.semester || 1),
    component: String(rawPlanning.component || 'fundamental') as never,
    curriculumName: String(rawPlanning.curriculum_name || ''),
    paecContext: String(rawPlanning.paec_context || ''),
    extractedData: (rawPlanning.extracted_data ?? null) as never,
    contentJson: (rawPlanning.content_json ?? null) as never,
    status: String(rawPlanning.status || 'generated') as never,
    createdAt: rawPlanning.created_at as Date,
    updatedAt: rawPlanning.updated_at as Date,
    metodologiaActiva: (rawPlanning.metodologia_activa as string | undefined) || undefined,
    evaluationJson: (rawPlanning.evaluation_json ?? null) as never,
    sequenceJson: (rawPlanning.sequence_json ?? null) as never,
  };

  const subsystemRaw = String(teacher?.subsystem || '');
  const isBt = /bt|tecnol|cecyte|cbtis/i.test(subsystemRaw);
  const subsystem: 'bge' | 'bt' = isBt ? 'bt' : 'bge';
  const identity = resolveSchoolIdentity({
    sectionI: (rawPlanning.content_json as Record<string, unknown> | null)?.sectionI as never,
    teacher: teacher
      ? {
          schoolName: teacher.school_name as string | undefined,
          cct: teacher.cct as string | undefined,
          municipality: teacher.municipality as string | undefined,
        }
      : undefined,
  });
  const teacherContext = {
    teacherName: String(
      ((rawPlanning.content_json as Record<string, unknown> | null)?.sectionI as Record<string, unknown> | undefined)
        ?.teacherName ||
        teacher?.name ||
        'Docente Titular',
    ),
    schoolName: identity.schoolName,
    municipality: identity.municipality,
    state: 'Puebla',
    region: 'Puebla',
    subsystem,
    groupInfo: `${rawPlanning.semester || 1}° Semestre`,
    paecProjectName: String(
      ((rawPlanning.content_json as Record<string, unknown> | null)?.sectionI as Record<string, unknown> | undefined)
        ?.paecProjectName ||
        rawPlanning.paec_context ||
        'Proyecto Escolar Comunitario PAEC',
    ),
    paecProblem: String(rawPlanning.paec_context || 'Problemática escolar'),
    studentContext: 'Estudiantes EMS Puebla',
  };

  const curricularBlocks = resolveCurricularBlocks(
    planningForBlueprint.contentJson,
    rawPlanning as never,
  );
  const weeklyHours = resolveWeeklyHours(rawPlanning as never);
  const budget = computeContentBudget(weeklyHours);
  const curriculumContext = extractCurriculumContext({
    uacName: planningForBlueprint.uacName,
    semester: planningForBlueprint.semester,
    subsystem,
    component: planningForBlueprint.component,
    teacherContext,
    weeklyHours,
  });

  const localTemplateVersion = resolveEditorialTemplateVersion();
  const remoteTemplate = await fetchEditorialWorkerTemplateVersion().catch(() => null);
  const flags = featureFlags.getAllFlags();
  const geminiKeyCount = await getActiveKeyPoolSize(false).catch(() => 0);

  const plannedBlocks = [0, 1, 2].map((bIdx) => {
    const targetBlock = curricularBlocks[bIdx];
    const activities = (planningForBlueprint.contentJson as { sectionIV?: { activities?: Array<{ name?: string }> } } | null)
      ?.sectionIV?.activities;
    const blockName = targetBlock?.title || activities?.[bIdx]?.name || `Bloque ${bIdx + 1}`;
    const bp = buildBlockBlueprint({
      blockIndex: bIdx,
      blockName,
      planning: planningForBlueprint as never,
      curriculum: curriculumContext,
      hasExistingExtras: false,
    });
    const missionBudgets = resolveMissionBudgetsForBlueprint(budget, bp.missions);
    const uniqueSessions = Array.from(new Set(bp.sessions.map((s) => s.sessionNum))).sort((a, b) => a - b);
    const missionsSessions = bp.missions.map((m) => ({
      missionIndex: m.missionIndex,
      missionType: m.missionType,
      title: m.title,
      sessionsCount: m.sessionNumbers.length,
      sessionNumbers: m.sessionNumbers,
      targetWords: m.targetWords,
      writerBudget:
        missionBudgets[m.missionType as keyof typeof missionBudgets]?.targetWords ?? null,
    }));
    const prevBlock = blocksSummary.find((c) => c.blockKey === `block_${bIdx}`);
    return {
      blockIndex: bIdx,
      blockKey: `block_${bIdx}`,
      blockName,
      targetContractVersion: 'v3',
      previousVersionInDb: prevBlock?.version ?? null,
      expectedNextVersion: Number(prevBlock?.version ?? 0) + 1,
      sessionsPlanned: bp.sessions.length,
      uniqueSessionNumbers: uniqueSessions.length,
      firstSession: uniqueSessions[0] ?? null,
      lastSession: uniqueSessions[uniqueSessions.length - 1] ?? null,
      missionsCount: bp.missions.length,
      targetWordsRange: budget.targetWords,
      targetPagesRange: budget.targetPages,
      missions: missionsSessions,
    };
  });

  const totalPlannedSessions = plannedBlocks.reduce((acc, b) => acc + b.uniqueSessionNumbers, 0);
  const matchesExpected3x54 =
    plannedBlocks.length === 3 &&
    totalPlannedSessions === 54 &&
    plannedBlocks.every((b) => b.uniqueSessionNumbers === 18 && b.firstSession === 1 && b.lastSession === 18);
  const templateMatches = remoteTemplate === localTemplateVersion;
  const qualityGateV3Enabled = flags.QUALITY_GATE_V3_ENABLED === true;
  const geminiKeyPoolSizePositive = geminiKeyCount > 0;
  const droppedSessionsZero = composed.dropped.length === 0;

  const gates: PreflightGates = {
    matchesExpected3x54,
    templateMatches,
    qualityGateV3Enabled,
    geminiKeyPoolSizePositive,
    droppedSessionsZero,
  };
  const gateCheck = evaluateFailClosedGates(gates);

  return {
    mode: 'DRY_RUN_READ_ONLY',
    writesToNeon: 0,
    judgeCalls: 0,
    planningId: String(rawPlanning.id),
    uacName: rawPlanning.uac_name,
    semester: rawPlanning.semester,
    component: rawPlanning.component,
    weeklyHours,
    curricularBlocksDetected: curricularBlocks.length,
    targetBlocksCount: plannedBlocks.length,
    totalPlannedSessions,
    expectedTotals: { blocks: 3, sessions: 54 },
    matchesExpected3x54,
    preflight: {
      qualityGateV3Enabled,
      localTemplateVersion,
      remoteWorkerTemplateVersion: remoteTemplate,
      templateMatches,
      geminiKeyPoolSize: geminiKeyCount,
      baselineDroppedSessions: composed.dropped.length,
    },
    gates,
    gatesPassed: gateCheck.passed,
    failedGates: gateCheck.failed,
    plannedApplyContract: {
      command: 'npx tsx scripts/certify-cd1-v3.ts --apply --confirm-write',
      directPlanningWriteSet: [
        'plannings.workbooks_json (block_0, block_1, block_2 via saveBlockWorkbook)',
        'plannings.workbook_progress (progreso en vivo durante generateBlockWorkTextbook)',
        'plannings.updated_at',
      ],
      untouchedSatelliteTables: ['planning_extras', 'editorial_books', 'generation_jobs'],
      unrevertedOperationalSideEffects: UNREVERTED_OPERATIONAL_SIDE_EFFECTS,
      rollbackScope: ROLLBACK_SCOPE,
      rollbackTimestampBehavior:
        'Un trigger DB actualiza plannings.updated_at al timestamp de la transacción cuando se ejecuta UPDATE plannings durante un rollback COMMIT; workbooks_json, workbook_progress, sequence_json, evaluation_json, status y planning_extras sí restauran sus valores exactos del backup.',
      partialFailurePolicy:
        'Si falla cualquier bloque tras crear el snapshot previo (incluyendo escritura de workbook_progress o persistencia de bloques 0/1), aborta inmediatamente y ejecuta rollback transaccional automático de plannings + planning_extras registrando además las rutas exactas de recuperación SQL/JSON.',
    },
    plannedBlocks,
  };
}

const MAX_SEMANTIC_ATTEMPTS = 4;
const JUDGE_ONLY_MAX_RETRIES = 2;
const JUDGE_ONLY_BACKOFF_MS = 30_000;
const CERTIFY_MAX_BUDGET_MS = (() => {
  const raw = Number(process.env.CERTIFY_MAX_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 600_000;
})();
const MISSION_WRITER_ORDER = ['foundation', 'lab', 'project', 'evaluation'] as const;
type MissionWriterType = (typeof MISSION_WRITER_ORDER)[number];
type SemanticJudgeResult = Awaited<ReturnType<typeof judgeWorkbookSemanticQuality>>;

function buildWriterOutputsFromWorkbook(workbook: ActiveWorkTextbook): WriterOutput[] {
  return workbook.missions.map((section, index) => {
    const type = MISSION_WRITER_ORDER[index];
    if (!type) {
      throw new Error(`Misión ${index + 1} sin tipo de redactor canónico.`);
    }
    return {
      type,
      section,
      ...(type === 'project' && workbook.projectSection
        ? { projectSection: workbook.projectSection }
        : {}),
      ...(type === 'evaluation' && workbook.evaluationSection
        ? { evaluationSection: workbook.evaluationSection }
        : {}),
      wordCount: section.wordCount ?? 0,
      tokensUsed: 0,
      qualityScore: workbook.qualityScore ?? 0,
      warnings: [],
    };
  });
}

function resolveWriterTypesForFailedSessions(
  workbook: ActiveWorkTextbook,
  failedSessions: number[]
): MissionWriterType[] {
  if (failedSessions.length === 0) return [];
  const counts = new Map<MissionWriterType, number>();
  for (const writer of buildWriterOutputsFromWorkbook(workbook)) {
    const covered = writer.section.coveredSessions ?? [];
    const matches = failedSessions.filter((session) => covered.includes(session)).length;
    if (matches > 0) {
      counts.set(writer.type, (counts.get(writer.type) ?? 0) + matches);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([type]) => type);
}

function buildSemanticRetryDirective(
  failedDetails: FailedSessionJudgeDetail[],
  writerType: MissionWriterType,
  workbook: ActiveWorkTextbook
): string {
  const writer = buildWriterOutputsFromWorkbook(workbook).find((item) => item.type === writerType);
  const covered = new Set(writer?.section.coveredSessions ?? []);
  const relevant = failedDetails.filter((detail) => covered.has(detail.sessionNumber));
  const issues = relevant
    .map(
      (detail) =>
        `S${detail.sessionNumber} (${detail.layer}, ${detail.score}/100): ${detail.issues.join('; ')}`
    )
    .join(' | ')
    .slice(0, 2_400);

  const issueText = relevant
    .flatMap((detail) => detail.issues)
    .join(' ')
    .toLowerCase();
  const targetedHints: string[] = [];
  if (/(trivial|aritm|regla de tres)/.test(issueText)) {
    targetedHints.push(
      'La aplicacionResuelta actual es un cálculo trivial: sustitúyela por un procedimiento técnico real de la UAC con al menos 2 herramientas, protocolos o parámetros y una decisión justificada.'
    );
  }
  if (/(mapa conceptual|folleto|reflexi)/.test(issueText)) {
    targetedHints.push(
      'La aplicacion actual no es una resolución de caso: reemplázala por un producto técnico verificable y no por un mapa conceptual, folleto o reflexión genérica.'
    );
  }
  if (/(portafolio de evidencias|memoria técnica|reporte técnico|presentación de resultados|tono administrativo|lenguaje administrativo|lámina)/.test(issueText)) {
    targetedHints.push(
      'Elimina el lenguaje administrativo y los nombres burocráticos de entregable; escribe en segunda persona y nombra el producto por la acción técnica que demuestra.'
    );
  }
  if (/(colonialismo de datos|soberan|extracci)/.test(issueText)) {
    targetedHints.push(
      'La aplicacionResuelta debe modelar el fenómeno central pedido (extracción de datos, quién los captura y beneficio corporativo) y cerrar con soberanía digital; no lo sustituyas por rendimiento escolar o costos.'
    );
  }
  if (/(salto l|validaci.*comunitaria|diagn.*implementaci)/.test(issueText)) {
    targetedHints.push(
      'Elimina los saltos lógicos del ejemploResuelto: cada paso parte del anterior y, entre diagnóstico e implementación, explica la validación comunitaria con datos.'
    );
  }
  if (/(escala|curva de aprendizaje|muy distintas)/.test(issueText)) {
    targetedHints.push(
      'Mantén una escala de datos comparable entre ejemploResuelto y aplicacionResuelta; cambia el escenario y las herramientas, no el orden de magnitud.'
    );
  }
  if (/(l.gica de c|r.?plica|repetici)/.test(issueText)) {
    targetedHints.push(
      'La aplicacionResuelta no puede reutilizar la misma secuencia de cálculo, fórmula o modelo del ejemploResuelto cambiando solo las cifras; usa otro procedimiento, otra variable de decisión o un producto de análisis distinto.'
    );
  }
  if (/(unidades de estr|m.trica|verificaci.n t|c.rece de una verificaci|inconsistencia matem)/.test(issueText)) {
    targetedHints.push(
      'Toda métrica o unidad debe estar definida operacionalmente (qué mide, instrumento, unidad, escala y validez); la verificación del ejemploResuelto debe contrastar con un límite, norma, cálculo inverso o dato observado, no repetir la operación.'
    );
  }
  if (/(tono de manual|instrucciones impl|citas|tono institucional|expediente de bloque)/.test(issueText)) {
    targetedHints.push(
      'Elimina "debes", "es necesario", "se debe", "expediente de bloque" y toda voz de manual; escribe en segunda persona ("tú calculas", "tú comparas", "tú registras").'
    );
  }

  const plansBySession = new Map<number, SessionPlan>();
  for (const mission of workbook.missions ?? []) {
    for (const plan of mission.sessionPlans ?? []) {
      plansBySession.set(plan.sessionNumber, plan);
    }
  }
  const currentPlans = relevant
    .slice(0, 5)
    .map((detail) => {
      const plan = plansBySession.get(detail.sessionNumber);
      if (!plan) return `S${detail.sessionNumber}: (sin plan actual)`;
      return (
        `S${detail.sessionNumber} ACTUAL: ` +
        `aplicacionResuelta=${JSON.stringify(plan.aplicacionResuelta ?? null).slice(0, 650)}; ` +
        `practica=${JSON.stringify(plan.practica ?? []).slice(0, 650)}; ` +
        `aplicacion=${JSON.stringify(plan.aplicacion ?? '').slice(0, 260)}`
      );
    })
    .join(' || ')
    .slice(0, 5_500);

  return (
    'CORRECCIÓN OBLIGATORIA DEL GATE SEMÁNTICO V3. Devuelve cada sesión COMPLETA con TODOS los campos del contrato; ' +
    'conserva el texto de los campos no defectuosos y corrige solo los defectuosos. No reutilices frases del intento ' +
    'rechazado ni devuelvas únicamente los campos corregidos. ' +
    `Defectos exactos a corregir: ${issues || 'Revisa rigor, independencia y voz estudiantil de todas las sesiones de esta misión.'} ` +
    `${targetedHints.length > 0 ? `Ajustes específicos obligatorios: ${targetedHints.join(' ')} ` : ''}` +
    `${currentPlans ? `Texto actual de las sesiones rechazadas (usa esto como base): ${currentPlans} ` : ''}` +
    'Cumple además estas reglas de forma verificable: ' +
    '(1) Voz de estudiante en segunda persona "tú", narrada y no imperativa de manual; prohíbe "el alumno", ' +
    '"los estudiantes", "se debe", la voz pasiva impersonal y cualquier instrucción dirigida al docente. ' +
    'PROHIBIDO el literal "Tu trabajo será evaluado/revisado/calificado" o cualquier voz de evaluador. ' +
    '(2) ejemploResuelto y aplicacionResuelta deben nombrar al menos 2 herramientas, protocolos, estándares, ' +
    'técnicas o parámetros reales de la UAC, con datos, cifras o condiciones concretas; prohíbe "un software", ' +
    '"una app", "una herramienta" o equivalentes genéricos. Incluye al menos un cálculo o métrica de rendimiento real; ' +
    'una suma, resta o regla de tres aislada no acredita complejidad técnica. ' +
    '(3) aplicacionResuelta debe resolver un caso situado DISTINTO al ejemploResuelto (otro contexto, otros datos, ' +
    'otras herramientas); sus 3 pasos se narran en segunda persona (presente: "mides", "sustituyes"), cada uno con ' +
    'un dato o condición concreta y una verificación observable o numérica; incluye resultado y verificación explícitos. ' +
    'Apunta a 100–135 palabras; si superas 138, recorta sin perder pasos ni verificación. Mantén una escala de datos ' +
    'comparable al ejemploResuelto: cambia el escenario y las herramientas, no el orden de magnitud. ' +
    '(4) Si el objetivo pide representar un fenómeno (colonialismo de datos, brecha, desigualdad), modela ese fenómeno ' +
    'central y no un tema adyacente. Si además pide impacto psicosocial o comunitario, sitúa el caso en un plantel o ' +
    'comunidad concreta e incluye una consecuencia o decisión sobre las personas, no solo un cálculo técnico. ' +
    '(5) Si el tema es técnico, cierra con un puente explícito a la ciudadanía digital y al proyecto comunitario; ' +
    'no divagues en un tema ajeno a la UAC. ' +
    '(6) Las 2 prácticas deben ser ejercicios resolubles con datos concretos y entregable; prohíbe preguntas de ' +
    'opinión, reflexión o "¿qué opinas?". Cada pista debe ser técnicamente verdadera y no contradecir la solución. ' +
    '(7) Conserva el contrato V3 completo: contenido ≥300 palabras, ejemploResuelto ≥220 con Pasos 1–4 y cierre ' +
    'explícito, aplicacionResuelta de 100–140 palabras (objetivo 100–135), 2 prácticas de 45–75 palabras con pista ' +
    'útil sin revelar la respuesta, aplicación ≥45 palabras y total de sesión 1,160–1,400 palabras. ' +
    '(8) La aplicación ("Tu turno") debe ser resolución de caso o producto técnico verificable, no mapa conceptual, ' +
    'folleto, reflexión o lista; productoIntegrador prohíbe "portafolio de evidencias" y toda voz administrativa. ' +
    '(9) El ejemploResuelto no debe tener saltos lógicos: cada paso parte del anterior y, si pasa de diagnóstico a ' +
    'implementación, explica la validación comunitaria con datos. ' +
    '(10) Verifica la aritmética: cada porcentaje, promedio o total debe corresponder exactamente a los datos del caso. ' +
    '(11) La aplicacionResuelta debe usar una secuencia de cálculo, fórmula o modelo DISTINTO al ejemploResuelto; ' +
    'prohibido cambiar solo las cifras o repetir la misma operación con otro contexto. ' +
    '(12) Toda métrica o unidad debe definirse operacionalmente (qué mide, instrumento, unidad, escala y validez); ' +
    'la verificación del ejemploResuelto contrasta con un límite, norma, cálculo inverso o dato observado, no repite la operación. ' +
    '(13) Prohíbe "debes", "es necesario", "se debe", "se recomienda" y "expediente de bloque"; escribe en segunda persona. ' +
    'No relajes ningún umbral.'
  );
}

function buildSemanticSessionDirectives(
  failedDetails: FailedSessionJudgeDetail[],
  writerType: MissionWriterType,
  workbook: ActiveWorkTextbook
): Map<number, string> {
  const writer = buildWriterOutputsFromWorkbook(workbook).find((item) => item.type === writerType);
  const covered = new Set(writer?.section.coveredSessions ?? []);
  const directives = new Map<number, string>();
  for (const detail of failedDetails) {
    if (!covered.has(detail.sessionNumber)) continue;
    const issues = detail.issues.join(' | ').slice(0, 1_200);
    const issueText = detail.issues.join(' ').toLowerCase();
    const studentPlan = (workbook.missions ?? [])
      .flatMap((mission) => mission.sessionPlans ?? [])
      .find((plan) => plan.sessionNumber === detail.sessionNumber);
    const objectiveText = (studentPlan?.objetivo ?? '').toLowerCase();
    const targetedRules: string[] = [];
    if (/colonialismo/.test(objectiveText)) {
      targetedRules.push(
        'La aplicación resuelta debe modelar el colonialismo de datos con actores, extracción y beneficios, y no limitarse a comparar velocidades, costos o hardware; cada paso debe interpretar el dato y tomar una decisión.'
      );
    } else if (/(brecha digital|desigualdad digital|rezago tecnol)/.test(objectiveText)) {
      targetedRules.push(
        'La aplicación resuelta debe modelar la brecha de acceso/uso con las mismas variables del contenido (IIU, estándar S, Δ) en un caso distinto, y cerrar con una decisión de mitigación justificada; no la sustituyas por extracción de datos corporativos, privacidad, monetización ni costos arbitrarios. Usa exactamente IIU = (B × T) / D y Δ = S − IIU.'
      );
      targetedRules.push(
        'No supongas que la brecha se reduce linealmente con dinero: si propones una mitigación, justifica técnicamente la relación o usa un criterio cualitativo; no inventes costos por equipo.'
      );
      targetedRules.push(
        'La práctica 2 debe usar el mismo modelo de brecha (IIU/S/Δ) y no un dilema ético ajeno a la competencia técnica.'
      );
      targetedRules.push(
        'Explica cada término técnico (IIU, estándar S, Δ) en lenguaje de estudiante antes de usarlo; los pasos deben ser autónomos y claros.'
      );
    }
    if (/(lámina|gráfic|tabla|diagrama)/.test(objectiveText)) {
      targetedRules.push(
        'El objetivo pide un producto gráfico: nómbralo por su acción técnica (gráfico, tabla, diagrama) y evita "lámina", "evidencia", "reporte" o "memoria" en la voz del estudiante.'
      );
      targetedRules.push(
        'La práctica 1 y la práctica 2 deben usar entregables y herramientas distintas entre sí y respecto al ejemplo y la aplicación resuelta; no repitas la misma tabla comparativa.'
      );
    }
    if (
      /(aritm|word problem|problema de palabras|matemátic|cálculo|porcentaje|regla de tres|conexiones|megabyte|mb\/)/.test(
        issueText
      )
    ) {
      targetedRules.push(
        'PROHIBIDO convertir la sesión en un problema aritmético o word problem: ni la aplicación resuelta ni la práctica 2 deben limitarse a un cálculo aislado; conviértelas en tareas técnicas de configuración, auditoría, análisis o decisión con criterios verificables. Puedes citar métricas observadas solo si son pertinentes al caso; no inventes operaciones.'
      );
    }
    if (/autoevaluaci/.test(issueText)) {
      targetedRules.push(
        'Incluye EXACTAMENTE 2 preguntas de autoevaluación específicas y distintas, cada una de 8 a 30 palabras, centradas en el dominio del tema.'
      );
    }
    if (/(voz|expositiv|impersonal|segunda persona|manual|error comú|instrucci)/.test(issueText)) {
      targetedRules.push(
        'Escribe todo el contenido en segunda persona con interpelación directa al estudiante; elimina el tono expositivo impersonal, las fórmulas de manual ("Un error común al analizar...", "Es importante...", "Se debe...") y las etiquetas administrativas.'
      );
    }
    if (/colonialismo/.test(issueText)) {
      targetedRules.push(
        'Si el objetivo es representar colonialismo de datos, la aplicación resuelta debe analizar actores, extracción de datos y beneficios, no solo métricas de velocidad o costo; cada paso debe incluir una interpretación y una decisión.'
      );
    } else if (/(brecha digital|desigualdad digital|rezago tecnol)/.test(issueText)) {
      targetedRules.push(
        'Si el objetivo es modelar la brecha digital, la aplicación resuelta debe usar las mismas variables del contenido (IIU, estándar S, Δ), un caso distinto y una decisión de mitigación justificada; no la sustituyas por extracción de datos ni por costos arbitrarios.'
      );
    }
    if (/(fórmula|formula|variable|inconsistencia|cifra|dato arbitrario|latencia|medición|supuesto)/.test(issueText)) {
      targetedRules.push(
        'Define operacionalmente cada variable, unidad y fórmula antes de usarla; usa exactamente la misma fórmula y notación en contenido, ejemplo y aplicación; toda cifra debe derivarse de datos dados o de una medición descrita; no inventes costos, latencias ni valores sin supuesto explícito.'
      );
    }
    if (/(práctica 1|practica 1).*(simplista|genérica|datos base)|modelado técnico complejo/.test(issueText)) {
      targetedRules.push(
        'La práctica 1 debe exigir el mismo nivel de modelado técnico que el objetivo, con datos base, tabla o fórmula de apoyo y criterio de verificación.'
      );
    }
    if (/(redundan|repit|misma lógica|mismo caso)/.test(issueText)) {
      targetedRules.push(
        'Asegura que la aplicación resuelta y la práctica 2 usen un caso, procedimiento, herramientas y decisión DISTINTOS al ejemplo resuelto; no repitas la misma lógica con otras cifras.'
      );
    }
    if (/(pasos.*breve|desarrollo técnico|cierre analítico|superficial|profundidad|sintétic|demasiado breve)/.test(issueText)) {
      targetedRules.push(
        'Desarrolla la aplicación resuelta con 3 pasos ejecutables de 15 a 22 palabras cada uno, con acción técnica concreta, dato o elemento del caso, resultado parcial, resultado final y verificación explícita; conecta el cierre con el impacto o la decisión del objetivo. No uses frases genéricas como "aplicas el procedimiento" o "verificas el resultado" sin explicar cómo.'
      );
    }
    if (/(práctica 1|practica 1|guía de verificación|criterio de verificación|teóric)/.test(issueText)) {
      targetedRules.push(
        'La práctica 1 debe incluir un caso situado con datos completos, una consigna cerrada y un criterio de verificación explícito dentro del enunciado; no una pregunta teórica ni una tarea de redacción genérica.'
      );
    }
    if (/(práctica 2|practica 2).*(ambigua|dilema|conflicto)|dilema ambiguo/.test(issueText)) {
      targetedRules.push(
        'La práctica 2 debe tener una consigna cerrada, herramientas concretas y un entregable técnico verificable; no plantees solo un dilema o conflicto sin procedimiento.'
      );
    }
    if (/(no corresponde al objetivo|rompe la coherencia|se desvía|tema adyacente)/.test(issueText)) {
      targetedRules.push(
        'La aplicación resuelta debe resolver el objetivo específico de esta sesión, no un tema técnico adyacente; si la sesión es de socialización, defensa o análisis, modela esa situación concreta.'
      );
    }
    if (/(gráfica|gráfico|tabla|fuente).*(carece|no se muestra|no se interpreta|sin interpretación)|evidencia gráfica/.test(issueText)) {
      targetedRules.push(
        'Si el ejemplo menciona una gráfica, tabla o fuente, incluye sus datos y su interpretación técnica explícita; no solo afirmes que existe.'
      );
    }
    if (/(productoIntegrador|lámina|evidencia|reporte|memoria)/.test(issueText)) {
      targetedRules.push(
        'El productoIntegrador debe nombrar el producto por su acción técnica concreta y evitar "lámina", "evidencia", "reporte", "memoria" o cualquier etiqueta administrativa; escríbelo en segunda persona.'
      );
    }
    if (/(dimensi|suma de las 5|insuficient)/.test(issueText)) {
      targetedRules.push(
        'Refuerza las 5 dimensiones del juez (rigor conceptual, aplicabilidad situada, verificación explícita, voz de estudiante y coherencia interna): cada campo debe aportar evidencia nueva y específica, sin repetir la misma idea.'
      );
    }
    directives.set(
      detail.sessionNumber,
      `[REPARACIÓN SEMÁNTICA V3] Regenera SOLO la sesión S${detail.sessionNumber} COMPLETA, con todos los campos del contrato v3. ` +
        `Defectos exactos detectados por el juez (${detail.layer}, ${detail.score}/100): ${issues}. ` +
        'Corrige cada defecto en el campo correspondiente y conserva los campos que ya cumplen. ' +
        'Asegura EXACTAMENTE 2 preguntas de autoevaluación, 2 prácticas con pista y solución, aplicacionResuelta con 3 pasos, sintesisVisual completo y todos los campos del contrato v3. ' +
        (targetedRules.length > 0 ? `${targetedRules.join(' ')} ` : '') +
        'No repitas el caso, los datos ni la secuencia de ejemploResuelto en aplicacionResuelta: usa otro caso, otras herramientas y una verificación explícita. ' +
        'Mantén la voz de estudiante en segunda persona, la extensión exigida y todos los gates; no relajes ningún umbral.'
    );
  }
  return directives;
}

function buildGenerationRetryDirective(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (
    'CORRECCIÓN OBLIGATORIA DE COBERTURA E INTEGRIDAD: El intento anterior falló antes del juez ' +
    `semántico por este motivo: ${message.slice(0, 800)}. ` +
    'Genera TODAS las sesiones cubiertas de esta misión, sin omitir ninguna, sin relleno sintético y con ' +
    'el contrato V3 completo. Revisa que cada sessionNumber solicitado exista exactamente una vez y que ' +
    'contenido, ejemploResuelto, aplicacionResuelta, 2 prácticas y sintesisVisual estén completos.'
  );
}

function isWriterOutputParseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /No se pudo estructurar un JSON válido|Unexpected token|Unterminated string|Expected .* in JSON|JSON at position/i.test(
    error.message,
  );
}

function isTransientJudgeFailure(detail: FailedSessionJudgeDetail): boolean {
  if (detail.layer !== 'ai_judge') return false;
  return detail.issues.some((issue) =>
    /^(Error ejecutando juez IA|Respuesta inválida del juez IA):/i.test(issue),
  );
}

function isCertifiedSemanticJudgeResult(
  judgeResult: SemanticJudgeResult,
  transientExhausted: boolean,
): boolean {
  return (
    !transientExhausted &&
    judgeResult.passed &&
    judgeResult.totalSessions === 18 &&
    judgeResult.judgedCount === 18 &&
    judgeResult.failedDetails.length === 0 &&
    judgeResult.verified100Percent === true
  );
}

function clearFailedJudgeAudits(workbook: ActiveWorkTextbook): void {
  for (const mission of workbook.missions ?? []) {
    for (const plan of mission.sessionPlans ?? []) {
      if (plan.qualityAudit?.judgeStatus === 'failed') {
        delete plan.qualityAudit;
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ejecuta el juez semántico y, si TODOS los fallos son transitorios (cuota/503/JSON del
 * proveedor), reintenta SOLO el juez sin evictar redactores ni regenerar contenido.
 * Los veredictos aprobados se conservan por `contentHash`; solo se limpian los fallidos.
 */
async function judgeBlockWithTransientRetries(
  workbook: ActiveWorkTextbook,
  params: { teacherId: string; uacName: string; forceRejudge?: boolean },
): Promise<{ judgeResult: SemanticJudgeResult; transientExhausted: boolean }> {
  let judgeResult = await judgeWorkbookSemanticQuality(workbook, {
    mode: 'all',
    teacherId: params.teacherId,
    uacName: params.uacName,
    forceRejudge: params.forceRejudge !== false,
    failClosed: false,
  });

  for (let retry = 1; retry <= JUDGE_ONLY_MAX_RETRIES; retry++) {
    const transient = judgeResult.failedDetails.filter(isTransientJudgeFailure);
    const content = judgeResult.failedDetails.filter((detail) => !isTransientJudgeFailure(detail));
    if (content.length > 0 || transient.length === 0) {
      return { judgeResult, transientExhausted: false };
    }

    console.warn(
      `[certify-cd1-v3] Juez IA con ${transient.length} fallo(s) transitorio(s) ` +
        `(S${transient.map((detail) => detail.sessionNumber).join(', S')}); ` +
        `reintentando solo el juez en ${JUDGE_ONLY_BACKOFF_MS / 1000}s ` +
        `(${retry}/${JUDGE_ONLY_MAX_RETRIES}).`,
    );
    await sleep(JUDGE_ONLY_BACKOFF_MS);
    clearFailedJudgeAudits(workbook);
    judgeResult = await judgeWorkbookSemanticQuality(workbook, {
      mode: 'all',
      teacherId: params.teacherId,
      uacName: params.uacName,
      forceRejudge: false,
      failClosed: false,
    });
  }

  const transient = judgeResult.failedDetails.filter(isTransientJudgeFailure);
  const content = judgeResult.failedDetails.filter((detail) => !isTransientJudgeFailure(detail));
  return { judgeResult, transientExhausted: content.length === 0 && transient.length > 0 };
}

function resolveGenerationFailureTypes(
  error: unknown,
  previousWorkbook: ActiveWorkTextbook | null,
  fallback: MissionWriterType[]
): MissionWriterType[] {
  const scopedWriter =
    error && typeof error === 'object'
      ? (error as { writerType?: MissionWriterType }).writerType
      : undefined;
  if (scopedWriter && MISSION_WRITER_ORDER.includes(scopedWriter)) {
    return [scopedWriter];
  }
  if (error instanceof IncompleteSessionPlansError && previousWorkbook) {
    const owners = resolveWriterTypesForFailedSessions(
      previousWorkbook,
      error.missingSessions,
    );
    if (owners.length > 0) return owners;
  }
  if (error instanceof SessionDensityDeficiencyError) {
    return [error.missionType as MissionWriterType];
  }
  if (error instanceof RepairBudgetExhaustedError) {
    return [error.missionType as MissionWriterType];
  }
  if (isWriterOutputParseError(error)) {
    const stack = error instanceof Error ? error.stack ?? '' : '';
    const writerHints: Array<[MissionWriterType, RegExp]> = [
      ['foundation', /generateFoundationMission|foundation-writer/],
      ['lab', /generateLabMission|lab-writer/],
      ['project', /generateProjectMission|project-writer/],
      ['evaluation', /generateEvaluationSection|evaluation-writer/],
    ];
    const matched = writerHints
      .filter(([, pattern]) => pattern.test(stack))
      .map(([type]) => type);
    if (matched.length > 0) return matched;
  }
  return fallback;
}

async function applyRegeneration(
  planningId: string,
  outDir: string,
  options: { onlyBlock?: number } = {},
) {
  const preState = await inspectTargetState(planningId);
  const dryRun = await buildDryRunPlan(preState);
  if (!dryRun.gatesPassed) {
    console.error(
      `[certify-cd1-v3] ABORTADO FAIL-CLOSED previo al apply: ${dryRun.failedGates.join(', ')}`,
    );
    process.exit(2);
  }

  // Backup obligatorio ANTES de escribir un solo bloque
  const backup = writeBackupSnapshot(preState, outDir);
  const preUpdatedAtIso = new Date(preState.rawPlanning.updated_at as string | Date).toISOString();

  const blockResults: Array<Record<string, unknown>> = [];
  const persistedBlocks: number[] = [];

  const targetBlockIndexes: number[] =
    options.onlyBlock !== undefined ? [options.onlyBlock] : [0, 1, 2];

  try {
    for (const blockIndex of targetBlockIndexes) {
      let previousWriterOutputs: WriterOutput[] | undefined;
      let checkpointWriterOutputs: WriterOutput[] | undefined;
      let retryDirectivesByWriter: Partial<Record<MissionWriterType, string>> | undefined;
      let surgicalSessionDirectivesByWriter:
        | Partial<Record<MissionWriterType, Map<number, string>>>
        | undefined;
      let workbook: ActiveWorkTextbook | null = null;
      let composedBlock: ReturnType<typeof composeStudentSessionsFromWorkbooks> | null = null;
      let judgeResult: Awaited<ReturnType<typeof judgeWorkbookSemanticQuality>> | null = null;
      let semanticPassed = false;
      let semanticAttemptsUsed = 0;

      for (let attempt = 1; attempt <= MAX_SEMANTIC_ATTEMPTS; attempt++) {
        semanticAttemptsUsed = attempt;
        if (attempt > 1) {
          console.warn(
            `[certify-cd1-v3] Reintento semántico ${attempt}/${MAX_SEMANTIC_ATTEMPTS} del bloque ${blockIndex}; ` +
              `reparando sesiones de redactores: ${Object.keys(surgicalSessionDirectivesByWriter ?? retryDirectivesByWriter ?? {}).join(', ') || 'ninguno'}.`,
          );
        }

        let generatedWorkbook: ActiveWorkTextbook;
        try {
          generatedWorkbook = await generateBlockWorkTextbook(planningId, blockIndex, {
            persistWorkbook: false,
            allowCanonicalSeedReuse: false,
            expandDeficientSessions: true,
            maxBudgetMs: CERTIFY_MAX_BUDGET_MS,
            onCheckpoint: (outputs) => {
              checkpointWriterOutputs = outputs;
            },
            ...(previousWriterOutputs ? { previousWriterOutputs } : {}),
            ...(retryDirectivesByWriter ? { retryDirectivesByWriter } : {}),
            ...(surgicalSessionDirectivesByWriter
              ? { surgicalSessionDirectivesByWriter }
              : {}),
          });
        } catch (error) {
          const retryable =
            error instanceof IncompleteSessionPlansError ||
            error instanceof SessionDensityDeficiencyError ||
            error instanceof RepairBudgetExhaustedError ||
            error instanceof GenericContentError ||
            isTransientCapacityError(error) ||
            isWriterOutputParseError(error);
          if (!retryable || attempt >= MAX_SEMANTIC_ATTEMPTS) {
            throw error;
          }

          const fallbackTypes = Object.keys(
            retryDirectivesByWriter ?? {},
          ) as MissionWriterType[];
          const failingTypes = resolveGenerationFailureTypes(
            error,
            workbook,
            fallbackTypes.length > 0 ? fallbackTypes : [...MISSION_WRITER_ORDER],
          );
          const failingSet = new Set(failingTypes);
          if (!previousWriterOutputs && checkpointWriterOutputs?.length) {
            previousWriterOutputs = checkpointWriterOutputs;
          }
          if (previousWriterOutputs) {
            previousWriterOutputs = previousWriterOutputs.filter(
              (writer) => !failingSet.has(writer.type),
            );
          }
          if (surgicalSessionDirectivesByWriter) {
            const remaining = Object.fromEntries(
              Object.entries(surgicalSessionDirectivesByWriter).filter(
                ([type]) => !failingSet.has(type as MissionWriterType),
              ),
            ) as Partial<Record<MissionWriterType, Map<number, string>>>;
            surgicalSessionDirectivesByWriter =
              Object.keys(remaining).length > 0 ? remaining : undefined;
          }
          const directive = buildGenerationRetryDirective(error);
          retryDirectivesByWriter = {
            ...(retryDirectivesByWriter ?? {}),
            ...(Object.fromEntries(
              failingTypes.map((type) => [type, directive]),
            ) as Partial<Record<MissionWriterType, string>>),
          };
          console.warn(
            `[certify-cd1-v3] Fallo de generación en bloque ${blockIndex} (${failingTypes.join(', ')}); ` +
              `se reintenta con cobertura obligatoria en el intento ${attempt + 1}/${MAX_SEMANTIC_ATTEMPTS}.`,
          );
          continue;
        }
        workbook = generatedWorkbook;

        const contractResolved = resolveWorkbookContractVersion(generatedWorkbook);
        if (contractResolved !== 'v3' || !isWorkbookFullyV3(generatedWorkbook)) {
          throw new Error(
            `Bloque ${blockIndex} generado no cumple contrato estricto v3 completo (contract=${contractResolved}, fullyV3=${isWorkbookFullyV3(generatedWorkbook)})`,
          );
        }

        composedBlock = composeStudentSessionsFromWorkbooks({
          uac_name: String(preState.rawPlanning.uac_name || ''),
          workbooks_json: { [`block_${blockIndex}`]: { current: generatedWorkbook } },
        });
        if (composedBlock.dropped.length > 0 || composedBlock.sessions.length !== 18) {
          const droppedJson = JSON.stringify(composedBlock.dropped);
          console.error(
            `[certify-cd1-v3] Bloque ${blockIndex} falló composición (sessions=${composedBlock.sessions.length}, dropped=${composedBlock.dropped.length}): ${droppedJson}`,
          );

          const failedSessions = composedBlock.dropped.map((item) => item.sessionNumber);
          const affectedTypes = resolveWriterTypesForFailedSessions(
            generatedWorkbook,
            failedSessions,
          );
          if (affectedTypes.length === 0 || attempt >= MAX_SEMANTIC_ATTEMPTS) {
            throw new Error(
              `Bloque ${blockIndex} fall�� composici��n: sessions=${composedBlock.sessions.length}, ` +
                `dropped=${composedBlock.dropped.length}, droppedDetails=${droppedJson}`,
            );
          }

          const failedDetails: FailedSessionJudgeDetail[] = composedBlock.dropped.flatMap(
            (item) =>
              item.issues.map((issue) => ({
                sessionNumber: item.sessionNumber,
                layer: 'deterministic',
                score: 0,
                issues: [issue],
              })),
          );
          previousWriterOutputs = buildWriterOutputsFromWorkbook(generatedWorkbook);
          surgicalSessionDirectivesByWriter = Object.fromEntries(
            affectedTypes.map((type) => [
              type,
              buildSemanticSessionDirectives(failedDetails, type, generatedWorkbook),
            ]),
          ) as Partial<Record<MissionWriterType, Map<number, string>>>;
          retryDirectivesByWriter = {
            ...(retryDirectivesByWriter ?? {}),
            ...(Object.fromEntries(
              affectedTypes.map((type) => [
                type,
                buildSemanticRetryDirective(failedDetails, type, generatedWorkbook),
              ]),
            ) as Partial<Record<MissionWriterType, string>>),
          };
          console.warn(
            `[certify-cd1-v3] Rechazo determinista en bloque ${blockIndex} (${affectedTypes.join(', ')}); ` +
              `se reintenta reparando solo las sesiones rechazadas en el intento ${attempt + 1}/${MAX_SEMANTIC_ATTEMPTS}.`,
          );
          continue;
        }

        const judged = await judgeBlockWithTransientRetries(generatedWorkbook, {
          teacherId: String(preState.rawPlanning.teacher_id || 'cli-certify'),
          uacName: String(preState.rawPlanning.uac_name || ''),
          forceRejudge: attempt === 1,
        });
        judgeResult = judged.judgeResult;

        const transientFailedDetails = judgeResult.failedDetails.filter(isTransientJudgeFailure);
        const contentFailedDetails = judgeResult.failedDetails.filter(
          (detail) => !isTransientJudgeFailure(detail),
        );

        if (judged.transientExhausted) {
          throw new Error(
            `[certify-cd1-v3] Bloque ${blockIndex} no pudo verificarse: el juez IA falló por ` +
              `cuota/capacidad o respuesta inválida tras ${JUDGE_ONLY_MAX_RETRIES + 1} intentos ` +
              `de juez. Sesiones sin juzgar: ` +
              `${transientFailedDetails.map((detail) => detail.sessionNumber).join(', ') || 'ninguna'}. ` +
              `No se evictan redactores por fallos transitorios. Detalle: ` +
              `${JSON.stringify(transientFailedDetails).slice(0, 4_000)}`,
          );
        }

        const judgePassed =
          judgeResult.passed &&
          judgeResult.totalSessions === 18 &&
          judgeResult.judgedCount === judgeResult.totalSessions &&
          judgeResult.failedDetails.length === 0 &&
          judgeResult.verified100Percent === true;

        if (judgePassed) {
          semanticPassed = true;
          break;
        }

        const rejectionDumpPath = path.join(
          outDir,
          `judge-reject-block-${blockIndex}-attempt-${attempt}.json`,
        );
        fs.writeFileSync(
          rejectionDumpPath,
          JSON.stringify(
            {
              failedDetails: judgeResult.failedDetails,
              transientFailedDetails,
              contentFailedDetails,
              workbook: generatedWorkbook,
            },
            null,
            2,
          ),
          'utf8',
        );
        console.warn(
          `[certify-cd1-v3] Rechazo semántico del bloque ${blockIndex} guardado en ${rejectionDumpPath}`,
        );

        const failedSessions = contentFailedDetails.map((detail) => detail.sessionNumber);
        const affectedTypes = resolveWriterTypesForFailedSessions(
          generatedWorkbook,
          failedSessions,
        );
        if (affectedTypes.length === 0) {
          throw new Error(
            `[certify-cd1-v3] Bloque ${blockIndex} rechazado por el juez sin propietario identificable: ` +
              `failedSessions=${failedSessions.join(', ') || 'ninguna'}, ` +
              `failedDetails=${judgeResult.failedDetails.length}.`,
          );
        }
        if (attempt >= MAX_SEMANTIC_ATTEMPTS) {
          throw new Error(
            `[certify-cd1-v3] Bloque ${blockIndex} agot�� ${MAX_SEMANTIC_ATTEMPTS} intentos semǭnticos. ` +
              `�sltimo rechazo: sessions=${failedSessions.join(', ')}; ` +
              `redactores=${affectedTypes.join(', ')}; ` +
              `detalles=${JSON.stringify(judgeResult.failedDetails).slice(0, 12_000)}`,
          );
        }

        const failedDetails = contentFailedDetails;
        // Evita que auditor��as fallidas del juez (p. ej. 429) se hereden como rechazo
        // determinista al reutilizar redactores no afectados en el siguiente intento.
        clearFailedJudgeAudits(generatedWorkbook);
        previousWriterOutputs = buildWriterOutputsFromWorkbook(generatedWorkbook);
        surgicalSessionDirectivesByWriter = Object.fromEntries(
          affectedTypes.map((type) => [
            type,
            buildSemanticSessionDirectives(failedDetails, type, generatedWorkbook),
          ]),
        ) as Partial<Record<MissionWriterType, Map<number, string>>>;
        retryDirectivesByWriter = Object.fromEntries(
          affectedTypes.map((type) => [
            type,
            buildSemanticRetryDirective(failedDetails, type, generatedWorkbook),
          ]),
        ) as Partial<Record<MissionWriterType, string>>;
      }

      if (!semanticPassed || !workbook || !composedBlock || !judgeResult) {
        throw new Error(
          `[certify-cd1-v3] Bloque ${blockIndex} no alcanzó veredicto semántico aprobatorio.`,
        );
      }

      const finalWorkbook = workbook;
      const finalComposedBlock = composedBlock;
      const finalJudgeResult = judgeResult;

      const saveRes = await saveBlockWorkbook(planningId, blockIndex, finalWorkbook);
      if (!saveRes.success) {
        throw new Error(`Fallo al persistir bloque ${blockIndex}: ${saveRes.error || 'error desconocido'}`);
      }
      persistedBlocks.push(blockIndex);

      blockResults.push({
        blockIndex,
        blockKey: `block_${blockIndex}`,
        persistedVersion: saveRes.version,
        contractVersion: resolveWorkbookContractVersion(finalWorkbook),
        fullyV3: isWorkbookFullyV3(finalWorkbook),
        sessionsComposed: finalComposedBlock.sessions.length,
        droppedSessions: finalComposedBlock.dropped.length,
        judgeStatus: finalJudgeResult.summary.judgeStatus,
        judgeScore: finalJudgeResult.summary.score,
        judgedCount: finalJudgeResult.judgedCount,
        totalSessions: finalJudgeResult.totalSessions,
        verified100Percent: finalJudgeResult.verified100Percent,
        totalWords: finalWorkbook.totalWords,
        qualityScore: finalWorkbook.qualityScore,
        semanticAttempts: semanticAttemptsUsed,
      });
    }

    const postState = await inspectTargetState(planningId);
    const allBlocksV3 =
      postState.blocksSummary.length === 3 &&
      postState.blocksSummary.every(
        (b) => b.contractVersionResolved === 'v3' && b.fullyV3 && b.sessionsCount === 18,
      );
    const targetBlockKey =
      options.onlyBlock !== undefined ? `block_${options.onlyBlock}` : null;
    const targetBlockV3 = targetBlockKey
      ? postState.blocksSummary.some(
          (b) =>
            b.blockKey === targetBlockKey &&
            b.contractVersionResolved === 'v3' &&
            b.fullyV3 &&
            b.sessionsCount === 18,
        )
      : false;
    const postWbMap = (postState.rawPlanning.workbooks_json ?? {}) as Record<string, unknown>;
    const targetComposed = targetBlockKey
      ? composeStudentSessionsFromWorkbooks({
          uac_name: String(postState.rawPlanning.uac_name || ''),
          workbooks_json: { [targetBlockKey]: postWbMap[targetBlockKey] } as never,
        })
      : postState.composed;
    const verificationOk = targetBlockKey
      ? targetBlockV3 &&
        targetComposed.sessions.length === 18 &&
        targetComposed.dropped.length === 0
      : allBlocksV3 &&
        postState.composed.sessions.length === 54 &&
        postState.composed.dropped.length === 0;
    if (!verificationOk) {
      const postDroppedJson = JSON.stringify(targetComposed.dropped);
      console.error(
        `[certify-cd1-v3] Verificación post-apply en Neon falló (scope=${targetBlockKey ?? 'all'}, blocks=${postState.blocksSummary.length}, allV3=${allBlocksV3}, targetV3=${targetBlockV3}, composed=${targetComposed.sessions.length}, dropped=${targetComposed.dropped.length}): ${postDroppedJson}`,
      );
      throw new Error(
        `[certify-cd1-v3] Verificación post-apply en Neon falló: ` +
          `scope=${targetBlockKey ?? 'all'}, blocks=${postState.blocksSummary.length}, allV3=${allBlocksV3}, targetV3=${targetBlockV3}, ` +
          `composed=${targetComposed.sessions.length}, dropped=${targetComposed.dropped.length}, ` +
          `droppedDetails=${postDroppedJson}`,
      );
    }

    return {
      backup,
      dryRun,
      rollbackScope: ROLLBACK_SCOPE,
      unrevertedOperationalSideEffects: UNREVERTED_OPERATIONAL_SIDE_EFFECTS,
      recoveryPaths: {
        sqlRollbackPath: backup.sqlRollbackPath,
        jsonBackupPath: backup.jsonPath,
      },
      blockResults,
      postApplyDbVerification: {
        updatedAt: postState.rawPlanning.updated_at,
        ...postState.hashes,
        scope: targetBlockKey ?? 'all',
        targetBlockKey,
        targetBlockV3,
        blocksCount: postState.blocksSummary.length,
        allBlocksV3,
        blocks: postState.blocksSummary,
        composedSessions: postState.composed.sessions.length,
        droppedSessions: postState.composed.dropped.length,
        targetComposedSessions: targetComposed.sessions.length,
        targetDroppedSessions: targetComposed.dropped.length,
        planningExtrasCount: postState.extrasRows.length,
      },
    };
  } catch (err) {
    console.error(
      `[certify-cd1-v3] ERROR durante applyRegeneration (bloques persistidos=[${persistedBlocks.join(',')}]).`,
    );
    console.error(`[certify-cd1-v3] Rutas exactas de recuperación:`);
    console.error(`  - SQL rollback (${ROLLBACK_SCOPE}): ${backup.sqlRollbackPath}`);
    console.error(`  - JSON backup : ${backup.jsonPath}`);

    let autoRollback: RollbackExecutionResult | null = null;
    let autoRollbackError: string | null = null;
    try {
      autoRollback = await executeSqlRollbackTransaction({
        sqlRollbackPath: backup.sqlRollbackPath,
        planningId,
        expectedPgSha: preState.hashes.postgresWorkbooksTextSha256,
        expectedExtrasCount: preState.extrasRows.length,
        expectedUpdatedAtIso: preUpdatedAtIso,
        commit: true,
      });
      console.error(
        `[certify-cd1-v3] Auto-rollback transaccional COMMIT OK sobre plannings + planning_extras ` +
          `(pgSha=${autoRollback.verifiedInsideTransaction.pgWorkbooksTextSha256}, ` +
          `extras=${autoRollback.verifiedInsideTransaction.planningExtrasCount}). ` +
          `Efectos operacionales NO revertidos: ${UNREVERTED_OPERATIONAL_SIDE_EFFECTS.join('; ')}.`,
      );
    } catch (rollbackErr) {
      autoRollbackError =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      console.error(
        `[certify-cd1-v3] FALLÓ el auto-rollback transaccional: ${autoRollbackError}. ` +
          `Ejecuta manualmente el SQL en ${backup.sqlRollbackPath}.`,
      );
    }

    const baseMessage = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${baseMessage} | persistedBlocks=[${persistedBlocks.join(',')}] | ` +
        `sqlRollbackPath=${backup.sqlRollbackPath} | jsonBackupPath=${backup.jsonPath} | ` +
        `autoRollback=${autoRollback ? 'COMMITTED_OK' : `FAILED(${autoRollbackError})`}`,
    );
  }
}

async function certifyExistingBlock(
  planningId: string,
  outDir: string,
  blockIndex: number,
) {
  const preState = await inspectTargetState(planningId);
  const dryRun = await buildDryRunPlan(preState);
  if (!dryRun.gatesPassed) {
    console.error(
      `[certify-cd1-v3] ABORTADO FAIL-CLOSED previo al juez-existente: ${dryRun.failedGates.join(', ')}`,
    );
    process.exit(2);
  }

  const backup = writeBackupSnapshot(preState, outDir);
  const wbMap = (preState.rawPlanning.workbooks_json ?? {}) as Record<
    string,
    { current?: ActiveWorkTextbook } | undefined
  >;
  const blockKey = `block_${blockIndex}`;
  const workbook = wbMap[blockKey]?.current;
  if (!workbook) {
    throw new Error(`No existe workbook para ${blockKey}.`);
  }
  if (resolveWorkbookContractVersion(workbook) !== 'v3' || !isWorkbookFullyV3(workbook)) {
    throw new Error(`${blockKey} no es v3 completo; usa --apply --only-block ${blockIndex} para regenerarlo.`);
  }
  const plans = (workbook.missions ?? []).flatMap((mission) => mission?.sessionPlans ?? []);
  if (plans.length !== 18) {
    throw new Error(`${blockKey} tiene ${plans.length} sesiones; se esperaban 18.`);
  }

  let currentWorkbook = workbook;
  let judged = await judgeBlockWithTransientRetries(currentWorkbook, {
    teacherId: String(preState.rawPlanning.teacher_id || 'cli-certify'),
    uacName: String(preState.rawPlanning.uac_name || ''),
    forceRejudge: false,
  });
  let judgeResult = judged.judgeResult;
  let transientExhausted = judged.transientExhausted;
  let passed = isCertifiedSemanticJudgeResult(judgeResult, transientExhausted);

  if (
    !passed &&
    !transientExhausted &&
    judgeResult.failedDetails.length > 0 &&
    judgeResult.failedDetails.every((detail) => detail.layer === 'ai_judge')
  ) {
    for (let repairAttempt = 1; repairAttempt <= 2 && !passed; repairAttempt++) {
      const failedDetails = judgeResult.failedDetails;
      const affectedTypes = resolveWriterTypesForFailedSessions(
        currentWorkbook,
        failedDetails.map((detail) => detail.sessionNumber),
      );
      if (affectedTypes.length === 0) break;

      const previousWriterOutputs = buildWriterOutputsFromWorkbook(currentWorkbook);
      const surgicalSessionDirectivesByWriter = Object.fromEntries(
        affectedTypes.map((type) => [
          type,
          buildSemanticSessionDirectives(failedDetails, type, currentWorkbook),
        ]),
      ) as Partial<Record<MissionWriterType, Map<number, string>>>;
      const retryDirectivesByWriter = Object.fromEntries(
        affectedTypes.map((type) => [
          type,
          buildSemanticRetryDirective(failedDetails, type, currentWorkbook),
        ]),
      ) as Partial<Record<MissionWriterType, string>>;

      console.warn(
        `[certify-cd1-v3] Reparación quirúrgica ${repairAttempt}/2 de ${blockKey} ` +
          `(${affectedTypes.join(', ')}; sesiones ${failedDetails.map((detail) => detail.sessionNumber).join(', ')}).`,
      );

      try {
        const repaired = await generateBlockWorkTextbook(planningId, blockIndex, {
          persistWorkbook: false,
          allowCanonicalSeedReuse: false,
          expandDeficientSessions: false,
          maxBudgetMs: CERTIFY_MAX_BUDGET_MS,
          previousWriterOutputs,
          surgicalSessionDirectivesByWriter,
          retryDirectivesByWriter,
        });
        if (resolveWorkbookContractVersion(repaired) !== 'v3' || !isWorkbookFullyV3(repaired)) {
          throw new Error(`${blockKey} reparado no es v3 completo.`);
        }
        const repairedComposed = composeStudentSessionsFromWorkbooks({
          uac_name: String(preState.rawPlanning.uac_name || ''),
          workbooks_json: { [blockKey]: { current: repaired } },
        });
        if (
          repairedComposed.dropped.length > 0 ||
          repairedComposed.sessions.length !== 18
        ) {
          throw new Error(
            `${blockKey} reparado no compone 18 sesiones ` +
              `(sessions=${repairedComposed.sessions.length}, dropped=${repairedComposed.dropped.length}).`,
          );
        }

        currentWorkbook = repaired;
        judged = await judgeBlockWithTransientRetries(currentWorkbook, {
          teacherId: String(preState.rawPlanning.teacher_id || 'cli-certify'),
          uacName: String(preState.rawPlanning.uac_name || ''),
          forceRejudge: false,
        });
        judgeResult = judged.judgeResult;
        transientExhausted = judged.transientExhausted;
        passed = isCertifiedSemanticJudgeResult(judgeResult, transientExhausted);
        if (!passed) {
          console.warn(
            `[certify-cd1-v3] Reparación ${repairAttempt} de ${blockKey} no aprobó: ` +
              `judged=${judgeResult.judgedCount}/${judgeResult.totalSessions}, ` +
              `failed=${judgeResult.failedDetails.length}.`,
          );
        }
      } catch (error) {
        console.warn(
          `[certify-cd1-v3] Reparación ${repairAttempt} de ${blockKey} falló antes del juez: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
    }
  }

  const rejectionPath = path.join(outDir, `judge-existing-block-${blockIndex}.json`);
  if (!passed) {
    fs.writeFileSync(
      rejectionPath,
      JSON.stringify(
        {
          transientExhausted,
          failedDetails: judgeResult.failedDetails,
          summary: judgeResult.summary,
          workbook: currentWorkbook,
        },
        null,
        2,
      ),
      'utf8',
    );
    throw new Error(
      `[certify-cd1-v3] ${blockKey} no certificó con juez-existente: ` +
        `judged=${judgeResult.judgedCount}/${judgeResult.totalSessions}, ` +
        `failed=${judgeResult.failedDetails.length}, transientExhausted=${transientExhausted}. ` +
        `Detalle: ${rejectionPath}`,
    );
  }

  const saveRes = await saveBlockWorkbook(planningId, blockIndex, currentWorkbook);
  if (!saveRes.success) {
    throw new Error(`Fallo al persistir ${blockKey}: ${saveRes.error || 'error desconocido'}`);
  }

  const postState = await inspectTargetState(planningId);
  const postBlock = postState.blocksSummary.find((b) => b.blockKey === blockKey);
  const postWbMap = (postState.rawPlanning.workbooks_json ?? {}) as Record<
    string,
    { current?: ActiveWorkTextbook } | undefined
  >;
  const postWorkbook = postWbMap[blockKey]?.current;
  const postQuality = postWorkbook?.qualitySummary;
  const postComposed = composeStudentSessionsFromWorkbooks({
    uac_name: String(postState.rawPlanning.uac_name || ''),
    workbooks_json: { [blockKey]: postWbMap[blockKey] } as never,
  });
  const certified =
    postBlock?.contractVersionResolved === 'v3' &&
    postBlock.fullyV3 === true &&
    postBlock.sessionsCount === 18 &&
    postQuality?.judgeStatus === 'judged' &&
    postQuality?.totalSessions === 18 &&
    postQuality?.passed === true &&
    postComposed.sessions.length === 18 &&
    postComposed.dropped.length === 0;
  if (!certified) {
    throw new Error(
      `[certify-cd1-v3] Verificación post-juez falló para ${blockKey}: ` +
        `contract=${postBlock?.contractVersionResolved}, fullyV3=${postBlock?.fullyV3}, ` +
        `sessions=${postBlock?.sessionsCount}, judgeStatus=${postQuality?.judgeStatus}, ` +
        `composed=${postComposed.sessions.length}, dropped=${postComposed.dropped.length}.`,
    );
  }

  return {
    mode: 'JUDGE_EXISTING',
    blockIndex,
    blockKey,
    backup,
    judge: {
      judgedCount: judgeResult.judgedCount,
      totalSessions: judgeResult.totalSessions,
      cachedJudgedCount: judgeResult.cachedJudgedCount,
      judgeStatus: judgeResult.summary.judgeStatus,
      score: judgeResult.summary.score,
      verified100Percent: judgeResult.verified100Percent,
    },
    savedVersion: saveRes.version,
    postApplyDbVerification: {
      updatedAt: postState.rawPlanning.updated_at,
      ...postState.hashes,
      blockKey,
      contractVersion: postBlock?.contractVersionResolved,
      fullyV3: postBlock?.fullyV3,
      sessionsCount: postBlock?.sessionsCount,
      judgeStatus: postQuality?.judgeStatus,
      composedSessions: postComposed.sessions.length,
      droppedSessions: postComposed.dropped.length,
      planningExtrasCount: postState.extrasRows.length,
    },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const planningIdx = argv.indexOf('--planning-id');
  const planningId =
    planningIdx !== -1 && argv[planningIdx + 1] ? argv[planningIdx + 1]! : TARGET_CD1_ID;
  const outIdx = argv.indexOf('--out-dir');
  const outDir =
    outIdx !== -1 && argv[outIdx + 1] ? path.resolve(argv[outIdx + 1]!) : DEFAULT_BACKUP_DIR;
  const reportIdx = argv.indexOf('--report-out');
  const reportOut =
    reportIdx !== -1 && argv[reportIdx + 1] ? path.resolve(argv[reportIdx + 1]!) : null;
  const onlyBlockIdx = argv.indexOf('--only-block');
  const onlyBlock =
    onlyBlockIdx !== -1 && argv[onlyBlockIdx + 1] !== undefined
      ? Number(argv[onlyBlockIdx + 1])
      : undefined;

  const rollbackSqlIdx = argv.indexOf('--rollback-sql');
  const rollbackSqlArg =
    rollbackSqlIdx !== -1 && argv[rollbackSqlIdx + 1]
      ? path.resolve(argv[rollbackSqlIdx + 1]!)
      : null;

  const doApply = argv.includes('--apply');
  const doJudgeExisting = argv.includes('--judge-existing');
  const confirmWrite = argv.includes('--confirm-write');
  const doBackup = argv.includes('--backup');
  const doDryRun = argv.includes('--dry-run');
  const doTestRollback = argv.includes('--test-rollback');

  if (!doBackup && !doDryRun && !doApply && !doJudgeExisting && !doTestRollback) {
    console.error(
      'Uso: npx tsx scripts/certify-cd1-v3.ts [--backup] [--dry-run] [--test-rollback [--rollback-sql <archivo.sql>]] [--apply --confirm-write [--only-block 0|1|2]] [--judge-existing --confirm-write --only-block 0|1|2] [--planning-id <id>] [--out-dir <dir_fuera_repo>] [--report-out <archivo.json>]',
    );
    process.exit(1);
  }

  if (
    onlyBlock !== undefined &&
    (!Number.isInteger(onlyBlock) || onlyBlock < 0 || onlyBlock > 2)
  ) {
    console.error('[certify-cd1-v3] --only-block debe ser 0, 1 o 2.');
    process.exit(1);
  }

  if (doApply && !confirmWrite) {
    console.error('[certify-cd1-v3] --apply requiere --confirm-write explícito para mutar Neon.');
    process.exit(1);
  }

  if (doJudgeExisting && !confirmWrite) {
    console.error(
      '[certify-cd1-v3] --judge-existing requiere --confirm-write porque persiste auditorías en Neon.',
    );
    process.exit(1);
  }

  if (doJudgeExisting && onlyBlock === undefined) {
    console.error('[certify-cd1-v3] --judge-existing requiere --only-block 0|1|2.');
    process.exit(1);
  }

  if (doApply && doJudgeExisting) {
    console.error('[certify-cd1-v3] Usa --apply o --judge-existing, no ambos.');
    process.exit(1);
  }

  if (doTestRollback && !doBackup && !rollbackSqlArg) {
    console.error(
      '[certify-cd1-v3] --test-rollback requiere --backup o --rollback-sql <archivo.sql>.',
    );
    process.exit(1);
  }

  if (doJudgeExisting) {
    const result = await certifyExistingBlock(planningId, outDir, onlyBlock!);
    const outJson = JSON.stringify(result, null, 2);
    if (reportOut) {
      fs.mkdirSync(path.dirname(reportOut), { recursive: true });
      fs.writeFileSync(reportOut, outJson, 'utf8');
    }
    console.log(outJson);
    return;
  }

  if (doApply) {
    const result = await applyRegeneration(planningId, outDir, { onlyBlock });
    const outJson = JSON.stringify(result, null, 2);
    if (reportOut) {
      fs.mkdirSync(path.dirname(reportOut), { recursive: true });
      fs.writeFileSync(reportOut, outJson, 'utf8');
    }
    console.log(outJson);
    return;
  }

  const state = await inspectTargetState(planningId);
  const backup = doBackup ? writeBackupSnapshot(state, outDir) : null;
  const rollbackSqlToTest = rollbackSqlArg ?? backup?.sqlRollbackPath ?? null;
  const rollbackTest =
    doTestRollback && rollbackSqlToTest
      ? await executeSqlRollbackTransaction({
          sqlRollbackPath: rollbackSqlToTest,
          planningId,
          expectedPgSha: state.hashes.postgresWorkbooksTextSha256,
          expectedExtrasCount: state.extrasRows.length,
          expectedUpdatedAtIso: new Date(
            state.rawPlanning.updated_at as string | Date,
          ).toISOString(),
          commit: false,
        })
      : null;
  const dryRun = doDryRun ? await buildDryRunPlan(state) : null;

  const output = {
    target: {
      planningId: state.rawPlanning.id,
      uacName: state.rawPlanning.uac_name,
      semester: state.rawPlanning.semester,
      component: state.rawPlanning.component,
      status: state.rawPlanning.status,
      updatedAt: state.rawPlanning.updated_at,
    },
    currentDbState: {
      ...state.hashes,
      blocks: state.blocksSummary,
      composedSessions: state.composed.sessions.length,
      droppedSessions: state.composed.dropped.length,
      planningExtrasCount: state.extrasRows.length,
      editorialBooksCount: state.editorialBooksRows.length,
      generationJobsCount: state.jobsRows.length,
    },
    backup,
    rollbackTest,
    dryRun,
  };

  const outJson = JSON.stringify(output, null, 2);
  if (reportOut) {
    fs.mkdirSync(path.dirname(reportOut), { recursive: true });
    fs.writeFileSync(reportOut, outJson, 'utf8');
  }
  console.log(outJson);

  if (
    rollbackTest &&
    (!rollbackTest.verifiedInsideTransaction.pgShaMatchesBackup ||
      !rollbackTest.verifiedInsideTransaction.extrasCountMatchesBackup ||
      rollbackTest.postTransactionCheck.dbUntouchedAfterRollback !== true)
  ) {
    console.error('[certify-cd1-v3] TEST ROLLBACK FAIL-CLOSED: verificación transaccional falló.');
    process.exit(2);
  }

  if (dryRun && !dryRun.gatesPassed) {
    console.error(
      `[certify-cd1-v3] DRY-RUN FAIL-CLOSED: fallaron gates -> ${dryRun.failedGates.join(', ')}`,
    );
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('Error en certify-cd1-v3:', err);
  process.exit(1);
});
