import { NextRequest } from 'next/server';
import { handlers } from '@/lib/auth';
import { enforceRateLimit } from '@/lib/security/rate-limiter';

export const GET = handlers.GET;

export async function POST(req: NextRequest) {
  const pathname = req.nextUrl.pathname;
  if (pathname.includes('/callback/credentials') || pathname.includes('/signin')) {
    const rateLimited = await enforceRateLimit(req, 'auth_login');
    if (rateLimited) return rateLimited;
  }
  return handlers.POST(req);
}
