import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db/client';
import { requireAdmin, adminUnauthorized, adminForbidden } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import { CATALOGO_PUEBLA_FIJO, CATALOGO_SEP_PUEBLA_META } from '@/lib/catalogo-escuelas';
import { isOfficialCctFormat, normalizeCct } from '@/lib/security/tenant-authz';
import { recordSecurityAuditEvent } from '@/lib/security/audit-log';

export const runtime = 'nodejs';

const MAX_IMPORT_ROWS = 20000;
const UNSAFE_URI_SCHEME = /^\s*(?:javascript|data|vbscript):/i;

export interface ParsedOfficialCctRecord {
  cct: string;
  nombre: string;
  entidad: string;
  municipio: string;
  localidad: string;
  zonaEscolar: string;
  subsistema: string;
  fuenteUrl: string;
  confianza: 'alta' | 'media';
}

interface RejectedRow {
  row: number;
  cct: string;
  reason: string;
}

function normalizeHeaderKey(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_');
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseCsvToRecords(csv: string): Array<Record<string, string>> {
  const lines = csv
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]).map(normalizeHeaderKey);
  const rows: Array<Record<string, string>> = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const record: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) record[h] = cols[idx] ?? '';
    });
    rows.push(record);
  }
  return rows;
}

function pickField(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function sanitizeSourceAttribution(raw: string): string | null {
  const trimmed = raw.trim().slice(0, 500);
  if (!trimmed || UNSAFE_URI_SCHEME.test(trimmed)) return null;
  return trimmed;
}

export function validateImportRows(
  rawRows: Array<Record<string, unknown>>,
  defaultSourceUrl?: string
): { valid: ParsedOfficialCctRecord[]; rejected: RejectedRow[] } {
  const byCct = new Map<string, ParsedOfficialCctRecord>();
  const rejected: RejectedRow[] = [];
  const safeDefaultSource = defaultSourceUrl ? sanitizeSourceAttribution(defaultSourceUrl) : null;

  rawRows.forEach((rawRow, index) => {
    const normalizedObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawRow)) {
      normalizedObj[normalizeHeaderKey(k)] = v;
    }

    const cct = normalizeCct(pickField(normalizedObj, ['cct', 'clave_cct', 'clave_centro_trabajo']));
    const nombre = pickField(normalizedObj, [
      'nombre',
      'nombre_del_plantel',
      'nombre_plantel',
      'plantel',
      'escuela',
    ]).slice(0, 240);
    const entidad = (
      pickField(normalizedObj, ['entidad', 'estado', 'entidad_federativa']) || 'PUEBLA'
    )
      .toUpperCase()
      .slice(0, 80);
    const municipio = pickField(normalizedObj, ['municipio']).slice(0, 120);
    const localidad = pickField(normalizedObj, ['localidad', 'ciudad']).slice(0, 120);
    const zonaEscolar = pickField(normalizedObj, ['zona_escolar', 'zonaescolar', 'zona']).slice(0, 80);
    const subsistema = (pickField(normalizedObj, ['subsistema', 'sub_sistema']) || 'EMS')
      .toUpperCase()
      .slice(0, 60);
    const rowSourceRaw = pickField(normalizedObj, ['fuente_url', 'fuenteurl', 'fuente', 'source_url']);
    const fuenteUrl = sanitizeSourceAttribution(rowSourceRaw) ?? safeDefaultSource;
    const rawConfianza = pickField(normalizedObj, ['confianza']).toLowerCase();
    const confianza: 'alta' | 'media' = rawConfianza === 'media' ? 'media' : 'alta';

    if (!isOfficialCctFormat(cct)) {
      rejected.push({
        row: index + 1,
        cct: cct || '(vacío)',
        reason: 'CCT no cumple formato oficial SEP (10 caracteres con entidad 01-32).',
      });
      return;
    }

    if (!nombre) {
      rejected.push({
        row: index + 1,
        cct,
        reason: 'Nombre del plantel requerido.',
      });
      return;
    }

    if (!fuenteUrl) {
      rejected.push({
        row: index + 1,
        cct,
        reason: 'Atribución de fuente oficial (fuente_url / defaultSourceUrl) requerida y segura.',
      });
      return;
    }

    byCct.set(cct, {
      cct,
      nombre,
      entidad,
      municipio,
      localidad,
      zonaEscolar,
      subsistema,
      fuenteUrl,
      confianza,
    });
  });

  return { valid: Array.from(byCct.values()), rejected };
}

