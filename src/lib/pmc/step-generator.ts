/**
 * src/lib/pmc/step-generator.ts — Motor compartido de generación de fases del PMC CREAA
 * SIGPDA-EMS · MCCEMS Ciclo Escolar 2026-2027
 *
 * Única fuente de verdad para la generación de los pasos `normativa`, `diagnostico` y
 * `plan_accion`, consumida tanto por `PmcOrchestrator.generate()` (Nivel 1) como por
 * `/api/pmc/[id]/generate-step` (Strangler Fig).
 */

import { sql } from '@/lib/db';
import { generateWithRotation, resolveUserIsPremium, logActivity } from '@/lib/ai-provider';
import { logger } from '@/lib/logger';
import { getUserLibraryContext } from '@/lib/context-extractor';
import { getNormativaForGenerator, getStructuredNormativaForGenerator } from '@/lib/normativa-context';
import { getInstitutionalContext } from '@/lib/institutional-context';
import { parseAIResponse } from '@/lib/ai-response-parser';
import { PmcDiagnosticoSchema, PmcPlanAccionSchema } from '@/lib/ai-schemas';
import { buildPmcDiagnosticoPrompt, buildPmcPlanAccionPrompt } from '@/lib/prompts/pmc-prompts';
import { searchCurriculum, isRagPopulated, buildRagContextBlock } from '@/lib/rag-curricular';
import { derivePersonalMetasFromStaff, StaffMember } from '@/lib/pmc/staff-reconciler';
import {
  assertNoForbiddenTerms,
  buildForbiddenTermsCorrectiveDirective,
  calculateGlobalPmcScore,
} from '@/lib/pmc-quality-gate';
import { deduplicateMetasInstitucionales } from '@/lib/pmc-meta-deduplicator';
import { synthesizeContextualizedMeta } from '@/lib/constants/pmc-catalogo-criterios';
import { normalizePmcCategoria } from '@/lib/constants/pmc-categorias';
import { ensureCrossFoda, hasPmcFodaChanged, synthesizeSituatedFoda } from '@/lib/pmc/pmc-foda-synthesizer';
import { correctInvertedMetricGoals } from '@/lib/pmc/plan-element-normalizer';
import type {
  PmcProject,
  PmcStatisticalContext,
  PmcIndicadoresAcademicos,
  PmcMetaInstitucional,
  PmcFodaData,
} from '@/types/pmc';
import { z } from 'zod';

export type PmcStepType = 'normativa' | 'diagnostico' | 'plan_accion';

export interface PmcStepGenerationInput {
  projectId: string;
  step: PmcStepType;
  teacherId: string;
  teacherEmail?: string;
  isAdmin?: boolean;
  isPremium?: boolean;
  /** Proyecto ya cargado opcional para evitar doble SELECT cuando el caller lo consultó */
  project?: Record<string, unknown>;
}

export type PmcStepGenerationResult =
  | {
      ok: true;
      status: 200;
      payload: Record<string, unknown>;
    }
  | {
      ok: false;
      status: number;
      body: Record<string, unknown>;
    };

function safeStr(val: unknown, fallback = 'N/D'): string {
  if (val === null || val === undefined) return fallback;
  const str = String(val).trim();
  return str.length > 0 ? str : fallback;
}

function parseJson<T = unknown>(val: unknown): T | Record<string, never> {
  if (!val) return {} as Record<string, never>;
  if (typeof val === 'object') return val as T;
  try {
    return JSON.parse(String(val)) as T;
  } catch {
    return {} as Record<string, never>;
  }
}

/**
 * Normaliza un paso numérico (1 | 2 | 3) o nominal ('normativa' | 'diagnostico' | 'plan_accion').
 */
export function resolvePmcStepType(step?: PmcStepType | number): PmcStepType | null {
  if (step === undefined || step === null) return 'normativa';
  if (step === 1 || step === 'normativa') return 'normativa';
  if (step === 2 || step === 'diagnostico') return 'diagnostico';
  if (step === 3 || step === 'plan_accion') return 'plan_accion';
  return null;
}

