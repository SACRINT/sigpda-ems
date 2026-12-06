/**
 * pmc-statistics-parser.ts
 * Parser oficial de datos estadísticos Formato 911.7G / F11C / EDIEMS / ESA — SEMS Puebla (SIGPDA-EMS)
 * 
 * Procesa la matriz oficial de estadísticas escolares (911.7G, F11C, EDIEMS, ESA y metas de zona)
 * extrayendo matrícula, calificaciones, aprobación, abandono y eficiencia terminal.
 * Calcula promedios de zona, brechas diagnósticas e inyecta la línea base real al PMC.
 */

import type {
  PmcStatisticalContext,
  PmcStatisticalPlantel,
  PmcStatisticalZona,
} from '@/types/pmc';
import { logger } from '@/lib/logger';
import {
  readExcelSheetsSafe,
  UnsafeExcelError,
} from '@/lib/security/safe-excel';

export interface ParsePmcOptions {
  targetCct?: string;
  targetSchoolName?: string;
  zonaNumero?: string;
  cicloEscolar?: string;
}

export interface ParsePmcResult {
  success: boolean;
  context?: PmcStatisticalContext;
  allPlanteles: PmcStatisticalPlantel[];
  zona?: PmcStatisticalZona;
  error?: string;
}

/**
 * Normaliza encabezados para búsqueda flexible sin importar tildes o mayúsculas.
 */
