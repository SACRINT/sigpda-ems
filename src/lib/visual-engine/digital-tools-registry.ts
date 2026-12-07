/**
 * digital-tools-registry.ts — Catálogo Maestro y Motor de Herramientas Digitales MCCEMS
 * SIGPDA-EMS · SEMS Puebla MCCEMS 2026-2027
 *
 * Capa de integración digital para el Cuaderno de Trabajo Activo:
 * 1. Catálogo homologado de 12 simuladores y herramientas digitales normadas en el MCCEMS.
 * 2. Generador de códigos QR nítidos en raster PNG (128x128) para incrustación directa a 14x14mm.
 * 3. Selector heurístico de pertinencia didáctica por asignatura, título y texto de la misión.
 */

import QRCode from 'qrcode';

export interface DigitalTool {
  id: string;
  name: string;
  url: string;
  description: string;
  platforms: ('Web' | 'Android' | 'iOS' | 'Offline')[];
  requiresAccount: boolean;
  subjectAffinity: string[];
  relevanceKeywords: string[];
  /** Si es true, la herramienta SOLO puede seleccionarse si la asignatura coincide con `subjectAffinity`. */
  requireSubjectAffinity?: boolean;
  /** Asignaturas donde esta herramienta queda explícitamente prohibida (anti-contaminación cross-domain). */
  excludedSubjects?: string[];
}

