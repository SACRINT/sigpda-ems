/**
 * ============================================================================
 * PAEC CURRICULAR HELPER (H-308)
 * ============================================================================
 * 
 * Formateador e inyector determinista de contenidos curriculares oficiales
 * desde la tabla `programs_catalog` de Neon DB hacia los prompts de generación PAEC.
 * 
 * Invariantes de Calidad Curricular (Regla B-001):
 * 1. 1.º a 4.º Semestre Fundamental: Emplea "PROPÓSITOS FORMATIVOS Y CONTENIDOS".
 * 2. 5.º y 6.º Semestre Fundamental: Emplea "PROGRESIONES DE APRENDIZAJE".
 * 3. 2.º a 6.º Formación Laboral: Emplea "ACTIVIDADES CLAVE Y SABERES".
 * 4. Asignaturas sin contenido en BD: Emite guardia técnica
 *    `[DATO CURRICULAR PENDIENTE DE VALIDACIÓN — CITAR TEMAS GENERALES DEL PROGRAMA VIGENTE]`.
 *    Cero alucinación ni invención de progresiones.
 */

import type { PaecCatalogItem } from '@/lib/db/programs-catalog';
import { normalizeContenidos } from '@/lib/text-utils';
import { logger } from '@/lib/logger';

/**
 * Normaliza nombres de UAC para comparación insensible a mayúsculas, acentos y variantes textuales (H-05).
 */
export function normalizeUacName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*\(avanzado\)/gi, '')
    .replace(/\btaller\s+de\s+pensamiento\b/gi, 'taller pensamiento')
    .replace(/\beconomia\s+i\.\s+la\s+funcion.*$/gi, 'economia i')
    .replace(/\beconomia\s+ii\.\s+politica.*$/gi, 'economia ii')
    .replace(/\bflujo\s+de\s+materia\s+en\s+los\s+organismos\b/gi, 'flujo de materia y energia en los organismos')
    .trim();
}

/**
 * Formatea los contenidos curriculares oficiales de una UAC individual.
 */
