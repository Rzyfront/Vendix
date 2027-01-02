import { Prisma } from '@prisma/client';
import { rememberFixedReads } from './import-fixed-reads';

/** u5-38 · the page asks once for what does not change while it is written. */
describe('rememberFixedReads (u5-38)', () => {
  const tx = () => ({
    stores: {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, settings: { taxes: [1] }, rate: new Prisma.Decimal('1.5') })),
      update: jest.fn(async () => ({})),
    },
    products: { findUnique: jest.fn(async () => ({ id: 1 })) },
    $queryRaw: jest.fn(async () => []),
  });

  it('the same question is asked once, and each store has its own answer', async () => {
    const real = tx();
    const db = rememberFixedReads(real);
    const [first, again, other] = await Promise.all([1, 1, 2].map((id) => db.stores.findUnique({ where: { id } })));
    expect([first.id, again.id, other.id]).toEqual([1, 1, 2]);
    expect(real.stores.findUnique).toHaveBeenCalledTimes(2);
    expect(first.rate).toBeInstanceOf(Prisma.Decimal);
  });

  it('what one caller changes in its answer does not reach the next', async () => {
    const db = rememberFixedReads(tx());
    (await db.stores.findUnique({ where: { id: 1 } })).settings.taxes.push(2);
    expect((await db.stores.findUnique({ where: { id: 1 } })).settings.taxes).toEqual([1]);
  });

  it('products and raw queries always go to the database; a write or a failure forgets', async () => {
    const real = tx();
    const db = rememberFixedReads(real);
    for (let i = 0; i < 2; i += 1) {
      await db.products.findUnique();
      await db.$queryRaw();
      await db.stores.findUnique({ where: { id: 1 } });
      await db.stores.update();
    }
    expect(real.products.findUnique).toHaveBeenCalledTimes(2);
    expect(real.$queryRaw).toHaveBeenCalledTimes(2);
    expect(real.stores.findUnique).toHaveBeenCalledTimes(2);

    real.stores.findUnique.mockRejectedValueOnce(new Error('busy'));
    await expect(db.stores.findUnique({ where: { id: 9 } })).rejects.toThrow('busy');
    expect((await db.stores.findUnique({ where: { id: 9 } })).id).toBe(9);
  });
});
