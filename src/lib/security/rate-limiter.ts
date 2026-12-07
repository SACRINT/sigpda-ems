/**
 * rate-limiter.ts — Rate Limiter Compartido Sin Dependencias Externas (Neon PostgreSQL + Memoria)
 * SIGPDA-EMS · Seguridad P1 (A-3)
 *
 * Protege rutas sensibles (auth, pagos Stripe, ingestas/parsing pesados, IA y PDFs)
 * contra fuerza bruta, abuso de cuota y DoS con respuesta HTTP 429 + `Retry-After`.
 *
 * Estrategia serverless:
 * - En producción (con `DATABASE_URL`), usa la tabla compartida `api_rate_limits` en Neon
 *   mediante upsert atómico por ventana temporal (cero dependencias externas como Upstash).
 * - En `NODE_ENV === 'test'` o si la tabla aún no fue migrada, cae de forma segura a
 *   un almacén en memoria con ventana deslizante acotada para no tumbar tráfico legítimo.
 */

import crypto from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { NextResponse } from 'next/server';
import { sql } from '@/lib/db/client';
import { logger } from '@/lib/logger';

export type RateLimitPolicyName =
  | 'auth_login'
  | 'auth_register'
  | 'auth_password_reset'
  | 'stripe_checkout'
  | 'parse_heavy'
  | 'ai_generation'
  | 'pdf_export';

export interface RateLimitPolicy {
  readonly maxRequests: number;
  readonly windowSeconds: number;
}

export const RATE_LIMIT_POLICIES: Record<RateLimitPolicyName, RateLimitPolicy> = {
  auth_login: { maxRequests: 15, windowSeconds: 15 * 60 },
  auth_register: { maxRequests: 8, windowSeconds: 15 * 60 },
  auth_password_reset: { maxRequests: 6, windowSeconds: 15 * 60 },
  stripe_checkout: { maxRequests: 12, windowSeconds: 10 * 60 },
  parse_heavy: { maxRequests: 20, windowSeconds: 10 * 60 },
  ai_generation: { maxRequests: 30, windowSeconds: 10 * 60 },
  pdf_export: { maxRequests: 30, windowSeconds: 5 * 60 },
};

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtEpochSeconds: number;
  store: 'postgres' | 'memory';
}

interface MemoryBucket {
  hits: number;
  resetAtMs: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();
const MAX_MEMORY_BUCKETS = 10_000;

export function resetRateLimitStoreForTests(): void {
  memoryBuckets.clear();
}

/**
 * Extrae la IP real del cliente priorizando cabeceras autoritativas del proxy
 * (`x-vercel-forwarded-for`, `x-real-ip`) sobre el encabezado `x-forwarded-for`,
 * y en este último toma el salto más a la derecha (añadido por el proxy confiable)
 * para evitar bypass de rate-limit mediante spoofing del primer elemento.
 */
export function extractClientIp(req: Request): string {
  const vercelForwarded = req.headers.get('x-vercel-forwarded-for');
  if (vercelForwarded) {
    const parts = vercelForwarded
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[0];
  }

  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;

  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  return 'unknown';
}

function buildBucketKey(policyName: string, windowIndex: number, identifier: string): string {
  const digest = crypto.createHash('sha256').update(identifier, 'utf8').digest('hex').slice(0, 32);
  return `${policyName}:${windowIndex}:${digest}`;
}

function checkInMemoryRateLimit(
  bucketKey: string,
  policy: RateLimitPolicy,
  nowMs: number
): RateLimitCheckResult {
  // Evitar crecimiento ilimitado en memoria
  if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
    for (const [k, v] of memoryBuckets.entries()) {
      if (v.resetAtMs <= nowMs) memoryBuckets.delete(k);
    }
    if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
      memoryBuckets.clear();
    }
  }

  const windowMs = policy.windowSeconds * 1000;
  const existing = memoryBuckets.get(bucketKey);

  if (!existing || existing.resetAtMs <= nowMs) {
    const resetAtMs = nowMs + windowMs;
    memoryBuckets.set(bucketKey, { hits: 1, resetAtMs });
    return {
      allowed: true,
      limit: policy.maxRequests,
      remaining: Math.max(0, policy.maxRequests - 1),
      retryAfterSeconds: 0,
      resetAtEpochSeconds: Math.ceil(resetAtMs / 1000),
      store: 'memory',
    };
  }

  existing.hits += 1;
  const allowed = existing.hits <= policy.maxRequests;
  const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));

  return {
    allowed,
    limit: policy.maxRequests,
    remaining: Math.max(0, policy.maxRequests - existing.hits),
    retryAfterSeconds,
    resetAtEpochSeconds: Math.ceil(existing.resetAtMs / 1000),
    store: 'memory',
  };
}

