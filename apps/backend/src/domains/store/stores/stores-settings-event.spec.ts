import { StoresService } from './stores.service';

/**
 * QUI-1196 — saving the settings JSON of a store from the store
 * stores endpoint announces it, so the notice flows gate drops its cached
 * default sound and bound switches at once instead of after its TTL.
 */
describe('Store StoresService · updateStoreSettings announces the change', () => {
  function build(eventEmitter?: { emit: jest.Mock }, stored: unknown = null) {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      store_settings: {
        upsert: jest.fn().mockResolvedValue({ store_id: 9 }),
        findUnique: jest.fn().mockResolvedValue(stored === null ? null : { settings: stored }),
      },
    };
    prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
    const service = new StoresService(prisma, {} as any, {} as any, {} as any, eventEmitter as any);
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 9 } as any);
    return { service, prisma };
  }

  it('saves and emits store_settings.updated with the store', async () => {
    const emit = jest.fn();
    const { service, prisma } = build({ emit });
    const settings = { notifications: { low_stock_alerts: false } } as any;
    await expect(service.updateStoreSettings(9, { settings } as any)).resolves.toEqual({ store_id: 9 });
    expect(prisma.store_settings.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 9 } }));
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 9 });
  });

  it('locks the row and keeps the notice settings a replaced section omits', async () => {
    const { service, prisma } = build(undefined, {
      notifications: { low_stock_alerts: false, sound_enabled: true },
      inventory: { low_stock_threshold: 4, costing_method: 'cpp' },
      branding: { name: 'Vieja' },
    });
    await service.updateStoreSettings(9, {
      settings: { notifications: { sound_enabled: false }, inventory: { costing_method: 'fifo' } },
    } as any);
    expect(String(prisma.$queryRaw.mock.calls[0][0].join('?'))).toContain('FOR UPDATE');
    expect(prisma.store_settings.upsert.mock.calls[0][0].update.settings).toEqual({
      // Replaced as before (sections not sent are gone) ...
      notifications: { sound_enabled: false, low_stock_alerts: false },
      // ... but the keys Notificaciones owns keep what is stored.
      inventory: { costing_method: 'fifo', low_stock_threshold: 4 },
    });
  });

  it('a notice setting the request does carry wins', async () => {
    const { service, prisma } = build(undefined, { notifications: { low_stock_alerts: false } });
    await service.updateStoreSettings(9, { settings: { notifications: { low_stock_alerts: true } } } as any);
    expect(prisma.store_settings.upsert.mock.calls[0][0].update.settings).toEqual({
      notifications: { low_stock_alerts: true },
    });
  });

  it('without an event bus it saves the same', async () => {
    const { service, prisma } = build();
    await service.updateStoreSettings(9, { settings: {} } as any);
    expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
  });
});
