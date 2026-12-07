/**
 * session-micro-instrument-builder.ts — Constructor Determinista ($0 IA) de N Micro-Instrumentos y SSoT Hash
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027 (PR 5.1)
 *
 * Responsabilidades:
 *  1. Anclar los `N = sessionsPerBlock` micro-instrumentos del plan a los `SessionPlan`
 *     reales finalizados tras los 4 redactores (`0` llamadas a Gemini, `< 5 ms`).
 *  2. Generar el documento Markdown imprimible del Compendio de Micro-Instrumentos (`exit_ticket`)
 *     con ficha operativa de 5–10 minutos e indicadores concretos por sesión.
 *  3. Proveer `computeEvaluationExtrasHash` como SSoT criptográfico (SHA-256) para validar
 *     que `planning_extras` coincide 1:1 con `diversifiedPlan.renderedExtrasHash`.
 */

import type { EvaluationExtraType } from '@/lib/planning-extras-types';
import {
  computeEvaluationExtrasHash,
  findPlaceholderToken,
  sha256Utf8,
} from './evaluation-integrity';
import {
  resolveStartSessionFromMissions,
  toLocalProjectPieceSessionNumber,
} from './project-backbone-integrity';
export { computeEvaluationExtrasHash, sha256Utf8 };
import type {
  BlockEvaluationPlan,
  BlockProjectSlice,
  DiversifiedEvaluationInstrumentSpec,
  MissionSection,
  SessionMicroInstrument,
  SessionPlan,
  SessionProjectPiece,
} from '@/types/work-textbook';

export interface EvaluationExtraDocumentDraft {
  specId: string;
  scope: 'block_summative' | 'mission_formative' | 'session_micro_compendium';
  extraType: EvaluationExtraType;
  title: string;
  contentText: string;
  contentHash: string;
  criteriaCount?: number;
}

// Hash helpers re-exportados desde `./evaluation-integrity` (módulo neutral sin ciclos).

function cleanSnippet(raw: string | undefined | null, fallback: string, maxLen = 115): string {
  const normalized = (raw || '').replace(/[\r\n\t|]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return fallback;
  if (normalized.length <= maxLen) return normalized;
  const slice = normalized.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > 30 ? slice.slice(0, lastSpace) : slice).trim();
}

function buildMicroObservableItems(
  micro: SessionMicroInstrument,
  sessionPlan: SessionPlan | undefined,
  mission: MissionSection | undefined,
  projectPiece?: SessionProjectPiece
): string[] {
  if (projectPiece) {
    const entrega = cleanSnippet(projectPiece.productDeliverable, `Pieza de Sesión ${micro.sessionNumber}`, 95);
    const criterio = cleanSnippet(projectPiece.achievementCriterion, 'Criterio observable del proyecto', 95);
    const avance = cleanSnippet(projectPiece.dailyAdvance, 'Avance de construcción de la sesión', 95);
    const aporte = cleanSnippet(
      projectPiece.finalArtifactContribution,
      'Integración al artefacto del bloque',
      95
    );
    const items: string[] = [
      `Ejecuta el avance de proyecto ("${avance}") reutilizando el insumo previo de la cadena.`,
      `Entrega el producto parcial ("${entrega}") verificando el criterio de logro: "${criterio}".`,
      `Documenta cómo esta pieza aporta al entregable del bloque ("${aporte}").`,
    ];
    if (sessionPlan?.objetivo) {
      items.push(
        `Relaciona "${cleanSnippet(sessionPlan.objetivo, 'Meta de sesión', 85)}" con tu avance en el proyecto.`
      );
    }
    const cleaned = items
      .map((item) => item.trim())
      .filter((item) => item.length >= 12 && !findPlaceholderToken(item));
    if (cleaned.length < 3) {
      throw new Error(
        `[MicroInstrumentBuilder] La pieza de proyecto en Sesión ${micro.sessionNumber} no produjo al menos 3 reactivos válidos sin placeholders.`
      );
    }
    return cleaned.slice(0, 5);
  }

  if (!sessionPlan) {
    return micro.observableItems.slice(0, 5);
  }

  const objetivo = cleanSnippet(sessionPlan.objetivo, mission?.sessionTopic || 'Meta de sesión', 95);
  const evidencia = cleanSnippet(
    sessionPlan.productoIntegrador || micro.evidenceTarget,
    `Evidencia de Sesión ${micro.sessionNumber}`,
    95
  );
  const practica = cleanSnippet(
    sessionPlan.practica?.[0]?.enunciado || sessionPlan.aplicacion,
    `Ejercicio práctico de Sesión ${micro.sessionNumber}`,
    95
  );

  const items: string[] = [
    `Explica y aplica el propósito central ("${objetivo}") usando vocabulario disciplinar preciso.`,
    `Resuelve o ejecuta la consigna práctica ("${practica}") respetando procedimiento y criterios de calidad.`,
    `Entrega "${evidencia}" completo, legible y vinculado con el reto formativo de la sesión.`,
  ];

  const baseFallbackItem = micro.observableItems[0]
    ? cleanSnippet(micro.observableItems[0].replace(/^S\d+\.\d+:\s*/i, ''), '', 95)
    : '';
  const aplicacionTexto =
    typeof sessionPlan.aplicacionResuelta === 'string'
      ? sessionPlan.aplicacionResuelta
      : sessionPlan.aplicacionResuelta && typeof sessionPlan.aplicacionResuelta === 'object'
        ? String(
            sessionPlan.aplicacionResuelta.planteamiento ||
              sessionPlan.aplicacionResuelta.resultado ||
              sessionPlan.aplicacion ||
              ''
          )
        : sessionPlan.aplicacion || '';

  if (aplicacionTexto.trim()) {
    items.push(
      `Transfiere lo aprendido en su contexto (${cleanSnippet(aplicacionTexto, 'aplicación situada', 90)}) identificando aciertos o dudas puntuales.`
    );
  } else if (baseFallbackItem) {
    items.push(baseFallbackItem);
  }

  // Asegurar ausencia de placeholders y conservar entre 3 y 5 ítems limpios
  const cleaned = items
    .map((item) => item.trim())
    .filter((item) => item.length >= 12 && !findPlaceholderToken(item));

  if (cleaned.length < 3) {
    throw new Error(
      `[MicroInstrumentBuilder] La Sesión ${micro.sessionNumber} no produjo al menos 3 reactivos observables válidos sin placeholders.`
    );
  }

  return cleaned.slice(0, 5);
}

