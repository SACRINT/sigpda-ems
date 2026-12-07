// workbook-template.typ — Plantilla Editorial de Alta Gama para Libros de Texto Escolares
// SIGPDA-EMS · DBEPA Puebla · Modelo MCCEMS 2026-2027
//
// Estilo visual: Santillana / Pearson / McGraw-Hill
// - Retícula asimétrica a 2 columnas (columna principal + columna marginal de notas/spot)
// - Encabezados corrientes dinámicos con UAC y Bloque
// - Cajas pedagógicas diferenciadas (Objetivo, Motivación, Ejemplo Resuelto, Práctica, Autoevaluación)
// - Portada institucional oficial (Puebla / SEMS / DBEPA / Zona 004)
// - Spot de materiales didácticos limitado estrictamente a <= 4.2 cm (>= 300 DPI)

// ============================================================================
// Componentes Modulares Fase 3 (PUBLISHING_ENGINE_V2)
// ============================================================================
#import "components/active-workbook.typ": writing-lines, empty-data-table, code-workspace, embedded-svg-diagram, digital-tool-qr-card
#import "components/mission-banner.typ": render-mission-banner
#import "components/project-section.typ": render-project-section
#import "components/evaluation-section.typ": render-evaluation-section

// ============================================================================
// Paleta Cromática Institucional & Editorial (Valores Hex sin almohadilla interna)
// ============================================================================
#let c-primary = rgb("0f294a")      // Azul Marino Profundo Institucional
#let c-secondary = rgb("801124")    // Guinda / Granate SEP Puebla
#let c-accent = rgb("c98a2c")       // Oro / Ámbar Curricular
#let c-teal = rgb("0d766e")         // Verde Azulado Matemático
#let c-slate-dark = rgb("1e293b")   // Texto Principal (Slate 800)
#let c-slate-muted = rgb("475569")  // Texto Secundario (Slate 600)
#let c-bg-card = rgb("f8fafc")      // Fondo de cajas didácticas (Slate 50)
#let c-border = rgb("e2e8f0")       // Borde tenue de separación
#let c-gold-bg = rgb("fefce8")      // Fondo para motivación / reto situado
#let c-teal-bg = rgb("f0fdfa")      // Fondo para ejemplo resuelto
#let c-purple-bg = rgb("faf5ff")    // Fondo para práctica autónoma

// Helpers disciplinares dinámicos (Fase 1: elimina textos matemáticos hardcodeados)
#let resolve-ui-label(chapter, key, fallback) = {
  if "disciplinaUi" in chapter and chapter.disciplinaUi != none and "labels" in chapter.disciplinaUi and key in chapter.disciplinaUi.labels and chapter.disciplinaUi.labels.at(key) != none {
    chapter.disciplinaUi.labels.at(key)
  } else {
    fallback
  }
}

#let resolve-ui-color(chapter, key, fallback) = {
  if "disciplinaUi" in chapter and chapter.disciplinaUi != none and "palette" in chapter.disciplinaUi and key in chapter.disciplinaUi.palette and chapter.disciplinaUi.palette.at(key) != none {
    rgb(chapter.disciplinaUi.palette.at(key))
  } else {
    fallback
  }
}

// ============================================================================
// Cajas Pedagógicas y Componentes de Retícula (En modo Markup)
// ============================================================================

#let strip-leading-session-prefix(raw) = {
  let cleaned = str(raw).replace(regex("(?i)^sesi[oó]n\\s*\\d+\\s*[:.\\-–—]\\s*"), "").trim()
  if cleaned != "" { cleaned } else { str(raw).trim() }
}

#let normalize-dedupe-key(raw) = {
  lower(str(raw)).replace(regex("[\\s.,;:]+$"), "").replace(regex("\\s+"), " ").trim()
}

  #let callout-box(
  title: none,
  // icon: reservado por compatibilidad; NO se imprime: Liberation Sans carece de
  // glifos emoji y Typst dibuja un "tofu" □ antes de cada título de caja.
  icon: "",
  bg-color: c-bg-card,
  border-color: c-primary,
  text-color: c-slate-dark,
  breakable: true,
  body
) = [
  #block(
    fill: bg-color,
    stroke: (left: 3.5pt + border-color, rest: 0.5pt + border-color.lighten(70%)),
    radius: (right: 4pt),
    inset: 5pt,
    width: 100%,
    outset: 0pt,
    spacing: 2pt,
    breakable: breakable,
    [
      #if title != none [
        #block(sticky: true, below: 3.5pt)[
          #align(left)[#text(fill: border-color, weight: "bold", size: 9.3pt)[#title]]
        ]
      ]
      #text(fill: text-color, size: 8.8pt)[#body]
    ]
  )
]

#let marginal-spot-figure(img-path, caption-text, ancho-cm: 3.8) = [
  #let safe-ancho = calc.min(ancho-cm, 4.2) * 1cm
  #block(
    width: 100%,
    stroke: 0.5pt + c-border,
    radius: 4pt,
    fill: white,
    inset: 5pt,
    spacing: 5pt,
    [
      #align(center)[
        // Restricción dimensional estricta conectada al modelo: ancho <= min(anchoCm, 4.2 cm) (>= 300 DPI)
        #image(img-path, width: safe-ancho)
      ]
      #if caption-text != none and caption-text != "" [
        #v(1.5pt)
        #text(fill: c-slate-muted, size: 8.3pt, style: "italic")[
          #align(center)[#caption-text]
        ]
      ]
    ]
  )
]

#let marginal-sidenote(title: "Glosario Clave", body) = [
  #block(
    width: 100%,
    fill: c-bg-card,
    stroke: (top: 2pt + c-accent, rest: 0.5pt + c-border),
    radius: 3pt,
    inset: 6pt,
    spacing: 5pt,
    [
      #set par(justify: false)
      #text(fill: c-accent.darken(20%), weight: "bold", size: 9.3pt, hyphenate: false)[#title]
      #v(1.5pt)
      #text(fill: c-slate-dark, size: 8.8pt)[#body]
    ]
  )
]

