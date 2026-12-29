import { EmbeddingSourceService } from './embedding-source.service';

const STORE = { store_id: 7, organization_id: 3 };

/** QUI-1478: one text per record, always inside its store. */
describe('EmbeddingSourceService', () => {
  const build = (rows: Record<string, unknown[]>) => {
    const model = (name: string) => ({
      findMany: jest.fn(async (_args: any) => rows[name] ?? []),
    });
    const prisma = {
      products: model('products'),
      users: model('users'),
      orders: model('orders'),
      suppliers: model('suppliers'),
      expenses: model('expenses'),
    };
    return { prisma, source: new EmbeddingSourceService(prisma as any) };
  };

  it('composes the text of a product with its categories', async () => {
    const { source, prisma } = build({
      products: [
        {
          id: 1,
          name: 'Harina',
          description: 'Fina',
          product_categories: [{ categories: { name: 'Despensa' } }],
        },
      ],
    });
    await expect(source.contentOf(STORE, 'product', 1)).resolves.toBe(
      'Harina. Fina. Category: Despensa',
    );
    expect(prisma.products.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [1] },
      store_id: 7,
      state: { not: 'archived' },
    });
  });

  it('every kind is limited to the store or its organization', async () => {
    const { source, prisma } = build({});
    for (const type of ['customer', 'order', 'supplier', 'expense'] as const)
      await source.page(STORE, type, { take: 5 });
    const where = (name: keyof typeof prisma) =>
      prisma[name].findMany.mock.calls[0][0].where;
    expect(where('users').store_users).toEqual({ some: { store_id: 7 } });
    expect(where('orders').store_id).toBe(7);
    expect(where('expenses').store_id).toBe(7);
    expect(where('suppliers')).toMatchObject({
      organization_id: 3,
      AND: [{ OR: [{ store_id: 7 }, { store_id: null }] }],
    });
  });

  it('a record that is not there has no text', async () => {
    const { source } = build({});
    await expect(source.contentOf(STORE, 'order', 1)).resolves.toBeNull();
  });

  it('the normal search stops at the limit and tries the words as typed', async () => {
    const { source, prisma } = build({});
    prisma.products.findMany.mockImplementation(async (args: any) =>
      JSON.stringify(args.where).includes('café')
        ? [{ id: 1, name: 'Café', description: null, product_categories: [] }]
        : [],
    );
    await expect(
      source.searchByWords(STORE, 'Café', ['product', 'customer'], 1),
    ).resolves.toEqual([
      { entity_type: 'product', entity_id: 1, content: 'Café' },
    ]);
  });

  it('a search without words finds nothing instead of everything', async () => {
    const { source, prisma } = build({});
    await expect(
      source.searchByWords(STORE, ' ¿? ', ['product'], 5),
    ).resolves.toEqual([]);
    expect(prisma.products.findMany).not.toHaveBeenCalled();
  });
});
