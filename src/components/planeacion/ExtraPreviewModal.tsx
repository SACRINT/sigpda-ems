'use client';

import React, { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePlatformName } from '@/components/platform/PlatformNameProvider';

// Fase 11 — Mermaid support para guías de práctica
const MarkdownWithMermaid = dynamic(
  () => import('@/components/common/MarkdownWithMermaid'),
  { ssr: false }
);

import { MaterialFigure } from '@/components/planeacion/MaterialFigure';
import { parseMaterialTokensWithFallback, resolveMaterialTokensForMarkdown, stripMaterialTokens } from '@/lib/materials/material-tokens';
import { autoTokenizeMaterials } from '@/lib/materials/auto-tokenize';
import {
  isEvaluationExtraType,
  isValidPlanningExtraType,
  PLANNING_EXTRA_TYPE_UI_LABELS,
} from '@/lib/planning-extras-types';
import {
  LEVEL4_HEX,
  resolveLevel4FillHex,
  resolveLevel4TextHex,
} from '@/lib/visual-engine/design-tokens';
import {
  escapeHtml,
  extractFirstSvgBlock,
  sanitizeCssColor,
  sanitizeSvgMarkup,
} from '@/lib/security/html-sanitizer';

interface ExtraPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string | null;
  contentText?: string | null;
  type?: string | null;
}

/**
 * Paleta de las cajas H4 (####) — delegada al SSoT `design-tokens` compartido con
 * `pdf-extra-renderer.ts` (PDF) y `docx-helpers.ts` (Word): A apertura, B desarrollo,
 * C transversal, D evaluación, E cierre. El `#` lo añade solo la vista previa HTML.
 */
export function level4Color(title: string): string {
  return `#${resolveLevel4FillHex(title, LEVEL4_HEX.C)}`;
}

export function level4TextColor(title: string): string {
  return `#${resolveLevel4TextHex(title)}`;
}

