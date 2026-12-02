import type { FechasCortes } from '@/types/planning';

export type CicloSemestre = 'A' | 'B';

export interface FechasCortesOptions {
  semester?: number | string | null;
  applicationPeriod?: string | null;
}

/**
 * Calendario oficial SEP Puebla / DBEPA — Plan Anual 2026-2027
 * Semestre "A" (1.°, 3.° y 5.° semestre): 31 de agosto de 2026 al 29 de enero de 2027.
 */
export const FECHAS_CORTES_SEMESTRE_A: FechasCortes = {
  corte1: 'Del 12 al 16 de octubre de 2026',
  corte2: 'Del 23 al 27 de noviembre de 2026',
  corte3: 'Del 25 al 29 de enero de 2027',
};

/**
 * Calendario oficial SEP Puebla / DBEPA — Plan Anual 2026-2027
 * Semestre "B" (2.°, 4.° y 6.° semestre): 15 de febrero de 2027 al 9 de julio de 2027.
 */
export const FECHAS_CORTES_SEMESTRE_B: FechasCortes = {
  corte1: 'Del 5 al 9 de abril de 2027',
  corte2: 'Del 17 al 21 de mayo de 2027',
  corte3: 'Del 28 de junio al 2 de julio de 2027',
};

export const DEFAULT_PERIOD_SEMESTRE_A = 'Agosto 2026 – Enero 2027';
export const DEFAULT_PERIOD_SEMESTRE_B = 'Febrero 2027 – Julio 2027';

/**
 * Alias de compatibilidad hacia atrás (Semestre A 2026-2027).
 * Para nuevos usos con semestre conocido, prefiere getDefaultFechasCortes({ semester }).
 */
export const DEFAULT_FECHAS_CORTES: FechasCortes = FECHAS_CORTES_SEMESTRE_A;

