import { NextRequest, NextResponse } from 'next/server';
import { pruneExpiredIngestCache } from '@/lib/document-ingestion';
import { guardCronRequest } from '@/lib/security/cron-auth';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const unauthorized = guardCronRequest(request);
    if (unauthorized) return unauthorized;

    const deleted = await pruneExpiredIngestCache();
    return NextResponse.json({ success: true, deletedExpiredEntries: deleted });
  } catch (error) {
    logger.error('Error executing prune-ingest-cache cron:', { error });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
