'use client';

import React, { useMemo, useState } from 'react';
import {
  analyzePaecTransversalChains,
  parsePaecWeekNumber,
} from '@/lib/paec/transversality-and-coverage';
import type { PlanOperativoRow } from '@/types/paec';

interface Props {
  rows: PlanOperativoRow[];
  scope: 'A' | 'B';
  defaultExpanded?: boolean;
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

export function PaecTransversalChainsPanel({ rows, scope, defaultExpanded = false }: Props) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const audit = useMemo(
    () => analyzePaecTransversalChains(scope === 'A' ? { planA: rows } : { planB: rows }),
    [rows, scope]
  );

  if (!audit.hasStructuredFields || audit.chains.length === 0) {
    return null;
  }

  return (
    <div
      style={{
        background: 'rgba(14,165,233,0.08)',
        border: '1px solid rgba(56,189,248,0.28)',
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
        <span style={{ fontSize: '12px', color: '#93c5fd', fontWeight: 600 }}>
          {expanded ? '▲ Ocultar flujo' : '▼ Ver cadenas'}
        </span>
      </div>

      {expanded && (
        <div style={{ padding: '0 16px 16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {audit.chains.map((chain) => (
            <div
              key={chain.chainId}
              style={{
                background: 'rgba(9,13,26,0.65)',
                border: `1px solid ${chain.isBroken ? 'rgba(239,68,68,0.4)' : 'rgba(16,185,129,0.35)'}`,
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
                  {chain.isBroken ? 'Requiere ajuste' : 'Cadena continua válida'}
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
                    <div style={{ color: 'rgba(255,255,255,0.72)' }}>
                      <strong>Recibe:</strong> {link.input || 'Diagnóstico inicial'}{' '}
                      <span style={{ color: 'rgba(255,255,255,0.5)' }}>← {link.fromUac || 'Inicio'}</span>
                    </div>
                    <div style={{ color: '#6ee7b7', marginTop: '3px' }}>
                      <strong>Entrega:</strong> {link.deliverable || link.activity}{' '}
                      <span style={{ color: 'rgba(255,255,255,0.6)' }}>→ {link.toUac || 'Cierre'}</span>
                    </div>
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
