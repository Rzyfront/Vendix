import {
  isKdsDeliveryLine,
  loadPendingKdsDeliveryLines,
  normalizeKdsDeliveryMode,
  resolveKdsDeliveryStorePolicy,
} from './kds-delivery.util';

/**
 * QUI-1278 — regla única de «Entrega por KDS» (tienda × producto × destino).
 */
describe('kds-delivery.util (QUI-1278)', () => {
  const settingsWith = (mode: unknown, kitchen_mode: unknown = 'virtual') => ({
    restaurant: { kds_delivery_mode: mode, kitchen_mode },
  });

  describe('normalizeKdsDeliveryMode', () => {
    it.each([
      [undefined, 'off'],
      [null, 'off'],
      ['x', 'off'],
      ['off', 'off'],
      ['selected', 'selected'],
      ['all', 'all'],
    ])('%p → %p', (raw, expected) => {
      expect(normalizeKdsDeliveryMode(raw)).toBe(expected);
    });
  });

  describe('resolveKdsDeliveryStorePolicy', () => {
    it('apagado por defecto (sin configuración)', () => {
      expect(
        resolveKdsDeliveryStorePolicy({ industries: ['restaurant'], settings: {} }),
      ).toEqual({ enabled: false, mode: 'off' });
    });

    it('activo en restaurante con cocina virtual', () => {
      expect(
        resolveKdsDeliveryStorePolicy({
          industries: ['restaurant'],
          settings: settingsWith('selected'),
        }),
      ).toEqual({ enabled: true, mode: 'selected' });
    });

    it('activo también en cocina híbrida (QUI-1301)', () => {
      expect(
        resolveKdsDeliveryStorePolicy({
          industries: ['restaurant'],
          settings: settingsWith('all', 'hybrid'),
        }),
      ).toEqual({ enabled: true, mode: 'all' });
    });

    it('no aplica con cocina física', () => {
      expect(
        resolveKdsDeliveryStorePolicy({
          industries: ['restaurant'],
          settings: settingsWith('all', 'physical'),
        }).enabled,
      ).toBe(false);
    });

    it('no aplica a tiendas que no son restaurante', () => {
      expect(
        resolveKdsDeliveryStorePolicy({
          industries: ['retail'],
          settings: settingsWith('all'),
        }).enabled,
      ).toBe(false);
    });
  });

  describe('isKdsDeliveryLine', () => {
    const selected = { enabled: true, mode: 'selected' as const };
    const all = { enabled: true, mode: 'all' as const };
    const physical = (kds_delivery: boolean | null) => ({
      product: { product_type: 'physical', kds_delivery },
      fulfillment_destination: 'stock',
      skip_kds: true,
    });

    it('«Solo los que yo elija»: solo el producto marcado «Sí»', () => {
      expect(isKdsDeliveryLine(selected, physical(true))).toBe(true);
      expect(isKdsDeliveryLine(selected, physical(null))).toBe(false);
      expect(isKdsDeliveryLine(selected, physical(false))).toBe(false);
    });

    it('«Todos»: todo producto físico salvo el marcado «No»', () => {
      expect(isKdsDeliveryLine(all, physical(null))).toBe(true);
      expect(isKdsDeliveryLine(all, physical(true))).toBe(true);
      expect(isKdsDeliveryLine(all, physical(false))).toBe(false);
    });

    it('con la tienda en «No» nada va al KDS', () => {
      expect(isKdsDeliveryLine({ enabled: false, mode: 'off' }, physical(true))).toBe(false);
    });

    it('nunca servicios, líneas personalizadas ni producción', () => {
      expect(
        isKdsDeliveryLine(all, { product: { product_type: 'service', kds_delivery: true } }),
      ).toBe(false);
      expect(isKdsDeliveryLine(all, { product: null })).toBe(false);
      expect(
        isKdsDeliveryLine(all, { ...physical(true), fulfillment_destination: 'production' }),
      ).toBe(false);
    });

    it('un plato que va a prepararse no; el vendido de su inventario sí', () => {
      const prepared = { product_type: 'prepared', kds_delivery: true };
      expect(
        isKdsDeliveryLine(all, { product: prepared, fulfillment_destination: 'kds', skip_kds: false }),
      ).toBe(false);
      expect(
        isKdsDeliveryLine(all, { product: prepared, fulfillment_destination: 'stock', skip_kds: true }),
      ).toBe(true);
      expect(
        isKdsDeliveryLine(all, { product: prepared, fulfillment_destination: null, skip_kds: true }),
      ).toBe(true);
      expect(isKdsDeliveryLine(all, { product: prepared })).toBe(false);
    });
  });

  describe('loadPendingKdsDeliveryLines', () => {
    function client(overrides: { settings?: unknown; state?: string; scheduled?: boolean } = {}) {
      return {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: overrides.settings ?? settingsWith('selected'),
          }),
        },
        stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
        orders: {
          findFirst: jest.fn().mockResolvedValue({
            id: 7,
            state: overrides.state ?? 'processing',
            fulfillment_schedule: overrides.scheduled ? { id: 1 } : null,
            table_sessions: [{ table_id: 4 }],
          }),
        },
        order_items: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, products: { product_type: 'physical', kds_delivery: true, kds_id: 2 }, fulfillment_destination: 'stock', skip_kds: true },
            { id: 2, products: { product_type: 'physical', kds_delivery: null, kds_id: null }, fulfillment_destination: 'stock', skip_kds: true },
          ]),
        },
      };
    }

    it('con el modo en «No» solo lee la configuración', async () => {
      const c = client({ settings: {} });
      expect(await loadPendingKdsDeliveryLines(c, 1, 7)).toBeNull();
      expect(c.stores.findFirst).not.toHaveBeenCalled();
      expect(c.orders.findFirst).not.toHaveBeenCalled();
      expect(c.order_items.findMany).not.toHaveBeenCalled();
    });

    it('filtra por tienda y devuelve solo las líneas de la regla', async () => {
      const c = client();
      const lock = jest.fn().mockResolvedValue(undefined);
      const res = await loadPendingKdsDeliveryLines(c, 1, 7, { beforeLinesRead: lock });
      expect(c.store_settings.findFirst.mock.calls[0][0].where).toEqual({ store_id: 1 });
      expect(c.orders.findFirst.mock.calls[0][0].where).toEqual({ id: 7, store_id: 1 });
      expect(lock).toHaveBeenCalled();
      const where = c.order_items.findMany.mock.calls[0][0].where;
      expect(where.kitchen_ticket_items).toEqual({ none: {} });
      expect(where.inventory_consumed_at_fire).toBe(false);
      expect(res?.tableId).toBe(4);
      expect(res?.lines.map((l) => l.id)).toEqual([1]);
    });

    it('orden terminada o programada (sin permiso) → null', async () => {
      expect(await loadPendingKdsDeliveryLines(client({ state: 'cancelled' }), 1, 7)).toBeNull();
      expect(await loadPendingKdsDeliveryLines(client({ scheduled: true }), 1, 7)).toBeNull();
      expect(
        await loadPendingKdsDeliveryLines(client({ scheduled: true }), 1, 7, { allowScheduled: true }),
      ).not.toBeNull();
      expect(
        await loadPendingKdsDeliveryLines(client(), 1, 7, { onlyScheduled: true }),
      ).toBeNull();
    });
  });
});
