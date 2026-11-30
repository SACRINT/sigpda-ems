/**
 * scripts/backfill-paec-normalization.ts — Backfill idempotente y determinista (sin LLM)
 * para limpiar fases heredadas (`Propósito 0`, `[N]`, `"Contenido formativo"`, `STCAM`,
 * `"Progresiórc"`, `[Contenidos: ...]`) en `paec_projects`.
 *
 * Uso:
 *  - Solo vista previa (default seguro): `npx tsx scripts/backfill-paec-normalization.ts`
 *  - Filtrado por IDs:                  `npx tsx scripts/backfill-paec-normalization.ts --ids=uuid1,uuid2`
 *  - Aplicar cambios reales:            `npx tsx scripts/backfill-paec-normalization.ts --ids=uuid1,uuid2 --apply`
 *
 * Nunca muta proyectos históricos protegidos salvo que se pase `--include-legacy`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  applyPaecNormalizedFields,
  getProgramsCatalogForPaec,
  mapRawPaecProject,
  sql,
} from '../src/lib/db';
import { SCHOOL_YEAR } from '../src/lib/config';
import { calculateGlobalPaecScore } from '../src/lib/paec-quality-gate';
import {
  inspectPaecProjectCleanliness,
  normalizePaecProject,
} from '../src/lib/paec/normalize-project';

const PROTECTED_LEGACY_IDS = new Set([
  '97cb4682-3809-4579-b303-a7ade0d9be67',
  '8b66ceb0-e6a8-4625-a9b4-c5b6ab3ec27c',
]);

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

function parseIdsArg(argv: string[]): string[] | null {
  const arg = argv.find((a) => a.startsWith('--ids='));
  if (!arg) return null;
  return arg
    .slice('--ids='.length)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  loadEnvLocalIfNeeded();
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const includeLegacy = argv.includes('--include-legacy');
  const explicitIds = parseIdsArg(argv);

  console.log(`=== PAEC Backfill Determinista (${apply ? 'APPLY' : 'DRY-RUN'}) ===`);

  const catalog = await getProgramsCatalogForPaec([1, 2, 3, 4, 5, 6]);
  const rows = (await sql()`
    SELECT *
    FROM paec_projects
    ORDER BY updated_at DESC
  `) as Record<string, unknown>[];

  const candidates = rows.filter((r) => {
    const id = String(r.id);
    if (explicitIds && !explicitIds.includes(id)) return false;
    if (!includeLegacy && PROTECTED_LEGACY_IDS.has(id)) {
      console.log(`[SKIP protected historical] ${id}`);
      return false;
    }
    return true;
  });

  let touched = 0;
  for (const raw of candidates) {
    const project = mapRawPaecProject(raw);
    if (!project) continue;

    const issuesBefore = inspectPaecProjectCleanliness(project);
    const norm = normalizePaecProject(project, {
      mode: 'persist',
      catalog,
      cicloEscolar: SCHOOL_YEAR,
    });

    const terminalStep = project.cycleType === 'A' ? 8 : 9;
    const needsStatusPromotion = project.status === 'draft' && project.currentStep >= terminalStep;

    if (norm.changedFields.length === 0 && issuesBefore.length === 0 && !needsStatusPromotion) {
      console.log(`[CLEAN] ${project.id} (${project.projectName.slice(0, 40)})`);
      continue;
    }

    const auditBefore = calculateGlobalPaecScore(project);
    const auditAfter = calculateGlobalPaecScore(norm.project);
    const issuesAfter = inspectPaecProjectCleanliness(norm.project);

    console.log(
      `[${apply ? 'APPLY' : 'PREVIEW'}] ${project.id} (${project.projectName.slice(0, 42)}) | issues ${issuesBefore.length} -> ${issuesAfter.length} | changes=${norm.changes.length}${needsStatusPromotion ? ' | status draft->completed' : ''} | fields=[${norm.changedFields.join(', ')}] | score ${auditBefore.score}% (${auditBefore.totalScore}/${auditBefore.criterios.length * 4}) -> ${auditAfter.score}% (${auditAfter.totalScore}/${auditAfter.criterios.length * 4})`
    );
    norm.changes.slice(0, 5).forEach((ch) => {
      console.log(`   - ${ch.section}[${ch.rowIndex}].${ch.field} (${ch.semester}° ${ch.uac}): "${ch.before.slice(0, 70)}" => "${ch.after.slice(0, 70)}"`);
    });
    if (norm.changes.length > 5) {
      console.log(`   ... (+${norm.changes.length - 5} cambio(s) adicionales)`);
    }

    if (issuesAfter.length > 0) {
      console.error(`  [ERROR] Quedaron ${issuesAfter.length} defecto(s) sin limpiar en ${project.id}:`, issuesAfter.slice(0, 5));
      process.exitCode = 1;
      continue;
    }

    if (apply && (norm.changedFields.length > 0 || needsStatusPromotion)) {
      const shouldUpdateAudit = project.status === 'completed' || project.currentStep >= terminalStep;
      await applyPaecNormalizedFields(project.id, project.teacherId, {
        ...(norm.changedFields.includes('fase2_mapeo') ? { fase2Mapeo: norm.project.fase2Mapeo as object[] } : {}),
        ...(norm.changedFields.includes('fase2_detalle_curricular')
          ? { fase2DetalleCurricular: norm.project.fase2DetalleCurricular as object[] }
          : {}),
        ...(norm.changedFields.includes('fase3_plan_operativo_a')
          ? { fase3PlanOperativoA: norm.project.fase3PlanOperativoA as object[] }
          : {}),
        ...(norm.changedFields.includes('fase3_plan_operativo_b')
          ? { fase3PlanOperativoB: norm.project.fase3PlanOperativoB as object[] }
          : {}),
        ...(norm.changedFields.includes('fase2_plan_operativo')
          ? { fase2PlanOperativo: norm.project.fase2PlanOperativo as object }
          : {}),
        ...(shouldUpdateAudit ? { qualityAudit: auditAfter } : {}),
      });
      touched++;
    }
  }

  console.log(`\nFinalizado. Proyectos ${apply ? `actualizados=${touched}` : `candidatos revisados=${candidates.length}`}.`);
}

main().catch((err) => {
  console.error('Error en backfill-paec-normalization:', err);
  process.exit(1);
});
