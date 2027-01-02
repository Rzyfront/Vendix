import { CHAT_SELLABLE_WHERE } from '../../../customers/crm/chat-orders/sellable-catalog.util';
import { sellableStockLevelsWhere } from '../../../inventory/shared/helpers/pos-stock-scope.helper';
import { chatCatalogPrices, searchChatCatalog } from './chat-catalog';
import { chatCatalogEntry, matchBigChatCatalog, matchChatCatalog } from './chat-catalog-match.util';

/** QUI-1547 · Which products the AI of a chat sees, with their price and availability. */
const product = (id: number, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  sku: null,
  base_price: '10000',
  product_type: 'physical',
  requires_booking: false,
  is_combo: false,
  pricing_type: 'unit',
  price_unit_quantity: 1,
  track_inventory: true,
  is_on_sale: false,
  sale_price: null,
  service_pricing_type: null,
  service_duration_minutes: null,
  product_tax_assignments: [],
  product_variants: [],
  product_categories: [],
  stock_levels: [{ product_variant_id: null, quantity_available: 5 }],
  ...over,
});

function setup(rows: ReturnType<typeof product>[], settings: unknown = {}) {
  const findMany = jest.fn(async ({ where }: any) =>
    rows.filter((r) => (where.id.in ? where.id.in.includes(r.id) : r.id > where.id.gt)),
  );
  const prisma = { products: { findMany }, store_settings: { findFirst: jest.fn(async () => ({ settings })) } };
  return { findMany, search: (query: string, limit = 15) => searchChatCatalog(prisma as never, 3, query, limit) };
}

describe('QUI-1547 · chatCatalogPrices (review r24 m1)', () => {
  const prices = (rows: ReturnType<typeof product>[], text: string) =>
    chatCatalogPrices({ products: { findMany: jest.fn(async ({ where }: any) => rows.filter((r) => (where.id.in ? where.id.in.includes(r.id) : r.id > where.id.gt))) } } as never, 3, text);

  it('DINERO: what the named products cost, tax included, and nothing else', async () => {
    const rows = [product(1, 'Hamburguesa doble', { product_tax_assignments: [{ tax_categories: { tax_rates: [{ rate: '0.08' }] } }] }), product(2, 'Gaseosa')];
    await expect(prices(rows, 'quiero 2 hamburguesas dobles')).resolves.toEqual([{ name: 'Hamburguesa doble', prices: [10800] }]);
    await expect(prices(rows, 'hola')).resolves.toEqual([]);
  });

  it('what is sold by weight has no single price: nothing is compared', async () =>
    expect(prices([product(1, 'Queso campesino', { pricing_type: 'weight' })], 'queso')).resolves.toEqual([]));
});

