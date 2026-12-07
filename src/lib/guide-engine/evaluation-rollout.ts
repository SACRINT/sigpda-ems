/**
 * evaluation-rollout.ts — Gobernanza y Rollout Controlado para Evaluación Diversificada V1 (PR 5.1)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Precedencia estricta (fail-closed / kill-switch):
 *   1. Kill-switch por entorno (`DIVERSIFIED_EVALUATION_V1=false` o `FEATURE_FLAG_DIVERSIFIED_EVALUATION_V1=false`) -> SIEMPRE deshabilitado.
 *   2. Override explícito de llamada (`explicitOverride: boolean`) cuando el kill-switch no está activo.
 *   3. Flag global (`featureFlags.isEnabled('DIVERSIFIED_EVALUATION_V1')` o `process.env.DIVERSIFIED_EVALUATION_V1 === 'true'`).
 *      Si el flag global está en `false` (default de producción), retorna `false`.
 *   4. Allowlists configurables por entorno (`DIVERSIFIED_EVALUATION_PLANNING_ALLOWLIST`,
 *      `DIVERSIFIED_EVALUATION_TEACHER_ALLOWLIST`, `DIVERSIFIED_EVALUATION_UAC_ALLOWLIST`):
 *      sin UUIDs ni identificadores hardcodeados en código.
 */

import { featureFlags } from '@/lib/platform/feature-flags';

export type DiversifiedRolloutReason =
  | 'env_kill_switch'
  | 'explicit_override_disabled'
  | 'explicit_override_enabled'
  | 'flag_disabled'
  | 'allowlist_matched'
  | 'allowlist_mismatch'
  | 'flag_enabled';

export interface DiversifiedRolloutContext {
  planningId?: string;
  teacherId?: string;
  uacName?: string;
  /** Override explícito del llamador (sujeto siempre al kill-switch de entorno). */
  explicitOverride?: boolean;
}

export interface DiversifiedRolloutDecision {
  enabled: boolean;
  reason: DiversifiedRolloutReason;
  allowlistActive: boolean;
}

function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeMatchToken(value: string | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Resuelve si un bloque/planeación debe ejecutarse bajo el pipeline de evaluación diversificada (V1).
 * Por defecto el feature flag `DIVERSIFIED_EVALUATION_V1` está en `false`.
 */
export function resolveDiversifiedEvaluationRollout(
  ctx: DiversifiedRolloutContext = {}
): DiversifiedRolloutDecision {
  // 1. Kill-switch explícito de entorno (protege operación inmediata sin redeploy de lógica)
  if (
    process.env.DIVERSIFIED_EVALUATION_V1 === 'false' ||
    process.env.FEATURE_FLAG_DIVERSIFIED_EVALUATION_V1 === 'false'
  ) {
    return { enabled: false, reason: 'env_kill_switch', allowlistActive: false };
  }

  // 2. Override programático explícito (cuando el kill-switch de entorno no bloquea)
  if (typeof ctx.explicitOverride === 'boolean') {
    return {
      enabled: ctx.explicitOverride,
      reason: ctx.explicitOverride ? 'explicit_override_enabled' : 'explicit_override_disabled',
      allowlistActive: false,
    };
  }

  // 3. Flag global en FeatureFlagService o env directa
  const envEnabled =
    process.env.DIVERSIFIED_EVALUATION_V1 === 'true' ||
    process.env.FEATURE_FLAG_DIVERSIFIED_EVALUATION_V1 === 'true';
  const serviceEnabled = featureFlags.isEnabled('DIVERSIFIED_EVALUATION_V1', false);

  if (!envEnabled && !serviceEnabled) {
    return { enabled: false, reason: 'flag_disabled', allowlistActive: false };
  }

  // 4. Allowlists opcionales de piloto por variable de entorno (0 UUIDs hardcodeados)
  const planningAllowlist = parseAllowlist(process.env.DIVERSIFIED_EVALUATION_PLANNING_ALLOWLIST);
  const teacherAllowlist = parseAllowlist(process.env.DIVERSIFIED_EVALUATION_TEACHER_ALLOWLIST);
  const uacAllowlist = parseAllowlist(process.env.DIVERSIFIED_EVALUATION_UAC_ALLOWLIST);

  const allowlistActive =
    planningAllowlist.length > 0 || teacherAllowlist.length > 0 || uacAllowlist.length > 0;

  if (!allowlistActive) {
    return { enabled: true, reason: 'flag_enabled', allowlistActive: false };
  }

  const planningMatched =
    planningAllowlist.length > 0 &&
    Boolean(ctx.planningId) &&
    planningAllowlist.some((allowed) => allowed.toLowerCase() === ctx.planningId!.trim().toLowerCase());

  const teacherMatched =
    teacherAllowlist.length > 0 &&
    Boolean(ctx.teacherId) &&
    teacherAllowlist.some((allowed) => allowed.toLowerCase() === ctx.teacherId!.trim().toLowerCase());

  const normalizedUac = normalizeMatchToken(ctx.uacName);
  const uacMatched =
    uacAllowlist.length > 0 &&
    Boolean(normalizedUac) &&
    uacAllowlist.some((allowed) => {
      const token = normalizeMatchToken(allowed);
      return token.length > 0 && (normalizedUac === token || normalizedUac.includes(token));
    });

  if (planningMatched || teacherMatched || uacMatched) {
    return { enabled: true, reason: 'allowlist_matched', allowlistActive: true };
  }

  return { enabled: false, reason: 'allowlist_mismatch', allowlistActive: true };
}