#let marginal-resource(recursos) = [
  #if recursos != none and recursos.len() > 0 [
    #block(
      width: 100%,
      fill: rgb("eff6ff"),
      stroke: (top: 2pt + rgb("2563eb"), rest: 0.5pt + c-border),
      radius: 3pt,
      inset: 6pt,
      spacing: 5pt,
      [
        #set par(justify: false)
        #text(fill: rgb("1d4ed8"), weight: "bold", size: 9.3pt)[Enlaces de Ampliación]
        #v(1.5pt)
        #for r in recursos [
          #text(size: 8.8pt)[
            *#r.titulo* (#r.tipo)\
            #text(fill: rgb("2563eb"), size: 7.8pt)[#r.url]\
          ]
          #v(1.5pt)
        ]
      ]
    )
  ]
]

#let guided-root-inquiry-card(inq) = [
  #let c-indigo = rgb("4338ca")
  #block(
    width: 100%,
    breakable: false,
    fill: rgb("f8fafc"),
    stroke: (left: 3pt + c-indigo, top: 0.8pt + c-indigo, rest: 0.5pt + c-border),
    radius: (right: 3pt),
    inset: (x: 7pt, y: 5pt),
    spacing: 3pt,
    [
      #grid(
        columns: (1fr, auto),
        gutter: 6pt,
        align(left)[
          #text(fill: c-indigo, weight: "bold", size: 8.4pt)[#inq.heading]
        ],
        align(right)[
          #rect(
            fill: rgb("eef2ff"),
            stroke: 0.4pt + c-indigo,
            radius: 2pt,
            inset: (x: 4pt, y: 1.5pt),
            [#text(fill: c-indigo, weight: "bold", size: 6.5pt)[OPCIONAL · NO EVALUABLE]]
          )
        ]
      )
      #v(2pt)
      #set par(spacing: 1.2pt, leading: 0.44em)
      #text(fill: c-indigo, weight: "bold", size: 7.7pt)[Pregunta para ir a la raíz:] #text(size: 7.6pt, style: "italic", fill: c-slate-dark)[#inq.guidedPrompt]\
      #v(1.5pt)
      #text(fill: rgb("b45309"), weight: "bold", size: 7.7pt)[Verifica antes de creer:] #text(weight: "bold", size: 7.3pt, fill: c-slate-dark)[#inq.epistemicWarning]\
      #for (idx, step) in inq.criticalVerification.enumerate() [
        #text(fill: c-indigo, weight: "bold", size: 7.3pt)[#(idx + 1).] #text(size: 7.3pt, fill: c-slate-dark)[#step]\
      ]
      #v(1pt)
      #text(fill: rgb("166534"), weight: "bold", size: 7.6pt)[¿Sin internet o sin cuenta? Profundiza así:] #text(size: 7.3pt, fill: c-slate-dark)[#inq.offlineAlternative]
      #if "privacyReminder" in inq and inq.privacyReminder != none and inq.privacyReminder != "" [
        #v(1pt)
        #text(size: 6.8pt, style: "italic", fill: c-slate-muted)[#inq.privacyReminder]
      ]
    ]
  )
]

// ============================================================================
// Portada Escolar Institucional
// ============================================================================
#let is-print-edition(chapter) = {
  "printEdition" in chapter and chapter.printEdition != none and "enabled" in chapter.printEdition and chapter.printEdition.enabled == true
}

#let resolve-print-bleed(chapter) = {
  if is-print-edition(chapter) and "bleedMm" in chapter.printEdition and chapter.printEdition.bleedMm != none {
    chapter.printEdition.bleedMm * 1mm
  } else {
    3mm
  }
}

#let render-crop-marks-background(chapter, bleed, slug) = {
  let trim-w = 215.9mm
  let trim-h = 279.4mm
  let pad = bleed + slug
  let mark-len = 5mm
  let offset = bleed + 1mm
  let mark-stroke = 0.25pt + rgb("111827")
  let spine-text = if "spineLabel" in chapter.printEdition and chapter.printEdition.spineLabel != none and chapter.printEdition.spineLabel != "" {
    chapter.printEdition.spineLabel
  } else {
    "EDICIÓN IMPRENTA · " + chapter.uac + " · CCT " + chapter.cct + " · " + chapter.cicloEscolar + " · BLEED " + str(int(bleed / 1mm)) + "mm"
  }

  // Marcas de corte en las 4 esquinas del formato Carta (215.9mm x 279.4mm)
  place(top + left, dx: pad, dy: pad - offset - mark-len, line(angle: 90deg, length: mark-len, stroke: mark-stroke))
  place(top + left, dx: pad - offset - mark-len, dy: pad, line(length: mark-len, stroke: mark-stroke))

  place(top + left, dx: pad + trim-w, dy: pad - offset - mark-len, line(angle: 90deg, length: mark-len, stroke: mark-stroke))
  place(top + left, dx: pad + trim-w + offset, dy: pad, line(length: mark-len, stroke: mark-stroke))

  place(top + left, dx: pad, dy: pad + trim-h + offset, line(angle: 90deg, length: mark-len, stroke: mark-stroke))
  place(top + left, dx: pad - offset - mark-len, dy: pad + trim-h, line(length: mark-len, stroke: mark-stroke))

  place(top + left, dx: pad + trim-w, dy: pad + trim-h + offset, line(angle: 90deg, length: mark-len, stroke: mark-stroke))
  place(top + left, dx: pad + trim-w + offset, dy: pad + trim-h, line(length: mark-len, stroke: mark-stroke))

  // Franja técnica de registro / lomo y CCT en el área de slug inferior (fuera del corte)
  place(
    bottom + center,
    dy: -1.6mm,
    text(size: 5.5pt, fill: rgb("475569"), font: "Liberation Sans")[#spine-text]
  )
}

