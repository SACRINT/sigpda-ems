import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { generatePmcDocx, type PmcProject } from '@/lib/pmc-docx-generator';
import {
  generatePmcDocxMaestro,
  resolveMaestroRejection,
  resolvePersonalForMaestro,
  type PmcProjectMasterData,
  type PmcCatalogoMetaItem,
} from '@/lib/pmc-docx-maestro-builder';
import { calculateGlobalPmcScore } from '@/lib/pmc-quality-gate';
import { auditPmcProject, type PmcProjectLike } from '@/lib/qa/paec-pmc-semantic-qa';
import {
  PMC_CONTENT_GUARDS,
  buildPmcDocumentModel,
  resolveRequestedDocumentEngine,
  serveUnifiedExportResponse,
} from '@/lib/document-render';
import { logger } from '@/lib/logger';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { pmcOrchestrator, PmcOrchestratorError } from '@/lib/pmc/orchestrator';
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
    const db = sql();

    const [project] = await db`
      SELECT *
      FROM pmc_projects
      WHERE id = ${id}
        AND teacher_id = ${teacher.id}
    `;

    if (!project) {
      return new NextResponse('Proyecto no encontrado', { status: 404 });
    }

    // Gate de exportación Q3: HTTP 422 solo en FAIL duro; WARN se registra y permite descarga con aviso
    const semanticQa = auditPmcProject(project as unknown as PmcProjectLike, { strict: false });
    if (!semanticQa.passed) {
      logger.warn(`[PMC DOCX Export] Bloqueado por FAIL duro en QA semántico (${id}):`, { fails: semanticQa.fails });
      return NextResponse.json(
        {
          error: 'El PMC presenta errores críticos que bloquean la descarga oficial.',
          code: 'PMC_SEMANTIC_QA_FAILED',
          fails: semanticQa.fails,
          warns: semanticQa.warns,
        },
        { status: 422 }
      );
    }
    if (semanticQa.warns.length > 0) {
      logger.warn(`[PMC DOCX Export] Descarga permitida con ${semanticQa.warns.length} advertencia(s) (${id}):`, {
        warns: semanticQa.warns.slice(0, 10),
      });
    }

    const isMaestro = request.nextUrl.searchParams.get('maestro') === 'true';

    if (isMaestro) {
      logger.info(`[PMC DOCX Maestro] Iniciando generación de documento maestro para proyecto ${id}`);

      let buffer: Buffer;
      if (isFeatureEnabled('PMC_ORCHESTRATOR_V2')) {
        try {
          buffer = await pmcOrchestrator.renderDOCX(project as unknown as PmcProject, {
            teacherId: teacher.id,
            teacher,
            maestro: true,
            enforceSemanticQa: false,
          });
        } catch (orchErr) {
          if (orchErr instanceof PmcOrchestratorError) {
            const details = (orchErr as PmcOrchestratorError & { details?: Record<string, unknown> }).details;
            return NextResponse.json(details ?? { error: orchErr.message }, { status: orchErr.status });
          }
          throw orchErr;
        }
      } else {
        // Contrato C2: si !diagnostico_generado || !plan_accion -> 422 PROYECTO_INCOMPLETO_BORRADOR
        const rejection = resolveMaestroRejection(project);
        if (rejection.rejected) {
          logger.warn(`[PMC DOCX Maestro] Export rejected: proyecto incompleto borrador para ${id}`);
          return NextResponse.json(rejection.body, { status: rejection.status });
        }

        // C3: Consultar metas de la base de datos para Capítulo 2
        let catalogoMetasRows: PmcCatalogoMetaItem[] = [];
        try {
          const rows = await db`
            SELECT id, nombre, categoria, subcategoria, articulos, vigencia, aplicabilidad_nivel, aplicabilidad_justificacion, evidencia, orden_display
            FROM pmc_catalogo_metas
            WHERE vigencia = TRUE
            ORDER BY orden_display ASC
          `;
          catalogoMetasRows = rows as unknown as PmcCatalogoMetaItem[];
        } catch (error) {
          logger.warn('[PMC DOCX Maestro] Error consultando catalogo de metas:', error);
          catalogoMetasRows = [];
        }

        // H-116: Resolver el personal para el documento maestro garantizando aislamiento de CCT
        const personalRows = await resolvePersonalForMaestro(db, project, teacher);

        buffer = await generatePmcDocxMaestro(project as unknown as PmcProjectMasterData, {
          catalogoMetas: catalogoMetasRows,
          personal: personalRows,
        });
      }

      logger.info(
        `[PMC DOCX Maestro] Documento maestro generado exitosamente para ${id} (${buffer.byteLength} bytes)`
      );

      const schoolName = (project.school_name as string | undefined) ?? 'PMC';
      const ciclo = (project.ciclo_escolar as string | undefined) ?? '2025-2026';
      const filename = `PMC_Maestro_${schoolName.replace(/\s+/g, '_')}_${ciclo}.docx`;

      const uint8 = new Uint8Array(buffer);
      return new NextResponse(uint8, {
        status: 200,
        headers: {
          'Content-Type':
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
          'Content-Length': String(uint8.byteLength),
          'X-Document-Type': 'PMC_MAESTRO_OFICIAL_5_2',
          'X-Quality-Warnings-Count': String(semanticQa.warns.length),
        },
      });
    }

    const audit = calculateGlobalPmcScore(project as unknown as PmcProject);
    logger.info(`[PMC DOCX Export] Quality Gate: ${audit.percentage}% (${audit.overallStatus}) for project ${id}`);

    const schoolName = (project.school_name as string | undefined) ?? 'PMC';
    const ciclo = (project.ciclo_escolar as string | undefined) ?? '2025-2026';
    const filenameBase = `PMC_${schoolName.replace(/\s+/g, '_')}_${ciclo}`;
    const engine = resolveRequestedDocumentEngine(request);

    return serveUnifiedExportResponse({
      engine,
      format: 'docx',
      filenameBase,
      encodeFilename: true,
      buildModel: () => buildPmcDocumentModel(project as PmcProject, { enforceAudit: false }),
      guards: PMC_CONTENT_GUARDS,
      legacyRender: () =>
        isFeatureEnabled('PMC_ORCHESTRATOR_V2')
          ? pmcOrchestrator.renderDOCX(project as PmcProject, {
              teacherId: teacher.id,
              enforceSemanticQa: false,
            })
          : generatePmcDocx(project as PmcProject),
      extraHeaders: {
        'X-Quality-Score': String(audit.percentage),
        'X-Quality-Status': audit.overallStatus,
        'X-Quality-Warnings-Count': String(semanticQa.warns.length),
      },
    });
  } catch (error) {
    logger.error('Error generating PMC DOCX:', error);
    const message = error instanceof Error ? error.message : 'Error desconocido';
    return new NextResponse(`Error al generar el documento: ${message}`, { status: 500 });
  }
}

