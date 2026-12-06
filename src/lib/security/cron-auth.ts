/**
 * cron-auth.ts — Autenticación Fail-Closed y Timing-Safe para Rutas Cron
 * SIGPDA-EMS · Seguridad P1 (M-2)
 *
 * Exige `CRON_SECRET` definido en el entorno y compara el token Bearer mediante
 * `crypto.timingSafeEqual` sobre digests SHA-256 de longitud fija para evitar
 * fugas por tiempo o longitud.
 */

import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const BEARER_PREFIX = 'Bearer ';

export function verifyCronBearerToken(
  authHeader: string | null | undefined,
  configuredSecret: string | undefined = process.env.CRON_SECRET
): boolean {
  const secret = configuredSecret?.trim();
  // Fail-closed estricto: si falta CRON_SECRET, rechazar siempre
  if (!secret || !authHeader || !authHeader.startsWith(BEARER_PREFIX)) {
    return false;
  }

  const providedToken = authHeader.slice(BEARER_PREFIX.length);
  if (!providedToken) {
    return false;
  }

  const expectedDigest = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(providedToken, 'utf8').digest();

  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

export function guardCronRequest(
  request: NextRequest,
  configuredSecret: string | undefined = process.env.CRON_SECRET
): NextResponse | null {
  const authHeader = request.headers.get('authorization');
  if (!verifyCronBearerToken(authHeader, configuredSecret)) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
  }
  return null;
}
