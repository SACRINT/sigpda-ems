/**
 * src/app/api/assistant/chat/route.ts
 * SACRINT Systems IA · SAPCU (Sistema de Asistente Pedagógico Contextual Universal)
 * Endpoint de backend seguro para consultas contextuales y copiloto pedagógico.
 */

import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/admin-unified";
import { getTeacherByEmail } from "@/lib/db";
import { sql } from "@/lib/db/client";
import { generateWithRotation } from "@/lib/ai-provider";
import { enforceRateLimit } from "@/lib/security/rate-limiter";
import { logger } from "@/lib/logger";
import type {
  ContextoAsistente,
  PeticionAsistente,
  RespuestaAsistente,
} from "@/types/assistant";
import {
  buildSystemPrompt,
  buildUserPromptWithContext,
  generateQuickActions,
} from "@/lib/assistant/prompt-builder";
import {
  buildCrossProgramContext,
  type CrossProgramRelatedData,
} from "@/lib/assistant/cross-program-context";
import { evaluarContextoPedagogico } from "@/lib/assistant/pedagogical-rules-engine";
import {
  loadZoneAndPmcContext,
  resolveAuthorizedCctForUser,
} from "@/lib/pmc-zone-bridge";

export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json(
        { error: "No autorizado. Inicie sesión para interactuar con SAPCU." },
        { status: 401 }
      );
    }

    // A3: Revocación inmediata de cuentas bloqueadas en sesión
    if (session.user.is_blocked) {
      return NextResponse.json(
        { error: "Cuenta bloqueada", code: "FORBIDDEN" },
        { status: 403 }
      );
    }

    // Resolver docente desde DB para validar bloqueo real (`is_blocked`), rol, CCT y rotación de llaves
    let teacherId: string | undefined;
    let teacherRow: Record<string, unknown> | undefined;
    let teacherSchoolName: string | undefined;
    let teacherRole: string | undefined;
    let teacherLookupFailed = false;

    try {
      let byEmail: Awaited<ReturnType<typeof getTeacherByEmail>> | undefined;
      try {
        byEmail = await getTeacherByEmail(session.user.email);
      } catch {
        byEmail = undefined;
      }
      if (byEmail) {
        teacherRow = byEmail as unknown as Record<string, unknown>;
      } else if (process.env.DATABASE_URL) {
        const db = sql();
        const teachers = await db`
          SELECT id, cct, school_name, role, is_blocked, cct_verified
          FROM teachers
          WHERE LOWER(email) = ${session.user.email.toLowerCase().trim()}
          LIMIT 1
        `;
        teacherRow = teachers[0] as Record<string, unknown> | undefined;
      }

      if (teacherRow?.is_blocked) {
        return NextResponse.json(
          { error: "Cuenta bloqueada", code: "FORBIDDEN" },
          { status: 403 }
        );
      }
      if (typeof teacherRow?.id === "string" && teacherRow.id) {
        teacherId = teacherRow.id;
      }
      if (typeof teacherRow?.school_name === "string" && teacherRow.school_name.trim()) {
        teacherSchoolName = teacherRow.school_name.trim();
      }
      if (typeof teacherRow?.role === "string" && teacherRow.role.trim()) {
        teacherRole = teacherRow.role.trim();
      }
    } catch {
      // Fail-closed para contexto institucional por CCT si falla lectura de DB
      teacherRow = undefined;
      teacherLookupFailed = true;
    }

    // A4: Rate limit en generación IA
    const rateLimited = await enforceRateLimit(req, "ai_generation", {
      userIdentifier: teacherId || session.user.email.toLowerCase().trim(),
    });
    if (rateLimited) return rateLimited;

    const body: PeticionAsistente = await req.json();
    const { mensaje, contexto, historial = [], campoObjetivo } = body;

    if (!mensaje || typeof mensaje !== "string" || !mensaje.trim()) {
      return NextResponse.json(
        { error: "Se requiere un mensaje válido para el asistente pedagógico." },
        { status: 400 }
      );
    }

    const safeContext: ContextoAsistente = contexto || {
      nivel: "media_superior",
      programa: "general",
    };

    const isUserAdmin =
      !teacherLookupFailed && teacherRow
        ? await isAdmin(session.user.email, teacherRole)
        : false;
    const isCctUnverified = !isUserAdmin && teacherRow?.cct_verified === false;
    const cctAuth = isCctUnverified
      ? {
          authorized: false as const,
          cct: "",
          reason: "forbidden_cct" as const,
          rejectedRequestedCct: Boolean(safeContext.plantel?.cct),
          scope: "school" as const,
        }
      : await resolveAuthorizedCctForUser({
          teacher: teacherRow,
          isUserAdmin,
          requestedCct: safeContext.plantel?.cct,
          unauthorizedMode: "fallback_own",
        });

    const effectiveCct = cctAuth.authorized ? cctAuth.cct : "";
    const teacherOwnCct =
      typeof teacherRow?.cct === "string" ? teacherRow.cct.trim().toUpperCase() : "";
    const isAuthorizedCrossCct = Boolean(
      cctAuth.authorized && !cctAuth.rejectedRequestedCct && effectiveCct && effectiveCct !== teacherOwnCct
    );

    // Enriquecer puente transversal con resumen de PMC y Cartografía/PAEC por CCT cuando esté disponible
    let relatedData: CrossProgramRelatedData | undefined;
    let authoritativeCrossSchoolName: string | undefined;
    if (effectiveCct) {
      const { zoneContext, pmcSummary } = await loadZoneAndPmcContext(effectiveCct);

      if (pmcSummary.found && pmcSummary.schoolName) {
        authoritativeCrossSchoolName = pmcSummary.schoolName;
      } else if (zoneContext.found && zoneContext.plantel?.nombre) {
        authoritativeCrossSchoolName = zoneContext.plantel.nombre;
      }

      relatedData = {
        pmcData: pmcSummary.found
          ? pmcSummary
          : { found: false, schoolCct: effectiveCct },
        ...(zoneContext.found && zoneContext.zona
          ? {
              cartografiaData: {
                cct: effectiveCct,
                zona:
                  zoneContext.zona.identificacion?.zonaNumero ||
                  zoneContext.zona.identificacion?.zonaClave,
                promedioAbandono: zoneContext.zona.averages?.promAbandono,
                promedioEficiencia: zoneContext.zona.averages?.promEficiencia,
                problematicasComunes: zoneContext.zona.problematicasComunes,
              },
              ...(zoneContext.plantel?.paecProyecto || zoneContext.plantel?.paecProblematica
                ? {
                    paecData: {
                      projectName: zoneContext.plantel.paecProyecto,
                      problem: zoneContext.plantel.paecProblematica,
                    },
                  }
                : {}),
            }
          : {}),
      };
    }

    const resolvedPlantelNombre =
      cctAuth.rejectedRequestedCct || !cctAuth.authorized
        ? teacherSchoolName
        : isAuthorizedCrossCct
          ? authoritativeCrossSchoolName || safeContext.plantel?.nombre
          : teacherSchoolName || authoritativeCrossSchoolName || safeContext.plantel?.nombre;

    const sanitizedPlantel =
      effectiveCct || resolvedPlantelNombre || safeContext.plantel?.subsistema
        ? {
            ...(safeContext.plantel?.subsistema
              ? { subsistema: safeContext.plantel.subsistema }
              : {}),
            ...(effectiveCct ? { cct: effectiveCct } : {}),
            ...(resolvedPlantelNombre ? { nombre: resolvedPlantelNombre } : {}),
          }
        : undefined;

    const contextWithPlantel: ContextoAsistente = {
      ...safeContext,
      plantel: sanitizedPlantel,
    };

    const crossContext = buildCrossProgramContext(contextWithPlantel, relatedData);

    // 1. Construir Prompts con puente transversal
    const systemPrompt = buildSystemPrompt(crossContext.contexto, crossContext);
    const userPrompt = buildUserPromptWithContext(mensaje, crossContext.contexto, crossContext);

    // 2. Historial de conversación optimizado (máx 8 mensajes)
    const recentHistory = historial.slice(-8);
    const historyText = recentHistory
      .map((h) => `${h.rol === "user" ? "Docente" : "SAPCU"}: ${h.contenido}`)
      .join("\n\n");

    const fullPrompt = historyText
      ? `HISTORIAL DE INTERACCIÓN:\n${historyText}\n\nCONSULTA ACTUAL:\n${userPrompt}`
      : userPrompt;

    // 3. Generación con rotación de claves y fallback a Gemini
    const rawReply = await generateWithRotation(systemPrompt, fullPrompt, teacherId);

    // 4. Evaluación de Calidad Pedagógica
    const evaluacion = evaluarContextoPedagogico(crossContext.contexto, rawReply);

    // 5. Acciones sugeridas dinámicas (incluye acciones transversales)
    const accionesSugeridas = generateQuickActions(crossContext.contexto, crossContext);

    // 6. Detección de texto para inserción directa en el campo objetivo
    let sugerenciaInsercion: { campo: string; texto: string } | undefined;
    if (campoObjetivo || crossContext.contexto.campoEnFoco) {
      const target = campoObjetivo || crossContext.contexto.campoEnFoco || "";
      sugerenciaInsercion = {
        campo: target,
        texto: rawReply.trim(),
      };
    }

    const responseData: RespuestaAsistente = {
      mensaje: rawReply,
      accionesSugeridas,
      sugerenciaInsercion,
      validacionesPedagogicas: evaluacion.reglas.map((r) => ({
        nivel: r.valido ? "info" : "warning",
        criterio: r.criterio,
        mensaje: r.observaciones.join(" ") || r.sugerenciasMejora.join(" "),
      })),
    };

    return NextResponse.json({
      success: true,
      ...responseData,
      contextoTransversal: {
        programaActivo: crossContext.activeProgram.id,
        programasVinculados: crossContext.relatedProgramIds,
        notasIntegracion: crossContext.integrationNotes,
        pmcEncontrado: Boolean(relatedData?.pmcData?.found),
        cct: effectiveCct || undefined,
      },
    });
  } catch (error: unknown) {
    logger.error("Error en endpoint /api/assistant/chat:", error);
    return NextResponse.json(
      { error: "Error inesperado en SAPCU", success: false },
      { status: 500 }
    );
  }
}