describe('QUI-1547 · searchChatCatalog', () => {
  it('only reads active, sellable products, published online or not', async () => {
    const t = setup([product(1, 'Hamburguesa')]);
    await t.search('hamburguesa');
    expect(CHAT_SELLABLE_WHERE.state).toBe('active');
    for (const [args] of t.findMany.mock.calls) {
      expect(args.where).toMatchObject(CHAT_SELLABLE_WHERE);
      expect(JSON.stringify(args.where)).not.toContain('available_for_ecommerce');
    }
  });

  it('gives the price the customer pays, tax included, and lists what is sold out last', async () => {
    const t = setup([
      product(1, 'Hamburguesa Agotada', { stock_levels: [] }),
      product(2, 'Hamburguesa', {
        product_tax_assignments: [{ tax_categories: { tax_rates: [{ rate: '0.08' }] } }],
      }),
    ]);
    const { products } = await t.search('hamburguesa');
    expect(products).toEqual([
      expect.objectContaining({ id: 2, price: 10800, available: true }),
      expect.objectContaining({ id: 1, price: 10000, available: false }),
    ]);
  });

  it('prepared dishes, services and stores that oversell are always available', async () => {
    const rows = [
      product(1, 'Plato del día', { product_type: 'prepared', stock_levels: [] }),
      product(2, 'Plato de barro', { stock_levels: [] }),
    ];
    const byId = async (t: ReturnType<typeof setup>) =>
      Object.fromEntries((await t.search('plato')).products.map((p) => [p.id, p.available]));
    await expect(byId(setup(rows))).resolves.toEqual({ 1: true, 2: false });
    await expect(byId(setup(rows, { inventory: { allow_negative_stock: true } }))).resolves.toEqual({ 1: true, 2: true });
  });

  it('a big catalog lets the other requests run and finds the same (review r3)', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => product(i + 1, i === 1100 ? 'Hamburguesa' : `Hamburguesa ${i + 1}`));
    const entries = rows.map((r) => chatCatalogEntry({ id: r.id, name: r.name, variants: [], categories: [] }));
    let turns = 0;
    const tick = () => {
      turns += 1;
      timer = setImmediate(tick);
    };
    let timer = setImmediate(tick);
    const found = await matchBigChatCatalog('hamburguesa', entries);
    clearImmediate(timer);
    expect(turns).toBeGreaterThan(2);
    expect(found.map((e) => e.id)).toEqual(matchChatCatalog('hamburguesa', entries).map((e) => e.id));
    expect(found[0].id).toBe(1101);
  });

  it('says how many more matched than the ones it returns', async () => {
    const t = setup(Array.from({ length: 20 }, (_, i) => product(i + 1, `Pizza ${i + 1}`)));
    const r = await t.search('pizza', 5);
    expect(r.products).toHaveLength(5);
    expect(r).toMatchObject({ total: 20, more: 15 });
    await expect(t.search('bicicleta')).resolves.toEqual({ products: [], total: 0, more: 0 });
  });

  it('review r21 (M8, m8, m9): filters stock_levels by sellableStockLevelsWhere, keeps available items beyond limit, prioritizes available variants and caches entries', async () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => product(i + 1, `Camisa ${i + 1}`, { stock_levels: [] })),
      product(7, 'Camisa 7', {
        product_variants: [
          { id: 101, name: 'S', sku: 'S', attributes: null, price_override: null, track_inventory_override: null },
          { id: 102, name: 'M', sku: 'M', attributes: null, price_override: null, track_inventory_override: null },
        ],
        stock_levels: [{ product_variant_id: 102, quantity_available: 3 }],
      }),
    ];
    const t = setup(rows);
    const r = await t.search('camisa', 5);
    expect(r.products[0]).toMatchObject({ id: 7, available: true });
    expect((r.products[0].variants as any[])[0]).toMatchObject({ id: 102, available: true });
    const detailCall = t.findMany.mock.calls.find(([args]) => args.where?.id?.in);
    expect(detailCall?.[0].select.stock_levels.where).toEqual(sellableStockLevelsWhere(3));
    // Second search reuses the cached catalog entries without re-scanning all products.
    const scansBefore = t.findMany.mock.calls.filter(([args]) => args.where?.id?.gt !== undefined).length;
    await t.search('camisa', 5);
    const scansAfter = t.findMany.mock.calls.filter(([args]) => args.where?.id?.gt !== undefined).length;
    expect(scansAfter).toBe(scansBefore);
  });

  it('review r22 (m2): the one they asked for by its name stays, marked as sold out', async () => {
    const soldOut = (id: number, name: string) => product(id, name, { stock_levels: [] });
    const many = (from: number, name: string) => Array.from({ length: 18 }, (_, i) => product(from + i, `${name} ${i + 1}`));
    const shirts = setup([soldOut(1, 'Camiseta Negra'), ...many(2, 'Camiseta Estampada')]);
    const one = await shirts.search('camiseta negra');
    expect(one.products).toHaveLength(15);
    expect(one.products.at(-1)).toMatchObject({ id: 1, available: false });
    expect(one.products.slice(0, 14).every((p) => p.available)).toBe(true);
    // Two things in one message: the best of each.
    const two = setup([soldOut(1, 'Camiseta Negra'), ...many(2, 'Camiseta Estampada'), soldOut(50, 'Gorra Roja'), ...many(51, 'Gorra Lisa')]);
    const ids = (await two.search('camiseta negra y gorra roja')).products.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining([1, 50]));
    // Never at the cost of everything there is.
    expect((await shirts.search('camiseta negra', 1)).products[0]).toMatchObject({ available: true });
  });
});
