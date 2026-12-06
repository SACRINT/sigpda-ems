/**
 * context-provider.ts — Proveedor Central de Contexto Territorial y Cartografía V2 (Nivel 1)
 * SIGPDA-EMS · MCCEMS Ciclo Escolar 2026-2027
 * 
 * Implementa el contrato formal IProgramSystem de Plataforma Nivel 2 y centraliza
 * la ingesta de la Matriz de Zona Escolar (911 / F11), generación modular de Momentos 3-5
 * y Memoria Pedagógica, renderizado oficial PDF y exportación de contexto territorial
 * hacia PMC/PAEC bajo el patrón Strangler Fig (controlado por CARTOGRAFIA_ORCHESTRATOR_V2).
 * 
 * Preserva el flujo metodológico continuo:
 * Cartografía de Zona → PMC → PAEC → Planeación Docente + Bitácora 50-20-30.
 */

import type { IProgramSystem, HealthCheckResult, ProgramId } from '@/lib/platform/interfaces';
import { isFeatureEnabled } from '@/lib/platform/feature-flags';
import { parseCartografiaMatriz } from '@/lib/cartografia-parser';
import { sql } from '@/lib/db';
import { generateWithRotation } from '@/lib/ai-provider';
import { parseAIResponse } from '@/lib/ai-response-parser';
import { getUserLibraryContext } from '@/lib/context-extractor';
import {
  withTimeoutBudget,
  isUpstreamAIError,
  AI_OUTAGE_USER_MESSAGE,
} from '@/lib/ai-resilience';
import {
  CartografiaMomento3Schema,
  CartografiaMomento4Schema,
  CartografiaMomento5Schema,
  CartografiaMemoriaSchema,
  type CartografiaMomento3DTO,
  type CartografiaMomento4DTO,
  type CartografiaMomento5DTO,
  type CartografiaMemoriaDTO,
} from '@/lib/ai-schemas';
import {
  CARTOGRAFIA_SYSTEM_PROMPT,
  buildMomento3UbicarPrompt,
  buildMomento4AnalizarPrompt,
  buildMomento5DecidirPrompt,
  buildMemoriaPedagogicaPrompt,
} from '@/lib/prompts/cartografia-prompts';
import {
  buildCartografiaBaseContext,
  getCartografiaMomentos,
} from '@/lib/cartografia-context-builder';
import { generateCartografiaPDF } from '@/lib/cartografia-pdf-generator';
import { auditCartografiaProject, type CartografiaAuditResult } from '@/lib/cartografia-quality-gate';
import {
  getZoneContextForSchool,
  type SchoolZoneContextResponse,
} from '@/lib/zone-sync-service';
import type {
  CartografiaMomento1Conocer,
  CartografiaMomento2Organizar,
  CartografiaZonaProject,
} from '@/types/cartografia';
import { logger } from '@/lib/logger';

export class CartografiaContextProviderError extends Error {
  public status: number;
  public details?: Record<string, unknown>;
  constructor(message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CartografiaContextProviderError';
    this.status = status;
    this.details = details;
  }
}

export interface CartografiaIngestOptions {
  filename: string;
  zonaNumero?: string;
  cicloEscolar?: string;
  linkDbPaec?: boolean;
}

export interface CartografiaExtractionSuccess {
  success: true;
  filename: string;
  momento1: CartografiaMomento1Conocer;
  momento2: CartografiaMomento2Organizar;
}

export type CartografiaMomentoKey = '3' | '4' | '5' | 'memoria';

export interface CartografiaGenerateMomentoInput {
  projectId: string;
  teacherId: string;
  momento: CartografiaMomentoKey | 3 | 4 | 5;
  teacher?: { id?: string; name?: string | null; email?: string | null };
  /** Fila pips_projects precargada opcionalmente para evitar doble lectura */
  project?: Record<string, unknown>;
  /** Permite omitir el UPDATE en BD en simulaciones puras (por defecto true) */
  persist?: boolean;
}

