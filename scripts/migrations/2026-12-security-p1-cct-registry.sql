-- 2026-12-security-p1-cct-registry.sql
-- Estrategia híbrida de verificación de CCTs oficiales SEP + catálogo oficial administrable
-- Aditiva e idempotente. Ejecutar en Neon dentro de transacción previa antes de merge.
-- SIGPDA-EMS · Seguridad P1 (M-1, C-3, C-4)

BEGIN;

ALTER TABLE public.teachers
  ADD COLUMN IF NOT EXISTS cct_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill seguro: cuentas ya bloqueadas con CCT previo verificado permanecen verificadas
UPDATE public.teachers
SET cct_verified = TRUE
WHERE COALESCE(school_locked, FALSE) = TRUE
  AND cct IS NOT NULL
  AND TRIM(cct) <> '';

CREATE TABLE IF NOT EXISTS public.official_cct_catalog (
  cct TEXT PRIMARY KEY,
  nombre TEXT NOT NULL,
  entidad TEXT NOT NULL DEFAULT 'PUEBLA',
  municipio TEXT NOT NULL DEFAULT '',
  localidad TEXT NOT NULL DEFAULT '',
  zona_escolar TEXT NOT NULL DEFAULT '',
  subsistema TEXT NOT NULL DEFAULT 'EMS',
  fuente_url TEXT NOT NULL,
  confianza TEXT NOT NULL DEFAULT 'alta' CHECK (confianza IN ('alta', 'media')),
  imported_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_official_cct_catalog_entidad_municipio
  ON public.official_cct_catalog (entidad, municipio);

COMMIT;
