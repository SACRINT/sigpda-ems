-- Migración PR 5.2: Columna SSoT Semestral para SemesterProjectBackbone (1 -> 3 -> N)
-- Aditiva, idempotente y segura sobre tabla `plannings`. No elimina ni muta datos existentes.

BEGIN;

ALTER TABLE public.plannings
  ADD COLUMN IF NOT EXISTS project_backbone_json JSONB DEFAULT NULL;

COMMIT;
