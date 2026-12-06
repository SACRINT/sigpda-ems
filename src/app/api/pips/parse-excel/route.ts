import { NextRequest, NextResponse } from 'next/server';
import { SUPERVISION_ROLES, guardRole } from '@/lib/rbac';
import { parseCartografiaMatriz } from '@/lib/cartografia-parser';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import {
  cartografiaContextProvider,
  CartografiaContextProviderError,
} from '@/lib/cartografia/context-provider';
import {
  assertUploadWithinLimit,
  MAX_EXCEL_UPLOAD_BYTES,
} from '@/lib/security/safe-excel';
import { enforceRateLimit } from '@/lib/security/rate-limiter';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const guard = await guardRole(SUPERVISION_ROLES);
    if (!guard.ok) return guard.response;

    const rateLimited = await enforceRateLimit(request, 'parse_heavy', {
      userIdentifier: String(guard.context.teacher.id),
    });
    if (rateLimited) return rateLimited;

    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const zonaNumero = (formData.get('zonaNumero') as string) || '004';
    const cicloEscolar = (formData.get('cicloEscolar') as string) || '2026-2027';

    if (!file) {
      return NextResponse.json({ error: 'No se proporcionó ningún archivo de Excel' }, { status: 400 });
    }

    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith('.xlsm') || lowerName.endsWith('.xlsb') || lowerName.endsWith('.xltm')) {
      return NextResponse.json(
        { error: 'Por seguridad no se admiten libros con macros (.xlsm/.xlsb). Guarda el archivo como .xlsx o .csv.' },
        { status: 400 }
      );
    }

    if (lowerName.endsWith('.xls')) {
      return NextResponse.json(
        { error: 'El formato binario legado .xls fue deshabilitado por seguridad. Guarda el archivo como .xlsx o .csv.' },
        { status: 400 }
      );
    }

    const isSupported = lowerName.endsWith('.xlsx') || lowerName.endsWith('.csv');

    if (!isSupported) {
      return NextResponse.json(
        { error: 'Formato no compatible. Por favor sube un archivo Excel (.xlsx) o CSV.' },
        { status: 400 }
      );
    }

    const sizeCheck = assertUploadWithinLimit(file, MAX_EXCEL_UPLOAD_BYTES);
    if (!sizeCheck.ok) {
      return NextResponse.json({ error: sizeCheck.error }, { status: sizeCheck.status });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // ── Strangler Fig: si CARTOGRAFIA_ORCHESTRATOR_V2 está activo, delega al context provider ─
    if (isFeatureEnabled('CARTOGRAFIA_ORCHESTRATOR_V2')) {
      try {
        const result = await cartografiaContextProvider.ingestZoneMatrix(buffer, {
          filename: file.name,
          zonaNumero,
          cicloEscolar,
          linkDbPaec: true,
        });
        return NextResponse.json(result);
      } catch (err: unknown) {
        if (err instanceof CartografiaContextProviderError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        throw err;
      }
    }

    // ── Flujo Legacy (cuando CARTOGRAFIA_ORCHESTRATOR_V2 = false) ────────────────────
    const result = await parseCartografiaMatriz(buffer, {
      zonaNumero,
      cicloEscolar,
      linkDbPaec: true,
    });

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || 'No se pudieron extraer datos válidos del formato 911/F11.' },
        { status: 422 }
      );
    }

    return NextResponse.json({
      success: true,
      filename: file.name,
      momento1: result.momento1,
      momento2: result.momento2,
    });
  } catch (error: unknown) {
    logger.error('[API-Cartografia-ParseExcel] Error procesando archivo Excel:', error);
    const message = error instanceof Error ? error.message : 'Error interno al procesar el archivo Excel';
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
