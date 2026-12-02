'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { BookOpen, CheckCircle2, RefreshCw, Sparkles, X } from 'lucide-react';
import type { ActiveWorkTextbook, SessionPlan } from '@/types/work-textbook';

export interface WorkbookPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  workbook: ActiveWorkTextbook | null;
  blockNumber: number;
  uacName?: string;
  onRequestUpgradeToV3?: () => void;
  isUpgrading?: boolean;
}

function sessionHasValidAplicacionResuelta(sp: SessionPlan | null | undefined): boolean {
  const ar = sp?.aplicacionResuelta;
  return Boolean(
    ar &&
      typeof ar.planteamiento === 'string' &&
      ar.planteamiento.trim().length > 0 &&
      Array.isArray(ar.pasos) &&
      ar.pasos.length > 0,
  );
}

/**
 * Determina en cliente (sin dependencias Node/server) en modo ESTRICTO si un libro
 * de bloque cumple íntegramente el contrato editorial `v3`:
 * exige >= 1 sesión y que TODAS las sesiones sean `v3` con `aplicacionResuelta` válida
 * (jamás marca como `v3` un bloque mixto v2/v3 ni confía solo en la cabecera del bloque).
 */
export function isWorkbookFullyV3(workbook: ActiveWorkTextbook | null | undefined): boolean {
  if (!workbook || !Array.isArray(workbook.missions)) return false;
  const plans = workbook.missions.flatMap((m) =>
    Array.isArray(m?.sessionPlans) ? m.sessionPlans : [],
  );
  if (plans.length === 0) return false;
  return plans.every((sp) => sessionHasValidAplicacionResuelta(sp));
}

export const isWorkbookContractV3 = isWorkbookFullyV3;

/**
 * Cuenta cuántas sesiones del bloque incluyen `aplicacionResuelta` estructurada.
 */
export function countSessionsWithAplicacionResuelta(
  workbook: ActiveWorkTextbook | null | undefined,
): { total: number; withAplicacionResuelta: number } {
  if (!workbook || !Array.isArray(workbook.missions)) {
    return { total: 0, withAplicacionResuelta: 0 };
  }
  const plans = workbook.missions.flatMap((m) => (Array.isArray(m?.sessionPlans) ? m.sessionPlans : []));
  const withAplicacionResuelta = plans.filter((sp) => sessionHasValidAplicacionResuelta(sp)).length;
  return { total: plans.length, withAplicacionResuelta };
}

function cleanStepLabel(step: string): string {
  return step.replace(/^paso\s*\d+\s*[:.\-–]?\s*/i, '').trim();
}

