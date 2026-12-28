import {
  AUTO_DELIVERY_EVENT,
  type AutoDeliveryLineFacts,
  type AutoDeliveryNotice,
  type AutoDeliveryOrderFacts,
  type AutoDeliveryTrigger,
  barLinesAwaitSend,
  decideAutoDelivery,
  isAutoDeliveryEnabled,
  loadAutoDeliveryStore,
  requestAutoDelivery,
} from './auto-delivery.util';

/** QUI-1458 — la regla única de «Entregas automáticas». */
describe('Entregas automáticas · qué se entrega solo', () => {
  const store = (restaurant: Record<string, unknown> = {}) => ({
    industries: ['restaurant'],
    settings: { restaurant: { auto_delivery: true, kitchen_mode: 'virtual', ...restaurant } },
  });
  const order: AutoDeliveryOrderFacts = {
    account: 'sale',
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
  const decide = (
    line: AutoDeliveryLineFacts,
    over: Partial<AutoDeliveryOrderFacts> = {},
    notice: Partial<AutoDeliveryNotice> = {},
    restaurant: Record<string, unknown> = {},
  ) => {
    const decision = decideAutoDelivery(store(restaurant), { ...order, ...over }, line, {
      trigger: 'added',
      ...notice,
    });
    if (decision.action === 'deliver') return 'entrega';
    return decision.action === 'wait' ? `espera:${decision.until}` : `no:${decision.reason}`;
  };
  const due = (
    line: AutoDeliveryLineFacts,
    trigger: AutoDeliveryTrigger,
    over: Partial<AutoDeliveryOrderFacts> = {},
    restaurant: Record<string, unknown> = {},
  ) => decide(line, over, { trigger }, restaurant) === 'entrega';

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
    expect(decide(water, {}, { bar_lines_await_send: true }, byBar)).toBe('espera:ready');
    // Nada la va a llevar a una pantalla: no hay «Listo» que esperar.
    expect(decide(water, {}, {}, byBar)).toBe('entrega');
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

  it('ni en cuentas cerradas ni en líneas canceladas', () => {
    for (const state of ['cancelled', 'refunded', 'finished']) {
      expect(decide(water, { state })).toBe('no:order_closed');
      expect(decide({ ...dish, kitchen_status: 'ready' }, { state })).toBe('no:order_closed');
    }
    expect(decide({ ...water, cancelled_at: new Date() })).toBe('no:cancelled');
  });

  // Tipo de cuenta × canal × estado × destino real de la línea.
  const pending = { ...dish, kitchen_status: 'pending' };
  const ready = { ...dish, kitchen_status: 'ready' };
  const barReady = { ...water, kitchen_status: 'ready' };
  const draft = { state: 'draft' };
  const unpaid = { state: 'pending_payment' };
  const table = { account: 'table' as const, ...draft };
  const qrTable = { ...table, channel: 'ecommerce', delivery_type: 'dine_in' };
  const station = { account: 'station' as const, ...draft };
  const room = { account: 'room' as const, ...draft };
  const online = { channel: 'ecommerce', delivery_type: 'pickup' };
  const credit = { ...unpaid, pending_payment: 'credit' as const };
  const onDelivery = { ...unpaid, pending_payment: 'on_delivery' as const };
  const unconfirmed = { ...unpaid, pending_payment: 'unconfirmed' as const };
  const diner = { awaits_confirmation: true };
  const home = { delivery_type: 'home_delivery' };
  type Row = [
    string,
    Partial<AutoDeliveryOrderFacts>,
    AutoDeliveryLineFacts,
    Partial<AutoDeliveryNotice>,
    string,
  ];
  it.each<Row>([
    ['mesa del mesero, agua', table, water, {}, 'entrega'],
    ['mesa abierta por QR, agua del mesero', qrTable, water, {}, 'entrega'],
    ['mesa abierta por QR, agua del comensal', qrTable, water, diner, 'espera:confirmation'],
    ['mesa del mesero, agua del comensal', table, water, diner, 'espera:confirmation'],
    ['mesa por QR, se envía a cocina', qrTable, water, { trigger: 'sent' }, 'entrega'],
    ['mesa por QR, se cobra', { ...qrTable, state: 'finished' }, water, { charged: true }, 'entrega'],
    ['mesa por QR, plato sin enviar', qrTable, dish, {}, 'espera:ready'],
    ['mesa por QR, plato listo', qrTable, ready, { trigger: 'ready' }, 'entrega'],
    ['estación, agua', station, water, {}, 'entrega'],
    ['estación, bebida lista en la barra', station, barReady, { trigger: 'ready' }, 'entrega'],
    ['caja pagada, agua', {}, water, { charged: true }, 'entrega'],
    ['a crédito, agua', credit, water, { charged: true }, 'entrega'],
    ['a crédito, plato en cocina', credit, pending, { charged: true }, 'espera:ready'],
    ['a crédito, plato listo', credit, ready, { trigger: 'ready' }, 'entrega'],
    ['contra entrega para recoger, agua', onDelivery, water, { charged: true }, 'entrega'],
    ['contra entrega a domicilio, agua', { ...onDelivery, ...home }, water, { charged: true }, 'no:dispatch'],
    ['contra entrega a domicilio, plato listo', { ...onDelivery, ...home }, ready, { trigger: 'ready' }, 'entrega'],
    ['pago en línea sin confirmar, agua', unconfirmed, water, { charged: true }, 'espera:payment'],
    ['pago en línea sin confirmar, plato listo', unconfirmed, ready, { trigger: 'ready' }, 'entrega'],
    ['guardada sin cobrar, agua', { state: 'created' }, water, {}, 'espera:payment'],
    ['guardada sin cobrar, se envía a cocina', { state: 'created' }, water, { trigger: 'sent' }, 'espera:payment'],
    ['guardada, se cobra', { state: 'created' }, water, { charged: true }, 'entrega'],
    ['borrador de caja', draft, water, { charged: true }, 'espera:payment'],
    ['cargado a la habitación, agua', room, water, {}, 'entrega'],
    ['cargado a la habitación, plato en cocina', room, pending, {}, 'espera:ready'],
    ['cargado a la habitación, plato listo', room, ready, { trigger: 'ready' }, 'entrega'],
    ['cargado a la habitación, plato listo tras la salida', { ...room, state: 'finished' }, ready, { trigger: 'ready' }, 'entrega'],
    ['cargado a una habitación cancelada', { ...room, state: 'cancelled' }, ready, { trigger: 'ready' }, 'no:order_closed'],
    ['en línea, sin enviar', online, water, {}, 'espera:sent'],
    ['en línea, enviado', online, water, { trigger: 'sent' }, 'entrega'],
    ['en línea contra entrega, enviado', { ...online, ...onDelivery }, water, { trigger: 'sent' }, 'entrega'],
    ['programado, sin enviar', { scheduled: true }, water, { charged: true }, 'espera:sent'],
  ])('%s', (_name, over, line, notice, expected) => {
    expect(decide(line, over, notice)).toBe(expected);
  });

  it('con cocina en papel, el plato de una venta a crédito se entrega al enviarlo', () => {
    expect(decide(pending, credit, { trigger: 'sent' }, { kitchen_mode: 'physical' })).toBe('entrega');
  });

  it('lo de la barra solo espera un envío si hay pantalla por defecto y platos por enviar', async () => {
    const client = (station: object | null, unsentDish: object | null) => ({
      kds: { findFirst: jest.fn().mockResolvedValue(station) },
      order_items: { findFirst: jest.fn().mockResolvedValue(unsentDish) },
    });
    const ask = (station: object | null, unsentDish: object | null) =>
      barLinesAwaitSend(client(station, unsentDish) as never, 1, 2);
    await expect(ask({ id: 1 }, { id: 9 })).resolves.toBe(true);
    await expect(ask({ id: 1 }, null)).resolves.toBe(false);
    await expect(ask(null, { id: 9 })).resolves.toBe(false);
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