#let render-print-colophon(chapter, bleed) = [
  #let ch-primary = resolve-ui-color(chapter, "primary", c-primary)
  #let ch-accent = resolve-ui-color(chapter, "accent", c-accent)
  #page(header: none, footer: none)[
    #v(1fr)
    #block(
      width: 100%,
      stroke: (top: 2pt + ch-primary, bottom: 1pt + ch-accent),
      inset: (y: 12pt, x: 8pt),
      [
        #text(fill: ch-primary, weight: "bold", size: 11pt)[
          COLOFÓN TÉCNICO DE PREPRENSA · EDICIÓN IMPRENTA
        ]
        #v(6pt)
        #context {
          let total-pages = counter(page).final().first()
          let sheets = calc.ceil(total-pages / 2)
          // Papel bond cultural 75g/m² ≈ 0.095mm por hoja + 0.8mm de forro cartulina sulfatada 12pt
          let spine-mm = calc.round(sheets * 0.095 + 0.8, digits: 1)
          grid(
            columns: (1fr, 1fr),
            gutter: 8pt,
            [
              #text(size: 8.5pt, fill: c-slate-dark)[
                *Unidad de Aprendizaje (UAC):* #chapter.uac\
                *Bloque:* #chapter.bloque\
                *Plantel:* #chapter.plantel\
                *Clave CCT:* #chapter.cct\
                *Zona Escolar:* #chapter.zonaEscolar
              ]
            ],
            [
              #text(size: 8.5pt, fill: c-slate-dark)[
                *Formato de corte (Trim):* Carta (215.9 × 279.4 mm)\
                *Sangrado (Bleed):* #int(bleed / 1mm) mm por lado con marcas de corte\
                *Extensión total:* #total-pages páginas (#sheets hojas)\
                *Ancho estimado de lomo (75g):* #spine-mm mm\
                *Ciclo Escolar:* #chapter.cicloEscolar · MCCEMS Puebla
              ]
            ]
          )
        }
      ]
    )
    #v(0.8cm)
    #align(center)[
      #text(size: 7.5pt, fill: c-slate-muted)[
        Preparado para impresión offset / digital dúplex · Motor Editorial SIGPDA-EMS (Typst V2)
      ]
    ]
  ]
]

#let render-institutional-cover(chapter) = [
  #let has-cover-scene = "coverScene" in chapter and chapter.coverScene != none
  #let cover-primary = resolve-ui-color(chapter, "primary", c-primary)
  #let cover-accent = resolve-ui-color(chapter, "accent", c-accent)
  #let cover-assets-root = if "assetsRoot" in chapter and chapter.assetsRoot != none { chapter.assetsRoot } else { "/public" }
  #let cover-trim-pad = if is-print-edition(chapter) { resolve-print-bleed(chapter) + 6mm } else { 0mm }
  #page(
    header: none,
    footer: none,
    margin: (x: 2.2cm + cover-trim-pad, top: 2.2cm + cover-trim-pad, bottom: 2.2cm + cover-trim-pad),
    [
      // Franja superior institucional
      #grid(
        columns: (1fr, auto),
        column-gutter: 10pt,
        align(left)[
          #text(fill: c-secondary, weight: "bold", size: 8.5pt)[
            GOBIERNO DEL ESTADO DE PUEBLA · SECRETARÍA DE EDUCACIÓN PÚBLICA
          ]\
          #text(fill: c-slate-muted, size: 7.5pt)[
            SUBSECRETARÍA DE EDUCACIÓN MEDIA SUPERIOR · DIRECCIÓN DE BACHILLERATOS ESTATALES Y PREPARATORIA ABIERTA
          ]\
          #text(fill: cover-primary, weight: "bold", size: 7.5pt)[
            #chapter.zonaEscolar
          ]
        ],
        align(right)[
          #rect(
            fill: c-secondary,
            radius: 3pt,
            inset: (x: 8pt, y: 5pt),
            [#text(fill: white, weight: "bold", size: 8pt)[MCCEMS 2026–2027]]
          )
        ]
      )

      #v(if has-cover-scene { 1.0cm } else { 2.5cm })

      // Barra decorativa tricolor
      #grid(
        columns: (3fr, 2fr, 1fr),
        rect(fill: cover-primary, height: 4pt, width: 100%),
        rect(fill: c-secondary, height: 4pt, width: 100%),
        rect(fill: cover-accent, height: 4pt, width: 100%)
      )

      #v(if has-cover-scene { 0.8cm } else { 1.2cm })

      // Identificación de la Materia
      #text(fill: cover-accent.darken(10%), weight: "bold", size: 12pt, tracking: 1.5pt)[
        LIBRO DE TEXTO PARA EL ESTUDIANTE · CUADERNO DE APRENDIZAJE AUTÓNOMO
      ]
      #v(0.35cm)
      #text(fill: cover-primary, weight: "bold", size: 25pt)[
        #chapter.uac
      ]
      #v(0.35cm)
      #if "editorialSubtitle" in chapter and chapter.editorialSubtitle != none [
        #text(fill: c-secondary, weight: "medium", size: 13.5pt)[
          #chapter.editorialSubtitle
        ]\
      ]
      #v(0.2cm)
      #text(fill: c-slate-dark, weight: "bold", size: 12.5pt)[
        #chapter.bloque
      ]

      #if has-cover-scene [
        #v(0.7cm)
        #block(
          width: 100%,
          radius: 6pt,
          clip: true,
          stroke: 0.75pt + c-border,
          [#image(cover-assets-root + chapter.coverScene.relativePath, width: 100%, height: 5.8cm, fit: "cover")]
        )
        #v(0.7cm)
      ] else [
        #v(2.0cm)
      ]

      // Ficha Técnica Escolar
      #rect(
        fill: rgb("f1f5f9"),
        stroke: (left: 4pt + c-primary, rest: 0.5pt + c-border),
        radius: (right: 4pt),
        inset: 12pt,
        width: 100%,
        [
          #grid(
            columns: (1fr, 1fr),
            gutter: 10pt,
            [
              #text(fill: c-slate-muted, size: 8pt)[Plantel Educativo:]\
              #text(fill: c-primary, weight: "bold", size: 10pt)[#chapter.plantel]\
              #v(1.5pt)
              #text(fill: c-slate-muted, size: 8pt)[Clave de Centro de Trabajo (CCT):]\
              #text(fill: c-slate-dark, weight: "bold", size: 9pt)[#chapter.cct]
            ],
            [
              #text(fill: c-slate-muted, size: 8pt)[Semestre:]\
              #text(fill: c-primary, weight: "bold", size: 10pt)[Semestre #chapter.semestre]\
              #v(1.5pt)
              #text(fill: c-slate-muted, size: 8pt)[Ciclo Escolar:]\
              #text(fill: c-slate-dark, weight: "bold", size: 9pt)[#chapter.cicloEscolar]
            ]
          )
        ]
      )

      #v(1.5cm)

      #align(bottom)[
        #line(length: 100%, stroke: 0.5pt + c-border)
        #v(1.5pt)
        #grid(
          columns: (1fr, auto),
          align(left)[
            #text(fill: c-slate-muted, size: 7.5pt)[
              Edición de Imprenta Comercial Escolar · Generado por SIGPDA-EMS Motor Editorial N1
            ]
          ],
          align(right)[
            #text(fill: c-secondary, weight: "bold", size: 7.5pt)[
              PROHIBIDA SU REPRODUCCIÓN CON FINES DE LUCRO
            ]
          ]
        )
      ]
    ]
  )
]

