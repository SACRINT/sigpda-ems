#!/usr/bin/env node
/**
 * audit-editorial-quality.ts — Auditoría de Solo Lectura de Calidad Editorial (Baseline v2/v3)
 * SIGPDA-EMS · PR 4.7.1
 *
 * Uso:
 *   npx tsx scripts/audit-editorial-quality.ts --planning-id 72c2df6d-0d4b-4acc-b829-a8fe03418aa9 --format md
 *   npx tsx scripts/audit-editorial-quality.ts --planning-id 72c2df6d-0d4b-4acc-b829-a8fe03418aa9 --format json
 *   npx tsx scripts/audit-editorial-quality.ts --planning-id 72c2df6d-0d4b-4acc-b829-a8fe03418aa9 --judge-all --format json
 *   npx tsx scripts/audit-editorial-quality.ts --planning-id 72c2df6d-0d4b-4acc-b829-a8fe03418aa9 --judge-all --force-rejudge --format json
 *   npx tsx scripts/audit-editorial-quality.ts --write-docs
 *
 * Reglas estrictas:
 * - 100 % SOLO LECTURA contra Neon (solo SELECT; nunca modifica BD).
 * - Audita las 24+ planeaciones existentes con workbooks_json para certificar 0 bloqueos v2.
 * - Vuelca métricas completas y detalle sesión por sesión (54 filas en CD1) del planning indicado.
 * - `--judge-all` requiere bloques bajo contrato `v3`: ejecuta Capa 1 determinista + Capa 2 juez IA
 *   en 100 % de las sesiones de bloques `v3` (solo lectura) y omite explícitamente los bloques `v2`
 *   heredados como `skippedV2Blocks` para no reportar falsas regresiones de calidad.
 */

import fs from 'node:fs';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import { findGenericContent } from '../src/lib/guide-engine/quality/no-generic-content';
import {
  auditWorkbooksMapWithSemanticGate,
  resolveAuditCliExitCode,
} from '../src/lib/guide-engine/quality/semantic-quality-judge';
import { composeStudentSessionsFromWorkbooks } from '../src/lib/editorial/compose-student-sessions';
import { evaluateSessionSemanticQualityV3 } from '../src/lib/editorial/semantic-quality-contract';
import {
  isWorkbooksScopeV3,
  resolveSessionContractVersion,
} from '../src/lib/editorial/student-content-model';
import { countSessionPlanWords } from '../src/lib/guide-engine/content-budget';
import type { ActiveWorkTextbook, QualityJudgeStatus, SessionPlan } from '../src/types/work-textbook';

const DEFAULT_PLANNING_ID = '72c2df6d-0d4b-4acc-b829-a8fe03418aa9';
const ROOT = path.resolve(process.cwd());
const DOCS_DIR = path.join(ROOT, 'docs');

function loadEnvLocalIfNeeded(): void {
  if (process.env.DATABASE_URL) return;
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

interface CliArgs {
  planningId: string;
  format: 'md' | 'json';
  outPath?: string;
  writeDocs: boolean;
  judgeMode: 'none' | 'sampled' | 'all';
  forceRejudge: boolean;
  teacherId: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  let planningId = DEFAULT_PLANNING_ID;
  let format: 'md' | 'json' = 'md';
  let outPath: string | undefined;
  let writeDocs = false;
  let judgeMode: 'none' | 'sampled' | 'all' = 'none';
  let forceRejudge = false;
  let teacherId = 'cli-audit';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--planning-id' && argv[i + 1]) {
      planningId = argv[++i]!;
    } else if (arg.startsWith('--planning-id=')) {
      planningId = arg.slice('--planning-id='.length);
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[++i] === 'json' ? 'json' : 'md';
    } else if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length) === 'json' ? 'json' : 'md';
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i]!;
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--write-docs') {
      writeDocs = true;
    } else if (arg === '--judge-all') {
      judgeMode = 'all';
    } else if (arg === '--judge-sample') {
      judgeMode = 'sampled';
    } else if (arg === '--force-rejudge') {
      forceRejudge = true;
    } else if (arg === '--teacher-id' && argv[i + 1]) {
      teacherId = argv[++i]!;
    } else if (arg.startsWith('--teacher-id=')) {
      teacherId = arg.slice('--teacher-id='.length);
    }
  }

  return { planningId, format, outPath, writeDocs, judgeMode, forceRejudge, teacherId };
}

