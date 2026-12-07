/**
 * catalogo-escuelas-api.test.ts
 * Verifica el endpoint server-side GET /api/catalogo-escuelas?q=&limit=
 * y garantiza que ConfigurarPerfilClient.tsx no empaquete el JSON completo al cliente.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuth = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockSql = vi.fn();

vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

vi.mock('@/lib/db', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  sql: () => mockSql,
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET } from '@/app/api/catalogo-escuelas/route';

describe('GET /api/catalogo-escuelas — Búsqueda Server-Side del Catálogo SEP', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { email: 'docente@puebla.edu.mx' } });
    mockGetTeacherByEmail.mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'docente@puebla.edu.mx',
      role: 'docente',
      is_blocked: false,
    });
    mockSql.mockResolvedValue([]);
  });

  it('rechaza 401 sin sesión y 403 para cuentas bloqueadas', async () => {
    mockAuth.mockResolvedValueOnce(null);
    const unauth = await GET(new NextRequest('http://localhost/api/catalogo-escuelas?q=21EBH'));
    expect(unauth.status).toBe(401);

    mockGetTeacherByEmail.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'docente@puebla.edu.mx',
      is_blocked: true,
    });
    const blocked = await GET(new NextRequest('http://localhost/api/catalogo-escuelas?q=21EBH'));
    expect(blocked.status).toBe(403);
  });

  it('resuelve búsqueda exacta por CCT y por nombre/municipio con límite acotado (1..50)', async () => {
    const resExact = await GET(
      new NextRequest('http://localhost/api/catalogo-escuelas?q=21EBH0200X&limit=5')
    );
    expect(resExact.status).toBe(200);
    const dataExact = await resExact.json();
    expect(dataExact.success).toBe(true);
    expect(dataExact.totalCatalogCount).toBe(1364);
    expect(dataExact.exactMatch?.cct).toBe('21EBH0200X');
    expect(dataExact.results[0]?.cct).toBe('21EBH0200X');

    // Clamp limit > 50 → máximo 50 registros
    const resClamped = await GET(
      new NextRequest('http://localhost/api/catalogo-escuelas?q=21EBH&limit=500')
    );
    expect(resClamped.status).toBe(200);
    const dataClamped = await resClamped.json();
    expect(dataClamped.results.length).toBeLessThanOrEqual(50);
  });

  it('incluye registros importados desde official_cct_catalog y degrada limpio ante 42P01', async () => {
    mockSql.mockResolvedValueOnce([
      {
        cct: '09DCT0001A',
        nombre: 'CETis 1 CDMX',
        municipio: 'Cuauhtémoc',
        localidad: 'CDMX',
        zona_escolar: 'Zona 001',
        subsistema: 'BT',
        fuente_url: 'https://www.gob.mx/sep',
        confianza: 'alta',
      },
    ]);

    const resDb = await GET(
      new NextRequest('http://localhost/api/catalogo-escuelas?q=09DCT0001A&limit=10')
    );
    expect(resDb.status).toBe(200);
    const dataDb = await resDb.json();
    expect(dataDb.exactMatch?.cct).toBe('09DCT0001A');
    expect(dataDb.results.some((r: { cct: string }) => r.cct === '09DCT0001A')).toBe(true);

    // Si la tabla no está migrada (42P01), degrada al catálogo estático sin 500
    mockSql.mockRejectedValueOnce(new Error('relation "official_cct_catalog" does not exist'));
    const resFallback = await GET(
      new NextRequest('http://localhost/api/catalogo-escuelas?q=Venustiano&limit=10')
    );
    expect(resFallback.status).toBe(200);
    const dataFallback = await resFallback.json();
    expect(dataFallback.results.length).toBeGreaterThan(0);
  });

  it('verificación estática: ConfigurarPerfilClient.tsx ya no importa CATALOGO_PUEBLA_FIJO ni catalogo-sep-puebla.json', () => {
    const clientPath = path.resolve(
      process.cwd(),
      'src/app/[locale]/configurar-perfil/ConfigurarPerfilClient.tsx'
    );
    const src = fs.readFileSync(clientPath, 'utf8');
    expect(src).not.toContain('CATALOGO_PUEBLA_FIJO');
    expect(src).not.toContain('catalogo-sep-puebla.json');
    expect(src).toContain('/api/catalogo-escuelas');
  });
});
