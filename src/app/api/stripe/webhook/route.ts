import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import Stripe from 'stripe';
import { getStripe } from '@/lib/stripe';
import { sql } from '@/lib/db';
import { logger } from '@/lib/logger';
import { resolveSubscriptionPlanForWebhook } from '@/lib/subscriptions/plans';

// ─── Webhook de Stripe ────────────────────────────────────────────────────────
// En App Router req.text() funciona correctamente para obtener el body raw sin config especial.

/**
 * Garantiza idempotencia de eventos Stripe por `event.id` para prevenir replay.
 * Retorna `true` si el evento fue reclamado por primera vez; `false` si es duplicado.
 */
async function claimStripeWebhookEvent(eventId: string, eventType: string): Promise<boolean> {
  const db = sql();
  try {
    const inserted = await db`
      INSERT INTO stripe_webhook_events (event_id, event_type, processed_at)
      VALUES (${eventId}, ${eventType}, NOW())
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `;
    return Array.isArray(inserted) && inserted.length > 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('stripe_webhook_events')) {
      // Compatibilidad defensiva si la migración DDL aún no ha sido aplicada en un entorno de staging
      await db`
        CREATE TABLE IF NOT EXISTS stripe_webhook_events (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      const inserted = await db`
        INSERT INTO stripe_webhook_events (event_id, event_type, processed_at)
        VALUES (${eventId}, ${eventType}, NOW())
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      `;
      return Array.isArray(inserted) && inserted.length > 0;
    }
    throw err;
  }
}

async function releaseStripeWebhookEvent(eventId: string): Promise<void> {
  try {
    await sql()`DELETE FROM stripe_webhook_events WHERE event_id = ${eventId}`;
  } catch (err) {
    logger.warn('[Webhook] No se pudo liberar claim de evento tras fallo:', { eventId, error: err });
  }
}

export async function POST(req: Request) {
  const body = await req.text();
  const headersList = await headers();
  const sig = headersList.get('stripe-signature');

  if (!sig) {
    return NextResponse.json({ error: 'No signature' }, { status: 400 });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    logger.error('[Webhook] STRIPE_WEBHOOK_SECRET not set');
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 });
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: unknown) {
    logger.error('[Webhook] Signature verification failed:', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  logger.info('[Webhook] Event received:', { id: event.id, type: event.type });

  // C-2: Idempotencia por event.id para prevenir replay de webhooks
  let claimed = false;
  try {
    claimed = await claimStripeWebhookEvent(event.id, event.type);
  } catch (err: unknown) {
    logger.error('[Webhook] Idempotency check failed:', err);
    return NextResponse.json({ error: 'Idempotency check failed' }, { status: 500 });
  }

  if (!claimed) {
    logger.info('[Webhook] Duplicate event ignored:', { id: event.id, type: event.type });
    return NextResponse.json({ received: true, duplicate: true });
  }

  try {
    switch (event.type) {
      // ── Pago de suscripción nuevo (primera vez) ──────────────────────────
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== 'subscription') break;
        // A8: Solo activar si el pago quedó liquidado (o exento de pago); pagos diferidos (OXXO/SPEI) se activan en async_payment_succeeded
        if (
          session.payment_status !== 'paid' &&
          session.payment_status !== 'no_payment_required'
        ) {
          logger.info('[Webhook] Checkout session completed without paid status; deferring activation:', {
            sessionId: session.id,
            paymentStatus: session.payment_status,
          });
          break;
        }
        await handleCheckoutCompleted(session);
        break;
      }

      // ── Pago asíncrono confirmado (OXXO / transferencia bancaria) ──────────
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== 'subscription') break;
        await handleCheckoutCompleted(session);
        break;
      }

      // ── Pago asíncrono fallido ───────────────────────────────────────────
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session;
        logger.warn('[Webhook] Async checkout payment failed; subscription remains inactive:', {
          sessionId: session.id,
          teacherId: session.metadata?.teacher_id,
        });
        break;
      }

      // ── Suscripción actualizada (renovación, cambio de plan) ─────────────
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdated(sub);
        break;
      }

      // ── Suscripción cancelada ────────────────────────────────────────────
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(sub);
        break;
      }

      // ── Pago fallido ─────────────────────────────────────────────────────
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        await handlePaymentFailed(invoice);
        break;
      }

      default:
        logger.info('[Webhook] Unhandled event type:', { type: event.type });
        break;
    }

    return NextResponse.json({ received: true });
  } catch (err: unknown) {
    await releaseStripeWebhookEvent(event.id);
    logger.error('[Webhook] Handler error:', err);
    return NextResponse.json({ error: 'Handler failed' }, { status: 500 });
  }
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const teacherId = session.metadata?.teacher_id;
  const rawPlanId = session.metadata?.plan_id;
  const stripeCustomerId = session.customer as string;
  const stripeSubscriptionId = session.subscription as string;

  // Extraer price_id real cobrado si viene en line_items o metadata
  const lineItemPriceId =
    (session as unknown as { line_items?: { data?: Array<{ price?: { id?: string } }> } })
      .line_items?.data?.[0]?.price?.id ?? null;
  const stripePriceId = lineItemPriceId || session.metadata?.stripe_price_id || null;

  if (!teacherId) {
    logger.error('[Webhook] Missing teacher_id in checkout session:', { sessionId: session.id });
    return;
  }

  // C-2: Derivar plan y `plan_subjects` exclusivamente del catálogo server-side (nunca de metadata.plan_subjects)
  const resolved = resolveSubscriptionPlanForWebhook({
    planId: rawPlanId,
    stripePriceId,
  });

  if (!resolved.plan) {
    logger.error('[Webhook] Unrecognized plan in checkout session; refusing to grant subjects:', {
      sessionId: session.id,
      rawPlanId,
      stripePriceId,
    });
    return;
  }

  if (resolved.mismatch) {
    logger.warn('[Webhook] Metadata plan_id differed from billed stripePriceId; using billed price plan:', {
      sessionId: session.id,
      rawPlanId,
      resolvedPlanId: resolved.plan.id,
      stripePriceId,
    });
  }

  const canonicalPlanId = resolved.plan.id;
  const planSubjects = resolved.plan.subjects;

  // Upsert suscripción
  const existing = await sql()`
    SELECT id FROM subscriptions WHERE teacher_id = ${teacherId}::uuid LIMIT 1
  `;

  if (existing.length > 0) {
    await sql()`
      UPDATE subscriptions
      SET
        stripe_customer_id      = ${stripeCustomerId},
        stripe_subscription_id  = ${stripeSubscriptionId},
        stripe_price_id         = ${stripePriceId},
        plan_name               = ${canonicalPlanId},
        plan_subjects           = ${planSubjects},
        status                  = 'active',
        updated_at              = NOW()
      WHERE teacher_id = ${teacherId}::uuid
    `;
  } else {
    await sql()`
      INSERT INTO subscriptions
        (teacher_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, plan_name, plan_subjects, status)
      VALUES
        (${teacherId}::uuid, ${stripeCustomerId}, ${stripeSubscriptionId}, ${stripePriceId}, ${canonicalPlanId}, ${planSubjects}, 'active')
    `;
  }

  // Guardar materias seleccionadas si vienen en el metadata (acotadas al límite oficial del catálogo)
  const selectedSubjectsRaw = session.metadata?.selected_subjects;
  if (selectedSubjectsRaw) {
    try {
      const subjects = (JSON.parse(selectedSubjectsRaw) as Array<{
        uacName: string;
        semester: number;
        component: string;
      }>).slice(0, planSubjects);

      const subRows = await sql()`
        SELECT id FROM subscriptions WHERE teacher_id = ${teacherId}::uuid
        ORDER BY created_at DESC LIMIT 1
      `;
      const subscriptionId = subRows[0]?.id as string;

      for (const subj of subjects) {
        const exists = await sql()`
          SELECT id FROM subscription_subjects
          WHERE teacher_id = ${teacherId}::uuid
            AND subscription_id = ${subscriptionId}::uuid
            AND uac_name ILIKE ${subj.uacName}
            AND semester = ${subj.semester}
          LIMIT 1
        `;
        if (exists.length === 0) {
          await sql()`
            INSERT INTO subscription_subjects (teacher_id, subscription_id, uac_name, semester, component)
            VALUES (${teacherId}::uuid, ${subscriptionId}::uuid, ${subj.uacName}, ${subj.semester}, ${subj.component})
          `;
        }
      }
    } catch {
      // Subjects parsing failed, will be selected during first planning creation
    }
  }

  logger.info(`[Webhook] Subscription activated for teacher ${teacherId}, plan: ${canonicalPlanId} (${planSubjects} subjects, source=${resolved.source})`);
}

async function handleSubscriptionUpdated(sub: Stripe.Subscription) {
  const stripeSubscriptionId = sub.id;
  const status = sub.status;
  const rawPeriodEnd = (sub as unknown as { current_period_end?: number }).current_period_end;
  const rawPeriodStart = (sub as unknown as { current_period_start?: number }).current_period_start;

  const currentPeriodEnd = typeof rawPeriodEnd === 'number' && !isNaN(rawPeriodEnd)
    ? new Date(rawPeriodEnd * 1000).toISOString()
    : null;
  const currentPeriodStart = typeof rawPeriodStart === 'number' && !isNaN(rawPeriodStart)
    ? new Date(rawPeriodStart * 1000).toISOString()
    : null;
  const cancelAtPeriodEnd = Boolean((sub as unknown as { cancel_at_period_end?: boolean }).cancel_at_period_end);

  // Sincronizar también plan/subjects desde el catálogo si Stripe actualizó el price_id
  const updatedPriceId = sub.items?.data?.[0]?.price?.id ?? null;
  const resolved = resolveSubscriptionPlanForWebhook({
    planId: sub.metadata?.plan_id,
    stripePriceId: updatedPriceId,
  });

  if (resolved.plan) {
    await sql()`
      UPDATE subscriptions
      SET
        status                = ${status},
        stripe_price_id       = COALESCE(${updatedPriceId}, stripe_price_id),
        plan_name             = ${resolved.plan.id},
        plan_subjects         = ${resolved.plan.subjects},
        current_period_start  = COALESCE(${currentPeriodStart}, current_period_start),
        current_period_end    = COALESCE(${currentPeriodEnd}, current_period_end),
        cancel_at_period_end  = ${cancelAtPeriodEnd},
        updated_at            = NOW()
      WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `;
  } else {
    await sql()`
      UPDATE subscriptions
      SET
        status                = ${status},
        current_period_start  = COALESCE(${currentPeriodStart}, current_period_start),
        current_period_end    = COALESCE(${currentPeriodEnd}, current_period_end),
        cancel_at_period_end  = ${cancelAtPeriodEnd},
        updated_at            = NOW()
      WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `;
  }

  logger.info(`[Webhook] Subscription ${stripeSubscriptionId} updated: ${status}`);
}

async function handleSubscriptionDeleted(sub: Stripe.Subscription) {
  const stripeSubscriptionId = sub.id;

  await sql()`
    UPDATE subscriptions
    SET status = 'canceled', updated_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
  `;

  logger.info(`[Webhook] Subscription ${stripeSubscriptionId} canceled`);
}

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  const stripeCustomerId = invoice.customer as string;

  await sql()`
    UPDATE subscriptions
    SET status = 'past_due', updated_at = NOW()
    WHERE stripe_customer_id = ${stripeCustomerId}
  `;

  logger.info(`[Webhook] Payment failed for customer ${stripeCustomerId}`);
}