export function ExtraPreviewModal({
  isOpen,
  onClose,
  title,
  contentText,
  type,
}: ExtraPreviewModalProps) {
  const platformName = usePlatformName();
  const [copied, setCopied] = useState(false);

  const detectedMaterials = parseMaterialTokensWithFallback(contentText || '');
  const uniqueMaterials = Array.from(
    new Map(detectedMaterials.map((m) => [m.slug, m])).values()
  );

  function renderCellContent(cell: string) {
    const tokens = parseMaterialTokensWithFallback(cell);
    if (tokens.length > 0) {
      const cleanCell = resolveMaterialTokensForMarkdown(autoTokenizeMaterials(cell));
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {cleanCell.trim().length > 0 && <div>{renderTextFormatting(cleanCell)}</div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            {tokens.map((tok, idx) => (
              <MaterialFigure key={`${tok.slug}-${idx}`} slug={tok.slug} label={tok.label} width={90} />
            ))}
          </div>
        </div>
      );
    }
    if (cell.includes('/images/materiales/') && cell.endsWith('.png')) {
      const match = cell.match(/\/images\/materiales\/([a-zA-Z0-9-]+)\.png/);
      if (match) {
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <MaterialFigure slug={match[1]} width={90} />
          </div>
        );
      }
    }
    return renderTextFormatting(cell);
  }

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  // Simple Markdown to HTML parser
  function renderMarkdown(markdown?: string | null) {
    if (!markdown) return null;
    const lines = markdown.split('\n');
    const elements: React.ReactNode[] = [];

    let inTable = false;
    let tableHeaders: string[] = [];
    let tableRows: string[][] = [];
    let key = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (line.startsWith('|')) {
        // Skip divider row |---|---|
        if (line.match(/^\|[\s:-|]*$/)) {
          continue;
        }

        const cells = line
          .split('|')
          .slice(1, -1)
          .map((c) => c.trim());

        if (!inTable) {
          inTable = true;
          tableHeaders = cells;
          tableRows = [];
        } else {
          tableRows.push(cells);
        }
      } else {
        if (inTable) {
          elements.push(
            <div
              key={`table-${key++}`}
              style={{
                overflowX: 'auto',
                margin: '16px 0',
                border: '1px solid var(--c-border, rgba(255,255,255,0.12))',
                borderRadius: '8px',
              }}
            >
              <table
                style={{
                  minWidth: '100%',
                  borderCollapse: 'collapse',
                  textAlign: 'left',
                }}
              >
                <thead
                  style={{
                    background: 'var(--c-header-bg, #1e293b)',
                    color: 'var(--c-text, #f8fafc)',
                    borderBottom: '1px solid var(--c-border, rgba(255,255,255,0.12))',
                  }}
                >
                  <tr>
                    {tableHeaders.map((h, idx) => (
                      <th
                        key={idx}
                        style={{
                          padding: '10px 14px',
                          fontSize: '12px',
                          fontWeight: 700,
                          textTransform: 'uppercase',
                          letterSpacing: '0.05em',
                          whiteSpace: 'nowrap',
                          borderRight: idx < tableHeaders.length - 1 ? '1px solid rgba(255,255,255,0.06)' : undefined,
                        }}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody style={{ background: 'var(--c-bg-surface, #0f172a)' }}>
                  {tableRows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      style={{
                        background: rIdx % 2 === 1 ? 'rgba(255,255,255,0.02)' : 'transparent',
                        borderBottom: rIdx < tableRows.length - 1 ? '1px solid rgba(255,255,255,0.06)' : undefined,
                      }}
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          style={{
                            padding: '10px 14px',
                            fontSize: '13px',
                            color: cIdx === 0 && tableHeaders.length === 5 ? 'var(--c-text, #f8fafc)' : 'var(--c-text-2, #cbd5e1)',
                            fontWeight: cIdx === 0 && tableHeaders.length === 5 ? 600 : 'normal',
                            minWidth: cIdx === 0 && tableHeaders.length === 5 ? '190px' : '160px',
                            verticalAlign: 'top',
                            borderRight: cIdx < row.length - 1 ? '1px solid rgba(255,255,255,0.04)' : undefined,
                          }}
                        >
                          {renderCellContent(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
          inTable = false;
        }

        if (line.trim() === '<!-- pagebreak -->' || line.trim() === '[[pagebreak]]') {
          elements.push(
            <hr
              key={`pagebreak-${key++}`}
              style={{
                border: 'none',
                borderTop: '2px dashed rgba(56, 189, 248, 0.45)',
                margin: '28px 0',
              }}
            />
          );
          continue;
        }

        if (line === '') continue;

        // Headers
        if (line.startsWith('#### ')) {
          const rawTitle = line.replace('#### ', '');
          const badgeMatch = rawTitle.match(/^([A-Za-z]\d?)\.\s+/);
          const badge = badgeMatch ? `${badgeMatch[1].toUpperCase()}.` : '';
          const label = badgeMatch ? rawTitle.slice(badgeMatch[0].length).trim() : rawTitle;
          const fill = level4Color(rawTitle);
          const textColor = level4TextColor(rawTitle);
          elements.push(
            <div
              key={key++}
              style={{
                background: fill,
                color: textColor,
                borderRadius: '6px',
                padding: '8px 12px',
                margin: '14px 0 8px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              {badge ? (
                <span
                  style={{
                    background: '#ffffff',
                    color: fill,
                    borderRadius: '999px',
                    padding: '1px 8px',
                    fontSize: '11px',
                    fontWeight: 800,
                    letterSpacing: '0.04em',
                  }}
                >
                  {badge}
                </span>
              ) : null}
              <span style={{ fontSize: '13.5px', fontWeight: 700 }}>
                {renderTextFormatting(label)}
              </span>
            </div>
          );
        } else if (line.startsWith('# ')) {
          elements.push(
            <h1
              key={key++}
              style={{
                fontSize: '20px',
                fontWeight: 800,
                color: 'var(--c-text, #f8fafc)',
                marginTop: '24px',
                marginBottom: '12px',
                borderBottom: '2px solid #E65100',
                paddingBottom: '6px',
              }}
            >
              {renderTextFormatting(line.replace('# ', ''))}
            </h1>
          );
        } else if (line.startsWith('## ')) {
          elements.push(
            <h2
              key={key++}
              style={{
                fontSize: '17px',
                fontWeight: 700,
                color: 'var(--c-accent-bright, #38bdf8)',
                marginTop: '20px',
                marginBottom: '10px',
              }}
            >
              {renderTextFormatting(line.replace('## ', ''))}
            </h2>
          );
        } else if (line.startsWith('### ')) {
          elements.push(
            <h3
              key={key++}
              style={{
                fontSize: '15px',
                fontWeight: 600,
                color: 'var(--c-accent-bright, #38bdf8)',
                marginTop: '16px',
                marginBottom: '8px',
              }}
            >
              {renderTextFormatting(line.replace('### ', ''))}
            </h3>
          );
        } else if (line.startsWith('- ') || line.startsWith('* ') || line.startsWith('• ')) {
          const cleanLine = line.substring(2);
          elements.push(
            <li
              key={key++}
              style={{
                marginLeft: '24px',
                listStyleType: 'disc',
                margin: '4px 0 4px 24px',
                color: 'var(--c-text-2, #cbd5e1)',
                fontSize: '13.5px',
                lineHeight: 1.6,
              }}
            >
              {renderTextFormatting(cleanLine)}
            </li>
          );
        } else if (line.startsWith('<svg') || line.includes('<svg')) {
          const rawSvgBlock = extractFirstSvgBlock(line);
          const safeSvg = rawSvgBlock ? sanitizeSvgMarkup(rawSvgBlock) : '';
          if (safeSvg) {
            elements.push(
              <div
                key={key++}
                style={{
                  maxWidth: '750px',
                  margin: '16px auto',
                  background: '#ffffff',
                  borderRadius: '8px',
                  padding: '16px',
                  textAlign: 'center',
                  boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.2)',
                  overflow: 'hidden',
                }}
                dangerouslySetInnerHTML={{ __html: safeSvg }}
              />
            );
          } else {
            elements.push(
              <p
                key={key++}
                style={{
                  margin: '10px 0',
                  color: 'var(--c-text-2, #cbd5e1)',
                  fontSize: '13.5px',
                  lineHeight: 1.6,
                }}
              >
                {renderTextFormatting(line)}
              </p>
            );
          }
        } else {
          // Paragraph
          elements.push(
            <p
              key={key++}
              style={{
                margin: '10px 0',
                color: 'var(--c-text-2, #cbd5e1)',
                fontSize: '13.5px',
                lineHeight: 1.6,
              }}
            >
              {renderTextFormatting(line)}
            </p>
          );
        }
      }
    }

    if (inTable) {
      elements.push(
        <div
          key={`table-${key++}`}
          style={{
            overflowX: 'auto',
            margin: '16px 0',
            border: '1px solid var(--c-border, rgba(255,255,255,0.12))',
            borderRadius: '8px',
          }}
        >
          <table
            style={{
              minWidth: '100%',
              borderCollapse: 'collapse',
              textAlign: 'left',
            }}
          >
            <thead
              style={{
                background: 'var(--c-header-bg, #1e293b)',
                color: 'var(--c-text, #f8fafc)',
                borderBottom: '1px solid var(--c-border, rgba(255,255,255,0.12))',
              }}
            >
              <tr>
                {tableHeaders.map((h, idx) => (
                  <th
                    key={idx}
                    style={{
                      padding: '10px 14px',
                      fontSize: '12px',
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.05em',
                      whiteSpace: 'nowrap',
                      borderRight: idx < tableHeaders.length - 1 ? '1px solid rgba(255,255,255,0.06)' : undefined,
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody style={{ background: 'var(--c-bg-surface, #0f172a)' }}>
              {tableRows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  style={{
                    background: rIdx % 2 === 1 ? 'rgba(255,255,255,0.02)' : 'transparent',
                    borderBottom: rIdx < tableRows.length - 1 ? '1px solid rgba(255,255,255,0.06)' : undefined,
                  }}
                >
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      style={{
                        padding: '10px 14px',
                        fontSize: '13px',
                        color: 'var(--c-text-2, #cbd5e1)',
                        verticalAlign: 'top',
                        borderRight: cIdx < row.length - 1 ? '1px solid rgba(255,255,255,0.04)' : undefined,
                      }}
                    >
                      {renderCellContent(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    return elements;
  }

  // Parse **bold** and *italic* runs
  function renderTextFormatting(text: string) {
    const boldParts = text.split(/\*\*([\s\S]*?)\*\*/g);
    return boldParts.map((part, bIdx) => {
      const isBold = bIdx % 2 === 1;

      // Handle simple newlines in text
      const cleanText = part.split('\\n').map((t, idx) => (
        <React.Fragment key={idx}>
          {idx > 0 && <br />}
          {t}
        </React.Fragment>
      ));

      if (isBold) {
        return (
          <strong key={bIdx} style={{ fontWeight: 700, color: '#f8fafc' }}>
            {cleanText}
          </strong>
        );
      }
      return <span key={bIdx}>{cleanText}</span>;
    });
  }

  function renderVisualResource(content: string) {
    let svg = '';
    let annotations: Array<{
      text: string;
      svgX: number;
      svgY: number;
      fontSize: number;
      bold?: boolean;
      color?: string;
      align?: 'left' | 'center' | 'end';
    }> = [];
    let missionNumber: number | undefined;
    let missionTitle: string | undefined;
    let subjectName: string | undefined;

    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        svg = parsed.svg || '';
        annotations = parsed.annotations || [];
        missionNumber = parsed.missionNumber;
        missionTitle = parsed.missionTitle;
        subjectName = parsed.subjectName;
      } catch {
        svg = trimmed;
      }
    } else {
      svg = trimmed;
    }

    if (!svg.startsWith('<svg')) {
      return (
        <div style={{ padding: '24px', textAlign: 'center', color: '#f87171' }}>
          <p style={{ margin: 0, fontSize: '15px', fontWeight: 600 }}>⚠️ Formato gráfico no reconocido</p>
        </div>
      );
    }

    // Inyectar anotaciones tipográficas como elementos <text> en el SVG para visualización web nítida
    let enrichedSvg = svg;
    if (annotations.length > 0 && !svg.includes('<text')) {
      const textElements = annotations
        .map((a) => {
          const anchor = a.align === 'center' ? 'middle' : a.align === 'end' ? 'end' : 'start';
          const weight = a.bold ? '700' : '500';
          const color = sanitizeCssColor(a.color, '#1e293b');
          const safeX = Number.isFinite(Number(a.svgX)) ? Number(a.svgX) : 0;
          const safeY = Number.isFinite(Number(a.svgY)) ? Number(a.svgY) : 0;
          const safeFontSize = Number.isFinite(Number(a.fontSize)) ? Math.max(6, Math.min(96, Number(a.fontSize))) : 12;
          const escapedText = escapeHtml(String(a.text ?? ''));
          return `<text x="${safeX}" y="${safeY}" text-anchor="${anchor}" font-size="${safeFontSize}" font-weight="${weight}" fill="${color}" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif">${escapedText}</text>`;
        })
        .join('\n');
      enrichedSvg = svg.replace('</svg>', `${textElements}\n</svg>`);
    }

    const safeEnrichedSvg = sanitizeSvgMarkup(enrichedSvg);
    if (!safeEnrichedSvg) {
      return (
        <div style={{ padding: '24px', textAlign: 'center', color: '#f87171' }}>
          <p style={{ margin: 0, fontSize: '15px', fontWeight: 600 }}>⚠️ Recurso gráfico bloqueado por validación de seguridad</p>
        </div>
      );
    }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', alignItems: 'center', width: '100%' }}>
        {missionTitle && (
          <div style={{ textAlign: 'center', width: '100%' }}>
            <span style={{ fontSize: '11px', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {subjectName ? `${subjectName} · ` : ''}Misión {missionNumber || 1}
            </span>
            <h3 style={{ margin: '4px 0 0 0', fontSize: '18px', fontWeight: 700, color: '#f8fafc' }}>
              {missionTitle}
            </h3>
          </div>
        )}

        {/* Lienzo SVG de Alta Resolución (sanitizado por allowlist) */}
        <div
          style={{
            width: '100%',
            maxWidth: '750px',
            background: '#ffffff',
            borderRadius: '12px',
            padding: '24px 16px',
            boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.4), 0 0 15px rgba(59, 130, 246, 0.1)',
            border: '1px solid rgba(255, 255, 255, 0.15)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            overflow: 'hidden',
          }}
          dangerouslySetInnerHTML={{ __html: safeEnrichedSvg }}
        />

        {/* Pie de figura institucional */}
        <div style={{ textAlign: 'center', maxWidth: '650px' }}>
          <p style={{ margin: 0, fontSize: '12.5px', fontStyle: 'italic', color: '#94a3b8' }}>
            Figura M{missionNumber || 1}.1 — Recurso gráfico vectorial determinístico ($0.00 USD, 0 tokens)
          </p>
          <p style={{ margin: '4px 0 0 0', fontSize: '11.5px', color: '#64748b' }}>
            Renderizado vectorial en alta resolución. Este diagrama se incrusta nativamente en el Libro-Cuaderno de Aprendizaje Activo (PDF y DOCX).
          </p>
        </div>

        {/* Desglose de etiquetas y elementos si existen */}
        {annotations.length > 0 && (
          <div
            style={{
              width: '100%',
              maxWidth: '750px',
              marginTop: '4px',
              padding: '16px',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: '8px',
            }}
          >
            <h4 style={{ margin: '0 0 10px 0', fontSize: '13px', fontWeight: 700, color: '#e2e8f0' }}>
              📌 Elementos y Etiquetas Clave del Diagrama ({annotations.length}):
            </h4>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {annotations.map((ann, idx) => (
                <span
                  key={idx}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '4px 10px',
                    borderRadius: '6px',
                    fontSize: '11px',
                    fontWeight: ann.bold ? 700 : 500,
                    background: 'rgba(56, 189, 248, 0.1)',
                    border: '1px solid rgba(56, 189, 248, 0.25)',
                    color: ann.color || '#38bdf8',
                  }}
                >
                  {ann.text}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  const typeLabel =
    type && isValidPlanningExtraType(type)
      ? PLANNING_EXTRA_TYPE_UI_LABELS[type]
      : type === 'rubric'
      ? 'Rúbrica analítica'
      : type === 'checklist'
      ? 'Lista de cotejo'
      : type === 'material'
      ? 'Material didáctico'
      : type === 'practice_guide'
      ? 'Guía de práctica'
      : type === 'teacher_guide'
      ? 'Solucionario docente'
      : type === 'visual'
      ? 'Recurso Gráfico Vectorial'
      : 'Plan de clase';

  const typeBadgeColor =
    type === 'teacher_guide'
      ? '#1B6B8A' // Teal oficial MCCEMS Puebla
      : type === 'practice_guide'
      ? '#2563eb' // Azul estudiante
      : type === 'visual'
      ? '#7c3aed' // Púrpura vectorial
      : type === 'safety_checklist'
      ? '#b91c1c' // Rojo normativo NOM
      : type && isEvaluationExtraType(type)
      ? '#0e7490' // Teal evaluación formativa/sumativa
      : '#E65100'; // Naranja estándar

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(5, 10, 20, 0.82)',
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
          maxWidth: '920px',
          maxHeight: '88vh',
          background: 'var(--c-card-bg, #0f172a)',
          borderRadius: '16px',
          border: '1px solid rgba(255, 255, 255, 0.15)',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.8), 0 0 30px rgba(59, 130, 246, 0.15)',
          overflow: 'hidden',
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 24px',
            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
            borderBottom: '1px solid rgba(255, 255, 255, 0.12)',
            color: '#fff',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <span
              style={{
                padding: '4px 10px',
                fontSize: '11px',
                fontWeight: 700,
                borderRadius: '6px',
                background: typeBadgeColor,
                color: '#fff',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
                flexShrink: 0,
              }}
            >
              {typeLabel}
            </span>
            <h2
              style={{
                margin: 0,
                fontSize: '16px',
                fontWeight: 700,
                color: '#f8fafc',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {title}
            </h2>
          </div>
          <button
            onClick={onClose}
            style={{
              background: 'rgba(255,255,255,0.08)',
              border: 'none',
              borderRadius: '8px',
              padding: '6px 10px',
              cursor: 'pointer',
              color: '#94a3b8',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'all 0.15s ease',
            }}
            aria-label="Cerrar modal"
            onMouseEnter={(e) => {
              (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.18)';
              (e.currentTarget as HTMLElement).style.color = '#fff';
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.08)';
              (e.currentTarget as HTMLElement).style.color = '#94a3b8';
            }}
          >
            ✕
          </button>
        </div>

        {/* Modal Content */}
        <div
          style={{
            flex: 1,
            padding: '24px',
            overflowY: 'auto',
            background: 'var(--c-bg-base, #070d19)',
          }}
        >
          <div
            style={{
              maxWidth: '820px',
              margin: '0 auto',
              padding: '24px',
              background: 'var(--c-bg-surface, #0f172a)',
              border: '1px solid var(--c-border, rgba(255, 255, 255, 0.08))',
              boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.3)',
              borderRadius: '12px',
              color: 'var(--c-text, #f1f5f9)',
            }}
          >
            {uniqueMaterials.length > 0 && (
              <div
                style={{
                  marginBottom: '20px',
                  padding: '16px',
                  borderRadius: '10px',
                  background: 'rgba(30, 41, 59, 0.6)',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#38bdf8', letterSpacing: '0.04em', textTransform: 'uppercase' }}>
                    🔬 Catálogo de Materiales y Herramientas ({uniqueMaterials.length})
                  </span>
                  <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                    Repositorio Offline {platformName}
                  </span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                  {uniqueMaterials.map((mat) => (
                    <MaterialFigure
                      key={mat.slug}
                      slug={mat.slug}
                      label={mat.label}
                      width={140}
                    />
                  ))}
                </div>
              </div>
            )}

            {!(contentText || '').trim() ? (
              <div style={{ padding: '48px 24px', textAlign: 'center', color: '#94a3b8' }}>
                <p style={{ fontSize: '18px', fontWeight: 600, marginBottom: '8px', color: '#cbd5e1' }}>
                  📄 Sin contenido disponible
                </p>
                <p style={{ fontSize: '13px', color: '#64748b', maxWidth: '420px', margin: '0 auto', lineHeight: 1.5 }}>
                  Este recurso aún no contiene texto generado o está pendiente de sincronización.
                </p>
              </div>
            ) : type === 'visual' || (contentText || '').trim().startsWith('{"svg"') || (contentText || '').trim().startsWith('<svg') ? (
              // Recursos gráficos vectoriales (Visual Engine)
              renderVisualResource(contentText || '')
            ) : type === 'practice_guide' || type === 'teacher_guide' ? (
              // Guías de práctica y solucionarios: renderizado con soporte Mermaid (Fase 11)
              <>
                {type === 'teacher_guide' && (
                  <div
                    style={{
                      marginBottom: '20px',
                      padding: '14px 18px',
                      borderRadius: '10px',
                      background: 'linear-gradient(135deg, rgba(27, 107, 138, 0.22) 0%, rgba(15, 23, 42, 0.6) 100%)',
                      border: '1px solid rgba(27, 107, 138, 0.5)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '14px',
                    }}
                  >
                    <div
                      style={{
                        width: '38px',
                        height: '38px',
                        borderRadius: '8px',
                        background: '#1B6B8A',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        color: '#fff',
                        fontSize: '18px',
                      }}
                      aria-hidden="true"
                    >
                      🔒
                    </div>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '11px', fontWeight: 800, color: '#38bdf8', letterSpacing: '0.05em', textTransform: 'uppercase' }}>
                          DOCUMENTO CONFIDENCIAL · USO EXCLUSIVO DOCENTE
                        </span>
                        <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', background: 'rgba(56, 189, 248, 0.15)', color: '#7dd3fc', fontWeight: 600 }}>
                          NO DISTRIBUIR A ESTUDIANTES
                        </span>
                      </div>
                      <p style={{ margin: '4px 0 0 0', fontSize: '12px', color: '#94a3b8', lineHeight: 1.4 }}>
                        Contiene el solucionario analítico, claves de respuesta esperadas, matrices de error conceptual y pautas de mediación formativa oficial docente.
                      </p>
                    </div>
                  </div>
                )}
                <MarkdownWithMermaid markdown={stripMaterialTokens(contentText || '')} />
              </>
            ) : (
              // Rúbricas, listas de cotejo, planes de clase: parser existente con tablas
              renderMarkdown(type === 'material' ? (contentText || '') : stripMaterialTokens(contentText || ''))
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '12px 24px',
            borderTop: '1px solid rgba(255, 255, 255, 0.1)',
            background: 'var(--c-bg-surface, #0f172a)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {type === 'teacher_guide' && (
              <span style={{ fontSize: '11px', color: '#38bdf8', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span>🔒</span> Pauta de Mediación Oficial Docente
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {contentText && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(contentText);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  } catch {
                    // Fallback
                  }
                }}
                className="btn"
                style={{
                  padding: '8px 14px',
                  fontSize: '12px',
                  fontWeight: 600,
                  color: copied ? '#4ade80' : '#cbd5e1',
                  background: copied ? 'rgba(74, 222, 128, 0.12)' : 'rgba(255, 255, 255, 0.06)',
                  border: `1px solid ${copied ? 'rgba(74, 222, 128, 0.3)' : 'rgba(255, 255, 255, 0.12)'}`,
                  borderRadius: '8px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  transition: 'all 0.15s ease',
                }}
              >
                <span>{copied ? '✓' : '📋'}</span>
                {copied ? 'Copiado al portapapeles' : 'Copiar contenido'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="btn"
              style={{
                padding: '8px 18px',
                fontSize: '13px',
                fontWeight: 600,
                color: '#f8fafc',
                background: 'rgba(255, 255, 255, 0.1)',
                border: '1px solid rgba(255, 255, 255, 0.15)',
                borderRadius: '8px',
                cursor: 'pointer',
              }}
            >
              Cerrar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
