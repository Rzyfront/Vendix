import { RequestContextService } from '@common/context/request-context.service';
import { CartService } from './cart.service';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';
import { OptionPricingService } from '../../store/product-options/option-pricing.service';

/** QUI-1277 — adiciones en el carrito de la tienda en línea. */
describe('CartService — adiciones (QUI-1277)', () => {
  const option = (id: number, name: string) => ({
    id, name, price_delta: 5000, component_type: 'ingredient',
    component_product_id: 500 + id, component_variant_id: null, quantity: 1, uom: 'g',
  });
  const group = (over = {}) => ({
    id: 1, name: 'Ingredientes', min_select: 0, max_select: 2, is_required: false,
    scope: 'per_unit', options: [option(11, 'Tocineta'), option(12, 'Maíz'), option(13, 'Piña')], ...over,
  });
  const PIZZA = {
    id: 100, name: 'Pizza', slug: 'pizza', sku: 'P', base_price: 45000,
    product_images: [], product_tax_assignments: [],
  };

  function build(opts: { groups?: any[]; allowOnline?: boolean } = {}) {
    const rows: any[] = [];
    const same = (a: number[], b: number[]) => JSON.stringify(a) === JSON.stringify(b);
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(PIZZA), findUnique: jest.fn().mockResolvedValue(PIZZA) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      carts: { findFirst: jest.fn().mockResolvedValue({ id: 9, currency: 'COP' }), update: jest.fn() },
      cart_items: {
        findFirst: jest.fn(async ({ where }: any) =>
          rows.find((r) => r.product_id === where.product_id && same(r.option_ids, where.option_ids.equals)) ?? null),
        create: jest.fn(async ({ data }: any) => rows.push({ id: rows.length + 1, ...data })),
        update: jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data)),
        findMany: jest.fn(async () => rows),
        deleteMany: jest.fn(async () => rows.splice(0)),
      },
    };
    const service: any = new CartService(
      prisma,
      { signUrl: jest.fn().mockResolvedValue(null), signThumbnailUrl: jest.fn().mockResolvedValue(null) } as never,
      { getSettings: jest.fn().mockResolvedValue({}) } as never,
      { resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false }) } as never,
      new StorefrontPriceService({} as never),
      {} as never,
      {} as never,
      { isProductBlockedNow: jest.fn().mockResolvedValue(false) } as never,
      new OptionPricingService({
        isEnabled: async () => true,
        isAllowedOnline: async () => opts.allowOnline !== false,
        applicableForProduct: async () => opts.groups ?? [group()],
        onlineGroupsForProducts: async (_store: number, ids: number[]) => ({
          enabled: true,
          allowed_online: opts.allowOnline !== false,
          groupsByProduct: new Map(ids.map((id) => [id, opts.groups ?? [group()]])),
        }),
      } as any),
    );
    jest.spyOn(service, 'resolveLineSaleUnit').mockResolvedValue(null);
    jest.spyOn(service, 'validateStock').mockResolvedValue(undefined);
    jest.spyOn(service, 'calculateFinalPrice').mockReturnValue(45000);
    jest.spyOn(service, 'listSaleUnitsForProducts').mockResolvedValue(new Map());
    jest.spyOn(service, 'pickSaleUnitForLine').mockReturnValue(null);
    jest.spyOn(service, 'getCart').mockImplementation(() =>
      service.mapCartToResponse({
        id: 9, currency: 'COP', subtotal: 0,
        cart_items: rows.map((r) => ({ ...r, product: PIZZA, product_variant: null })),
      }));
    return { service, rows };
  }

  beforeEach(() => jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10));
  afterEach(() => jest.restoreAllMocks());

  it('el mismo producto con adiciones distintas queda en líneas separadas; igual selección suma', async () => {
    const { service, rows } = build();
    await service.addItem({ product_id: 100, quantity: 1, option_ids: [12, 11] });
    await service.addItem({ product_id: 100, quantity: 1, option_ids: [11, 12] });
    await service.addItem({ product_id: 100, quantity: 1, option_ids: [13] });
    const cart = await service.addItem({ product_id: 100, quantity: 1 });

    expect(rows.map((r) => [r.option_ids, r.quantity])).toEqual([[[11, 12], 2], [[13], 1], [[], 1]]);
    expect(cart.items[0].options).toEqual({
      option_ids: [11, 12],
      labels: ['Ingredientes: Tocineta', 'Ingredientes: Maíz'],
      delta_unit: 10000,
      delta_parts: { per_unit: 10000, per_line: 0 },
    });
    expect(cart.items[0].unit_price).toBe(45000);
    expect(cart.items[2].options).toBeNull();
  });

  it('rechaza un tercer ingrediente cuando el máximo es 2', async () => {
    const { service, rows } = build();
    await expect(
      service.addItem({ product_id: 100, quantity: 1, option_ids: [11, 12, 13] }),
    ).rejects.toMatchObject({ message: 'Puedes elegir máximo 2 en Ingredientes' });
    expect(rows).toHaveLength(0);
  });

  it('grupo obligatorio sin elegir: no entra al carrito', async () => {
    const { service } = build({ groups: [group({ is_required: true, min_select: 1 })] });
    await expect(service.addItem({ product_id: 100, quantity: 1 })).rejects.toMatchObject({
      message: 'Elige 1 opción en Ingredientes',
    });
  });

  it('con «Permitir adiciones en la tienda en línea» apagado no se aceptan', async () => {
    const { service } = build({ allowOnline: false });
    await expect(
      service.addItem({ product_id: 100, quantity: 1, option_ids: [11] }),
    ).rejects.toMatchObject({ errorCode: 'OPT_ONLINE_DISABLED' });
    await expect(service.addItem({ product_id: 100, quantity: 1 })).resolves.toBeDefined();
  });

  it('al iniciar sesión el carrito del invitado conserva sus adiciones', async () => {
    const { service, rows } = build();
    await service.syncFromLocalStorage({ items: [{ product_id: 100, quantity: 2, option_ids: [11] }] });
    expect(rows.map((r) => [r.option_ids, r.quantity])).toEqual([[[11], 2]]);
  });

  it('QUI-1396: abrir el carrito lo lee una vez y las adiciones en un solo lote', async () => {
    const { service } = build({ groups: [group({ is_required: true, min_select: 1 })] });
    (service.getCart as jest.Mock).mockRestore();
    const line = (id: number, option_ids: number[]) => ({
      id, product_id: 100, product_variant_id: null, quantity: 1, unit_price: 45000,
      option_ids, product: PIZZA, product_variant: null,
    });
    service.prisma.carts.findFirst.mockResolvedValue({
      id: 9, currency: 'COP', subtotal: 95000, cart_items: [line(1, [11]), line(2, [])],
    });
    service.storePrisma.product_categories = { findMany: jest.fn().mockResolvedValue([]) };
    service.promotionEngine.quoteDiscounts = jest.fn().mockResolvedValue({
      subtotal: 90000, total_discount: 9000, promotional_subtotal: 81000, tier_progress: [],
      applied_promotions: [{
        promotion_id: 3, name: '10%', type: 'percentage', scope: 'product',
        discount_amount: 9000, applicable_item_ids: [0, 1],
      }],
    });
    service.promotionEngine.getTierLaddersForQuote = jest.fn().mockResolvedValue([]);
    const batch = jest.spyOn(service.optionPricing, 'loadOnline');

    const cart = await service.getCart();

    expect(service.prisma.carts.findFirst).toHaveBeenCalledTimes(1);
    expect(service.listSaleUnitsForProducts).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(cart.items[0].options.labels).toEqual(['Ingredientes: Tocineta']);
    expect(cart.items[1].options.labels[0]).toContain('pide elegir adiciones');
    expect(cart).toMatchObject({
      promotion_discount: 9000, promotional_subtotal: 81000, promotions_load_state: 'ok',
    });
    expect(cart.applied_promotions[0].applicable_descriptions).toEqual([
      { label: 'Pizza', kind: 'product' },
    ]);
  });

  it('QUI-1396: si fallan las promociones el carrito abre igual y lo avisa', async () => {
    const { service } = build();
    (service.getCart as jest.Mock).mockRestore();
    service.prisma.carts.findFirst.mockResolvedValue({
      id: 9, currency: 'COP', subtotal: 45000,
      cart_items: [{ id: 1, product_id: 100, quantity: 1, unit_price: 45000, option_ids: [], product: PIZZA }],
    });
    service.storePrisma.product_categories = { findMany: jest.fn().mockRejectedValue(new Error('x')) };
    await expect(service.getCart()).resolves.toMatchObject({
      promotions_load_state: 'degraded', promotion_discount: 0, promotional_subtotal: 45000,
    });
  });

  it('una adición retirada de la tienda se avisa en la línea en vez de desaparecer', async () => {
    const { service } = build({ groups: [] });
    const options = await service.describeLineOptions({ product_id: 100, quantity: 1, option_ids: [11] });
    expect(options.option_ids).toEqual([11]);
    expect(options.labels[0]).toContain('ya no están disponibles');
  });

  it('una línea guardada sin adiciones de un producto con grupo obligatorio avisa en la línea', async () => {
    const { service } = build({ groups: [group({ is_required: true, min_select: 1 })] });
    const options = await service.describeLineOptions({ product_id: 100, quantity: 1, option_ids: [] });
    expect(options.option_ids).toEqual([]);
    expect(options.labels[0]).toContain('pide elegir adiciones');
  });

  it('una línea sin adiciones de un producto sin obligatorios no muestra nada', async () => {
    const { service } = build();
    await expect(
      service.describeLineOptions({ product_id: 100, quantity: 1, option_ids: [] }),
    ).resolves.toBeNull();
  });

  it('el subtotal guardado del carrito incluye las adiciones (una sola vez)', async () => {
    const { service } = build();
    await service.addItem({ product_id: 100, quantity: 2, option_ids: [11, 12] });
    await service.addItem({ product_id: 100, quantity: 1 });
    const update = service.prisma.carts.update as jest.Mock;
    // 2 × (45.000 + 10.000) + 1 × 45.000
    expect(update.mock.calls.at(-1)[0].data.subtotal).toBe(155000);
  });

  it('si la tienda quitó las adiciones, el subtotal no falla y las cuenta en 0', async () => {
    const { service, rows } = build({ groups: [] });
    rows.push({ id: 1, product_id: 100, quantity: 1, unit_price: 45000, option_ids: [11] });
    await service.updateCartSubtotal(9);
    expect((service.prisma.carts.update as jest.Mock).mock.calls.at(-1)[0].data.subtotal).toBe(45000);
  });
});
