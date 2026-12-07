import { NextRequest, NextResponse } from 'next/server';
import {
  getNotifications,
  getUnreadNotificationsCount,
  createNotification,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  NotificationItem,
} from '@/lib/db';
import { guardActivePrincipal } from '@/lib/security/tenant-authz';
import { logger } from '@/lib/logger';

export async function GET(request: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const teacherId = authGuard.principal.id;

    const { searchParams } = new URL(request.url);
    const unreadOnly = searchParams.get('unreadOnly') === 'true';

    const notifications = await getNotifications(teacherId, unreadOnly);
    const unreadCount = await getUnreadNotificationsCount(teacherId);

    return NextResponse.json({
      ok: true,
      notifications,
      unreadCount,
    });
  } catch (error: unknown) {
    logger.error('GET /api/notifications error:', error);
    return NextResponse.json({ error: 'Error al obtener notificaciones' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const { principal } = authGuard;

    const body: Partial<NotificationItem> = await request.json();

    if (!body.title || !body.message || !body.type) {
      return NextResponse.json(
        { error: 'Faltan campos obligatorios: title, message, type' },
        { status: 400 }
      );
    }

    // A14: Un docente no puede inyectar notificaciones a terceros (solo a sí mismo, salvo admin)
    const requestedRecipient = typeof body.user_id === 'string' ? body.user_id.trim() : '';
    if (requestedRecipient && requestedRecipient !== principal.id && !principal.isAdmin) {
      return NextResponse.json(
        { error: 'No tienes permiso para enviar notificaciones a otro usuario', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    const targetUserId = requestedRecipient && principal.isAdmin ? requestedRecipient : principal.id;

    const created = await createNotification({
      user_id: targetUserId,
      type: body.type,
      title: body.title,
      message: body.message,
      link: body.link,
      severity: body.severity || 'info',
      read: false,
    });

    return NextResponse.json({ ok: true, notification: created });
  } catch (error: unknown) {
    logger.error('POST /api/notifications error:', error);
    return NextResponse.json({ error: 'Error al crear notificación' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const teacherId = authGuard.principal.id;

    const body = await request.json();
    const { id, markAll = false } = body;

    if (markAll) {
      await markAllNotificationsAsRead(teacherId);
      return NextResponse.json({ ok: true, message: 'Todas las notificaciones marcadas como leídas' });
    }

    if (!id) {
      return NextResponse.json({ error: 'ID de notificación requerido' }, { status: 400 });
    }

    const updated = await markNotificationAsRead(id, teacherId);
    return NextResponse.json({ ok: true, notification: updated });
  } catch (error: unknown) {
    logger.error('PATCH /api/notifications error:', error);
    return NextResponse.json({ error: 'Error al actualizar notificación' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authGuard = await guardActivePrincipal();
    if (!authGuard.ok) return authGuard.response;
    const teacherId = authGuard.principal.id;

    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID de notificación requerido' }, { status: 400 });
    }

    const deleted = await deleteNotification(id, teacherId);
    return NextResponse.json({ ok: true, deleted });
  } catch (error: unknown) {
    logger.error('DELETE /api/notifications error:', error);
    return NextResponse.json({ error: 'Error al eliminar notificación' }, { status: 500 });
  }
}
