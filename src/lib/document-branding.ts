/**
 * document-branding.ts — Configuración Centralizada de Marca Institucional y Metadatos Documentales
 * SIGPDA-EMS · MCCEMS Puebla 2026-2027
 *
 * Single Source of Truth para:
 * 1. Nombres institucionales, siglas y membretes oficiales.
 * 2. Catálogo maestro de tipos de extras didácticos con etiquetas, paleta RGB/HEX e iconos.
 * 3. Resolvedores dinámicos de cabeceras y pies de página adaptables por plantel/CCT/ciclo.
 * 4. Sanitización Unicode normalizada (NFD) para nombres de archivo limpios y descriptivos.
 */

import { SCHOOL_YEAR } from '@/lib/config';
import { getRuntimePlatformName } from '@/lib/platform/platform-name-shared';
import { CCT_NO_REGISTRADO, PLANTEL_NO_REGISTRADO } from '@/lib/school-identity';
import type { RGB } from '@/lib/visual-engine/design-tokens';
import { resolveBlockNumber } from '@/lib/curricular-blocks';

export interface BrandingContext {
  cct?: string;
  cct_plantel?: string;
  schoolName?: string;
  school_name?: string;
  cycle?: string;
  academic_cycle?: string;
  subsistema?: 'bge' | 'bt' | string;
  teacherName?: string;
  zone?: string;
  semester?: number | string;
  uacName?: string;
}

export const INSTITUTIONAL_DEFAULTS = {
  SUBSECRETARIA: 'SUBSECRETARÍA DE EDUCACIÓN MEDIA SUPERIOR',
  DIRECCION: 'DIRECCIÓN DE EDUCACIÓN MEDIA SUPERIOR',
  SIGLA: 'MCCEMS',
  ORGANISMO: 'MCCEMS',
  DEFAULT_CYCLE: SCHOOL_YEAR,
  DEFAULT_CCT: CCT_NO_REGISTRADO,
  SUPERVISION_FALLBACK: 'SUPERVISIÓN DE BACHILLERATOS',
} as const;

export interface DocTypeMetadata {
  label: string;
  shortLabel: string;
  color: RGB;
  hex: string;
  icon: string;
  description: string;
}

