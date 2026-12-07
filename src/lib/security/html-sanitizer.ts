/**
 * html-sanitizer.ts — Sanitización estricta de HTML/Markdown y SVG contra XSS
 * SIGPDA-EMS · Seguridad S1 (A2)
 *
 * Controles defensivos:
 * - Escapa todo HTML crudo antes de transformar Markdown controlado (`sanitizeMarkdownToSafeHtml`).
 * - Sanitiza SVG por allowlist estricta de etiquetas y atributos seguros (`sanitizeSvgMarkup`),
 *   usando DOMParser XML (`image/svg+xml`) en navegador/jsdom y respaldo determinista en SSR/Node.
 * - Elimina `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, `<style>`, `<a>`,
 *   `<animate*>`, `<set>`, todos los atributos `on*` y cualquier URI `javascript:`/`vbscript:`/`data:`.
 */

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(input: string): string {
  if (!input) return '';
  return input.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Convierte Markdown básico a HTML seguro escapando previamente todo carácter HTML
 * para impedir inyección de etiquetas (`<script>`, `<img onerror>`, `<svg onload>`, etc.).
 */
export function sanitizeMarkdownToSafeHtml(md: string): string {
  if (!md) return '';
  const escaped = escapeHtml(md.replace(/\r\n?/g, '\n'));

  return escaped
    // Headers (el contenido ya está escapado)
    .replace(
      /^#### (.+)$/gm,
      '<h4 style="font-size:14px;font-weight:700;margin:14px 0 4px;">$1</h4>'
    )
    .replace(
      /^### (.+)$/gm,
      '<h3 style="font-size:15px;font-weight:700;margin:16px 0 6px;color:var(--c-text, #0f172a);">$1</h3>'
    )
    .replace(
      /^## (.+)$/gm,
      '<h2 style="font-size:16px;font-weight:800;margin:18px 0 8px;color:var(--c-accent-bright, #1d4ed8);">$1</h2>'
    )
    .replace(
      /^# (.+)$/gm,
      '<h1 style="font-size:18px;font-weight:900;margin:20px 0 10px;color:var(--c-accent-bright, #1d4ed8);">$1</h1>'
    )
    // Bold / Italic
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    // Unordered lists
    .replace(/^[\s]*[-*] (.+)$/gm, '<li style="margin-bottom:4px;">$1</li>')
    // Ordered lists
    .replace(/^[\s]*\d+\. (.+)$/gm, '<li style="margin-bottom:4px;">$1</li>')
    // Horizontal rule
    .replace(/^---+$/gm, '<hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;"/>')
    // Code inline
    .replace(
      /`([^`]+)`/g,
      '<code style="background:#f1f5f9;padding:2px 5px;border-radius:4px;font-size:12px;font-family:monospace;">$1</code>'
    )
    // Line breaks (double newline = paragraph)
    .replace(/\n\n/g, '</p><p style="margin:0 0 10px;line-height:1.65;font-size:13.5px;">')
    .replace(/\n/g, '<br/>');
}

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'pattern',
  'clippath',
  'mask',
  'marker',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'title',
  'desc',
  'symbol',
  'use',
]);

const CANONICAL_SVG_TAG_NAMES: Record<string, string> = {
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
  clippath: 'clipPath',
};

const ALLOWED_SVG_ATTRS = new Set([
  'xmlns',
  'xmlns:xlink',
  'viewbox',
  'preserveaspectratio',
  'id',
  'class',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'fx',
  'fy',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'opacity',
  'color',
  'stop-color',
  'stop-opacity',
  'offset',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'text-decoration',
  'clip-path',
  'clip-rule',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'markerwidth',
  'markerheight',
  'markerunits',
  'refx',
  'refy',
  'orient',
  'gradientunits',
  'gradienttransform',
  'spreadmethod',
  'patternunits',
  'patterncontentunits',
  'patterntransform',
  'href',
  'xlink:href',
  'role',
  'aria-label',
  'aria-hidden',
]);

const CANONICAL_SVG_ATTR_NAMES: Record<string, string> = {
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  spreadmethod: 'spreadMethod',
  patternunits: 'patternUnits',
  patterncontentunits: 'patternContentUnits',
  patterntransform: 'patternTransform',
};

const HREF_ALLOWED_TAGS = new Set(['use', 'lineargradient', 'radialgradient', 'pattern']);
const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SAFE_URL_REF_RE = /^url\(\s*#[A-Za-z_][A-Za-z0-9_.:-]*\s*\)$/i;
const DANGEROUS_URI_RE = /(?:javascript|vbscript|data)\s*:/i;

function normalizeAttrValueForCheck(value: string): string {
  // Decodifica entidades numéricas básicas y elimina caracteres de control/espacios
  const decoded = value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCharCode(parseInt(dec, 10) || 0));
  return decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
}

function isSafeSvgAttributeValue(tagLower: string, attrLower: string, rawValue: string): boolean {
  if (attrLower.startsWith('on')) return false;
  if (!ALLOWED_SVG_ATTRS.has(attrLower)) return false;

  const compact = normalizeAttrValueForCheck(rawValue);
  if (DANGEROUS_URI_RE.test(compact) || compact.includes('expression(')) {
    return false;
  }

  if (attrLower === 'href' || attrLower === 'xlink:href') {
    if (!HREF_ALLOWED_TAGS.has(tagLower)) return false;
    return LOCAL_FRAGMENT_RE.test(rawValue.trim());
  }

  if (attrLower === 'xmlns') {
    return rawValue.trim() === 'http://www.w3.org/2000/svg';
  }

  if (attrLower === 'xmlns:xlink') {
    return rawValue.trim() === 'http://www.w3.org/1999/xlink';
  }

  if (/\burl\s*\(/i.test(rawValue)) {
    return SAFE_URL_REF_RE.test(rawValue.trim());
  }

  return true;
}

/**
 * Extrae únicamente el primer bloque `<svg ...>...</svg>` de una cadena,
 * descartando cualquier HTML arbitrario antes o después.
 */
export function extractFirstSvgBlock(input: string): string | null {
  if (!input) return null;
  const match = input.match(/<svg\b[\s\S]*?<\/svg>/i);
  return match ? match[0] : null;
}

/**
 * Valida un color CSS antes de interpolarlo en atributos SVG.
 */
export function sanitizeCssColor(color: unknown, fallback = '#1e293b'): string {
  if (typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) {
    return trimmed;
  }
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z]{3,20}$/.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

function sanitizeSvgWithDomParser(svgText: string): string | null {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return null;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const parserError = doc.getElementsByTagName('parsererror');
  const root = doc.documentElement;
  if (!root || parserError.length > 0 || root.tagName.toLowerCase() !== 'svg') {
    return null;
  }

  const cleanDoc = parser.parseFromString('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml');
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';

  const copySafeNode = (src: Node): Node | null => {
    if (src.nodeType === 3) {
      return cleanDoc.createTextNode(src.nodeValue ?? '');
    }
    if (src.nodeType !== 1) {
      return null;
    }

    const el = src as Element;
    const tagLower = (el.localName || el.tagName).toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tagLower)) {
      return null;
    }

    const canonicalTag = CANONICAL_SVG_TAG_NAMES[tagLower] ?? tagLower;
    const cleanEl = cleanDoc.createElementNS(SVG_NS, canonicalTag);

    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes[i];
      const attrLower = attr.name.toLowerCase();
      if (!isSafeSvgAttributeValue(tagLower, attrLower, attr.value)) {
        continue;
      }
      const canonicalAttr = CANONICAL_SVG_ATTR_NAMES[attrLower] ?? attrLower;
      if (canonicalAttr === 'xlink:href') {
        cleanEl.setAttributeNS(XLINK_NS, 'xlink:href', attr.value.trim());
      } else if (canonicalAttr !== 'xmlns' && canonicalAttr !== 'xmlns:xlink') {
        cleanEl.setAttribute(canonicalAttr, attr.value);
      }
    }

    for (let i = 0; i < el.childNodes.length; i++) {
      const child = copySafeNode(el.childNodes[i]);
      if (child) {
        cleanEl.appendChild(child);
      }
    }

    return cleanEl;
  };

  const cleanRoot = copySafeNode(root);
  if (!cleanRoot) return '';
  return new XMLSerializer().serializeToString(cleanRoot);
}

/**
 * Sanitizador determinista de SVG por allowlist (respaldo SSR/Node y segunda barrera).
 */
function sanitizeSvgDeterministic(svgText: string): string {
  // 1. Eliminar DOCTYPE, entidades XML, comentarios, CDATA y bloques peligrosos completos
  let cleaned = svgText
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, '')
    .replace(
      /<(script|style|foreignObject|iframe|object|embed|applet|audio|video|form|a|animate|animateTransform|animateMotion|set)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      ''
    )
    .replace(
      /<(script|style|foreignObject|iframe|object|embed|applet|audio|video|form|a|animate|animateTransform|animateMotion|set)\b[^>]*\/?>/gi,
      ''
    );

  // 2. Reescribir etiqueta por etiqueta aplicando allowlist estricta
  cleaned = cleaned.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g, (full, rawTag: string, rawAttrs: string) => {
    const tagLower = rawTag.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tagLower)) {
      return '';
    }
    const canonicalTag = CANONICAL_SVG_TAG_NAMES[tagLower] ?? tagLower;
    if (full.startsWith('</')) {
      return `</${canonicalTag}>`;
    }

    const isSelfClosing = /\/\s*$/.test(rawAttrs);
    const attrBody = isSelfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs;
    const safeAttrs: string[] = [];

    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let match: RegExpExecArray | null;
    while ((match = attrRe.exec(attrBody)) !== null) {
      const attrLower = match[1].toLowerCase();
      const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
      if (!isSafeSvgAttributeValue(tagLower, attrLower, rawValue)) {
        continue;
      }
      const canonicalAttr = CANONICAL_SVG_ATTR_NAMES[attrLower] ?? attrLower;
      safeAttrs.push(`${canonicalAttr}="${escapeHtml(rawValue)}"`);
    }

    const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    return `<${canonicalTag}${attrStr}${isSelfClosing ? '/>' : '>'}`;
  });

  const trimmed = cleaned.trim();
  if (!/^<svg\b/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

/**
 * Sanitiza marcado SVG para renderizado seguro en el cliente.
 * Retorna cadena vacía si el contenido no corresponde a un SVG válido y seguro.
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== 'string') return '';
  const extracted = extractFirstSvgBlock(rawSvg.trim());
  if (!extracted) return '';

  // Defensa en profundidad: primero limpiar bloques peligrosos y reconstruir vía DOMParser XML si existe
  const preCleaned = sanitizeSvgDeterministic(extracted);
  if (!preCleaned) return '';

  const domCleaned = sanitizeSvgWithDomParser(preCleaned);
  return domCleaned !== null ? domCleaned : preCleaned;
}
