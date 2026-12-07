import { NextRequest, NextResponse } from 'next/server';
import { sendNotification } from '@/lib/notifications';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { logger } from '@/lib/logger';

export async function POST(req: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const targetUserId = authGuard.principal.id;

    const body = await req.json();

    if (!body.title || !body.message) {
      return NextResponse.json({ error: 'title y message son requeridos' }, { status: 400 });
    }

    const result = await sendNotification({
      userId: targetUserId,
      type: body.type || 'info',
      title: body.title,
      message: body.message,
      link: body.link,
      severity: body.severity || 'info',
      channels: body.channels || ['in_app'],
      metadata: body.metadata || {},
    });

    if (!result.success) {
      return NextResponse.json({ error: 'No se pudo enviar la notificación' }, { status: 500 });
    }

    return NextResponse.json({ success: true, notification: result.notification }, { status: 201 });
  } catch (error: unknown) {
    logger.error('Error in POST /api/notifications/send:', error);
    return NextResponse.json({ error: 'Error al enviar notificación' }, { status: 500 });
  }
}
