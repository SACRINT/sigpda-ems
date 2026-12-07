import { NextRequest, NextResponse } from 'next/server';
import { updateTeacherKey } from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { logger } from '@/lib/logger';

// GET /api/teacher-key — check current config status (returns masked value if present)
export async function GET() {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher } = authGuard.principal;

    const hasKey = !!teacher.custom_api_key;
    const provider = teacher.custom_api_provider || null;

    return NextResponse.json({
      hasKey,
      provider,
      preview: hasKey ? `...${teacher.custom_api_key.slice(-4)}` : null,
    });
  } catch (err: unknown) {
    logger.error('Error fetching teacher key state:', err);
    return NextResponse.json({ error: 'Error interno al consultar clave de API' }, { status: 500 });
  }
}

// PUT /api/teacher-key — save or delete custom API key
export async function PUT(req: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { teacher } = authGuard.principal;

    const { customApiKey, customApiProvider } = await req.json();

    // If customApiKey is empty or null, we delete the key
    const finalKey = customApiKey && typeof customApiKey === 'string' && customApiKey.trim() !== ''
      ? customApiKey.trim()
      : null;
    const finalProvider = finalKey ? (customApiProvider || 'gemini') : null;

    await updateTeacherKey(teacher.id, finalKey, finalProvider);

    return NextResponse.json({
      success: true,
      hasKey: !!finalKey,
      provider: finalProvider,
    });
  } catch (err: unknown) {
    logger.error('Error saving teacher key:', err);
    return NextResponse.json({ error: 'Error interno al guardar clave de API' }, { status: 500 });
  }
}
