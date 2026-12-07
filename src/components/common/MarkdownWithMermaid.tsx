'use client';

/**
 * MarkdownWithMermaid — Fase 11
 * Parsea texto Markdown simple e intercala bloques mermaid como diagramas SVG.
 * El resto del Markdown se renderiza como HTML básico (sin dependencia externa).
 */

import React from 'react';
import dynamic from 'next/dynamic';
import { sanitizeMarkdownToSafeHtml } from '@/lib/security/html-sanitizer';

// Lazy load del componente de diagrama para no bloquear el render inicial
const MermaidDiagram = dynamic(() => import('./MermaidDiagram'), { ssr: false });

interface Props {
  markdown: string;
}

interface Segment {
  type: 'text' | 'mermaid';
  content: string;
}

/** Divide el markdown en segmentos de texto y bloques mermaid */
function parseMarkdownSegments(md: string): Segment[] {
  const segments: Segment[] = [];
  const mermaidRegex = /```mermaid\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = mermaidRegex.exec(md)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', content: md.slice(lastIndex, match.index) });
    }
    segments.push({ type: 'mermaid', content: match[1].trim() });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < md.length) {
    segments.push({ type: 'text', content: md.slice(lastIndex) });
  }

  return segments;
}

/** Convierte Markdown sencillo a HTML escapado de forma segura contra XSS */
function simpleMarkdownToHtml(md: string): string {
  return sanitizeMarkdownToSafeHtml(md);
}

export default function MarkdownWithMermaid({ markdown }: Props) {
  const segments = parseMarkdownSegments(markdown);

  return (
    <div style={{ fontFamily: 'Inter, system-ui, sans-serif', color: 'var(--c-text, #1e293b)', lineHeight: 1.65 }}>
      {segments.map((seg, i) => {
        if (seg.type === 'mermaid') {
          return (
            <div key={i} style={{ margin: '16px 0', padding: '12px', background: '#f0f9ff', border: '1px solid #bae6fd', borderRadius: '10px' }}>
              <p style={{ fontSize: '11px', color: '#0284c7', fontWeight: 600, marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                📊 Diagrama de procedimiento
              </p>
              <MermaidDiagram code={seg.content} />
            </div>
          );
        }

        const html = simpleMarkdownToHtml(seg.content);
        return (
          <div
            key={i}
            dangerouslySetInnerHTML={{
              __html: `<p style="margin:0 0 10px;line-height:1.65;font-size:13.5px;">${html}</p>`,
            }}
          />
        );
      })}
    </div>
  );
}
