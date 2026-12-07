import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { generatePipsDocx } from '@/lib/pips-docx-generator';
import { calculateGlobalPipsScore } from '@/lib/pips-quality-gate';
import {
  PIPS_CONTENT_GUARDS,
  buildPipsDocumentModel,
  resolveRequestedDocumentEngine,
  serveUnifiedExportResponse,
} from '@/lib/document-render';
import type { PipsProject } from '@/types/pips';
import { logger } from '@/lib/logger';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher } = authGuard.principal;

    const rateLimited = await enforceRateLimit(req, 'pdf_export', {
      userIdentifier: teacher.id,
    });
    if (rateLimited) return rateLimited;

    const { id } = await params;
    const db = sql();
    const [row] = await db`
      SELECT * FROM pips_projects
      WHERE id = ${id}::uuid AND teacher_id = ${teacher.id}::uuid
    `;
    if (!row)
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });

    const audit = calculateGlobalPipsScore(row as unknown as PipsProject);
    logger.info(`[PIPS DOCX Export] Quality Gate: ${audit.percentage}% (${audit.overallStatus}) for project ${id}`);

    const zona = ((row.zona_nombre as string) || 'Zona').replace(/\s+/g, '_');
    const ciclo = (row.ciclo_escolar as string) || '2026-2027';
    const filenameBase = `PIPS_${zona}_${ciclo}`;
    const engine = resolveRequestedDocumentEngine(req);

    return serveUnifiedExportResponse({
      engine,
      format: 'docx',
      filenameBase,
      encodeFilename: false,
      buildModel: () => buildPipsDocumentModel(row as Record<string, unknown>),
      guards: PIPS_CONTENT_GUARDS,
      legacyRender: () => generatePipsDocx(row as Record<string, unknown>),
      extraHeaders: {
        'X-Quality-Score': String(audit.percentage),
        'X-Quality-Status': audit.overallStatus,
      },
    });
  } catch (error) {
    logger.error('Error generating PIPS docx:', error);
    return NextResponse.json({ error: 'Error al generar el documento' }, { status: 500 });
  }
}
