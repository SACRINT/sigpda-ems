// src/lib/materials/auto-tokenize.ts
/**
 * auto-tokenize.ts — Recuperación determinista de tokens [[material:slug]]
 * a partir de texto libre (la IA no siempre emite el token; esto lo compensa).
 * Degradación D9 intacta: solo transforma texto que matchea un slug REAL del catálogo.
 * SIGPDA-EMS · Ciclo Escolar 2026-2027
 */

import { MATERIALES_CATALOG, getMaterial, type MaterialCategory } from './materials-catalog';
import { normalizeUnicode } from '@/lib/utils/normalize';

export interface AutoTokenizeOptions {
  uacName?: string;
  component?: string;
  allowedCategories?: MaterialCategory[];
  forbiddenSlugs?: string[];
  forbiddenCrossDomainTerms?: string[];
}

interface CatalogVariant {
  slug: string;
  normalizedPattern: string;
  regex: RegExp;
  length: number;
  orderIndex: number;
}

interface VariantIndex {
  variants: CatalogVariant[];
  byAnchorWord: Map<string, CatalogVariant[]>;
  alwaysCheck: CatalogVariant[];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Cache singleton de variantes precompiladas ordenadas de mayor a menor longitud
 * e indexadas por su token alfanumérico más específico (aceleración O(1) sin pérdida).
 */
let cachedVariantIndex: VariantIndex | null = null;

const DANGLING_CONNECTORS = new Set([
  'de', 'del', 'para', 'con', 'en', 'por', 'sin', 'a', 'al', 'y', 'o', 'e', 'u', 'la', 'el', 'los', 'las', 'un', 'una',
]);

const AMBIGUOUS_GENERIC_PREFIXES = new Set([
  'tabla de', 'tablas de',
  'juego de', 'juegos de',
  'fuente de', 'fuentes de',
  'plano de', 'planos de',
  'equipo de', 'equipos de',
  'material de', 'materiales de',
  'sistema de', 'sistemas de',
  'control de', 'controles de',
  'lector de', 'lectores de',
  'medidor de', 'medidores de',
  'sensor de', 'sensores de',
  'prueba de', 'pruebas de',
  'tarjeta de', 'tarjetas de',
  'bloque de', 'bloques de',
  'disco de', 'discos de',
  'linea de', 'lineas de',
  'mapa de', 'mapas de',
  'cuaderno de', 'cuadernos de',
  'red de', 'redes de',
  'kit de', 'kits de',
  'caja de', 'cajas de',
  'frasco de', 'frascos de',
  'tubo de', 'tubos de',
  'cable de', 'cables de',
  'cinta de', 'cintas de',
]);

function getVariantIndex(): VariantIndex {
  if (cachedVariantIndex) return cachedVariantIndex;

  const rawVariantsMap = new Map<string, string>(); // normalizedPattern -> slug

  for (const m of MATERIALES_CATALOG) {
    const candidatePhrases: string[] = [
      m.name,
      ...(m.aliases || []),
      m.slug,
      m.slug.replace(/-/g, ' '),
    ];

    if (m.name.includes('/')) {
      m.name.split('/').forEach((p) => candidatePhrases.push(p.trim()));
    }
    if (m.name.includes('(')) {
      candidatePhrases.push(m.name.replace(/\(.*?\)/g, '').trim());
    }

    const cleanName = m.name.replace(/\(.*?\)/g, '').replace(/[/]/g, ' ').trim();
    const words = cleanName.split(/\s+/);
    if (words.length >= 2) {
      const secondWordNorm = normalizeUnicode(words[1]).toLowerCase();
      // Solo agregar subfrase de 2 palabras si la segunda palabra NO es preposición/conector colgante
      if (!DANGLING_CONNECTORS.has(secondWordNorm)) {
        candidatePhrases.push(words.slice(0, 2).join(' '));
      }
    }
    if (words.length >= 3) {
      const thirdWordNorm = normalizeUnicode(words[2]).toLowerCase();
      if (!DANGLING_CONNECTORS.has(thirdWordNorm)) {
        candidatePhrases.push(words.slice(0, 3).join(' '));
      }
    }

    for (const phrase of candidatePhrases) {
      if (!phrase) continue;
      const norm = normalizeUnicode(phrase)
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const normWords = norm.split(' ');
      const lastWord = normWords[normWords.length - 1];
      if (DANGLING_CONNECTORS.has(lastWord) || AMBIGUOUS_GENERIC_PREFIXES.has(norm)) {
        continue;
      }

      if (norm.length >= 6) {
        if (!rawVariantsMap.has(norm)) {
          rawVariantsMap.set(norm, m.slug);
        }

        // Plural simple si singular >= 6
        const plural = /[aeiou]$/.test(norm) ? norm + 's' : norm + 'es';
        if (!AMBIGUOUS_GENERIC_PREFIXES.has(plural) && !rawVariantsMap.has(plural)) {
          rawVariantsMap.set(plural, m.slug);
        }
      }
    }
  }

  const list: CatalogVariant[] = [];
  for (const [pattern, slug] of rawVariantsMap.entries()) {
    const escaped = escapeRegExp(pattern).replace(/\s+/g, '\\s+');
    list.push({
      slug,
      normalizedPattern: pattern,
      regex: new RegExp(`\\b${escaped}\\b`, 'gi'),
      length: pattern.length,
      orderIndex: 0,
    });
  }

  // Ordenar de mayor a menor longitud para priorizar las frases más específicas
  list.sort((a, b) => b.length - a.length);

  const byAnchorWord = new Map<string, CatalogVariant[]>();
  const alwaysCheck: CatalogVariant[] = [];

  for (let idx = 0; idx < list.length; idx++) {
    const variant = list[idx];
    variant.orderIndex = idx;
    const pat = variant.normalizedPattern;
    const tokens = pat.match(/[a-z0-9]+/g);
    if (!tokens || tokens.length === 0 || pat.startsWith('-') || pat.endsWith('-')) {
      alwaysCheck.push(variant);
      continue;
    }
    // Elegir el token más largo como ancla para minimizar colisiones
    let anchor = tokens[0];
    for (let t = 1; t < tokens.length; t++) {
      if (tokens[t].length > anchor.length) anchor = tokens[t];
    }
    const bucket = byAnchorWord.get(anchor);
    if (bucket) {
      bucket.push(variant);
    } else {
      byAnchorWord.set(anchor, [variant]);
    }
  }

  cachedVariantIndex = { variants: list, byAnchorWord, alwaysCheck };
  return cachedVariantIndex;
}

interface MatchSpan {
  start: number;
  end: number;
  slug: string;
  matchedText: string;
}

/**
 * Encuentra coincidencias no solapadas en un texto normalizado y extrae los spans correspondientes.
 */
function findSpansInSegment(segment: string, options?: AutoTokenizeOptions): MatchSpan[] {
  if (!segment || !/[a-zA-Z]/.test(segment)) return [];

  const normSegment = normalizeUnicode(segment);
  const { byAnchorWord, alwaysCheck } = getVariantIndex();
  const wordTokens = normSegment.match(/[a-z0-9]+/g);
  if (!wordTokens && alwaysCheck.length === 0) return [];

  const candidateSet = new Set<CatalogVariant>(alwaysCheck);
  if (wordTokens) {
    const uniqueWords = new Set(wordTokens);
    for (const word of uniqueWords) {
      const bucket = byAnchorWord.get(word);
      if (bucket) {
        for (let i = 0; i < bucket.length; i++) {
          candidateSet.add(bucket[i]);
        }
      }
    }
  }
  if (candidateSet.size === 0) return [];

  // Preservar el orden determinista de mayor a menor longitud antes de resolver solapamientos
  const candidates = Array.from(candidateSet).sort((a, b) => a.orderIndex - b.orderIndex);
  const spans: MatchSpan[] = [];

  const normUac = options?.uacName
    ? normalizeUnicode(`${options.uacName} ${options.component || ''}`).toLowerCase()
    : '';
  const isCulinary = normUac
    ? /gastronom|alimentos y bebidas|reposteri|panaderi|culinari|cocina\b/i.test(normUac)
    : false;
  const isDrawingOrExact = normUac
    ? /dibujo|expresion grafica|arquitectur|cad\b|pensamiento matematico|fisica|quimica/i.test(normUac)
    : false;

  for (const variant of candidates) {
    variant.regex.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = variant.regex.exec(normSegment)) !== null) {
      const start = match.index;
      const end = start + match[0].length;

      // 1. Verificar solapamiento con spans ya aceptados (de mayor longitud)
      const overlaps = spans.some((s) => !(end <= s.start || start >= s.end));
      if (overlaps) continue;

      // 2. Protección URL: no transformar si está precedido de http/https/www en ±40 caracteres
      const leftContext = segment.slice(Math.max(0, start - 40), start);
      if (/(?:https?:\/\/|www\.)\S*$/i.test(leftContext)) {
        continue;
      }

      // 3. Protección JSON key: no transformar si es clave de JSON seguida de '":'
      const rightContext = segment.slice(end, end + 10);
      if (/^\s*":/.test(rightContext)) {
        continue;
      }

      const item = getMaterial(variant.slug);
      if (!item) continue;

      // 4. Blindaje Disciplinar (Fase 1)
      if (options) {
        if (options.forbiddenSlugs?.includes(variant.slug)) {
          continue;
        }

        if (options.allowedCategories && options.allowedCategories.length > 0) {
          if (!options.allowedCategories.includes(item.category)) {
            continue;
          }
        }

        if (normUac) {
          // Bloquear materiales culinarios/alimentos en cualquier disciplina no culinaria
          if (!isCulinary && item.category === 'alimentos') {
            continue;
          }

          // En dibujo técnico y ciencias exactas, bloquear slugs o alias de cocina
          if (isDrawingOrExact && (
            item.category === 'alimentos' ||
            variant.slug.includes('cortar') ||
            variant.slug.includes('cocina') ||
            variant.slug.includes('cuchillo') ||
            variant.slug.includes('batidora') ||
            variant.normalizedPattern.includes('tabla de picar') ||
            variant.normalizedPattern.includes('cuchillo')
          )) {
            continue;
          }

          if (options.forbiddenCrossDomainTerms && options.forbiddenCrossDomainTerms.length > 0) {
            const normPat = variant.normalizedPattern.toLowerCase();
            const isBlocked = options.forbiddenCrossDomainTerms.some((term) => {
              const normTerm = normalizeUnicode(term).toLowerCase();
              return normPat.includes(normTerm) || variant.slug.includes(normTerm);
            });
            if (isBlocked) continue;
          }
        }
      }

      const matchedText = segment.slice(start, end);
      spans.push({
        start,
        end,
        slug: variant.slug,
        matchedText,
      });
    }
  }

  // Ordenar spans cronológicamente por índice de inicio
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