export interface CartografiaGenerateMomentoResult {
  success: true;
  projectId: string;
  momento: CartografiaMomentoKey;
  data:
    | CartografiaMomento3DTO
    | CartografiaMomento4DTO
    | CartografiaMomento5DTO
    | CartografiaMemoriaDTO;
  [key: string]: unknown;
}

export interface CartografiaPedagogicalMemoryInput {
  projectId: string;
  teacherId: string;
  teacher?: { id?: string; name?: string | null; email?: string | null };
  project?: Record<string, unknown>;
  persist?: boolean;
}

export interface CartografiaRenderPdfOptions {
  teacherId?: string;
  teacher?: { id?: string; name?: string | null; email?: string | null };
  enforceQualityGate?: boolean;
  logos?: { gobierno?: string; sep?: string; supervision?: string };
  onAudit?: (audit: CartografiaAuditResult) => void;
}

export type CartografiaExportForPmcResult = SchoolZoneContextResponse & {
  cct: string;
  [key: string]: unknown;
};

export interface ICartografiaContextProvider extends IProgramSystem {
  ingestZoneMatrix(
    buffer: Buffer,
    options: CartografiaIngestOptions
  ): Promise<CartografiaExtractionSuccess>;
  generateMomento(input?: CartografiaGenerateMomentoInput): Promise<CartografiaGenerateMomentoResult>;
  generatePedagogicalMemory(
    input?: CartografiaPedagogicalMemoryInput
  ): Promise<CartografiaGenerateMomentoResult>;
  renderPDF(
    projectOrId?: string | CartografiaZonaProject,
    options?: CartografiaRenderPdfOptions
  ): Promise<Buffer>;
  exportContextForPmc(
    cctOrInput?: string | { cct: string }
  ): Promise<CartografiaExportForPmcResult>;
}

function normalizeMomentoKey(raw?: CartografiaMomentoKey | 3 | 4 | 5): CartografiaMomentoKey | null {
  if (raw === undefined || raw === null) return null;
  const str = String(raw).trim().toLowerCase();
  if (str === '3' || str === '4' || str === '5' || str === 'memoria') {
    return str;
  }
  return null;
}

export class CartografiaContextProvider implements ICartografiaContextProvider {
  public readonly programId: ProgramId = 'cartografia';
  public readonly version: string = '2.0.0';

  /**
   * Ingesta y procesa la matriz estadística de Zona Escolar (Excel/CSV 911/F11).
   * Genera los Momentos 1 (Conocer) y 2 (Organizar) con vinculación a proyectos PAEC territoriales.
   */
  public async ingestZoneMatrix(
    buffer: Buffer,
    options: CartografiaIngestOptions
  ): Promise<CartografiaExtractionSuccess> {
    logger.info(`[cartografia-context-provider] Ingesting zone matrix: ${options.filename}`);

    try {
      const result = await parseCartografiaMatriz(buffer, {
        zonaNumero: options.zonaNumero || '000',
        cicloEscolar: options.cicloEscolar || '2026-2027',
        linkDbPaec: options.linkDbPaec ?? true,
      });

      if (!result.success) {
        throw new CartografiaContextProviderError(
          result.error || 'No se pudieron extraer datos válidos del formato 911/F11.',
          422
        );
      }

      return {
        success: true,
        filename: options.filename,
        momento1: result.momento1,
        momento2: result.momento2,
      };
    } catch (err: unknown) {
      if (err instanceof CartografiaContextProviderError) {
        throw err;
      }
      logger.error('[cartografia-context-provider] Error processing zone matrix:', err);
      const msg = err instanceof Error ? err.message : 'Error interno al procesar el archivo Excel';
      throw new CartografiaContextProviderError(msg, 500);
    }
  }

