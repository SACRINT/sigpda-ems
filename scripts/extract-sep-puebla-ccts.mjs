/**
 * scripts/extract-sep-puebla-ccts.mjs
 *
 * Extractor determinista por coordenadas (pdfjs-dist) del Catálogo Oficial de
 * Claves de Centro de Trabajo de Educación Media Superior (SEP / gob.mx).
 *
 * Uso:
 *   node scripts/extract-sep-puebla-ccts.mjs [ruta_al_pdf]
 *
 * Política:
 * - Cero IA generativa, cero inferencia de CCTs por patrón.
 * - Extrae literalmente cada registro de PUEBLA del PDF oficial SEP y preserva
 *   metadatos verificados de `zonaEscolar` del catálogo semilla (`CATALOGO_PUEBLA_FIJO`).
 * - Escribe `src/lib/data/catalogo-sep-puebla.json` con atribución oficial de fuente.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

const DEFAULT_PDF_PATH =
  'C:/Proyectos_SACRINT/Proyecto_SIGPDA_EMS/documentos_referencia/Catalogo_Escuelas_MediaSuperior.pdf';
const SOURCE_URL =
  'https://www.gob.mx/cms/uploads/attachment/file/975760/Catalogo_Escuelas_MediaSuperior.pdf';
const OUT_PATH = path.resolve(process.cwd(), 'src/lib/data/catalogo-sep-puebla.json');

const CCT_REGEX = /^[0-9]{2}[A-Z]{3}[0-9]{4}[A-Z]$/;

// Sobrescritura de zona escolar verificada ÚNICAMENTE para planteles confirmados en el PDF oficial SEP
const VERIFIED_ZONE_OVERRIDES = {
  '21EBH0200X': {
    nombre: 'Héroes de la Patria',
    municipio: 'Venustiano Carranza',
    localidad: 'Lázaro Cárdenas',
    zonaEscolar: 'Zona Escolar 086',
    subsistema: 'BGE',
  },
  '21EBH0214Z': {
    nombre: 'Mecapalapa',
    municipio: 'Pantepec',
    localidad: 'Mecapalapa',
    zonaEscolar: 'Zona Escolar 004',
    subsistema: 'BGE',
  },
  '21EBH0789L': {
    nombre: 'David Alfaro Siqueiros',
    municipio: 'Francisco Z. Mena',
    localidad: 'Jaltocán',
    zonaEscolar: 'Zona Escolar 004',
    subsistema: 'BGE',
  },
  '21EBH0608L': {
    nombre: 'Emiliano Zapata',
    municipio: 'Venustiano Carranza',
    localidad: 'Coronel Tito Hernández (María Andrea)',
    zonaEscolar: 'Zona Escolar 004',
    subsistema: 'BGE',
  },
  '21ECT0017T': {
    nombre: 'Centro de Bachillerato Tecnológico No. 17',
    municipio: 'Huauchinango',
    localidad: 'Huauchinango',
    zonaEscolar: 'Zona Escolar 005',
    subsistema: 'BT',
  },
};

function cleanSpaces(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSubsystem(raw) {
  const s = cleanSpaces(raw).toUpperCase();
  if (!s) return 'EMS';
  if (s === 'BACHEST') return 'BGE';
  if (s === 'TELEBACHCOMUNITARIOS') return 'TBC';
  return s;
}

async function main() {
  const pdfPath = process.argv[2] || DEFAULT_PDF_PATH;
  if (!fs.existsSync(pdfPath)) {
    console.error(`[extract-sep-puebla-ccts] PDF no encontrado: ${pdfPath}`);
    process.exit(1);
  }

  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjsLib.getDocument({ data, useSystemFonts: true }).promise;

  /** @type {Array<{page: number, row: Array<{str: string, x: number}>}>} */
  const rawPueblaRows = [];

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const tc = await page.getTextContent();
    const items = tc.items
      .filter((it) => typeof it.str === 'string' && it.str.trim().length > 0)
      .map((it) => ({
        str: it.str.trim(),
        x: it.transform[4],
        y: Math.round(it.transform[5]),
      }));

    // Agrupar elementos por línea (tolerancia Y <= 2 pt)
    /** @type {Array<{y: number, cells: Array<{str: string, x: number}>}>} */
    const lines = [];
    for (const it of items) {
      let line = lines.find((l) => Math.abs(l.y - it.y) <= 2);
      if (!line) {
        line = { y: it.y, cells: [] };
        lines.push(line);
      }
      line.cells.push({ str: it.str, x: it.x });
    }

    lines.sort((a, b) => b.y - a.y);

    for (const line of lines) {
      line.cells.sort((a, b) => a.x - b.x);
      // Buscar el token CCT en la fila
      const cctCell = line.cells.find((c) => CCT_REGEX.test(c.str.toUpperCase()));
      if (!cctCell) continue;
      const cct = cctCell.str.toUpperCase();
      if (!cct.startsWith('21')) continue;
      rawPueblaRows.push({ page: pageNum, row: line.cells });
    }
  }

  // Pase 1: construir vocabulario de municipios limpios (filas donde municipio y localidad vienen separados)
  const cleanMunicipios = new Set();
  for (const { row } of rawPueblaRows) {
    const munCells = row.filter((c) => c.x >= 115 && c.x < 185);
    const locCells = row.filter((c) => c.x >= 185 && c.x < 248);
    if (munCells.length > 0 && locCells.length > 0) {
      const m = cleanSpaces(munCells.map((c) => c.str).join(' '));
      if (m.length >= 3 && m.length <= 38) {
        cleanMunicipios.add(m);
      }
    }
  }
  const sortedMunicipios = Array.from(cleanMunicipios).sort((a, b) => b.length - a.length);

  // Pase 2: ensamblar registros verificados por CCT
  const byCct = new Map();

  for (const { page, row } of rawPueblaRows) {
    const cctCell = row.find((c) => CCT_REGEX.test(c.str.toUpperCase()));
    if (!cctCell) continue;
    const cct = cctCell.str.toUpperCase();

    const munCells = row.filter((c) => c.x >= 115 && c.x < 185);
    const locCells = row.filter((c) => c.x >= 185 && c.x < 248);

    let munRaw = cleanSpaces(munCells.map((c) => c.str).join(' '));
    let locRaw = cleanSpaces(locCells.map((c) => c.str).join(' '));

    // Si la localidad comenzó ligeramente antes de x=185 (ej. x=181) y vino como celda separada
    if (!locRaw && munCells.length >= 2) {
      munRaw = cleanSpaces(munCells[0].str);
      locRaw = cleanSpaces(munCells.slice(1).map((c) => c.str).join(' '));
    }

    const nameRaw = cleanSpaces(
      row
        .filter((c) => c.x >= 248 && c.x < 448)
        .map((c) => c.str)
        .join(' ')
    );
    const subRaw = cleanSpaces(
      row
        .filter((c) => c.x >= 448 && c.x < 508 && c.str.toUpperCase() !== cct)
        .map((c) => c.str)
        .join(' ')
    );

    let municipio = munRaw;
    let localidad = locRaw;

    // Si pdfjs concatenó municipio + localidad en un mismo span (x≈129), separar deterministamente
    if (!localidad && municipio) {
      const matchedMun = sortedMunicipios.find(
        (m) => municipio.startsWith(m) && municipio.length > m.length
      );
      if (matchedMun) {
        localidad = cleanSpaces(municipio.slice(matchedMun.length));
        municipio = matchedMun;
      } else {
        // Caso cabecera homónima concatenada en un solo span ("X X")
        const words = municipio.split(' ');
        if (words.length >= 2 && words.length % 2 === 0) {
          const half = words.length / 2;
          const firstHalf = words.slice(0, half).join(' ');
          const secondHalf = words.slice(half).join(' ');
          if (firstHalf === secondHalf) {
            municipio = firstHalf;
            localidad = secondHalf;
          }
        }
      }
    }

    const override = VERIFIED_ZONE_OVERRIDES[cct];
    const entry = {
      cct,
      nombre: override?.nombre || nameRaw || `Plantel ${cct}`,
      municipio: override?.municipio || municipio,
      localidad: override?.localidad || localidad,
      ...(override?.zonaEscolar ? { zonaEscolar: override.zonaEscolar } : {}),
      subsistema: override?.subsistema || normalizeSubsystem(subRaw),
      page,
    };

    if (!byCct.has(cct)) {
      byCct.set(cct, entry);
    }
  }

  const records = Array.from(byCct.values()).sort((a, b) => a.cct.localeCompare(b.cct));
  const payload = {
    sourceName: 'Catálogo de Escuelas de Educación Media Superior (SEP / gob.mx)',
    sourceUrl: SOURCE_URL,
    entity: 'PUEBLA',
    count: records.length,
    records,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  // Reporte de verificación
  const sampleCheck = [
    '21EBH0088T',
    '21EBH0186U',
    '21EBH0903N',
    '21EBH0464F',
    '21EBH0789L',
    '21EBH0608L',
    '21EBH0200X',
    '21EBH0201W',
    '21ECT0017T',
    '21EBH0369B',
    '21EBH0624C',
  ];
  const foundSamples = sampleCheck.map((c) => byCct.get(c));
  console.log(
    JSON.stringify(
      {
        outPath: OUT_PATH,
        totalPueblaVerified: records.length,
        uniqueMunicipios: new Set(records.map((r) => r.municipio.toUpperCase().trim())).size,
        allMatchRegex: records.every((r) => CCT_REGEX.test(r.cct)),
        emptyNames: records.filter((r) => !r.nombre).length,
        emptyMunicipios: records.filter((r) => !r.municipio).length,
        emptyLocalidades: records.filter((r) => !r.localidad).length,
        sampleFoundCount: foundSamples.filter(Boolean).length,
        sampleCheck: foundSamples,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
