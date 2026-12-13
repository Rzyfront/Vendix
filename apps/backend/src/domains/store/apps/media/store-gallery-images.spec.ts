import { listStoreGalleryImages } from './store-gallery-images';

/**
 * QUI-1200 (S6) · Helper shared by «Diseñar con Vex» of Apps and of the print
 * templates. Extracted from the Apps service without changing its result:
 * the most recent active images of the store, plus the requested ids that
 * did not make it, listed first.
 */
describe('listStoreGalleryImages', () => {
  const row = (id: number) => ({ id, alt: `Foto ${id}`, app_kind: null, width: 100, height: 50 });

  function prismaWith(recent: ReturnType<typeof row>[], extra: ReturnType<typeof row>[] = []) {
    const findMany = jest.fn().mockResolvedValueOnce(recent).mockResolvedValueOnce(extra);
    return { prisma: { store_app_media: { findMany } } as never, findMany };
  }

  it('lists the most recent active images of the store (20 by default) and nothing else', async () => {
    const { prisma, findMany } = prismaWith([row(5), row(4)]);
    await expect(listStoreGalleryImages(prisma, 22)).resolves.toEqual([row(5), row(4)]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { store_id: 22, kind: 'image', deleted_at: null },
      orderBy: { id: 'desc' },
      take: 20,
      select: { id: true, alt: true, app_kind: true, width: true, height: true },
    });
  });

  it('adds the requested ids outside the recent page first, filtered by the same store', async () => {
    const { prisma, findMany } = prismaWith([row(5), row(4)], [row(1)]);
    await expect(listStoreGalleryImages(prisma, 22, { includeIds: [4, 1], take: 30 })).resolves.toEqual([
      row(1),
      row(5),
      row(4),
    ]);
    expect(findMany.mock.calls[0][0].take).toBe(30);
    expect(findMany.mock.calls[1][0].where).toEqual({
      id: { in: [1] },
      store_id: 22,
      kind: 'image',
      deleted_at: null,
    });
  });
});
