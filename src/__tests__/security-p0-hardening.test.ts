/**
 * security-p0-hardening.test.ts
 * Suite de Aceptación y Regresión de Seguridad P0 + Multi-Tenant (C-1..C-4, A-1, M-1, M-3, B-1, B-2, B-4)
 * SIGPDA-EMS · Auditoría 2026-12-06
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks globales aislados (0 llamadas a Neon / Stripe reales) ──────────────
const mockSql = vi.fn();
const mockGetTeacherByEmail = vi.fn();
const mockEnsureWelcomeSubscription = vi.fn().mockResolvedValue({ created: false, subscription: null });
const mockGetTeacherSchoolZone = vi.fn().mockResolvedValue(null);

vi.mock('@/lib/db/client', () => ({
  sql: () => mockSql,
}));

vi.mock('@/lib/db', () => ({
  sql: () => mockSql,
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getTeacherSchoolZone: (...args: unknown[]) => mockGetTeacherSchoolZone(...args),
  ensureWelcomeSubscription: (...args: unknown[]) => mockEnsureWelcomeSubscription(...args),
}));

vi.mock('@/lib/db/teachers', () => ({
  getTeacherByEmail: (...args: unknown[]) => mockGetTeacherByEmail(...args),
  getTeacherSchoolZone: (...args: unknown[]) => mockGetTeacherSchoolZone(...args),
}));

vi.mock('@/lib/db/subscriptions', () => ({
  ensureWelcomeSubscription: (...args: unknown[]) => mockEnsureWelcomeSubscription(...args),
}));

const mockAuth = vi.fn();
vi.mock('@/lib/auth', () => ({
  auth: () => mockAuth(),
}));

const mockStripeCheckoutCreate = vi.fn();
const mockStripeConstructEvent = vi.fn();
vi.mock('@/lib/stripe', () => ({
  getStripe: () => ({
    checkout: { sessions: { create: (...args: unknown[]) => mockStripeCheckoutCreate(...args) } },
    webhooks: { constructEvent: (...args: unknown[]) => mockStripeConstructEvent(...args) },
  }),
}));

const mockHeadersGet = vi.fn();
vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => mockHeadersGet(name),
  }),
}));

vi.mock('@/lib/platform/platform-name', () => ({
  getPlatformName: async () => 'SIGPDA-EMS',
}));

const mockGetZoneAnalytics = vi.fn(async (zoneId: string) => ({
  zoneId,
  zoneName: `Zona ${zoneId}`,
  totalSchools: 3,
  schools: [],
}));
const mockGetZoneTrendData = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
vi.mock('@/lib/analytics/aggregations', () => ({
  getZoneAnalytics: (zoneId: string) => mockGetZoneAnalytics(zoneId),
  getZoneTrendData: (zoneId: string, days?: number) => mockGetZoneTrendData(zoneId, days),
}));

vi.mock('@/lib/analytics/alert-engine', () => ({
  getActiveSupervisoryAlerts: vi.fn(async () => []),
  triggerSupervisoryAlert: vi.fn(async () => null),
  resolveSupervisoryAlert: vi.fn(async () => true),
}));

const mockGetZoneContextForSchool = vi.fn(async (cct: string) => ({
  found: true,
  cct,
  zonaNumero: '004',
}));
const mockGetZoneSupervisorDashboard = vi.fn(async (supervisorId: string) => ({
  zona: { nombre: '004', clave: '21FZP0004Z', supervisorName: 'Sup', hasCartografia: false, momento5Completed: false, memoriaCompleted: false },
  resumen: { totalPlanteles: 0, pmcCompletados: 0, pmcEnProceso: 0, pmcSinIniciar: 0, paecCompletados: 0, paecEnProceso: 0, paecSinIniciar: 0, plantelesAtencionPrioritaria: 0 },
  planteles: [],
  supervisorId,
}));
vi.mock('@/lib/zone-sync-service', () => ({
  getZoneContextForSchool: (cct: string) => mockGetZoneContextForSchool(cct),
  getZoneSupervisorDashboard: (supervisorId: string) => mockGetZoneSupervisorDashboard(supervisorId),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ── Imports reales bajo prueba ───────────────────────────────────────────────
import { POST as teacherProfilePost } from '@/app/api/teacher-profile/route';
import { PUT as adminUsersPut } from '@/app/api/admin/users/route';
import { POST as stripeCheckoutPost } from '@/app/api/stripe/checkout/route';
import { POST as stripeWebhookPost } from '@/app/api/stripe/webhook/route';
import { GET as schoolAnalyticsGet } from '@/app/api/analytics/v1/school/[schoolId]/route';
import { GET as zoneAnalyticsGet } from '@/app/api/analytics/v1/zone/[zoneId]/route';
import { GET as streamAnalyticsGet } from '@/app/api/analytics/v1/stream/route';
import { GET as expedientesPersonalGet } from '@/app/api/expedientes/personal/route';
import { GET as paecZonaContextGet } from '@/app/api/paec/zona-context/route';
import { POST as mapaCurricularPost } from '@/app/api/escuelas/[id]/mapa-curricular/route';
import { GET as estatusEntregaGet } from '@/app/api/admin/estatus-entrega/route';
import {
  GET as supervisorEscuelasGet,
  POST as supervisorEscuelasPost,
  PUT as supervisorEscuelasPut,
  DELETE as supervisorEscuelasDelete,
} from '@/app/api/supervisor-escuelas/route';
import { GET as supervisorDashboardGet } from '@/app/api/supervisor-escuelas/dashboard/route';
import MiZonaClient from '@/app/[locale]/mi-zona/MiZonaClient';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GET as escuelaPersonalGet } from '@/app/api/escuela-personal/route';
import {
  GET as adminCctsImportGet,
  POST as adminCctsImportPost,
} from '@/app/api/admin/ccts/import/route';
import { assertRole, DIRECTIVO_ROLES, SUPERVISION_ROLES } from '@/lib/rbac';
import { requireAdmin } from '@/lib/admin-unified';
import { resetRateLimitStoreForTests } from '@/lib/security/rate-limiter';
import { OFFICIAL_CCT_REGEX, validateOfficialCctInCatalog } from '@/lib/security/tenant-authz';
import { buscarPlantelPorCct, CATALOGO_PUEBLA_FIJO } from '@/lib/catalogo-escuelas';

const UUID_TEACHER = '11111111-1111-4111-8111-111111111111';
const UUID_TARGET = '22222222-2222-4222-8222-222222222222';
const UUID_OTHER = '33333333-3333-4333-8333-333333333333';

function sqlTextFromCall(callArgs: unknown[]): string {
  const first = callArgs[0];
  if (Array.isArray(first)) {
    return first.join(' ');
  }
  return String(first ?? '');
}

describe('Seguridad P0/P1 — Aceptación Arquitectónica (C-1..C-4, A-1, M-1, M-3, B-1, B-2, B-4)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitStoreForTests();
    process.env = { ...originalEnv };
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_EMAILS;
    delete process.env.STRIPE_PRICE_COMPLETO;
    delete process.env.STRIPE_PRICE_BASICO;
    mockSql.mockResolvedValue([]);
  });

  // ── C-1 & M-1: teacher-profile ─────────────────────────────────────────────
  describe('C-1 & M-1 · /api/teacher-profile (role inmutable + CCT verificado + school_locked)', () => {
    it('regresión estática: el UPDATE de teacher-profile NO contiene la columna role y controla school_locked/cct_verified server-side', () => {
      const routePath = path.resolve(process.cwd(), 'src/app/api/teacher-profile/route.ts');
      const source = fs.readFileSync(routePath, 'utf8');
      const updateMatch = source.match(/UPDATE\s+teachers\s+SET[\s\S]*?WHERE/i);
      expect(updateMatch).not.toBeNull();
      expect(updateMatch![0]).not.toMatch(/\brole\s*=/i);
      expect(updateMatch![0]).toMatch(/cct_verified\s*=\s*\$\{nextCctVerified\}/i);
      expect(updateMatch![0]).toMatch(/school_locked\s*=\s*\$\{nextSchoolLocked\}/i);
      const bodyDestructure = source.match(/const\s*\{[^}]*\}\s*=\s*body/);
      expect(bodyDestructure).not.toBeNull();
      expect(bodyDestructure![0]).not.toMatch(/\b(role|schoolLocked|school_locked|cctVerified|cct_verified)\b/i);
    });

    it('ignora role:"supervisor" enviado por cliente, valida CCT oficial y bloquea school_locked=true', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        name: 'Docente Test',
        role: 'docente',
        cct: null,
        school_locked: false,
        is_blocked: false,
      });

      const req = new Request('http://localhost/api/teacher-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schoolName: 'Héroes de la Patria',
          municipality: 'Venustiano Carranza',
          city: 'Lázaro Cárdenas',
          cct: '21EBH0200X',
          subsystem: 'BGE',
          name: 'Docente Test',
          role: 'supervisor',
        }),
      });

      const res = await teacherProfilePost(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.school_locked).toBe(true);
      expect(json.cct_verified).toBe(true);
      expect(json.verification_status).toBe('verified');

      const updateCall = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('UPDATE teachers SET')
      );
      expect(updateCall).toBeDefined();
      expect(sqlTextFromCall(updateCall!)).not.toMatch(/\brole\s*=/i);
      expect(updateCall).not.toContain('supervisor');
    });

    it('rechaza con 400 un CCT con formato inválido o inexistente en el catálogo oficial', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        role: 'docente',
        cct: null,
        school_locked: false,
        is_blocked: false,
      });

      const req = new Request('http://localhost/api/teacher-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schoolName: 'Escuela Falsa',
          municipality: 'Puebla',
          city: 'Puebla',
          cct: '99ZZZ9999Z',
          subsystem: 'BGE',
        }),
      });

      const res = await teacherProfilePost(req);
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.code).toBe('INVALID_CCT');
    });

    it('rechaza con 403 el cambio de CCT cuando el usuario ya tiene un plantel verificado/bloqueado (M-1)', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'director@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'director@puebla.mx',
        role: 'director',
        cct: '21EBH0200X',
        school_locked: true,
        is_blocked: false,
      });

      const req = new Request('http://localhost/api/teacher-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schoolName: 'Mecapalapa',
          municipality: 'Pantepec',
          city: 'Mecapalapa',
          cct: '21EBH0214Z',
          subsystem: 'BGE',
        }),
      });

      const res = await teacherProfilePost(req);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.code).toBe('SCHOOL_CHANGE_REQUIRES_ADMIN');
    });

    it('un docente conserva 403 en rutas institucionales protegidas (/api/supervisor-escuelas, /api/escuela-personal, /api/admin/estatus-entrega)', async () => {
      for (const invoke of [
        () => supervisorEscuelasGet(),
        () => escuelaPersonalGet(),
        () => estatusEntregaGet(new NextRequest('http://localhost/api/admin/estatus-entrega')),
      ]) {
        mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
        mockGetTeacherByEmail.mockResolvedValueOnce({
          id: UUID_TEACHER,
          email: 'docente@puebla.mx',
          role: 'docente',
          is_blocked: false,
        });
        const res = await invoke();
        expect(res.status).toBe(403);
      }
    });
  });

  // ── C-1 & B-4: admin/users ────────────────────────────────────────────────
  describe('C-1 & B-4 · /api/admin/users (whitelist de roles + auditoría)', () => {
    it('rechaza roles arbitrarios fuera de whitelist con 400', async () => {
      process.env.ADMIN_EMAIL = 'admin@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql.mockResolvedValueOnce([{ is_blocked: false }]); // requireAdmin DB block check

      const req = new NextRequest('http://localhost/api/admin/users', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherId: UUID_TARGET, role: 'superroot' }),
      });

      const res = await adminUsersPut(req);
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.code).toBe('INVALID_ROLE');
    });

    it('permite cambio de rol whitelisted y persiste evento de auditoría en activity_log', async () => {
      process.env.ADMIN_EMAIL = 'admin@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin check
        .mockResolvedValueOnce([
          {
            id: UUID_TARGET,
            email: 'docente@puebla.mx',
            role: 'docente',
            cct: '21EBH0200X',
            is_blocked: false,
            school_locked: true,
            is_premium: false,
          },
        ]) // target lookup
        .mockResolvedValue([]); // ALTER guards + UPDATE + INSERT activity_log

      const req = new NextRequest('http://localhost/api/admin/users', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherId: UUID_TARGET, role: 'supervisor' }),
      });

      const res = await adminUsersPut(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.changes).toEqual([{ field: 'role', previous: 'docente', next: 'supervisor' }]);

      const auditCall = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('INSERT INTO activity_log')
      );
      expect(auditCall).toBeDefined();
      expect(auditCall).toContain('admin@sigpda.mx');
      expect(auditCall).toContain('ADMIN_ROLE_CHANGE');
      expect(auditCall).toContain(UUID_TARGET);
    });
  });

  // ── C-2: Stripe Checkout & Webhook ────────────────────────────────────────
  describe('C-2 · /api/stripe/checkout y /api/stripe/webhook (catálogo SSoT + idempotencia)', () => {
    it('ignora price:1 del body y genera sesión Stripe con el monto oficial del catálogo (699 MXN = 69900 centavos)', async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_fake_unit_key';
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockStripeCheckoutCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.test/session_1' });

      const req = new Request('http://localhost/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: 'completo', planName: 'Gratis Hack', price: 1 }),
      });

      const res = await stripeCheckoutPost(req);
      expect(res.status).toBe(200);
      expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1);

      const stripePayload = mockStripeCheckoutCreate.mock.calls[0][0];
      expect(stripePayload.line_items[0].price_data.unit_amount).toBe(69900);
      expect(stripePayload.line_items[0].price_data.product_data.name).toContain('Plan Docente Tiempo Completo');
      expect(stripePayload.metadata.plan_id).toBe('completo');
      expect(stripePayload.metadata.plan_subjects).toBe('10');
    });

    it('usa stripePriceId real cuando está configurado en variables de entorno', async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_fake_unit_key';
      process.env.STRIPE_PRICE_COMPLETO = 'price_1LiveCompletoXYZ';
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        role: 'docente',
        is_blocked: false,
      });
      mockStripeCheckoutCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.test/session_2' });

      const req = new Request('http://localhost/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: 'completo', price: 1 }),
      });

      const res = await stripeCheckoutPost(req);
      expect(res.status).toBe(200);
      const stripePayload = mockStripeCheckoutCreate.mock.calls[0][0];
      expect(stripePayload.line_items).toEqual([{ price: 'price_1LiveCompletoXYZ', quantity: 1 }]);
    });

    it('rechaza planId desconocido con HTTP 400', async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_fake_unit_key';
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        role: 'docente',
        is_blocked: false,
      });

      const req = new Request('http://localhost/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: 'plan_inventado', price: 1 }),
      });

      const res = await stripeCheckoutPost(req);
      expect(res.status).toBe(400);
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
    });

    it('webhook deriva plan_subjects del catálogo (ignora metadata plan_subjects manipulado) y deduplica event.id', async () => {
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_unit_secret';
      mockHeadersGet.mockReturnValue('t=123,v1=sig');

      const fakeEvent = {
        id: 'evt_idempotent_001',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_1',
            mode: 'subscription',
            payment_status: 'paid',
            customer: 'cus_123',
            subscription: 'sub_123',
            metadata: {
              teacher_id: UUID_TEACHER,
              plan_id: 'basico',
              plan_subjects: '999', // intento de alteración en metadata
            },
          },
        },
      };
      mockStripeConstructEvent.mockReturnValue(fakeEvent);

      // Primera entrega: claim exitoso -> inserta suscripción con plan_subjects = 1 (del catálogo)
      mockSql
        .mockResolvedValueOnce([{ event_id: 'evt_idempotent_001' }]) // INSERT stripe_webhook_events
        .mockResolvedValueOnce([]) // SELECT existing subscription
        .mockResolvedValueOnce([]); // INSERT subscriptions

      const res1 = await stripeWebhookPost(new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' }));
      expect(res1.status).toBe(200);
      const insertSubCall = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('INSERT INTO subscriptions')
      );
      expect(insertSubCall).toBeDefined();
      expect(insertSubCall).toContain('basico');
      expect(insertSubCall).toContain(1);
      expect(insertSubCall).not.toContain(999);

      // Segunda entrega (replay): ON CONFLICT DO NOTHING retorna [] -> duplicate: true, 0 writes extra
      mockSql.mockClear();
      mockSql.mockResolvedValueOnce([]);
      const res2 = await stripeWebhookPost(new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' }));
      expect(res2.status).toBe(200);
      const json2 = await res2.json();
      expect(json2.duplicate).toBe(true);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  // ── C-3: IDOR multi-tenant en analítica ───────────────────────────────────
  describe('C-3 · Matriz rol × tenant en /api/analytics/v1/school y /zone', () => {
    it('director A accede a CCT A (200) y recibe 403 en CCT B', async () => {
      // Propio -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'dir@escuelaA.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'dir@escuelaA.mx',
        role: 'director',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      const resOwn = await schoolAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/school/21EBH0200X'),
        { params: Promise.resolve({ schoolId: '21EBH0200X' }) }
      );
      expect(resOwn.status).toBe(200);

      // Ajeno -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'dir@escuelaA.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'dir@escuelaA.mx',
        role: 'director',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      const resOther = await schoolAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/school/21EBH0214Z'),
        { params: Promise.resolve({ schoolId: '21EBH0214Z' }) }
      );
      expect(resOther.status).toBe(403);
    });

    it('supervisor accede solo a CCT activo de su supervisor_escuelas (200) y recibe 403 fuera de su zona', async () => {
      // CCT en su zona -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ cct: '21EBH0214Z' }]) // supervisor_escuelas
        .mockResolvedValue([]); // plannings/pmc/paec

      const resInZone = await schoolAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/school/21EBH0214Z'),
        { params: Promise.resolve({ schoolId: '21EBH0214Z' }) }
      );
      expect(resInZone.status).toBe(200);

      // CCT fuera de su zona -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ cct: '21EBH0214Z' }]); // supervisor_escuelas

      const resOutZone = await schoolAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/school/21EBH0040G'),
        { params: Promise.resolve({ schoolId: '21EBH0040G' }) }
      );
      expect(resOutZone.status).toBe(403);
    });

    it('zone/[zoneId]: supervisor A recibe 403 al consultar otra zona; admin conserva acceso (200)', async () => {
      // Supervisor A -> zona ajena -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      const resSupOther = await zoneAnalyticsGet(
        new NextRequest(`http://localhost/api/analytics/v1/zone/${UUID_OTHER}`),
        { params: Promise.resolve({ zoneId: UUID_OTHER }) }
      );
      expect(resSupOther.status).toBe(403);

      // Admin -> cualquier zona -> 200
      process.env.ADMIN_EMAIL = 'admin@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'admin@sigpda.mx',
        role: 'administrador',
        is_blocked: false,
      });
      const resAdmin = await zoneAnalyticsGet(
        new NextRequest(`http://localhost/api/analytics/v1/zone/${UUID_OTHER}`),
        { params: Promise.resolve({ zoneId: UUID_OTHER }) }
      );
      expect(resAdmin.status).toBe(200);
    });
  });

  // ── C-4: Fuga de directorio de docentes ───────────────────────────────────
  describe('C-4 · /api/expedientes/personal (aislamiento por plantel/zona sin fuga de correos)', () => {
    it('docente recibe 403', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@puebla.mx',
        role: 'docente',
        cct: '21EBH0200X',
        is_blocked: false,
      });

      const res = await expedientesPersonalGet(
        new NextRequest('http://localhost/api/expedientes/personal')
      );
      expect(res.status).toBe(403);
    });

    it('director A obtiene solo personal de A sin seleccionar email, y ?escuelaId=B devuelve 403', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'dir@a.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'dir@a.mx',
        role: 'director',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'director', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ id: UUID_TARGET, nombre: 'Ana López', cargo: 'docente' }]);

      const resOwn = await expedientesPersonalGet(
        new NextRequest('http://localhost/api/expedientes/personal')
      );
      expect(resOwn.status).toBe(200);
      const bodyOwn = await resOwn.json();
      expect(bodyOwn.personal).toHaveLength(1);
      expect(bodyOwn.personal[0]).not.toHaveProperty('email');

      const queryCall = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('FROM teachers') && sqlTextFromCall(c).includes('UPPER(TRIM(COALESCE(cct')
      );
      expect(queryCall).toBeDefined();
      expect(sqlTextFromCall(queryCall!)).not.toMatch(/\bemail\b/i);

      // ?escuelaId=B -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'dir@a.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'dir@a.mx',
        role: 'director',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      const resOther = await expedientesPersonalGet(
        new NextRequest('http://localhost/api/expedientes/personal?escuelaId=21EBH0214Z')
      );
      expect(resOther.status).toBe(403);
    });
  });

  // ── A-1: Bloqueo is_blocked en RBAC, Admin y rutas sensibles ─────────────
  describe('A-1 · Cuentas is_blocked=true rechazadas con 403 en assertRole, requireAdmin y APIs', () => {
    it('assertRole rechaza con AuthzError 403 a un director/supervisor bloqueado', async () => {
      mockAuth.mockResolvedValueOnce({ user: { email: 'blocked-dir@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'blocked-dir@puebla.mx',
        role: 'director',
        is_blocked: true,
      });

      await expect(assertRole(DIRECTIVO_ROLES)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });

      mockAuth.mockResolvedValueOnce({ user: { email: 'blocked-sup@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'blocked-sup@puebla.mx',
        role: 'supervisor',
        is_blocked: true,
      });

      await expect(assertRole(SUPERVISION_ROLES)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });

    it('requireAdmin rechaza con FORBIDDEN a un admin marcado is_blocked=true en DB', async () => {
      process.env.ADMIN_EMAIL = 'admin-blocked@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin-blocked@sigpda.mx' } });
      mockSql.mockResolvedValueOnce([{ is_blocked: true }]);

      await expect(requireAdmin()).rejects.toThrow('FORBIDDEN');
    });

    it('analytics/v1/stream (B-2) rechaza cuenta bloqueada o con JWT stale role=supervisor si en DB es docente', async () => {
      mockAuth.mockResolvedValueOnce({
        user: { id: UUID_TEACHER, email: 'degradado@puebla.mx', role: 'supervisor', is_admin: true },
      });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'degradado@puebla.mx',
        role: 'docente',
        is_blocked: false,
      });

      const res = await streamAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/stream?zoneId=current')
      );
      expect(res.status).toBe(403);
    });
  });

  // ── M-3 & B-1: paec/zona-context y mapa-curricular ───────────────────────
  describe('M-3 & B-1 · paec/zona-context y escuelas/[id]/mapa-curricular', () => {
    it('paec/zona-context usa teacher.cct y rechaza ?cct ajeno con 403 para docente/director', async () => {
      // Fallback a teacher.cct propio -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@a.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@a.mx',
        role: 'docente',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      const resOwn = await paecZonaContextGet(
        new NextRequest('http://localhost/api/paec/zona-context')
      );
      expect(resOwn.status).toBe(200);
      expect(mockGetZoneContextForSchool).toHaveBeenCalledWith('21EBH0200X');

      // CCT ajeno -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'docente@a.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'docente@a.mx',
        role: 'docente',
        cct: '21EBH0200X',
        is_blocked: false,
      });
      const resForeign = await paecZonaContextGet(
        new NextRequest('http://localhost/api/paec/zona-context?cct=21EBH0214Z')
      );
      expect(resForeign.status).toBe(403);
    });

    it('mapa-curricular corrige typo "supervisor" y valida scope de zona sobre targetTeacherId', async () => {
      // Supervisor sobre plantel FUERA de su zona -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ cct: '21EBH0040G' }]) // target teacher cct
        .mockResolvedValueOnce([{ cct: '21EBH0214Z' }]); // supervisor_escuelas

      const resDenied = await mapaCurricularPost(
        new NextRequest(`http://localhost/api/escuelas/${UUID_TARGET}/mapa-curricular`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gruposPrimerAno: 2, gruposSegundoAno: 2, gruposTercerAno: 2 }),
        }),
        { params: Promise.resolve({ id: UUID_TARGET }) }
      );
      expect(resDenied.status).toBe(403);

      // Supervisor sobre plantel DENTRO de su zona -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ cct: '21EBH0214Z' }]) // target teacher cct
        .mockResolvedValueOnce([{ cct: '21EBH0214Z' }]) // supervisor_escuelas
        .mockResolvedValue([]); // horario_config + horario_grupos

      const resAllowed = await mapaCurricularPost(
        new NextRequest(`http://localhost/api/escuelas/${UUID_TARGET}/mapa-curricular`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gruposPrimerAno: 2, gruposSegundoAno: 2, gruposTercerAno: 2 }),
        }),
        { params: Promise.resolve({ id: UUID_TARGET }) }
      );
      expect(resAllowed.status).toBe(200);
    });
  });

  // ── Revisión OpenCode (ALTA): Anti auto-expansión de zona por supervisor ──
  describe('Anti auto-expansión de zona · /api/supervisor-escuelas + validateOfficialCctInCatalog', () => {
    it('POST y DELETE /api/supervisor-escuelas rechazan con 403 a un supervisor (solo admin puede dar alta/baja)', async () => {
      // POST por supervisor -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockSql
        .mockResolvedValueOnce([]) // admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]); // teachers

      const resPost = await supervisorEscuelasPost(
        new Request('http://localhost/api/supervisor-escuelas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nombre: 'Plantel Ajeno', cct: '21EBH0040G' }),
        })
      );
      expect(resPost.status).toBe(403);

      // DELETE por supervisor -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockSql
        .mockResolvedValueOnce([]) // admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]); // teachers

      const resDel = await supervisorEscuelasDelete(
        new Request(`http://localhost/api/supervisor-escuelas?id=${UUID_TARGET}`, { method: 'DELETE' })
      );
      expect(resDel.status).toBe(403);
    });

    it('POST y DELETE /api/supervisor-escuelas permiten a admin y registran auditoría', async () => {
      process.env.ADMIN_EMAIL = 'admin@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin block check
        .mockResolvedValueOnce([{ id: UUID_OTHER }]) // INSERT RETURNING id
        .mockResolvedValueOnce([]); // INSERT activity_log

      const resPost = await supervisorEscuelasPost(
        new Request('http://localhost/api/supervisor-escuelas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            supervisorId: UUID_TEACHER,
            nombre: 'Mecapalapa',
            cct: '21EBH0214Z',
          }),
        })
      );
      expect(resPost.status).toBe(200);
      const assignAudit = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('INSERT INTO activity_log')
      );
      expect(assignAudit).toContain('ADMIN_ZONE_SCHOOL_ASSIGN');

      mockSql.mockClear();
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin block check
        .mockResolvedValueOnce([{ id: UUID_OTHER, supervisor_id: UUID_TEACHER, cct: '21EBH0214Z' }]) // DELETE RETURNING
        .mockResolvedValueOnce([]); // INSERT activity_log

      const resDel = await supervisorEscuelasDelete(
        new Request(`http://localhost/api/supervisor-escuelas?id=${UUID_OTHER}`, { method: 'DELETE' })
      );
      expect(resDel.status).toBe(200);
      const removeAudit = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('INSERT INTO activity_log')
      );
      expect(removeAudit).toContain('ADMIN_ZONE_SCHOOL_REMOVE');
    });

    it('PUT /api/supervisor-escuelas bloquea con 403 que un supervisor cambie CCT o estatus activa, pero permite editar metadata operativa', async () => {
      // Intento de cambiar CCT -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ id: UUID_TARGET, cct: '21EBH0214Z', activa: true }]); // existing row

      const resCctChange = await supervisorEscuelasPut(
        new Request('http://localhost/api/supervisor-escuelas', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: UUID_TARGET, nombre: 'Hack', cct: '21EBH0040G' }),
        })
      );
      expect(resCctChange.status).toBe(403);
      expect((await resCctChange.json()).code).toBe('ADMIN_REQUIRED_FOR_CCT_CHANGE');

      // Intento de reactivar/desactivar -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ id: UUID_TARGET, cct: '21EBH0214Z', activa: false }]); // existing row

      const resStatusChange = await supervisorEscuelasPut(
        new Request('http://localhost/api/supervisor-escuelas', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: UUID_TARGET, nombre: 'Mecapalapa', activa: true }),
        })
      );
      expect(resStatusChange.status).toBe(403);
      expect((await resStatusChange.json()).code).toBe('ADMIN_REQUIRED_FOR_STATUS_CHANGE');

      // Edición de metadata operativa sin tocar CCT ni activa -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]) // isAdmin: teachers
        .mockResolvedValueOnce([{ id: UUID_TARGET, cct: '21EBH0214Z', activa: true }]) // existing row
        .mockResolvedValueOnce([]); // UPDATE

      const resMetaOk = await supervisorEscuelasPut(
        new Request('http://localhost/api/supervisor-escuelas', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: UUID_TARGET,
            nombre: 'Bachillerato Mecapalapa',
            directorNombre: 'Mtra. Laura Pérez',
          }),
        })
      );
      expect(resMetaOk.status).toBe(200);
    });

    it('validateOfficialCctInCatalog solo consulta official_cct_catalog (NUNCA supervisor_escuelas) y separa formato de verificación', async () => {
      const fakeDbEmpty = vi.fn().mockResolvedValue([]);
      const pending = await validateOfficialCctInCatalog('21EBH9999X', fakeDbEmpty as never);
      expect(pending.valid).toBe(true);
      expect(pending.verified).toBe(false);
      expect(pending.pendingVerification).toBe(true);
      expect(pending.source).toBe('pending_verification');
      expect(fakeDbEmpty).toHaveBeenCalledTimes(1);
      const queriedSql = sqlTextFromCall(fakeDbEmpty.mock.calls[0]);
      expect(queriedSql).toContain('official_cct_catalog');
      expect(queriedSql).not.toMatch(/supervisor_escuelas|teachers|pmc_projects/i);

      const fakeDbOfficial = vi.fn().mockResolvedValue([{ cct: '21EBH9999X' }]);
      const fromDb = await validateOfficialCctInCatalog('21EBH9999X', fakeDbOfficial as never);
      expect(fromDb.valid).toBe(true);
      expect(fromDb.verified).toBe(true);
      expect(fromDb.source).toBe('official_cct_catalog_db');

      const validCatalog = await validateOfficialCctInCatalog('21EBH0200X', fakeDbEmpty as never);
      expect(validCatalog.valid).toBe(true);
      expect(validCatalog.verified).toBe(true);
      expect(validCatalog.source).toBe('catalogo_oficial_sep');

      const invalidFormat = await validateOfficialCctInCatalog('99ZZZ9999Z', fakeDbEmpty as never);
      expect(invalidFormat.valid).toBe(false);
      expect(invalidFormat.verified).toBe(false);
    });

    it('Catálogo oficial SEP Puebla contiene >=1,360 planteles verificados con formato SEP válido y cero campos vacíos', () => {
      expect(CATALOGO_PUEBLA_FIJO.length).toBeGreaterThanOrEqual(1360);
      for (const escuela of CATALOGO_PUEBLA_FIJO) {
        expect(OFFICIAL_CCT_REGEX.test(escuela.cct)).toBe(true);
        expect(escuela.nombre.trim().length).toBeGreaterThan(0);
        expect(escuela.municipio.trim().length).toBeGreaterThan(0);
        expect(escuela.localidad.trim().length).toBeGreaterThan(0);
        expect(escuela.fuenteUrl).toContain('Catalogo_Escuelas_MediaSuperior.pdf');
      }
      // Planteles verificados de referencia en Puebla
      for (const cct of [
        '21EBH0088T',
        '21EBH0186U',
        '21EBH0903N',
        '21EBH0464F',
        '21EBH0789L',
        '21EBH0608L',
        '21EBH0200X',
        '21EBH0201W',
        '21ECT0017T',
      ]) {
        expect(buscarPlantelPorCct(cct)?.cct).toBe(cct);
      }
    });

    it('Estrategia híbrida CCT: onboarding con CCT válido fuera de catálogo queda pendiente (cct_verified=false) y bloqueado en rutas multi-tenant (403)', async () => {
      // 1. Registro en /api/teacher-profile con CCT de formato válido (entidad 21) pero fuera de catálogo -> 200 pendiente
      mockAuth.mockResolvedValueOnce({ user: { email: 'nuevo@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'nuevo@puebla.mx',
        name: 'Docente Nuevo',
        role: 'director',
        cct: null,
        school_locked: false,
        cct_verified: false,
        is_blocked: false,
      });
      mockSql.mockResolvedValue([]);

      const regRes = await teacherProfilePost(
        new Request('http://localhost/api/teacher-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            schoolName: 'Bachillerato Reciente',
            municipality: 'Puebla',
            city: 'Puebla',
            cct: '21EBH9999X',
            subsystem: 'BGE',
          }),
        })
      );
      expect(regRes.status).toBe(200);
      const regJson = await regRes.json();
      expect(regJson.cct_verified).toBe(false);
      expect(regJson.school_locked).toBe(false);
      expect(regJson.verification_status).toBe('pending');

      // 2. Director con cct_verified=false NO puede consultar analítica escolar ni expedientes (403 CCT_PENDING_VERIFICATION)
      mockAuth.mockResolvedValueOnce({ user: { email: 'nuevo@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'nuevo@puebla.mx',
        role: 'director',
        cct: '21EBH9999X',
        school_locked: false,
        cct_verified: false,
        is_blocked: false,
      });
      const resAnalytics = await schoolAnalyticsGet(
        new NextRequest('http://localhost/api/analytics/v1/school/21EBH9999X'),
        { params: Promise.resolve({ schoolId: '21EBH9999X' }) }
      );
      expect(resAnalytics.status).toBe(403);
      expect((await resAnalytics.json()).code).toBe('CCT_PENDING_VERIFICATION');

      mockAuth.mockResolvedValueOnce({ user: { email: 'nuevo@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'nuevo@puebla.mx',
        role: 'director',
        cct: '21EBH9999X',
        school_locked: false,
        cct_verified: false,
        is_blocked: false,
      });
      const resDir = await expedientesPersonalGet(
        new NextRequest('http://localhost/api/expedientes/personal')
      );
      expect(resDir.status).toBe(403);
      expect((await resDir.json()).code).toBe('CCT_PENDING_VERIFICATION');

      // 3. Docente con cct_verified=false tampoco accede a paec/zona-context (403 CCT_PENDING_VERIFICATION)
      mockAuth.mockResolvedValueOnce({ user: { email: 'doc-pendiente@puebla.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'doc-pendiente@puebla.mx',
        role: 'docente',
        cct: '21EBH9999X',
        school_locked: false,
        cct_verified: false,
        is_blocked: false,
      });
      const resPaec = await paecZonaContextGet(
        new NextRequest('http://localhost/api/paec/zona-context')
      );
      expect(resPaec.status).toBe(403);
      expect((await resPaec.json()).code).toBe('CCT_PENDING_VERIFICATION');
    });

    it('GET/POST /api/admin/ccts/import es exclusivo de admin, valida CSV/JSON, auto-promueve pendientes y audita ADMIN_CCT_CATALOG_IMPORT', async () => {
      // No-admin -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockSql
        .mockResolvedValueOnce([]) // admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]); // teachers

      const forbiddenRes = await adminCctsImportPost(
        new NextRequest('http://localhost/api/admin/ccts/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csv: 'cct,nombre\n21EBH9999X,Plantel Nuevo' }),
        })
      );
      expect(forbiddenRes.status).toBe(403);

      // Admin -> GET resumen + POST CSV con 1 fila válida y 1 inválida
      process.env.ADMIN_EMAIL = 'admin@sigpda.mx';
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin
        .mockResolvedValueOnce([{ total: 12 }]) // official_cct_catalog count
        .mockResolvedValueOnce([{ total: 2 }]); // pending teachers count
      const getRes = await adminCctsImportGet();
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.staticCatalogCount).toBeGreaterThanOrEqual(1360);
      expect(getJson.dbCatalogCount).toBe(12);
      expect(getJson.pendingTeachersCount).toBe(2);

      mockSql.mockClear();
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin
        .mockResolvedValueOnce([]) // INSERT INTO official_cct_catalog
        .mockResolvedValueOnce([{ id: UUID_TARGET }]) // UPDATE teachers auto-promote
        .mockResolvedValueOnce([]); // INSERT activity_log

      const csvBody = [
        'cct,nombre,municipio,localidad,subsistema',
        '21EBH9999X,"Bachillerato Oficial, Extensión Norte",Puebla,Puebla,BGE',
        '99BAD0000Z,Plantel Invalido,Otro,Otro,BGE',
      ].join('\n');

      const postRes = await adminCctsImportPost(
        new NextRequest('http://localhost/api/admin/ccts/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            csv: csvBody,
            defaultSourceUrl: 'https://www.gob.mx/sep/catalogo-oficial-2026',
          }),
        })
      );
      expect(postRes.status).toBe(200);
      const postJson = await postRes.json();
      expect(postJson.importedCount).toBe(1);
      expect(postJson.rejectedCount).toBe(1);
      expect(postJson.promotedTeachersCount).toBe(1);

      // Sin DDL en tiempo de request (CREATE TABLE / ALTER TABLE viven solo en scripts/migrations/)
      const ddlCall = mockSql.mock.calls.find((c) =>
        /\b(?:CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(sqlTextFromCall(c))
      );
      expect(ddlCall).toBeUndefined();

      const auditCall = mockSql.mock.calls.find((c) =>
        sqlTextFromCall(c).includes('INSERT INTO activity_log')
      );
      expect(auditCall).toBeDefined();
      expect(auditCall).toContain('ADMIN_CCT_CATALOG_IMPORT');

      // Si la migración aún no se aplicó (42P01), degrada de forma controlada con 503 MIGRATION_REQUIRED
      mockSql.mockClear();
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@sigpda.mx' } });
      mockSql
        .mockResolvedValueOnce([{ is_blocked: false }]) // requireAdmin
        .mockRejectedValueOnce(Object.assign(new Error('relation "official_cct_catalog" does not exist'), { code: '42P01' }));

      const missingMigRes = await adminCctsImportPost(
        new NextRequest('http://localhost/api/admin/ccts/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            records: [{ cct: '21EBH9999X', nombre: 'Plantel Nuevo', fuente_url: 'https://www.gob.mx/sep' }],
          }),
        })
      );
      expect(missingMigRes.status).toBe(503);
      expect((await missingMigRes.json()).code).toBe('MIGRATION_REQUIRED');
    });

    it('GET /api/supervisor-escuelas/dashboard rechaza supervisorId ajeno a no-admin (403) y permite a admin', async () => {
      // Supervisor intentando consultar tablero de otro supervisor -> 403
      mockAuth.mockResolvedValueOnce({ user: { email: 'sup@zona04.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'sup@zona04.mx',
        role: 'supervisor',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([]) // isAdmin: admins
        .mockResolvedValueOnce([{ role: 'supervisor', is_blocked: false }]); // isAdmin: teachers

      const resCrossSup = await supervisorDashboardGet(
        new NextRequest(`http://localhost/api/supervisor-escuelas/dashboard?supervisorId=${UUID_OTHER}`)
      );
      expect(resCrossSup.status).toBe(403);

      // Admin consultando tablero de un supervisor objetivo -> 200
      mockAuth.mockResolvedValueOnce({ user: { email: 'admin@puebla.gob.mx' } });
      mockGetTeacherByEmail.mockResolvedValueOnce({
        id: UUID_TEACHER,
        email: 'admin@puebla.gob.mx',
        role: 'administrador',
        is_blocked: false,
      });
      mockSql
        .mockResolvedValueOnce([{ id: 'adm-1' }]) // isAdmin: admins
        .mockResolvedValueOnce([{ is_blocked: false }]); // isAdmin: teachers is_blocked check

      const resAdmin = await supervisorDashboardGet(
        new NextRequest(`http://localhost/api/supervisor-escuelas/dashboard?supervisorId=${UUID_OTHER}`)
      );
      expect(resAdmin.status).toBe(200);
      expect(mockGetZoneSupervisorDashboard).toHaveBeenCalledWith(UUID_OTHER);
    });

    it('MiZonaClient oculta alta/baja y selector administrativo a supervisores y habilita flujo admin con supervisorId', () => {
      const supervisorHtml = renderToStaticMarkup(
        React.createElement(MiZonaClient, {
          supervisorName: 'Sup. Zona 004',
          zoneName: 'Zona 004',
          isAdmin: false,
          currentUserId: UUID_TEACHER,
        })
      );
      expect(supervisorHtml).not.toContain('Asignación Administrativa de Zonas Escolares');
      expect(supervisorHtml).not.toContain('Supervisor objetivo');
      expect(supervisorHtml).not.toContain('Agregar plantel');

      const adminHtml = renderToStaticMarkup(
        React.createElement(MiZonaClient, {
          supervisorName: 'Admin SEP',
          zoneName: 'Dirección Estatal',
          isAdmin: true,
          currentUserId: UUID_TEACHER,
        })
      );
      expect(adminHtml).toContain('Asignación Administrativa de Zonas Escolares');
      expect(adminHtml).toContain('Supervisor objetivo');
    });
  });
});
