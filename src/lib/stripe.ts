import Stripe from 'stripe';
import https from 'https';
import {
  SUBSCRIPTION_PLANS,
  resolveConfiguredStripePriceId,
} from '@/lib/subscriptions/plans';

// ─── Lazy Stripe client ──────────────────────────────────────────────────────
let _stripe: Stripe | null = null;

export function getStripe(): Stripe {
  if (!_stripe) {
    const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
    if (!secretKey) {
      throw new Error('STRIPE_SECRET_KEY environment variable is not set');
    }
    _stripe = new Stripe(secretKey, {
      apiVersion: '2023-10-16' as unknown as Stripe.LatestApiVersion,
      typescript: true,
      httpAgent: new https.Agent({ family: 4 }),
    });
  }
  return _stripe;
}

// ─── Planes y precios ────────────────────────────────────────────────────────
// Sincronizados desde el catálogo SSoT server-side (`src/lib/subscriptions/plans.ts`).

export const PLANS = [
  {
    id: SUBSCRIPTION_PLANS.basico.id,
    name: 'Básico',
    description: '1 materia por mes',
    subjects: SUBSCRIPTION_PLANS.basico.subjects,
    priceMonthlyMXN: SUBSCRIPTION_PLANS.basico.priceMxn,
    stripePriceId:
      resolveConfiguredStripePriceId(SUBSCRIPTION_PLANS.basico) ||
      SUBSCRIPTION_PLANS.basico.fallbackTestPriceId,
    features: [
      '1 materia completa (UAC)',
      'Planeación Didáctica Semestral',
      'Secuencias Didácticas',
      'Planes de Clase (50 min)',
      'Rúbricas e instrumentos de evaluación',
      'Exportación a DOCX y PDF Editorial',
      'Hasta 4 generaciones de libro de bloque y 15 compilaciones PDF por periodo',
    ],
  },
  {
    id: SUBSCRIPTION_PLANS.estandar.id,
    name: 'Estándar',
    description: '3 materias por mes',
    subjects: SUBSCRIPTION_PLANS.estandar.subjects,
    priceMonthlyMXN: SUBSCRIPTION_PLANS.estandar.priceMxn,
    stripePriceId:
      resolveConfiguredStripePriceId(SUBSCRIPTION_PLANS.estandar) ||
      SUBSCRIPTION_PLANS.estandar.fallbackTestPriceId,
    popular: true,
    features: [
      '3 materias (UACs)',
      'Planeación Didáctica Semestral',
      'Secuencias Didácticas',
      'Planes de Clase (50 min)',
      'Rúbricas e instrumentos de evaluación',
      'Exportación a DOCX y PDF Editorial',
      'Hasta 12 generaciones de libro de bloque y 40 compilaciones PDF por periodo',
      'PAEC / PMC / PIPS incluido',
    ],
  },
  {
    id: SUBSCRIPTION_PLANS.avanzado.id,
    name: 'Avanzado',
    description: '5 materias por mes',
    subjects: SUBSCRIPTION_PLANS.avanzado.subjects,
    priceMonthlyMXN: SUBSCRIPTION_PLANS.avanzado.priceMxn,
    stripePriceId:
      resolveConfiguredStripePriceId(SUBSCRIPTION_PLANS.avanzado) ||
      SUBSCRIPTION_PLANS.avanzado.fallbackTestPriceId,
    features: [
      '5 materias (UACs)',
      'Planeación Didáctica Semestral',
      'Secuencias Didácticas',
      'Planes de Clase (50 min)',
      'Rúbricas e instrumentos de evaluación',
      'Exportación a DOCX y PDF Editorial',
      'Hasta 20 generaciones de libro de bloque y 70 compilaciones PDF por periodo',
      'PAEC / PMC / PIPS incluido',
      'Soporte prioritario',
    ],
  },
  {
    id: SUBSCRIPTION_PLANS.completo.id,
    name: 'Completo',
    description: '10 materias por mes',
    subjects: SUBSCRIPTION_PLANS.completo.subjects,
    priceMonthlyMXN: SUBSCRIPTION_PLANS.completo.priceMxn,
    stripePriceId:
      resolveConfiguredStripePriceId(SUBSCRIPTION_PLANS.completo) ||
      SUBSCRIPTION_PLANS.completo.fallbackTestPriceId,
    features: [
      '10 materias (UACs)',
      'Planeación Didáctica Semestral',
      'Secuencias Didácticas',
      'Planes de Clase (50 min)',
      'Rúbricas e instrumentos de evaluación',
      'Exportación a DOCX y PDF Editorial',
      'Hasta 40 generaciones de libro de bloque y 120 compilaciones PDF por periodo',
      'PAEC / PMC / PIPS incluido',
      'Soporte prioritario',
      'Acceso anticipado a nuevas funciones',
    ],
  },
] as const;

export type PlanId = typeof PLANS[number]['id'];

// Precio de materia adicional
export const EXTRA_SUBJECT_PRICE_MXN = 79;
export const STRIPE_PRICE_EXTRA_SUBJECT = process.env.STRIPE_PRICE_EXTRA_SUBJECT || 'price_extra_test';

// ─── Helpers de Checkout ──────────────────────────────────────────────────────

export interface CreateCheckoutOptions {
  teacherId: string;
  teacherEmail: string;
  planId: PlanId;
  selectedSubjects: Array<{
    uacName: string;
    semester: number;
    component: string;
  }>;
  successUrl: string;
  cancelUrl: string;
  existingCustomerId?: string;
}

export async function createStripeCheckoutSession(opts: CreateCheckoutOptions) {
  const stripe = getStripe();
  const plan = PLANS.find((p) => p.id === opts.planId);
  if (!plan) throw new Error(`Plan no encontrado: ${opts.planId}`);

  const subjectsMetadata = JSON.stringify(opts.selectedSubjects);

  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    payment_method_types: ['card'],
    customer: opts.existingCustomerId,
    customer_email: opts.existingCustomerId ? undefined : opts.teacherEmail,
    line_items: [
      {
        price: plan.stripePriceId,
        quantity: 1,
      },
    ],
    metadata: {
      teacher_id: opts.teacherId,
      plan_id: opts.planId,
      plan_subjects: String(plan.subjects),
      selected_subjects: subjectsMetadata.substring(0, 500), // Stripe limit 500 chars
    },
    subscription_data: {
      metadata: {
        teacher_id: opts.teacherId,
        plan_id: opts.planId,
        plan_subjects: String(plan.subjects),
        selected_subjects: subjectsMetadata.substring(0, 500),
      },
    },
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    locale: 'es',
    allow_promotion_codes: true,
  });

  return session;
}

// ─── Portal de cliente ────────────────────────────────────────────────────────

export async function createStripePortalSession(
  stripeCustomerId: string,
  returnUrl: string
) {
  const stripe = getStripe();
  const session = await stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: returnUrl,
  });
  return session;
}
