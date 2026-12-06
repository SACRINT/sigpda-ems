/**
 * plans.ts — Catálogo Autoritativo Server-Side de Planes de Suscripción (SSoT)
 * SIGPDA-EMS · Seguridad P0 (C-2 Anti Price Tampering)
 *
 * Única fuente de verdad para precios (MXN), límite de materias (`subjects`) y
 * Stripe Price IDs. Ningún endpoint de cobro o webhook debe aceptar montos ni
 * límites enviados por el cliente.
 */

export type CanonicalPlanId =
  | 'basico'
  | 'estandar'
  | 'avanzado'
  | 'completo'
  | 'director_pro'
  | 'supervisor_pro'
  | 'escuela_completa';

export interface SubscriptionPlan {
  readonly id: CanonicalPlanId;
  readonly aliases: readonly string[];
  readonly name: string;
  readonly priceMxn: number;
  readonly subjects: number;
  readonly stripePriceIdEnvKey: string;
  readonly fallbackTestPriceId: string;
}

export const SUBSCRIPTION_PLANS_LIST: readonly SubscriptionPlan[] = [
  {
    id: 'basico',
    aliases: ['basic'],
    name: 'Plan Docente Básico',
    priceMxn: 99,
    subjects: 1,
    stripePriceIdEnvKey: 'STRIPE_PRICE_BASICO',
    fallbackTestPriceId: 'price_basico_test',
  },
  {
    id: 'estandar',
    aliases: ['standard'],
    name: 'Plan Docente Estándar',
    priceMxn: 249,
    subjects: 3,
    stripePriceIdEnvKey: 'STRIPE_PRICE_ESTANDAR',
    fallbackTestPriceId: 'price_estandar_test',
  },
  {
    id: 'avanzado',
    aliases: ['advanced'],
    name: 'Plan Docente Avanzado',
    priceMxn: 399,
    subjects: 5,
    stripePriceIdEnvKey: 'STRIPE_PRICE_AVANZADO',
    fallbackTestPriceId: 'price_avanzado_test',
  },
  {
    id: 'completo',
    aliases: ['complete'],
    name: 'Plan Docente Tiempo Completo',
    priceMxn: 699,
    subjects: 10,
    stripePriceIdEnvKey: 'STRIPE_PRICE_COMPLETO',
    fallbackTestPriceId: 'price_completo_test',
  },
  {
    id: 'director_pro',
    aliases: [],
    name: 'Plan Dirección Escolar',
    priceMxn: 499,
    subjects: 999,
    stripePriceIdEnvKey: 'STRIPE_PRICE_DIRECTOR_PRO',
    fallbackTestPriceId: 'price_director_pro_test',
  },
  {
    id: 'supervisor_pro',
    aliases: [],
    name: 'Plan Supervisión de Zona',
    priceMxn: 599,
    subjects: 999,
    stripePriceIdEnvKey: 'STRIPE_PRICE_SUPERVISOR_PRO',
    fallbackTestPriceId: 'price_supervisor_pro_test',
  },
  {
    id: 'escuela_completa',
    aliases: [],
    name: 'Plan Institucional Plantel Completo',
    priceMxn: 999,
    subjects: 999,
    stripePriceIdEnvKey: 'STRIPE_PRICE_ESCUELA_COMPLETA',
    fallbackTestPriceId: 'price_escuela_completa_test',
  },
] as const;

export const SUBSCRIPTION_PLANS: Record<CanonicalPlanId, SubscriptionPlan> = Object.fromEntries(
  SUBSCRIPTION_PLANS_LIST.map((plan) => [plan.id, plan])
) as Record<CanonicalPlanId, SubscriptionPlan>;

const PLAN_LOOKUP_BY_ALIAS = new Map<string, SubscriptionPlan>();
for (const plan of SUBSCRIPTION_PLANS_LIST) {
  PLAN_LOOKUP_BY_ALIAS.set(plan.id, plan);
  for (const alias of plan.aliases) {
    PLAN_LOOKUP_BY_ALIAS.set(alias, plan);
  }
}

/**
 * Resuelve un plan oficial desde un `planId` recibido.
 * Retorna `null` si el `planId` no pertenece al catálogo autorizado.
 */
export function resolveSubscriptionPlan(rawPlanId: unknown): SubscriptionPlan | null {
  if (typeof rawPlanId !== 'string') return null;
  const normalized = rawPlanId.trim().toLowerCase();
  if (!normalized) return null;
  return PLAN_LOOKUP_BY_ALIAS.get(normalized) ?? null;
}

/**
 * Devuelve el Stripe Price ID real configurado por entorno para un plan.
 * Retorna `null` si la variable de entorno no está definida o si es un placeholder `_test`.
 */
export function resolveConfiguredStripePriceId(
  plan: SubscriptionPlan,
  env: Record<string, string | undefined> = process.env
): string | null {
  const configured = env[plan.stripePriceIdEnvKey]?.trim();
  if (!configured || configured === plan.fallbackTestPriceId) {
    return null;
  }
  return configured;
}

/**
 * Mapea un Stripe `price_...` configurado en entorno hacia el plan oficial del catálogo.
 */
export function resolveSubscriptionPlanByStripePriceId(
  rawPriceId: unknown,
  env: Record<string, string | undefined> = process.env
): SubscriptionPlan | null {
  if (typeof rawPriceId !== 'string') return null;
  const cleanPriceId = rawPriceId.trim();
  if (!cleanPriceId) return null;

  for (const plan of SUBSCRIPTION_PLANS_LIST) {
    const configured = resolveConfiguredStripePriceId(plan, env);
    if (configured && configured === cleanPriceId) {
      return plan;
    }
  }
  return null;
}

/**
 * Resuelve el plan autoritativo en el webhook priorizando el `stripePriceId` cobrado
 * sobre `planId` en metadata; nunca confía en `plan_subjects` del cliente/metadata.
 */
export function resolveSubscriptionPlanForWebhook(
  params: { planId?: unknown; stripePriceId?: unknown },
  env: Record<string, string | undefined> = process.env
): { plan: SubscriptionPlan | null; source: 'stripe_price_id' | 'plan_id' | 'none'; mismatch: boolean } {
  const byPrice = resolveSubscriptionPlanByStripePriceId(params.stripePriceId, env);
  const byPlanId = resolveSubscriptionPlan(params.planId);

  if (byPrice) {
    return {
      plan: byPrice,
      source: 'stripe_price_id',
      mismatch: Boolean(byPlanId && byPlanId.id !== byPrice.id),
    };
  }

  if (byPlanId) {
    return {
      plan: byPlanId,
      source: 'plan_id',
      mismatch: false,
    };
  }

  return { plan: null, source: 'none', mismatch: false };
}
