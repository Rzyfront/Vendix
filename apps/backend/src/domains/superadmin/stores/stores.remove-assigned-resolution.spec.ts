import { StoresService } from './stores.service';
import { createPrismaMock, type PrismaMock } from '../../../testing/prisma-mock';

/** F8 · mismo 409 en la consola de super admin. */
describe('Superadmin StoresService.remove — resolución asignada (F8)', () => {
  // Like the real GlobalPrismaService: `stores` has a getter, the models the
  // deletion helpers clean up are only reachable through `withoutScope()`.
  const build = (assigned: number) => {
    const base = createPrismaMock({
      invoice_resolution_establishments: ['count', 'deleteMany'],
      template_versions: ['deleteMany'],
      print_templates: ['deleteMany'],
    });
    const scoped = createPrismaMock({ stores: ['findUnique', 'delete'] });
    const global = Object.assign(scoped, { withoutScope: () => base });
    global.stores.findUnique.mockResolvedValue({
      id: 12,
      _count: { store_users: 0, products: 0, orders: 0 },
    });
    base.invoice_resolution_establishments.count.mockResolvedValue(assigned);
    global.stores.delete.mockResolvedValue({ id: 12 });
    const service = new StoresService(
      global as never,
      {} as never,
      {} as never,
      { signUrl: jest.fn() } as never,
    );
    // Annotated: a spread drops the index signature of the mock models.
    const prisma: PrismaMock = { ...base, stores: global.stores };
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
    expect(prisma.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
    expect(prisma.stores.delete).not.toHaveBeenCalled();
  });

  it('sin resolución asignada borra como antes', async () => {
    const { service, prisma } = build(0);

    await service.remove(12);
    expect(prisma.invoice_resolution_establishments.count).toHaveBeenCalledWith({
      where: { store_id: 12, invoice_resolution: { archived_at: null } },
    });
    // P2-3 · las asignaciones a resoluciones archivadas se sueltan antes.
    expect(prisma.invoice_resolution_establishments.deleteMany).toHaveBeenCalledWith({
      where: { store_id: 12, invoice_resolution: { archived_at: { not: null } } },
    });
    expect(prisma.stores.delete).toHaveBeenCalledWith({ where: { id: 12 } });
  });

  it('D99 · borra sus versiones de plantilla y sus plantillas privadas de impresión antes de la tienda', async () => {
    const { service, prisma } = build(0);

    await service.remove(12);

    expect(prisma.template_versions.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    expect(prisma.print_templates.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    const storeDelete = prisma.stores.delete.mock.invocationCallOrder[0];
    expect(prisma.template_versions.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(storeDelete);
    expect(prisma.print_templates.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(storeDelete);
  });

  it('con resolución asignada no borra nada de plantillas', async () => {
    const { service, prisma } = build(1);
    await service.remove(12).catch(() => undefined);
    expect(prisma.template_versions.deleteMany).not.toHaveBeenCalled();
    expect(prisma.print_templates.deleteMany).not.toHaveBeenCalled();
  });
});