function normalizeHeader(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Parsea de forma asíncrona y segura un buffer `.xlsx`/`.csv` (vía `exceljs`, sin `xlsx`)
 * o una matriz de filas JSON ya extraída.
 */
export async function parsePmcStatisticsFromWorkbook(
  input: Buffer | Uint8Array | ArrayBuffer | unknown[],
  options?: ParsePmcOptions & { filename?: string }
): Promise<ParsePmcResult> {
  if (Array.isArray(input)) {
    return parsePmcStatistics(input as unknown[][], options);
  }

  try {
    const workbook = await readExcelSheetsSafe(input, {
      filename: options?.filename,
    });

    if (workbook.sheets.length === 0) {
      return { success: false, allPlanteles: [], error: 'El archivo Excel no contiene hojas válidas.' };
    }

    const targetSheet =
      workbook.sheets.find((sheet) => {
        const n = normalizeHeader(sheet.name);
        return (
          n.includes('puntodepartida') ||
          n.includes('911') ||
          n.includes('f11') ||
          n.includes('metas')
        );
      }) || workbook.sheets[0];

    return parsePmcStatistics(targetSheet.rows, options);
  } catch (err) {
    if (err instanceof UnsafeExcelError) {
      return { success: false, allPlanteles: [], error: err.message };
    }
    logger.error('[pmc-statistics-parser] Error leyendo libro Excel:', err);
    return {
      success: false,
      allPlanteles: [],
      error: err instanceof Error ? err.message : 'Error al procesar el archivo Excel.',
    };
  }
}

/**
 * Parsea de forma síncrona una matriz 2D de filas ya extraídas de 911/F11.
 * Para buffers `.xlsx`/`.csv`, usar `parsePmcStatisticsFromWorkbook` (powered by `exceljs`).
 */
export function parsePmcStatistics(
  input: unknown[][],
  options?: ParsePmcOptions
): ParsePmcResult {
  try {
    const rows: unknown[][] = Array.isArray(input) ? input : [];

    if (!rows || rows.length === 0) {
      return { success: false, allPlanteles: [], error: 'La hoja de datos está vacía.' };
    }

    // Mapeo de columnas oficiales y asignaturas F11
    let headerRowIndex = -1;
    const colMap: Record<string, number> = {};
    const subjectCols: { name: string; colIdx: number }[] = [];

    for (let i = 0; i < Math.min(rows.length, 15); i++) {
      const row = rows[i] || [];
      const rowNormalized = row.map((cell) => normalizeHeader(String(cell || '')));

      const hasCct = rowNormalized.some((h) => h === 'cct');
      const hasEscuela = rowNormalized.some((h) => h.includes('escuela') || h.includes('plantel') || h.includes('nombre'));
      const hasMatricula = rowNormalized.some((h) => h.includes('matricula'));

      if (hasCct || (hasEscuela && hasMatricula)) {
        headerRowIndex = i;
        rowNormalized.forEach((h, colIdx) => {
          const rawHeader = String(row[colIdx] || '').trim();
          if (h === 'cct') colMap['cct'] = colIdx;
          else if (h.includes('escuela') || h.includes('nombre') || h.includes('plantel')) colMap['nombre'] = colIdx;
          else if (h === 'turno' || h === 't') colMap['turno'] = colIdx;
          
          // ── 1. Formato 911.7G (Fin de Cursos / Inicio) ─────────────────────
          else if (h.includes('matricula')) colMap['matricula'] = colIdx;
          else if (h.includes('egresad')) colMap['egresados'] = colIdx;
          else if (h.includes('baja')) colMap['bajasDefinitivas'] = colIdx;
          else if (h.includes('eficiencia') || h.includes('terminal')) colMap['eficiencia'] = colIdx;
          else if (h.includes('abandono') || h.includes('desercion')) colMap['abandono'] = colIdx;
          else if (h.includes('numero') && h.includes('reprob')) colMap['reprobados'] = colIdx;
          else if (h.includes('numero') && h.includes('aprob')) colMap['estudiantesAprobados'] = colIdx;
          
          // ── 2. Formato F11C (Control Escolar / Calificaciones por Alumno/Materia) ──
          else if (h.includes('promedio') || h.includes('calificacion') || (h.includes('resultado') && h.includes('evaluac'))) {
            colMap['calificaciones'] = colIdx;
          }
          else if (h.includes('aprob') && !colMap['aprobacion']) colMap['aprobacion'] = colIdx;
          else if (h.includes('reprob') && !colMap['reprobacion']) colMap['reprobacion'] = colIdx;
          else if (
            h.includes('matemat') || h.includes('lengua') || h.includes('comunic') ||
            h.includes('cienc') || h.includes('quimic') || h.includes('fisic') ||
            h.includes('social') || h.includes('human') || h.includes('digit') ||
            h.includes('ingl') || h.includes('asigna') || h.includes('materia')
          ) {
            subjectCols.push({ name: rawHeader || `Asignatura ${colIdx}`, colIdx });
          }

          // ── 3. Evaluaciones Externas SEMS (independientes del F11) ──────────
          else if (h.includes('ediems') && h.includes('pre')) colMap['ediemsPre'] = colIdx;
          else if (h.includes('ediems') && h.includes('post')) colMap['ediemsPost'] = colIdx;
          else if (h.includes('esa') && h.includes('pre')) colMap['esaPre'] = colIdx;
          else if (h.includes('esa') && h.includes('post')) colMap['esaPost'] = colIdx;
        });
        break;
      }
    }

    if (headerRowIndex === -1) {
      return { success: false, allPlanteles: [], error: 'No se identificaron columnas válidas (CCT, Escuela, Matrícula).' };
    }

    // Extraer datos de los planteles
    const allPlanteles: PmcStatisticalPlantel[] = [];

    for (let r = headerRowIndex + 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row || row.length === 0) continue;

      const cctRaw = colMap['cct'] !== undefined
        ? String(row[colMap['cct']] || '').trim().toUpperCase()
        : '';
      const nombreRaw = colMap['nombre'] !== undefined
        ? String(row[colMap['nombre']] || '').trim()
        : '';

      // Ignorar filas de totales, promedios o vacías
      if (!cctRaw && !nombreRaw) continue;
      if (nombreRaw.toLowerCase().includes('total') || nombreRaw.toLowerCase().includes('promedio')) continue;
      if (cctRaw.toLowerCase().includes('total') || cctRaw.toLowerCase().includes('promedio')) continue;

      // Guard de CCT oficial: si la matriz tiene columna CCT, todo plantel válido debe llevar una Clave de Centro
      // de Trabajo no vacía con formato oficial (2 dígitos + 3+ alfanuméricos); descarta filas-footer ("Fuente:...",
      // notas al pie, firmas de supervisor) que carecen de CCT legítimo.
      // Sin columna CCT no hay nada que validar y el guard descartaría también los planteles legítimos (F-R19-01).
      if (colMap['cct'] !== undefined && (!cctRaw || !/^\d{2}[A-Z0-9]{3,}/i.test(cctRaw))) continue;

      let matricula: number | undefined = undefined;
      if (colMap['matricula'] !== undefined) {
        const rawMat = String(row[colMap['matricula']] ?? '').replace(/[^0-9.]/g, '');
        const parsedMat = parseFloat(rawMat);
        if (!isNaN(parsedMat) && parsedMat >= 0) {
          matricula = parsedMat;
        }
      }
      if (matricula !== undefined && matricula <= 0 && !cctRaw.startsWith('21')) continue;

      // ── Datos 911.7G ──
      const egresados = colMap['egresados'] !== undefined ? parseInt(String(row[colMap['egresados']] || '0').replace(/[^0-9]/g, ''), 10) || undefined : undefined;
      const bajasDefinitivas = colMap['bajasDefinitivas'] !== undefined ? parseInt(String(row[colMap['bajasDefinitivas']] || '0').replace(/[^0-9]/g, ''), 10) || undefined : undefined;
      const estudiantesAprobados = colMap['estudiantesAprobados'] !== undefined ? parseInt(String(row[colMap['estudiantesAprobados']] || '0').replace(/[^0-9]/g, ''), 10) || undefined : undefined;
      const estudiantesReprobados = colMap['reprobados'] !== undefined ? parseInt(String(row[colMap['reprobados']] || '0').replace(/[^0-9]/g, ''), 10) || undefined : undefined;

      // Fórmulas oficiales de Eficiencia Terminal y Abandono
      // Nota H-046: La Eficiencia Terminal es un indicador GENERACIONAL oficial (% egresados sobre matrícula inicial de cohorte).
      // NUNCA debe recalcularse dividiendo egresados entre matrícula del ciclo escolar vigente (en multigrado subvalúa a ~30%).
      // Si la columna oficial no viene en la matriz o viene vacía, no se sintetiza con fórmula defectuosa.
      const rawEficiencia = colMap['eficiencia'] !== undefined ? String(row[colMap['eficiencia']] || '').replace(/[^0-9.]/g, '') : '';
      const parsedEficiencia = parseFloat(rawEficiencia);
      const eficienciaTerminal = !isNaN(parsedEficiencia) && parsedEficiencia >= 0 ? parsedEficiencia : undefined;

      let abandono: number | undefined = undefined;
      if (colMap['abandono'] !== undefined) {
        const rawAb = String(row[colMap['abandono']] || '').replace(/[^0-9.]/g, '');
        const parsedAb = parseFloat(rawAb);
        if (!isNaN(parsedAb) && parsedAb >= 0) {
          abandono = parsedAb;
        }
      }
      if (abandono === undefined && bajasDefinitivas !== undefined && matricula !== undefined && matricula > 0) {
        abandono = parseFloat(((bajasDefinitivas / matricula) * 100).toFixed(2));
      }

      // ── Datos F11C (Control Escolar) ──
      let promedioCalificaciones: number | undefined = undefined;
      if (colMap['calificaciones'] !== undefined) {
        const rawCal = String(row[colMap['calificaciones']] || '').replace(/[^0-9.]/g, '');
        const parsedCal = parseFloat(rawCal);
        if (!isNaN(parsedCal) && parsedCal >= 0) {
          promedioCalificaciones = parsedCal;
        }
      }

      let aprobadosPorcentaje: number | undefined = undefined;
      if (colMap['aprobacion'] !== undefined) {
        const rawAp = String(row[colMap['aprobacion']] || '').replace(/[^0-9.]/g, '');
        const parsedAp = parseFloat(rawAp);
        if (!isNaN(parsedAp) && parsedAp >= 0) {
          aprobadosPorcentaje = parsedAp;
        }
      } else if (estudiantesAprobados !== undefined && matricula !== undefined && matricula > 0) {
        aprobadosPorcentaje = parseFloat(((estudiantesAprobados / matricula) * 100).toFixed(2));
      }

      let reprobacion: number | undefined = undefined;
      if (aprobadosPorcentaje !== undefined) {
        reprobacion = Math.max(0, parseFloat((100 - aprobadosPorcentaje).toFixed(2)));
      } else if (colMap['reprobacion'] !== undefined) {
        const rawRep = String(row[colMap['reprobacion']] || '').replace(/[^0-9.]/g, '');
        const parsedRep = parseFloat(rawRep);
        if (!isNaN(parsedRep) && parsedRep >= 0) {
          reprobacion = parsedRep;
        }
      } else if (estudiantesReprobados !== undefined && matricula !== undefined && matricula > 0) {
        reprobacion = parseFloat(((estudiantesReprobados / matricula) * 100).toFixed(2));
      }

      // Extraer promedios por asignatura si existen columnas específicas
      const promediosPorAsignatura: Record<string, number> = {};
      for (const sc of subjectCols) {
        const val = parseFloat(String(row[sc.colIdx] || '').replace(/[^0-9.]/g, ''));
        if (!isNaN(val) && val > 0 && val <= 100) {
          promediosPorAsignatura[sc.name] = val;
        }
      }

      // Si no había columna de promedio general pero sí materias, promediar
      if (!promedioCalificaciones && Object.keys(promediosPorAsignatura).length > 0) {
        const vals = Object.values(promediosPorAsignatura);
        promedioCalificaciones = parseFloat((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
      }

      allPlanteles.push({
        cct: cctRaw || '21EBH0000X',
        nombre: nombreRaw || 'Plantel sin nombre',
        turno: colMap['turno'] !== undefined ? String(row[colMap['turno']] || 'MATUTINO').trim().toUpperCase() : 'MATUTINO',
        // 911.7G
        matricula,
        egresados,
        bajasDefinitivas,
        aprobados: estudiantesAprobados,
        reprobados: estudiantesReprobados,
        eficienciaTerminal,
        abandono,
        reprobacion,
        // F11C
        promedioGeneral: promedioCalificaciones,
        promediosPorAsignatura,
        aprobadosPorcentaje,
        reprobadosPorcentaje: reprobacion,
        estudiantesAprobados,
        promedioCalificaciones,
        // Evaluaciones externas SEMS
        ediemsPre: colMap['ediemsPre'] !== undefined ? parseFloat(String(row[colMap['ediemsPre']] || '0')) || undefined : undefined,
        ediemsPost: colMap['ediemsPost'] !== undefined ? parseFloat(String(row[colMap['ediemsPost']] || '0')) || undefined : undefined,
        esaPre: colMap['esaPre'] !== undefined ? parseFloat(String(row[colMap['esaPre']] || '0')) || undefined : undefined,
        esaPost: colMap['esaPost'] !== undefined ? parseFloat(String(row[colMap['esaPost']] || '0')) || undefined : undefined,
      });
    }

    if (allPlanteles.length === 0) {
      return { success: false, allPlanteles: [], error: 'No se encontraron registros de escuelas válidos en la hoja.' };
    }

    // Calcular estadísticas globales de zona (excluyendo planteles con matrícula <= 0 para no distorsionar benchmarks)
    const plantelesZonaValidos = allPlanteles.filter((p) => p.matricula !== undefined && p.matricula > 0);
    const totalPlanteles = allPlanteles.length;
    const plantelesConMatricula = allPlanteles.filter((p) => p.matricula !== undefined);
    const matriculaTotal = plantelesConMatricula.length > 0
      ? plantelesConMatricula.reduce((acc, p) => acc + (p.matricula ?? 0), 0)
      : undefined;

    const plantelesConAbandono = plantelesZonaValidos.filter((p) => p.abandono !== undefined);
    const sumaAbandono = plantelesConAbandono.reduce((acc, p) => acc + (p.abandono ?? 0), 0);
    const promedioAbandono = plantelesConAbandono.length > 0 ? parseFloat((sumaAbandono / plantelesConAbandono.length).toFixed(2)) : undefined;

    const plantelesConEficiencia = plantelesZonaValidos.filter((p) => p.eficienciaTerminal !== undefined && p.eficienciaTerminal >= 0);
    const sumaEficiencia = plantelesConEficiencia.reduce((acc, p) => acc + (p.eficienciaTerminal ?? 0), 0);
    const promedioEficiencia = plantelesConEficiencia.length > 0 ? parseFloat((sumaEficiencia / plantelesConEficiencia.length).toFixed(2)) : undefined;

    const plantelesConReprobacion = plantelesZonaValidos.filter((p) => p.reprobacion !== undefined);
    const sumaReprobacion = plantelesConReprobacion.reduce((acc, p) => acc + (p.reprobacion ?? 0), 0);
    const promedioReprobacion = plantelesConReprobacion.length > 0 ? parseFloat((sumaReprobacion / plantelesConReprobacion.length).toFixed(2)) : undefined;

    const plantelesConProm = plantelesZonaValidos.filter((p) => p.promedioCalificaciones !== undefined);
    const sumaProm = plantelesConProm.reduce((acc, p) => acc + (p.promedioCalificaciones ?? 0), 0);
    const promedioCalificaciones = plantelesConProm.length > 0 ? parseFloat((sumaProm / plantelesConProm.length).toFixed(2)) : undefined;

    // Buscar el plantel objetivo si se especificó CCT o nombre
    const targetCct = (options?.targetCct || '').trim().toUpperCase();
    const targetName = (options?.targetSchoolName || '').trim().toLowerCase();

    let targetPlantel = allPlanteles.find((p) => {
      if (targetCct && p.cct === targetCct) return true;
      if (targetName && p.nombre.toLowerCase().includes(targetName)) return true;
      return false;
    });

    // Si no se encuentra objetivo específico, tomar el primer plantel representativo
    if (!targetPlantel && allPlanteles.length > 0) {
      targetPlantel = allPlanteles[0];
    }

    // Calcular brechas para el plantel seleccionado
    const targetAb = targetPlantel?.abandono;
    const brechaAbandono = typeof targetAb === 'number' && promedioAbandono !== undefined
      ? parseFloat((targetAb - promedioAbandono).toFixed(2))
      : undefined;

    const targetET = targetPlantel?.eficienciaTerminal;
    const brechaEficiencia = typeof targetET === 'number' && promedioEficiencia !== undefined
      ? parseFloat((targetET - promedioEficiencia).toFixed(2))
      : undefined;

    const targetRep = targetPlantel?.reprobacion;
    const brechaReprobacion = typeof targetRep === 'number' && promedioReprobacion !== undefined
      ? parseFloat((targetRep - promedioReprobacion).toFixed(2))
      : undefined;

    const observaciones: string[] = [];
    let prioridad: 'alta' | 'media' | 'baja' = 'media';

    if (brechaAbandono !== undefined && brechaAbandono > 3) {
      observaciones.push(`Abandono escolar (${targetPlantel?.abandono}%) está ${brechaAbandono}% por encima de la media de zona (${promedioAbandono}%). Requiere alerta temprana.`);
      prioridad = 'alta';
    } else if (brechaAbandono !== undefined && brechaAbandono < -2) {
      observaciones.push(`Favorable retención estudiantil: abandono está ${Math.abs(brechaAbandono)}% por debajo de la media regional.`);
    }

    if (brechaEficiencia !== undefined && brechaEficiencia < -5) {
      observaciones.push(`Eficiencia terminal (${targetPlantel?.eficienciaTerminal}%) sensiblemente inferior al promedio de zona (${promedioEficiencia}%).`);
      prioridad = 'alta';
    }

    if (brechaReprobacion !== undefined && brechaReprobacion > 5) {
      observaciones.push(`Índice de reprobación (${targetPlantel?.reprobacion}%) exige estrategias urgentes de nivelación didáctica y evaluación formativa.`);
      prioridad = 'alta';
    }

    if (observaciones.length === 0) {
      observaciones.push('Indicadores del plantel en rango de estabilidad respecto a la media de la zona escolar.');
      prioridad = 'baja';
    }

    const zonaSummary: PmcStatisticalZona = {
      zonaNumero: options?.zonaNumero,
      totalPlanteles,
      matriculaTotal,
      promedioAbandono,
      promedioEficiencia,
      promedioReprobacion,
      promedioCalificaciones,
      brechasDiagnostico: {
        brechaAbandonoVsZona: brechaAbandono,
        brechaEficienciaVsZona: brechaEficiencia,
        brechaReprobacionVsZona: brechaReprobacion,
        prioridadIntervencion: prioridad,
        observaciones,
      },
    };

    const context: PmcStatisticalContext = {
      fuente: 'matriz_combinada_excel',
      plantel: targetPlantel!,
      zona: zonaSummary,
      cicloEscolar: options?.cicloEscolar || '2026-2027',
      parsedAt: new Date().toISOString(),
    };

    return {
      success: true,
      context,
      allPlanteles,
      zona: zonaSummary,
    };
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : 'Error al procesar el archivo estadístico.';
    logger.error('Error al parsear estadísticas escolares PMC/911/F11:', error);
    return { success: false, allPlanteles: [], error: errMsg };
  }
}