export async function checkRateLimit(params: {
  policyName: RateLimitPolicyName;
  identifier: string;
  policyOverride?: RateLimitPolicy;
  nowMs?: number;
  dbClient?: NeonQueryFunction<false, false>;
}): Promise<RateLimitCheckResult> {
  const policy = params.policyOverride ?? RATE_LIMIT_POLICIES[params.policyName];
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = policy.windowSeconds * 1000;
  const windowIndex = Math.floor(nowMs / windowMs);
  const resetAtMs = (windowIndex + 1) * windowMs;
  const resetAtEpochSeconds = Math.ceil(resetAtMs / 1000);
  const bucketKey = buildBucketKey(params.policyName, windowIndex, params.identifier);

  const shouldUsePostgres =
    Boolean(params.dbClient) ||
    (process.env.NODE_ENV !== 'test' && Boolean(process.env.DATABASE_URL));

  if (shouldUsePostgres) {
    try {
      const db = params.dbClient ?? sql();
      const rows = await db`
        INSERT INTO api_rate_limits (bucket_key, hit_count, expires_at)
        VALUES (${bucketKey}, 1, TO_TIMESTAMP(${resetAtEpochSeconds}))
        ON CONFLICT (bucket_key) DO UPDATE
        SET
          hit_count = CASE
            WHEN api_rate_limits.expires_at <= NOW() THEN 1
            ELSE api_rate_limits.hit_count + 1
          END,
          expires_at = CASE
            WHEN api_rate_limits.expires_at <= NOW() THEN TO_TIMESTAMP(${resetAtEpochSeconds})
            ELSE api_rate_limits.expires_at
          END
        RETURNING hit_count, EXTRACT(EPOCH FROM expires_at)::bigint AS reset_epoch
      `;

      if (Array.isArray(rows) && rows.length > 0) {
        const hitCount = Number(rows[0].hit_count ?? 1);
        const dbResetEpoch = Number(rows[0].reset_epoch ?? resetAtEpochSeconds);
        const allowed = hitCount <= policy.maxRequests;
        const retryAfterSeconds = allowed
          ? 0
          : Math.max(1, dbResetEpoch - Math.floor(nowMs / 1000));

        return {
          allowed,
          limit: policy.maxRequests,
          remaining: Math.max(0, policy.maxRequests - hitCount),
          retryAfterSeconds,
          resetAtEpochSeconds: dbResetEpoch,
          store: 'postgres',
        };
      }
    } catch (err) {
      logger.warn('[RateLimiter] Fallback a memoria por error en api_rate_limits:', {
        policy: params.policyName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return checkInMemoryRateLimit(bucketKey, policy, nowMs);
}

/**
 * Aplica rate limiting a un request HTTP. Retorna `null` si está permitido o un
 * `NextResponse` HTTP 429 con `Retry-After` y cabeceras `X-RateLimit-*` si excedió el límite.
 */
export async function enforceRateLimit(
  req: Request,
  policyName: RateLimitPolicyName,
  options?: {
    userIdentifier?: string | null;
    policyOverride?: RateLimitPolicy;
    dbClient?: NeonQueryFunction<false, false>;
  }
): Promise<NextResponse | null> {
  const ip = extractClientIp(req);
  const userPart = options?.userIdentifier?.trim().toLowerCase() || '';
  const identifier = userPart ? `${ip}|${userPart}` : ip;

  const result = await checkRateLimit({
    policyName,
    identifier,
    policyOverride: options?.policyOverride,
    dbClient: options?.dbClient,
  });

  if (result.allowed) {
    return null;
  }

  return NextResponse.json(
    {
      error: 'Demasiadas solicitudes. Por favor espera un momento antes de volver a intentarlo.',
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: result.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(result.retryAfterSeconds),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(result.resetAtEpochSeconds),
      },
    }
  );
}

/**
 * Purga ventanas de rate limit expiradas (invocado por `/api/cron/cleanup-idempotency`).
 */
export async function pruneExpiredRateLimits(): Promise<number> {
  try {
    const db = sql();
    const deleted = await db`
      DELETE FROM api_rate_limits
      WHERE expires_at <= NOW()
      RETURNING bucket_key
    `;
    return Array.isArray(deleted) ? deleted.length : 0;
  } catch (err) {
    logger.warn('[RateLimiter] No se pudieron podar ventanas expiradas:', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}
