import { NextRequest, NextResponse } from 'next/server';
import { getPaecProjectById, mapRawPaecProject } from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { generatePaecPDF } from '@/lib/paec-pdf-generator';
import { prepareAndAuditPaecExportWithCatalog } from '@/lib/paec/export-semantic-gate';
import {
  PAEC_CONTENT_GUARDS,
  buildPaecCurricularCoreModel,
  buildPaecFullDocumentModel,
  resolveRequestedDocumentEngine,
  serveUnifiedExportResponse,
} from '@/lib/document-render';
import { SCHOOL_YEAR } from '@/lib/config';
import { logger } from '@/lib/logger';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { paecOrchestrator } from '@/lib/paec/orchestrator';

export const runtime = 'nodejs';
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: RouteContext) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher } = authGuard.principal;

    const rateLimited = await enforceRateLimit(request, 'pdf_export', {
      userIdentifier: teacher.id,
    });
    if (rateLimited) return rateLimited;

    const { id } = await params;
    const rawProject = await getPaecProjectById(id, teacher.id);
    if (!rawProject) {
      return NextResponse.json({ error: 'Proyecto no encontrado' }, { status: 404 });
    }

    const project = mapRawPaecProject(rawProject);
    if (!project) {
      return NextResponse.json({ error: 'Error al procesar el proyecto' }, { status: 500 });
    }

    // Gate unificado de exportación SSoT: normalización con catálogo real + HTTP 422 solo en FAIL duro
    const exportGate = await prepareAndAuditPaecExportWithCatalog(project, SCHOOL_YEAR);
    if (!exportGate.ok) {
      logger.warn(`[PAEC PDF Export] Bloqueado por FAIL duro en QA semántico (${id}):`, { fails: exportGate.hardFails });
      return NextResponse.json(
        {
          error: 'El proyecto PAEC presenta defectos críticos en el Plan Operativo que bloquean la exportación.',
          code: 'PAEC_SEMANTIC_QA_FAILED',
          fails: exportGate.hardFails,
          warns: exportGate.warns,
        },
        { status: 422 }
      );
    }
    if (exportGate.warns.length > 0) {
      logger.warn(`[PAEC PDF Export] Descarga permitida con ${exportGate.warns.length} advertencia(s) (${id}).`);
    }

    const safeProjName = project.projectName
      .substring(0, 30)
      .replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚ\s]/g, '')
      .replace(/\s+/g, '_');
    const filenameBase = `Proyecto_PEC_${safeProjName}_${SCHOOL_YEAR}`;
    const engine = resolveRequestedDocumentEngine(request);
    const variant = request.nextUrl.searchParams.get('variant');

    return serveUnifiedExportResponse({
      engine,
      format: 'pdf',
      filenameBase,
      encodeFilename: true,
      buildModel: () =>
        variant === 'core'
          ? buildPaecCurricularCoreModel(exportGate.projectForExport, { teacherName: teacher.name })
          : buildPaecFullDocumentModel(exportGate.projectForExport, { teacherName: teacher.name }),
      guards: PAEC_CONTENT_GUARDS,
      legacyRender: () =>
        isFeatureEnabled('PAEC_ORCHESTRATOR_V2')
          ? paecOrchestrator.renderPDF(exportGate.projectForExport, {
              teacherName: teacher.name,
              enforceExportGate: false,
            })
          : generatePaecPDF(exportGate.projectForExport, teacher.name),
      extraHeaders: {
        'X-Quality-Warnings-Count': String(exportGate.warns.length),
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('PAEC PDF generation error:', { error: message });
    return NextResponse.json(
      { error: `Error al generar el documento PDF del PAEC: ${message}` },
      { status: 500 }
    );
  }
}