/**
 * Transforma texto libre reemplazando menciones a materiales del catálogo con tokens [[material:slug]].
 * Idempotente y seguro: no altera URLs, tokens existentes ni palabras cortas (< 6 caracteres).
 * Soporta opciones de filtrado disciplinar (Fase 1).
 */
export function autoTokenizeMaterials(text: string, options?: AutoTokenizeOptions): string {
  if (!text || typeof text !== 'string' || !/[a-zA-Z]/.test(text)) {
    return text;
  }

  // F-03: Normalizar a NFC para garantizar alineación 1:1 de offsets de slice
  const nfcText = text.normalize('NFC');

  // Partir por tokens existentes para no doble-tokenizar
  const parts = nfcText.split(/(\[\[[^\]]*\]\])/);

  return parts
    .map((part) => {
      // Si ya es un token [[...]], devolverlo intacto
      if (part.startsWith('[[') && part.endsWith(']]')) {
        return part;
      }

      const spans = findSpansInSegment(part, options);
      if (spans.length === 0) {
        return part;
      }

      let result = '';
      let lastIndex = 0;

      for (const span of spans) {
        result += part.slice(lastIndex, span.start);
        // Si el texto original medía >= 10 chars, preservar etiqueta original
        if (span.matchedText.length >= 10) {
          result += `[[material:${span.slug}|${span.matchedText}]]`;
        } else {
          result += `[[material:${span.slug}]]`;
        }
        lastIndex = span.end;
      }

      result += part.slice(lastIndex);
      return result;
    })
    .join('');
}

