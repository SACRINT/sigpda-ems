import { NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { sql } from '@/lib/db';
import { getStripe } from '@/lib/stripe';
import { logger } from '@/lib/logger';
import { getPlatformName } from '@/lib/platform/platform-name';
import { requireActiveTeacher } from '@/lib/api-auth';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import {
  resolveConfiguredStripePriceId,
  resolveSubscriptionPlan,
} from '@/lib/subscriptions/plans';

export async function POST(req: Request) {
  try {
    const authResult = await requireActiveTeacher();
    if (authResult.error) {
      return authResult.error;
    }
    const { teacher, session } = authResult;

    const rateLimited = await enforceRateLimit(req, 'stripe_checkout', {
      userIdentifier: String(teacher.id),
    });
    if (rateLimited) return rateLimited;

    const platformName = await getPlatformName();
    const body = await req.json();

    // C-2: Solo se acepta `planId` desde el cliente. `price` y `planName` del body
    // se ignoran por completo; precio y límites provienen exclusivamente del catálogo server-side.
    const plan = resolveSubscriptionPlan(body?.planId);
    if (!plan) {
      return NextResponse.json(
        { error: 'Plan de suscripción no válido.', code: 'INVALID_PLAN_ID' },
        { status: 400 }
      );
    }

    const appUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');

    const stripeSecretKey = process.env.STRIPE_SECRET_KEY?.trim();

    if (!stripeSecretKey) {
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.json(
          { error: 'Pasarela de pagos Stripe no configurada en producción' },
          { status: 503 }
        );
      }

      logger.warn('No STRIPE_SECRET_KEY found. Mocking successful checkout (development only).');

      try {
        await sql()`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS mock BOOLEAN DEFAULT false`;
        await sql()`
          DELETE FROM subscriptions WHERE teacher_id = ${teacher.id}::uuid
        `;
        await sql()`
          INSERT INTO subscriptions (
            teacher_id, plan_name, plan_subjects, status,
            stripe_customer_id, stripe_subscription_id, current_period_end, mock
          ) VALUES (
            ${teacher.id}::uuid, ${plan.id}, ${plan.subjects}, 'active',
            'mock_cus_123', 'mock_sub_123', NOW() + INTERVAL '30 days', true
          )
        `;
      } catch (e) {
        logger.error('Error inserting mock subscription:', e);
      }

      return NextResponse.json({ url: `${appUrl}/es/suscripcion/exito` });
    }

    const stripe = getStripe();
    const configuredStripePriceId = resolveConfiguredStripePriceId(plan);

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = configuredStripePriceId
      ? [
          {
            price: configuredStripePriceId,
            quantity: 1,
          },
        ]
      : [
          {
            price_data: {
              currency: 'mxn',
              product_data: {
                name: `Suscripción ${platformName} - ${plan.name}`,
              },
              unit_amount: plan.priceMxn * 100, // Catálogo autoritativo server-side en centavos MXN
              recurring: {
                interval: 'month',
              },
            },
            quantity: 1,
          },
        ];

    const sessionMetadata: Record<string, string> = {
      teacher_id: String(teacher.id),
      teacher_email: session.user?.email || String(teacher.email),
      plan_id: plan.id,
      plan_subjects: String(plan.subjects),
      ...(configuredStripePriceId ? { stripe_price_id: configuredStripePriceId } : {}),
    };

    const checkoutSession = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      customer_email: session.user?.email || String(teacher.email),
      line_items: lineItems,
      metadata: sessionMetadata,
      subscription_data: {
        metadata: sessionMetadata,
      },
      success_url: `${appUrl}/es/suscripcion/exito?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/es/suscripcion`,
    });

    return NextResponse.json({ url: checkoutSession.url });
  } catch (error: unknown) {
    logger.error('Stripe checkout error:', error);
    const message = error instanceof Error ? error.message : 'Error interno procesando pago';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
