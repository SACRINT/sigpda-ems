import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { generatePipsPDF } from '@/lib/pips-pdf-generator';
import {
  PIPS_CONTENT_GUARDS,
  buildPipsDocumentModel,
  resolveRequestedDocumentEngine,
  serveUnifiedExportResponse,
} from '@/lib/document-render';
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

    const zona = ((row.zona_nombre as string) || 'Zona').replace(/\s+/g, '_');
    const ciclo = (row.ciclo_escolar as string) || '2026-2027';
    const filenameBase = `PIPS_Oficial_${zona}_${ciclo}`;
    const engine = resolveRequestedDocumentEngine(req);

    return serveUnifiedExportResponse({
      engine,
      format: 'pdf',
      filenameBase,
      encodeFilename: true,
      buildModel: () => buildPipsDocumentModel(row as Record<string, unknown>),
      guards: PIPS_CONTENT_GUARDS,
      legacyRender: () => generatePipsPDF(row as Record<string, unknown>),
    });
  } catch (error: unknown) {
    logger.error('Error generating PIPS PDF:', error);
    return NextResponse.json({ error: 'Error al generar el documento PDF' }, { status: 500 });
  }
}
