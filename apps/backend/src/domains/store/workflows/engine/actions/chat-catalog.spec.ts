import { CHAT_SELLABLE_WHERE } from '../../../customers/crm/chat-orders/sellable-catalog.util';
import { searchChatCatalog } from './chat-catalog';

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

  it('says how many more matched than the ones it returns', async () => {
    const t = setup(Array.from({ length: 20 }, (_, i) => product(i + 1, `Pizza ${i + 1}`)));
    const r = await t.search('pizza', 5);
    expect(r.products).toHaveLength(5);
    expect(r).toMatchObject({ total: 20, more: 15 });
    await expect(t.search('bicicleta')).resolves.toEqual({ products: [], total: 0, more: 0 });
  });
});