export const DOC_TYPE_CONFIG: Record<string, DocTypeMetadata> = {
  lesson_plan: {
    label: 'PLAN DE CLASE (50 min)',
    shortLabel: 'PLAN DE CLASE',
    color: [26, 26, 46],
    hex: '1A1A2E',
    icon: '📋',
    description: 'Guion instruccional de 50 minutos con momentos pedagógicos y roles activos.',
  },
  rubric: {
    label: 'RÚBRICA ANALÍTICA DE EVALUACIÓN',
    shortLabel: 'RÚBRICA',
    color: [15, 52, 96],
    hex: '0F3460',
    icon: '📊',
    description: 'Matriz analítica de desempeño con niveles e indicadores socioformativos.',
  },
  checklist: {
    label: 'LISTA DE COTEJO FORMATIVA',
    shortLabel: 'LISTA DE COTEJO',
    color: [1, 88, 76],
    hex: '01584C',
    icon: '✅',
    description: 'Instrumento dicotómico para verificación rápida de criterios de entrega.',
  },
  material: {
    label: 'MATERIALES DIDÁCTICOS E INSUMOS',
    shortLabel: 'MATERIAL DIDÁCTICO',
    color: [120, 53, 15],
    hex: '78350F',
    icon: '📦',
    description: 'Insumos, reactivos, herramientas y recursos necesarios para la sesión.',
  },
  practice_guide: {
    label: 'GUÍA DE TRABAJO DEL ESTUDIANTE',
    shortLabel: 'GUÍA DEL ESTUDIANTE',
    color: [76, 29, 149],
    hex: '4C1D95',
    icon: '📘',
    description: 'Cuaderno operativo del estudiante con consignas prácticas situadas.',
  },
  teacher_guide: {
    label: 'SOLUCIONARIO Y PAUTAS DOCENTES',
    shortLabel: 'SOLUCIONARIO DOCENTE',
    color: [27, 107, 138],
    hex: '1B6B8A',
    icon: '🔒',
    description: 'Guía pedagógica de mediación, respuestas esperadas y retroalimentación.',
  },
  visual: {
    label: 'RECURSOS VISUALES E INFOGRAFÍAS',
    shortLabel: 'VISUALES',
    color: [37, 99, 235],
    hex: '2563EB',
    icon: '🎨',
    description: 'Diagramas, infografías y artefactos visuales de apoyo curricular.',
  },
  evaluation: {
    label: 'CUESTIONARIO DIAGNÓSTICO DE SABERES',
    shortLabel: 'DIAGNÓSTICO',
    color: [15, 52, 96],
    hex: '0F3460',
    icon: '🎯',
    description: 'Instrumento diagnóstico de activación de saberes previos y evaluación formativa MCCEMS.',
  },
  observation_guide: {
    label: 'GUÍA DE OBSERVACIÓN DE DESEMPEÑO',
    shortLabel: 'GUÍA DE OBSERVACIÓN',
    color: [14, 116, 144],
    hex: '0E7490',
    icon: '👁️',
    description: 'Registro sistemático de desempeño procedimental en laboratorio, taller o práctica situada.',
  },
  scale: {
    label: 'ESCALA ESTIMATIVA DE DESEMPEÑO',
    shortLabel: 'ESCALA ESTIMATIVA',
    color: [79, 70, 229],
    hex: '4F46E5',
    icon: '📏',
    description: 'Escala graduada de frecuencia, calidad y desempeño colaborativo socioemocional.',
  },
  bitacora: {
    label: 'BITÁCORA EXPERIMENTAL Y DE PROCESO',
    shortLabel: 'BITÁCORA',
    color: [180, 83, 9],
    hex: 'B45309',
    icon: '📓',
    description: 'Registro longitudinal de hipótesis, mediciones, errores críticos y hallazgos.',
  },
  portfolio: {
    label: 'PORTAFOLIO DE EVIDENCIAS FORMATIVO',
    shortLabel: 'PORTAFOLIO',
    color: [21, 128, 61],
    hex: '15803D',
    icon: '🗂️',
    description: 'Compendio seleccionado y reflexivo de evidencias representativas del bloque.',
  },
  case_guide: {
    label: 'GUÍA DE ANÁLISIS Y ESTUDIO DE CASO',
    shortLabel: 'ESTUDIO DE CASO',
    color: [124, 58, 237],
    hex: '7C3AED',
    icon: '🔍',
    description: 'Instrumento analítico para problematización, dilemas éticos y toma de decisiones.',
  },
  validation_matrix: {
    label: 'MATRIZ DE VALIDACIÓN TÉCNICA Y PROTOTIPOS',
    shortLabel: 'VALIDACIÓN STEAM',
    color: [194, 65, 12],
    hex: 'C2410C',
    icon: '⚙️',
    description: 'Verificación de requerimientos funcionales, pruebas de estrés y calibración de prototipos.',
  },
  metacognitive_diary: {
    label: 'DIARIO METACOGNITIVO Y AUTOEVALUACIÓN',
    shortLabel: 'DIARIO METACOGNITIVO',
    color: [6, 95, 70],
    hex: '065F46',
    icon: '🪞',
    description: 'Instrumento reflexivo de autorregulación y transferencia de estrategias de aprendizaje.',
  },
  exit_ticket: {
    label: 'TICKETS DE SALIDA Y MICRO-EVALUACIÓN',
    shortLabel: 'TICKETS DE SALIDA',
    color: [30, 64, 175],
    hex: '1E40AF',
    icon: '🎟️',
    description: 'Compendio de micro-instrumentos rápidos de cierre por sesión (5–10 minutos).',
  },
  exam: {
    label: 'PRUEBA OBJETIVA MIXTA CONTEXTUALIZADA',
    shortLabel: 'PRUEBA OBJETIVA',
    color: [30, 41, 59],
    hex: '1E293B',
    icon: '📝',
    description: 'Instrumento estructurado de selección, correspondencia y resolución breve situada.',
  },
  anecdotal_record: {
    label: 'REGISTRO ANECDÓTICO DE DESEMPEÑO',
    shortLabel: 'REGISTRO ANECDÓTICO',
    color: [109, 40, 217],
    hex: '6D28D9',
    icon: '🗒️',
    description: 'Registro narrativo de hechos observables, mediación y acuerdos de seguimiento.',
  },
  debate_guide: {
    label: 'GUÍA DE DEBATE Y DISERTACIÓN DIALÓGICA',
    shortLabel: 'GUÍA DE DEBATE',
    color: [190, 24, 93],
    hex: 'BE185D',
    icon: '🗣️',
    description: 'Evaluación argumentativa de tesis, uso de evidencias y réplica respetuosa en foro.',
  },
  safety_checklist: {
    label: 'LISTA DE VERIFICACIÓN DE SEGURIDAD Y NOM',
    shortLabel: 'SEGURIDAD Y NOM',
    color: [185, 28, 28],
    hex: 'B91C1C',
    icon: '🦺',
    description: 'Control obligatorio de EPP, protocolo operativo y normatividad NOM en taller o laboratorio.',
  },
  graphic_organizer_matrix: {
    label: 'MATRIZ PARA ORGANIZADORES GRÁFICOS',
    shortLabel: 'ORGANIZADOR GRÁFICO',
    color: [15, 118, 110],
    hex: '0F766E',
    icon: '🕸️',
    description: 'Evaluación analítica de jerarquía conceptual, conectores semánticos y síntesis visual.',
  },
};

