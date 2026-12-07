'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import SignOutButton from '@/components/layout/SignOutButton';
import { signOutAction } from '@/lib/server-actions';

interface CatalogSchoolOption {
  cct: string;
  nombre: string;
  municipio: string;
  localidad: string;
  zonaEscolar: string;
  subsistema: string;
}

// ── Descripción visual de roles ───────────────────────────────────────────────
const ROLES_INFO = [
  {
    value: 'docente',
    label: '👨‍🏫 Docente',
    descripcion: 'Soy maestro frente a grupo.',
    color: '#60a5fa',
    colorBg: 'rgba(59,130,246,0.12)',
    colorBorder: 'rgba(59,130,246,0.35)',
    acceso: [
      '📝 Secuencias Didácticas (Planeaciones)',
      '📁 Mis Documentos',
      '🏫 Mis Escuelas',
      '📚 Biblioteca Personal',
    ],
    noAcceso: [
      '🏫 Proyectos PAEC-PEC',
      '👥 Gestión de Personal del Plantel',
      '📈 Plan de Mejora PMC',
      '📅 Generador de Horarios',
      '🗺️ Cartografía de Supervisión',
    ],
  },
  {
    value: 'director',
    label: '🏫 Director',
    descripcion: 'Dirijo un plantel educativo.',
    color: '#34d399',
    colorBg: 'rgba(16,185,129,0.12)',
    colorBorder: 'rgba(16,185,129,0.35)',
    acceso: [
      '👥 Gestión de Personal del Plantel',
      '🏫 Proyectos PAEC-PEC',
      '📈 Plan de Mejora (PMC)',
      '📅 Generador de Horarios Escolares IA',
      '📝 Secuencias Didácticas (Planeaciones)',
      '📁 Mis Documentos',
      '🏫 Mis Escuelas',
    ],
    noAcceso: ['🗺️ Cartografía de Supervisión'],
  },
  {
    value: 'supervisor',
    label: '🔍 Supervisor',
    descripcion: 'Superviso varias escuelas de mi zona.',
    color: '#fbbf24',
    colorBg: 'rgba(245,158,11,0.12)',
    colorBorder: 'rgba(245,158,11,0.35)',
    acceso: [
      '🗺️ Cartografía de Supervisión (PIPS)',
      '🏫 Gestión de Escuelas de mi Zona',
      '📁 Mis Documentos',
    ],
    noAcceso: ['📝 Secuencias Didácticas', '📈 PMC', '📅 Horarios IA'],
  },
];

const SUBSYSTEMS = [
  'Bachillerato General Estatal (BGE)',
  'Bachillerato Tecnológico',
  'Bachillerato General Digital (BGD)',
  'EMSAD',
  'COBAEP',
  'CECYTEP',
  'CONALEP',
  'Otro',
];

interface Props {
  locale: string;
  platformName: string;
  teacherName: string;
  teacherEmail: string;
  currentRole?: string;
  schoolLocked?: boolean;
  cctVerified?: boolean;
  catalogCount?: number;
  currentData: {
    schoolName: string;
    municipality: string;
    city?: string;
    cct?: string;
    subsystem: string;
    schoolZone?: string;
  };
  editMode?: boolean;
}

