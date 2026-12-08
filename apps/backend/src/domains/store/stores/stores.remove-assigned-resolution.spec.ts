import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/**
 * F8 · Borrar una tienda con resolución asignada responde 409
 * `STORE_HAS_ASSIGNED_RESOLUTION` (no el 500 de la FK RESTRICT).
 */
describe('Store StoresService.remove — resolución asignada (F8)', () => {
  const build = (assigned: number) => {
    const prisma = createPrismaMock({
      orders: ['count'],
      login_attempts: ['deleteMany'],
      stores: ['delete'],
    });
    const unscoped = createPrismaMock({
      invoice_resolution_establishments: ['count', 'deleteMany'],
      template_versions: ['deleteMany'],
      print_templates: ['deleteMany'],
    });
    prisma.withoutScope = jest.fn(() => unscoped);
    prisma.orders.count.mockResolvedValue(0);
    unscoped.invoice_resolution_establishments.count.mockResolvedValue(assigned);
    prisma.stores.delete.mockResolvedValue({ id: 12 });
    const service = new StoresService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 12 } as never);
    return { service, prisma, unscoped };
  };

  it('con resolución asignada rechaza con 409 y el texto pedido, sin borrar nada', async () => {
    const { service, prisma, unscoped } = build(1);

    const error: any = await service.remove(12).catch((e) => e);

    expect(error.errorCode).toBe('STORE_HAS_ASSIGNED_RESOLUTION');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().message).toBe(
      'Esta tienda tiene una resolución de facturación asignada. Quítasela antes de eliminar la tienda.',
    );
    expect(unscoped.invoice_resolution_establishments.count).toHaveBeenCalledWith({
      where: { store_id: 12, invoice_resolution: { archived_at: null } },
    });
    expect(unscoped.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
    expect(prisma.login_attempts.deleteMany).not.toHaveBeenCalled();
    expect(prisma.stores.delete).not.toHaveBeenCalled();
  });

  it('sin resolución asignada borra como antes', async () => {
    const { service, prisma } = build(0);

    await expect(service.remove(12)).resolves.toEqual({ id: 12 });
    expect(prisma.stores.delete).toHaveBeenCalledWith({ where: { id: 12 } });
  });

  it('P2-3 · con solo resoluciones archivadas asignadas, suelta esas asignaciones y borra la tienda', async () => {
    // El conteo de vigentes da 0; la asignación a la archivada «TB» se suelta.
    const { service, prisma, unscoped } = build(0);

    await expect(service.remove(12)).resolves.toEqual({ id: 12 });
    expect(unscoped.invoice_resolution_establishments.deleteMany).toHaveBeenCalledWith({
      where: { store_id: 12, invoice_resolution: { archived_at: { not: null } } },
    });
    const releaseOrder =
      unscoped.invoice_resolution_establishments.deleteMany.mock.invocationCallOrder[0];
    expect(releaseOrder).toBeLessThan(prisma.stores.delete.mock.invocationCallOrder[0]);
  });

  it('D99 · borra sus versiones de plantilla y sus plantillas privadas de impresión antes de la tienda', async () => {
    const { service, prisma, unscoped } = build(0);

    await service.remove(12);

    expect(unscoped.template_versions.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    expect(unscoped.print_templates.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    const storeDelete = prisma.stores.delete.mock.invocationCallOrder[0];
    expect(unscoped.template_versions.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(storeDelete);
    expect(unscoped.print_templates.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(storeDelete);
  });

  it('con resolución asignada no borra nada de plantillas', async () => {
    const { service, unscoped } = build(1);
    await service.remove(12).catch(() => undefined);
    expect(unscoped.template_versions.deleteMany).not.toHaveBeenCalled();
    expect(unscoped.print_templates.deleteMany).not.toHaveBeenCalled();
  });
});