export function WorkbookPreviewModal({
  isOpen,
  onClose,
  workbook,
  blockNumber,
  uacName,
  onRequestUpgradeToV3,
  isUpgrading = false,
}: WorkbookPreviewModalProps) {
  const orderedSessions = useMemo<Array<{ missionTitle: string; plan: SessionPlan }>>(() => {
    if (!workbook || !Array.isArray(workbook.missions)) return [];
    const list: Array<{ missionTitle: string; plan: SessionPlan }> = [];
    for (const mission of workbook.missions) {
      const plans = Array.isArray(mission?.sessionPlans) ? mission.sessionPlans : [];
      for (const plan of plans) {
        list.push({
          missionTitle: mission.title || `Misión ${mission.missionIndex ?? 1}`,
          plan,
        });
      }
    }
    return list.sort((a, b) => (a.plan.sessionNumber || 0) - (b.plan.sessionNumber || 0));
  }, [workbook]);

  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (!isOpen) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedIndex(0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, workbook?.id]);

  if (!isOpen || !workbook) return null;

  const isV3 = isWorkbookContractV3(workbook);
  const counts = countSessionsWithAplicacionResuelta(workbook);
  const currentEntry = orderedSessions[selectedIndex] ?? orderedSessions[0] ?? null;
  const plan = currentEntry?.plan ?? null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Vista previa del Libro Bloque ${blockNumber}`}
      data-testid="workbook-preview-modal"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(5, 10, 20, 0.84)',
        backdropFilter: 'blur(8px)',
        padding: '16px',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          maxWidth: '960px',
          maxHeight: '90vh',
          background: '#0f172a',
          borderRadius: '16px',
          border: '1px solid rgba(148, 163, 184, 0.22)',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.85)',
          overflow: 'hidden',
          color: '#e2e8f0',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '16px 22px',
            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
            borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 }}>
            <BookOpen size={18} style={{ color: '#34d399', flexShrink: 0 }} />
            <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#f8fafc' }}>
              Vista Previa · Libro Bloque {blockNumber}
              {uacName ? ` — ${uacName}` : ''}
            </h2>
            <span
              data-testid="preview-contract-badge"
              style={{
                fontSize: '11px',
                fontWeight: 700,
                padding: '2px 9px',
                borderRadius: '999px',
                background: isV3 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.2)',
                color: isV3 ? '#34d399' : '#fbbf24',
                border: `1px solid ${isV3 ? 'rgba(16, 185, 129, 0.45)' : 'rgba(245, 158, 11, 0.45)'}`,
              }}
            >
              {isV3
                ? `Calidad Editorial v3 · ${counts.withAplicacionResuelta}/${counts.total} Casos Aplicados`
                : counts.withAplicacionResuelta > 0
                  ? `Mixto v2/v3 · ${counts.withAplicacionResuelta}/${counts.total} Casos Aplicados`
                  : 'Versión v2 (legado)'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            {!isV3 && onRequestUpgradeToV3 && (
              <button
                type="button"
                data-testid="preview-btn-upgrade-v3"
                disabled={isUpgrading}
                onClick={() => {
                  onClose();
                  onRequestUpgradeToV3();
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '6px 12px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  fontWeight: 700,
                  background: 'linear-gradient(135deg, #059669 0%, #0d9488 100%)',
                  color: '#ffffff',
                  border: 'none',
                  cursor: isUpgrading ? 'not-allowed' : 'pointer',
                }}
              >
                {isUpgrading ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />}
                Actualizar a v3
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar vista previa del libro"
              style={{
                background: 'rgba(255, 255, 255, 0.08)',
                border: 'none',
                borderRadius: '8px',
                padding: '6px 8px',
                color: '#cbd5e1',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Selector de sesiones */}
        {orderedSessions.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: '6px',
              padding: '10px 22px',
              overflowX: 'auto',
              background: '#0b1220',
              borderBottom: '1px solid rgba(148, 163, 184, 0.14)',
            }}
          >
            {orderedSessions.map((entry, idx) => {
              const active = idx === selectedIndex;
              const hasAr = Boolean(entry.plan.aplicacionResuelta?.planteamiento);
              return (
                <button
                  key={`${entry.plan.sessionNumber}-${idx}`}
                  type="button"
                  onClick={() => setSelectedIndex(idx)}
                  style={{
                    padding: '5px 10px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    fontWeight: active ? 700 : 500,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    background: active ? '#2563eb' : 'rgba(255, 255, 255, 0.06)',
                    color: active ? '#ffffff' : '#cbd5e1',
                    border: active
                      ? '1px solid rgba(96, 165, 250, 0.7)'
                      : '1px solid rgba(148, 163, 184, 0.2)',
                  }}
                >
                  S{entry.plan.sessionNumber}
                  {hasAr ? ' · v3' : ''}
                </button>
              );
            })}
          </div>
        )}

        {/* Contenido de la sesión seleccionada */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '22px',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
          }}
        >
          {!plan ? (
            <div style={{ padding: '40px 16px', textAlign: 'center', color: '#94a3b8' }}>
              Este bloque aún no tiene sesiones de estudiante generadas.
            </div>
          ) : (
            <>
              <div
                style={{
                  padding: '12px 16px',
                  borderRadius: '10px',
                  background: '#1e3a8a',
                  color: '#ffffff',
                }}
              >
                <div style={{ fontSize: '11px', fontWeight: 700, color: '#fde68a', textTransform: 'uppercase' }}>
                  Sesión {plan.sessionNumber} · {currentEntry?.missionTitle}
                </div>
                <div style={{ fontSize: '15px', fontWeight: 700, marginTop: '4px' }}>
                  {plan.objetivo}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                <div style={{ padding: '12px 14px', borderRadius: '8px', background: 'rgba(22, 163, 74, 0.1)', borderLeft: '4px solid #16a34a' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: '#4ade80', marginBottom: '4px' }}>
                    Lo que vas a aprender hoy (Objetivo)
                  </div>
                  <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.5 }}>{plan.objetivo}</p>
                </div>
                <div style={{ padding: '12px 14px', borderRadius: '8px', background: 'rgba(148, 163, 184, 0.08)', borderLeft: '4px solid #64748b' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: '#cbd5e1', marginBottom: '4px' }}>
                    Saberes que ya tienes
                  </div>
                  <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.5 }}>{plan.saberesPrevios}</p>
                </div>
              </div>

              <div style={{ padding: '12px 14px', borderRadius: '8px', background: 'rgba(234, 179, 8, 0.1)', borderLeft: '4px solid #ca8a04' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#facc15', marginBottom: '4px' }}>
                  Punto de Partida: ¿Por qué importa esto en tu comunidad?
                </div>
                <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.55 }}>{plan.motivacion}</p>
              </div>

              <div style={{ padding: '14px 16px', borderRadius: '8px', background: 'rgba(15, 23, 42, 0.7)', border: '1px solid rgba(148, 163, 184, 0.18)' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#93c5fd', marginBottom: '6px' }}>
                  Conceptos Fundamentales y Desarrollo Teórico
                </div>
                <p style={{ margin: 0, fontSize: '13.5px', lineHeight: 1.65, whiteSpace: 'pre-line' }}>
                  {plan.contenido}
                </p>
              </div>

              <div style={{ padding: '14px 16px', borderRadius: '8px', background: 'rgba(13, 148, 136, 0.12)', borderLeft: '4px solid #0d9488' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#2dd4bf', marginBottom: '6px' }}>
                  Ejemplo Resuelto Paso a Paso
                </div>
                <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.6, whiteSpace: 'pre-line' }}>
                  {plan.ejemploResuelto}
                </p>
              </div>

              {/* Práctica (NUNCA muestra solucion: reservada al Solucionario Docente) */}
              {Array.isArray(plan.practica) && plan.practica.length > 0 && (
                <div style={{ padding: '14px 16px', borderRadius: '8px', background: 'rgba(147, 51, 234, 0.12)', borderLeft: '4px solid #9333ea' }}>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#c084fc', marginBottom: '8px' }}>
                    Ponte a Prueba: Actividad Individual de Práctica
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {plan.practica.map((item, idx) => (
                      <div key={idx} style={{ fontSize: '13px', lineHeight: 1.55 }}>
                        <strong>Ejercicio {idx + 1}: </strong>
                        <span>{item.enunciado}</span>
                        {item.pista && (
                          <div style={{ marginTop: '3px', fontSize: '12px', color: '#d8b4fe', fontStyle: 'italic' }}>
                            Pista para comenzar: {item.pista}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Caso Aplicado Resuelto — Full-Width (Contrato Editorial v3) */}
              {plan.aplicacionResuelta && (
                <section
                  data-testid="preview-caso-aplicado-resuelto"
                  style={{
                    width: '100%',
                    padding: '15px 18px',
                    borderRadius: '10px',
                    background: 'rgba(16, 185, 129, 0.12)',
                    borderLeft: '4px solid #059669',
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                    borderLeftWidth: '4px',
                    borderLeftColor: '#059669',
                  }}
                >
                  <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#34d399', marginBottom: '8px' }}>
                    Caso Aplicado Resuelto
                  </div>
                  <p style={{ margin: '0 0 10px', fontSize: '13.5px', fontWeight: 600, color: '#ecfdf5', lineHeight: 1.55 }}>
                    {plan.aplicacionResuelta.planteamiento}
                  </p>
                  <ol style={{ margin: '0 0 10px', paddingLeft: '20px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {(plan.aplicacionResuelta.pasos ?? []).map((paso, idx) => (
                      <li key={idx} style={{ fontSize: '13px', lineHeight: 1.55, color: '#e2e8f0' }}>
                        <strong style={{ color: '#6ee7b7' }}>Paso {idx + 1}: </strong>
                        {cleanStepLabel(paso)}
                      </li>
                    ))}
                  </ol>
                  <div style={{ fontSize: '13px', lineHeight: 1.55, marginBottom: '4px' }}>
                    <strong style={{ color: '#34d399' }}>Resultado: </strong>
                    <span>{plan.aplicacionResuelta.resultado}</span>
                  </div>
                  <div style={{ fontSize: '12.5px', lineHeight: 1.5, color: '#cbd5e1', fontStyle: 'italic' }}>
                    <strong style={{ color: '#6ee7b7', fontStyle: 'normal' }}>Verificación: </strong>
                    {plan.aplicacionResuelta.verificacion}
                  </div>
                </section>
              )}

              {/* Conexión comunitaria PAEC + Autoverificación */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                <div style={{ padding: '12px 14px', borderRadius: '8px', background: 'rgba(234, 88, 12, 0.1)', borderLeft: '4px solid #ea580c' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: '#fb923c', marginBottom: '4px' }}>
                    Conexión con tu Comunidad (PAEC)
                  </div>
                  <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.55 }}>{plan.aplicacion}</p>
                  {plan.productoIntegrador && (
                    <p style={{ margin: '8px 0 0', fontSize: '12.5px', lineHeight: 1.5 }}>
                      <strong style={{ color: '#4ade80' }}>Avance del Producto Integrador: </strong>
                      {plan.productoIntegrador}
                    </p>
                  )}
                </div>
                <div style={{ padding: '12px 14px', borderRadius: '8px', background: 'rgba(2, 132, 199, 0.1)', borderLeft: '4px solid #0284c7' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: '#38bdf8', marginBottom: '6px' }}>
                    Lista de Autoverificación
                  </div>
                  <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {(plan.autoevaluacion ?? []).map((item, idx) => (
                      <li key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: '12.5px', lineHeight: 1.45 }}>
                        <CheckCircle2 size={14} style={{ color: '#38bdf8', marginTop: '2px', flexShrink: 0 }} />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default WorkbookPreviewModal;
