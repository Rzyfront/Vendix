import { extractS3KeyFromUrl } from '../helpers/s3-url.helper';
import { buildImageSizes } from './image-sizes';
import { classifyPublicImage } from './public-image-policy';
import type { GenerateResult } from './public-images.service';

/** Imagen de la lista permitida que algún registro usa hoy. */
export interface PublicImageReference {
  key: string;
  used_by_product: boolean;
}

type StoreRow = { store_id: number | null };

/** Parte de Prisma que usa el listado (la API y el comando pasan la suya). */
export interface PublicImageReferenceDb {
  product_images: {
    findMany(args: object): Promise<{ id: number; image_url: string | null }[]>;
  };
  categories: { findMany(args: object): Promise<{ image_url: string | null }[]> };
  brands: { findMany(args: object): Promise<{ logo_url: string | null }[]> };
  stores: { findMany(args: object): Promise<{ logo_url: string | null }[]> };
  store_settings: { findMany(args: object): Promise<{ settings: unknown }[]> };
  store_app_media: { findMany(args: object): Promise<{ s3_key: string }[]> };
  lodging_unit_types: { findMany(args: object): Promise<{ images: string[] }[]> };
  public_image_sizes: {
    findMany(args: object): Promise<({ source_key: string; recipe: string } & StoreRow)[]>;
  };
}

const PAGE = 1000;

/** Banners y logo guardados en la configuración de la tienda en línea. */
function settingsImages(settings: unknown): unknown[] {
  const s = settings as {
    branding?: { logo_url?: unknown };
    ecommerce?: {
      inicio?: { logo_url?: unknown };
      slider?: { photos?: { url?: unknown }[] };
    };
  } | null;
  const photos = s?.ecommerce?.slider?.photos;
  return [
    s?.branding?.logo_url,
    s?.ecommerce?.inicio?.logo_url,
    ...(Array.isArray(photos) ? photos.map((photo) => photo?.url) : []),
  ];
}

/**
 * Lista, sin repetir, las imágenes que muestran las pantallas públicas de esas
 * tiendas (`null` = todas). Parte de la base y no de las carpetas de S3: así
 * no se convierte un archivo que ningún registro usa.
 *
 * Incluye borradores e insumos: el panel y el POS también los muestran, y así su
 * copia ya está lista al activarlos.
 */
export async function listPublicImageReferences(
  db: PublicImageReferenceDb,
  bucket: string,
  store_ids: number[] | null,
): Promise<PublicImageReference[]> {
  const found = new Map<string, boolean>();
  const add = (value: unknown, used_by_product = false) => {
    if (typeof value !== 'string') return;
    const key = extractS3KeyFromUrl(value, bucket);
    if (!key || /^(https?|data):/i.test(key)) return;
    found.set(key, used_by_product || (found.get(key) ?? false));
  };
  const store = store_ids ? { store_id: { in: store_ids } } : {};

  for (let last = 0; ; ) {
    const rows = await db.product_images.findMany({
      where: { id: { gt: last }, products: { is: store } },
      select: { id: true, image_url: true },
      orderBy: { id: 'asc' },
      take: PAGE,
    });
    rows.forEach((row) => add(row.image_url, true));
    if (rows.length < PAGE) break;
    last = rows[rows.length - 1].id;
  }
  const [categories, brands, stores, settings, media, rooms] = [
    await db.categories.findMany({ where: { ...store, image_url: { not: null } }, select: { image_url: true } }),
    await db.brands.findMany({ where: { ...store, logo_url: { not: null } }, select: { logo_url: true } }),
    await db.stores.findMany({
      where: { ...(store_ids ? { id: { in: store_ids } } : {}), logo_url: { not: null } },
      select: { logo_url: true },
    }),
    await db.store_settings.findMany({ where: store, select: { settings: true } }),
    // También las borradas de la galería: una página publicada las sigue mostrando.
    await db.store_app_media.findMany({
      where: { ...store, kind: 'image', app_kind: { not: null } },
      select: { s3_key: true },
    }),
    await db.lodging_unit_types.findMany({ where: store, select: { images: true } }),
  ];
  categories.forEach((row) => add(row.image_url));
  brands.forEach((row) => add(row.logo_url));
  stores.forEach((row) => add(row.logo_url));
  settings.forEach((row) => settingsImages(row.settings).forEach((url) => add(url)));
  media.forEach((row) => add(row.s3_key));
  rooms.forEach((row) => row.images.forEach((url) => add(url)));

  return [...found].map(([key, used_by_product]) => ({ key, used_by_product }));
}

/** Lo que además hace falta para saber si una imagen sigue en uso. */
export interface PublicImageCleanupDb extends PublicImageReferenceDb {
  organizations: { findMany(args: object): Promise<{ logo_url: string | null }[]> };
  organization_settings: { findMany(args: object): Promise<{ settings: unknown }[]> };
  domain_settings: { findMany(args: object): Promise<{ config: unknown }[]> };
}

/** Todos los textos de una configuración, a cualquier profundidad. */
function textsIn(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (node === null || typeof node !== 'object') return [];
  return Object.values(node).flatMap(textsIn);
}

/** Una foto recién subida puede no estar guardada aún en su formulario. */
const UNUSED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Quita la copia pública de las imágenes que ya nadie usa: al cambiar la foto
 * de una categoría, marca, logo o banner, la anterior no debe seguir pública.
 * Revisa el uso en todas las tiendas y nunca toca la original. Si se equivocara,
 * la pantalla usa la foto completa y el repaso vuelve a crear la copia.
 */