function wc(text: string | undefined | null): number {
  return text ? text.trim().split(/\s+/).filter(Boolean).length : 0;
}

function snippet(text: string | undefined | null, max = 90): string {
  const clean = (text || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function hasResolvedApplication(plan: SessionPlan): boolean {
  const appRes = (plan as SessionPlan & {
    aplicacionResuelta?: {
      planteamiento?: string;
      pasos?: string[];
      resultado?: string;
      verificacion?: string;
    };
  }).aplicacionResuelta;
  if (!appRes || typeof appRes !== 'object') return false;
  return (
    typeof appRes.planteamiento === 'string' &&
    appRes.planteamiento.trim().length >= 20 &&
    Array.isArray(appRes.pasos) &&
    appRes.pasos.filter((p) => typeof p === 'string' && p.trim().length >= 10).length >= 3 &&
    typeof appRes.resultado === 'string' &&
    appRes.resultado.trim().length >= 10 &&
    typeof appRes.verificacion === 'string' &&
    appRes.verificacion.trim().length >= 10
  );
}

interface WorkbookInventoryRow {
  id: string;
  uacName: string;
  blocksCount: number;
  contractVersion: 'v2' | 'v3';
  totalSessions: number;
  composedSessions: number;
  droppedSessions: number;
  sessionsWithAplicacionResuelta: number;
  emptyEjemploCount: number;
  emptyPracticaCount: number;
  emptyProjectPhaseInstructionsCount: number;
  genericIssuesCount: number;
  v2ExportCompatible: boolean;
}

interface SessionBaselineRow {
  globalIndex: number;
  blockKey: string;
  sessionNumber: number;
  contractVersion: 'v2' | 'v3';
  objetivo: string;
  contenidoWords: number;
  ejemploWords: number;
  hasPaso4: boolean;
  hasDataOrNumbersInEjemplo: boolean;
  hasLocalAnchorInEjemplo: boolean;
  practicaCount: number;
  practicasConSolucion3Pasos: number;
  aplicacionWords: number;
  hasAplicacionResuelta: boolean;
  productoIntegrador: string;
  totalWords: number;
  genericIssues: string[];
  ejemploExcerpt: string;
  aplicacionText: string;
  deterministicV3Passed?: boolean;
  deterministicV3Issues?: string[];
  judgeStatus?: QualityJudgeStatus;
  judgeScore?: number;
  judgeIssues?: string[];
}

interface SemanticGateAuditSummary {
  mode: 'none' | 'sampled' | 'all';
  v3BlocksAudited: number;
  skippedV2Blocks: string[];
  skippedV2Sessions: number;
  totalSessions: number;
  deterministicPassedCount: number;
  judgedCount: number;
  failedCount: number;
  judgeStatus: QualityJudgeStatus;
  verified100Percent: boolean;
  note?: string;
}

interface NumericStats {
  min: number;
  avg: number;
  max: number;
}

function statsOf(values: number[]): NumericStats {
  if (values.length === 0) return { min: 0, avg: 0, max: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    min: Math.min(...values),
    avg: Math.round(sum / values.length),
    max: Math.max(...values),
  };
}

const DATA_OR_NUMBER_RE = /\d+(?:[.,]\d+)?(?:\s*(?:%|gb|mb|kb|tb|ghz|mhz|ms|s|min|h|m|cm|km|kg|g|l|ml|w|v|a|°c|pesos|\$|años|horas|días|estudiantes|alumnos|equipos|personas|veces))?/i;
const LOCAL_ANCHOR_RE = /\b(?:plantel|escuela|escolar|comunidad|comunitario|comunitaria|localidad|puebla|colonia|municipio|bachillerato|laboratorio\s+de\s+c[oó]mputo|aula)\b/i;

type RawWorkbooksJson = Record<string, { current?: ActiveWorkTextbook } | null>;

function extractOrderedPlans(wb: RawWorkbooksJson | null | undefined): Array<{
  blockKey: string;
  workbook: ActiveWorkTextbook;
  plan: SessionPlan;
}> {
  if (!wb || typeof wb !== 'object') return [];
  const out: Array<{ blockKey: string; workbook: ActiveWorkTextbook; plan: SessionPlan }> = [];
  const blockKeys = Object.keys(wb)
    .filter((k) => /^block_\d+$/.test(k))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));

  for (const blockKey of blockKeys) {
    const current = wb[blockKey]?.current;
    if (!current || !Array.isArray(current.missions)) continue;
    const blockPlans: SessionPlan[] = [];
    for (const mission of current.missions) {
      if (Array.isArray(mission?.sessionPlans)) {
        blockPlans.push(...mission.sessionPlans);
      }
    }
    blockPlans.sort((a, b) => (a.sessionNumber || 0) - (b.sessionNumber || 0));
    for (const plan of blockPlans) {
      out.push({ blockKey, workbook: current, plan });
    }
  }
  return out;
}

