/**
 * visual-catalog-integrity.test.ts — Gate de integridad del Catálogo Visual V3
 * SIGPDA-EMS · Fase 0/1 del cierre visual (materiales + 105 escenas)
 *
 * Valida que el disco y el catálogo tipado sean la misma fuente de verdad:
 * - 316 materiales con PNG, alt y peso dentro de presupuesto.
 * - 105 escenas: 68 arquetipos + 3 temáticas TIC + 34 variantes verticales `05/06`.
 * - 0 huérfanos, 0 faltantes, 0 duplicados SHA-256.
 * - Prefijos reales de las variantes verticales (`dep`, `ser`, `idi`).
 * - Overrides existentes con formato/proporción/peso válidos.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { MATERIALES_CATALOG } from '@/lib/materials/materials-catalog';
import {
  EDITORIAL_SCENES_VERTICAL_VARIANTS,
  getEditorialSceneVerticalVariant,
  listAllEditorialScenes,
  listAllSceneAssets,
  listAllThematicSceneAssets,
  listAllVerticalSceneAssets,
  type EditorialSceneEntry,
} from '@/lib/visual-engine/editorial-scenes-catalog';
import {
  allocateEditorialSceneOnDisk,
  resolveInfographicVerticalVariant,
} from '@/lib/visual-engine/scene-allocator';
import { createNodeSceneFileExists } from '@/lib/visual-engine/scene-allocator-node';

const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, 'public');
const SCENES_DIR = path.join(PUBLIC_DIR, 'images', 'escenas');
const MATERIALS_DIR = path.join(PUBLIC_DIR, 'images', 'materiales');

const SCENE_MAX_BYTES = 500 * 1024;
const MATERIAL_MAX_BYTES = 512 * 1024;
const PRODUCTION_MAX_BYTES = 30 * 1024 * 1024;
const MATERIAL_COUNT = 316;

function absFromPublic(relativePath: string): string {
  return path.join(PUBLIC_DIR, relativePath.replace(/^\/+/, ''));
}

function relFromPublic(absolutePath: string): string {
  return `/${path.relative(PUBLIC_DIR, absolutePath).replace(/\\/g, '/')}`;
}

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listDiskScenePaths(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'overrides' || entry.name === '_extras') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.webp')) out.push(relFromPublic(full));
    }
  };
  walk(SCENES_DIR);
  return out.sort();
}

interface SceneMetadata {
  width?: number;
  height?: number;
  format?: string;
}

describe('Catálogo visual V3 — integridad, tipado 105/105 y presupuesto', () => {
  let allSceneAssets: EditorialSceneEntry[];
  let sceneMetadata: Map<string, SceneMetadata>;

  beforeAll(async () => {
    allSceneAssets = listAllSceneAssets();
    const existing = allSceneAssets.filter((entry) =>
      fs.existsSync(absFromPublic(entry.relativePath)),
    );
    const pairs = await Promise.all(
      existing.map(async (entry): Promise<readonly [string, SceneMetadata]> => {
        try {
          const metadata = await sharp(absFromPublic(entry.relativePath)).metadata();
          return [entry.relativePath, metadata] as const;
        } catch (error) {
          return [entry.relativePath, { format: `error: ${String(error)}` }] as const;
        }
      }),
    );
    sceneMetadata = new Map(pairs);
  }, 60_000);

  it('1. declara 105 escenas (68 + 3 temáticas + 34 verticales) sin duplicados', () => {
    expect(listAllEditorialScenes()).toHaveLength(68);
    expect(listAllThematicSceneAssets()).toHaveLength(3);
    expect(listAllVerticalSceneAssets()).toHaveLength(34);
    expect(allSceneAssets).toHaveLength(105);
    expect(new Set(allSceneAssets.map((entry) => entry.id)).size).toBe(105);
    expect(new Set(allSceneAssets.map((entry) => entry.relativePath)).size).toBe(105);
  });

  it('2. el disco coincide exactamente con el catálogo tipado (sin huérfanos ni faltantes)', () => {
    const typed = allSceneAssets.map((entry) => entry.relativePath).sort();
    expect(listDiskScenePaths()).toEqual(typed);
  });

  it('3. cada escena existe, es WebP con dimensiones canónicas, alt válido y peso ≤ 500 KB', () => {
    const problems: string[] = [];
    for (const entry of allSceneAssets) {
      const absolute = absFromPublic(entry.relativePath);
      if (!fs.existsSync(absolute)) {
        problems.push(`${entry.relativePath}: no existe`);
        continue;
      }
      const size = fs.statSync(absolute).size;
      if (size > SCENE_MAX_BYTES) {
        problems.push(`${entry.relativePath}: ${size} B > ${SCENE_MAX_BYTES} B`);
      }
      if (entry.alt.trim().length < 10) {
        problems.push(`${entry.relativePath}: alt demasiado corto`);
      }
      if (entry.relativePath.includes('_extras')) {
        problems.push(`${entry.relativePath}: referencia a _extras`);
      }
      const metadata = sceneMetadata.get(entry.relativePath);
      if (metadata?.format !== 'webp') {
        problems.push(`${entry.relativePath}: formato ${metadata?.format}`);
      }
      if (metadata?.width !== entry.width || metadata?.height !== entry.height) {
        problems.push(
          `${entry.relativePath}: ${metadata?.width}x${metadata?.height} != ${entry.width}x${entry.height}`,
        );
      }
      if (entry.aspectRatio === '16:9' && (entry.width !== 1600 || entry.height !== 900)) {
        problems.push(`${entry.relativePath}: descriptor 16:9 inconsistente`);
      }
      if (entry.aspectRatio === '4:5' && (entry.width !== 1200 || entry.height !== 1500)) {
        problems.push(`${entry.relativePath}: descriptor 4:5 inconsistente`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('4. las 34 variantes verticales usan los prefijos reales (dep, ser, idi) y son 4:5', () => {
    expect(
      getEditorialSceneVerticalVariant('actividades_fisicas_deportivas_salud', 'infografia_b').id,
    ).toBe('dep-05-infografia-b');
    expect(
      getEditorialSceneVerticalVariant('actividades_fisicas_deportivas_salud', 'infografia_c').id,
    ).toBe('dep-06-infografia-c');
    expect(
      getEditorialSceneVerticalVariant(
        'formacion_laboral_servicios_gestion_turismo',
        'infografia_b',
      ).id,
    ).toBe('ser-05-infografia-b');
    expect(
      getEditorialSceneVerticalVariant(
        'formacion_laboral_servicios_gestion_turismo',
        'infografia_c',
      ).id,
    ).toBe('ser-06-infografia-c');
    expect(getEditorialSceneVerticalVariant('lengua_extranjera_general', 'infografia_b').id).toBe(
      'idi-05-infografia-b',
    );
    expect(getEditorialSceneVerticalVariant('lengua_extranjera_general', 'infografia_c').id).toBe(
      'idi-06-infografia-c',
    );

    for (const pair of Object.values(EDITORIAL_SCENES_VERTICAL_VARIANTS)) {
      for (const entry of pair) {
        expect(entry.aspectRatio).toBe('4:5');
        expect(entry.archetype).toBe('practica');
        expect(entry.verticalVariant).toMatch(/^infografia_[bc]$/);
      }
    }
  });

  it('5. los 316 materiales tienen PNG en disco, alt ≥ 10 y peso ≤ 512 KB', () => {
    expect(MATERIALES_CATALOG).toHaveLength(MATERIAL_COUNT);
    const slugs = MATERIALES_CATALOG.map((item) => item.slug);
    expect(new Set(slugs).size).toBe(MATERIAL_COUNT);

    const diskSlugs = fs
      .readdirSync(MATERIALS_DIR)
      .filter((file) => file.endsWith('.png') && file !== '_placeholder.png')
      .map((file) => file.replace(/\.png$/, ''));
    expect(diskSlugs.sort()).toEqual(slugs.slice().sort());

    const problems: string[] = [];
    for (const item of MATERIALES_CATALOG) {
      const absolute = path.join(MATERIALS_DIR, `${item.slug}.png`);
      if (!fs.existsSync(absolute)) {
        problems.push(`${item.slug}: no existe`);
        continue;
      }
      if (fs.statSync(absolute).size > MATERIAL_MAX_BYTES) {
        problems.push(`${item.slug}: excede 512 KB`);
      }
      if (item.altText.trim().length < 10) {
        problems.push(`${item.slug}: alt demasiado corto`);
      }
      if (!/^[a-z0-9-]+$/.test(item.slug)) {
        problems.push(`${item.slug}: slug inválido`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('6. no hay duplicados SHA-256 entre escenas y materiales de producción', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    const assets = [
      ...allSceneAssets.map((entry) => entry.relativePath),
      ...MATERIALES_CATALOG.map((item) => `/images/materiales/${item.slug}.png`),
    ];
    for (const relativePath of assets) {
      const hash = sha256(absFromPublic(relativePath));
      const previous = seen.get(hash);
      if (previous) duplicates.push(`${relativePath} == ${previous}`);
      else seen.set(hash, relativePath);
    }
    expect(duplicates).toEqual([]);
  });

  it('7. el presupuesto de producción total es ≤ 30 MB y _extras está excluido del Docker', () => {
    const productionBytes = [
      ...allSceneAssets.map((entry) => fs.statSync(absFromPublic(entry.relativePath)).size),
      ...MATERIALES_CATALOG.map((item) =>
        fs.statSync(path.join(MATERIALS_DIR, `${item.slug}.png`)).size,
      ),
    ].reduce((sum, bytes) => sum + bytes, 0);
    expect(productionBytes).toBeLessThanOrEqual(PRODUCTION_MAX_BYTES);

    const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    expect(dockerignore).toContain('public/images/materiales/_extras');
    expect(dockerignore).toContain('public/images/escenas/_extras');
  });

  it('8. el allocator resuelve las variantes verticales con prefijo distinto (dep, ser, idi)', () => {
    const fileExists = createNodeSceneFileExists();
    const cases = [
      { domainId: 'actividades_fisicas_deportivas_salud' as const, expected: 'dep-05-infografia-b' },
      { domainId: 'formacion_laboral_servicios_gestion_turismo' as const, expected: 'ser-05-infografia-b' },
      { domainId: 'lengua_extranjera_general' as const, expected: 'idi-05-infografia-b' },
    ];

    for (const { domainId, expected } of cases) {
      const baseScene = allocateEditorialSceneOnDisk({
        domainId,
        blockNumber: 1,
        missionIndex: 1,
        role: 'infographic_activity',
        fileExists,
      });
      expect(baseScene, `${domainId}: falta 03-practica`).not.toBeNull();
      const variant = resolveInfographicVerticalVariant({
        baseScene: baseScene!,
        blockNumber: 1,
        missionIndex: 1,
      });
      expect(variant?.id).toBe(expected);
      expect(fileExists(variant!.relativePath)).toBe(true);
    }
  });

  it('9. los overrides existentes respetan formato, peso y proporción', async () => {
    const overridesDir = path.join(SCENES_DIR, 'overrides');
    if (!fs.existsSync(overridesDir)) return;
    const files = fs.readdirSync(overridesDir).filter((file) => /\.(webp|png)$/i.test(file));
    for (const file of files) {
      const absolute = path.join(overridesDir, file);
      expect(file).toMatch(
        /^[a-z0-9-]+-(portada|concepto|practica|comunidad|infografia-b|infografia-c)\.(webp|png)$/,
      );
      expect(fs.statSync(absolute).size, file).toBeLessThanOrEqual(SCENE_MAX_BYTES);
      const metadata = await sharp(absolute).metadata();
      const isLandscape = metadata.width === 1600 && metadata.height === 900;
      const isPortrait = metadata.width === 1200 && metadata.height === 1500;
      expect(isLandscape || isPortrait, `${file}: ${metadata.width}x${metadata.height}`).toBe(
        true,
      );
    }
  });

  it('10. resuelve las 6 portadas override Lote 2 para block_cover B1 sin repetirlas cuando se pasan en avoidSceneIds', () => {
    const fileExists = createNodeSceneFileExists(PUBLIC_DIR);
    const pilotCases: Array<[string, string]> = [
      ['Cultura Digital I', '/images/escenas/overrides/cultura-digital-i-portada.webp'],
      ['Cultura Digital I. Ciudadanía digital', '/images/escenas/overrides/cultura-digital-i-portada.webp'],
      ['Pensamiento Matemático I', '/images/escenas/overrides/pensamiento-matematico-i-portada.webp'],
      ['Lengua y Comunicación I', '/images/escenas/overrides/lengua-y-comunicacion-i-portada.webp'],
      [
        'Ciencias Naturales, Experimentales y Tecnología I',
        '/images/escenas/overrides/ciencias-naturales-experimentales-y-tecnologia-i-portada.webp',
      ],
      ['Ciencias Sociales I', '/images/escenas/overrides/ciencias-sociales-i-portada.webp'],
      ['Humanidades I', '/images/escenas/overrides/humanidades-i-portada.webp'],
    ];

    for (const [uacName, expectedPath] of pilotCases) {
      const cover = allocateEditorialSceneOnDisk({
        uacName,
        blockNumber: 1,
        role: 'block_cover',
        topicText: 'software datos algoritmos redes ciudadanía',
        preferPortadaV2: true,
        fileExists,
      });
      expect(cover?.source, uacName).toBe('override');
      expect(cover?.relativePath, uacName).toBe(expectedPath);

      const divider = allocateEditorialSceneOnDisk({
        uacName,
        blockNumber: 1,
        role: 'block_cover',
        topicText: 'software datos algoritmos redes ciudadanía',
        avoidSceneIds: cover?.id ? [cover.id] : undefined,
        preferPortadaV2: true,
        fileExists,
      });
      expect(divider?.id, `${uacName} divider`).not.toBe(cover?.id);

      const interiorMission = allocateEditorialSceneOnDisk({
        uacName,
        blockNumber: 1,
        missionIndex: 2,
        role: 'mission_3',
        fileExists,
      });
      expect(interiorMission?.id, `${uacName} M3 no debe duplicar portada override`).not.toBe(cover?.id);
    }
  });
});
