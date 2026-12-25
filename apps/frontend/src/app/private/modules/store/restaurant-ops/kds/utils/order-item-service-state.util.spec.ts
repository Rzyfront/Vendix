import {
  awaitingStationLabel,
  awaitingStationText,
  awaitsStation,
  canDeliverLine,
  deliverHintFor,
  kitchenLineLabel,
  latestKitchenStatus,
  lineRequiresKitchen,
  lineServicePhase,
  resolveKitchenStatus,
} from './order-item-service-state.util';

/** QUI-1192 — one rule for the table and the station: kitchen state and delivery of an order line. */
describe('order-item-service-state.util', () => {
  const row = (id: number, status: string) => ({ id, status, kitchen_ticket_id: id }) as any;

  it('latestKitchenStatus: the most recent KDS row wins; null when never fired', () => {
    expect(latestKitchenStatus({ id: 1, kitchen_ticket_items: [row(9, 'pending'), row(3, 'delivered')] })).toBe('pending');
    expect(latestKitchenStatus({ id: 1, kitchen_ticket_items: [] })).toBeNull();
    expect(latestKitchenStatus({ id: 1 })).toBeNull();
  });

  it('resolveKitchenStatus: the delivery fact outranks the KDS, the live SSE outranks the snapshot', () => {
    const live = new Map([[1, 'ready' as const]]);
    expect(resolveKitchenStatus({ id: 1, delivered_at: '2026-12-08T10:00:00Z', kitchen_ticket_items: [row(2, 'ready')] }, live)).toBe('delivered');
    expect(resolveKitchenStatus({ id: 1, kitchen_ticket_items: [row(2, 'pending')] }, live)).toBe('ready');
    expect(resolveKitchenStatus({ id: 2, kitchen_ticket_items: [row(2, 'in_preparation')] }, live)).toBe('in_preparation');
  });

  describe('canDeliverLine', () => {
    const base = { delivered: false, cancelled: false, needsKitchen: true, kitchenStatus: null, physicalKitchen: false } as const;

    it('what is not cooked is delivered straight away', () => {
      expect(canDeliverLine({ ...base, needsKitchen: false })).toBeTrue();
    });
    it('QUI-1366: a drink waiting on its station screen is not deliverable until «Listo»', () => {
      const drink = { ...base, needsKitchen: false } as const;
      expect(canDeliverLine({ ...drink, kitchenStatus: 'pending' })).toBeFalse();
      expect(canDeliverLine({ ...drink, kitchenStatus: 'in_preparation' })).toBeFalse();
      expect(canDeliverLine({ ...drink, kitchenStatus: 'ready' })).toBeTrue();
      // A physical kitchen has no screen that could mark it.
      expect(canDeliverLine({ ...drink, physicalKitchen: true, kitchenStatus: 'pending' })).toBeTrue();
    });
    it('a dish waits for ready (or expired) with a KDS', () => {
      expect(canDeliverLine({ ...base, kitchenStatus: null })).toBeFalse();
      expect(canDeliverLine({ ...base, kitchenStatus: 'pending' })).toBeFalse();
      expect(canDeliverLine({ ...base, kitchenStatus: 'in_preparation' })).toBeFalse();
      expect(canDeliverLine({ ...base, kitchenStatus: 'ready' })).toBeTrue();
      expect(canDeliverLine({ ...base, kitchenStatus: 'expired' })).toBeTrue();
    });
    it('with a physical kitchen a fired dish is delivered by hand', () => {
      expect(canDeliverLine({ ...base, physicalKitchen: true, kitchenStatus: 'pending' })).toBeTrue();
      expect(canDeliverLine({ ...base, physicalKitchen: true, kitchenStatus: null })).toBeFalse();
    });
    it('delivered or cancelled lines never offer it again', () => {
      expect(canDeliverLine({ ...base, needsKitchen: false, delivered: true })).toBeFalse();
      expect(canDeliverLine({ ...base, needsKitchen: false, cancelled: true })).toBeFalse();
    });
  });

  it('lineServicePhase: to fire → in kitchen → to deliver → delivered', () => {
    const facts = { delivered: false, cancelled: false, needsKitchen: true } as const;
    expect(lineServicePhase({ ...facts, kitchenStatus: null })).toBe('to_fire');
    expect(lineServicePhase({ ...facts, kitchenStatus: 'pending' })).toBe('in_kitchen');
    expect(lineServicePhase({ ...facts, kitchenStatus: 'in_preparation' })).toBe('in_kitchen');
    expect(lineServicePhase({ ...facts, kitchenStatus: 'ready' })).toBe('to_deliver');
    expect(lineServicePhase({ ...facts, kitchenStatus: 'cancelled' })).toBe('cancelled');
    expect(lineServicePhase({ ...facts, delivered: true, kitchenStatus: 'ready' })).toBe('delivered');
    expect(lineServicePhase({ ...facts, needsKitchen: false, kitchenStatus: null })).toBe('to_deliver');
    expect(lineServicePhase({ ...facts, needsKitchen: false, kitchenStatus: 'pending' })).toBe('in_kitchen');
  });

  it('QUI-1366: awaitsStation only for a KDS delivery its station has not marked ready', () => {
    const facts = { isDeliveryOnly: true, physicalKitchen: false };
    expect(awaitsStation({ ...facts, kitchenStatus: 'pending' })).toBeTrue();
    expect(awaitsStation({ ...facts, kitchenStatus: 'ready' })).toBeFalse();
    expect(awaitsStation({ ...facts, kitchenStatus: null })).toBeFalse();
    expect(awaitsStation({ ...facts, isDeliveryOnly: false, kitchenStatus: 'pending' })).toBeFalse();
    expect(awaitsStation({ ...facts, physicalKitchen: true, kitchenStatus: 'pending' })).toBeFalse();
    expect(awaitingStationLabel('Barra')).toBe('En Barra');
    expect(awaitingStationLabel(null)).toBe('En barra');
    expect(awaitingStationText('Barra')).toBe('Podrás entregarlo cuando lo marquen listo en Barra.');
  });

  it('lineRequiresKitchen mirrors the backend canDeliverItem kitchen axis', () => {
    const base = { isRestaurant: true, product_type: 'prepared', skip_kds: false, fulfillment_destination: null };
    expect(lineRequiresKitchen(base)).toBe(true);
    expect(lineRequiresKitchen({ ...base, product_type: 'simple', item_type: 'prepared' })).toBe(true);
    expect(lineRequiresKitchen({ ...base, isRestaurant: false })).toBe(false);
    expect(lineRequiresKitchen({ ...base, skip_kds: true })).toBe(false);
    expect(lineRequiresKitchen({ ...base, fulfillment_destination: 'stock' })).toBe(false);
    expect(lineRequiresKitchen({ ...base, fulfillment_destination: 'production' })).toBe(false);
    expect(lineRequiresKitchen({ ...base, product_type: 'simple' })).toBe(false);
    // A line already on the KDS goes through the kitchen whatever its product says.
    expect(lineRequiresKitchen({ ...base, isRestaurant: false, product_type: 'simple', latestKitchenStatus: 'pending' })).toBe(true);
  });

  it('deliverHintFor keeps the table wording', () => {
    expect(deliverHintFor(null)).toBe('Aún no se ha enviado a cocina.');
    expect(deliverHintFor('ready')).toBe('Listo para entregar al cliente.');
  });

  it('kitchenLineLabel: un producto de entrega es «Por entregar» / «Entregado», nunca «Listo» (QUI-1278)', () => {
    expect(kitchenLineLabel('ready', true, 'Listo')).toBe('Por entregar');
    expect(kitchenLineLabel('delivered', true, 'Entregado')).toBe('Entregado');
    expect(kitchenLineLabel('ready', false, 'Listo')).toBe('Listo');
    expect(kitchenLineLabel('ready', undefined, 'Listo')).toBe('Listo');
  });
});
