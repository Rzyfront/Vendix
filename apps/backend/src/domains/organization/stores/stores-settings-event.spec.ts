import { StoresService } from './stores.service';

/**
 * QUI-1196 r3 H17 — saving the settings of a store from the organization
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
      },
    };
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

  it('una sección que el pedido no trae conserva lo guardado (r5 H12)', async () => {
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

  it('sin bus de eventos guarda igual', async () => {
    const { service, prisma } = build();
    await service.updateStoreSettings(9, { settings: {} } as any);
    expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
  });
});
