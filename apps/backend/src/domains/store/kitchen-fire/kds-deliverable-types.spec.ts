import { readFileSync } from 'fs';
import { join } from 'path';
import {
  KDS_DELIVERABLE_DEFAULTS,
  kdsDelivers,
  kdsDeliveryType,
  resolveKdsDeliverableTypes,
} from './kds-deliverable-types';
import { KitchenFireService } from './kitchen-fire.service';
import { kdsDeliverableTypes } from './kitchen-mode.util';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

// Tres copias byte a byte (no hay paquete ejecutable compartido entre runtimes).
const REPO_ROOT = join(__dirname, '../../../../../..');
const COPIES = [
  'libs/shared-types/kds-deliverable-types.ts',
  'apps/backend/src/domains/store/kitchen-fire/kds-deliverable-types.ts',
  'apps/frontend/src/app/private/modules/store/restaurant-ops/kds/utils/kds-deliverable-types.ts',
];

describe('kds-deliverable-types (QUI-1505, regla compartida front/back)', () => {
  it('las tres copias son idénticas byte a byte', () => {
    const [canonical, ...rest] = COPIES.map((path) => readFileSync(join(REPO_ROOT, path)));
    expect(rest.map((copy) => copy.equals(canonical))).toEqual([true, true]);
  });

  it('sin ajuste, o con una clave dañada, manda lo de siempre: todo menos mesa', () => {
    const today = { table: false, counter: true, takeaway: true, home_delivery: true, scheduled: true };
    for (const raw of [undefined, null, {}, 'x', { counter: null, table: 'sí', otra: false }]) {
      expect(resolveKdsDeliverableTypes(raw)).toEqual(today);
    }
    expect(resolveKdsDeliverableTypes({ counter: false })).toEqual({ ...today, counter: false });
    expect(kdsDeliverableTypes(null)).toEqual(today);
    expect(
      kdsDeliverableTypes({ restaurant: { kds_deliverable_types: { table: true } } } as any),
    ).toEqual({ ...today, table: true });
  });

  it.each([
    // [delivery_type, mesa abierta, para llevar, tipo]
    ['direct_delivery', false, false, 'counter'],
    ['direct_delivery', false, true, 'takeaway'],
    ['other', false, false, 'counter'],
    ['pickup', false, false, 'takeaway'],
    ['home_delivery', false, false, 'home_delivery'],
    ['home_delivery', false, true, 'home_delivery'],
    ['dine_in', false, false, 'counter'],
    ['dine_in', true, false, 'table'],
    ['dine_in', true, true, 'takeaway'],
    ['home_delivery', true, false, 'table'],
  ])('%s · mesa %s · para llevar %s → %s', (delivery_type, served_in_place, takeaway, type) => {
    expect(kdsDeliveryType({ delivery_type, served_in_place }, takeaway)).toBe(type);
  });

  it('un programado necesita «Programados» y además su propio tipo', () => {
    const scheduled = { is_scheduled: true };
    const off = { ...KDS_DELIVERABLE_DEFAULTS, scheduled: false };
    expect(kdsDelivers(KDS_DELIVERABLE_DEFAULTS, scheduled, 'counter')).toBe(true);
    expect(kdsDelivers(off, scheduled, 'counter')).toBe(false);
    expect(kdsDelivers(off, {}, 'counter')).toBe(true);
    expect(
      kdsDelivers({ ...KDS_DELIVERABLE_DEFAULTS, counter: false }, scheduled, 'counter'),
    ).toBe(false);
  });

  it('dice quién entrega lo que la tienda dejó fuera de cocina', async () => {
    const service = Object.create(KitchenFireService.prototype) as KitchenFireService;
    const settings = (types: object) =>
      jest
        .spyOn(service as any, 'readStoreSettings')
        .mockResolvedValue({ restaurant: { kds_deliverable_types: types } });
    const ticket = (order: object, takeaway = false) => ({
      store_id: 1,
      order,
      items: [
        { status: 'ready', order_item: { is_takeaway: takeaway } },
        { status: 'cancelled', order_item: { is_takeaway: false } },
      ],
    });
    settings({});
    expect(await service.whoDeliversInstead(ticket({ delivery_type: 'direct_delivery' }))).toBeNull();
    expect(await service.whoDeliversInstead(ticket({ served_in_place: true }))).toBe('mesero');
    expect(await service.whoDeliversInstead(ticket({ served_in_place: true }, true))).toBeNull();
    settings({ counter: false, table: true });
    expect(await service.whoDeliversInstead(ticket({ delivery_type: 'direct_delivery' }))).toBe('caja');
    expect(await service.whoDeliversInstead(ticket({ served_in_place: true }))).toBeNull();
  });
});