// ============================================================================
// Renderizado de Sesión Individual
// ============================================================================
#let render-session-item(s, chapter) = {
  let content = [
  #let ui-primary = resolve-ui-color(chapter, "primary", c-primary)
  #let ui-accent = resolve-ui-color(chapter, "accent", c-accent)
  #let ui-teal = resolve-ui-color(chapter, "teal", c-teal)
  #let ui-teal-bg = resolve-ui-color(chapter, "tealBg", c-teal-bg)
  #let lbl-concept = resolve-ui-label(chapter, "conceptHeading", "Conceptos Fundamentales y Desarrollo Teórico")
  #let lbl-example = resolve-ui-label(chapter, "exampleHeading", "Ejemplo Resuelto Paso a Paso")
  #let lbl-sidenote = resolve-ui-label(chapter, "sidenoteTitle", "Glosario Clave")

  #metadata((sessionNum: s.numero, title: s.titulo)) <rendered-session>
  // Encabezado de Sesión (Full Width)
  #block(
    fill: ui-primary,
    radius: 4pt,
    inset: (x: 12pt, y: 5pt),
    width: 100%,
    [
      #grid(
        columns: (auto, 1fr),
        gutter: 10pt,
        align(horizon)[
          #rect(
            fill: ui-accent,
            radius: 3pt,
            inset: (x: 6pt, y: 3pt),
            [#text(fill: ui-primary, weight: "bold", size: 10.9pt)[SESIÓN #s.numero]]
          )
        ],
        align(horizon)[
          #text(fill: white, weight: "bold", size: 11.4pt)[#strip-leading-session-prefix(s.titulo)]
        ]
      )
    ]
  )
  #v(1.5pt)

  // Caja de Objetivo y Saberes Previos
  #grid(
    columns: (3fr, 2fr),
    gutter: 6pt,
    callout-box(
      title: "Lo que vas a aprender hoy (Objetivo)",
      bg-color: rgb("f0fdf4"),
      border-color: rgb("16a34a"),
      [#s.objetivo]
    ),
    callout-box(
      title: "Saberes que ya tienes",
      bg-color: rgb("f8fafc"),
      border-color: c-slate-muted,
      [#s.saberesPrevios]
    )
  )

  #v(1.5pt)

  // Retícula Asimétrica: Columna Principal + Columna Marginal
  #grid(
    columns: (1fr, 4.2cm),
    gutter: 12pt,
    [
      // 1. Motivación y Contexto Situado
      #callout-box(
        title: "Punto de Partida: ¿Por qué importa esto en tu comunidad?",
        bg-color: c-gold-bg,
        border-color: c-accent.darken(10%),
        [#s.motivacion]
      )

      #v(4pt)

      // 2. Fundamentación Teórica / Contenido Real
      #text(fill: ui-primary, weight: "bold", size: 9.3pt)[
        #lbl-concept
      ]
      #v(1.5pt)

      #for bloque in s.contenido [
        #if bloque.tipo == "parrafo" [
          #text(fill: c-slate-dark, size: 8.8pt)[#bloque.texto]
          #v(1.5pt)
        ] else if bloque.tipo == "formula" [
          #rect(
            fill: rgb("f1f5f9"),
            stroke: 0.5pt + c-border,
            radius: 3pt,
            width: 100%,
            inset: 4pt,
            [
              #align(center)[
                #text(fill: c-primary, weight: "bold", size: 9.8pt)[
                  #if "titulo" in bloque and bloque.titulo != none [#bloque.titulo: ]
                  #bloque.texto
                ]
              ]
            ]
          )
          #v(1.5pt)
        ] else if bloque.tipo == "definicion" [
          #callout-box(
            title: if "titulo" in bloque and bloque.titulo != none { bloque.titulo } else { "Definición Formal" },
            bg-color: rgb("f8fafc"),
            border-color: c-teal,
            [#bloque.texto]
          )
          #v(1.5pt)
        ] else if bloque.tipo == "tabla" [
          #if "columnas" in bloque and bloque.columnas != none and "filas" in bloque and bloque.filas != none [
            #table(
              columns: bloque.columnas.len(),
              fill: (col, row) => if row == 0 { c-primary.lighten(90%) } else if calc.odd(row) { rgb("f8fafc") } else { white },
              stroke: 0.5pt + c-border,
              inset: 4pt,
              ..bloque.columnas.map(c => text(weight: "bold", size: 8.8pt, fill: c-primary)[#c]),
              ..bloque.filas.flatten().map(cell => text(size: 8.8pt, fill: c-slate-dark)[#cell])
            )
            #v(1.5pt)
          ] else if "texto" in bloque and bloque.texto != none [
            #text(size: 9.8pt)[#bloque.texto]
            #v(1.5pt)
          ]
        ]
      ]

      #if "embeddedDiagram" in s and s.embeddedDiagram != none [
        #v(3pt)
        #embedded-svg-diagram(
          s.embeddedDiagram.svg,
          title: s.embeddedDiagram.title,
          caption: if "caption" in s.embeddedDiagram { s.embeddedDiagram.caption } else { none },
          accent-color: ui-primary,
        )
      ]
    ],
    [
      // Barra Marginal: Spot Didáctico + Glosario + Recursos + QR Herramienta Digital
      #if "materialSpot" in s and s.materialSpot != none [
        #marginal-spot-figure(
          (if "assetsRoot" in chapter and chapter.assetsRoot != none { chapter.assetsRoot } else { "/public" }) + "/images/materiales/" + s.materialSpot.archivo,
          if "pie" in s.materialSpot and s.materialSpot.pie != none { s.materialSpot.pie } else { s.materialSpot.nombre },
          ancho-cm: if "anchoCm" in s.materialSpot and s.materialSpot.anchoCm != none { s.materialSpot.anchoCm } else { 3.8 }
        )
      ]

      #if "sidenote" in s and s.sidenote != none and s.sidenote != "" [
        #marginal-sidenote(title: lbl-sidenote, s.sidenote)
      ]

      #if "recursos" in s and s.recursos != none and s.recursos.len() > 0 [
        #marginal-resource(s.recursos)
      ]

      #if "digitalToolQr" in s and s.digitalToolQr != none [
        #digital-tool-qr-card(s.digitalToolQr, accent-color: ui-primary)
      ]
    ]
  )

  #v(1.5pt)

  // 3. Ejemplo Resuelto Paso a Paso (Callout Ancho)
  #callout-box(
    title: lbl-example,
    bg-color: ui-teal-bg,
    border-color: ui-teal,
    [
      #text(weight: "bold", size: 9.3pt)[#s.ejemploResuelto.enunciado]
      #v(1.5pt)
      #set list(spacing: 2pt)
      #list(
        ..s.ejemploResuelto.pasos.map(paso => text(size: 8.8pt)[#paso])
      )
    ]
  )

  #v(1.5pt)

  // 4. Práctica Autónoma Guiada (Ponte a Prueba)
  #callout-box(
    title: "Ponte a Prueba: Actividad Individual de Práctica",
    bg-color: c-purple-bg,
    border-color: rgb("9333ea"),
    [
      #set par(spacing: 1.2pt, leading: 0.5em)
      #for (idx, item) in s.practica.enumerate() [
        #text(weight: "bold", size: 8.8pt)[Ejercicio #(idx + 1):] #text(size: 8.8pt)[#item.enunciado]\
        #text(fill: rgb("7e22ce"), size: 7.8pt, style: "italic")[Pista para comenzar: #item.pista]
        #v(1.5pt)
      ]
    ]
  )

  #if "activeSpaces" in s and s.activeSpaces != none and s.activeSpaces.len() > 0 [
    #v(2pt)
    #for sp in s.activeSpaces [
      #if sp.kind == "writing_lines" [
        #writing-lines(
          title: sp.title,
          count: if "lines" in sp and sp.lines != none { sp.lines } else { 4 },
          accent-color: ui-primary,
        )
      ] else if sp.kind == "data_table" [
        #empty-data-table(
          title: sp.title,
          headers: if "headers" in sp and sp.headers != none { sp.headers } else { ("Variable", "Dato", "Conclusión") },
          rows: if "rows" in sp and sp.rows != none { sp.rows } else { 3 },
          header-color: ui-primary,
        )
      ] else if sp.kind == "code_box" [
        #code-workspace(
          title: sp.title,
          lang: if "language" in sp and sp.language != none { sp.language } else { "pseudocodigo" },
          starter: if "starterCode" in sp { sp.starterCode } else { "" },
          accent-color: ui-teal,
        )
      ]
    ]
  ]

  #v(1.5pt)

  // 4b. Caso Aplicado Resuelto (Contrato Editorial v3 — full-width antes de PAEC/Autoverificación)
  #if "aplicacionResuelta" in s and s.aplicacionResuelta != none [
    #metadata((sessionNum: s.numero, planteamiento: s.aplicacionResuelta.planteamiento)) <rendered-aplicacion-resuelta>
    #callout-box(
      title: "Caso Aplicado Resuelto",
      bg-color: rgb("ecfdf5"),
      border-color: rgb("059669"),
      breakable: false,
      [
        #text(weight: "bold", size: 8.9pt, fill: rgb("065f46"))[#s.aplicacionResuelta.planteamiento]
        #v(1.5pt)
        #set par(spacing: 1.2pt, leading: 0.48em)
        #for (idx, raw-paso) in s.aplicacionResuelta.pasos.enumerate() [
          #let clean-paso = raw-paso.replace(regex("(?i)^paso\\s*\\d+\\s*[:.\\-–]?\\s*"), "")
          #text(fill: rgb("047857"), weight: "bold", size: 8.6pt)[Paso #(idx + 1):] #text(size: 8.6pt, fill: c-slate-dark)[#clean-paso]\
        ]
        #v(1.5pt)
        #text(fill: rgb("065f46"), weight: "bold", size: 8.6pt)[Resultado:] #text(size: 8.6pt, fill: c-slate-dark)[#s.aplicacionResuelta.resultado]\
        #v(1pt)
        #text(fill: rgb("047857"), weight: "bold", size: 8.5pt)[Verificación:] #text(size: 8.5pt, style: "italic", fill: c-slate-muted)[#s.aplicacionResuelta.verificacion]
      ]
    )
    #v(1.5pt)
  ]

  // 5. Aplicación Comunitaria y Autoevaluación
  #grid(
    columns: (1fr, 1fr),
    gutter: 6pt,
    callout-box(
      title: "Conexión con tu Comunidad (PAEC)",
      bg-color: rgb("fff7ed"),
      border-color: rgb("ea580c"),
      [
        #s.aplicacion
        #if "productoIntegrador" in s and s.productoIntegrador != none and s.productoIntegrador != "" [
          #metadata((sessionNum: s.numero, avance: s.productoIntegrador)) <rendered-producto-integrador>
          #v(1.5pt)
          #text(fill: rgb("15803d"), weight: "bold", size: 8.3pt)[Avance del Producto Integrador:]
          #h(3pt)
          #text(fill: c-slate-dark, size: 8.3pt)[#s.productoIntegrador]
        ]
      ]
    ),
    callout-box(
      title: "Lista de Autoverificación",
      bg-color: rgb("f8fafc"),
      border-color: rgb("0284c7"),
      [
        #set par(spacing: 1pt, leading: 0.5em)
        #for check in s.autoevaluacion [
          #text(size: 8.3pt)[\[ \] #check]\
        ]
      ]
    )
  )

  #if "guidedRootInquiry" in s and s.guidedRootInquiry != none [
    #v(2pt)
    #guided-root-inquiry-card(s.guidedRootInquiry)
  ]
  ];
  // Auto-escalado: ajusta la sesión para llenar la página disponible.
  // `measure` envuelve el contenido en un box de ancho fijo para no
  // sobre-reportar la altura (los bloques width:100% medidos sin ancho fijo se
  // disponen estrechos y devuelven una altura inflada).
  // CLAVE: para escalar sin CORTAR el texto a izquierda/derecha, el contenido
  // se compone a un ancho REDUCIDO (size.width / f) de modo que tras `scale(f)`
  // el ancho visual sea exactamente `size.width`. Si se compone a size.width y
  // se escala f>1, el contenido se ensancha y `clip` cortaría los bordes.
  // `origin: top + left` ancla la escala a la esquina superior izquierda (por
  // defecto Typst escala desde el centro y desbordaría el borde izquierdo).
  // El escalado se envuelve en block(height:)+clip para RESERVAR exactamente el
  // alto escalado (si no, `scale` reserva el alto original y deja página vacía).
  // - Sesiones cortas (natural <= objetivo): escalan hacia arriba y llenan.
  // - Sesiones muy altas (natural > objetivo/0.88): NO se escalan; fluyen
  //   naturalmente a 1+ páginas (comprimirlas fuerte con `scale` solapa contenido).
  layout(size => {
    let natural-full = measure(box(width: size.width, content)).height
    let avail = size.height - 4pt
    let target = avail - 12pt
    let floor-h = target / 0.88
    if natural-full > 0pt and natural-full <= floor-h {
      // f estimada; el alto natural crece al reducir el ancho de composición,
      // así que se re-mide a un ancho reducido y se recalcula f.
      let f-est = calc.min(calc.max(target / natural-full, 0.88), 1.3)
      let reduced-w = size.width / f-est
      let natural-reduced = measure(box(width: reduced-w, content)).height
      let f = calc.min(calc.max(target / natural-reduced, 0.88), 1.3)
      let final-w = size.width / f
      let natural-final = measure(box(width: final-w, content)).height
      block(
        width: size.width,
        height: calc.min(natural-final * f, target),
        clip: true,
        scale(x: f * 100%, y: f * 100%, origin: top + left, box(width: final-w, content)),
      )
    } else {
      content
    }
  })
}