  /**
   * Generación asistida de Momentos 3 a 5 y Memoria Pedagógica de Cartografía (Contrato N1).
   * Valida ownership, construye contexto base 1-2, invoca IA con rotación, valida Zod y persiste en Neon.
   */
  public async generateMomento(
    input?: CartografiaGenerateMomentoInput
  ): Promise<CartografiaGenerateMomentoResult> {
    if (!input || typeof input !== 'object') {
      throw new CartografiaContextProviderError(
        'Se requiere un objeto de entrada válido para generar un momento de Cartografía.',
        400
      );
    }
    if (!input.projectId || !input.projectId.trim()) {
      throw new CartografiaContextProviderError('El parámetro projectId es obligatorio.', 400);
    }
    if (!input.teacherId || !input.teacherId.trim()) {
      throw new CartografiaContextProviderError('El parámetro teacherId es obligatorio.', 400);
    }

    const momento = normalizeMomentoKey(input.momento);
    if (!momento) {
      throw new CartografiaContextProviderError(
        `Momento "${String(input.momento)}" no válido. Valores permitidos: 3, 4, 5, memoria.`,
        400
      );
    }

    const id = input.projectId.trim();
    const teacherId = input.teacherId.trim();
    const db = sql();

    let project = input.project;
    if (!project) {
      const rows = await db`
        SELECT * FROM pips_projects
        WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
      `;
      project = rows?.[0] as Record<string, unknown> | undefined;
    }

    if (!project) {
      throw new CartografiaContextProviderError('Proyecto no encontrado', 404);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const projectAny = project as any;
    const { identificacion, momento1, momento2 } = buildCartografiaBaseContext(
      projectAny,
      input.teacher as { name?: string } | undefined
    );

    let libraryContext: string | undefined;
    try {
      libraryContext = await getUserLibraryContext(teacherId);
    } catch {
      libraryContext = undefined;
    }

    let prompt = '';
    if (momento === '3') {
      prompt = buildMomento3UbicarPrompt(identificacion, momento1, momento2, libraryContext);
    } else if (momento === '4') {
      prompt = buildMomento4AnalizarPrompt(identificacion, momento1, momento2, projectAny.momento3_ubicar, libraryContext);
    } else if (momento === '5') {
      prompt = buildMomento5DecidirPrompt(
        identificacion,
        momento1,
        momento2,
        projectAny.momento3_ubicar,
        projectAny.momento4_analizar,
        libraryContext
      );
    } else {
      prompt = buildMemoriaPedagogicaPrompt(
        identificacion,
        momento1,
        momento2,
        projectAny.momento5_decidir,
        libraryContext
      );
    }

    logger.info(`[cartografia-context-provider] Generando Momento ${momento} para proyecto ${id}...`);

    let rawAiOutput: string;
    try {
      rawAiOutput = await withTimeoutBudget(
        generateWithRotation(CARTOGRAFIA_SYSTEM_PROMPT, prompt, teacherId),
        150000
      );
    } catch (aiErr: unknown) {
      if (isUpstreamAIError(aiErr)) {
        throw new CartografiaContextProviderError(AI_OUTAGE_USER_MESSAGE, 503);
      }
      const msg = aiErr instanceof Error ? aiErr.message : 'Error generando momento con IA.';
      throw new CartografiaContextProviderError(msg, 500);
    }

    if (!rawAiOutput || !rawAiOutput.trim()) {
      throw new CartografiaContextProviderError(
        `La IA no devolvió contenido para el Momento ${momento}.`,
        502
      );
    }

    const shouldPersist = input.persist !== false;

    if (momento === '3') {
      const parsed = parseAIResponse<CartografiaMomento3DTO>(rawAiOutput, CartografiaMomento3Schema, {
        contextName: 'Cartografia Momento 3 (Ubicar)',
      });
      if (!parsed.success) {
        throw new CartografiaContextProviderError(`Validación fallida en Momento 3: ${parsed.error}`, 422);
      }
      if (shouldPersist) {
        await db`
          UPDATE pips_projects
          SET momento3_ubicar = ${JSON.stringify(parsed.data)}::jsonb, updated_at = NOW()
          WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
        `;
      }
      return { success: true, projectId: id, momento, data: parsed.data };
    }

    if (momento === '4') {
      const parsed = parseAIResponse<CartografiaMomento4DTO>(rawAiOutput, CartografiaMomento4Schema, {
        contextName: 'Cartografia Momento 4 (Analizar)',
      });
      if (!parsed.success) {
        throw new CartografiaContextProviderError(`Validación fallida en Momento 4: ${parsed.error}`, 422);
      }
      if (shouldPersist) {
        await db`
          UPDATE pips_projects
          SET momento4_analizar = ${JSON.stringify(parsed.data)}::jsonb, updated_at = NOW()
          WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
        `;
      }
      return { success: true, projectId: id, momento, data: parsed.data };
    }

    if (momento === '5') {
      const parsed = parseAIResponse<CartografiaMomento5DTO>(rawAiOutput, CartografiaMomento5Schema, {
        contextName: 'Cartografia Momento 5 (Decidir)',
      });
      if (!parsed.success) {
        throw new CartografiaContextProviderError(`Validación fallida en Momento 5: ${parsed.error}`, 422);
      }
      if (shouldPersist) {
        await db`
          UPDATE pips_projects
          SET momento5_decidir = ${JSON.stringify(parsed.data)}::jsonb, updated_at = NOW()
          WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
        `;
      }
      return { success: true, projectId: id, momento, data: parsed.data };
    }

    const parsed = parseAIResponse<CartografiaMemoriaDTO>(rawAiOutput, CartografiaMemoriaSchema, {
      contextName: 'Cartografia Memoria Pedagógica',
    });
    if (!parsed.success) {
      throw new CartografiaContextProviderError(`Validación fallida en Memoria Pedagógica: ${parsed.error}`, 422);
    }
    if (shouldPersist) {
      await db`
        UPDATE pips_projects
        SET memoria_pedagogica = ${JSON.stringify(parsed.data)}::jsonb, updated_at = NOW()
        WHERE id = ${id}::uuid AND teacher_id = ${teacherId}::uuid
      `;
    }
    return { success: true, projectId: id, momento: 'memoria', data: parsed.data };
  }

  /**
   * Generación de la Memoria Pedagógica Territorial (Contrato N1).
   * Delega en generateMomento({ ..., momento: 'memoria' }) preservando validación Zod y persistencia.
   */
  public async generatePedagogicalMemory(
    input?: CartografiaPedagogicalMemoryInput
  ): Promise<CartografiaGenerateMomentoResult> {
    if (!input || typeof input !== 'object') {
      throw new CartografiaContextProviderError(
        'Se requiere un objeto de entrada válido para generar la Memoria Pedagógica.',
        400
      );
    }
    return this.generateMomento({
      ...input,
      momento: 'memoria',
    });
  }

  /**
   * Renderizado PDF oficial de la Cartografía de Zona (Contrato N1).
   * Soporta ID en BD (con aislamiento por teacherId) o instancia CartografiaZonaProject directa.
   */
  public async renderPDF(
    projectOrId?: string | CartografiaZonaProject,
    options?: CartografiaRenderPdfOptions
  ): Promise<Buffer> {
    if (!projectOrId) {
      throw new CartografiaContextProviderError(
        'Se requiere un projectId o un proyecto CartografiaZonaProject para renderizar el PDF.',
        400
      );
    }

    let cartografiaProject: CartografiaZonaProject;
    if (typeof projectOrId === 'string') {
      const cleanId = projectOrId.trim();
      if (!cleanId) {
        throw new CartografiaContextProviderError('El parámetro projectId no puede estar vacío.', 400);
      }
      if (!options?.teacherId || !options.teacherId.trim()) {
        throw new CartografiaContextProviderError(
          'Se requiere teacherId para consultar la Cartografía por ID.',
          400
        );
      }

      const db = sql();
      const rows = await db`
        SELECT * FROM pips_projects
        WHERE id = ${cleanId}::uuid AND teacher_id = ${options.teacherId.trim()}::uuid
      `;
      const row = rows?.[0];
      if (!row) {
        throw new CartografiaContextProviderError('Proyecto no encontrado', 404);
      }

      const {
        identificacion,
        planteles,
        momento1: momento1Conocer,
        momento2: momento2Organizar,
      } = buildCartografiaBaseContext(row, options.teacher as { name?: string } | undefined);

      const {
        momento3Ubicar,
        momento4Analizar,
        momento5Decidir,
        memoriaPedagogica,
      } = getCartografiaMomentos(row, planteles.length);

      cartografiaProject = {
        id: cleanId,
        zonaNumero: identificacion.zonaNumero,
        zonaClave: identificacion.zonaClave,
        supervisorName: identificacion.supervisorName,
        municipioSede: identificacion.municipioSede,
        municipiosAtiende: identificacion.municipiosAtiende,
        subsistema: identificacion.subsistema,
        cicloEscolar: identificacion.cicloEscolar,
        atps: identificacion.atps,
        momento1Conocer,
        momento2Organizar,
        momento3Ubicar,
        momento4Analizar,
        momento5Decidir,
        memoriaPedagogica,
        status: (row.status === 'completed' ? 'completed' : 'draft') as 'draft' | 'completed',
      };
    } else {
      cartografiaProject = projectOrId;
    }

    const audit = auditCartografiaProject(cartografiaProject);
    if (options?.onAudit) {
      options.onAudit(audit);
    }

    if (options?.enforceQualityGate !== false && audit.status === 'REQUIERE_REVISION') {
      throw new CartografiaContextProviderError(
        `El proyecto no cumple con los criterios mínimos de calidad requeridos (${audit.percentage}% - ${audit.status}). Complete los campos obligatorios antes de exportar.`,
        422,
        {
          quality: {
            score: audit.totalScore,
            maxScore: audit.maxScore,
            percentage: audit.percentage,
            status: audit.status,
            recommendations: audit.recommendations,
          },
        }
      );
    }

    try {
      return await generateCartografiaPDF(cartografiaProject, options?.logos);
    } catch (err) {
      if (err instanceof CartografiaContextProviderError) throw err;
      const msg = err instanceof Error ? err.message : 'Error al generar el documento PDF de Cartografía';
      throw new CartografiaContextProviderError(msg, 500);
    }
  }

  /**
   * Exportación de contexto territorial para inyección en el Programa de Mejora Continua (PMC).
   * Delega en getZoneContextForSchool (zone-sync-service.ts) por CCT del plantel.
   */
  public async exportContextForPmc(
    cctOrInput?: string | { cct: string }
  ): Promise<CartografiaExportForPmcResult> {
    const rawCct = typeof cctOrInput === 'string' ? cctOrInput : cctOrInput?.cct;
    const cleanCct = (rawCct || '').trim().toUpperCase();
    if (!cleanCct) {
      throw new CartografiaContextProviderError(
        'CCT escolar requerido para exportar contexto territorial hacia el PMC.',
        400
      );
    }

    const zoneContext = await getZoneContextForSchool(cleanCct);
    return {
      ...zoneContext,
      cct: cleanCct,
    };
  }

  /**
   * Comprueba la salud del subsistema Cartografía (Contrato Nivel 2 Plataforma).
   */
  public async healthCheck(): Promise<HealthCheckResult> {
    const checks: Record<string, boolean> = {
      databaseConfigured: Boolean(process.env.DATABASE_URL),
      aiServiceConfigured: Boolean(process.env.GEMINI_API_KEY),
      featureFlagService: typeof isFeatureEnabled === 'function',
    };

    const isAllPassing = Object.values(checks).every(Boolean);

    return {
      status: isAllPassing ? 'healthy' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Retorna métricas del subsistema Cartografía para agregación de plataforma (Contrato Nivel 2).
   */
  public async getMetrics(tenantId: string): Promise<Record<string, unknown>> {
    return {
      programId: this.programId,
      version: this.version,
      tenantId,
      flags: {
        CARTOGRAFIA_ORCHESTRATOR_V2: isFeatureEnabled('CARTOGRAFIA_ORCHESTRATOR_V2'),
      },
    };
  }
}

// Instancia singleton para el Sistema Central de Cartografía V2
export const cartografiaContextProvider = new CartografiaContextProvider();
