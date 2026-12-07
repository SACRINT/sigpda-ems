import { NextRequest, NextResponse } from 'next/server';
import { shortSubjectCode } from '@/lib/short-filename';
import { getPlanningById, getBlockWorkbook } from '@/lib/db';
import { compileUnifiedEditorialDocx } from '@/lib/editorial/unified-editorial-docx-renderer';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import {
  V3ContractUpgradeRequiredError,
  V3EditorialRenderError,
  V3ExportBlockedError,
} from '@/lib/editorial/compose-student-sessions';
import type { Planning } from '@/types/planning';

import { logger } from '@/lib/logger';
export const runtime = 'nodejs';
export const maxDuration = 90;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher } = authGuard.principal;

    const rateLimited = await enforceRateLimit(request, 'pdf_export', {
      userIdentifier: teacher.id,
    });
    if (rateLimited) return rateLimited;

    const { id } = await params;
    const url = new URL(request.url);
    const blockIndexParam = url.searchParams.get('blockIndex');

    if (blockIndexParam === null) {
      return NextResponse.json({ error: 'blockIndex query param es requerido' }, { status: 400 });
    }

    const blockIndex = parseInt(blockIndexParam, 10);
    const rawPlanning = await getPlanningById(id);

    if (!rawPlanning) {
      return NextResponse.json({ error: 'Planeación no encontrada' }, { status: 404 });
    }
    if (rawPlanning.teacher_id !== teacher.id) {
      return NextResponse.json({ error: 'No tienes permiso para acceder a esta planeación' }, { status: 403 });
    }

    let workbook = await getBlockWorkbook(id, blockIndex);
    if (!workbook) {
      const { getLatestGenerationJob } = await import('@/lib/db');
      const latestJob = await getLatestGenerationJob(id, blockIndex);
      if (latestJob && latestJob.status === 'completed' && latestJob.result) {
        workbook = latestJob.result;
      }
    }

    if (!workbook) {
      return NextResponse.json(
        { error: 'El libro de trabajo para este bloque aún no ha sido generado' },
        { status: 404 }
      );
    }

    const planning: Planning = {
      id: rawPlanning.id,
      teacherId: rawPlanning.teacher_id,
      uacName: rawPlanning.uac_name,
      semester: rawPlanning.semester,
      component: rawPlanning.component,
      curriculumName: rawPlanning.curriculum_name || '',
      paecContext: rawPlanning.paec_context || '',
      extractedData: rawPlanning.extracted_data,
      contentJson: rawPlanning.content_json,
      status: rawPlanning.status,
      createdAt: rawPlanning.created_at,
      updatedAt: rawPlanning.updated_at,
    };

    const requiredContract = url.searchParams.get('contract') === 'v3' ? 'v3' : undefined;

    const { docxBuffer, engine: docxEngine } = await compileUnifiedEditorialDocx({
      planningId: id,
      planning,
      blockIndex,
      workbooksMap: { [`block_${blockIndex}`]: { current: workbook } },
      fallbackWorkbook: workbook,
      requiredContract,
    });
    const filename = `Libro_B${blockIndex + 1}_${shortSubjectCode(planning.uacName)}.docx`;

    return new NextResponse(new Uint8Array(docxBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'Cache-Control': 'no-cache',
        'X-Editorial-Docx-Engine': docxEngine,
      },
    });
  } catch (error: unknown) {
    if (error instanceof V3ContractUpgradeRequiredError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          currentContract: error.currentContract,
          requiredContract: error.requiredContract,
          legacyBlocks: error.legacyBlocks,
        },
        { status: 422 }
      );
    }
    if (error instanceof V3ExportBlockedError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          reason: error.reason,
          dropped: error.dropped,
        },
        { status: 422 }
      );
    }
    if (error instanceof V3EditorialRenderError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          format: error.format,
          reason: error.reason,
        },
        { status: error.statusCode }
      );
    }
    logger.error('[GET /api/docx/libro-bloque/[id]] Error:', error);
    const message = error instanceof Error ? error.message : 'Error al descargar el libro DOCX';
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
