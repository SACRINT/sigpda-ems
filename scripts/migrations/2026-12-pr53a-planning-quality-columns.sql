-- PR 5.3a · Analytics P0: columnas de calidad pedagógica, hash de idempotencia y trigger seguro para updated_at
-- SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
--
-- Ejecución manual controlada (NO ejecutar automáticamente en deploy).
-- Verifica primero en dry-run y --test-trigger; aplica esta migración antes de correr:
--   npx tsx scripts/backfill-planning-quality.ts --apply --confirm-write

BEGIN;

ALTER TABLE public.plannings
  ADD COLUMN IF NOT EXISTS quality_score INTEGER DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS quality_status VARCHAR(50) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS quality_checks JSONB DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS quality_content_hash VARCHAR(64) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS quality_evaluated_at TIMESTAMPTZ DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_plannings_quality_score
  ON public.plannings (quality_score)
  WHERE quality_score IS NOT NULL;

-- Trigger dedicado para public.plannings (sin modificar public.update_updated_at() usado por otras tablas):
-- - Fast-path O(1): si el UPDATE modifica explícitamente updated_at (NEW.updated_at IS DISTINCT FROM OLD.updated_at),
--   asigna NOW() sin invocar to_jsonb(NEW)/to_jsonb(OLD).
-- - Si el UPDATE no cambia updated_at explícitamente, compara to_jsonb(NEW)/to_jsonb(OLD) excluyendo solo
--   las 5 columnas quality_*: preserva OLD.updated_at si únicamente cambiaron columnas quality_*, y asigna
--   NOW() ante cualquier cambio de contenido.
CREATE OR REPLACE FUNCTION public.update_plannings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := NOW();
    RETURN NEW;
  END IF;

  IF (
    to_jsonb(NEW)
      - 'quality_score'
      - 'quality_status'
      - 'quality_checks'
      - 'quality_content_hash'
      - 'quality_evaluated_at'
  ) IS NOT DISTINCT FROM (
    to_jsonb(OLD)
      - 'quality_score'
      - 'quality_status'
      - 'quality_checks'
      - 'quality_content_hash'
      - 'quality_evaluated_at'
  ) THEN
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.updated_at := NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS plannings_updated_at ON public.plannings;
CREATE TRIGGER plannings_updated_at
  BEFORE UPDATE ON public.plannings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_plannings_updated_at();

COMMIT;