export interface HeaderBranding {
  topSup: string;
  typeLabel: string;
  shortLabel: string;
  color: RGB;
  hex: string;
  icon: string;
  cycle: string;
  cct: string;
  schoolName: string;
}

/**
 * Resuelve la información de cabecera institucional según el tipo de documento y el contexto del plantel.
 */
export function resolveHeaderBranding(docType: string, ctx?: BrandingContext): HeaderBranding {
  const meta = DOC_TYPE_CONFIG[docType] || {
    label: 'RECURSO DIDÁCTICO INSTITUCIONAL',
    shortLabel: 'RECURSO',
    color: [26, 26, 46] as RGB,
    hex: '1A1A2E',
    icon: '📄',
    description: 'Documento didáctico oficial.',
  };

  const cycle = ctx?.cycle || ctx?.academic_cycle || INSTITUTIONAL_DEFAULTS.DEFAULT_CYCLE;
  const cct = ctx?.cct || ctx?.cct_plantel || INSTITUTIONAL_DEFAULTS.DEFAULT_CCT;
  const schoolName = ctx?.schoolName || ctx?.school_name || PLANTEL_NO_REGISTRADO;

  const topSup = docType === 'lesson_plan'
    ? ''
    : `${INSTITUTIONAL_DEFAULTS.ORGANISMO} — SECUENCIAS DIDÁCTICAS ${cycle}`;

  return {
    topSup,
    typeLabel: meta.label,
    shortLabel: meta.shortLabel,
    color: meta.color,
    hex: meta.hex,
    icon: meta.icon,
    cycle,
    cct,
    schoolName,
  };
}

export interface FooterBranding {
  leftText: string;
  rightText: string;
  dividerColor: RGB;
  textColor: RGB;
}

/**
 * Limpia un título de bloque eliminando prefijos redundantes como "Bloque 1:", "Bloque 1 (Corte 1):"
 * para evitar construcciones duplicadas ("Bloque 1: Bloque 1 (Corte 1)").
 */
export function normalizeBlockTitle(rawTitle: string | null | undefined, blockNum?: number | null): string {
  const raw = (rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';

  // Deduplicar si ya viene repetido "Bloque 1 (Corte 1): Bloque 1 (Corte 1)" o "Bloque 1: Bloque 1 (Corte 1)"
  const deduped = raw.replace(
    /^(Bloque\s+(\d+))(\s*\(\s*Corte\s+\d+\s*\))?\s*[:\-–—]\s*Bloque\s+\2(\s*\(\s*Corte\s+\d+\s*\))?(?:\s*[:\-–—]\s*)?/i,
    (_m, blockPrefix: string, _num: string, firstCorte?: string, secondCorte?: string) =>
      `${blockPrefix}${firstCorte ?? secondCorte ?? ''}`.replace(/\s+/g, ' ').trim() + ': '
  );

  // Quitar prefijo "Bloque N (Corte M):" o "Bloque N:"
  const stripped = deduped
    .replace(
      new RegExp(
        `^Bloque\\s+${blockNum ?? '\\d+'}(?:\\s*\\(\\s*Corte\\s+\\d+\\s*\\))?\\s*(?:[:\\-–—]\\s*|$)`,
        'i'
      ),
      ''
    )
    .trim();

  if (!stripped || /^Bloque\s+\d+(?:\s*\(\s*Corte\s+\d+\s*\))?$/i.test(stripped)) {
    const corteMatch = deduped.match(/\(\s*Corte\s+\d+\s*\)/i);
    return corteMatch ? corteMatch[0].replace(/\s+/g, ' ') : '';
  }

  return stripped;
}

/**
 * Construye un título documental canónico sin duplicar nunca "Bloque N: Bloque N".
 */
export function composeDocumentTitle(
  docLabel: string,
  blockNum: number,
  rawBlockTitle?: string | null
): string {
  const cleanLabel = (docLabel || '').trim();
  const normalizedBlock = normalizeBlockTitle(rawBlockTitle, blockNum);
  if (!normalizedBlock) {
    return `${cleanLabel} · Bloque ${blockNum}`;
  }
  if (/^\(\s*Corte\s+\d+\s*\)$/i.test(normalizedBlock)) {
    return `${cleanLabel} · Bloque ${blockNum} ${normalizedBlock}`;
  }
  return `${cleanLabel} · Bloque ${blockNum}: ${normalizedBlock}`;
}

/**
 * Recorta etiquetas o títulos largos en frontera de palabra evitando cortar palabras a la mitad
 * o dejar separadores/puntuación colgante (ej. `Bloque 1: Bloq` -> `Bloque 1`).
 */
export function truncateLabelAtWordBoundary(title: string, maxLength: number): string {
  const clean = (title || '')
    .replace(
      /\b(Bloque\s+(\d+))(\s*\(\s*Corte\s+\d+\s*\))?\s*[:\-–—]\s*Bloque\s+\2(\s*\(\s*Corte\s+\d+\s*\))?(?:\s*([:\-–—])\s*)?/gi,
      (_m, blockPrefix: string, _num: string, firstCorte?: string, secondCorte?: string, trailingSep?: string) => {
        const resolved = `${blockPrefix}${firstCorte ?? secondCorte ?? ''}`.replace(/\s+/g, ' ').trim();
        if (!trailingSep) return resolved;
        return trailingSep === ':' ? `${resolved}: ` : `${resolved} ${trailingSep} `;
      }
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLength) return clean;

  const slice = clean.slice(0, maxLength);
  let cut = slice;
  if (clean.length > maxLength && !/\s/.test(clean[maxLength])) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace >= Math.floor(maxLength * 0.4)) {
      cut = slice.slice(0, lastSpace);
    }
  }
  return cut.replace(/[\s:·,;.\-–—(]+$/g, '').trim() || slice.trim();
}

