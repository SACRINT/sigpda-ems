import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db/client';
import { cleanupExpiredKeys } from '@/lib/idempotency';
import { pruneExpiredUsageQuotaDataDb } from '@/lib/db/usage-quotas';
import { guardCronRequest } from '@/lib/security/cron-auth';
import { pruneExpiredRateLimits } from '@/lib/security/rate-limiter';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

async function pruneOldStripeWebhookEvents(): Promise<number> {
  try {
    const deleted = await sql()`
      DELETE FROM stripe_webhook_events
      WHERE processed_at < NOW() - INTERVAL '90 days'
      RETURNING event_id
    `;
    return Array.isArray(deleted) ? deleted.length : 0;
  } catch (err) {
    logger.warn('Non-blocking error pruning stripe_webhook_events:', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

export async function GET(request: NextRequest) {
  try {
    const unauthorized = guardCronRequest(request);
    if (unauthorized) return unauthorized;

    const [deleted, quotaPruned, rateLimitsPruned, stripeEventsPruned] = await Promise.all([
      cleanupExpiredKeys(),
      pruneExpiredUsageQuotaDataDb().catch((err) => {
        logger.warn('Non-blocking error pruning usage quota tables:', {
          error: err instanceof Error ? err.message : String(err),
        });
        return { deletedIdempotencyKeys: 0, deletedRenderLocks: 0, deletedTelemetryRows: 0 };
      }),
      pruneExpiredRateLimits(),
      pruneOldStripeWebhookEvents(),
    ]);

    return NextResponse.json({
      success: true,
      deletedExpiredKeys: deleted,
      quotaRetention: quotaPruned,
      deletedExpiredRateLimits: rateLimitsPruned,
      deletedOldStripeWebhookEvents: stripeEventsPruned,
    });
  } catch (error) {
    logger.error('Error executing cleanup-idempotency cron:', { error });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