export function formatUacCurricularContent(uac: PaecCatalogItem): string {
  const isLaboral = uac.component === 'laboral' || uac.model_type === 'competencias_laborales';
  const isProgresiones = !isLaboral && uac.semester >= 5;

  const cf = uac.contenidos_formativos;

  if (!cf || !Array.isArray(cf) || cf.length === 0) {
    return `- ${uac.uac_name} (Semestre ${uac.semester}, ${uac.component}): [DATO CURRICULAR PENDIENTE DE VALIDACIÓN — CITAR TEMAS GENERALES DEL PROGRAMA VIGENTE]`;
  }

  const lines: string[] = [];

  const resolveOrderNum = (item: Record<string, unknown>, idx: number): number => {
    const rawNum = item.numero ?? item.orden ?? item.order;
    const parsed = typeof rawNum === 'number' ? rawNum : Number(rawNum);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : idx + 1;
  };

  if (isLaboral) {
    lines.push(`- ${uac.uac_name} (Semestre ${uac.semester}, Formación Laboral — Actividades Clave):`);
    cf.forEach((rawItem, idx) => {
      const item = rawItem as Record<string, unknown>;
      const act = String(
        item.actividad || item.proposito || item.progresion || item.contenidoFormativo || 'Actividad no especificada'
      );
      const rawSaberes = item.saberes;
      const saberesList = Array.isArray(rawSaberes)
        ? rawSaberes
        : rawSaberes && typeof rawSaberes === 'object'
          ? [
              (rawSaberes as Record<string, unknown>).saber,
              (rawSaberes as Record<string, unknown>).saberHacer,
              (rawSaberes as Record<string, unknown>).saberSer,
            ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          : [];
      const fallbackTemas = saberesList.length === 0 ? normalizeContenidos(item.temas ?? item.contenidos) : [];
      const combinedSaberes = saberesList.length > 0 ? saberesList : fallbackTemas;
      const saberes = combinedSaberes.length > 0 ? ` (Saberes: ${combinedSaberes.join('; ')})` : '';
      lines.push(`  * Actividad Clave ${resolveOrderNum(item, idx)}: ${act}${saberes}`);
    });
  } else if (isProgresiones) {
    lines.push(`- ${uac.uac_name} (Semestre ${uac.semester}, Progresiones de Aprendizaje):`);
    cf.forEach((rawItem, idx) => {
      const item = rawItem as Record<string, unknown>;
      const saberFallback =
        item.saberes && typeof item.saberes === 'object'
          ? String((item.saberes as Record<string, unknown>).saber ?? '')
          : '';
      const prog = String(
        item.progresion || item.proposito || item.contenidoFormativo || item.actividad || saberFallback || 'Progresión no especificada'
      );
      lines.push(`  * Progresión ${resolveOrderNum(item, idx)}: ${prog}`);
    });
  } else {
    lines.push(`- ${uac.uac_name} (Semestre ${uac.semester}, Propósitos Formativos):`);
    cf.forEach((rawItem, idx) => {
      const item = rawItem as Record<string, unknown>;
      const saberFallback =
        item.saberes && typeof item.saberes === 'object'
          ? String((item.saberes as Record<string, unknown>).saber ?? '')
          : '';
      const prop = String(
        item.proposito || item.progresion || item.contenidoFormativo || item.actividad || saberFallback || 'Propósito no especificado'
      );
      const contSource = Array.isArray(item.contenidos) && item.contenidos.length > 0 ? item.contenidos : item.temas;
      const contList = normalizeContenidos(contSource);
      const cont = contList.length > 0 ? ` [Contenidos: ${contList.join(', ')}]` : '';
      lines.push(`  * Propósito ${resolveOrderNum(item, idx)}: ${prop}${cont}`);
    });
  }

  return lines.join('\n');
}

/**
 * Determina si un tema/topic de Mapeo Curricular es vacío o un placeholder genérico.
 */
export function isGenericPaecTopic(topic: unknown): boolean {
  const s = String(topic ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return true;
  if (s === 'contenido formativo' || s === 'temas generales' || s === 'sin especificar') return true;
  if (s.startsWith('saberes contextualizados de ')) return true;
  if (s.startsWith('contenidos contextualizados de ')) return true;
  if (s.includes('[object object]')) return true;
  return false;
}

function extractSaberesStrings(rawSaberes: unknown): string[] {
  if (!rawSaberes) return [];
  if (Array.isArray(rawSaberes)) {
    return rawSaberes
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry && typeof entry === 'object') {
          const rec = entry as Record<string, unknown>;
          return String(rec.saber ?? rec.texto ?? rec.nombre ?? rec.descripcion ?? rec.tema ?? '').trim();
        }
        return '';
      })
      .filter((s) => s.length > 0);
  }
  if (typeof rawSaberes === 'object') {
    const rec = rawSaberes as Record<string, unknown>;
    return [rec.saber, rec.saberHacer, rec.saberSer]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
  }
  return [];
}

function cleanCatalogTopicText(raw: string, maxLen: number): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
}

/**
 * Extrae un tema/contenido concreto desde el catálogo oficial de la UAC cuando el LLM
 * devuelve vacío o un placeholder genérico ("Contenido formativo" / "Saberes contextualizados de ...").
 */
