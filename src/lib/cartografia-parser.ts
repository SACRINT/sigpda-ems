/**
 * cartografia-parser.ts
 * Parser e integrador oficial para la Cartografía de Zona Escolar
 * SIGPDA-EMS · MCCEMS Puebla 2026-2027
 * 
 * Integra:
 * - Matriz de Zona Escolar 911 / F11 / Estadística Oficial (vía pmc-statistics-parser)
 * - Proyectos PAEC de los planteles de la zona (capa cualitativa territorial)
 * - Estructuración de los 5 Momentos Oficiales
 */

import { parsePmcStatisticsFromWorkbook, type ParsePmcResult } from './pmc-statistics-parser';
import type {
  CartografiaPlantelItem,
  CartografiaMomento1Conocer,
  CartografiaMomento2Organizar,
} from '@/types/cartografia';
import { sql } from './db';
import { logger } from './logger';
import { formatZoneMetric } from './zone-metric-format';

export interface ParseCartografiaOptions {
  zonaNumero?: string;
  zonaClave?: string;
  supervisorName?: string;
  municipioSede?: string;
  municipiosAtiende?: string;
  subsistema?: string;
  cicloEscolar?: string;
  atps?: string[];
  linkDbPaec?: boolean;
}

/**
 * Parsea el archivo de zona y construye los Momentos 1 y 2 con capas cuantitativa y cualitativa.
 */
