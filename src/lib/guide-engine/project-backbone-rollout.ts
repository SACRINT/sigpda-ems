/**
 * project-backbone-rollout.ts — Gobernanza y Rollout Controlado para SemesterProjectBackbone (PR 5.2)
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Precedencia estricta (fail-closed / kill-switch):
 *   1. Kill-switch por entorno (`PROJECT_BACKBONE_V1=false` o `FEATURE_FLAG_PROJECT_BACKBONE_V1=false`) -> SIEMPRE OFF.
 *   2. Override programático explícito (`explicitOverride: boolean`) cuando el kill-switch no bloquea.
 *   3. Flag global (`PROJECT_BACKBONE_V1` / `FEATURE_FLAG_PROJECT_BACKBONE_V1` / `featureFlags.isEnabled('PROJECT_BACKBONE_V1')`),
 *      default `false` en producción.
 *   4. Scope + Allowlist configurables por entorno (0 UUIDs hardcodeados en código fuente):
 *      - `PROJECT_BACKBONE_SCOPE`: `'pilot_b1' | 'pilot_cd1' | 'allowlist' | 'all'` (opcional).
 *      - `PROJECT_BACKBONE_PILOT_PLANNING_IDS`, `PROJECT_BACKBONE_ALLOWLIST`,
 *        `PROJECT_BACKBONE_PLANNING_ALLOWLIST`, `PROJECT_BACKBONE_TEACHER_ALLOWLIST`, `PROJECT_BACKBONE_UAC_ALLOWLIST`.
 */

import { featureFlags } from '@/lib/platform/feature-flags';

export type ProjectBackboneScope = 'pilot_b1' | 'pilot_cd1' | 'allowlist' | 'all';

export type ProjectBackboneRolloutReason =
  | 'env_kill_switch'
  | 'explicit_override_disabled'
  | 'explicit_override_enabled'
  | 'flag_disabled'
  | 'pilot_scope_missing_ids'
  | 'pilot_scope_block_excluded'
  | 'pilot_scope_matched'
  | 'allowlist_matched'
  | 'allowlist_mismatch'
  | 'flag_enabled';

export interface ProjectBackboneRolloutContext {
  planningId?: string;
  teacherId?: string;
  uacName?: string;
  cct?: string;
  blockIndex?: number;
  explicitOverride?: boolean;
}