export async function removeUnusedPublicImages(
  db: PublicImageCleanupDb,
  bucket: string,
  remove: (key: string) => Promise<void>,
  now = Date.now(),
): Promise<number> {
  const rows = await db.public_image_sizes.findMany({
    where: { updated_at: { lt: new Date(now - UNUSED_AFTER_MS) } },
    select: { source_key: true },
  });
  if (rows.length === 0) return 0;

  const used = new Set((await listPublicImageReferences(db, bucket, null)).map((ref) => ref.key));
  const settings = [
    ...(await db.organizations.findMany({ select: { logo_url: true } })),
    ...(await db.organization_settings.findMany({ select: { settings: true } })),
    ...(await db.domain_settings.findMany({ select: { config: true } })),
    ...(await db.store_settings.findMany({ select: { settings: true } })),
  ];
  for (const text of settings.flatMap(textsIn)) {
    const key = extractS3KeyFromUrl(text, bucket);
    if (key) used.add(key);
  }

  const unused = rows.filter((row) => !used.has(row.source_key));
  for (const row of unused) await remove(row.source_key);
  return unused.length;
}

export interface BackfillOptions {
  /** `null` = todas las tiendas. */
  store_ids: number[] | null;
  /** Sin esto solo se simula: no escribe nada. */
  run: boolean;
  /** Máximo de imágenes a convertir en esta corrida. */
  limit?: number;
  /** Descanso entre imágenes, para no frenar el servidor. */
  pause_ms?: number;
  /** Solo en simulación: cuántas pendientes se convierten en memoria para medir. */
  sample?: number;
}

export interface BackfillReport {
  simulated: boolean;
  /** Imágenes distintas que usan las pantallas públicas. */
  total: number;
  /** Fuera de la lista permitida: siguen como hoy. */
  not_allowed: number;
  already_done: number;
  pending: number;
  converted: number;
  skipped: { key: string; reason: string }[];
  failed: { key: string; reason: string }[];
  /** Peso de las originales convertidas o medidas. */
  source_bytes: number;
  /** Peso del tamaño de tarjeta (480 px o el mayor disponible). */
  card_bytes: number;
  /** Peso de todos los tamaños creados. */
  stored_bytes: number;
  measured: number;
  stopped: boolean;
}

export interface BackfillDeps {
  db: PublicImageReferenceDb;
  bucket: string;
  recipe: string;
  generate(key: string, options: { usedByProduct: boolean }): Promise<GenerateResult>;
  download(key: string): Promise<Buffer>;
  log?(message: string): void;
  /** `true` = terminar la imagen en curso y parar (se retoma repitiendo). */
  shouldStop?(): boolean;
}

const cardBytes = (sizes: { width: number; bytes: number }[]) =>
  (sizes.find((size) => size.width >= 480) ?? sizes[sizes.length - 1]).bytes;

/**
 * Convierte las imágenes actuales, una por una. Se puede cortar y repetir: lo
 * ya hecho se salta. Nunca borra ni reemplaza la original.
 */
export async function backfillPublicImages(
  deps: BackfillDeps,
  options: BackfillOptions,
): Promise<BackfillReport> {
  const { db, log = () => undefined } = deps;
  const references = await listPublicImageReferences(db, deps.bucket, options.store_ids);
  const allowed = references.filter((ref) =>
    classifyPublicImage(ref.key, { usedByProduct: ref.used_by_product }),
  );
  const done = new Set<string>();
  for (let i = 0; i < allowed.length; i += PAGE) {
    const rows = await db.public_image_sizes.findMany({
      where: { source_key: { in: allowed.slice(i, i + PAGE).map((ref) => ref.key) } },
      select: { source_key: true, recipe: true, store_id: true },
    });
    rows.filter((row) => row.recipe === deps.recipe).forEach((row) => done.add(row.source_key));
  }
  const pending = allowed.filter((ref) => !done.has(ref.key));

  const report: BackfillReport = {
    simulated: !options.run,
    total: references.length,
    not_allowed: references.length - allowed.length,
    already_done: done.size,
    pending: pending.length,
    converted: 0,
    skipped: [],
    failed: [],
    source_bytes: 0,
    card_bytes: 0,
    stored_bytes: 0,
    measured: 0,
    stopped: false,
  };
  const measure = (source_bytes: number, sizes: { width: number; bytes: number }[]) => {
    report.measured += 1;
    report.source_bytes += source_bytes;
    report.card_bytes += cardBytes(sizes);
    report.stored_bytes += sizes.reduce((sum, size) => sum + size.bytes, 0);
  };
  const max = options.run ? (options.limit ?? Infinity) : (options.sample ?? 0);

  for (const ref of pending) {
    if ((options.run ? report.converted : report.measured) >= max) break;
    if (deps.shouldStop?.()) {
      report.stopped = true;
      break;
    }
    try {
      if (options.run) {
        const result = await deps.generate(ref.key, { usedByProduct: ref.used_by_product });
        if (result.status === 'created') {
          report.converted += 1;
          measure(result.source_bytes, result.sizes);
          if (report.converted % 50 === 0) log(`${report.converted} de ${pending.length} convertidas`);
        } else if (result.status === 'skipped') {
          report.skipped.push({ key: ref.key, reason: result.reason });
        }
      } else {
        const image = classifyPublicImage(ref.key, { usedByProduct: ref.used_by_product })!;
        const source = await deps.download(ref.key);
        const built = await buildImageSizes(ref.key, source, image.kind);
        measure(source.length, built.files.map((f) => ({ width: f.width, bytes: f.buffer.length })));
      }
    } catch (error) {
      // Una imagen con problemas no detiene el lote: se sigue viendo como hoy.
      report.failed.push({ key: ref.key, reason: (error as Error)?.message ?? String(error) });
    }
    if (options.pause_ms) await new Promise((resolve) => setTimeout(resolve, options.pause_ms));
  }
  return report;
}