export default function ConfigurarPerfilClient({
  locale,
  platformName,
  teacherName,
  teacherEmail,
  currentRole = 'docente',
  schoolLocked = false,
  cctVerified = false,
  catalogCount = 1364,
  currentData,
  editMode = false,
}: Props) {
  const router = useRouter();
  const { update } = useSession();
  const isCctLocked = Boolean(schoolLocked && currentData.cct);
  const isCctPending = Boolean(currentData.cct && !cctVerified && !schoolLocked);
  const selectedRole = currentRole || 'docente';
  const [form, setForm] = useState({
    schoolName: currentData.schoolName || '',
    municipality: currentData.municipality || '',
    city: currentData.city || '',
    cct: currentData.cct || '',
    subsystem: currentData.subsystem || '',
    schoolZone: currentData.schoolZone || '',
    teacherFullName: teacherName || '',
  });
  const [catalogSuggestions, setCatalogSuggestions] = useState<CatalogSchoolOption[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isCctLocked) return;
    const query = form.cct.trim().toUpperCase();
    if (query.length < 2) {
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/catalogo-escuelas?q=${encodeURIComponent(query)}&limit=20`,
          { signal: controller.signal }
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          results?: CatalogSchoolOption[];
          exactMatch?: CatalogSchoolOption | null;
        };
        if (Array.isArray(data.results)) {
          setCatalogSuggestions(data.results);
        }
        if (data.exactMatch && data.exactMatch.cct.toUpperCase() === query) {
          const match = data.exactMatch;
          setForm((prev) => ({
            ...prev,
            cct: match.cct,
            schoolName: prev.schoolName.trim() ? prev.schoolName : match.nombre,
            municipality: prev.municipality.trim() ? prev.municipality : match.municipio,
            city: prev.city.trim() ? prev.city : match.localidad,
            schoolZone: prev.schoolZone.trim() ? prev.schoolZone : match.zonaEscolar,
          }));
        }
      } catch {
        // Cancelación por debounce o red indisponible: permitir captura manual
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [form.cct, isCctLocked]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.schoolName.trim() || !form.municipality.trim() || !form.city.trim() || !form.cct.trim() || !form.subsystem) {
      setError('Por favor completa todos los campos obligatorios.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/teacher-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schoolName: form.schoolName.trim(),
          municipality: form.municipality.trim(),
          city: form.city.trim(),
          cct: (isCctLocked ? currentData.cct || form.cct : form.cct).trim().toUpperCase(),
          subsystem: form.subsystem,
          schoolZone: form.schoolZone.trim(),
          name: form.teacherFullName.trim(),
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Error al guardar');
      }
      try {
        await update();
      } catch (refreshError) {
        console.warn('No se pudo refrescar la sesión tras guardar el perfil:', refreshError);
      }
      router.push(editMode ? `/${locale}/dashboard` : `/${locale}/suscripcion`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Error al guardar. Intenta de nuevo.');
      setSaving(false);
    }
  };

  const roleInfo = ROLES_INFO.find(r => r.value === selectedRole) ?? ROLES_INFO[0];

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '12px 16px',
    background: 'rgba(255,255,255,0.06)',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 10,
    color: '#f0f4ff',
    fontSize: 15,
    outline: 'none',
    boxSizing: 'border-box',
    transition: 'border-color 0.2s',
  };

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'linear-gradient(160deg, #0d1530 0%, #080c18 60%, #020408 100%)',
      backgroundAttachment: 'fixed',
      padding: '24px 16px',
      fontFamily: 'Inter, sans-serif',
    }}>
      <div style={{ width: '100%', maxWidth: 560 }}>

        {/* ── Header ── */}
        <div style={{ textAlign: 'center', marginBottom: 32, position: 'relative' }}>
          <div style={{ position: 'absolute', top: -10, right: 0 }}>
            <SignOutButton locale={locale} signOutAction={signOutAction} />
          </div>
          <div style={{ fontSize: 48, marginBottom: 10 }}>📚</div>
          <h1 style={{ fontSize: 24, fontWeight: 800, color: '#f0f4ff', letterSpacing: '-0.5px', marginBottom: 6 }}>
            Datos de tu Plantel
          </h1>
          <p style={{ fontSize: 13, color: 'rgba(240,244,255,0.55)', lineHeight: 1.6, maxWidth: 500, margin: '0 auto' }}>
            Rol asignado: {roleInfo.label} — Los cambios de rol institucional (Director o Supervisor) los gestiona un administrador.
          </p>
        </div>

        {/* ── Formulario de Datos del Plantel ── */}
        <form onSubmit={handleSubmit} style={{
            background: 'rgba(255,255,255,0.04)',
            border: `1px solid ${roleInfo?.colorBorder || 'rgba(255,255,255,0.1)'}`,
            borderRadius: 20,
            padding: '32px 28px',
            boxShadow: '0 20px 60px rgba(0,0,0,0.55)',
          }}>
            {/* Rol badge */}
            <div style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              background: roleInfo?.colorBg,
              border: `1px solid ${roleInfo?.colorBorder}`,
              borderRadius: 20,
              padding: '5px 14px',
              marginBottom: 20,
              fontSize: 13,
              fontWeight: 700,
              color: roleInfo?.color,
            }}>
              {roleInfo?.label}
            </div>

            {/* Permanencia */}
            <div style={{
              background: 'rgba(245,158,11,0.07)',
              border: '1px solid rgba(245,158,11,0.2)',
              borderRadius: 8,
              padding: '10px 14px',
              marginBottom: 22,
              display: 'flex',
              gap: 8,
              alignItems: 'flex-start',
            }}>
              <span style={{ fontSize: 14, flexShrink: 0 }}>⚠️</span>
              <p style={{ fontSize: 12, color: '#fcd34d', lineHeight: 1.5, margin: 0 }}>
                Tu <strong>CCT verificado</strong> quedará bloqueado al guardar. Para cambiar de plantel o rol institucional deberás solicitar aprobación administrativa.
              </p>
            </div>

            {/* Nombre completo */}
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                Nombre completo *
              </label>
              <input
                type="text"
                value={form.teacherFullName}
                onChange={e => setForm({ ...form, teacherFullName: e.target.value })}
                placeholder="Ej: María González Pérez"
                style={inputStyle}
                onFocus={e => (e.target.style.borderColor = '#6366f1')}
                onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
              />
            </div>

            {/* Subsistema */}
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                Subsistema educativo *
              </label>
              <select
                value={form.subsystem}
                onChange={e => setForm({ ...form, subsystem: e.target.value })}
                required
                style={{ ...inputStyle, background: 'rgba(13,21,48,0.95)', cursor: 'pointer' }}
              >
                <option value="">Selecciona tu subsistema...</option>
                {SUBSYSTEMS.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>

            {/* Nombre escuela / zona */}
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                {selectedRole === 'supervisor' ? 'Nombre de la Zona de Supervisión *' : 'Nombre oficial del plantel *'}
              </label>
              <input
                type="text"
                value={form.schoolName}
                onChange={e => setForm({ ...form, schoolName: e.target.value })}
                placeholder={selectedRole === 'supervisor' ? 'Ej: Supervisión Escolar Zona 004' : 'Ej: Bachillerato General Estatal No. 12'}
                required
                style={inputStyle}
                onFocus={e => (e.target.style.borderColor = '#6366f1')}
                onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
              />
            </div>

            {/* Grid: municipio + localidad */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
              <div>
                <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Municipio *
                </label>
                <input
                  type="text"
                  value={form.municipality}
                  onChange={e => setForm({ ...form, municipality: e.target.value })}
                  placeholder="Ej: Puebla"
                  required
                  style={inputStyle}
                  onFocus={e => (e.target.style.borderColor = '#6366f1')}
                  onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Localidad *
                </label>
                <input
                  type="text"
                  value={form.city}
                  onChange={e => setForm({ ...form, city: e.target.value })}
                  placeholder="Ej: Cholula"
                  required
                  style={inputStyle}
                  onFocus={e => (e.target.style.borderColor = '#6366f1')}
                  onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
                />
              </div>
            </div>

            {/* CCT */}
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                {selectedRole === 'supervisor' ? 'CCT oficial de referencia *' : 'CCT oficial del plantel *'}
              </label>
              <input
                type="text"
                list="catalogo-cct-puebla-oficial"
                value={form.cct}
                onChange={e => {
                  if (isCctLocked) return;
                  const nextCct = e.target.value.toUpperCase();
                  const match = catalogSuggestions.find(
                    (item) => item.cct.toUpperCase() === nextCct.trim()
                  );
                  if (match) {
                    setForm({
                      ...form,
                      cct: match.cct,
                      schoolName: form.schoolName.trim() ? form.schoolName : match.nombre,
                      municipality: form.municipality.trim() ? form.municipality : match.municipio,
                      city: form.city.trim() ? form.city : match.localidad,
                      schoolZone: form.schoolZone.trim() ? form.schoolZone : match.zonaEscolar,
                    });
                  } else {
                    setForm({ ...form, cct: nextCct });
                  }
                }}
                placeholder="Ej: 21EBH0200X"
                readOnly={isCctLocked}
                disabled={isCctLocked}
                required
                style={{
                  ...inputStyle,
                  ...(isCctLocked ? { opacity: 0.65, cursor: 'not-allowed' } : {}),
                }}
                onFocus={e => (e.target.style.borderColor = '#6366f1')}
                onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
              />
              <datalist id="catalogo-cct-puebla-oficial">
                {(form.cct.trim().length >= 2 ? catalogSuggestions : []).map((item) => (
                  <option key={item.cct} value={item.cct}>
                    {item.nombre} ({item.municipio})
                  </option>
                ))}
              </datalist>
              {isCctLocked ? (
                <p style={{ fontSize: 11, color: '#34d399', marginTop: 6 }}>
                  ✅ CCT verificado y bloqueado contra el catálogo oficial SEP. Para reasignar plantel solicita aprobación a un administrador.
                </p>
              ) : isCctPending ? (
                <p style={{ fontSize: 11, color: '#fbbf24', marginTop: 6, lineHeight: 1.45 }}>
                  ⏳ Tu CCT actual está <strong>pendiente de verificación administrativa</strong>. Puedes corregir el CCT si hubo un error de captura, o esperar a que un administrador lo valide para habilitar analítica y expedientes del plantel.
                </p>
              ) : (
                <p style={{ fontSize: 11, color: 'rgba(240,244,255,0.45)', marginTop: 6, lineHeight: 1.45 }}>
                  Catálogo oficial SEP Puebla integrado ({catalogCount} planteles con verificación inmediata). Si tu plantel tiene formato oficial SEP pero aún no figura en el catálogo, podrás completar tu registro en estado <em>pendiente de verificación administrativa</em>.
                </p>
              )}
            </div>

            {/* Zona Escolar (precarga por defecto de los wizards; editable por documento) */}
            <div style={{ marginBottom: 22 }}>
              <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'rgba(240,244,255,0.6)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                Zona Escolar (precarga)
              </label>
              <input
                type="text"
                value={form.schoolZone}
                onChange={e => setForm({ ...form, schoolZone: e.target.value })}
                placeholder="Ej: 086"
                style={inputStyle}
                onFocus={e => (e.target.style.borderColor = '#6366f1')}
                onBlur={e => (e.target.style.borderColor = 'rgba(255,255,255,0.15)')}
              />
              <p style={{ fontSize: 11, color: 'rgba(240,244,255,0.35)', marginTop: 6 }}>
                Es solo un valor inicial: en cada documento (planeación, PAEC, PMC…) puedes capturar la zona que corresponda y esa prevalece.
              </p>
            </div>

            {/* Error */}
            {error && (
              <div style={{ background: 'rgba(244,63,94,0.1)', border: '1px solid rgba(244,63,94,0.25)', borderRadius: 8, padding: '10px 16px', fontSize: 13, color: '#f87171', marginBottom: 16 }}>
                {error}
              </div>
            )}

            {/* Email read-only */}
            <div style={{ background: 'rgba(99,102,241,0.06)', border: '1px solid rgba(99,102,241,0.12)', borderRadius: 8, padding: '8px 14px', fontSize: 11, color: 'rgba(240,244,255,0.45)', marginBottom: 20 }}>
              🔒 Cuenta vinculada: <strong style={{ color: 'rgba(240,244,255,0.65)' }}>{teacherEmail}</strong>
            </div>

            {/* Botones */}
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="submit"
                disabled={saving}
                style={{
                  flex: 1,
                  padding: '13px',
                  background: saving ? 'rgba(99,102,241,0.35)' : 'linear-gradient(135deg, #6366f1, #818cf8)',
                  border: 'none',
                  borderRadius: 12,
                  color: '#fff',
                  fontSize: 15,
                  fontWeight: 700,
                  cursor: saving ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s',
                  boxShadow: saving ? 'none' : '0 4px 20px rgba(99,102,241,0.4)',
                }}
              >
                {saving ? '⏳ Guardando...' : editMode ? '✅ Guardar cambios' : '✅ Guardar y continuar →'}
              </button>
            </div>
          </form>

        <p style={{ textAlign: 'center', marginTop: 20, fontSize: 11, color: 'rgba(240,244,255,0.2)' }}>
          {platformName} · MCCEMS Puebla 2026-2027
        </p>
      </div>
    </div>
  );
}