export interface ProjectBackboneRolloutDecision {
  enabled: boolean;
  reason: ProjectBackboneRolloutReason;
  scope: ProjectBackboneScope | null;
  allowlistActive: boolean;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeToken(value: string | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function parseScope(raw: string | undefined): ProjectBackboneScope | null {
  const clean = (raw || '').trim().toLowerCase();
  if (
    clean === 'pilot_b1' ||
    clean === 'pilot_cd1' ||
    clean === 'allowlist' ||
    clean === 'all'
  ) {
    return clean;
  }
  return null;
}

/**
 * Resuelve si un bloque/planeación debe ejecutarse con Diseño Inverso `SemesterProjectBackbone` (PR 5.2).
 */
export function resolveProjectBackboneRollout(
  ctx: ProjectBackboneRolloutContext = {}
): ProjectBackboneRolloutDecision {
  // 1. Kill-switch explícito de entorno
  if (
    process.env.PROJECT_BACKBONE_V1 === 'false' ||
    process.env.FEATURE_FLAG_PROJECT_BACKBONE_V1 === 'false'
  ) {
    return {
      enabled: false,
      reason: 'env_kill_switch',
      scope: null,
      allowlistActive: false,
    };
  }

  // 2. Override explícito de llamada
  if (typeof ctx.explicitOverride === 'boolean') {
    return {
      enabled: ctx.explicitOverride,
      reason: ctx.explicitOverride ? 'explicit_override_enabled' : 'explicit_override_disabled',
      scope: parseScope(process.env.PROJECT_BACKBONE_SCOPE),
      allowlistActive: false,
    };
  }

  // 3. Flag global (default false)
  const envEnabled =
    process.env.PROJECT_BACKBONE_V1 === 'true' ||
    process.env.FEATURE_FLAG_PROJECT_BACKBONE_V1 === 'true';
  const serviceEnabled = featureFlags.isEnabled('PROJECT_BACKBONE_V1', false);

  if (!envEnabled && !serviceEnabled) {
    return {
      enabled: false,
      reason: 'flag_disabled',
      scope: null,
      allowlistActive: false,
    };
  }

  const scope = parseScope(process.env.PROJECT_BACKBONE_SCOPE);
  const pilotPlanningIds = parseCsvList(process.env.PROJECT_BACKBONE_PILOT_PLANNING_IDS);

  if (scope === 'pilot_b1' || scope === 'pilot_cd1') {
    if (pilotPlanningIds.length === 0) {
      return {
        enabled: false,
        reason: 'pilot_scope_missing_ids',
        scope,
        allowlistActive: true,
      };
    }
    if (scope === 'pilot_b1' && ctx.blockIndex !== undefined && ctx.blockIndex !== 0) {
      return {
        enabled: false,
        reason: 'pilot_scope_block_excluded',
        scope,
        allowlistActive: true,
      };
    }
    const matched =
      Boolean(ctx.planningId) &&
      pilotPlanningIds.some((id) => id.toLowerCase() === ctx.planningId!.trim().toLowerCase());
    return {
      enabled: matched,
      reason: matched ? 'pilot_scope_matched' : 'allowlist_mismatch',
      scope,
      allowlistActive: true,
    };
  }

  // 4. Allowlists opcionales (planningId, CCT, teacherId, uacName)
  const generalAllowlist = parseCsvList(process.env.PROJECT_BACKBONE_ALLOWLIST);
  const planningAllowlist = parseCsvList(process.env.PROJECT_BACKBONE_PLANNING_ALLOWLIST);
  const teacherAllowlist = parseCsvList(process.env.PROJECT_BACKBONE_TEACHER_ALLOWLIST);
  const uacAllowlist = parseCsvList(process.env.PROJECT_BACKBONE_UAC_ALLOWLIST);

  const allowlistActive =
    scope === 'allowlist' ||
    generalAllowlist.length > 0 ||
    planningAllowlist.length > 0 ||
    teacherAllowlist.length > 0 ||
    uacAllowlist.length > 0;

  if (!allowlistActive || scope === 'all') {
    return {
      enabled: true,
      reason: 'flag_enabled',
      scope,
      allowlistActive: false,
    };
  }

  const cleanPlanningId = ctx.planningId?.trim().toLowerCase() || '';
  const cleanCct = ctx.cct?.trim().toLowerCase() || '';
  const cleanTeacherId = ctx.teacherId?.trim().toLowerCase() || '';
  const normUac = normalizeToken(ctx.uacName);

  const generalMatched =
    generalAllowlist.length > 0 &&
    generalAllowlist.some((item) => {
      const token = item.trim().toLowerCase();
      return (
        token.length > 0 &&
        ((cleanPlanningId && token === cleanPlanningId) || (cleanCct && token === cleanCct))
      );
    });

  const planningMatched =
    planningAllowlist.length > 0 &&
    Boolean(cleanPlanningId) &&
    planningAllowlist.some((allowed) => allowed.trim().toLowerCase() === cleanPlanningId);

  const teacherMatched =
    teacherAllowlist.length > 0 &&
    Boolean(cleanTeacherId) &&
    teacherAllowlist.some((allowed) => allowed.trim().toLowerCase() === cleanTeacherId);

  const uacMatched =
    uacAllowlist.length > 0 &&
    Boolean(normUac) &&
    uacAllowlist.some((allowed) => {
      const token = normalizeToken(allowed);
      return token.length > 0 && (normUac === token || normUac.includes(token));
    });

  if (generalMatched || planningMatched || teacherMatched || uacMatched) {
    return {
      enabled: true,
      reason: 'allowlist_matched',
      scope,
      allowlistActive: true,
    };
  }

  return {
    enabled: false,
    reason: 'allowlist_mismatch',
    scope,
    allowlistActive: true,
  };
}
