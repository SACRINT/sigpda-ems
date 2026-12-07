/**
 * GET /api/catalogo-escuelas?q=&limit=20
 * Búsqueda server-side del catálogo oficial SEP de planteles EMS (1,364 Puebla + `official_cct_catalog`).
 * Evita empaquetar el JSON completo (~413 KB) en el bundle cliente del navegador.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  buscarPlantelPorCct,
  CATALOGO_PUEBLA_FIJO,
  normalizarNombrePlantel,
  type EscuelaCatalogo,
} from '@/lib/catalogo-escuelas';
import { sql } from '@/lib/db';
import { guardActiveTeacher } from '@/lib/security/tenant-authz';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function parseLimit(raw: string | null): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(num)));
}

function searchStaticCatalog(rawQuery: string, limit: number): EscuelaCatalogo[] {
  const cleanUpper = rawQuery.trim().toUpperCase();
  const normQuery = normalizarNombrePlantel(rawQuery);
  if (!cleanUpper) {
    return CATALOGO_PUEBLA_FIJO.slice(0, limit);
  }

  const scored: Array<{ item: EscuelaCatalogo; rank: number }> = [];

  for (const item of CATALOGO_PUEBLA_FIJO) {
    const cctUpper = item.cct.toUpperCase();
    if (cctUpper === cleanUpper) {
      scored.push({ item, rank: 0 });
      continue;
    }
    if (cctUpper.startsWith(cleanUpper)) {
      scored.push({ item, rank: 1 });
      continue;
    }
    if (cctUpper.includes(cleanUpper)) {
      scored.push({ item, rank: 2 });
      continue;
    }
    if (normQuery.length >= 2) {
      const normName = normalizarNombrePlantel(item.nombre);
      if (normName.startsWith(normQuery)) {
        scored.push({ item, rank: 3 });
        continue;
      }
      if (normName.includes(normQuery)) {
        scored.push({ item, rank: 4 });
        continue;
      }
      const normMun = normalizarNombrePlantel(item.municipio);
      if (normMun.includes(normQuery)) {
        scored.push({ item, rank: 5 });
      }
    }
  }

  scored.sort((a, b) => a.rank - b.rank || a.item.cct.localeCompare(b.item.cct));
  return scored.slice(0, limit).map((entry) => entry.item);
}

async function searchOfficialDbCatalog(
  rawQuery: string,
  limit: number,
  excludeCcts: Set<string>
): Promise<EscuelaCatalogo[]> {
  const clean = rawQuery.trim();
  if (clean.length < 2) return [];

  try {
    const db = sql();
    const likePattern = `%${clean.toUpperCase()}%`;
    const rows = await db`
      SELECT cct, nombre, municipio, localidad, zona_escolar, subsistema, fuente_url, confianza
      FROM official_cct_catalog
      WHERE UPPER(cct) LIKE ${likePattern}
         OR UPPER(nombre) LIKE ${likePattern}
         OR UPPER(COALESCE(municipio, '')) LIKE ${likePattern}
      ORDER BY CASE WHEN UPPER(cct) = ${clean.toUpperCase()} THEN 0 ELSE 1 END, cct ASC
      LIMIT ${limit}
    `;

    if (!Array.isArray(rows)) return [];
    const results: EscuelaCatalogo[] = [];
    for (const row of rows) {
      const cct = String((row as Record<string, unknown>).cct ?? '').trim().toUpperCase();
      if (!cct || excludeCcts.has(cct)) continue;
      excludeCcts.add(cct);
      results.push({
        cct,
        nombre: String((row as Record<string, unknown>).nombre ?? ''),
        municipio: String((row as Record<string, unknown>).municipio ?? ''),
        localidad: String(
          (row as Record<string, unknown>).localidad ??
            (row as Record<string, unknown>).municipio ??
            ''
        ),
        zonaEscolar: String((row as Record<string, unknown>).zona_escolar ?? ''),
        subsistema: String((row as Record<string, unknown>).subsistema ?? 'EMS'),
        fuenteUrl:
          typeof (row as Record<string, unknown>).fuente_url === 'string'
            ? ((row as Record<string, unknown>).fuente_url as string)
            : undefined,
        confianza:
          (row as Record<string, unknown>).confianza === 'media' ? 'media' : 'alta',
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    // Tabla `official_cct_catalog` opcional antes de migración: degradar al catálogo oficial estático
    return [];
  }
}

export async function GET(req: NextRequest) {
  try {
    const authGuard = await guardActiveTeacher();
    if (!authGuard.ok) return authGuard.response;

    const { searchParams } = new URL(req.url);
    const rawQuery = (searchParams.get('q') ?? searchParams.get('cct') ?? '').trim();
    const limit = parseLimit(searchParams.get('limit'));

    const staticMatches = searchStaticCatalog(rawQuery, limit);
    const seen = new Set(staticMatches.map((item) => item.cct.toUpperCase()));

    let exactMatch = rawQuery.length === 10 ? buscarPlantelPorCct(rawQuery) : null;
    const remaining = Math.max(0, limit - staticMatches.length);
    const dbMatches =
      remaining > 0 || (rawQuery.length === 10 && !exactMatch)
        ? await searchOfficialDbCatalog(rawQuery, Math.max(remaining, 5), seen)
        : [];

    if (!exactMatch && rawQuery.length === 10) {
      const targetUpper = rawQuery.toUpperCase();
      exactMatch = dbMatches.find((m) => m.cct.toUpperCase() === targetUpper) ?? null;
    }

    const combined = [...staticMatches, ...dbMatches].slice(0, limit);

    return NextResponse.json(
      {
        success: true,
        totalCatalogCount: CATALOGO_PUEBLA_FIJO.length,
        exactMatch,
        results: combined,
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'private, max-age=60',
        },
      }
    );
  } catch (error) {
    logger.error('[API catalogo-escuelas] Error buscando planteles:', error);
    return NextResponse.json(
      { success: false, error: 'Error al consultar el catálogo oficial de planteles' },
      { status: 500 }
    );
  }
}
