import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/** A gallery image as Vex sees it: never the file, its key or a URL. */
export interface StoreGalleryImageSummary {
  id: number;
  alt: string | null;
  app_kind: string | null;
  width: number | null;
  height: number | null;
}

const SUMMARY_SELECT = {
  id: true,
  alt: true,
  app_kind: true,
  width: true,
  height: true,
} as const;

/**
 * Active images of the store gallery (`store_app_media`) that Vex may use:
 * the `take` most recent, plus the `includeIds` that did not make it (just
 * uploaded, or already placed in the document being designed) listed first.
 * Shared by «Diseñar con Vex» of Apps and of the print templates (QUI-1200 S6),
 * always filtered by the store it receives, besides the scoped client.
 */
export async function listStoreGalleryImages(
  prisma: Pick<StorePrismaService, 'store_app_media'>,
  storeId: number,
  options: { includeIds?: readonly number[]; take?: number } = {},
): Promise<StoreGalleryImageSummary[]> {
  const includeIds = options.includeIds ?? [];
  const rows = await prisma.store_app_media.findMany({
    where: { store_id: storeId, kind: 'image', deleted_at: null },
    orderBy: { id: 'desc' },
    take: options.take ?? 20,
    select: SUMMARY_SELECT,
  });
  const missing = includeIds.filter((id) => !rows.some((row) => row.id === id));
  if (missing.length === 0) return rows;
  const extra = await prisma.store_app_media.findMany({
    where: { id: { in: missing }, store_id: storeId, kind: 'image', deleted_at: null },
    select: SUMMARY_SELECT,
  });
  return [...extra, ...rows];
}