export interface BuildSessionMicroCompendiumInput {
  plan: BlockEvaluationPlan;
  missions: MissionSection[];
  sessionPlans: SessionPlan[];
  blockName: string;
  uacName: string;
  schoolName?: string;
  /** Slice PR 5.2 opcional: cuando PR 5.1 y PR 5.2 están activos, enlaza 1:1 cada micro-instrumento a su pieza. */
  projectSlice?: BlockProjectSlice | null;
}

export interface BuildSessionMicroCompendiumResult {
  microInstruments: SessionMicroInstrument[];
  compendiumDocument: EvaluationExtraDocumentDraft;
}

/**
 * Construye determinísticamente los `N = sessionsPerBlock` micro-instrumentos anclados a `SessionPlan[]`
 * (y a `BlockProjectSlice` cuando PR 5.2 está activo) y renderiza su documento Markdown (`extraType: 'exit_ticket'`).
 */
export function buildSessionMicroInstrumentsAndCompendium(
  input: BuildSessionMicroCompendiumInput
): BuildSessionMicroCompendiumResult {
  const { plan, missions, sessionPlans, blockName, uacName, schoolName = '', projectSlice } = input;

  if (plan.sessionMicroInstruments.length !== plan.sessionsPerBlock) {
    throw new Error(
      `[MicroInstrumentBuilder] Conteo inconsistente de micro-instrumentos (${plan.sessionMicroInstruments.length} vs ${plan.sessionsPerBlock}).`
    );
  }

  const planBySession = new Map<number, SessionPlan>();
  for (const sp of sessionPlans) {
    if (sp && Number.isInteger(sp.sessionNumber)) {
      planBySession.set(sp.sessionNumber, sp);
    }
  }

  const missionByIndex = new Map<number, MissionSection>();
  for (const m of missions) {
    missionByIndex.set(m.missionIndex, m);
  }

  const pieceBySession = new Map<number, SessionProjectPiece>();
  if (projectSlice) {
    for (const piece of projectSlice.pieces) {
      pieceBySession.set(piece.sessionNumber, piece);
    }
  }
  const microStartSession = projectSlice
    ? resolveStartSessionFromMissions(
        [{ sessionNumbers: plan.sessionMicroInstruments.map((m) => m.sessionNumber) }],
        projectSlice.sessionsPerBlock
      )
    : 1;

  const enrichedMicros: SessionMicroInstrument[] = plan.sessionMicroInstruments.map((micro) => {
    const sp = planBySession.get(micro.sessionNumber);
    const parentMission = missionByIndex.get(micro.missionIndex);
    const localSessionNum = toLocalProjectPieceSessionNumber(micro.sessionNumber, microStartSession);
    const piece = projectSlice ? pieceBySession.get(localSessionNum) : undefined;
    if (projectSlice && !piece) {
      throw new Error(
        `[MicroInstrumentBuilder] Falta pieza PR 5.2 para Sesión ${micro.sessionNumber} en Bloque ${plan.blockIndex}.`
      );
    }
    if (piece?.closingInstrumentId && piece.closingInstrumentId !== micro.instrumentId) {
      throw new Error(
        `[MicroInstrumentBuilder] Desalineación PR 5.1 × PR 5.2 en S${micro.sessionNumber}: closingInstrumentId "${piece.closingInstrumentId}" !== "${micro.instrumentId}".`
      );
    }
    const evidenceTarget = cleanSnippet(
      piece?.productDeliverable || sp?.productoIntegrador || micro.evidenceTarget,
      `Evidencia formativa de Sesión ${micro.sessionNumber}`,
      125
    );
    const estimatedMinutes = Math.max(5, Math.min(10, Math.round(micro.estimatedMinutes || 6)));
    const observableItems = buildMicroObservableItems(micro, sp, parentMission, piece);

    return {
      ...micro,
      estimatedMinutes,
      evidenceTarget,
      observableItems,
    };
  });

  if (enrichedMicros.length !== plan.sessionsPerBlock) {
    throw new Error(
      `[MicroInstrumentBuilder] Se esperaban ${plan.sessionsPerBlock} micro-instrumentos, generados ${enrichedMicros.length}.`
    );
  }

  const blockNum = plan.blockIndex + 1;
  const firstSession = enrichedMicros[0]?.sessionNumber ?? 1;
  const lastSession = enrichedMicros[enrichedMicros.length - 1]?.sessionNumber ?? enrichedMicros.length;
  const title = `Micro-Instrumentos — Evaluación Rápida por Sesión (S${firstSession}–S${lastSession}) · Bloque ${blockNum}`;

  const lines: string[] = [
    `# ${title.toUpperCase()}`,
    `**Asignatura / UAC:** ${uacName}${schoolName ? ` | **Plantel:** ${schoolName}` : ''} | **Bloque:** ${blockName}`,
    `**Cobertura:** ${enrichedMicros.length} de ${plan.sessionsPerBlock} sesiones (${enrichedMicros.reduce((acc, m) => acc + m.estimatedMinutes, 0)} min totales estimados de evaluación ágil).`,
    '',
    '## MAPA CONSOLIDADO DE MICRO-EVALUACIÓN FORMATIVA (5–10 MIN)',
    '',
    '| Sesión | Misión | Fase | Instrumento Rápido | Agente / Momento | Tiempo | Evidencia Esperada |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const micro of enrichedMicros) {
    lines.push(
      `| Sesión ${micro.sessionNumber} | Misión ${micro.missionIndex} | ${micro.phase} | ${micro.instrumentName} | ${micro.agent} (${micro.moment}) | ${micro.estimatedMinutes} min | ${micro.evidenceTarget} |`
    );
  }

  lines.push('', '---', '', '## FICHAS OPERATIVAS DE VERIFICACIÓN POR SESIÓN', '');

  for (const micro of enrichedMicros) {
    lines.push(
      `### Sesión ${micro.sessionNumber} · ${micro.instrumentName} (${micro.estimatedMinutes} min)`,
      `- **Misión:** Misión ${micro.missionIndex} (${micro.phase}) | **Agente:** ${micro.agent} | **Momento:** ${micro.moment}`,
      `- **Evidencia observable:** ${micro.evidenceTarget}`,
      '',
      '| # | Indicador Observable de Cierre Rápido | Logrado (Sí / En Proceso / Refuerzo) | Retroalimentación Breve |',
      '|---|---|---|---|'
    );
    micro.observableItems.forEach((item, idx) => {
      lines.push(`| ${idx + 1} | ${item} | [ ] Sí  [ ] En proceso  [ ] Refuerzo | |`);
    });
    lines.push('');
  }

  const markdown = lines.join('\n').trim();
  const placeholderFound = findPlaceholderToken(markdown);
  if (placeholderFound) {
    throw new Error(
      `[MicroInstrumentBuilder] Se detectó marcador inválido (${placeholderFound}) en el compendio de micro-instrumentos.`
    );
  }

  const compendiumDocument: EvaluationExtraDocumentDraft = {
    specId: `block-${plan.blockIndex}-micro-compendium`,
    scope: 'session_micro_compendium',
    extraType: 'exit_ticket',
    title,
    contentText: markdown,
    contentHash: sha256Utf8(markdown),
    criteriaCount: enrichedMicros.length,
  };

  return {
    microInstruments: enrichedMicros,
    compendiumDocument,
  };
}

/**
 * Ordena canónicamente las specs de un plan para persistencia en `planning_extras`:
 * 1. Sumativo de bloque -> 2. Misiones (en orden ascendente) -> 3. Compendio de micro-instrumentos.
 */
export function listOrderedEvaluationSpecs(
  plan: BlockEvaluationPlan
): DiversifiedEvaluationInstrumentSpec[] {
  const orderedMissions = [...plan.missionInstruments].sort(
    (a, b) => (a.missionIndex ?? 0) - (b.missionIndex ?? 0)
  );
  return [plan.blockSummative, ...orderedMissions];
}
