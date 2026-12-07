-- Migración Seguridad P1 (A-3): Tabla compartida para Rate Limiting serverless en Neon
-- Aditiva e idempotente. Ejecutar en Neon dentro de transacción previa antes de merge.

BEGIN;

CREATE TABLE IF NOT EXISTS public.api_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hit_count  INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limits_expires_at
  ON public.api_rate_limits (expires_at);

COMMIT;
