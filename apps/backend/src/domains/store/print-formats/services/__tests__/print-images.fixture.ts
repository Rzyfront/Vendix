import { RequestContextService } from '@common/context/request-context.service';
import { PrintImagesService } from '../print-images.service';
import { FormatAdapterRegistryService } from '../format-adapter-registry.service';
import type { PreparedAppImage } from '../../../apps/media/app-media.service';

/** QUI-1200 P4 — shared harness of the print image library specs. */
export const STORE = 7;
export const OTHER_STORE = 8;

export interface FakeGalleryRow {
  id: number;
  store_id: number;
  kind: 'image' | 'document';
  s3_key: string;
  thumb_key: string | null;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  alt: string | null;
  created_at: Date;
  deleted_at: Date | null;
}

export function galleryRow(over: Partial<FakeGalleryRow> = {}): FakeGalleryRow {
  const id = over.id ?? 1;
  return {
    id,
    store_id: STORE,
    kind: 'image',
    s3_key: `stores/${over.store_id ?? STORE}/apps/shared/img-${id}.png`,
    thumb_key: `stores/${over.store_id ?? STORE}/apps/shared/thumb_img-${id}.png`,
    mime_type: 'image/png',
    size_bytes: 2048,
    width: 400,
    height: 120,
    alt: `Imagen ${id}`,
    created_at: new Date('2026-12-01T10:00:00Z'),
    deleted_at: null,
    ...over,
  };
}

export function imageSection(mediaId: number, over: Record<string, unknown> = {}) {
  return {
    id: `img_${mediaId}`,
    type: 'image',
    title: 'Imagen',
    enabled: true,
    order: 90,
    image: { source: 'media', media_id: mediaId, width_mm: 40, align: 'center', opacity: 100, mode: 'inline' },
    ...over,
  };
}

interface Where {
  id?: number;
  kind?: string;
  deleted_at?: null;
  alt?: { contains: string };
}

/**
 * In-memory gallery that behaves like the store-scoped client: every query
 * only sees the rows of the store in the request context, the way
 * `StorePrismaService` injects `store_id`.
 */
export function buildPrintImagesHarness(seed: {
  media?: FakeGalleryRow[];
  configs?: Array<{ store_id: number; format_type: string; overrides: unknown }>;
  templates?: Array<{ id: number; store_id: number | null; name: string; format_type: string; definition: unknown }>;
} = {}) {
  const media = [...(seed.media ?? [])];
  const configs = [...(seed.configs ?? [])];
  const templates = [...(seed.templates ?? [])];
  const currentStore = () => RequestContextService.getStoreId();

  const visible = (where: Where = {}) =>
    media
      .filter((row) => row.store_id === currentStore())
      .filter((row) => where.id === undefined || row.id === where.id)
      .filter((row) => where.kind === undefined || row.kind === where.kind)
      .filter((row) => where.deleted_at !== null || row.deleted_at === null)
      .filter(
        (row) =>
          !where.alt?.contains ||
          (row.alt ?? '').toLowerCase().includes(where.alt.contains.toLowerCase()),
      )
      .sort((a, b) => b.id - a.id);

  const prisma = {
    store_app_media: {
      findMany: jest.fn(async ({ where, skip = 0, take = 24 }: { where: Where; skip?: number; take?: number }) =>
        visible(where).slice(skip, skip + take),
      ),
      count: jest.fn(async ({ where }: { where: Where }) => visible(where).length),
      findFirst: jest.fn(async ({ where }: { where: Where }) => visible(where)[0] ?? null),
    },
    store_print_format_configs: {
      findMany: jest.fn(async () => configs.filter((config) => config.store_id === currentStore())),
    },
    // Not store-scoped in StorePrismaService: only the explicit predicate filters.
    print_templates: {
      findMany: jest.fn(async ({ where }: { where?: { store_id?: number } } = {}) =>
        templates.filter((template) => where?.store_id === undefined || template.store_id === where.store_id),
      ),
    },
  };

  const s3 = {
    signUrl: jest.fn(async (key: string) => `https://signed.test/${key}`),
  };

  const appMedia = {
    uploadPreparedImage: jest.fn(async (image: PreparedAppImage) => {
      const row = galleryRow({
        id: 99,
        store_id: currentStore() ?? STORE,
        mime_type: image.mime,
        size_bytes: image.buffer.length,
        width: image.width,
        height: image.height,
        alt: 'firma',
      });
      media.push(row);
      return row;
    }),
    updateAlt: jest.fn(async (id: number, alt: string | null) => {
      const row = media.find((candidate) => candidate.id === id)!;
      row.alt = alt;
      return row;
    }),
    remove: jest.fn(async (id: number) => {
      media.find((candidate) => candidate.id === id)!.deleted_at = new Date();
      return { deleted: true as const };
    }),
  };

  const service = new PrintImagesService(
    prisma as never,
    s3 as never,
    appMedia as never,
    new FormatAdapterRegistryService(),
  );
  return { service, prisma, s3, appMedia, media };
}