/**
 * Garantiza la presencia de las 4 áreas obligatorias del Formato 5.1 (MCCEMS Puebla),
 * sintetizando institucionalmente con datos reales del plantel cualquier área omitida por la IA.
 */
function ensureMandatory51Metas<T extends PmcMetaInstitucional>(
  metas: T[],
  project: PmcProject
): T[] {
  const result = [...metas];

  const hasArea1 = result.some((m) =>
    /(indicadores acad[eé]micos|tasa de (?:aprobaci[oó]n|reprobaci[oó]n|abandono)|eficiencia terminal|rezago)/i.test(
      `${m.tema || ''} ${m.nombre_categoria || ''} ${(m.subcategorias_vinculadas || []).join(' ')}`
    )
  );

  const hasArea2 = result.some((m) =>
    /(desempeño docente|acompañamiento pedag[oó]gico|observaci[oó]n (?:de |en el )?aula|pr[aá]ctica docente|visitas? [aá]ulicas?)/i.test(
      `${m.tema || ''} ${m.nombre_categoria || ''} ${(m.subcategorias_vinculadas || []).join(' ')} ${m.meta || ''}`
    )
  );

  const hasArea3 = result.some((m) =>
    /(vinculaci[oó]n|convenios? de colaboraci[oó]n|sector productivo|centros educativos|instituciones p[uú]blicas|empresas)/i.test(
      `${m.tema || ''} ${m.nombre_categoria || ''} ${(m.subcategorias_vinculadas || []).join(' ')} ${m.meta || ''}`
    )
  );

  const hasArea4 = result.some((m) =>
    /(violencia|cultura de paz|convivencia (?:pac[ií]fica|escolar)|acoso escolar|seguridad escolar)/i.test(
      `${m.tema || ''} ${m.nombre_categoria || ''} ${(m.subcategorias_vinculadas || []).join(' ')} ${m.meta || ''}`
    )
  );

  if (!hasArea1) {
    result.push(synthesizeContextualizedMeta('area-1-indicadores', project) as unknown as T);
  }
  if (!hasArea2) {
    result.push(synthesizeContextualizedMeta('area-2-desempeno-docente', project) as unknown as T);
  }
  if (!hasArea3) {
    result.push(synthesizeContextualizedMeta('area-3-vinculacion', project) as unknown as T);
  }
  if (!hasArea4) {
    result.push(synthesizeContextualizedMeta('area-4-violencia', project) as unknown as T);
  }

  try {
    const rawCats = parseJson<Array<{ id?: string; nombre?: string; temas?: string[] }>>(project.categorias_priorizadas);
    if (Array.isArray(rawCats)) {
      for (const cat of rawCats) {
        if (Array.isArray(cat.temas)) {
          for (const tema of cat.temas) {
            if (!tema || !tema.trim()) continue;
            const cleanTema = tema.trim().toLowerCase();
            const exists = result.some((m) => {
              const fullText = `${m.tema || ''} ${m.nombre_categoria || ''} ${(m.subcategorias_vinculadas || []).join(' ')}`.toLowerCase();
              return fullText.includes(cleanTema) || cleanTema.includes((m.tema || '').toLowerCase());
            });
            if (!exists) {
              result.push(synthesizeContextualizedMeta(tema, project) as unknown as T);
            }
          }
        }
      }
    }
  } catch (err) {
    logger.warn('[pmc-generate] Error procesando categorías priorizadas para metas:', { err });
  }

  return result;
}

