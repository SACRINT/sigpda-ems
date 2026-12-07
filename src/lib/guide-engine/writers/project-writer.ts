/**
 * Real Project / Artifact Mission Writer
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Redacta la misión de desarrollo del Producto / Proyecto Integrador:
 * - Nombre motivador y situado del proyecto.
 * - Descripción del producto o evidencia útil para la vida diaria, la comunidad o el perfil formativo.
 * - Fases de desarrollo sesión por sesión con entregables verificables.
 * - Criterios de aceptación técnica y calidad.
 * - Espacios de trabajo para diagramación, bitácora y portafolio de evidencias.
 */

import { generateWithRotation } from '@/lib/ai-provider';
import { robustJsonParse } from '@/lib/ai-response-parser';
import type { MissionSection, ProjectSection, WorkbookElement } from '@/types/work-textbook';
import {
  type WriterInput,
  type WriterOutput,
  type FallbackPlanContext,
  evaluateQuality,
  completeSessionPlans,
  resolveRemainingBudgetMs,
} from './writer-contract';
import {
  generateMissingSessionPlans,
  getPresentSessionNumbers,
  mergeSessionPlans,
} from './session-plan-completion';
import { buildPlanningAlignmentPrompt } from './planning-alignment-prompt';
import { formatRequiredTermsDirective } from '../planning-content-alignment';
import { assertNoGenericContent } from '../quality/no-generic-content';
import { runScheduled } from '../writer-scheduler';
import {
  generateShardedSessionPlans,
  applySurgicalSessionRepair,
  sessionPlanWordTarget,
  type SessionShardContext,
} from './session-shard';
import { logger } from '@/lib/logger';
import { countSessionPlanWords } from '../content-budget';
import {
  buildMaterialSlugIndex,
  getMaterialCategoriesForContext,
  MATERIAL_INDEX_MAX_CHARS,
} from '@/lib/materials/slug-index';
import { autoTokenizeMaterials } from '@/lib/materials/auto-tokenize';
import { getDisciplinaryAdapter } from '@/lib/prompts/disciplinary-adapters';
import {
  buildCanonicalSessionPlanInstructions,
  buildCanonicalSessionPlanJsonExample,
  buildProjectBackboneWriterDirective,
} from './session-prompt-contract';
import {
  resolveCheckpoint,
  resolveConceptZero,
  resolveGuidedPractice,
  resolvePhenomenonHook,
} from './mission-narrative';

