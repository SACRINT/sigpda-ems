-- PR 5.1 · Evaluación Diversificada: extensión idempotente de planning_extras_type_check
-- SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
--
-- Mantiene los 8 tipos existentes:
--   rubric, checklist, material, lesson_plan, practice_guide, teacher_guide, visual, evaluation
-- Y añade exclusivamente los 13 tipos nuevos efectivamente usados por los 19 instrumentos del catálogo:
--   observation_guide, scale, bitacora, portfolio, case_guide, validation_matrix,
--   metacognitive_diary, exit_ticket, exam, anecdotal_record, debate_guide,
--   safety_checklist, graphic_organizer_matrix
-- (Total: 21 valores en CHECK; 0 tipos sin uso).
--
-- Verificación obligatoria previa en Neon dentro de BEGIN ... ROLLBACK antes de aprobar merge.

BEGIN;

ALTER TABLE public.planning_extras
  DROP CONSTRAINT IF EXISTS planning_extras_type_check;

ALTER TABLE public.planning_extras
  ADD CONSTRAINT planning_extras_type_check
  CHECK (
    type = ANY (
      ARRAY[
        'rubric'::text,
        'checklist'::text,
        'material'::text,
        'lesson_plan'::text,
        'practice_guide'::text,
        'teacher_guide'::text,
        'visual'::text,
        'evaluation'::text,
        'observation_guide'::text,
        'scale'::text,
        'bitacora'::text,
        'portfolio'::text,
        'case_guide'::text,
        'validation_matrix'::text,
        'metacognitive_diary'::text,
        'exit_ticket'::text,
        'exam'::text,
        'anecdotal_record'::text,
        'debate_guide'::text,
        'safety_checklist'::text,
        'graphic_organizer_matrix'::text
      ]
    )
  );

COMMIT;