export const MCCEMS_DIGITAL_TOOLS: DigitalTool[] = [
  {
    id: 'geogebra',
    name: 'GeoGebra Dinámico',
    url: 'https://www.geogebra.org/calculator',
    description: 'Calculadora gráfica, geometría analítica y álgebra simbólica interactiva.',
    platforms: ['Web', 'Android', 'iOS', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['matemáticas', 'pensamiento matemático', 'física', 'cálculo', 'geometría', 'álgebra', 'aritmética'],
    relevanceKeywords: [
      'función', 'gráfica', 'recta', 'parábola', 'vector', 'ángulo', 'triángulo', 'cónica', 'plano', 'derivada', 'integral', 'geometría',
      'lógica', 'proposición', 'fracción', 'fracciones', 'potencia', 'potencias', 'raíz', 'aritmética', 'porcentaje', 'proporción', 'notación científica', 'números', 'enteros', 'racionales',
    ],
  },
  {
    id: 'desmos',
    name: 'Desmos Graphing',
    url: 'https://www.desmos.com/calculator',
    description: 'Trazador gráfico de alta precisión para modelación matemática y curvas.',
    platforms: ['Web', 'Android', 'iOS'],
    requiresAccount: false,
    subjectAffinity: ['matemáticas', 'pensamiento matemático', 'cálculo', 'estadística', 'probabilidad'],
    relevanceKeywords: ['regresión', 'dispersión', 'curva', 'ecuación', 'desigualdad', 'tablas de valores', 'polinomio', 'tabulación', 'proporción', 'porcentaje', 'notación científica'],
  },
  {
    id: 'phet',
    name: 'PhET Interactive Sims',
    url: 'https://phet.colorado.edu/es/',
    description: 'Laboratorio de simulaciones interactivas para física, química y biología.',
    platforms: ['Web', 'Android', 'iOS', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['física', 'química', 'biología', 'materia y energía', 'ciencias naturales', 'ciencias experimentales'],
    relevanceKeywords: ['fuerza', 'movimiento', 'energía', 'circuito', 'átomo', 'molécula', 'densidad', 'gravedad', 'ondas', 'luz', 'calor', 'ph', 'presión'],
    requireSubjectAffinity: true,
  },
  {
    id: 'phyphox',
    name: 'Phyphox Phone Physics',
    url: 'https://phyphox.org/',
    description: 'Convierte el teléfono inteligente en un laboratorio con sensores de física.',
    platforms: ['Android', 'iOS', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['física', 'materia y energía', 'experimentación', 'ciencias naturales'],
    relevanceKeywords: ['acelerómetro', 'giroscopio', 'sensor', 'péndulo', 'frecuencia', 'sonido', 'campo magnético', 'presión barométrica', 'laboratorio móvil'],
    requireSubjectAffinity: true,
  },
  {
    id: 'tinkercad',
    name: 'Autodesk Tinkercad',
    url: 'https://www.tinkercad.com/',
    description: 'Simulador de circuitos electrónicos, Arduino y modelado tridimensional.',
    platforms: ['Web'],
    requiresAccount: true,
    subjectAffinity: ['laboral', 'tecnología', 'física', 'electrónica', 'robótica', 'diseño', 'mecatrónica', 'electricidad'],
    relevanceKeywords: ['circuito', 'resistencia', 'led', 'arduino', 'voltaje', 'corriente', 'sensor', 'protoboard', '3d', 'componentes'],
    requireSubjectAffinity: true,
    excludedSubjects: ['matemáticas', 'pensamiento matemático', 'historia', 'filosofía', 'lengua', 'literatura', 'humanidades'],
  },
  {
    id: 'molview',
    name: 'MolView Chemistry',
    url: 'https://molview.org/',
    description: 'Modelador interactivo de moléculas en 3D y propiedades espectrales.',
    platforms: ['Web'],
    requiresAccount: false,
    subjectAffinity: ['química', 'reacciones químicas', 'biología', 'bioquímica', 'materia y energía'],
    relevanceKeywords: ['molécula', 'enlace', 'átomo', 'estructura', 'isómero', 'química orgánica', 'estequiometría', 'espectro'],
    requireSubjectAffinity: true,
    excludedSubjects: ['matemáticas', 'pensamiento matemático', 'cultura digital', 'informática', 'historia', 'filosofía', 'lengua', 'humanidades'],
  },
  {
    id: 'scratch',
    name: 'Scratch / MakeCode',
    url: 'https://scratch.mit.edu/',
    description: 'Entorno de programación por bloques para desarrollo del pensamiento algorítmico.',
    platforms: ['Web', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['cultura digital', 'informática', 'programación', 'pensamiento algorítmico', 'robótica', 'computación'],
    relevanceKeywords: ['algoritmo', 'bucle', 'variable', 'condicional', 'programa', 'código', 'lógica', 'animación', 'interactivo', 'software', 'hardware', 'digital', 'diagrama de flujo', 'pseudocódigo'],
    requireSubjectAffinity: true,
  },
  {
    id: 'inegi_mapa',
    name: 'INEGI Mapa Digital',
    url: 'https://www.inegi.org.mx/app/mapa/espacioydatos/',
    description: 'Sistema de información geográfica para análisis territorial, demográfico y social.',
    platforms: ['Web'],
    requiresAccount: false,
    subjectAffinity: ['ciencias sociales', 'geografía', 'paec', 'sociedad', 'economía'],
    relevanceKeywords: ['territorio', 'comunidad', 'demografía', 'censo', 'mapa', 'municipio', 'población', 'cartografía', 'puebla', 'recursos'],
    requireSubjectAffinity: true,
  },
  {
    id: 'canva_edu',
    name: 'Canva Educativo',
    url: 'https://www.canva.com/education/',
    description: 'Diseño colaborativo de infografías, carteles de divulgación y presentaciones.',
    platforms: ['Web', 'Android', 'iOS'],
    requiresAccount: true,
    subjectAffinity: ['lengua y comunicación', 'humanidades', 'ciencias sociales', 'comunicación', 'artes', 'diseño'],
    relevanceKeywords: ['infografía', 'cartel', 'divulgación', 'presentación', 'ensayo', 'tríptico', 'comunicación', 'diseño visual'],
    requireSubjectAffinity: true,
  },
  {
    id: 'google_earth',
    name: 'Google Earth Web',
    url: 'https://earth.google.com/web/',
    description: 'Exploración geoespacial en 3D para análisis de ecosistemas y relieve.',
    platforms: ['Web', 'Android', 'iOS'],
    requiresAccount: false,
    subjectAffinity: ['geografía', 'biología', 'ecosistemas', 'ciencias naturales', 'conservación', 'ecología'],
    relevanceKeywords: ['relieve', 'ecosistema', 'cuenca', 'río', 'volcán', 'biodiversidad', 'deforestación', 'satélite'],
    requireSubjectAffinity: true,
  },
  {
    id: 'stellarium',
    name: 'Stellarium Web',
    url: 'https://stellarium-web.org/',
    description: 'Planetario interactivo para observación del cielo nocturno y mecánica celeste.',
    platforms: ['Web'],
    requiresAccount: false,
    subjectAffinity: ['física', 'ciencias naturales', 'astronomía', 'geografía'],
    relevanceKeywords: ['estrella', 'planeta', 'constelación', 'órbita', 'gravedad', 'luna', 'solar', 'astronomía'],
    requireSubjectAffinity: true,
  },
  {
    id: 'biodigital',
    name: 'BioDigital Human',
    url: 'https://human.biodigital.com/',
    description: 'Atlas anatómico en tercera dimensión de sistemas del cuerpo humano.',
    platforms: ['Web', 'Android', 'iOS'],
    requiresAccount: false,
    subjectAffinity: ['biología', 'biologia', 'ciencias de la salud', 'anatomía', 'anatomia', 'cuidado del cuerpo', 'salud integral', 'educación para la salud', 'educacion para la salud', 'actividades físicas y deportivas', 'actividades fisicas y deportivas', 'educación física', 'educacion fisica'],
    relevanceKeywords: ['sistema', 'órgano', 'célula', 'tejido', 'esqueleto', 'músculo', 'circulatorio', 'digestivo', 'salud', 'frecuencia cardíaca', 'acondicionamiento'],
    requireSubjectAffinity: true,
    excludedSubjects: ['cultura digital', 'informática', 'informatica', 'programación', 'programacion', 'matemáticas', 'matematicas', 'historia', 'filosofía', 'filosofia'],
  },
  {
    id: 'kinovea_sport',
    name: 'Kinovea Video Sport',
    url: 'https://www.kinovea.org/',
    description: 'Análisis biomecánico en video, cronometraje deportivo y medición de ángulos motrices.',
    platforms: ['Web', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['actividades físicas y deportivas', 'actividades fisicas y deportivas', 'educación física', 'educacion fisica', 'deporte', 'cuidado físico', 'cuidado fisico'],
    relevanceKeywords: ['juego', 'deporte', 'motricidad', 'agilidad', 'circuito', 'velocidad', 'coordinación', 'biomecánica', 'desempeño', 'recorrido', 'entrenamiento'],
    requireSubjectAffinity: true,
    excludedSubjects: ['cultura digital', 'informática', 'informatica', 'programación', 'programacion', 'matemáticas', 'matematicas', 'química', 'quimica', 'historia', 'filosofía', 'filosofia'],
  },
  {
    id: 'tabata_timer',
    name: 'Cronómetro HIIT / Tabata',
    url: 'https://www.intervaltimer.com/',
    description: 'Temporizador deportivo programable para circuitos de activación, series y control de pulso.',
    platforms: ['Web', 'Android', 'iOS', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['actividades físicas y deportivas', 'actividades fisicas y deportivas', 'educación física', 'educacion fisica', 'deporte', 'salud integral'],
    relevanceKeywords: ['cronómetro', 'tiempo', 'pulsaciones', 'frecuencia cardíaca', 'estaciones', 'activación', 'calentamiento', 'resistencia', 'aeróbico', 'series'],
    requireSubjectAffinity: true,
    excludedSubjects: ['cultura digital', 'informática', 'informatica', 'programación', 'programacion', 'matemáticas', 'matematicas', 'física', 'fisica', 'química', 'quimica', 'historia', 'filosofía', 'filosofia', 'lengua'],
  },
  {
    id: 'librecad',
    name: 'LibreCAD / QCAD Técnico',
    url: 'https://librecad.org/',
    description: 'Diseño asistido por computadora (CAD 2D) para planos técnicos, vistas diédricas y acotación.',
    platforms: ['Web', 'Offline'],
    requiresAccount: false,
    subjectAffinity: ['dibujo técnico', 'geometría descriptiva', 'diseño', 'arquitectura', 'construcción'],
    relevanceKeywords: ['plano', 'proyección', 'ortogonal', 'isométrico', 'escala', 'acotación', 'restirador', 'escuadra', 'trazo', 'vistas', 'alzado', 'planta'],
    requireSubjectAffinity: true,
  },
];

/**
 * Genera un código QR nítido en Buffer PNG (128x128 píxeles).
 * Ideal para ser incrustado en jsPDF a 14x14mm sin pixelación.
 */
export async function generateToolQrPng(url: string): Promise<Buffer> {
  return await QRCode.toBuffer(url, {
    margin: 1,
    width: 128,
    errorCorrectionLevel: 'M',
    type: 'png',
  });
}

/**
 * Resuelve la herramienta digital más pertinente para una misión formativa específica.
 * Si ninguna herramienta supera el umbral de relevancia, retorna null para no forzar inserciones.
 */
export function resolveDigitalToolsForMission(
  subjectName: string,
  missionTitle: string,
  missionText?: string
): DigitalTool | null {
  const tools = resolveMultipleDigitalToolsForMission(subjectName, missionTitle, missionText, 1);
  return tools.length > 0 ? tools[0] : null;
}

/**
 * Resuelve múltiples herramientas digitales pertinentes para una misión formativa (hasta un límite).
 * Ordena las herramientas por pertinencia didáctica (score descendente) y filtra aquellas bajo el umbral.
 */
export function resolveMultipleDigitalToolsForMission(
  subjectName: string,
  missionTitle: string,
  missionText?: string,
  limit: number = 2
): DigitalTool[] {
  const normalizeForMatch = (value: string): string =>
    (value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

  const normSubject = normalizeForMatch(subjectName);
  const normTitle = normalizeForMatch(missionTitle);
  const normText = normalizeForMatch(missionText || '');
  const fullText = `${normSubject} ${normTitle} ${normText}`;

  const isSportsOrPE =
    normSubject.includes('deport') ||
    normSubject.includes('actividades fisicas') ||
    normSubject.includes('educacion fisica');

  const scoredTools: Array<{ tool: DigitalTool; score: number }> = [];

  for (const tool of MCCEMS_DIGITAL_TOOLS) {
    // En asignaturas físico-deportivas, bloquear herramientas de electrónica, programación o álgebra pura
    if (isSportsOrPE && ['geogebra', 'desmos', 'phet', 'tinkercad', 'molview', 'scratch', 'stellarium', 'librecad'].includes(tool.id)) {
      continue;
    }

    // Exclusión explícita por asignatura (anti-contaminación cross-domain, P1)
    if (
      tool.excludedSubjects &&
      tool.excludedSubjects.some((ex) => {
        const lowerEx = normalizeForMatch(ex);
        // Evitar que 'fisica' en excludedSubjects bloquee 'educacion fisica' o 'actividades fisicas'
        if (lowerEx === 'fisica' && isSportsOrPE) return false;
        return normSubject.includes(lowerEx);
      })
    ) {
      continue;
    }

    let score = 0;
    let hasSubjectAffinity = false;

    // Afinidad disciplinar (3 puntos)
    for (const affinity of tool.subjectAffinity) {
      const lowerAff = normalizeForMatch(affinity);
      // Evitar que 'fisica' matchee con 'actividades fisicas' o 'educacion fisica'
      if (lowerAff === 'fisica' && isSportsOrPE) {
        continue;
      }
      if (normSubject.includes(lowerAff)) {
        score += 3;
        hasSubjectAffinity = true;
        break;
      }
    }

    // Si la herramienta exige afinidad disciplinar estricta (ej. molview, tinkercad, tabata_timer, kinovea_sport, biodigital),
    // impedir su selección únicamente por palabras genéricas como "estructura", "componentes", "tiempo", "activación" o "sistema".
    if (tool.requireSubjectAffinity && !hasSubjectAffinity) {
      continue;
    }

    // Coincidencia de palabras clave en título (4 puntos) o texto (1 punto)
    for (const kw of tool.relevanceKeywords) {
      const lowerKw = normalizeForMatch(kw);
      if (normTitle.includes(lowerKw)) {
        score += 4;
      } else if (fullText.includes(lowerKw)) {
        score += 1;
      }
    }

    // Requiere un umbral mínimo de 2 puntos para considerarse pedagógicamente relevante
    if (score >= 2) {
      scoredTools.push({ tool, score });
    }
  }

  // Ordenar de mayor a menor puntuación y aplicar límite solicitado
  scoredTools.sort((a, b) => b.score - a.score);
  return scoredTools.slice(0, Math.max(1, limit)).map((st) => st.tool);
}