// ============================================================================
// Mapa Semestral Inverso por Bloque (PR 5.2 · 1 -> 3 -> N, compacto en 1 página)
// ============================================================================
#let trim-map-text(s, max-chars) = {
  let chars = s.clusters()
  if chars.len() > max-chars {
    chars.slice(0, max-chars).join() + "…"
  } else {
    s
  }
}

#let render-project-backbone-map(
  pm,
  primary-color: rgb("0f294a"),
  accent-color: rgb("c98a2c"),
  teal-color: rgb("0d766e"),
) = [
  #metadata((blockNumber: pm.blockNumber, semesterProjectTitle: pm.semesterProjectTitle, piecesCount: pm.pieces.len())) <rendered-project-backbone-map>
  #let pieces = pm.pieces
  #let piece-count = pieces.len()
  #let map-body = [
    #set par(leading: 0.36em)
    #block(
      width: 100%,
      fill: primary-color,
      radius: 4pt,
      inset: (x: 8pt, y: 4.5pt),
      [
        #text(fill: accent-color.lighten(45%), weight: "bold", size: 7.2pt)[
          MAPA INVERSO DEL PROYECTO SEMESTRAL (1 -> 3 -> #pm.sessionsPerBlock) · BLOQUE #pm.blockNumber
        ]\
        #text(fill: white, weight: "bold", size: 10.6pt)[#pm.semesterProjectTitle]\
        #text(fill: rgb("e2e8f0"), size: 7.5pt)[
          *Hito del Bloque:* #pm.blockMilestoneTitle · *Entregable:* #pm.blockDeliverableName
        ]
      ]
    )
    #v(3pt)
    #block(
      width: 100%,
      fill: rgb("fefce8"),
      stroke: (left: 3pt + accent-color, rest: 0.5pt + rgb("fde68a")),
      radius: (right: 3pt),
      inset: (x: 6pt, y: 3.5pt),
      [
        #text(fill: rgb("1e293b"), size: 7.2pt)[
          *Ensamblaje del bloque:* #trim-map-text(pm.assemblySummary, 200)
        ]
      ]
    )
    #v(3pt)
    #if piece-count >= 14 [
      #let half = calc.quo(piece-count + 1, 2)
      #let left-pieces = pieces.slice(0, half)
      #let right-pieces = pieces.slice(half)
      #let render-compact-col(sub-pieces) = table(
        columns: (20pt, 1fr, 1fr),
        stroke: 0.4pt + rgb("cbd5e1"),
        inset: (x: 2.5pt, y: 1.8pt),
        fill: (_, row) => if row == 0 { primary-color.lighten(90%) } else if calc.odd(row) { rgb("f8fafc") } else { white },
        text(fill: primary-color, weight: "bold", size: 6.2pt)[Ses.],
        text(fill: primary-color, weight: "bold", size: 6.2pt)[Insumo previo y avance],
        text(fill: primary-color, weight: "bold", size: 6.2pt)[Pieza entregable y criterio],
        ..sub-pieces.map(p => (
          text(fill: teal-color, weight: "bold", size: 6.2pt)[S#p.sessionNumber],
          [
            #text(fill: rgb("475569"), size: 5.7pt)[*De:* #trim-map-text(p.previousSessionInput, 62)]\
            #text(fill: rgb("1e293b"), size: 5.8pt)[*Avance:* #trim-map-text(p.dailyAdvance, 62)]
          ],
          [
            #text(fill: primary-color, weight: "bold", size: 5.8pt)[#trim-map-text(p.productDeliverable, 58)]\
            #text(fill: rgb("334155"), size: 5.6pt)[#trim-map-text(p.achievementCriterion, 58)]
            #if "closingInstrumentId" in p and p.closingInstrumentId != none [
              #text(fill: teal-color, weight: "bold", size: 5.4pt)[ · (#p.closingInstrumentId)]
            ]
          ],
        )).flatten()
      )
      #grid(
        columns: (1fr, 1fr),
        gutter: 4.5pt,
        render-compact-col(left-pieces),
        render-compact-col(right-pieces),
      )
    ] else [
      #table(
        columns: (26pt, 1.05fr, 1.25fr, 1.15fr),
        stroke: 0.45pt + rgb("cbd5e1"),
        inset: (x: 4pt, y: 2.5pt),
        fill: (_, row) => if row == 0 { primary-color.lighten(88%) } else if calc.odd(row) { rgb("f8fafc") } else { white },
        text(fill: primary-color, weight: "bold", size: 7pt)[Ses.],
        text(fill: primary-color, weight: "bold", size: 7pt)[Insumo de sesión previa],
        text(fill: primary-color, weight: "bold", size: 7pt)[Avance diario y entregable],
        text(fill: primary-color, weight: "bold", size: 7pt)[Criterio de logro y aporte],
        ..pieces.map(p => (
          text(fill: teal-color, weight: "bold", size: 7pt)[S#p.sessionNumber],
          text(fill: rgb("334155"), size: 6.8pt)[#trim-map-text(p.previousSessionInput, 95)],
          [
            #text(fill: primary-color, weight: "bold", size: 6.8pt)[#trim-map-text(p.productDeliverable, 80)]\
            #text(fill: rgb("1e293b"), size: 6.7pt)[#trim-map-text(p.dailyAdvance, 90)]
          ],
          [
            #text(fill: rgb("1e293b"), size: 6.7pt)[#trim-map-text(p.achievementCriterion, 85)]\
            #text(fill: rgb("475569"), size: 6.5pt)[Aporte: #trim-map-text(p.finalArtifactContribution, 85)]
            #if "closingInstrumentId" in p and p.closingInstrumentId != none [
              #text(fill: teal-color, weight: "bold", size: 6.3pt)[ · (#p.closingInstrumentId)]
            ]
          ],
        )).flatten()
      )
    ]
  ]
  #layout(size => {
    let natural-full = measure(box(width: size.width, map-body)).height
    let avail = size.height - 6pt
    if natural-full > avail and natural-full > 0pt {
      let f-est = calc.max(avail / natural-full, 0.68)
      let wide-w = size.width / f-est
      let natural-wide = measure(box(width: wide-w, map-body)).height
      let f = calc.min(calc.max(avail / natural-wide, 0.68), 1.0)
      let final-w = size.width / f
      let natural-final = measure(box(width: final-w, map-body)).height
      block(
        width: size.width,
        height: calc.min(natural-final * f, avail),
        clip: true,
        scale(x: f * 100%, y: f * 100%, origin: top + left, box(width: final-w, map-body)),
      )
    } else {
      map-body
    }
  })
]

