import {
  AUTO_DELIVERY_EVENT,
  type AutoDeliveryLineFacts,
  type AutoDeliveryOrderFacts,
  type AutoDeliveryTrigger,
  isAutoDeliveryEnabled,
  loadAutoDeliveryStore,
  requestAutoDelivery,
  shouldAutoDeliverLine,
} from './auto-delivery.util';

/** QUI-1458 — la regla única de «Entregas automáticas». */
describe('Entregas automáticas · qué se entrega solo', () => {
  const store = (restaurant: Record<string, unknown> = {}) => ({
    industries: ['restaurant'],
    settings: { restaurant: { auto_delivery: true, kitchen_mode: 'virtual', ...restaurant } },
  });
  const order: AutoDeliveryOrderFacts = {
    state: 'processing',
    channel: 'pos',
    delivery_type: 'direct_delivery',
    scheduled: false,
  };
  const water: AutoDeliveryLineFacts = {
    item_type: 'physical',
    product: { product_type: 'physical', kds_delivery: null },
    kitchen_status: null,
  };
  const dish: AutoDeliveryLineFacts = {
    item_type: 'prepared',
    product: { product_type: 'prepared', kds_delivery: null },
    kitchen_status: null,
  };
  const due = (
    line: AutoDeliveryLineFacts,
    trigger: AutoDeliveryTrigger,
    over: Partial<AutoDeliveryOrderFacts> = {},
    restaurant: Record<string, unknown> = {},
  ) => shouldAutoDeliverLine(store(restaurant), { ...order, ...over }, line, trigger);

  it('ausente o apagado: nada cambia; solo aplica en restaurantes', () => {
    for (const settings of [null, {}, { restaurant: {} }, { restaurant: { auto_delivery: false } }]) {
      expect(isAutoDeliveryEnabled({ industries: ['restaurant'], settings })).toBe(false);
    }
    expect(isAutoDeliveryEnabled(store())).toBe(true);
    expect(isAutoDeliveryEnabled({ ...store(), industries: ['retail'] })).toBe(false);
  });

  it('apagado no hace una segunda consulta de la tienda', async () => {
    const stores = { findFirst: jest.fn() };
    const client = { store_settings: { findFirst: jest.fn().mockResolvedValue(null) }, stores };
    expect(await loadAutoDeliveryStore(client, 1)).toBeNull();
    expect(stores.findFirst).not.toHaveBeenCalled();
  });

  it('lo que no se prepara, al agregarlo; el plato espera a cocina', () => {
    expect(due(water, 'added')).toBe(true);
    expect(due(dish, 'added')).toBe(false);
    expect(due({ ...dish, kitchen_status: 'pending' }, 'sent')).toBe(false);
    expect(due({ ...dish, kitchen_status: 'in_preparation' }, 'ready')).toBe(false);
    expect(due({ ...dish, kitchen_status: 'ready' }, 'ready')).toBe(true);
  });

  it('la bebida que despacha la barra espera el «Listo» de su pantalla', () => {
    const byBar = { kds_delivery_mode: 'all' };
    expect(due(water, 'added', {}, byBar)).toBe(false);
    expect(due({ ...water, kitchen_status: 'pending' }, 'sent', {}, byBar)).toBe(false);
    expect(due({ ...water, kitchen_status: 'ready' }, 'ready', {}, byBar)).toBe(true);
  });

  it('con cocina en papel el plato se entrega al enviarlo, no antes', () => {
    const paper = { kitchen_mode: 'physical' };
    expect(due(dish, 'added', {}, paper)).toBe(false);
    expect(due({ ...dish, kitchen_status: 'pending' }, 'sent', {}, paper)).toBe(true);
  });

  it('un segundo «Listo» o reintento no vuelve a entregar', () => {
    const delivered_at = new Date();
    expect(due({ ...dish, kitchen_status: 'delivered', delivered_at }, 'ready')).toBe(false);
    expect(due({ ...water, delivered_at }, 'added')).toBe(false);
  });

  it('domicilios, reservas y producción nunca se entregan solos al agregar', () => {
    expect(due(water, 'added', { delivery_type: 'home_delivery' })).toBe(false);
    expect(due(water, 'sent', { delivery_type: 'home_delivery' })).toBe(false);
    expect(due({ ...water, fulfillment_destination: 'production' }, 'added')).toBe(false);
  });

  it('programados y en línea esperan a que el pedido se envíe', () => {
    for (const over of [{ scheduled: true }, { channel: 'ecommerce' }]) {
      expect(due(water, 'added', over)).toBe(false);
      expect(due(water, 'sent', over)).toBe(true);
    }
  });

  it('ni en cuentas cerradas o sin pagar, ni en líneas canceladas', () => {
    for (const state of ['cancelled', 'refunded', 'finished', 'pending_payment']) {
      expect(due(water, 'added', { state })).toBe(false);
    }
    expect(due({ ...water, cancelled_at: new Date() }, 'added')).toBe(false);
  });

  it('avisar nunca tumba lo que ya se guardó', () => {
    const request = { store_id: 1, order_id: 2, trigger: 'added' as const };
    const emit = jest.fn(() => {
      throw new Error('bus');
    });
    expect(() => requestAutoDelivery({ emit }, request)).not.toThrow();
    expect(() => requestAutoDelivery(undefined, request)).not.toThrow();
    expect(emit).toHaveBeenCalledWith(AUTO_DELIVERY_EVENT, request);
  });
});