async function retrieveCurriculumRagBlock(
  query: string,
  targetDoc: string,
  phase: string
): Promise<string> {
  if (!query || query.trim().length === 0) return '';
  try {
    const isPopulated = await isRagPopulated();
    if (!isPopulated) return '';

    const ragResult = await searchCurriculum(query, { matchCount: 5 });
    if (!ragResult.chunks || ragResult.chunks.length === 0) return '';

    const isVector = ragResult.chunks.some((c) => c.similarity !== 0.5);
    const validChunks = isVector
      ? ragResult.chunks.filter((c) => c.similarity >= 0.6)
      : ragResult.chunks;

    if (validChunks.length === 0) return '';

    logger.info(`[pmc-generate] Inyectados ${validChunks.length} chunks de RAG curricular en fase ${phase}`);
    return buildRagContextBlock(
      { ...ragResult, chunks: validChunks },
      { targetDoc }
    );
  } catch (err) {
    logger.warn(`[pmc-generate] Error en búsqueda RAG curricular para ${phase} (fail-open):`, err);
    return '';
  }
}

async function getOrLoadProjectNormativa(projectNormativaRaw: unknown) {
  const parsed = parseJson<{
    documentos?: Array<{ orden?: number; titulo: string; articulos?: string[]; justificacion?: string }>;
  }>(projectNormativaRaw);
  if (Array.isArray(parsed?.documentos) && parsed.documentos.length > 0) {
    return parsed.documentos;
  }
  try {
    return await getStructuredNormativaForGenerator('pmc');
  } catch (err) {
    logger.warn('[pmc-generate] Error obteniendo normativa estructurada para prompt (fail-open):', err);
    return [];
  }
}

/**
 * Ejecuta la generación de una fase del PMC (normativa, diagnostico o plan_accion),
 * validando ownership, guardas contra términos prohibidos, áreas obligatorias 5.1
 * y persistiendo en Neon.
 */
