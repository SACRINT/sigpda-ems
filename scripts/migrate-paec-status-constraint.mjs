/**
 * scripts/migrate-paec-status-constraint.mjs
 * Migración idempotente PAEC P0.2: actualiza el constraint `paec_projects_status_check`
 * para soportar `'draft'`, `'in_progress'`, `'incomplete'` y `'completed'` (alineado a `PaecStatus`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envLocalPath = path.resolve(__dirname, '../.env.local');
const envPath = path.resolve(__dirname, '../.env');
for (const candidate of [envLocalPath, envPath]) {
  if (!process.env.DATABASE_URL && fs.existsSync(candidate)) {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(candidate);
    } else {
      const envText = fs.readFileSync(candidate, 'utf-8');
      for (const line of envText.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:export\s+)?([^#=]+?)\s*=\s*(.*)$/);
        if (match) {
          const key = match[1].trim();
          let val = match[2].trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) process.env[key] = val;
        }
      }
    }
  }
}

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) {
  console.error('❌ DATABASE_URL is not defined');
  process.exit(1);
}

const sql = neon(DB_URL);

async function run() {
  console.log('--- Migrando constraint paec_projects_status_check en paec_projects ---');

  // Normalizar cualquier fila anómala previa antes de aplicar el nuevo CHECK
  await sql`
    UPDATE paec_projects
    SET status = 'draft'
    WHERE status IS NULL
       OR status NOT IN ('draft', 'in_progress', 'incomplete', 'completed')
  `;

  await sql`ALTER TABLE paec_projects DROP CONSTRAINT IF EXISTS paec_projects_status_check`;
  await sql`
    ALTER TABLE paec_projects
    ADD CONSTRAINT paec_projects_status_check
    CHECK (status IN ('draft', 'in_progress', 'incomplete', 'completed'))
  `;

  const verified = await sql`
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'paec_projects'::regclass
      AND conname = 'paec_projects_status_check'
  `;
  console.log('Constraint verificado:', verified);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error en migración paec_projects_status_check:', err);
    process.exit(1);
  });
