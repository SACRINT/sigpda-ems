-- Migración Seguridad P0 (C-2): Idempotencia de eventos webhook Stripe
-- Aditiva e idempotente. Ejecutar en Neon dentro de transacción previa antes de merge.

BEGIN;

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id     TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stripe_webhook_events_processed_at
  ON public.stripe_webhook_events (processed_at DESC);

COMMIT;