// GET /api/admin/ccts/import — Resumen del catálogo oficial SEP y planteles pendientes de verificación
export async function GET() {
  try {
    await requireAdmin();
    const db = sql();

    let dbCatalogCount = 0;
    let pendingTeachersCount = 0;

    try {
      const catRows = await db`SELECT COUNT(*)::int AS total FROM official_cct_catalog`;
      dbCatalogCount = Number(catRows[0]?.total ?? 0);
    } catch {
      dbCatalogCount = 0;
    }

    try {
      const pendingRows = await db`
        SELECT COUNT(*)::int AS total
        FROM teachers
        WHERE cct IS NOT NULL
          AND TRIM(cct) <> ''
          AND COALESCE((to_jsonb(teachers)->>'cct_verified')::boolean, COALESCE(school_locked, false)) = false
      `;
      pendingTeachersCount = Number(pendingRows[0]?.total ?? 0);
    } catch {
      pendingTeachersCount = 0;
    }

    return NextResponse.json({
      staticCatalogCount: CATALOGO_PUEBLA_FIJO.length,
      dbCatalogCount,
      pendingTeachersCount,
      sourceName: CATALOGO_SEP_PUEBLA_META.sourceName,
      sourceUrl: CATALOGO_SEP_PUEBLA_META.sourceUrl,
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('GET /api/admin/ccts/import error:', { error: e });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// POST /api/admin/ccts/import — Importación administrativa de catálogo oficial SEP (CSV o JSON)
export async function POST(req: NextRequest) {
  try {
    const adminEmail = await requireAdmin();
    const body = await req.json();
    const { csv, records, defaultSourceUrl } = (body ?? {}) as {
      csv?: unknown;
      records?: unknown;
      defaultSourceUrl?: unknown;
    };

    const sourceDefault =
      typeof defaultSourceUrl === 'string' && defaultSourceUrl.trim()
        ? defaultSourceUrl.trim()
        : undefined;

    if (sourceDefault && !sanitizeSourceAttribution(sourceDefault)) {
      return NextResponse.json(
        { error: 'URL/atribución de fuente oficial inválida.', code: 'INVALID_SOURCE_URL' },
        { status: 400 }
      );
    }

    let rawRows: Array<Record<string, unknown>> = [];
    if (typeof csv === 'string' && csv.trim()) {
      rawRows = parseCsvToRecords(csv);
    } else if (Array.isArray(records)) {
      rawRows = records.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')
      );
    } else {
      return NextResponse.json(
        { error: 'Proporciona un campo `csv` (texto CSV con encabezados) o `records` (arreglo JSON).' },
        { status: 400 }
      );
    }

    if (rawRows.length === 0) {
      return NextResponse.json(
        { error: 'No se encontraron registros para importar.' },
        { status: 400 }
      );
    }

    if (rawRows.length > MAX_IMPORT_ROWS) {
      return NextResponse.json(
        { error: `Límite excedido: máximo ${MAX_IMPORT_ROWS} registros por importación.` },
        { status: 413 }
      );
    }

    const { valid, rejected } = validateImportRows(rawRows, sourceDefault);
    if (valid.length === 0) {
      return NextResponse.json(
        {
          error: 'Ningún registro pasó la validación oficial de formato SEP y atribución de fuente.',
          code: 'NO_VALID_RECORDS',
          importedCount: 0,
          rejectedCount: rejected.length,
          rejectedSample: rejected.slice(0, 20),
        },
        { status: 400 }
      );
    }

    const db = sql();

    // Guards idempotentes alineados con `scripts/migrations/2026-12-security-p1-cct-registry.sql`
    await db`
      CREATE TABLE IF NOT EXISTS official_cct_catalog (
        cct TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        entidad TEXT NOT NULL DEFAULT 'PUEBLA',
        municipio TEXT NOT NULL DEFAULT '',
        localidad TEXT NOT NULL DEFAULT '',
        zona_escolar TEXT NOT NULL DEFAULT '',
        subsistema TEXT NOT NULL DEFAULT 'EMS',
        fuente_url TEXT NOT NULL,
        confianza TEXT NOT NULL DEFAULT 'alta',
        imported_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `.catch((err) => {
      logger.warn('[AdminCctImport] Migration guard official_cct_catalog warning', { error: err });
    });

    await db`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS cct_verified BOOLEAN NOT NULL DEFAULT FALSE`.catch(
      (err) => {
        logger.warn('[AdminCctImport] Migration guard cct_verified warning', { error: err });
      }
    );

    for (const rec of valid) {
      await db`
        INSERT INTO official_cct_catalog (
          cct, nombre, entidad, municipio, localidad, zona_escolar,
          subsistema, fuente_url, confianza, imported_by, updated_at
        )
        VALUES (
          ${rec.cct}, ${rec.nombre}, ${rec.entidad}, ${rec.municipio}, ${rec.localidad},
          ${rec.zonaEscolar}, ${rec.subsistema}, ${rec.fuenteUrl}, ${rec.confianza},
          ${adminEmail}, NOW()
        )
        ON CONFLICT (cct) DO UPDATE SET
          nombre = EXCLUDED.nombre,
          entidad = EXCLUDED.entidad,
          municipio = EXCLUDED.municipio,
          localidad = EXCLUDED.localidad,
          zona_escolar = CASE
            WHEN EXCLUDED.zona_escolar <> '' THEN EXCLUDED.zona_escolar
            ELSE official_cct_catalog.zona_escolar
          END,
          subsistema = EXCLUDED.subsistema,
          fuente_url = EXCLUDED.fuente_url,
          confianza = EXCLUDED.confianza,
          imported_by = EXCLUDED.imported_by,
          updated_at = NOW()
      `;
    }

    const validCcts = valid.map((r) => r.cct);
    let promotedTeachersCount = 0;
    try {
      const promoted = await db`
        UPDATE teachers
        SET cct_verified = TRUE,
            school_locked = TRUE,
            updated_at = NOW()
        WHERE UPPER(TRIM(COALESCE(cct, ''))) = ANY(${validCcts}::text[])
          AND COALESCE((to_jsonb(teachers)->>'cct_verified')::boolean, false) = false
        RETURNING id
      `;
      promotedTeachersCount = Array.isArray(promoted) ? promoted.length : 0;
    } catch (promoteErr) {
      logger.warn('[AdminCctImport] Error auto-verificando docentes pendientes:', {
        error: promoteErr instanceof Error ? promoteErr.message : String(promoteErr),
      });
    }

    await recordSecurityAuditEvent(
      {
        actorEmail: adminEmail,
        action: 'ADMIN_CCT_CATALOG_IMPORT',
        targetTeacherId: 'official_cct_catalog',
        targetEmail: null,
        changes: [
          { field: 'imported_ccts', previous: null, next: String(valid.length) },
          { field: 'rejected_rows', previous: null, next: String(rejected.length) },
          { field: 'promoted_teachers', previous: null, next: String(promotedTeachersCount) },
        ],
      },
      db
    );

    return NextResponse.json({
      success: true,
      importedCount: valid.length,
      rejectedCount: rejected.length,
      promotedTeachersCount,
      rejectedSample: rejected.slice(0, 20),
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Error interno';
    if (message === 'UNAUTHORIZED') return adminUnauthorized();
    if (message === 'FORBIDDEN') return adminForbidden();
    logger.error('POST /api/admin/ccts/import error:', { error: e });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