function normalizeCalendarText(value?: string | null): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[–—]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSemesterNumber(semester?: number | string | null): number | null {
  if (typeof semester === 'number' && Number.isFinite(semester) && semester >= 1) {
    return Math.trunc(semester);
  }
  if (typeof semester === 'string') {
    const match = semester.match(/\d+/);
    if (match) {
      const parsed = Number.parseInt(match[0], 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }
  return null;
}

function normalizeOptions(
  options?: FechasCortesOptions | number | string | null
): FechasCortesOptions {
  if (typeof options === 'number' || typeof options === 'string') {
    return { semester: options };
  }
  return options ?? {};
}

/**
 * Determina si una asignatura pertenece al Semestre A (1.°, 3.°, 5.°)
 * o al Semestre B (2.°, 4.°, 6.°). Cuando no se proporciona semestre,
 * infiere el ciclo a partir del período de aplicación si indica meses de Semestre B.
 */
export function resolveCicloSemestre(
  options?: CicloSemestre | FechasCortesOptions | number | string | null
): CicloSemestre {
  if (typeof options === 'string') {
    const upper = options.trim().toUpperCase();
    if (upper === 'A') return 'A';
    if (upper === 'B') return 'B';
  }
  const { semester, applicationPeriod } = normalizeOptions(options);
  const parsedSemester = parseSemesterNumber(semester);
  if (parsedSemester !== null) {
    return parsedSemester % 2 === 0 ? 'B' : 'A';
  }

  const normalizedPeriod = normalizeCalendarText(applicationPeriod);
  if (
    /\b(semestre\s*b|20\d{2}\s*-?\s*b|febrero|marzo|abril|mayo|junio|julio|feb\b|jul\b|semestre\s+par)\b/.test(
      normalizedPeriod
    )
  ) {
    return 'B';
  }

  return 'A';
}

export function getDefaultFechasCortes(
  options?: CicloSemestre | FechasCortesOptions | number | string | null
): FechasCortes {
  const ciclo = resolveCicloSemestre(options);
  const source = ciclo === 'B' ? FECHAS_CORTES_SEMESTRE_B : FECHAS_CORTES_SEMESTRE_A;
  return { ...source };
}

export function getDefaultApplicationPeriod(
  options?: CicloSemestre | FechasCortesOptions | number | string | null
): string {
  const ciclo = resolveCicloSemestre(options);
  return ciclo === 'B' ? DEFAULT_PERIOD_SEMESTRE_B : DEFAULT_PERIOD_SEMESTRE_A;
}

export function getCicloSemestreLabel(
  options?: CicloSemestre | FechasCortesOptions | number | string | null
): string {
  const ciclo = resolveCicloSemestre(options);
  return ciclo === 'B'
    ? 'Semestre B (2.°, 4.° y 6.° semestre)'
    : 'Semestre A (1.°, 3.° y 5.° semestre)';
}

export function isDefaultFechasCortesOfCiclo(
  partial: Partial<FechasCortes> | null | undefined,
  ciclo: CicloSemestre
): boolean {
  if (!partial) return false;
  const defaults = ciclo === 'B' ? FECHAS_CORTES_SEMESTRE_B : FECHAS_CORTES_SEMESTRE_A;
  const entries: Array<[keyof FechasCortes, string | undefined]> = [
    ['corte1', partial.corte1],
    ['corte2', partial.corte2],
    ['corte3', partial.corte3],
  ];
  let hasAnyValue = false;
  for (const [key, value] of entries) {
    const norm = normalizeCalendarText(value);
    if (!norm) continue;
    hasAnyValue = true;
    if (norm !== normalizeCalendarText(defaults[key])) {
      return false;
    }
  }
  return hasAnyValue;
}

const KNOWN_SEMESTRE_A_PERIODS = new Set([
  'agosto 2026 - enero 2027',
  'agosto - enero 2027',
  'agosto - diciembre 2026',
  'agosto 2026 - diciembre 2026',
  'ago-dic 2026',
  'ago - dic 2026',
  'ago-ene 2027',
  'ago - ene 2027',
  'semestre a',
  '2026-a',
  'semestre 2026-2027',
  'ciclo escolar 2026-2027',
]);

const KNOWN_SEMESTRE_B_PERIODS = new Set([
  'febrero 2027 - julio 2027',
  'febrero - julio 2027',
  'feb-jul 2027',
  'feb - jul 2027',
  'semestre b',
  '2027-b',
  '2026-b',
  'semestre par',
]);

export function isDefaultApplicationPeriodOfCiclo(
  period: string | null | undefined,
  ciclo: CicloSemestre
): boolean {
  const norm = normalizeCalendarText(period);
  if (!norm) return false;
  return ciclo === 'B'
    ? KNOWN_SEMESTRE_B_PERIODS.has(norm)
    : KNOWN_SEMESTRE_A_PERIODS.has(norm);
}

/**
 * Reconcilia las fechas de cortes para el semestre/ciclo objetivo:
 * - Si están vacías o contienen exactamente los valores oficiales del ciclo opuesto
 *   (p. ej. fechas de Semestre A heredadas de un borrador previo al crear una UAC de 2.°/4.°/6.°),
 *   se actualizan automáticamente a las fechas oficiales del ciclo objetivo.
 * - Si el docente capturó fechas personalizadas, se preservan íntegramente.
 */
export function reconcileFechasCortesForSemester(
  partial?: Partial<FechasCortes> | null,
  options?: FechasCortesOptions
): FechasCortes {
  const targetCiclo = resolveCicloSemestre(options);
  const oppositeCiclo: CicloSemestre = targetCiclo === 'A' ? 'B' : 'A';
  const targetDefaults = getDefaultFechasCortes(targetCiclo);

  if (!partial || isDefaultFechasCortesOfCiclo(partial, oppositeCiclo)) {
    return targetDefaults;
  }

  return {
    corte1: partial.corte1?.trim() || targetDefaults.corte1,
    corte2: partial.corte2?.trim() || targetDefaults.corte2,
    corte3: partial.corte3?.trim() || targetDefaults.corte3,
  };
}

/**
 * Reconcilia el período de aplicación para el semestre objetivo.
 * Si está vacío o corresponde a un período estándar del ciclo opuesto cuando el semestre
 * es conocido, aplica el período oficial del ciclo correspondiente; si es personalizado, lo respeta.
 */
export function reconcileApplicationPeriodForSemester(
  period?: string | null,
  options?: FechasCortesOptions
): string {
  const trimmed = period?.trim() || '';
  const hasExplicitSemester = parseSemesterNumber(options?.semester) !== null;
  const targetCiclo = resolveCicloSemestre({
    semester: options?.semester,
    applicationPeriod: trimmed || options?.applicationPeriod,
  });
  const oppositeCiclo: CicloSemestre = targetCiclo === 'A' ? 'B' : 'A';

  if (!trimmed) {
    return getDefaultApplicationPeriod(targetCiclo);
  }

  if (hasExplicitSemester && isDefaultApplicationPeriodOfCiclo(trimmed, oppositeCiclo)) {
    return getDefaultApplicationPeriod(targetCiclo);
  }

  return trimmed;
}

export function resolveFechasCortes(
  partial?: Partial<FechasCortes> | null,
  options?: FechasCortesOptions
): FechasCortes {
  return reconcileFechasCortesForSemester(partial, options);
}

export function buildFechasCortesPromptBlock(
  partial?: Partial<FechasCortes> | null,
  options?: FechasCortesOptions
): string {
  const fechas = resolveFechasCortes(partial, options);
  return [
    'Fechas oficiales de cortes de evaluación:',
    `  • Corte 1: ${fechas.corte1}`,
    `  • Corte 2: ${fechas.corte2}`,
    `  • Corte 3: ${fechas.corte3}`,
  ].join('\n');
}