export function extractCleanTopicFromCatalog(
  catalogItem: PaecCatalogItem | undefined,
  uacName: string
): string {
  const cf = catalogItem?.contenidos_formativos;
  if (Array.isArray(cf) && cf.length > 0) {
    for (const rawEntry of cf) {
      const entry = rawEntry as Record<string, unknown>;
      const temas = normalizeContenidos(
        Array.isArray(entry?.temas) && entry.temas.length > 0 ? entry.temas : entry?.contenidos
      ).filter((t) => t && !isGenericPaecTopic(t));
      if (temas.length > 0) {
        return cleanCatalogTopicText(temas.slice(0, 3).join(', '), 180);
      }

      const saberesList = extractSaberesStrings(entry?.saberes).filter((s) => !isGenericPaecTopic(s));
      if (saberesList.length > 0) {
        return cleanCatalogTopicText(saberesList.slice(0, 3).join(', '), 180);
      }

      const direct = String(
        entry?.contenidoFormativo || entry?.actividad || entry?.proposito || entry?.progresion || ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (direct.length > 5 && !isGenericPaecTopic(direct)) {
        return cleanCatalogTopicText(direct, 140);
      }
    }
  }
  return `Contenidos contextualizados de ${uacName}`;
}

/**
 * Busca una UAC en el catálogo oficial por coincidencia exacta o normalizada.
 */
export function matchCurricularContent(
  uacName: string,
  semester: number,
  catalog: PaecCatalogItem[]
): PaecCatalogItem | undefined {
  const normTarget = normalizeUacName(uacName);

  // 1. Coincidencia exacta de nombre y semestre
  const exact = catalog.find(
    (c) => c.semester === semester && normalizeUacName(c.uac_name) === normTarget
  );
  if (exact) return exact;

  // 2. Coincidencia por inclusión de subcadena en el mismo semestre
  const partial = catalog.find(
    (c) =>
      c.semester === semester &&
      (normalizeUacName(c.uac_name).includes(normTarget) ||
        normTarget.includes(normalizeUacName(c.uac_name)))
  );
  if (partial) return partial;

  // 3. Coincidencia por nombre sin restricción estricta de semestre (solo misma paridad o laboral multianual)
  const crossSem = catalog.find((c) => normalizeUacName(c.uac_name) === normTarget);
  if (crossSem && crossSem.semester !== semester) {
    const sameParity = crossSem.semester % 2 === semester % 2;
    const isLaboral = /laboral|profesional|capacitaci/i.test(crossSem.component || '');
    if (!sameParity && !isLaboral) {
      logger.warn('[PAEC-Curricular] Descartando fallback cross-semestre con distinta paridad', {
        uacName,
        requestedSemester: semester,
        matchedSemester: crossSem.semester,
        matchedComponent: crossSem.component,
      });
      return undefined;
    }
    logger.warn('[PAEC-Curricular] Usando fallback cross-semestre en matchCurricularContent', {
      uacName,
      requestedSemester: semester,
      matchedSemester: crossSem.semester,
      matchedComponent: crossSem.component,
    });
  }
  return crossSem;
}

/**
 * Resuelve el componente curricular de una UAC dando precedencia autoritativa al catálogo oficial
 * sobre el valor devuelto por el LLM.
 */
export function resolveAuthoritativeUacComponent(
  catalogComponent?: string | null,
  llmComponent?: string | null,
  fallbackComponent?: string
): string | undefined {
  const fromCatalog = catalogComponent?.trim();
  if (fromCatalog) return fromCatalog;
  const fromLlm = llmComponent?.trim();
  if (fromLlm) return fromLlm;
  return fallbackComponent;
}

/**
 * Genera el bloque textual de catálogo curricular verificado para inyectar en el prompt de la IA.
 */
export function formatCurricularCatalogForPrompt(uacs: PaecCatalogItem[]): string {
  if (!uacs || uacs.length === 0) return '';

  const header = `### CATÁLOGO CURRICULAR OFICIAL VERIFICADO (NEON DB):
Utiliza OBLIGATORIAMENTE los siguientes propósitos formativos, progresiones o actividades clave REALES para cada asignatura. Queda ESTRICTAMENTE PROHIBIDO inventar descripciones curriculares ajenas a esta lista:`;

  const body = uacs.map(formatUacCurricularContent).join('\n\n');

  return `${header}\n\n${body}`;
}
