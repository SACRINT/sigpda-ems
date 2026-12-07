import { NextRequest, NextResponse } from 'next/server';
import { shortSubjectCode } from '@/lib/short-filename';
import { getPlanningById, getBlockWorkbook } from '@/lib/db';
import { compileUnifiedEditorialPdf } from '@/lib/editorial/unified-editorial-compiler';
import { EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS } from '@/lib/editorial/semestral-chunker';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import {
  V3ContractUpgradeRequiredError,
  V3EditorialRenderError,
  V3ExportBlockedError,
} from '@/lib/editorial/compose-student-sessions';
import { QuotaExceededError } from '@/lib/platform/usage-quota-guard';
import type { Planning } from '@/types/planning';

import { logger } from '@/lib/logger';
export const runtime = 'nodejs';
export const maxDuration = 120;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher, email: principalEmail } = authGuard.principal;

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
      metodologiaActiva: rawPlanning.metodologia_activa || rawPlanning.content_json?.sectionI?.metodologiaActiva,
      status: rawPlanning.status,
      createdAt: rawPlanning.created_at,
      updatedAt: rawPlanning.updated_at,
    };

    const printEdition =
      url.searchParams.get('printEdition') === 'true' ||
      url.searchParams.get('printEdition') === '1';
    const requiredContract = url.searchParams.get('contract') === 'v3' ? 'v3' : undefined;

    const compiled = await compileUnifiedEditorialPdf({
      planningId: id,
      planning,
      blockIndex,
      workbooksMap: { [`block_${blockIndex}`]: { current: workbook } },
      fallbackWorkbook: workbook,
      printEdition,
      requiredContract,
      timeoutMs: EDITORIAL_BLOCK_V3_WORKER_TIMEOUT_MS,
      teacherIdentity: {
        schoolName: teacher.school_name,
        cct: teacher.cct,
      },
      quotaContext: {
        teacherId: teacher.id,
        teacherEmail: principalEmail,
        idempotencyKey: request.headers.get('x-idempotency-key') || undefined,
      },
    });
    const pdfBuffer = compiled.pdfBuffer;
    const suffix = printEdition ? '_Imprenta' : '';
    const filename = `Libro_B${blockIndex + 1}_${shortSubjectCode(planning.uacName)}${suffix}.pdf`;

    return new NextResponse(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'Cache-Control': 'no-cache',
        'X-Editorial-Engine': compiled.engine,
        ...(compiled.rolloutDecision ? { 'X-Editorial-Rollout': compiled.rolloutDecision } : {}),
        ...(printEdition ? { 'X-Editorial-Print-Edition': 'bleed-3mm' } : {}),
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
    if (error instanceof QuotaExceededError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        {
          status: error.statusCode,
          headers: error.retryAfterSeconds ? { 'Retry-After': String(error.retryAfterSeconds) } : undefined,
        }
      );
    }
    const message = error instanceof Error ? error.message : 'Error al descargar el libro PDF';
    logger.error('[GET /api/pdf/libro-bloque/[id]] Error:', error);
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
