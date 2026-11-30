/**
 * scripts/verify-paec-cleanliness.ts — Gate anti-contaminación MCCEMS para CI y monitoreo en vivo.
 * Uso:
 *  - Modo CI offline (fixtures/constantes): `npx tsx scripts/verify-paec-cleanliness.ts`
 *  - Modo vivo Neon (opcional `--live`):    `npx tsx scripts/verify-paec-cleanliness.ts --live`
 */

import fs from 'node:fs';
import path from 'node:path';
import { inspectPaecProjectCleanliness } from '../src/lib/paec/normalize-project';
import { GOLDEN_PAEC_PROJECT } from '../tests/fixtures/paec-pmc-golden/fixtures';

function loadEnvLocalIfNeeded(): void {
  if (process.env.DATABASE_URL) return;
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const live = argv.includes('--live');
  let failures = 0;

  // 1. Verificar fixture golden congelado
  const goldenIssues = inspectPaecProjectCleanliness(GOLDEN_PAEC_PROJECT);
  console.log(`[cleanliness] GOLDEN_PAEC_PROJECT issues=${goldenIssues.length}`);
  if (goldenIssues.length > 0) {
    failures++;
    goldenIssues.slice(0, 10).forEach((iss) => console.error('  FAIL GOLDEN:', iss));
  }

  // 2. Verificar ausencia de strings contaminantes en componentes UI / schemas PAEC
  const filesToScan = [
    'src/lib/paec/export-semantic-gate.ts',
    'src/lib/ai-schemas.ts',
    'src/app/[locale]/paec/nuevo/steps/PaecStep3Mapeo.tsx',
    'src/components/paec/PaecStepQualityAuditBadge.tsx',
  ];
  for (const rel of filesToScan) {
    const abs = path.resolve(process.cwd(), rel);
    const text = fs.readFileSync(abs, 'utf8');
    if (rel.endsWith('export-semantic-gate.ts') && text.includes('Saberes contextualizados de ')) {
      console.error(`  FAIL ${rel}: contiene placeholder "Saberes contextualizados de ..."`);
      failures++;
    }
    if (rel.endsWith('ai-schemas.ts') && /topic:\s*z\.string\(\)\.default\(['"]Contenido formativo['"]\)/.test(text)) {
      console.error(`  FAIL ${rel}: aún usa default "Contenido formativo" en MapeoRowSchema`);
      failures++;
    }
  }

  // 3. Opcional: inspección solo-lectura de proyectos en Neon
  if (live) {
    loadEnvLocalIfNeeded();
    const { sql, mapRawPaecProject } = await import('../src/lib/db');
    const rows = (await sql()`
      SELECT *
      FROM paec_projects
      ORDER BY updated_at DESC
    `) as Record<string, unknown>[];

    for (const raw of rows) {
      const proj = mapRawPaecProject(raw);
      if (!proj) continue;
      const issues = inspectPaecProjectCleanliness(proj);
      console.log(
        `[cleanliness:live] ${proj.id} (${proj.status}, step=${proj.currentStep}) issues=${issues.length}`
      );
      issues.slice(0, 5).forEach((iss) =>
        console.log(`   - ${iss.section}[${iss.rowIndex}].${iss.field} (${iss.type}): ${iss.sample}`)
      );
    }
  }

  if (failures > 0) {
    process.exit(1);
  }
  console.log('[cleanliness] OK — 0 defectos en gates offline.');
}

main().catch((err) => {
  console.error('Error en verify-paec-cleanliness:', err);
  process.exit(1);
});
