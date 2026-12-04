import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/** F8 · mismo 409 en la consola de super admin. */
describe('Superadmin StoresService.remove — resolución asignada (F8)', () => {
  const build = (assigned: number) => {
    const prisma = createPrismaMock({
      stores: ['findUnique', 'delete'],
      invoice_resolution_establishments: ['count'],
    });
    prisma.stores.findUnique.mockResolvedValue({
      id: 12,
      _count: { store_users: 0, products: 0, orders: 0 },
    });
    prisma.invoice_resolution_establishments.count.mockResolvedValue(assigned);
    prisma.stores.delete.mockResolvedValue({ id: 12 });
    const service = new StoresService(
      prisma as never,
      {} as never,
      {} as never,
      { signUrl: jest.fn() } as never,
    );
    return { service, prisma };
  };

  it('con resolución asignada rechaza con 409 sin borrar', async () => {
    const { service, prisma } = build(2);

    const error: any = await service.remove(12).catch((e) => e);

    expect(error.errorCode).toBe('STORE_HAS_ASSIGNED_RESOLUTION');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().message).toBe(
      'Esta tienda tiene una resolución de facturación asignada. Quítasela antes de eliminar la tienda.',
    );
    expect(prisma.stores.delete).not.toHaveBeenCalled();
  });

  it('sin resolución asignada borra como antes', async () => {
    const { service, prisma } = build(0);

    await service.remove(12);
    expect(prisma.stores.delete).toHaveBeenCalledWith({ where: { id: 12 } });
  });
});