export async function parseCartografiaMatriz(
  input: Buffer | Uint8Array | ArrayBuffer | unknown[],
  options?: ParseCartografiaOptions
): Promise<{
  success: boolean;
  momento1: CartografiaMomento1Conocer;
  momento2: CartografiaMomento2Organizar;
  error?: string;
}> {
  try {
    const statsResult: ParsePmcResult = await parsePmcStatisticsFromWorkbook(
      input as Parameters<typeof parsePmcStatisticsFromWorkbook>[0],
      {
        zonaNumero: options?.zonaNumero || '000',
        cicloEscolar: options?.cicloEscolar || '2026-2027',
      }
    );

    if (!statsResult.success || statsResult.allPlanteles.length === 0) {
      return {
        success: false,
        momento1: { planteles: [], matriculaTotalZona: 0, municipiosCobertura: [], sedesPlanteles: [], caracterizacionInicial: '' },
        momento2: {
          capaCuantitativa: { promedioAbandonoZona: undefined, promedioEficienciaZona: undefined, promedioAprovechamientoZona: undefined, promedioReprobacionZona: undefined, matriculaTotal: 0, plantelesAtencionPrioritaria: [], resumenEstadistico911F11: '' },
          capaCualitativa: { problematicasComunes: [], factoresContextuales: [], vinculacionPaecZona: [], desafiosSocioeconomicos: '' },
        },
        error: statsResult.error || 'No se pudieron extraer planteles del archivo de zona.',
      };
    }

    const ccts = statsResult.allPlanteles.map((p) => p.cct);
    
    // Consultar proyectos PAEC de la base de datos para la capa cualitativa si está habilitado
    const paecMap: Record<string, { projectName: string; problem: string }> = {};
    if (options?.linkDbPaec !== false) {
      try {
        const db = sql();
        const paecRows = await db`
          SELECT school_context->>'cct' as cct, project_name, problem_statement
          FROM paec_projects
          WHERE school_context->>'cct' = ANY(${ccts})
          ORDER BY updated_at DESC
        `;
        for (const row of paecRows) {
          if (row.cct && !paecMap[row.cct.toUpperCase()]) {
            paecMap[row.cct.toUpperCase()] = {
              projectName: row.project_name || 'Proyecto Comunitario',
              problem: row.problem_statement || 'Problemática comunitaria registrada',
            };
          }
        }
      } catch (err) {
        logger.warn('[CartografiaParser] No se pudieron enlazar proyectos PAEC de la BD:', err);
      }
    }

    // Construir lista estructurada de planteles
    const planteles: CartografiaPlantelItem[] = statsResult.allPlanteles.map((p, idx) => {
      const paecInfo = paecMap[p.cct.toUpperCase()];
      return {
        no: idx + 1,
        cct: p.cct,
        nombre: p.nombre,
        localidad: 'Comunidad escolar',
        municipio: options?.municipioSede || 'Región Sierra Norte',
        turno: p.turno || 'MATUTINO',
        matricula: p.matricula,
        egresados: p.egresados,
        bajasDefinitivas: p.bajasDefinitivas,
        eficienciaTerminal: p.eficienciaTerminal,
        abandono: p.abandono,
        reprobacion: p.reprobacion,
        promedioGeneral: p.promedioGeneral ?? p.promedioCalificaciones,
        paecProyecto: paecInfo?.projectName || 'Proyecto Comunitario PAEC en proceso',
        paecProblematica: paecInfo?.problem || 'Retos socioformativos del entorno local',
        ubicacion: `${p.nombre} (${p.cct})`,
      };
    });

    const matriculaTotalZona = planteles.reduce((sum, p) => sum + (p.matricula ?? 0), 0);
    const sedesPlanteles = planteles.map((p) => `${p.nombre} [${p.cct}]`);
    const municipiosCobertura = Array.from(new Set(planteles.map((p) => p.municipio).filter(Boolean)));

    // Momento 1: Conocer
    const momento1: CartografiaMomento1Conocer = {
      planteles,
      matriculaTotalZona,
      municipiosCobertura: municipiosCobertura.length > 0 ? municipiosCobertura : ['Venustiano Carranza', 'Francisco Z. Mena', 'Pantepec', 'Jalpan'],
      sedesPlanteles,
      caracterizacionInicial: `Zona escolar integrada por ${planteles.length} planteles con una matrícula total atendida de ${matriculaTotalZona} estudiantes en el ciclo escolar ${options?.cicloEscolar || '2026-2027'}.`,
    };

    // Momento 2: Organizar (Capa Cuantitativa + Capa Cualitativa)
    const zonaData = statsResult.zona;

    const plantelesConEficiencia = planteles.filter((p) => p.eficienciaTerminal !== undefined && p.eficienciaTerminal >= 0);
    const promEficiencia = zonaData?.promedioEficiencia ?? (plantelesConEficiencia.length > 0
      ? parseFloat((plantelesConEficiencia.reduce((a, b) => a + (b.eficienciaTerminal ?? 0), 0) / plantelesConEficiencia.length).toFixed(2))
      : undefined);

    const plantelesConAbandono = planteles.filter((p) => p.abandono !== undefined);
    const promAbandono = zonaData?.promedioAbandono ?? (plantelesConAbandono.length > 0
      ? parseFloat((plantelesConAbandono.reduce((a, b) => a + (b.abandono ?? 0), 0) / plantelesConAbandono.length).toFixed(2))
      : undefined);
    const plantelesConReprobacion = planteles.filter((p) => p.reprobacion !== undefined);
    const promReprobacion = zonaData?.promedioReprobacion ?? (plantelesConReprobacion.length > 0
      ? parseFloat((plantelesConReprobacion.reduce((a, b) => a + (b.reprobacion ?? 0), 0) / plantelesConReprobacion.length).toFixed(2))
      : undefined);
    const plantelesConPromedio = planteles.filter((p) => p.promedioGeneral !== undefined);
    const promAprovechamiento = zonaData?.promedioCalificaciones ?? (plantelesConPromedio.length > 0
      ? parseFloat((plantelesConPromedio.reduce((a, b) => a + (b.promedioGeneral ?? 0), 0) / plantelesConPromedio.length).toFixed(2))
      : undefined);

    const plantelesAtencionPrioritaria = planteles
      .filter((p) => (p.abandono !== undefined && promAbandono !== undefined && p.abandono > promAbandono + 3) || (p.eficienciaTerminal !== undefined && promEficiencia !== undefined && p.eficienciaTerminal < promEficiencia - 5))
      .map((p) => `${p.nombre} (Abandono: ${formatZoneMetric(p.abandono, { pct: true })}, ET: ${formatZoneMetric(p.eficienciaTerminal, { pct: true })})`);

    const momento2: CartografiaMomento2Organizar = {
      capaCuantitativa: {
        promedioAbandonoZona: promAbandono,
        promedioEficienciaZona: promEficiencia,
        promedioAprovechamientoZona: promAprovechamiento,
        promedioReprobacionZona: promReprobacion,
        matriculaTotal: matriculaTotalZona,
        plantelesAtencionPrioritaria,
        resumenEstadistico911F11: `Análisis consolidado de la Zona Escolar: Promedio de Abandono Escolar en ${plantelesConAbandono.length > 0 ? `${promAbandono}%` : 'N/D'}, Eficiencia Terminal en ${promEficiencia !== undefined ? `${promEficiencia}%` : 'N/D'}, Aprovechamiento Escolar General en ${plantelesConPromedio.length > 0 ? `${promAprovechamiento}` : 'N/D'} y Reprobación en ${plantelesConReprobacion.length > 0 ? `${promReprobacion}%` : 'N/D'}.`,
      },
      capaCualitativa: {
        problematicasComunes: [
          'Vulnerabilidad económica que impulsa el trabajo estudiantil vespertino o estacional.',
          'Dificultades de transporte y dispersión geográfica entre comunidades de procedencia y planteles.',
          'Brechas de conectividad digital e infraestructura tecnológica en hogares rurales.',
          'Rezago en pensamiento matemático y comunicación detectado en evaluaciones de diagnóstico inicial.',
        ],
        factoresContextuales: [
          'Actividades agropecuarias y comerciales locales predominantes en la región.',
          'Migración flotante y dinámicas familiares con jefatura monoparental.',
          'Presencia de saberes comunitarios y recursos bioculturales recuperables vía proyectos PAEC.',
        ],
        vinculacionPaecZona: planteles.map((p) => `${p.nombre}: ${p.paecProyecto} (${p.paecProblematica})`),
        desafiosSocioeconomicos: 'Dispersión territorial con tiempos prolongados de traslado, afectando la puntualidad y elevando el riesgo de deserción en los primeros semestres.',
      },
    };

    return {
      success: true,
      momento1,
      momento2,
    };
  } catch (error: unknown) {
    logger.error('[CartografiaParser] Error al procesar matriz de zona:', error);
    return {
      success: false,
      momento1: { planteles: [], matriculaTotalZona: 0, municipiosCobertura: [], sedesPlanteles: [], caracterizacionInicial: '' },
      momento2: {
        capaCuantitativa: { promedioAbandonoZona: undefined, promedioEficienciaZona: undefined, promedioAprovechamientoZona: undefined, promedioReprobacionZona: undefined, matriculaTotal: 0, plantelesAtencionPrioritaria: [], resumenEstadistico911F11: '' },
        capaCualitativa: { problematicasComunes: [], factoresContextuales: [], vinculacionPaecZona: [], desafiosSocioeconomicos: '' },
      },
      error: error instanceof Error ? error.message : 'Error desconocido al parsear la matriz de zona.',
    };
  }
}