function resolveContractVersion(wb: RawWorkbooksJson | null | undefined, plans: SessionPlan[]): 'v2' | 'v3' {
  if (isWorkbooksScopeV3(wb as Record<string, { current?: ActiveWorkTextbook | null } | undefined>)) {
    return 'v3';
  }
  if (plans.some((p) => resolveSessionContractVersion(p) === 'v3')) {
    return 'v3';
  }
  return 'v2';
}

function formatMarkdown(report: {
  generatedAt: string;
  targetPlanningId: string;
  targetUacName: string;
  allWorkbooksSummary: {
    totalPlanningsWithWorkbooks: number;
    v2Count: number;
    v3Count: number;
    v2CompatibleCount: number;
    blockedCount: number;
  };
  allWorkbooks: WorkbookInventoryRow[];
  targetSummary: {
    totalSessions: number;
    ejemplosConPaso4: number;
    ejemplosConDatosONumeros: number;
    ejemplosConAnclajeLocal: number;
    aplicacionesResueltas: number;
    practicasCon2Items: number;
    practicasConSolucion3Pasos: number;
    firmasGenericasConocidas: number;
    v2ComposePassed: number;
    v2ComposeDropped: number;
    contenidoWords: NumericStats;
    ejemploWords: NumericStats;
    aplicacionWords: NumericStats;
    totalSessionWords: NumericStats;
  };
  semanticGateAudit?: SemanticGateAuditSummary;
  sessions: SessionBaselineRow[];
}): string {
  const lines: string[] = [];
  lines.push('# Baseline Read-Only — Calidad Editorial (PR 4.7.1)');
  lines.push('');
  lines.push(`- **Generado:** ${report.generatedAt}`);
  lines.push(`- **Planeación objetivo:** \`${report.targetPlanningId}\` (${report.targetUacName})`);
  lines.push('- **Modo:** 100 % solo lectura (Neon PostgreSQL `SELECT` únicamente).');
  lines.push('');
  lines.push('## 1. Inventario Completo de Planeaciones con Libro en Neon (Restricción de Compatibilidad v2)');
  lines.push('');
  lines.push(
    `- Total planeaciones con \`workbooks_json\`: **${report.allWorkbooksSummary.totalPlanningsWithWorkbooks}** ` +
      `(\`v2\`: ${report.allWorkbooksSummary.v2Count}, \`v3\`: ${report.allWorkbooksSummary.v3Count}).`,
  );
  lines.push(
    `- Compatibles en composición/exportación \`v2\`: **${report.allWorkbooksSummary.v2CompatibleCount}/${report.allWorkbooksSummary.totalPlanningsWithWorkbooks}** ` +
      `(bloqueadas: **${report.allWorkbooksSummary.blockedCount}**).`,
  );
  lines.push('');
  lines.push('| # | Planning ID | UAC | Bloques | Contrato | Sesiones | Compuestas v2 | Dropped | AppRes | Ej. vacíos | Prác. vacías | Fases sin inst. | Genéricos | v2 OK |');
  lines.push('|---:|---|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|');
  report.allWorkbooks.forEach((row, idx) => {
    lines.push(
      `| ${idx + 1} | \`${row.id}\` | ${snippet(row.uacName, 58)} | ${row.blocksCount} | \`${row.contractVersion}\` | ${row.totalSessions} | ${row.composedSessions} | ${row.droppedSessions} | ${row.sessionsWithAplicacionResuelta} | ${row.emptyEjemploCount} | ${row.emptyPracticaCount} | ${row.emptyProjectPhaseInstructionsCount} | ${row.genericIssuesCount} | ${row.v2ExportCompatible ? '✅' : '⚠️'} |`,
    );
  });
  lines.push('');
  lines.push('### 1.1 Excepción Explícita de Compatibilidad Legacy `v2` (Auditable)');
  lines.push('');
  lines.push('- **Alcance:** Exclusivamente libros heredados `v2` ya persistidos en Neon (`LegacyV2StudentSessionSchema` / `LegacyV2EjemploResueltoSchema`). Los esquemas globales `EjemploResueltoSchema` y `StudentSessionSchema` conservan `.min(2)` pasos sin relajación, y la excepción está prohibida en cualquier sesión o bloque `v3`.');
  lines.push('- **Evidencia en Neon (5 libros / 12 sesiones):** Al eliminar el relleno sintético de pasos en `parseEjemploResuelto`, se auditaron 12 sesiones reales con `< 2` pasos en 5 planeaciones `v2` existentes: **11 sesiones de 1 paso real** (`23c7b1a4` Cultura Digital II: 2; `2e65d4b9` Ciencias Sociales II: 1; `57484f68` Ciencias Sociales I: 2; `ef12e277` Actividades Artísticas y Culturales: 4; `f9ef909a` Actividades Físicas y Deportivas: 2) + **1 sesión narrativa de 0 pasos** (`ef12e277` Actividades Artísticas y Culturales `block_1` S6: 59 palabras / 401 caracteres).');
  lines.push('- **Trazabilidad (warning):** Cada vez que `composeStudentSessionsFromWorkbooks` aplica esta excepción emite `logger.warn` (`[editorial/compose] Excepción explícita legacy v2 aplicada en ejemploResuelto`) con `blockKey`, `sessionNumber` y `pasosCount`.');
  lines.push('- **Criterio de bloqueo:** Solo se excusa el error `too_small` en `ejemploResuelto.pasos` cuando `effectiveContractVersion === "v2"`. Si `pasos = []`, el enunciado narrativo **debe tener al menos 40 palabras y 200 caracteres**; de lo contrario se bloquea fail-closed. Cualquier otro defecto de esquema o cualquier libro `v3` con `< 2` pasos se rechaza sin excepción.');
  lines.push('');
  lines.push(`## 2. Baseline Detallado del Objetivo — ${report.targetUacName}`);
  lines.push('');
  const s = report.targetSummary;
  lines.push('| Métrica | Resultado Baseline |');
  lines.push('|---|---:|');
  lines.push(`| Sesiones auditadas | ${s.totalSessions} |`);
  lines.push(`| Composición v2 exitosa / descartadas | ${s.v2ComposePassed} / ${s.v2ComposeDropped} |`);
  lines.push(`| Ejemplos con \`Paso 4\` | ${s.ejemplosConPaso4}/${s.totalSessions} |`);
  lines.push(`| Ejemplos con datos o números | ${s.ejemplosConDatosONumeros}/${s.totalSessions} |`);
  lines.push(`| Ejemplos con anclaje local/escolar explícito | ${s.ejemplosConAnclajeLocal}/${s.totalSessions} |`);
  lines.push(`| Aplicaciones con \`aplicacionResuelta\` completa | ${s.aplicacionesResueltas}/${s.totalSessions} |`);
  lines.push(`| Prácticas con 2 ítems | ${s.practicasCon2Items}/${s.totalSessions} |`);
  lines.push(`| Prácticas con solución docente ≥ 3 pasos en ambos ítems | ${s.practicasConSolucion3Pasos}/${s.totalSessions} |`);
  lines.push(`| Firmas genéricas conocidas (\`findGenericContent\`) | ${s.firmasGenericasConocidas} |`);
  lines.push(`| Palabras \`contenido\` (mín / media / máx) | ${s.contenidoWords.min} / ${s.contenidoWords.avg} / ${s.contenidoWords.max} |`);
  lines.push(`| Palabras \`ejemploResuelto\` (mín / media / máx) | ${s.ejemploWords.min} / ${s.ejemploWords.avg} / ${s.ejemploWords.max} |`);
  lines.push(`| Palabras \`aplicacion\` (mín / media / máx) | ${s.aplicacionWords.min} / ${s.aplicacionWords.avg} / ${s.aplicacionWords.max} |`);
  lines.push(`| Palabras totales por sesión (incl. síntesis y solucionario) | ${s.totalSessionWords.min} / ${s.totalSessionWords.avg} / ${s.totalSessionWords.max} |`);
  if (report.semanticGateAudit && report.semanticGateAudit.mode !== 'none') {
    const g = report.semanticGateAudit;
    lines.push('');
    lines.push(`### 2.1 Auditoría Gate Semántico v3 (modo \`${g.mode}\` — requiere contrato \`v3\`)`);
    lines.push('');
    lines.push(`- Bloques \`v3\` auditados: **${g.v3BlocksAudited}** · Bloques \`v2\` omitidos (skipped): **${g.skippedV2Blocks.length}** (${g.skippedV2Sessions} sesiones heredadas)`);
    lines.push(`- Capa 1 determinista aprobada (v3): **${g.deterministicPassedCount}/${g.totalSessions}**`);
    lines.push(`- Capa 2 juez IA juzgadas (v3): **${g.judgedCount}/${g.totalSessions}** · fallidas: **${g.failedCount}**`);
    lines.push(`- Estado honesto: \`${g.judgeStatus}\` · **100 % verificado:** ${g.verified100Percent ? '✅ SÍ' : '❌ NO'}`);
    if (g.note) {
      lines.push(`- Nota: ${g.note}`);
    }
  }
  lines.push('');
  lines.push(`## 3. Detalle por Sesión (${report.sessions.length} filas)`);
  lines.push('');
  lines.push('| # | Bloque | S# | Cont(w) | Ej(w) | P4 | Local | Prác | Sol3 | App(w) | AppRes | Tot(w) | Gen | Objetivo | Producto Integrador |');
  lines.push('|---:|---|---:|---:|---:|:---:|:---:|---:|---:|---:|:---:|---:|---:|---|---|');
  for (const row of report.sessions) {
    lines.push(
      `| ${row.globalIndex} | \`${row.blockKey}\` | ${row.sessionNumber} | ${row.contenidoWords} | ${row.ejemploWords} | ${row.hasPaso4 ? '✓' : '✗'} | ${row.hasLocalAnchorInEjemplo ? '✓' : '·'} | ${row.practicaCount} | ${row.practicasConSolucion3Pasos} | ${row.aplicacionWords} | ${row.hasAplicacionResuelta ? '✓' : '✗'} | ${row.totalWords} | ${row.genericIssues.length} | ${snippet(row.objetivo, 65)} | ${snippet(row.productoIntegrador, 60)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function main(): Promise<void> {
  loadEnvLocalIfNeeded();
  const args = parseCliArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL no está definida en el entorno ni en .env.local.');
  }

  const sql = neon(process.env.DATABASE_URL);
  const rows = (await sql.query(
    `SELECT id, uac_name, workbooks_json
     FROM plannings
     WHERE workbooks_json IS NOT NULL
       AND workbooks_json::text <> '{}'
       AND workbooks_json::text <> 'null'
     ORDER BY updated_at DESC`,
  )) as Array<{ id: string; uac_name: string | null; workbooks_json: RawWorkbooksJson }>;

  const allWorkbooks: WorkbookInventoryRow[] = [];
  let targetRow: { id: string; uac_name: string | null; workbooks_json: RawWorkbooksJson } | undefined;

  for (const row of rows) {
    if (row.id === args.planningId) targetRow = row;
    const wb = row.workbooks_json;
    const blockKeys = Object.keys(wb || {}).filter((k) => /^block_\d+$/.test(k) && wb[k]?.current);
    const ordered = extractOrderedPlans(wb);
    const plans = ordered.map((x) => x.plan);
    const composed = composeStudentSessionsFromWorkbooks({
      uac_name: row.uac_name,
      workbooks_json: wb,
    });

    let emptyProjectPhaseInstructionsCount = 0;
    for (const key of blockKeys) {
      const phases = wb[key]?.current?.projectSection?.phases ?? [];
      for (const ph of phases) {
        if (!ph?.instructions || !String(ph.instructions).trim()) {
          emptyProjectPhaseInstructionsCount++;
        }
      }
    }

    const emptyEjemploCount = plans.filter((p) => !p.ejemploResuelto || !p.ejemploResuelto.trim()).length;
    const emptyPracticaCount = plans.filter((p) => !Array.isArray(p.practica) || p.practica.length === 0).length;
    const sessionsWithAplicacionResuelta = plans.filter(hasResolvedApplication).length;
    const genericIssuesCount = plans.reduce(
      (acc, p, idx) => acc + findGenericContent(p, `s${idx + 1}`).length,
      0,
    );
    const contractVersion = resolveContractVersion(wb, plans);
    const v2ExportCompatible =
      plans.length === 0 ? true : composed.sessions.length === plans.length && composed.dropped.length === 0;

    allWorkbooks.push({
      id: row.id,
      uacName: row.uac_name || '(sin UAC)',
      blocksCount: blockKeys.length,
      contractVersion,
      totalSessions: plans.length,
      composedSessions: composed.sessions.length,
      droppedSessions: composed.dropped.length,
      sessionsWithAplicacionResuelta,
      emptyEjemploCount,
      emptyPracticaCount,
      emptyProjectPhaseInstructionsCount,
      genericIssuesCount,
      v2ExportCompatible,
    });
  }

  if (!targetRow) {
    throw new Error(`No se encontró el planning objetivo ${args.planningId} con workbooks_json en Neon.`);
  }

  const orderedTarget = extractOrderedPlans(targetRow.workbooks_json);
  const composedTarget = composeStudentSessionsFromWorkbooks({
    uac_name: targetRow.uac_name,
    workbooks_json: targetRow.workbooks_json,
  });

  // Modo CLI `--judge-all` o `--judge-sample` (100 % solo lectura sobre copia en memoria;
  // requiere bloques `v3`; los bloques `v2` heredados se omiten explícitamente como skipped).
  let semanticGateAudit: SemanticGateAuditSummary | undefined;
  let judgedSessionMap = new Map<string, SessionPlan>();
  if (args.judgeMode !== 'none') {
    const auditRes = await auditWorkbooksMapWithSemanticGate(targetRow.workbooks_json, {
      mode: args.judgeMode,
      teacherId: args.teacherId,
      uacName: targetRow.uac_name || undefined,
      forceRejudge: args.forceRejudge,
    });
    judgedSessionMap = auditRes.judgedSessionsByKey;

    const note =
      auditRes.v3BlocksAudited === 0 && auditRes.skippedV2Blocks.length > 0
        ? `--judge-${args.judgeMode} requiere contrato v3; se omitieron ${auditRes.skippedV2Blocks.length} bloque(s) v2 (${auditRes.skippedV2Sessions} sesiones) sin marcarlos como regresión.`
        : auditRes.skippedV2Blocks.length > 0
          ? `Se omitieron ${auditRes.skippedV2Blocks.length} bloque(s) v2 (${auditRes.skippedV2Blocks.join(', ')}) porque el gate semántico aplica solo a contrato v3.`
          : undefined;

    semanticGateAudit = {
      mode: args.judgeMode,
      v3BlocksAudited: auditRes.v3BlocksAudited,
      skippedV2Blocks: auditRes.skippedV2Blocks,
      skippedV2Sessions: auditRes.skippedV2Sessions,
      totalSessions: auditRes.totalV3Sessions,
      deterministicPassedCount: auditRes.deterministicPassedCount,
      judgedCount: auditRes.judgedCount,
      failedCount: auditRes.failedCount,
      judgeStatus: auditRes.judgeStatus,
      verified100Percent: auditRes.verified100Percent,
      ...(note ? { note } : {}),
    };

    const exitCode = resolveAuditCliExitCode({
      judgeMode: args.judgeMode,
      v3BlocksAudited: auditRes.v3BlocksAudited,
      failedCount: auditRes.failedCount,
      verified100Percent: auditRes.verified100Percent,
    });
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  }

  const sessions: SessionBaselineRow[] = orderedTarget.map(({ blockKey, workbook, plan }, idx) => {
    const genericIssues = findGenericContent(plan, `${blockKey}.s${plan.sessionNumber}`).map(
      (i) => `${i.path}: ${i.label}`,
    );
    const practicas = Array.isArray(plan.practica) ? plan.practica : [];
    const practicasConSolucion3Pasos = practicas.filter(
      (pr) => Array.isArray(pr.solucion) && pr.solucion.filter((x) => typeof x === 'string' && x.trim().length > 0).length >= 3,
    ).length;
    const isV3Session =
      isWorkbooksScopeV3({ [blockKey]: { current: workbook } }) ||
      resolveSessionContractVersion(plan) === 'v3';
    const detEval =
      args.judgeMode !== 'none' && isV3Session
        ? evaluateSessionSemanticQualityV3(plan)
        : undefined;
    const judgedPlan = judgedSessionMap.get(`${blockKey}:${plan.sessionNumber}`);

    return {
      globalIndex: idx + 1,
      blockKey,
      sessionNumber: plan.sessionNumber,
      contractVersion: resolveSessionContractVersion(plan),
      objetivo: plan.objetivo || '',
      contenidoWords: wc(plan.contenido),
      ejemploWords: wc(plan.ejemploResuelto),
      hasPaso4: /\bPaso\s*4\b/i.test(plan.ejemploResuelto || ''),
      hasDataOrNumbersInEjemplo: DATA_OR_NUMBER_RE.test(plan.ejemploResuelto || ''),
      hasLocalAnchorInEjemplo: LOCAL_ANCHOR_RE.test(plan.ejemploResuelto || ''),
      practicaCount: practicas.length,
      practicasConSolucion3Pasos,
      aplicacionWords: wc(plan.aplicacion),
      hasAplicacionResuelta: hasResolvedApplication(plan),
      productoIntegrador: plan.productoIntegrador || '',
      totalWords: countSessionPlanWords(plan),
      genericIssues,
      ejemploExcerpt: snippet(plan.ejemploResuelto, 220),
      aplicacionText: (plan.aplicacion || '').trim(),
      ...(detEval
        ? {
            deterministicV3Passed: detEval.passed,
            deterministicV3Issues: detEval.issues,
          }
        : {}),
      ...(judgedPlan?.qualityAudit
        ? {
            judgeStatus: judgedPlan.qualityAudit.judgeStatus,
            ...(typeof judgedPlan.qualityAudit.judgeScore === 'number'
              ? { judgeScore: judgedPlan.qualityAudit.judgeScore }
              : {}),
            judgeIssues: judgedPlan.qualityAudit.issues,
          }
        : {}),
    };
  });

  const report = {
    generatedAt: new Date().toISOString(),
    targetPlanningId: targetRow.id,
    targetUacName: targetRow.uac_name || '(sin UAC)',
    allWorkbooksSummary: {
      totalPlanningsWithWorkbooks: allWorkbooks.length,
      v2Count: allWorkbooks.filter((r) => r.contractVersion === 'v2').length,
      v3Count: allWorkbooks.filter((r) => r.contractVersion === 'v3').length,
      v2CompatibleCount: allWorkbooks.filter((r) => r.v2ExportCompatible).length,
      blockedCount: allWorkbooks.filter((r) => !r.v2ExportCompatible).length,
    },
    allWorkbooks,
    targetSummary: {
      totalSessions: sessions.length,
      ejemplosConPaso4: sessions.filter((r) => r.hasPaso4).length,
      ejemplosConDatosONumeros: sessions.filter((r) => r.hasDataOrNumbersInEjemplo).length,
      ejemplosConAnclajeLocal: sessions.filter((r) => r.hasLocalAnchorInEjemplo).length,
      aplicacionesResueltas: sessions.filter((r) => r.hasAplicacionResuelta).length,
      practicasCon2Items: sessions.filter((r) => r.practicaCount >= 2).length,
      practicasConSolucion3Pasos: sessions.filter((r) => r.practicaCount >= 2 && r.practicasConSolucion3Pasos >= 2).length,
      firmasGenericasConocidas: sessions.reduce((acc, r) => acc + r.genericIssues.length, 0),
      v2ComposePassed: composedTarget.sessions.length,
      v2ComposeDropped: composedTarget.dropped.length,
      contenidoWords: statsOf(sessions.map((r) => r.contenidoWords)),
      ejemploWords: statsOf(sessions.map((r) => r.ejemploWords)),
      aplicacionWords: statsOf(sessions.map((r) => r.aplicacionWords)),
      totalSessionWords: statsOf(sessions.map((r) => r.totalWords)),
    },
    ...(semanticGateAudit ? { semanticGateAudit } : {}),
    sessions,
  };

  const md = formatMarkdown(report);
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;

  if (args.writeDocs) {
    fs.mkdirSync(DOCS_DIR, { recursive: true });
    fs.writeFileSync(path.join(DOCS_DIR, 'BASELINE_EDITORIAL_QUALITY_V3.md'), md, 'utf8');
    fs.writeFileSync(path.join(DOCS_DIR, 'baseline-editorial-quality-v3.json'), jsonText, 'utf8');
    console.error('[audit-editorial-quality] Escrito docs/BASELINE_EDITORIAL_QUALITY_V3.md y docs/baseline-editorial-quality-v3.json');
  }

  const output = args.format === 'json' ? jsonText : md;
  if (args.outPath) {
    fs.mkdirSync(path.dirname(path.resolve(args.outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(args.outPath), output, 'utf8');
  } else {
    process.stdout.write(output);
  }
}

main().catch((err) => {
  console.error('[audit-editorial-quality] Error:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
