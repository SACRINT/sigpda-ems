/**
 * apply-pr51-planning-extras-types.mjs
 * Runner controlado para `scripts/migrations/2026-12-pr51-planning-extras-types.sql`.
 *
 * Modos:
 *   --dry-run            Solo lectura: inspecciona constraint actual y tipos presentes en BD.
 *   --test-rollback      Ejecuta el SQL dentro de BEGIN ... ROLLBACK, prueba los 21 tipos + rechazo 23514 y revierte.
 *   --apply --confirm-write   Aplica permanentemente el constraint en PostgreSQL y verifica los 21 valores.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';
import pg from 'pg';

const EXPECTED_21_TYPES = [
  'rubric',
  'checklist',
  'material',
  'lesson_plan',
  'practice_guide',
  'teacher_guide',
  'visual',
  'evaluation',
  'observation_guide',
  'scale',
  'bitacora',
  'portfolio',
  'case_guide',
  'validation_matrix',
  'metacognitive_diary',
  'exit_ticket',
  'exam',
  'anecdotal_record',
  'debate_guide',
  'safety_checklist',
  'graphic_organizer_matrix',
];

function extractTypesFromConstraintDef(def) {
  if (!def) return [];
  return Array.from(def.matchAll(/'([a-z0-9_]+)'::text/g)).map((m) => m[1]);
}

async function readConstraintState(client) {
  const res = await client.query(
    `SELECT conrelid::regclass::text AS table_name,
            pg_get_constraintdef(oid) AS constraint_def
     FROM pg_constraint
     WHERE conname = 'planning_extras_type_check'
     LIMIT 1`
  );
  const row = res.rows[0] || null;
  return {
    tableName: row?.table_name || null,
    constraintDef: row?.constraint_def || null,
    types: extractTypesFromConstraintDef(row?.constraint_def || null),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const isApply = args.has('--apply');
  const confirmWrite = args.has('--confirm-write');
  const isTestRollback = args.has('--test-rollback');

  if (isApply && !confirmWrite) {
    console.error('❌ --apply requiere --confirm-write explícito para mutar PostgreSQL.');
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('❌ DATABASE_URL no encontrada.');
    process.exit(1);
  }

  const sqlPath = resolve(process.cwd(), 'scripts/migrations/2026-12-pr51-planning-extras-types.sql');
  const rawSql = readFileSync(sqlPath, 'utf8');
  const innerSql = rawSql
    .replace(/^\s*BEGIN\s*;\s*$/gim, '')
    .replace(/^\s*COMMIT\s*;\s*$/gim, '')
    .trim();

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();

  let txOpen = false;
  try {
    const before = await readConstraintState(client);
    const countBeforeRes = await client.query(`SELECT COUNT(*)::int AS count FROM public.planning_extras`);
    const rowCountBefore = Number(countBeforeRes.rows[0]?.count ?? 0);
    const distinctRes = await client.query(
      `SELECT type, COUNT(*)::int AS count FROM public.planning_extras GROUP BY type ORDER BY type`
    );

    console.log(JSON.stringify({
      mode: isApply ? 'apply' : isTestRollback ? 'test-rollback' : 'dry-run',
      tableName: before.tableName,
      currentTypesCount: before.types.length,
      currentTypes: before.types,
      expectedTypesCount: EXPECTED_21_TYPES.length,
      missingTypes: EXPECTED_21_TYPES.filter((t) => !before.types.includes(t)),
      rowCountBefore,
      existingRowsByType: distinctRes.rows,
    }, null, 2));

    if (!isApply && !isTestRollback) {
      return;
    }

    await client.query('BEGIN');
    txOpen = true;
    await client.query(innerSql);

    const expectedSet = new Set(EXPECTED_21_TYPES);
    const updated = await readConstraintState(client);
    const missingAfter = EXPECTED_21_TYPES.filter((t) => !updated.types.includes(t));
    const unexpectedAfter = updated.types.filter((t) => !expectedSet.has(t));
    if (missingAfter.length > 0 || unexpectedAfter.length > 0 || updated.types.length !== EXPECTED_21_TYPES.length) {
      throw new Error(
        `Constraint tras DDL inválido: encontrados ${updated.types.length} tipos; faltan [${missingAfter.join(', ')}]; sobran [${unexpectedAfter.join(', ')}]`
      );
    }

    if (isTestRollback) {
      const sampleRes = await client.query(`SELECT id FROM public.plannings ORDER BY created_at DESC LIMIT 1`);
      const samplePlanningId = sampleRes.rows[0]?.id;
      if (!samplePlanningId) {
        throw new Error('No existe ninguna planeación muestra en BD para validar inserts en ROLLBACK.');
      }

      for (const t of EXPECTED_21_TYPES) {
        await client.query('SAVEPOINT sp_valid');
        await client.query(
          `INSERT INTO public.planning_extras (planning_id, type, title, key_index, content_text) VALUES ($1::uuid, $2, $3, 0, $4)`,
          [samplePlanningId, t, `__PR51_VERIFY_${t}`, `Verificación transaccional ${t}`]
        );
        await client.query('RELEASE SAVEPOINT sp_valid');
      }

      let invalidSqlState = null;
      await client.query('SAVEPOINT sp_invalid');
      try {
        await client.query(
          `INSERT INTO public.planning_extras (planning_id, type, title, key_index, content_text) VALUES ($1::uuid, $2, $3, 0, $4)`,
          [samplePlanningId, '__invalid_pr51_type__', '__PR51_VERIFY_INVALID', 'Debe fallar 23514']
        );
      } catch (err) {
        invalidSqlState = err?.code || String(err);
        await client.query('ROLLBACK TO SAVEPOINT sp_invalid');
      }

      if (invalidSqlState !== '23514') {
        throw new Error(`Se esperaba SQLSTATE 23514 para tipo inválido, recibido: ${invalidSqlState}`);
      }

      await client.query('ROLLBACK');
      txOpen = false;
      const afterRollback = await readConstraintState(client);
      const countAfterRes = await client.query(`SELECT COUNT(*)::int AS count FROM public.planning_extras`);
      const rowCountAfter = Number(countAfterRes.rows[0]?.count ?? -1);
      if (rowCountAfter !== rowCountBefore) {
        throw new Error(`Rollback inconsistente: rowCountBefore=${rowCountBefore} !== rowCountAfter=${rowCountAfter}`);
      }
      const beforeSet = new Set(before.types);
      const afterSet = new Set(afterRollback.types);
      const rollbackSetMatches =
        beforeSet.size === afterSet.size && [...beforeSet].every((t) => afterSet.has(t));
      if (!rollbackSetMatches) {
        throw new Error(
          `Rollback inconsistente en set de tipos: before=[${before.types.join(', ')}] !== after=[${afterRollback.types.join(', ')}]`
        );
      }
      console.log('✅ ROLLBACK OK · Constraint y filas preservados sin cambios en Neon:', {
        validTypesTested: EXPECTED_21_TYPES.length,
        invalidTypeSqlState: invalidSqlState,
        postRollbackTypesCount: afterRollback.types.length,
        rowCountBefore,
        rowCountAfter,
      });
      return;
    }

    await client.query('COMMIT');
    txOpen = false;
    const afterCommit = await readConstraintState(client);
    const commitMissing = EXPECTED_21_TYPES.filter((t) => !afterCommit.types.includes(t));
    const commitExtra = afterCommit.types.filter((t) => !expectedSet.has(t));
    if (
      commitMissing.length > 0 ||
      commitExtra.length > 0 ||
      afterCommit.types.length !== EXPECTED_21_TYPES.length
    ) {
      throw new Error(
        `Constraint tras COMMIT no coincide 1:1 con 21 tipos (${afterCommit.types.length} encontrados): faltan [${commitMissing.join(', ')}]; sobran [${commitExtra.join(', ')}]`
      );
    }
    console.log('✅ MIGRACIÓN APLICADA Y VERIFICADA:', {
      typesCount: afterCommit.types.length,
      types: afterCommit.types,
    });
  } finally {
    if (txOpen) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ Error en apply-pr51-planning-extras-types:', err);
  process.exit(1);
});