/**
 * Resuelve el texto de pie de página para documentos y reportes oficiales.
 */
export function resolveFooterBranding(
  docType: string,
  title: string,
  ctx?: BrandingContext,
  page = 1,
  totalPages = 1,
  blockIndex?: number | null
): FooterBranding {
  const meta = DOC_TYPE_CONFIG[docType] || {
    shortLabel: 'RECURSO',
    color: [26, 26, 46] as RGB,
  };

  const blockNum = resolveBlockNumber(blockIndex);
  const blockSuffix = blockNum != null ? ` · Bloque ${blockNum}` : '';
  const safeTitle = truncateLabelAtWordBoundary(title || '', 55);
  const leftText = docType === 'lesson_plan'
    ? `${getRuntimePlatformName()} · ${meta.shortLabel}${blockSuffix}`
    : `${getRuntimePlatformName()} · ${meta.shortLabel}${safeTitle ? ` · ${safeTitle}` : ''}`;
  const rightText = `Página ${page} de ${totalPages}`;

  return {
    leftText,
    rightText,
    dividerColor: [230, 81, 0], // Accent orange
    textColor: [120, 120, 120],
  };
}

/**
 * Sanitiza un título para generar nombres de archivo seguros, legibles y sin underscores destructivos.
 * Normaliza caracteres Unicode eliminando tildes y diacríticos sin convertirlos a guiones bajos.
 *
 * Ejemplo: "Rúbrica Analítica de Evaluación" -> "rubrica_analitica_de_evaluacion"
 */
export function sanitizeDocFilename(
  title: string,
  maxLength = 60,
  prefix?: string
): string {
  const clean = (title || 'documento')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // Elimina acentos sin sustituir por _
    .replace(/[^a-z0-9\s_-]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  const base = prefix ? `${prefix}_${clean}` : clean;
  return base.substring(0, maxLength);
}

/**
 * Sanitiza títulos de extras garantizando que la identificación de bloque
 * ("Bloque N") SOBREVIVA al corte del nombre de archivo.
 *
 * Títulos tipo "Materiales Didácticos e Insumos del Docente · Bloque 2: Sistemas…"
 * producían con sanitizeDocFilename simple nombres sin número de bloque
 * ("…del_docente_bloque.pdf" cortado justo antes del "2"), haciendo indistinguibles
 * los PDFs de los 3 bloques. Esta variante reordena a "{tipo}_bloque_N_{tema}".
 *
 * Fallback: mismo comportamiento que sanitizeDocFilename si no hay patrón de bloque.
 */
export function sanitizeDocFilenameWithBlock(title: string, maxLength = 70): string {
  const raw = (title || '').trim();
  const m = raw.match(/^(.*?)\s*·\s*Bloque\s+(\d+)(?:\s*:\s*|\s+|$)(.*)$/i);
  if (!m) return sanitizeDocFilename(raw, maxLength);
  const slugTipo = sanitizeDocFilename(m[1], 60);
  const tail = (m[3] || '').trim();
  if (!tail) return `${slugTipo}_bloque_${m[2]}`.substring(0, maxLength);
  const temaBudget = Math.max(8, maxLength - slugTipo.length - `_bloque_${m[2]}`.length - 1);
  const slugTema = sanitizeDocFilename(tail, temaBudget);
  return `${slugTipo}_bloque_${m[2]}${slugTema ? `_${slugTema}` : ''}`.substring(0, maxLength);
}