/**
 * Devuelve los ítems del catálogo detectados en el texto (sin transformarlo).
 * Devuelve slugs únicos en orden de aparición.
 */
export function detectCatalogMaterials(
  text: string,
  options?: AutoTokenizeOptions
): { slug: string; matchedText: string }[] {
  if (!text || typeof text !== 'string' || !/[a-zA-Z]/.test(text)) {
    return [];
  }

  // F-03: Normalizar a NFC para alineación uniforme de offsets
  const nfcText = text.normalize('NFC');
  const parts = nfcText.split(/(\[\[[^\]]*\]\])/);
  const detected: { slug: string; matchedText: string }[] = [];
  const seenSlugs = new Set<string>();

  for (const part of parts) {
    if (part.startsWith('[[') && part.endsWith(']]')) {
      // Extraer slug de token existente si aplica
      const m = part.match(/^\[\[material:([a-z0-9-]+)(?:\|.*)?\]\]$/i);
      if (m) {
        const slug = m[1].toLowerCase();
        if (getMaterial(slug) && !seenSlugs.has(slug)) {
          seenSlugs.add(slug);
          detected.push({ slug, matchedText: part });
        }
      }
      continue;
    }

    const spans = findSpansInSegment(part, options);
    for (const span of spans) {
      if (!seenSlugs.has(span.slug)) {
        seenSlugs.add(span.slug);
        detected.push({ slug: span.slug, matchedText: span.matchedText });
      }
    }
  }

  return detected;
}
