import { StoresService } from './stores.service';

/**
 * QUI-1196 r4 H11 — a super admin edit that writes the settings JSON of a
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
