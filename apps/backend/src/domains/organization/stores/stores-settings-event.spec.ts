import { StoresService } from './stores.service';

/**
 * QUI-1196 — saving the settings of a store from the organization
 * panel announces it, so the notice flows gate drops its cached default
 * sound and bound switches at once instead of after its TTL.
 */
describe('Organization StoresService · updateStoreSettings avisa del cambio', () => {
  function build(eventEmitter?: { emit: jest.Mock }, stored?: Record<string, unknown>) {
    const prisma: any = {
      stores: { findUnique: jest.fn().mockResolvedValue({ id: 9, organization_id: 3 }) },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue(stored === undefined ? null : { settings: stored }),
        upsert: jest.fn().mockResolvedValue({ store_id: 9 }),
        delete: jest.fn().mockResolvedValue({ store_id: 9 }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn((work: (tx: any) => Promise<unknown>) => work(prisma));
    const service = new StoresService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      eventEmitter as any,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 9 } as any);
    return { service, prisma };
  }

  it('guarda y emite store_settings.updated con la tienda', async () => {
    const emit = jest.fn();
    const { service, prisma } = build({ emit });
    const settings = { notifications: { sound_id: null } } as any;
    await expect(service.updateStoreSettings(9, { settings } as any)).resolves.toEqual({ store_id: 9 });
    expect(prisma.store_settings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 9 } }),
    );
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 9 });
  });

  it('una sección que el pedido no trae conserva lo guardado', async () => {
    const { service, prisma } = build(undefined, {
      notifications: { low_stock_alerts: false },
      inventory: { low_stock_threshold: 4 },
    });
    await service.updateStoreSettings(9, { settings: { inventory: { low_stock_threshold: 6 } } } as any);
    const saved = prisma.store_settings.upsert.mock.calls[0][0];
    expect(saved.update.settings).toEqual({
      notifications: { low_stock_alerts: false },
      inventory: { low_stock_threshold: 6 },
    });
  });

  it('una clave que el pedido no trae conserva lo guardado dentro de su sección', async () => {
    const { service, prisma } = build(undefined, {
      notifications: { low_stock_alerts: false, sound_id: 'chime' },
    });
    await service.updateStoreSettings(9, { settings: { notifications: { sound_id: 'bell' } } } as any);
    const saved = prisma.store_settings.upsert.mock.calls[0][0];
    expect(saved.update.settings).toEqual({
      notifications: { low_stock_alerts: false, sound_id: 'bell' },
    });
  });

  it.each([
    ['PATCH /organization/stores/:id', 'update'],
    ['PATCH /organization/stores/:id/settings', 'updateStoreSettings'],
  ] as const)('QUI-1392: %s conserva el orden del panel e ignora el que llega', async (_route, method) => {
    const received = { STORE_ADMIN: { modules: ['inventado'], submodules: {} } };
    const panel_order = { STORE_ADMIN: { modules: ['products'], submodules: {} } };
    for (const [stored, expected] of [
      [{ panel_order }, { panel_order, general: { name: 'Nueva' } }],
      [{}, { general: { name: 'Nueva' } }],
    ]) {
      const { service, prisma } = build(undefined, stored);
      prisma.stores.update = jest.fn().mockResolvedValue({ id: 9 });
      await service[method](9, { settings: { general: { name: 'Nueva' }, panel_order: received } } as any);
      expect(prisma.store_settings.upsert.mock.calls[0][0].update.settings).toEqual(expected);
    }
  });

  it('lee y escribe dentro de una transacción que bloquea la fila de ajustes', async () => {
    const { service, prisma } = build(undefined, {});
    await service.updateStoreSettings(9, { settings: { inventory: { low_stock_threshold: 6 } } } as any);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const [sql, id] = prisma.$queryRaw.mock.calls[0];
    expect((sql as string[]).join('?')).toBe('SELECT 1 FROM store_settings WHERE store_id = ? FOR UPDATE');
    expect(id).toBe(9);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.store_settings.findUnique.mock.invocationCallOrder[0],
    );
  });

  it('sin bus de eventos guarda igual', async () => {
    const { service, prisma } = build();
    await service.updateStoreSettings(9, { settings: {} } as any);
    expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
  });

  it('restablecer borra los ajustes y emite store_settings.updated con la tienda', async () => {
    const emit = jest.fn();
    const { service, prisma } = build({ emit });
    const defaults = jest.spyOn(service, 'getStoreSettings').mockResolvedValue({} as any);
    await service.resetStoreSettings(9);
    expect(prisma.store_settings.delete).toHaveBeenCalledWith({ where: { store_id: 9 } });
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 9 });
    expect(prisma.store_settings.delete.mock.invocationCallOrder[0]).toBeLessThan(emit.mock.invocationCallOrder[0]);
    expect(emit.mock.invocationCallOrder[0]).toBeLessThan(defaults.mock.invocationCallOrder[0]);
  });
});
