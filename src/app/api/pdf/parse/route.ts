import { NextRequest, NextResponse } from 'next/server';
import { requireActiveTeacher } from '@/lib/api-auth';
import { parsePdfBuffer } from '@/lib/pdf-parser';
import { assertUploadWithinLimit, MAX_PDF_UPLOAD_BYTES } from '@/lib/security/safe-excel';
import { enforceRateLimit } from '@/lib/security/rate-limiter';

import { logger } from '@/lib/logger';
export const runtime = 'nodejs';
export const maxDuration = 60; // Claude PDF extraction can take up to 40-50s for large files

export async function POST(request: NextRequest) {
  try {
    // Auth check (verifica is_blocked en DB)
    const authResult = await requireActiveTeacher();
    if (authResult.error) {
      return authResult.error;
    }

    const rateLimited = await enforceRateLimit(request, 'parse_heavy', {
      userIdentifier: String(authResult.teacher.id),
    });
    if (rateLimited) return rateLimited;

    // Get file from form data
    const formData = await request.formData();
    const file = formData.get('pdf') as File | null;

    if (!file) {
      return NextResponse.json({ error: 'No se proporcionó un archivo' }, { status: 400 });
    }

    const lowerName = file.name.toLowerCase();
    const isSupported =
      lowerName.endsWith('.pdf') ||
      lowerName.endsWith('.docx') ||
      lowerName.endsWith('.txt');

    if (!isSupported) {
      return NextResponse.json(
        { error: 'El archivo debe ser un PDF, Word (.docx) o texto (.txt)' },
        { status: 400 }
      );
    }

    const sizeCheck = assertUploadWithinLimit(file, MAX_PDF_UPLOAD_BYTES);
    if (!sizeCheck.ok) {
      return NextResponse.json({ error: sizeCheck.error }, { status: sizeCheck.status });
    }

    // Convert to buffer and parse using DocumentIngestionEngine + Gemini Flash Lite
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const parseResult = await parsePdfBuffer(buffer, file.name);

    return NextResponse.json({
      success: parseResult.success,
      confidence: parseResult.confidence,
      data: parseResult.data,
      errors: parseResult.errors,
    });
  } catch (error) {
    logger.error('PDF parse error:', error);
    return NextResponse.json(
      { error: 'Error al procesar el PDF. Por favor intenta de nuevo.' },
      { status: 500 }
    );
  }
}
