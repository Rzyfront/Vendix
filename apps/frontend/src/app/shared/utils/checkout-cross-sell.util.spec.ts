import {
  CrossSellCandidate,
  CrossSellConfig,
  DEFAULT_CROSS_SELL_MAX_ITEMS,
  DEFAULT_CROSS_SELL_TITLE,
  crossSellNeedsSelector,
  normalizeCrossSellConfig,
  selectCrossSellSuggestions,
} from './checkout-cross-sell.util';

const DRINKS = 10;
const DESSERTS = 20;
const FOOD = 30;

function product(
  id: number,
  categoryIds: number[],
  extra: Partial<CrossSellCandidate> = {},
): CrossSellCandidate {
  return {
    id,
    categories: categoryIds.map((c) => ({ id: c })),
    is_available: true,
    product_type: 'physical',
    track_inventory: true,
    ...extra,
  };
}

const config = (overrides: Partial<CrossSellConfig> = {}): CrossSellConfig => ({
  title: DEFAULT_CROSS_SELL_TITLE,
  product_ids: [],
  category_ids: [DRINKS],
  max_items: DEFAULT_CROSS_SELL_MAX_ITEMS,
  ...overrides,
});

describe('normalizeCrossSellConfig (QUI-1138)', () => {
  it('apagado, ausente o sin productos ni categorías ⇒ el checkout no cambia', () => {
    expect(normalizeCrossSellConfig(undefined)).toBeNull();
    expect(normalizeCrossSellConfig({})).toBeNull();
    expect(
      normalizeCrossSellConfig({ enabled: false, category_ids: [DRINKS] }),
    ).toBeNull();
    expect(
      normalizeCrossSellConfig({ enabled: true, product_ids: [], category_ids: [] }),
    ).toBeNull();
  });

  it('usa «¿Se te olvidó algo?» y 6 productos por defecto', () => {
    expect(
      normalizeCrossSellConfig({ enabled: true, title: '  ', category_ids: [DRINKS] }),
    ).toEqual({
      title: '¿Se te olvidó algo?',
      product_ids: [],
      category_ids: [DRINKS],
      max_items: 6,
    });
  });

  it('respeta el título editado y limpia ids inválidos', () => {
    expect(
      normalizeCrossSellConfig({
        enabled: true,
        title: '¿Y la bebida?',
        product_ids: [5, '5', 'x', -1, 7],
        max_items: 3,
      }),
    ).toEqual({
      title: '¿Y la bebida?',
      product_ids: [5, 7],
      category_ids: [],
      max_items: 3,
    });
  });
});

describe('selectCrossSellSuggestions (QUI-1138)', () => {
  const cola = product(1, [DRINKS]);
  const water = product(2, [DRINKS]);
  const cake = product(3, [DESSERTS]);
  const burger = product(4, [FOOD]);

  it('un pedido solo de comida muestra las bebidas configuradas', () => {
    const result = selectCrossSellSuggestions({
      config: config(),
      explicit_products: [],
      category_products: [cola, water],
      cart_product_ids: [burger.id],
      cart_category_ids: [FOOD],
    });
    expect(result.map((p) => p.id)).toEqual([1, 2]);
  });

  it('un pedido que ya tiene bebida no las vuelve a ofrecer (el paso se salta)', () => {
    const result = selectCrossSellSuggestions({
      config: config(),
      explicit_products: [],
      category_products: [cola, water],
      cart_product_ids: [burger.id, cola.id],
      cart_category_ids: [FOOD, DRINKS],
    });
    expect(result).toEqual([]);
  });

  it('con bebida en el carrito sigue ofreciendo los postres configurados', () => {
    const result = selectCrossSellSuggestions({
      config: config({ category_ids: [DRINKS, DESSERTS] }),
      explicit_products: [],
      category_products: [water, cake],
      cart_product_ids: [cola.id],
      cart_category_ids: [DRINKS],
    });
    expect(result.map((p) => p.id)).toEqual([3]);
  });

  it('no sugiere productos que ya están en el carrito', () => {
    const result = selectCrossSellSuggestions({
      config: config({ product_ids: [3, 1], category_ids: [] }),
      explicit_products: [cola, cake],
      category_products: [],
      cart_product_ids: [3],
      cart_category_ids: [DESSERTS],
    });
    expect(result.map((p) => p.id)).toEqual([1]);
  });

  it('los productos agotados, fuera de horario o con reserva nunca aparecen', () => {
    const soldOut = product(5, [DRINKS], { is_available: false });
    const offMenu = product(6, [DRINKS], { is_available_now: false });
    const allVariantsOut = product(7, [DRINKS], {
      variants: [{ is_available: false }],
    });
    const booking = product(8, [DRINKS], {
      product_type: 'service',
      requires_booking: true,
    });
    const result = selectCrossSellSuggestions({
      config: config(),
      explicit_products: [],
      category_products: [soldOut, offMenu, allVariantsOut, booking, water],
      cart_product_ids: [burger.id],
      cart_category_ids: [FOOD],
    });
    expect(result.map((p) => p.id)).toEqual([2]);
  });

  it('pone primero los productos elegidos uno a uno, sin duplicar, y respeta el máximo', () => {
    const result = selectCrossSellSuggestions({
      config: config({ product_ids: [3, 2], max_items: 2 }),
      explicit_products: [water, cake],
      category_products: [cola, water],
      cart_product_ids: [burger.id],
      cart_category_ids: [FOOD],
    });
    expect(result.map((p) => p.id)).toEqual([3, 2]);
  });
});

describe('crossSellNeedsSelector (QUI-1138)', () => {
  it('variantes o varias presentaciones abren su selector', () => {
    expect(crossSellNeedsSelector({ id: 1, variant_count: 2 })).toBe(true);
    expect(crossSellNeedsSelector({ id: 1, sale_unit_count: 2 })).toBe(true);
    expect(crossSellNeedsSelector({ id: 1, variant_count: 0 })).toBe(false);
  });
});
