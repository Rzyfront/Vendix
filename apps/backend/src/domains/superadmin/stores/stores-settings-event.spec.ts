import { StoresService } from './stores.service';

/**
 * QUI-1196 — a super admin edit that writes the settings JSON of a
 * store announces it, so the notice flows gate drops its cached copy.
 */
describe('Superadmin StoresService.update · announces a settings write', () => {
  function build(eventEmitter?: { emit: jest.Mock }) {
    const prisma: any = { $transaction: jest.fn().mockResolvedValue({ id: 7 }) };
    const service = new StoresService(prisma, {} as any, {} as any, {} as any, eventEmitter as any);
    return { service, prisma };
  }

  it('emits store_settings.updated when the edit carries settings fields', async () => {
    const emit = jest.fn();
    const { service } = build({ emit });
    await expect(service.update(7, { email: 'hola@tienda.co' } as any)).resolves.toEqual({ id: 7 });
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 7 });
  });

  it('stays quiet when only the store row changes', async () => {
    const emit = jest.fn();
    const { service } = build({ emit });
    await service.update(7, { name: 'Tienda' } as any);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('Superadmin StoresService · settings merge keeps the notice settings', () => {
  const service = new StoresService({} as any, {} as any, {} as any, {} as any, undefined as any);
  const merge = (existing: unknown, top: Record<string, unknown>, settings?: Record<string, unknown>) =>
    (service as any).mergeJsonbSettings(existing, top, settings);

  it('a section sent whole keeps the notice keys it omits; the rest is replaced as before', () => {
    const existing = {
      notifications: { low_stock_alerts: false, sound_enabled: true },
      hospitality: { guest_email_confirmation: false, check_in_time: '15:00' },
    };
    expect(
      merge(existing, {}, { notifications: { sound_enabled: false }, hospitality: { check_in_time: '14:00' } }),
    ).toEqual({
      notifications: { sound_enabled: false, low_stock_alerts: false },
      hospitality: { check_in_time: '14:00', guest_email_confirmation: false },
    });
  });

  it('a notice key the request carries wins, and sections not sent stay', () => {
    const existing = { notifications: { low_stock_alerts: false }, branding: { name: 'A' } };
    expect(merge(existing, {}, { notifications: { low_stock_alerts: true } })).toEqual({
      notifications: { low_stock_alerts: true },
      branding: { name: 'A' },
    });
  });

  it('QUI-1392: el orden del panel guardado se conserva y el que llega se ignora', () => {
    const received = { STORE_ADMIN: { modules: ['inventado'], submodules: {} } };
    const panel_order = { STORE_ADMIN: { modules: ['products'], submodules: {} } };
    expect(merge({ panel_order }, { email: 'a@b.co' }, { panel_order: received })).toEqual({
      panel_order,
      email: 'a@b.co',
    });
    expect(merge({}, { email: 'a@b.co' }, { panel_order: received })).toEqual({ email: 'a@b.co' });
    expect(merge(null, { email: 'a@b.co' }, { panel_order: received })).toEqual({ email: 'a@b.co' });
  });
});