export async function generateProjectMission(input: WriterInput): Promise<WriterOutput> {
  const projectMission = input.missions.find((m) => m.missionType === 'project') || input.missions[input.missions.length - 2] || input.missions[0];
  const coveredSessions = projectMission
    ? projectMission.sessionNumbers
    : [Math.max(1, input.sessions.length - 3), Math.max(2, input.sessions.length - 2)];
  const missionTitle = projectMission ? projectMission.title : `Misión 3: Proyecto Integrador`;
  const discipline = getDisciplinaryAdapter(
    input.uacName,
    input.component,
    input.curriculumName || input.careerOrProgramName
  );
  const equipmentHint = discipline.allowedPhysicalEquipment.slice(0, 4).join(', ') || 'recursos pertinentes de la disciplina';
  const fallbackContext: FallbackPlanContext = {
    uacName: input.uacName,
    blockName: input.blockName,
    sessionTopic: projectMission?.sessionTopic || 'Proyecto integrador',
    sessionFocus: projectMission?.focus || 'Desarrollo del producto e integración socioproductiva',
    paecContext: input.paecContext,
    subsystem: input.subsystem,
    component: input.component,
    curriculumName: input.curriculumName,
    careerOrProgramName: input.careerOrProgramName,
  };

  const sessionCount = Math.max(1, coveredSessions.length);
  const targetWordsPerPlan = sessionPlanWordTarget(input.targetWords.ideal, sessionCount);
  const shardCtx: SessionShardContext = {
    input,
    missionType: 'project',
    missionTitle,
    coveredSessions,
    disciplineName: discipline.displayName,
    fallbackContext,
    targetWordsPerPlan,
    requiredTerms: input.requiredTerms,
  };

  if (input.previousOutput && (input.surgicalSessionTerms || input.surgicalSessionDirectives)) {
    return applySurgicalSessionRepair(
      shardCtx,
      input.previousOutput,
      input.surgicalSessionTerms ?? new Map(),
      input.surgicalSessionDirectives
    );
  }

  const requiredTermsChunk = formatRequiredTermsDirective(input.requiredTerms ?? []);
  const planningAlignmentChunk = buildPlanningAlignmentPrompt(
    input.planningActivities,
    'project',
    input.uacName,
    input.component,
    input.curriculumName,
    input.careerOrProgramName
  ) +
  (requiredTermsChunk ? `\n${requiredTermsChunk}\n` : '') +
  (input.alignmentDirective ? ` 
ALINEACION DURA — TERMINOS OBLIGATORIOS DE LA PLANEACION (reproduce su redaccion original en tu seccion): ` + input.alignmentDirective + ` 
 ` : '');

  const canonicalSessionContract = buildCanonicalSessionPlanInstructions(discipline, 'project', {
    firstSession: coveredSessions[0],
  });
  const canonicalSessionJson = buildCanonicalSessionPlanJsonExample(
    discipline,
    coveredSessions[0]
  );
  const shardingEnabled = Boolean(input.scheduler);
  const canonicalSessionBlocks = shardingEnabled
  ? ''
  : [
      '',
      'ESTRUCTURA OBLIGATORIA DE LA PROPIEDAD "sessionPlans" DENTRO DEL MISMO OBJETO JSON ANTERIOR:',
      canonicalSessionContract,
      '',
      'EJEMPLO DE REFERENCIA PARA "sessionPlans" (intégralo dentro del mismo JSON raíz de salida):',
      canonicalSessionJson,
      '',
      'PRECEDENCIA: este Contrato Canónico V3 sustituye cualquier cuota o ejemplo de sessionPlans indicado antes.',
    ].join('\n');

  const registrationLogDirective =
    discipline.requiresNormativeStandards || discipline.requiresLabSafety
      ? 'registrationFormat estructurado con campos de sesión, parámetros verificados, incidencias, acciones correctivas y validación del equipo.'
      : 'registrationFormat estructurado con campos de sesión, avance realizado, fuentes o evidencias consultadas, hallazgos/ajustes y retroalimentación entre pares.';
  const phaseOneTitleExample = discipline.requiresNormativeStandards
    ? 'Fase 1: Diagnóstico técnico y diseño preliminar'
    : 'Fase 1: Diagnóstico del caso y planeación preliminar';
  const requiredMaterialExample = discipline.requiresNormativeStandards
    ? 'Insumo o herramienta específica de la UAC con especificación técnica'
    : 'Recurso, fuente documental o insumo específico de la UAC';
  const projectSpecsJson = JSON.stringify(discipline.projectSpecsExample);
  const backboneDirective = buildProjectBackboneWriterDirective(
    input.blockProjectBackbone,
    coveredSessions,
    { enforceExactArtifactName: true }
  );

  const systemInstruction = `Eres AUTOR DE LIBRO DE TEXTO y especialista en diseño de proyectos formativos para Educación Media Superior (MCCEMS) en ${discipline.displayName}.
Tu tarea es redactar la misión cumbre del bloque: el desarrollo de un producto, proyecto o evidencia integradora para la UAC: "${input.uacName}" (${input.subsystem.toUpperCase()}), dentro de ${discipline.displayName}.
${planningAlignmentChunk}${backboneDirective}

DIRECTIVAS DEL PROYECTO Y METAS FORMATIVAS:
1. Producto o proyecto real: resultado auténtico y útil para la vida diaria, la comunidad o el perfil formativo (no un mero resumen). Usa como referencia recursos propios de la disciplina: ${equipmentHint}.
2. Utilidad Comunitaria (300 a 500 palabras): Vinculación profunda con la problemática PAEC: "${input.paecContext}", justificando beneficiarios e impacto.
3. Objetivos y Materiales: 3 a 5 learningObjectives de orden superior y lista detallada de requiredMaterials con especificaciones pertinentes. Cada requiredMaterials que corresponda a un instrumento/herramienta/insumo del INDICE DE MATERIALES debe escribirse como token normativo [[material:slug]] o [[material:slug|etiqueta con especificación]] usando SOLO slugs de ese índice (prohibido inventar slugs o URLs); los materiales fuera del índice van en texto plano.
4. Fases y Pasos (400 a 600 palabras en total): 6 a 8 executionSteps secuenciales y 3 a 5 phases con entregables verificables e instrucciones detalladas.
5. Criterios de Entrega y Aceptación: ${discipline.projectAcceptanceDirective}.
6. Bitácora de Registro: ${registrationLogDirective}
7. Rúbrica y Desafío Autónomo: Rúbrica en 4 niveles NEM (Excelente 10-9, Bueno 8-7, Suficiente 6-5, Insuficiente 4-1) y reto autónomo (You Do - 200-350 palabras).

Devuelve EXCLUSIVAMENTE un objeto JSON válido con este formato:
{
  "phenomenonHook": {
    "story": "Narración del fenómeno cotidiano situado en la comunidad...",
    "detonatingQuestion": "Pregunta detonadora que abre el proyecto..."
  },
  "conceptZero": {
    "physicalAnalogy": "Analogía intuitiva y disciplinar (80-140 palabras)...",
    "coreExplanation": "Explicación conceptual rigurosa con ejemplo resuelto paso a paso y evidencias concretas..."
  },
  "guidedPractice": "Práctica guiada con caso real, evidencias concretas y pistas...",
  "formativeCheckpoint": {
    "question": "Pregunta de verificación del avance del proyecto...",
    "criteriaChecklist": ["Explica el avance con tus palabras", "Revisa el entregable con los criterios de aceptación"]
  },
  "artifactName": "Nombre motivador y descriptivo del producto o proyecto...",
  "communityUtility": "Descripción extensa de utilidad comunitaria e impacto...",
  "learningObjectives": [
    "Diseñar la propuesta o producto de la disciplina...",
    "Desarrollar y verificar la evidencia o producto...",
    "Evaluar el impacto comunitario en el entorno PAEC..."
  ],
  "requiredMaterials": [
    "${requiredMaterialExample}",
    "Material de registro y documentación del proyecto"
  ],
  "executionSteps": [
    "1. Planificación y acopio...",
    "2. Diseño o estructuración...",
    "3. Desarrollo o producción...",
    "4. Revisión y comprobación...",
    "5. Integración comunitaria...",
    "6. Documentación final..."
  ],
  "deliveryCriteria": [
    "Producto o evidencia terminado y revisado",
    "Memoria o reporte con esquemas o registros",
    "Bitácora o registro con seguimiento por fase",
    "Presentación ante el grupo"
  ],
  "registrationFormat": "${discipline.projectLogTemplate}",
  "phases": [
    {
      "phaseNum": 1,
      "title": "${phaseOneTitleExample}",
      "allocatedHours": 2,
      "deliverables": ["Lista de insumos o fuentes", "Esquema inicial"],
      "instructions": "Instrucciones detalladas paso a paso..."
    }
  ],
  "technicalSpecs": ${projectSpecsJson},
  "acceptanceCriteria": [
    "El producto o evidencia cumple su propósito formativo y comunitario",
    "Cumple con los criterios de calidad y pertinencia de la disciplina"
  ],
  "autonomousChallenge": "Instrucción y desafío autónomo (Tú Haces) de 200-350 palabras para aplicación situada...",
  "rubricSummary": [
    {
      "criterion": "Calidad y Pertinencia del Producto o Evidencia",
      "excellent": "Cumple al 100% los criterios de aceptación.",
      "good": "Cumple los criterios principales con detalles menores.",
      "sufficient": "Cumple de forma básica con asistencia docente.",
      "insufficient": "No cumple las especificaciones mínimas."
    }
  ]${shardingEnabled ? '' : `,\n  "sessionPlans": [ /* EXACTAMENTE ${sessionCount} planes completos (sesiones ${coveredSessions.join(', ')}) según Contrato Canónico V3 */ ]`}
}

INDICE DE MATERIALES AUTORIZADOS (usa SOLO estos slugs en los tokens [[material:slug]] de requiredMaterials; lo que no esté aquí, en texto plano):
${buildMaterialSlugIndex(getMaterialCategoriesForContext(input.uacName, input.subsystem), MATERIAL_INDEX_MAX_CHARS - 300)}

${canonicalSessionBlocks}
`;

  const totalPlansTarget = sessionCount * targetWordsPerPlan;
  const remainingNarrativeTarget = Math.max(300, input.targetWords.ideal - totalPlansTarget);

  const utilityTarget = Math.round(remainingNarrativeTarget * 0.30);
  const phasesTarget = Math.round(remainingNarrativeTarget * 0.45);
  const challengeTarget = Math.round(remainingNarrativeTarget * 0.10);
  const rubricTarget = Math.round(remainingNarrativeTarget * 0.15);

  const prompt = `UAC: ${input.uacName}
Subsistema: ${input.subsystem.toUpperCase()}
Misión: ${missionTitle}
Sesiones asignadas: Sesiones ${coveredSessions.join(', ')} (${sessionCount} sesiones)
Problemática PAEC: ${input.paecContext}
Presupuesto total para esta misión: mínimo ${input.targetWords.min} palabras (ideal ~${input.targetWords.ideal} palabras).

DISTRIBUCIÓN CALIBRADA DE PALABRAS:
- sessionPlans (${sessionCount} sesiones): OBLIGATORIO redactar las ${sessionCount} sesiones completas (${coveredSessions.join(', ')}), con ~${targetWordsPerPlan} palabras por sesión (total planes: ~${totalPlansTarget} palabras). Respeta íntegramente la estructura y profundidad del Contrato Canónico V3; no comprimas campos ni omitas aplicacionResuelta, la solución de las prácticas, el ejemplo resuelto ni sintesisVisual.
- communityUtility: ~${utilityTarget} palabras (descripción e impacto comunitario PAEC)
- phases: ~${phasesTarget} palabras (instrucciones detalladas y operativas por fases de desarrollo)
- autonomousChallenge: ~${challengeTarget} palabras (validación autónoma de campo)
- rubricSummary: ~${rubricTarget} palabras (criterios y descriptores analíticos)

Esta sección narrativa debe sumar aproximadamente ${remainingNarrativeTarget} palabras; los planes de sesión respetan la estructura y profundidad del Contrato Canónico V3 para alcanzar el presupuesto total de ~${input.targetWords.ideal} palabras.
Incluye explicaciones detalladas, ejemplos múltiples, pasos numerados extensos y espacios para que el estudiante trabaje.

Redacta la Misión del Proyecto, el Desarrollo del Producto o Evidencia Y las ${sessionCount} sesiones completas (${coveredSessions.join(', ')}) con máxima extensión y profundidad sin abreviar:`;

  const useSharding = Boolean(input.scheduler);
  const narrativeMaxTokens = useSharding ? 8192 : 16384;
  const narrativeTimeoutMs = useSharding ? 75000 : 85000;
  const effectiveSystemInstruction = systemInstruction;
  const basePrompt = useSharding
    ? prompt.replace(/- sessionPlans[^\n]*\n/, '')
    : prompt;
  const effectivePrompt = input.institutionalContext
    ? `${input.institutionalContext}\n\n${basePrompt}`
    : basePrompt;

  try {
    let attempt: 1 | 2 = 1;
    const remainingBudgetMs = resolveRemainingBudgetMs(input.budgetDeadlineMs);
    const shardedPromise = useSharding ? generateShardedSessionPlans(shardCtx) : null;
    shardedPromise?.catch(() => undefined);
    const hasCachedNarrative = Boolean(useSharding && input.cachedNarrativeRaw);
    const rawResponse = hasCachedNarrative
      ? input.cachedNarrativeRaw!
      : await runScheduled(input.scheduler, 'project:narrative', () =>
          generateWithRotation(
            effectiveSystemInstruction,
            effectivePrompt,
            input.planning.teacherId,
            false,
            {
              jsonMode: true,
              maxTokens: narrativeMaxTokens,
              timeoutMs: narrativeTimeoutMs,
              remainingBudgetMs,
              signal: input.signal,
            }
          )
        );
    let parsed = robustJsonParse(rawResponse);

    // Validación de extensión mínima + cobertura total de sesiones + fases válidas (Fase A / PR 4.7.1)
    type ValidatedPhase = {
      phaseNum: number;
      title: string;
      allocatedHours: number;
      deliverables: string[];
      instructions: string;
    };
    const validateRawProjectPhases = (
      rawPhases: unknown
    ): { ok: boolean; issues: string[]; phases: ValidatedPhase[] } => {
      if (!Array.isArray(rawPhases) || rawPhases.length === 0) {
        return {
          ok: false,
          issues: ['phases ausente o vacío (se requiere al menos 1 fase con title e instructions)'],
          phases: [],
        };
      }
      const issues: string[] = [];
      const validated: ValidatedPhase[] = [];
      for (let i = 0; i < rawPhases.length; i++) {
        const raw = rawPhases[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          issues.push(`Fase #${i + 1}: objeto de fase inválido`);
          continue;
        }
        const p = raw as Record<string, unknown>;
        const title = typeof p.title === 'string' ? p.title.trim() : '';
        const instructions = typeof p.instructions === 'string' ? p.instructions.trim() : '';
        const deliverables = Array.isArray(p.deliverables)
          ? (p.deliverables as unknown[])
              .filter((d): d is string => typeof d === 'string' && d.trim().length >= 2)
              .map((d) => d.trim())
          : [];
        const label = title.length >= 2 ? `"${title}"` : `Fase #${i + 1}`;
        if (title.length < 2) {
          issues.push(`${label}: title ausente o menor a 2 caracteres`);
        }
        if (instructions.length < 3) {
          issues.push(`${label}: instructions ausente o menor a 3 caracteres`);
        }
        if (deliverables.length === 0) {
          issues.push(`${label}: deliverables ausente o vacío (se requiere al menos 1 entregable real)`);
        }
        if (title.length >= 2 && instructions.length >= 3 && deliverables.length > 0) {
          validated.push({
            phaseNum:
              typeof p.phaseNum === 'number' && Number.isFinite(p.phaseNum) && p.phaseNum > 0
                ? p.phaseNum
                : i + 1,
            title,
            allocatedHours:
              typeof p.allocatedHours === 'number' &&
              Number.isFinite(p.allocatedHours) &&
              p.allocatedHours > 0
                ? p.allocatedHours
                : 2,
            deliverables,
            instructions,
          });
        }
      }
      return { ok: issues.length === 0 && validated.length > 0, issues, phases: validated };
    };

    const objCount = Array.isArray(parsed.learningObjectives) ? parsed.learningObjectives.length : 0;
    const planCount = Array.isArray(parsed.sessionPlans) ? parsed.sessionPlans.length : 0;
    const missingPlans = !useSharding && planCount < coveredSessions.length;
    const initialPhasesCheck = validateRawProjectPhases(parsed.phases);
    if (!hasCachedNarrative && (objCount < 3 || missingPlans || !initialPhasesCheck.ok)) {
      attempt = 2;
      logger.warn(
        `[ProjectWriter] learningObjectives=${objCount} (<3: ${objCount < 3}), sessionPlans=${planCount}/${coveredSessions.length} o phases inválidas (${initialPhasesCheck.issues.join('; ') || 'ok'}). Reintentando con instrucción estricta...`
      );
      let retryObjCount = objCount;
      let retryPlanCount = planCount;
      let retryPhasesCheck = initialPhasesCheck;
      for (let retry = 0; retry < 2; retry++) {
        if (input.signal?.aborted) break;
        const strictDirectives: string[] = [];
        if (retryObjCount < 3) {
          strictDirectives.push(
            `Tu respuesta anterior tuvo menos de 3 objetivos en 'learningObjectives'. Genera OBLIGATORIAMENTE al menos 3 a 5 'learningObjectives' exhaustivos, orientados al logro de competencias integrales y vinculados al problema comunitario PAEC.`
          );
        }
        if (!retryPhasesCheck.ok) {
          strictDirectives.push(
            `Tu respuesta anterior tuvo fases inválidas en 'phases' (${retryPhasesCheck.issues.join('; ')}). Genera OBLIGATORIAMENTE un arreglo no vacío 'phases' donde CADA fase incluya 'title' (≥2 caracteres), 'instructions' específicas y reales (≥3 caracteres) y al menos un entregable real en 'deliverables' (sin rellenos genéricos).`
          );
        }
        if (!useSharding && retryPlanCount < coveredSessions.length) {
          strictDirectives.push(
            `Tu respuesta anterior solo incluyó ${retryPlanCount} de ${coveredSessions.length} planes en 'sessionPlans'. Genera OBLIGATORIAMENTE UN plan por cada sesión asignada (${coveredSessions.join(', ')}), es decir EXACTAMENTE ${coveredSessions.length} objetos en 'sessionPlans', cada uno con su "sessionNumber" correcto y contenido real de estudiante (voz en tú). No omitas ninguna sesión.`
          );
        }
        try {
          const retryPrompt = `${effectivePrompt}\n\n[REQUISITO CRÍTICO - REINTENTO OBLIGATORIO]: ${strictDirectives.join(' ')}`;
          const retryResponse = await runScheduled(input.scheduler, `project:narrative-retry#${retry + 1}`, () =>
            generateWithRotation(
              effectiveSystemInstruction,
              retryPrompt,
              input.planning.teacherId,
              false,
              {
                jsonMode: true,
                maxTokens: narrativeMaxTokens,
                timeoutMs: narrativeTimeoutMs,
                remainingBudgetMs: resolveRemainingBudgetMs(input.budgetDeadlineMs),
                signal: input.signal,
              }
            )
          );
          const retryParsed = robustJsonParse(retryResponse);
          const nextObjCount = Array.isArray(retryParsed.learningObjectives)
            ? retryParsed.learningObjectives.length
            : 0;
          const nextPlanCount = Array.isArray(retryParsed.sessionPlans)
            ? retryParsed.sessionPlans.length
            : 0;
          const nextPhasesCheck = validateRawProjectPhases(retryParsed.phases);
          if (nextPhasesCheck.ok) {
            parsed = { ...parsed, phases: retryParsed.phases };
          }
          if (objCount < 3 && nextObjCount >= 3) {
            parsed = { ...parsed, learningObjectives: retryParsed.learningObjectives };
          }
          if (!useSharding && nextPlanCount >= coveredSessions.length) {
            parsed = { ...parsed, sessionPlans: retryParsed.sessionPlans };
          }
          const mergedObjCount = Array.isArray(parsed.learningObjectives)
            ? parsed.learningObjectives.length
            : 0;
          const mergedPlanCount = Array.isArray(parsed.sessionPlans)
            ? parsed.sessionPlans.length
            : 0;
          const mergedPhasesCheck = validateRawProjectPhases(parsed.phases);
          if (
            mergedObjCount >= 3 &&
            mergedPhasesCheck.ok &&
            (useSharding || mergedPlanCount >= coveredSessions.length)
          ) {
            break;
          }
          retryObjCount = mergedObjCount;
          retryPlanCount = mergedPlanCount;
          retryPhasesCheck = mergedPhasesCheck;
          logger.warn(
            `[ProjectWriter] Reintento ${retry + 1} incompleto: sessionPlans=${mergedPlanCount}/${coveredSessions.length}, phasesOk=${mergedPhasesCheck.ok}.`
          );
        } catch (retryErr) {
          logger.warn('[ProjectWriter] Error en reintento, preservando primera respuesta:', { error: String(retryErr) });
        }
      }
    }

    // Fail-closed (PR 4.7.1): jamás fabricar títulos ni instrucciones genéricas ni persistir
    // un checkpoint narrativo con `phases` ausentes, vacías o incompletas.
    const finalPhasesCheck = validateRawProjectPhases(parsed.phases);
    if (!finalPhasesCheck.ok) {
      throw new Error(
        `[BlockIntegrity][ProjectWriter] Fases de proyecto inválidas para "${input.uacName}": ${finalPhasesCheck.issues.join('; ')}. No se fabrican títulos ni instrucciones genéricas.`
      );
    }

    if (useSharding && !hasCachedNarrative && input.onPartialNarrative) {
      try {
        await input.onPartialNarrative(JSON.stringify(parsed));
      } catch {
        /* checkpoint incremental best-effort */
      }
    }

    const phases = finalPhasesCheck.phases;

    const projectSection: ProjectSection = {
      artifactName: parsed.artifactName || `Producto Integrador: ${input.uacName}`,
      communityUtility: parsed.communityUtility || `Mejora orientada a ${input.paecContext}`,
      learningObjectives: Array.isArray(parsed.learningObjectives) && parsed.learningObjectives.length > 0
        ? parsed.learningObjectives
        : [
            `Diseñar e implementar una solución integral de ${input.uacName} para mitigar ${input.paecContext}.`,
            `Aplicar procedimientos y criterios de calidad propios de ${discipline.displayName} en el desarrollo del producto.`,
            'Evaluar la efectividad del producto o evidencia mediante criterios y registro de avances.',
          ],
      requiredMaterials: Array.isArray(parsed.requiredMaterials) && parsed.requiredMaterials.length > 0
        ? parsed.requiredMaterials.map((m: unknown) => (typeof m === 'string' ? autoTokenizeMaterials(m) : m))
        : [
            `Insumos o recursos específicos de ${input.uacName} según la fase de planeación.`,
            `Herramientas o materiales pertinentes: ${equipmentHint}.`,
            'Cuaderno, portafolio o bitácora de registro para control de avances.',
          ],
      executionSteps: Array.isArray(parsed.executionSteps) && parsed.executionSteps.length > 0
        ? parsed.executionSteps
        : [
            '1. Diagnóstico y definición de alcances con el equipo de trabajo.',
            '2. Diseño de la propuesta y especificación de criterios.',
            '3. Desarrollo, producción o configuración del producto o evidencia.',
            '4. Revisión y pruebas de acuerdo con los criterios de la disciplina.',
            '5. Despliegue situado para evaluación de impacto en el entorno escolar/comunitario.',
            '6. Elaboración de memoria o reporte y entrega final ante el grupo.',
          ],
      deliveryCriteria: Array.isArray(parsed.deliveryCriteria) && parsed.deliveryCriteria.length > 0
        ? parsed.deliveryCriteria
        : [
            'Producto o evidencia terminado y verificado.',
            'Memoria o reporte con registros y criterios de calidad.',
            'Bitácora o registro con seguimiento firmado de cada fase.',
          ],
      registrationFormat: typeof parsed.registrationFormat === 'string' && parsed.registrationFormat.trim().length > 20
        ? parsed.registrationFormat.trim()
        : discipline.projectLogTemplate.replace(/\\n/g, '\n'),
      phases,
      technicalSpecs: parsed.technicalSpecs || [...discipline.projectSpecsExample],
      acceptanceCriteria: parsed.acceptanceCriteria || ['El producto o evidencia cumple los criterios de calidad de la disciplina'],
    };

    const autonomousChallenge = typeof parsed.autonomousChallenge === 'string' && parsed.autonomousChallenge.trim().length > 30
      ? parsed.autonomousChallenge.trim()
      : `Desafío autónomo individual (Tú Haces): Realiza de manera independiente la revisión de calidad de tu producto o evidencia aplicando la lista de verificación y el registro de avances. Contrasta los resultados obtenidos con los criterios de aceptación y documenta cualquier ajuste necesario para maximizar su impacto en ${input.paecContext}.`;

    const workbookElements: WorkbookElement[] = [
      {
        id: 'wb-project-diagram',
        type: 'drawing_box',
        title: 'Diagrama o esquema del producto o proyecto',
        instruction: 'Dibuja el diagrama, esquema o representación de tu propuesta:',
        config: { heightPx: 160 },
      },
      {
        id: 'wb-project-checklist',
        type: 'checkbox_list',
        title: 'Lista de verificación de criterios de aceptación',
        instruction: 'Verifica junto con tu docente el cumplimiento de cada criterio antes de la entrega:',
        config: {
          checkboxes: projectSection.acceptanceCriteria.length > 0
            ? projectSection.acceptanceCriteria
            : ['Cumple con los criterios establecidos', 'Responde a la problemática planteada', 'Documentado en la bitácora'],
        },
      },
      {
        id: 'wb-project-notes',
        type: 'lines',
        title: 'Bitácora de avance y lecciones aprendidas',
        instruction: 'Anota los principales retos enfrentados durante el proyecto y cómo los resolvieron en equipo:',
        config: { rows: 6 },
      },
    ];

    const phasesText = phases.map((p: { title: string; instructions: string }) => `${p.title}: ${p.instructions}`).join('\n\n');
    const rubricText = Array.isArray(parsed.rubricSummary)
      ? parsed.rubricSummary.map((r: Record<string, unknown>) => `${(r.criterion as string) || ''}: ${(r.excellent as string) || ''} ${(r.good as string) || ''} ${(r.sufficient as string) || ''} ${(r.insufficient as string) || ''}`).join(' ')
      : '';
    const specsText = Array.isArray(projectSection.technicalSpecs) ? projectSection.technicalSpecs.join(' ') : '';
    const criteriaText = Array.isArray(projectSection.acceptanceCriteria) ? projectSection.acceptanceCriteria.join(' ') : '';
    const fullText = `${projectSection.artifactName}\n${projectSection.communityUtility}\n${phasesText}\n${autonomousChallenge}\n${specsText}\n${criteriaText}\n${rubricText}`;
    const sectionWordCount = fullText.split(/\s+/).filter(Boolean).length;
    let sessionPlans;
    if (shardedPromise) {
      sessionPlans = (await shardedPromise).plans;
    } else {
      const currentPlans = Array.isArray(parsed.sessionPlans) ? (parsed.sessionPlans as unknown[]) : [];
      const presentSessions = getPresentSessionNumbers(currentPlans);
      const missingSessions = coveredSessions.filter((sessionNumber) => !presentSessions.has(sessionNumber));
      if (missingSessions.length > 0) {
        try {
          const generated = await generateMissingSessionPlans({
            missionType: 'project',
            uacName: input.uacName,
            blockName: input.blockName,
            subsystem: input.subsystem,
            component: input.component,
            curriculumName: input.curriculumName,
            careerOrProgramName: input.careerOrProgramName,
            coveredSessions,
            missingSessions,
            existingPlans: currentPlans,
            teacherId: input.planning.teacherId,
            signal: input.signal,
          });
          parsed.sessionPlans = mergeSessionPlans(currentPlans, generated, coveredSessions);
        } catch (err) {
          logger.warn('[ProjectWriter] No se pudieron completar las sesiones faltantes:', { error: String(err) });
        }
      }
      sessionPlans = completeSessionPlans(parsed.sessionPlans, coveredSessions, fallbackContext);
    }
    const sessionPlansWords = sessionPlans.reduce((acc, sp) => acc + countSessionPlanWords(sp), 0);
    const totalMissionWords = sectionWordCount + sessionPlansWords;

    const phenomenonHook = resolvePhenomenonHook({
      uacName: input.uacName,
      paecContext: input.paecContext,
      sessionPlans,
      objective: projectSection.communityUtility,
      phenomenonStory: parsed?.phenomenonHook?.story,
      detonatingQuestion: parsed?.phenomenonHook?.detonatingQuestion,
    });
    const conceptZero = resolveConceptZero({
      uacName: input.uacName,
      paecContext: input.paecContext,
      sessionPlans,
      objective: projectSection.communityUtility,
      physicalAnalogy: parsed?.conceptZero?.physicalAnalogy,
      coreExplanation: projectSection.communityUtility,
    });
    const guidedPractice = resolveGuidedPractice({
      uacName: input.uacName,
      paecContext: input.paecContext,
      sessionPlans,
      guidedPractice: parsed?.guidedPractice ?? projectSection.executionSteps?.slice(0, 2).join(' '),
    });
    const checkpoint = resolveCheckpoint(
      {
        uacName: input.uacName,
        paecContext: input.paecContext,
        sessionPlans,
        objective: projectSection.communityUtility,
        checkpointQuestion: parsed?.formativeCheckpoint?.question,
        criteriaChecklist: parsed?.formativeCheckpoint?.criteriaChecklist,
      },
      projectSection.acceptanceCriteria ?? []
    );

    const missionSection: MissionSection = {
      missionIndex: projectMission?.missionIndex || 3,
      title: missionTitle,
      coveredSessions,
      sessionTopic: projectSection.artifactName,
      sessionFocus: 'Desarrollo del producto e integración socioproductiva',
      phenomenonHook,
      conceptZero,
      iDoSection: {
        stepByStepDemo: `Fases del Proyecto Formativo:\n${phasesText}`,
      },
      weDoSection: {
        guidedPractice,
        workbookElements: [workbookElements[0]],
      },
      youDoSection: {
        autonomousChallenge,
        workbookElements: workbookElements.slice(1),
      },
      troubleshooting: [],
      formativeCheckpoint: {
        ...checkpoint,
        reflectionPrompts: parsed.reflectionQuestions || projectSection.learningObjectives?.slice(0, 3) || [],
      },
      sessionPlans,
      wordCount: totalMissionWords,
    };

    assertNoGenericContent(missionSection, `ProjectWriter · ${missionTitle}`);

    const quality = evaluateQuality({
      wordCount: totalMissionWords,
      targetWords: input.targetWords,
      content: fullText,
      subsystem: input.subsystem,
      workbookElementsCount: workbookElements.length,
    });

    if (attempt === 1) {
      logger.info(`[ProjectWriter] ✅ Generado en intento 1 — ${totalMissionWords} palabras (${sectionWordCount} sección + ${sessionPlansWords} sesiones)`);
    } else {
      logger.info(`[ProjectWriter] ⚠️ Reintento necesario — ${totalMissionWords} palabras en intento 2`);
    }

    return {
      type: 'project',
      section: missionSection,
      projectSection,
      wordCount: totalMissionWords,
      tokensUsed: Math.round(totalMissionWords * 1.3),
      qualityScore: quality.qualityScore,
      warnings: quality.warnings,
    };
  } catch (err: unknown) {
    if (input.signal?.aborted || (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted') || err.message.includes('AbortError')))) {
      throw (input.signal?.reason || err);
    }
    logger.error('[generateProjectMission] Error sin fallback sintético:', err);
    throw err;
  }
}
