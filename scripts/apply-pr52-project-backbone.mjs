#!/usr/bin/env node
import { readFileSync } from 'fs';
import { resolve } from 'path';
import pg from 'pg';

const args = new Set(process.argv.slice(2));
const isApply = args.has('--apply');
const isTestRollback = args.has('--test-rollback');
const hasConfirmWrite = args.has('--confirm-write');

if (isApply && !hasConfirmWrite) {
  console.error('❌ --apply requiere también --confirm-write para evitar escritura accidental.');
  process.exit(1);
}

async function readColumnState(client) {
  const res = await client.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'plannings'
      AND column_name = 'project_backbone_json'
    LIMIT 1
  `);
  return res.rows[0] || null;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('❌ DATABASE_URL no encontrada.');
    process.exit(1);
  }

  const sqlPath = resolve(process.cwd(), 'scripts/migrations/2026-12-pr52-project-backbone.sql');
  const rawSql = readFileSync(sqlPath, 'utf8');
  const innerSql = rawSql
    .replace(/^\s*BEGIN\s*;\s*$/gim, '')
    .replace(/^\s*COMMIT\s*;\s*$/gim, '')
    .trim();

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();

  let txOpen = false;
  try {
    const beforeCol = await readColumnState(client);
    const countBeforeRes = await client.query(`SELECT COUNT(*)::int AS count FROM public.plannings`);
    const rowCountBefore = Number(countBeforeRes.rows[0]?.count ?? 0);

    console.log(JSON.stringify({
      mode: isApply ? 'apply' : isTestRollback ? 'test-rollback' : 'dry-run',
      tableName: 'plannings',
      columnExists: Boolean(beforeCol),
      columnState: beforeCol,
      rowCountBefore,
    }, null, 2));

    if (!isApply && !isTestRollback) {
      return;
    }

    await client.query('BEGIN');
    txOpen = true;
    await client.query(innerSql);

    const updatedCol = await readColumnState(client);
    if (!updatedCol || updatedCol.data_type !== 'jsonb') {
      throw new Error(`Columna project_backbone_json ausente o tipo inesperado tras DDL: ${JSON.stringify(updatedCol)}`);
    }

    if (isTestRollback) {
      const sampleRes = await client.query(`SELECT id FROM public.plannings ORDER BY created_at DESC LIMIT 1`);
      const sampleId = sampleRes.rows[0]?.id;
      if (sampleId) {
        const samplePayload = {
          version: 'v1',
          planningId: sampleId,
          contentHash: 'pr52-rollback-verify',
          semesterProjectTitle: 'Proyecto Integrador Semestral (Verificación Rollback)',
          paecAlignmentSummary: 'Prueba transaccional sin persistencia',
          semesterMilestones: ['Hito 1', 'Hito 2', 'Hito 3'],
          slices: [],
          generatedAt: '2026-12-04T00:00:00.000Z',
        };
        await client.query('SAVEPOINT sp_pr52_write');
        await client.query(
          `UPDATE public.plannings SET project_backbone_json = $2::jsonb WHERE id = $1::uuid`,
          [sampleId, JSON.stringify(samplePayload)]
        );
        const verifyWrite = await client.query(
          `SELECT project_backbone_json->>'version' AS v FROM public.plannings WHERE id = $1::uuid`,
          [sampleId]
        );
        if (verifyWrite.rows[0]?.v !== 'v1') {
          throw new Error('No se pudo leer project_backbone_json dentro de la transacción de prueba.');
        }
        await client.query('ROLLBACK TO SAVEPOINT sp_pr52_write');
      }

      await client.query('ROLLBACK');
      txOpen = false;
      const afterCol = await readColumnState(client);
      const countAfterRes = await client.query(`SELECT COUNT(*)::int AS count FROM public.plannings`);
      const rowCountAfter = Number(countAfterRes.rows[0]?.count ?? -1);
      if (rowCountAfter !== rowCountBefore) {
        throw new Error(`Rollback inconsistente: rowCountBefore=${rowCountBefore} !== rowCountAfter=${rowCountAfter}`);
      }
      if (Boolean(afterCol) !== Boolean(beforeCol)) {
        throw new Error(`Rollback inconsistente en esquema: before=${Boolean(beforeCol)} !== after=${Boolean(afterCol)}`);
      }
      console.log('✅ ROLLBACK OK · Esquema y filas preservados sin cambios en Neon:', {
        ddlVerifiedInsideTx: true,
        postRollbackColumnExists: Boolean(afterCol),
        rowCountBefore,
        rowCountAfter,
      });
      return;
    }

    await client.query('COMMIT');
    txOpen = false;
    const afterCommitCol = await readColumnState(client);
    if (!afterCommitCol || afterCommitCol.data_type !== 'jsonb') {
      throw new Error(`Columna inválida tras COMMIT: ${JSON.stringify(afterCommitCol)}`);
    }
    console.log('✅ MIGRACIÓN PR 5.2 APLICADA Y VERIFICADA:', afterCommitCol);
  } catch (err) {
    if (txOpen) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ Error en migración PR 5.2:', err);
  process.exit(1);
});
