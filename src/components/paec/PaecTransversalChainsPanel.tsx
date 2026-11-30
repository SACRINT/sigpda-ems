'use client';

import React, { useMemo, useState } from 'react';
import {
  analyzePaecTransversalChains,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import { evaluateCriterio24Transversality } from '@/lib/paec-quality-gate';
import type { PlanOperativoRow } from '@/types/paec';

interface Props {
  rows: PlanOperativoRow[];
  scope: 'A' | 'B';
  defaultExpanded?: boolean;
  isEditing?: boolean;
  onChangeRows?: (nextRows: PlanOperativoRow[]) => void;
}

export function PaecTransversalChainsMetrics({ rows, scope }: Props) {
  const { coveredWeeks, audit } = useMemo(() => {
    const weeks = new Set<number>();
    for (const r of rows) {
      const w = parsePaecWeekNumber(r.week);
      if (w >= 1 && w <= 16) weeks.add(w);
    }
    const chainAudit = analyzePaecTransversalChains(
      scope === 'A' ? { planA: rows } : { planB: rows }
    );
    return { coveredWeeks: weeks.size, audit: chainAudit };
  }, [rows, scope]);

  return (
    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
      <span
        className="badge"
        style={{
          backgroundColor: coveredWeeks >= 14 ? 'rgba(16,185,129,0.18)' : 'rgba(245,158,11,0.18)',
          color: coveredWeeks >= 14 ? '#34d399' : '#fbbf24',
          border: `1px solid ${coveredWeeks >= 14 ? 'rgba(16,185,129,0.35)' : 'rgba(245,158,11,0.35)'}`,
          padding: '4px 10px',
          fontSize: '12px',
        }}
      >
        📅 {coveredWeeks}/16 Semanas
      </span>
      <span
        className="badge"
        style={{
          backgroundColor: audit.validChains3PlusCount >= 1 ? 'rgba(14,165,233,0.18)' : 'rgba(148,163,184,0.18)',
          color: audit.validChains3PlusCount >= 1 ? '#38bdf8' : '#cbd5e1',
          border: `1px solid ${audit.validChains3PlusCount >= 1 ? 'rgba(14,165,233,0.35)' : 'rgba(148,163,184,0.3)'}`,
          padding: '4px 10px',
          fontSize: '12px',
        }}
      >
        🔗 {audit.validChains3PlusCount} Cadena(s) ≥3 UACs ({audit.chainedActivitiesPct}%)
      </span>
    </div>
  );
}

export function PaecTransversalChainsPanel({
  rows,
  scope,
  defaultExpanded = false,
  isEditing = false,
  onChangeRows,
}: Props) {
  const [expanded, setExpanded] = useState(defaultExpanded || isEditing);
  const [undoStack, setUndoStack] = useState<PlanOperativoRow[][]>([]);

  const { audit, c24 } = useMemo(() => {
    const chainAudit = analyzePaecTransversalChains(
      scope === 'A' ? { planA: rows } : { planB: rows }
    );
    const crit24 =
      scope === 'A'
        ? evaluateCriterio24Transversality(rows, null, null, 'A')
        : evaluateCriterio24Transversality(null, rows, null, 'B');
    return { audit: chainAudit, c24: crit24 };
  }, [rows, scope]);

  if (!audit.hasStructuredFields || audit.chains.length === 0) {
    return null;
  }

  const updateChainLinkField = (
    chainId: string,
    uac: string,
    week: string,
    activity: string,
    field: 'chainId' | 'fromUac' | 'input' | 'deliverable' | 'toUac',
    value: string
  ) => {
    if (!onChangeRows) return;
    const idx = rows.findIndex(
      (r) =>
        String(r.chainId ?? '') === chainId &&
        String(r.uac ?? '') === uac &&
        String(r.week ?? '') === week &&
        String(r.activity ?? '') === activity
    );
    if (idx < 0) return;

    setUndoStack((prev) => [...prev.slice(-14), rows.map((r) => ({ ...r }))]);
    const nextRows = [...rows];
    nextRows[idx] = { ...nextRows[idx]!, [field]: value };
    onChangeRows(nextRows);
  };

  const handleUndo = () => {
    if (!onChangeRows || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1]!;
    setUndoStack((prev) => prev.slice(0, -1));
    onChangeRows(previous);
  };

  return (
    <div
      style={{
        background: 'rgba(14,165,233,0.08)',
        border: `1px solid ${audit.brokenChainsCount > 0 ? 'rgba(239,68,68,0.45)' : 'rgba(56,189,248,0.28)'}`,
        borderRadius: '10px',
        overflow: 'hidden',
      }}
    >
      <div
        onClick={() => setExpanded((prev) => !prev)}
        style={{
          padding: '12px 16px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          cursor: 'pointer',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '16px' }}>🔗</span>
          <strong style={{ fontSize: '13.5px', color: '#7dd3fc' }}>
            Cadenas de Valor Transversal (Flujo Insumo → Entregable entre ≥ 3 UACs)
          </strong>
          <span style={{ fontSize: '12px', color: 'rgba(255,255,255,0.75)' }}>
            {audit.validChains3PlusCount} válida(s) · {audit.chainedActivitiesCount}/{audit.nonWeek16Activities} actividades encadenadas ({audit.chainedActivitiesPct}%) · {audit.chains.map((c) => c.chainId).join(', ')}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {isEditing && undoStack.length > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleUndo();
              }}
              style={{
                fontSize: '11.5px',
                fontWeight: 600,
                padding: '3px 9px',
                borderRadius: '6px',
                background: 'rgba(245,158,11,0.18)',
                color: '#fde68a',
                border: '1px solid rgba(245,158,11,0.45)',
                cursor: 'pointer',
              }}
            >
              ↶ Deshacer ({undoStack.length})
            </button>
          )}
          <span style={{ fontSize: '12px', color: '#93c5fd', fontWeight: 600 }}>
            {expanded ? '▲ Ocultar flujo' : '▼ Ver cadenas'}
          </span>
        </div>
      </div>

      {isEditing && (audit.brokenChainsCount > 0 || c24.status === 'fail') && (
        <div
          style={{
            margin: '0 16px 12px',
            padding: '10px 12px',
            borderRadius: '8px',
            background: 'rgba(239,68,68,0.14)',
            border: '1px solid rgba(239,68,68,0.45)',
            color: '#fca5a5',
            fontSize: '12px',
            lineHeight: 1.45,
          }}
        >
          <strong>⚠️ Validación en vivo C24 (bloquea guardado si persiste):</strong>{' '}
          {audit.brokenChainDetails[0] || c24.feedback}
        </div>
      )}

      {(expanded || isEditing) && (
        <div style={{ padding: '0 16px 16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {audit.chains.map((chain) => (
            <div
              key={chain.chainId}
              style={{
                background: 'rgba(9,13,26,0.65)',
                border: `1px solid ${chain.isBroken ? 'rgba(239,68,68,0.45)' : 'rgba(16,185,129,0.35)'}`,
                borderRadius: '8px',
                padding: '12px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontWeight: 700, fontSize: '12.5px', color: '#38bdf8' }}>{chain.chainId}</span>
                  <span style={{ fontSize: '11.5px', color: 'rgba(255,255,255,0.7)' }}>
                    {chain.distinctUacs.length} UACs distintas · {chain.links.length} eslabones
                  </span>
                </div>
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: '10px',
                    background: chain.isBroken ? 'rgba(239,68,68,0.2)' : 'rgba(16,185,129,0.2)',
                    color: chain.isBroken ? '#f87171' : '#34d399',
                  }}
                >
                  {chain.isBroken ? `Requiere ajuste (${chain.brokenReasons[0] ?? 'ruptura'})` : 'Cadena continua válida'}
                </span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '8px' }}>
                {chain.links.map((link, lIdx) => (
                  <div
                    key={lIdx}
                    style={{
                      padding: '8px 10px',
                      background: 'rgba(255,255,255,0.03)',
                      borderRadius: '6px',
                      borderLeft: '3px solid #38bdf8',
                      fontSize: '11.5px',
                      lineHeight: 1.45,
                    }}
                  >
                    <div style={{ fontWeight: 700, color: '#93c5fd', marginBottom: '4px' }}>
                      {lIdx + 1}. {link.uac} ({link.week || 'S/N'})
                    </div>
                    {isEditing && onChangeRows ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '10.5px', color: 'rgba(255,255,255,0.65)' }}>
                          ID Cadena / UAC Proveedora:
                          <div style={{ display: 'flex', gap: '4px', marginTop: '2px' }}>
                            <input
                              type="text"
                              value={link.chainId}
                              onChange={(e) =>
                                updateChainLinkField(link.chainId, link.uac, link.week, link.activity, 'chainId', e.target.value)
                              }
                              style={{ width: '36%', padding: '3px 5px', fontSize: '11px', background: '#0d1530', color: '#fff', border: '1px solid #475569', borderRadius: '4px' }}
                            />
                            <input
                              type="text"
                              value={link.fromUac}
                              onChange={(e) =>
                                updateChainLinkField(link.chainId, link.uac, link.week, link.activity, 'fromUac', e.target.value)
                              }
                              style={{ width: '64%', padding: '3px 5px', fontSize: '11px', background: '#0d1530', color: '#fff', border: '1px solid #475569', borderRadius: '4px' }}
                            />
                          </div>
                        </label>
                        <label style={{ fontSize: '10.5px', color: 'rgba(255,255,255,0.72)' }}>
                          Recibe (Insumo):
                          <input
                            type="text"
                            value={link.input}
                            onChange={(e) =>
                              updateChainLinkField(link.chainId, link.uac, link.week, link.activity, 'input', e.target.value)
                            }
                            style={{ width: '100%', marginTop: '2px', padding: '3px 5px', fontSize: '11px', background: '#0d1530', color: '#fff', border: '1px solid #475569', borderRadius: '4px' }}
                          />
                        </label>
                        <label style={{ fontSize: '10.5px', color: '#6ee7b7' }}>
                          Entrega (Entregable):
                          <input
                            type="text"
                            value={link.deliverable}
                            onChange={(e) =>
                              updateChainLinkField(link.chainId, link.uac, link.week, link.activity, 'deliverable', e.target.value)
                            }
                            style={{ width: '100%', marginTop: '2px', padding: '3px 5px', fontSize: '11px', background: '#0d1530', color: '#a7f3d0', border: '1px solid #475569', borderRadius: '4px' }}
                          />
                        </label>
                        <label style={{ fontSize: '10.5px', color: 'rgba(255,255,255,0.72)' }}>
                          UAC Receptora (Siguiente):
                          <input
                            type="text"
                            value={link.toUac}
                            onChange={(e) =>
                              updateChainLinkField(link.chainId, link.uac, link.week, link.activity, 'toUac', e.target.value)
                            }
                            style={{ width: '100%', marginTop: '2px', padding: '3px 5px', fontSize: '11px', background: '#0d1530', color: '#fff', border: '1px solid #475569', borderRadius: '4px' }}
                          />
                        </label>
                      </div>
                    ) : (
                      <>
                        <div style={{ color: 'rgba(255,255,255,0.72)' }}>
                          <strong>Recibe:</strong> {link.input || 'Diagnóstico inicial'}{' '}
                          <span style={{ color: 'rgba(255,255,255,0.5)' }}>← {link.fromUac || 'Inicio'}</span>
                        </div>
                        <div style={{ color: '#6ee7b7', marginTop: '3px' }}>
                          <strong>Entrega:</strong> {link.deliverable || link.activity}{' '}
                          <span style={{ color: 'rgba(255,255,255,0.6)' }}>→ {link.toUac || 'Cierre'}</span>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
