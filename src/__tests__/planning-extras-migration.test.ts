import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  ALL_PLANNING_EXTRA_TYPES,
  EVALUATION_EXTRA_TYPES,
  LEGACY_PLANNING_EXTRA_TYPES,
  NEW_DIVERSIFIED_EVALUATION_TYPES,
} from '@/lib/planning-extras-types';
import { CATALOGO_INSTRUMENTOS_EVALUACION } from '@/lib/catalogo-instrumentos';

describe('PR 5.1 · SQL Migration & CHECK Parity (planning_extras_type_check)', () => {
  const migrationPath = resolve(
    process.cwd(),
    'scripts/migrations/2026-12-pr51-planning-extras-types.sql'
  );
  const sqlContent = readFileSync(migrationPath, 'utf8');

  it('el script SQL es idempotente y envuelve DROP/ADD CONSTRAINT en BEGIN ... COMMIT', () => {
    expect(sqlContent).toMatch(/BEGIN\s*;/i);
    expect(sqlContent).toMatch(/DROP CONSTRAINT IF EXISTS planning_extras_type_check\s*;/i);
    expect(sqlContent).toMatch(/ADD CONSTRAINT planning_extras_type_check/i);
    expect(sqlContent).toMatch(/COMMIT\s*;/i);
  });

  it('la lista CHECK en SQL coincide 1:1 con ALL_PLANNING_EXTRA_TYPES (8 legacy + 13 nuevos usados, 0 huérfanos)', () => {
    const matches = Array.from(sqlContent.matchAll(/'([a-z0-9_]+)'::text/g)).map((m) => m[1]);
    expect(matches).toHaveLength(ALL_PLANNING_EXTRA_TYPES.length);
    expect(matches).toEqual([...ALL_PLANNING_EXTRA_TYPES]);

    // Preserva los 8 tipos heredados
    for (const legacyType of LEGACY_PLANNING_EXTRA_TYPES) {
      expect(matches).toContain(legacyType);
    }

    // Todos los 13 nuevos tipos en SQL están usados por al menos un instrumento del catálogo
    const usedByCatalog = new Set(CATALOGO_INSTRUMENTOS_EVALUACION.map((i) => i.extraType));
    for (const newType of NEW_DIVERSIFIED_EVALUATION_TYPES) {
      expect(matches).toContain(newType);
      expect(usedByCatalog.has(newType)).toBe(true);
    }

    // No existen tipos evaluativos extras no usados
    for (const evalType of EVALUATION_EXTRA_TYPES) {
      expect(usedByCatalog.has(evalType)).toBe(true);
    }
  });
});