// ============================================================================
// Función Maestra: Renderizado del Capítulo Completo
// ============================================================================
#let render-student-chapter(chapter) = [
  #let print-mode = is-print-edition(chapter)
  #let print-bleed = resolve-print-bleed(chapter)
  #let print-slug = 6mm
  #let trim-pad = if print-mode { print-bleed + print-slug } else { 0mm }
  #let show-crop-marks = print-mode and (not ("cropMarks" in chapter.printEdition) or chapter.printEdition.cropMarks != false)
  #let show-colophon = print-mode and (not ("includeColophonSpine" in chapter.printEdition) or chapter.printEdition.includeColophonSpine != false)

  // Modo opcional de compilación por bloques (chunkRender) para entornos <= 512 MB RAM:
  // preserva numeración continua de páginas, paridad de márgenes (recto/verso) e índice completo.
  #let has-chunk-render = "chunkRender" in chapter and chapter.chunkRender != none
  #let include-cover = not has-chunk-render or not ("includeCover" in chapter.chunkRender) or chapter.chunkRender.includeCover != false
  #let include-frontmatter = not has-chunk-render or not ("includeFrontmatter" in chapter.chunkRender) or chapter.chunkRender.includeFrontmatter != false
  #let include-trailing = not has-chunk-render or not ("includeTrailingSections" in chapter.chunkRender) or chapter.chunkRender.includeTrailingSections != false
  #let start-page-num = if has-chunk-render and "startPageNumber" in chapter.chunkRender and chapter.chunkRender.startPageNumber != none { int(chapter.chunkRender.startPageNumber) } else { 1 }
  #let frontmatter-sessions = if has-chunk-render and "frontmatterSessions" in chapter.chunkRender and chapter.chunkRender.frontmatterSessions != none { chapter.chunkRender.frontmatterSessions } else { chapter.sesiones }
  #let swap-binding-margins = calc.even(start-page-num)
  #let margin-inside = if swap-binding-margins { 1.6cm + trim-pad } else { 2.0cm + trim-pad }
  #let margin-outside = if swap-binding-margins { 2.0cm + trim-pad } else { 1.6cm + trim-pad }

  // Actualizar contador ANTES de #set page para que el header de la página 1 del chunk vea start-page-num
  #if start-page-num > 1 [
    #counter(page).update(start-page-num)
  ]

  // Configuración de Página Editorial (Digital Carta o Edición Imprenta con Bleed + Marcas de Corte)
  #set page(
    width: if print-mode { 215.9mm + 2 * trim-pad } else { 215.9mm },
    height: if print-mode { 279.4mm + 2 * trim-pad } else { 279.4mm },
    margin: (
      inside: margin-inside,
      outside: margin-outside,
      top: 1.65cm + trim-pad,
      bottom: 1.6cm + trim-pad,
    ),
    background: if show-crop-marks { render-crop-marks-background(chapter, print-bleed, print-slug) } else { none },
    header: context {
      let page-num = counter(page).get().first()
      if page-num > 1 [
        #grid(
          columns: (1fr, auto),
          align(left)[
            #text(fill: c-primary, weight: "bold", size: 8pt)[#chapter.uac]
            #text(fill: c-slate-muted, size: 8pt)[ · #chapter.bloque]
          ],
          align(right)[
            #text(fill: c-secondary, weight: "bold", size: 8pt)[SIGPDA-EMS]
          ]
        )
        #v(1.5pt)
        #line(length: 100%, stroke: 0.5pt + c-primary)
      ]
    },
    footer: context {
      let page-num = counter(page).get().first()
      if page-num > 1 [
        #line(length: 100%, stroke: 0.5pt + c-border)
        #v(1.5pt)
        #grid(
          columns: (1fr, auto),
          align(left)[
            #text(fill: c-slate-muted, size: 7.5pt)[
              Secretaría de Educación Pública de Puebla · DBEPA · Modelo MCCEMS
            ]
          ],
          align(right)[
            #text(fill: c-primary, weight: "bold", size: 8pt)[
              Página #page-num
            ]
          ]
        )
      ]
    }
  )

  // Tipografía editorial institucional
  // Nota H-04: Liberation Sans (SIL OFL) métricamente compatible con Arial, libre de licencias
  // propietarias y embebida en el contenedor del worker vía --font-path (/app/fonts).
  #set text(
    font: "Liberation Sans",
    size: 9.3pt,
    fill: c-slate-dark,
    lang: "es"
  )

  #set par(
    justify: true,
    leading: 0.45em
  )

  // 1. Portada Institucional
  #if include-cover [
    #render-institutional-cover(chapter)
  ]

  // 2. Página Preliminar / Índice y Metodología
  #if include-frontmatter [
    #page[
      #v(0.5cm)
      #text(fill: c-primary, weight: "bold", size: 16pt)[
        Contenido del Bloque y Metodología Autodidacta
      ]
      #v(0.2cm)
      #text(fill: c-secondary, size: 10pt)[
        #chapter.bloque
      ]
      #v(0.4cm)
      #line(length: 100%, stroke: 1pt + c-accent)

      #v(0.6cm)

      #callout-box(
        title: "¿Cómo aprender con este libro de texto?",
        bg-color: rgb("eff6ff"),
        border-color: rgb("2563eb"),
        [
          Este cuaderno de trabajo ha sido diseñado para que tú construyas tu conocimiento de forma autónoma. Cada sesión contiene:
          - *Objetivo*: La meta concreta de aprendizaje que alcanzarás.
          - *Punto de partida*: Un reto real de tu comunidad en el estado de Puebla (PAEC) para conectar la teoría con tu realidad.
          - *Teoría clara*: #resolve-ui-label(chapter, "methodologyTheoryBullet", "Conceptos clave, definiciones rigurosas y explicaciones claras sin tecnicismos innecesarios.")
          - *Ejemplo resuelto paso a paso*: #resolve-ui-label(chapter, "methodologyExampleBullet", "Casos y procedimientos aplicados paso a paso para observar el criterio en contexto.")
          - *Ponte a prueba*: Ejercicios con pistas estratégicas para que desarrolles tu razonamiento sin frustrarte.
          - *Conexión con tu vida y autoevaluación*: Preguntas de reflexión para verificar lo aprendido antes de avanzar.
        ]
      )

      #v(0.8cm)

      #text(fill: c-primary, weight: "bold", size: 12pt)[
        Mapa de Sesiones de Aprendizaje:
      ]
      #v(0.4cm)

      #for s in frontmatter-sessions [
        #let toc-title = strip-leading-session-prefix(s.titulo)
        #let show-toc-objetivo = normalize-dedupe-key(s.objetivo) != "" and normalize-dedupe-key(s.objetivo) != normalize-dedupe-key(toc-title)
        #grid(
          columns: (40pt, 1fr),
          gutter: 8pt,
          align(top)[
            #rect(
              fill: c-primary.lighten(90%),
              stroke: 0.5pt + c-primary,
              radius: 2pt,
              inset: (x: 4pt, y: 2pt),
              [#text(fill: c-primary, weight: "bold", size: 8pt)[S-#s.numero]]
            )
          ],
          align(top)[
            #text(weight: "bold", size: 8.8pt)[#toc-title]
            #if show-toc-objetivo [
              \ #text(fill: c-slate-muted, size: 7.8pt)[#s.objetivo]
            ]
            #v(1.5pt)
          ]
        )
      ]
    ]

    #pagebreak()
  ]

  // 3. Renderizado de Misiones, Sesiones y Cierres de Bloque (Proyecto + Evaluación NEM)
  #let ch-primary = resolve-ui-color(chapter, "primary", c-primary)
  #let ch-accent = resolve-ui-color(chapter, "accent", c-accent)
  #let ch-teal = resolve-ui-color(chapter, "teal", c-teal)
  #let chapter-missions = if "missions" in chapter and chapter.missions != none { chapter.missions } else { () }
  #let chapter-projects = if "projectSections" in chapter and chapter.projectSections != none { chapter.projectSections } else { () }
  #let chapter-evals = if "evaluationSections" in chapter and chapter.evaluationSections != none { chapter.evaluationSections } else { () }
  #let chapter-project-maps = if "projectMaps" in chapter and chapter.projectMaps != none { chapter.projectMaps } else { () }
  #let session-list = chapter.sesiones
  #for (session-idx, s) in session-list.enumerate() [
    #for pm in chapter-project-maps [
      #if pm.firstSession == s.numero [
        #render-project-backbone-map(pm, primary-color: ch-primary, accent-color: ch-accent, teal-color: ch-teal)
        #pagebreak()
      ]
    ]
    #for m in chapter-missions [
      #if m.startSession == s.numero [
        #render-mission-banner(m, chapter, primary-color: ch-primary, accent-color: ch-accent)
      ]
    ]
    #render-session-item(s, chapter)
    #for proj in chapter-projects [
      #if "afterSession" in proj and proj.afterSession == s.numero [
        #pagebreak()
        #render-project-section(proj, primary-color: ch-primary, accent-color: ch-accent)
      ]
    ]
    #for ev in chapter-evals [
      #if "afterSession" in ev and ev.afterSession == s.numero [
        #pagebreak()
        #render-evaluation-section(ev, primary-color: ch-primary, accent-color: ch-accent, teal-color: ch-teal)
      ]
    ]
    #if session-idx < session-list.len() - 1 [
      #pagebreak()
    ]
  ]
  #if include-trailing [
    #for proj in chapter-projects [
      #if not ("afterSession" in proj) or proj.afterSession == none [
        #pagebreak()
        #render-project-section(proj, primary-color: ch-primary, accent-color: ch-accent)
      ]
    ]
    #for ev in chapter-evals [
      #if not ("afterSession" in ev) or ev.afterSession == none [
        #pagebreak()
        #render-evaluation-section(ev, primary-color: ch-primary, accent-color: ch-accent, teal-color: ch-teal)
      ]
    ]
    #if show-colophon [
      #render-print-colophon(chapter, print-bleed)
    ]
  ]
]