export async function executePmcStepGeneration(
  input: PmcStepGenerationInput
): Promise<PmcStepGenerationResult> {
  const { projectId: id, step, teacherId, teacherEmail, isAdmin = false } = input;
  const db = sql();

  let project = input.project;
  if (!project) {
    const rows = await db`
      SELECT *
      FROM pmc_projects
      WHERE id = ${id}
        AND teacher_id = ${teacherId}
    `;
    project = rows?.[0] as Record<string, unknown> | undefined;
  }

  if (!project) {
    return {
      ok: false,
      status: 404,
      body: { error: 'Proyecto no encontrado' },
    };
  }

  const now = new Date().toISOString();
  const libraryContext = teacherEmail ? await getUserLibraryContext(teacherEmail) : '';

  // ── NORMATIVA (dinámica desde BD) ────────────────────────────────────────
  if (step === 'normativa') {
    const normativaTexto = await getNormativaForGenerator('pmc');
    const normativaEstructurada = await getStructuredNormativaForGenerator('pmc');

    const normativaJson = {
      titulo: 'Marco Normativo',
      descripcion:
        'El presente Plan de Mejora Continua (PMC) se sustenta en el siguiente marco jurídico y normativo vigente para el Bachillerato General del Estado de Puebla (BGE), en el marco del MCCEMS y la Subsecretaría de Educación Media Superior.',
      texto_normativo: normativaTexto,
      documentos: normativaEstructurada,
      fuente: 'BD normativa_articulos — catálogo curado',
      generado_en: now,
    };

    const [updated] = await db`
      UPDATE pmc_projects
      SET normativa = ${JSON.stringify(normativaJson)},
          current_step = GREATEST(current_step, 2),
          updated_at = ${now}
      WHERE id = ${id}
        AND teacher_id = ${teacherId}
      RETURNING *
    `;

    return {
      ok: true,
      status: 200,
      payload: { success: true, step, data: normativaJson, project: updated },
    };
  }

  // ── DIAGNÓSTICO ──────────────────────────────────────────────────────────
  if (step === 'diagnostico') {
    const indic = parseJson<{
      aprobacion_ant?: number;
      reprobacion_ant?: number;
      abandono_ant?: number;
      et_ant?: number;
      aprobacion_meta?: number;
      abandono_meta?: number;
      et_meta?: number;
      matricula?: number;
      statistical_context?: PmcStatisticalContext;
    }>(project.indicadores_academicos);

    const rawStats = project.statistical_context
      ? parseJson<PmcStatisticalContext>(project.statistical_context)
      : undefined;
    const statisticalContext: PmcStatisticalContext | undefined =
      rawStats && 'plantel' in rawStats
        ? (rawStats as PmcStatisticalContext)
        : indic?.statistical_context?.plantel
        ? indic.statistical_context
        : undefined;

    let ragQuery = '';
    const promediosAsig = statisticalContext?.plantel?.promediosPorAsignatura;
    if (promediosAsig && typeof promediosAsig === 'object') {
      const criticas = Object.entries(promediosAsig)
        .filter(([, prom]) => typeof prom === 'number' && prom > 0 && prom < 7.5)
        .map(([asig]) => asig);
      if (criticas.length > 0) {
        ragQuery = `Fortalecimiento y recuperación académica en ${criticas.slice(0, 3).join(', ')}`;
      }
    }

    if (!ragQuery) {
      const fodaData = parseJson<{ debilidades?: string | string[] }>(project.foda);
      if (fodaData.debilidades) {
        const debilidadesStr = Array.isArray(fodaData.debilidades)
          ? fodaData.debilidades.join(' ')
          : String(fodaData.debilidades);
        if (debilidadesStr.trim().length > 10) {
          ragQuery = `Estrategias pedagógicas para atender debilidades: ${debilidadesStr.trim().substring(0, 150)}`;
        }
      }
    }

    if (!ragQuery && project.linea_accion) {
      ragQuery = `Orientaciones curriculares para ${safeStr(project.linea_accion)}`;
    }

    let ragBlock = '';
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('RAG timeout')), 3000);
      });
      ragBlock = await Promise.race([
        retrieveCurriculumRagBlock(
          ragQuery,
          'el diagnóstico del Plan de Mejora Continua (PMC)',
          'diagnostico'
        ),
        timeoutPromise,
      ]);
    } catch (err) {
      logger.warn('[pmc-generate] RAG omitido por timeout/fallo (fail-open):', { message: (err as Error).message });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    const currentFoda = parseJson<PmcFodaData>(project.foda);
    const fodaNeedsSynthesis = !currentFoda.fortalezas || currentFoda.fortalezas.trim().length < 15;
    const baseFoda = fodaNeedsSynthesis
      ? synthesizeSituatedFoda({
          schoolName: project.school_name as string | undefined,
          schoolCct: project.school_cct as string | undefined,
          municipality: project.municipality as string | undefined,
          locality: project.locality as string | undefined,
          totalStaff: project.total_staff as number | undefined,
          rawFoda: currentFoda,
          indicadores: indic,
          diagnosticoComunidad: project.diagnostico_comunidad as string | undefined,
          promediosPorAsignatura: promediosAsig,
        })
      : ensureCrossFoda(currentFoda, {
          schoolName: project.school_name as string | undefined,
          locality: project.locality as string | undefined,
          municipality: project.municipality as string | undefined,
        });
    const effectiveFoda = baseFoda;
    const fodaChanged = fodaNeedsSynthesis || hasPmcFodaChanged(currentFoda, effectiveFoda);

    const normativaDocs = await getOrLoadProjectNormativa(project.normativa);
    const basePrompt = buildPmcDiagnosticoPrompt(
      { ...project, foda: effectiveFoda } as unknown as PmcProject,
      statisticalContext,
      libraryContext,
      normativaDocs
    );
    const knowledgeContext = await getInstitutionalContext('pmc', { contextId: `pmc:${id}` });
    const prompt = [basePrompt, knowledgeContext.block, ragBlock].filter(Boolean).join('\n\n');

    const isPremium = input.isPremium ?? (await resolveUserIsPremium(teacherId));
    const rawText = await generateWithRotation(
      'Eres un asistente experto en planeación educativa para el BGE de Puebla. Responde siempre con JSON válido y bien formado.',
      prompt,
      teacherId,
      isPremium,
      { jsonMode: true }
    );
    if (!rawText) {
      throw new Error('Respuesta vacía del proveedor de IA');
    }

    let parsedDiag: z.infer<typeof PmcDiagnosticoSchema>;
    let fodaWarning: string | undefined;

    const parseResult = parseAIResponse(rawText, PmcDiagnosticoSchema, { contextName: 'pmc_diagnostico' });
    if (parseResult.success) {
      parsedDiag = parseResult.data;
    } else {
      logger.warn('Initial PMC diagnostico parsing failed, attempting flexible regex fallback:', {
        error: parseResult.error,
      });

      const extractField = (pattern: RegExp): string => {
        const m = rawText.match(pattern);
        return m && m[1] ? m[1].replace(/["}\]\\]/g, '').trim() : '';
      };

      const pres = extractField(/(?:"presentacion"|presentación|1\.)\s*[:=\-]\s*"?([\s\S]*?)(?=(?:"contexto"|contexto|2\.)|$)/i);
      const cont = extractField(/(?:"contexto"|contexto|2\.)\s*[:=\-]\s*"?([\s\S]*?)(?=(?:"analisis_indicadores"|análisis|3\.)|$)/i);
      const ind = extractField(/(?:"analisis_indicadores"|analisis_indicadores|3\.)\s*[:=\-]\s*"?([\s\S]*?)(?=(?:"sintesis_foda"|síntesis|foda|4\.)|$)/i);
      const fodaExtracted = extractField(/(?:"sintesis_foda"|sintesis_foda|foda|4\.)\s*[:=\-]\s*"?([\s\S]*?)(?=(?:"priorizacion"|priorización|5\.)|$)/i);
      const prio = extractField(/(?:"priorizacion"|priorizacion|5\.)\s*[:=\-]\s*"?([\s\S]*?)(?=$|")/i);

      if (pres.length >= 10 && cont.length >= 10 && fodaExtracted.length >= 10) {
        parsedDiag = {
          presentacion: pres,
          contexto: cont,
          analisis_indicadores: ind.length >= 10 ? ind : 'Análisis de indicadores académicos del ciclo escolar anterior.',
          sintesis_foda: fodaExtracted,
          priorizacion: prio.length >= 10 ? prio : 'Priorización de objetivos orientados a la retención y aprovechamiento.',
        };
        logger.info('PMC diagnostico recovered successfully via flexible regex fallback');
      } else {
        fodaWarning =
          'El FODA necesita revisión manual (la respuesta de IA no devolvió el formato estándar pero se preservó el texto generado).';
        logger.warn('PMC FODA fallback activated: raw text preserved with manual review flag');
        parsedDiag = {
          presentacion: pres.length >= 10 ? pres : `Presentación oficial del PMC — Plantel ${safeStr(project.school_name)} (Ciclo ${safeStr(project.ciclo_escolar)}).`,
          contexto: cont.length >= 10 ? cont : safeStr(project.diagnostico_comunidad, 'Diagnóstico contextual escolar e institucional.'),
          analisis_indicadores:
            ind.length >= 10
              ? ind
              : `Indicadores base: Aprobación ${indic.aprobacion_ant ?? 'N/D'}%, Reprobación ${indic.reprobacion_ant ?? 'N/D'}%, Abandono ${indic.abandono_ant ?? 'N/D'}%.`,
          sintesis_foda:
            rawText.length > 50
              ? rawText.substring(0, 1500)
              : 'El análisis FODA necesita revisión manual por parte del colectivo docente.',
          priorizacion: prio.length >= 10 ? prio : 'Priorización colegiada pendiente de confirmación en el Consejo Técnico Escolar.',
        };
      }
    }

    // H-147a: Guard determinista canónico contra términos prohibidos en diagnóstico generado
    let diagViolation = assertNoForbiddenTerms(parsedDiag, 'diagnóstico generado');
    if (diagViolation) {
      logger.warn(
        `[PMC Diagnostico Guard] Términos prohibidos detectados en generación inicial (${diagViolation.body.forbiddenTerms.join(', ')}). Iniciando reintento correctivo...`
      );
      const correctivePrompt = `${prompt}${buildForbiddenTermsCorrectiveDirective(diagViolation.body.forbiddenTerms, 'diagnóstico o FODA')}`;

      const retryText = await generateWithRotation(
        'Eres un asistente experto en planeación educativa para el BGE de Puebla. Responde siempre con JSON válido y bien formado. Está estrictamente prohibido incluir las siglas SIGPDA o SIGPDA-EMS en ningún campo.',
        correctivePrompt,
        teacherId,
        isPremium,
        { jsonMode: true }
      );

      if (retryText) {
        const retryParse = parseAIResponse(retryText, PmcDiagnosticoSchema, { contextName: 'pmc_diagnostico_retry' });
        if (retryParse.success) {
          const retryViolation = assertNoForbiddenTerms(retryParse.data, 'diagnóstico generado');
          if (!retryViolation) {
            logger.info('[PMC Diagnostico Guard] Reintento correctivo exitoso: 0 términos prohibidos.');
            parsedDiag = retryParse.data;
            fodaWarning = undefined;
            diagViolation = null;
          } else {
            diagViolation = retryViolation;
          }
        }
      }
    }

    if (diagViolation) {
      logger.error(
        `[PMC Diagnostico Guard] Bloqueada persistencia de diagnostico_generado contaminado con: ${diagViolation.body.forbiddenTerms.join(', ')}`
      );
      return {
        ok: false,
        status: diagViolation.status,
        body: diagViolation.body as unknown as Record<string, unknown>,
      };
    }

    const diagQualityAudit = calculateGlobalPmcScore({
      ...(project as unknown as PmcProject),
      diagnostico_generado: parsedDiag,
      foda: fodaChanged ? effectiveFoda : currentFoda,
    });

    const [updated] = await db`
      UPDATE pmc_projects
      SET diagnostico_generado = ${JSON.stringify(parsedDiag)},
          foda = CASE WHEN ${fodaChanged} THEN ${JSON.stringify(effectiveFoda)}::jsonb ELSE foda END,
          quality_audit = ${JSON.stringify(diagQualityAudit)}::jsonb,
          current_step = GREATEST(current_step, 3),
          updated_at = ${now}
      WHERE id = ${id}
        AND teacher_id = ${teacherId}
      RETURNING *
    `;

    if (teacherEmail) {
      await logActivity({
        teacherEmail,
        action: 'generate_pmc_diagnostico',
        entityType: 'pmc',
        entityId: id,
        success: true,
      });
    }

    return {
      ok: true,
      status: 200,
      payload: {
        success: true,
        step,
        diagnostico_generado: parsedDiag,
        warning: fodaWarning,
        project: updated,
      },
    };
  }

  // ── PLAN DE ACCIÓN ───────────────────────────────────────────────────────
  if (step === 'plan_accion') {
    const indic = parseJson<{
      aprobacion_ant?: number;
      reprobacion_ant?: number;
      abandono_ant?: number;
      et_ant?: number;
      aprobacion_meta?: number;
      abandono_meta?: number;
      et_meta?: number;
      statistical_context?: PmcStatisticalContext;
    }>(project.indicadores_academicos);

    const staffData = parseJson<{ nombre?: string; cargo?: string }[]>(project.staff_data);
    const MAX_STAFF = isAdmin ? 100 : 35;
    const isStaffTruncated = Array.isArray(staffData) && staffData.length > MAX_STAFF;
    if (isStaffTruncated) {
      logger.warn('Truncated staff list for PMC generation to prevent token overflow', {
        total: staffData.length,
        capped: MAX_STAFF,
        teacherEmail: teacherEmail ?? 'unknown',
      });
    }

    const rawStats = project.statistical_context
      ? parseJson<PmcStatisticalContext>(project.statistical_context)
      : undefined;
    const statisticalContext: PmcStatisticalContext | undefined =
      rawStats && 'plantel' in rawStats
        ? (rawStats as PmcStatisticalContext)
        : indic?.statistical_context?.plantel
        ? indic.statistical_context
        : undefined;

    let ragQuery = '';
    const rawCategorias = parseJson<Array<{ nombre?: string; temas?: string[] }>>(
      project.categorias_priorizadas ?? project.categorias_seleccionadas
    );
    if (Array.isArray(rawCategorias) && rawCategorias.length > 0) {
      const allTemas = rawCategorias.flatMap((c) => (Array.isArray(c.temas) ? c.temas : []));
      if (allTemas.length > 0) {
        ragQuery = `Metas y progresiones curriculares para ${allTemas.slice(0, 3).join(', ')}`;
      }
    }

    if (!ragQuery) {
      const promediosAsig = statisticalContext?.plantel?.promediosPorAsignatura;
      if (promediosAsig && typeof promediosAsig === 'object') {
        const criticas = Object.entries(promediosAsig)
          .filter(([, prom]) => typeof prom === 'number' && prom > 0 && prom < 7.5)
          .map(([asig]) => asig);
        if (criticas.length > 0) {
          ragQuery = `Estrategias de intervención en ${criticas.slice(0, 3).join(', ')}`;
        }
      }
    }

    if (!ragQuery && project.linea_accion) {
      ragQuery = `Plan de acción para ${safeStr(project.linea_accion)}`;
    }

    let ragBlock = '';
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('RAG timeout')), 3000);
      });
      ragBlock = await Promise.race([
        retrieveCurriculumRagBlock(
          ragQuery,
          'el Plan de Acción del Plan de Mejora Continua (PMC)',
          'plan_accion'
        ),
        timeoutPromise,
      ]);
    } catch (err) {
      logger.warn('[pmc-generate] RAG omitido por timeout/fallo (fail-open):', { message: (err as Error).message });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    const normativaDocs = await getOrLoadProjectNormativa(project.normativa);
    const basePrompt = buildPmcPlanAccionPrompt(
      project as unknown as PmcProject,
      statisticalContext,
      libraryContext,
      normativaDocs,
      Math.min(MAX_STAFF, 60)
    );
    const knowledgeContext = await getInstitutionalContext('pmc', { contextId: `pmc:${id}` });
    const prompt = [basePrompt, knowledgeContext.block, ragBlock].filter(Boolean).join('\n\n');

    const isPremium = input.isPremium ?? (await resolveUserIsPremium(teacherId));
    const rawText = await generateWithRotation(
      'Eres un asistente experto en planeación educativa para el BGE de Puebla. Responde siempre con JSON válido y bien formado. Nunca omitas metas institucionales para los temas indicados.',
      prompt,
      teacherId,
      isPremium,
      { jsonMode: true }
    );
    if (!rawText) {
      throw new Error('Respuesta vacía del proveedor de IA');
    }

    const parseResult = parseAIResponse(rawText, PmcPlanAccionSchema, { contextName: 'pmc_plan_accion' });
    if (!parseResult.success) {
      logger.error('Failed to parse PMC plan_accion:', parseResult.error);
      return {
        ok: false,
        status: 500,
        body: { error: `Error al validar estructura de plan de acción PMC: ${parseResult.error}` },
      };
    }
    let parsedPlan = parseResult.data;

    let planViolation = assertNoForbiddenTerms(parsedPlan, 'plan de acción');
    if (planViolation) {
      logger.warn(
        `[PMC PlanAccion Guard] Términos prohibidos detectados en generación inicial (${planViolation.body.forbiddenTerms.join(', ')}). Iniciando reintento correctivo...`
      );
      const correctivePrompt = `${prompt}${buildForbiddenTermsCorrectiveDirective(planViolation.body.forbiddenTerms, 'metas o entregables')}`;

      const retryText = await generateWithRotation(
        'Eres un asistente experto en planeación educativa para el BGE de Puebla. Responde siempre con JSON válido y bien formado. Está estrictamente prohibido incluir las siglas SIGPDA o SIGPDA-EMS en ningún campo.',
        correctivePrompt,
        teacherId,
        isPremium,
        { jsonMode: true }
      );

      if (retryText) {
        const retryParse = parseAIResponse(retryText, PmcPlanAccionSchema, { contextName: 'pmc_plan_accion_retry' });
        if (retryParse.success) {
          const retryViolation = assertNoForbiddenTerms(retryParse.data, 'plan de acción');
          if (!retryViolation) {
            logger.info('[PMC PlanAccion Guard] Reintento correctivo exitoso: 0 términos prohibidos.');
            parsedPlan = retryParse.data;
            planViolation = null;
          } else {
            planViolation = retryViolation;
          }
        }
      }
    }

    if (planViolation) {
      logger.error(
        `[PMC PlanAccion Guard] Bloqueada persistencia de plan_accion contaminado con: ${planViolation.body.forbiddenTerms.join(', ')}`
      );
      return {
        ok: false,
        status: planViolation.status,
        body: planViolation.body as unknown as Record<string, unknown>,
      };
    }

    const indicAcademicos = project.indicadores_academicos
      ? parseJson<PmcIndicadoresAcademicos>(project.indicadores_academicos)
      : indic;
    parsedPlan.metas_institucionales = deduplicateMetasInstitucionales(
      parsedPlan.metas_institucionales,
      indicAcademicos
    );

    parsedPlan.metas_institucionales = ensureMandatory51Metas(
      parsedPlan.metas_institucionales,
      project as unknown as PmcProject
    );

    parsedPlan.metas_institucionales = parsedPlan.metas_institucionales.map((m) => {
      const metricFix = correctInvertedMetricGoals(m.meta);
      const canonicalCat = normalizePmcCategoria(m.categoria || m.nombre_categoria, m.tema);
      return {
        ...m,
        categoria: canonicalCat,
        nombre_categoria: canonicalCat,
        meta: metricFix.text,
        linea_base: metricFix.wasCorrected && metricFix.detectedBaseline ? metricFix.detectedBaseline : m.linea_base,
      };
    });

    const staffList = (Array.isArray(staffData) ? staffData : []) as StaffMember[];
    parsedPlan.metas_personales = derivePersonalMetasFromStaff(
      staffList,
      (project.ciclo_escolar as string | undefined) || '2026-2027',
      parsedPlan.metas_personales
    ).map((mp) => {
      const mpRec = mp as unknown as Record<string, unknown>;
      if (!mpRec.categoria) return mp;
      return {
        ...mp,
        categoria: normalizePmcCategoria(String(mpRec.categoria), String(mpRec.tema ?? '')),
      };
    });

    const finalViolation = assertNoForbiddenTerms(parsedPlan, 'plan de acción');
    if (finalViolation) {
      logger.error(
        `[PMC PlanAccion Guard] Bloqueada persistencia final por términos prohibidos: ${finalViolation.body.forbiddenTerms.join(', ')}`
      );
      return {
        ok: false,
        status: finalViolation.status,
        body: finalViolation.body as unknown as Record<string, unknown>,
      };
    }

    const planQualityAudit = calculateGlobalPmcScore({
      ...(project as unknown as PmcProject),
      plan_accion: parsedPlan,
    });

    const [updated] = await db`
      UPDATE pmc_projects
      SET plan_accion = ${JSON.stringify(parsedPlan)},
          quality_audit = ${JSON.stringify(planQualityAudit)}::jsonb,
          current_step = GREATEST(current_step, 4),
          updated_at = ${now}
      WHERE id = ${id}
        AND teacher_id = ${teacherId}
      RETURNING *
    `;

    if (teacherEmail) {
      await logActivity({
        teacherEmail,
        action: 'generate_pmc_plan_accion',
        entityType: 'pmc',
        entityId: id,
        success: true,
      });
    }

    return {
      ok: true,
      status: 200,
      payload: {
        success: true,
        step,
        plan_accion: parsedPlan,
        quality_audit: planQualityAudit,
        project: updated,
      },
    };
  }

  return {
    ok: false,
    status: 400,
    body: { error: 'Paso no reconocido' },
  };
}
