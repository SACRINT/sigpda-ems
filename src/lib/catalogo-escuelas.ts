import catalogoSepPueblaRaw from '@/lib/data/catalogo-sep-puebla.json';

export interface EscuelaCatalogo {
  cct: string;
  nombre: string;
  municipio: string;
  localidad: string;
  zonaEscolar: string;
  subsistema: string;
  fuenteUrl?: string;
  confianza?: 'alta' | 'media';
}

interface RawSepCatalogRecord {
  cct: string;
  nombre: string;
  municipio: string;
  localidad: string;
  zonaEscolar?: string;
  subsistema: string;
  page?: number;
}

interface RawSepCatalogFile {
  sourceName: string;
  sourceUrl: string;
  entity: string;
  count: number;
  records: RawSepCatalogRecord[];
}

const rawCatalog = catalogoSepPueblaRaw as RawSepCatalogFile;

export const CATALOGO_SEP_PUEBLA_META = {
  sourceName: rawCatalog.sourceName,
  sourceUrl: rawCatalog.sourceUrl,
  entity: rawCatalog.entity,
  count: rawCatalog.records.length,
} as const;

// Catálogo maestro oficial de planteles de Educación Media Superior del Estado de Puebla
// Extraído deterministamente del Catálogo Oficial SEP (gob.mx) sin inferencia generativa.
export const CATALOGO_PUEBLA_FIJO: EscuelaCatalogo[] = rawCatalog.records.map((record) => ({
  cct: record.cct,
  nombre: record.nombre,
  municipio: record.municipio,
  localidad: record.localidad,
  zonaEscolar: record.zonaEscolar ?? '',
  subsistema: record.subsistema,
  fuenteUrl: record.page ? `${rawCatalog.sourceUrl}#page=${record.page}` : rawCatalog.sourceUrl,
  confianza: 'alta',
}));

const CATALOGO_BY_CCT = new Map<string, EscuelaCatalogo>(
  CATALOGO_PUEBLA_FIJO.map((escuela) => [escuela.cct.toUpperCase(), escuela])
);

let normalizedNameIndex: Array<{ e: EscuelaCatalogo; n: string }> | null = null;

function getNormalizedNameIndex(): Array<{ e: EscuelaCatalogo; n: string }> {
  if (!normalizedNameIndex) {
    normalizedNameIndex = CATALOGO_PUEBLA_FIJO.map((e) => ({
      e,
      n: normalizarNombrePlantel(e.nombre),
    }));
  }
  return normalizedNameIndex;
}

export function normalizarNombrePlantel(valor: string | null | undefined): string {
  return (valor ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buscarPlantelPorCct(cct: string | null | undefined): EscuelaCatalogo | null {
  const limpio = (cct ?? '').trim().toUpperCase();
  if (!limpio) return null;
  return CATALOGO_BY_CCT.get(limpio) ?? null;
}

export function buscarPlantelPorNombre(nombre: string | null | undefined): EscuelaCatalogo | null {
  const consulta = normalizarNombrePlantel(nombre);
  if (consulta.length < 5) return null;

  const nombres = getNormalizedNameIndex();

  const exactos = nombres.filter((c) => c.n === consulta);
  if (exactos.length > 0) {
    // Priorizar registros con zona escolar confirmada ante homónimos
    exactos.sort((a, b) => (b.e.zonaEscolar ? 1 : 0) - (a.e.zonaEscolar ? 1 : 0));
    return exactos[0].e;
  }

  const candidatos = nombres.filter(
    (c) =>
      (consulta.includes(c.n) && c.n.length >= 5) || (c.n.includes(consulta) && consulta.length >= 5)
  );
  if (candidatos.length === 0) return null;

  const puntaje = (n: string) => (consulta.includes(n) ? 0 : 1);
  candidatos.sort(
    (a, b) =>
      puntaje(a.n) - puntaje(b.n) ||
      (b.e.zonaEscolar ? 1 : 0) - (a.e.zonaEscolar ? 1 : 0) ||
      a.n.length - b.n.length
  );
  return candidatos[0].e;
}
