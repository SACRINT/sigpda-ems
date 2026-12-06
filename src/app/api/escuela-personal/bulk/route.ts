import { NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { DIRECTIVO_ROLES, guardRole } from '@/lib/rbac';
import { normalizarCargo } from '@/lib/utils/normalize';
import { logger } from '@/lib/logger';

export async function POST(req: Request) {
  try {
    const guard = await guardRole(DIRECTIVO_ROLES);
    if (!guard.ok) return guard.response;
    const directorId = guard.context.teacher.id as string;

    const body = await req.json();
    const { personal } = body;

    if (!Array.isArray(personal) || personal.length === 0) {
      return NextResponse.json({ error: 'No se recibieron datos de personal para importar' }, { status: 400 });
    }

    let insertados = 0;
    let actualizados = 0;
    const errores: string[] = [];

    for (let i = 0; i < personal.length; i++) {
      const p = personal[i];
      const nom = (p.nombre || '').trim();
      const apP = (p.apellidoPaterno || '').trim();
      const apM = (p.apellidoMaterno || '').trim();
      const cargoNorm = normalizarCargo(p.cargo);

      if (!nom || !apP) {
        errores.push(`Fila ${i + 1}: Nombre o Apellido Paterno faltante (${nom} ${apP})`);
        continue;
      }

      let horas = Number(p.horasBase ?? p.horas ?? p.horasAsignadas);
      if (isNaN(horas) || horas < 0) {
        horas = cargoNorm === 'DOCENTE' ? 20 : 0;
      }
      if (horas > 50) horas = 50;

      const emailDoc = (p.email || '').trim() || null;

      try {
        const res = await sql()`
          INSERT INTO escuela_personal
            (director_id, nombre, apellido_paterno, apellido_materno, email, cargo, horas_base, activo)
          VALUES
            (${directorId}::uuid, ${nom}, ${apP}, ${apM || null}, ${emailDoc}, ${cargoNorm}, ${horas}, TRUE)
          ON CONFLICT (director_id, nombre, apellido_paterno) DO UPDATE SET
            apellido_materno = COALESCE(EXCLUDED.apellido_materno, escuela_personal.apellido_materno),
            email            = COALESCE(EXCLUDED.email, escuela_personal.email),
            cargo            = EXCLUDED.cargo,
            horas_base       = EXCLUDED.horas_base,
            activo           = TRUE
          RETURNING (xmax = 0) AS es_nuevo
        `;

        if (res.length > 0) {
          if (res[0].es_nuevo) {
            insertados++;
          } else {
            actualizados++;
          }
        }
      } catch (err: any) {
        logger.error(`[bulk personal] Error fila ${i + 1}:`, err);
        errores.push(`Fila ${i + 1} (${nom} ${apP}): ${err.message || 'Error en BD'}`);
      }
    }

    // Obtener la lista completa y actualizada de personal activo
    let rows: any[] = [];
    try {
      rows = await sql()`
        SELECT id::text, nombre, apellido_paterno, apellido_materno, cargo, horas_base, email
        FROM escuela_personal
        WHERE director_id = ${directorId}::uuid AND activo = TRUE
        ORDER BY apellido_paterno ASC, nombre ASC
      `;
    } catch (e) {
      logger.warn('[escuela-personal bulk POST] Error consultando lista final:', e);
    }

    const personalFormateado = rows.map((p: any) => ({
      id: p.id,
      nombre: p.nombre || '',
      apellidoPaterno: p.apellido_paterno || '',
      apellidoMaterno: p.apellido_materno || '',
      cargo: p.cargo || 'DOCENTE',
      horasAsignadas: p.horas_base || (p.cargo === 'DOCENTE' ? 20 : 0),
      email: p.email || '',
    }));

    return NextResponse.json({
      success: true,
      totalProcesados: personal.length,
      insertados,
      actualizados,
      errores,
      docentes: personalFormateado,
    });
  } catch (err: any) {
    logger.error('[escuela-personal bulk POST]', err);
    return NextResponse.json({ error: 'Error interno del servidor al procesar la carga masiva' }, { status: 500 });
  }
}
