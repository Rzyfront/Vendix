import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/**
 * F8 · Borrar una tienda con resolución asignada responde 409
 * `STORE_HAS_ASSIGNED_RESOLUTION` (no el 500 de la FK RESTRICT).
 */
describe('Store StoresService.remove — resolución asignada (F8)', () => {
  const build = (assigned: number) => {
    const prisma = createPrismaMock({ orders: ['count'] });
    // r4 H4 / r7 H9 · the checks read on the unscoped client; every write goes
    // in ONE batch `$transaction([...])` with the store delete.
    const tx = createPrismaMock({
      invoice_resolution_establishments: ['count', 'deleteMany'],
      template_versions: ['deleteMany'],
      print_templates: ['findMany', 'deleteMany'],
      invoice_profile_versions: ['findMany'],
      import_archive_attachments: ['deleteMany'],
      import_archive_entries: ['deleteMany'],
      import_archives: ['deleteMany'],
      import_run_effects: ['deleteMany'],
      import_run_items: ['deleteMany'],
      import_reverts: ['deleteMany'],
      import_row_outcomes: ['deleteMany'],
      import_staging_rows: ['deleteMany'],
      import_decisions: ['deleteMany'],
      import_tables: ['deleteMany'],
      import_sources: ['deleteMany'],
      import_runs: ['updateMany', 'deleteMany'],
      import_migrations: ['deleteMany'],
      import_mapping_cache: ['deleteMany'],
      login_attempts: ['deleteMany'],
      stores: ['delete'],
    });
    const unscoped = tx;
    prisma.withoutScope = jest.fn(() => unscoped);
    prisma.orders.count.mockResolvedValue(0);
    tx.invoice_resolution_establishments.count.mockResolvedValue(assigned);
    tx.print_templates.findMany.mockResolvedValue([]);
    tx.invoice_profile_versions.findMany.mockResolvedValue([]);
    tx.stores.delete.mockResolvedValue({ id: 12, organization_id: 3 });
    const service = new StoresService(
      prisma as never,
      {
        listObjectVersions: jest.fn(async () => ({ versions: [], next_key_marker: null, next_version_id_marker: null })),
        deleteFile: jest.fn(),
      } as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 12 } as never);
    return { service, prisma: tx, unscoped: tx, outer: unscoped };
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

    await expect(service.remove(12)).resolves.toEqual({ id: 12, organization_id: 3 });
    expect(prisma.stores.delete).toHaveBeenCalledWith({ where: { id: 12 } });
  });

  it('P2-3 · con solo resoluciones archivadas asignadas, suelta esas asignaciones y borra la tienda', async () => {
    // El conteo de vigentes da 0; la asignación a la archivada «TB» se suelta.
    const { service, prisma, unscoped } = build(0);

    await expect(service.remove(12)).resolves.toEqual({ id: 12, organization_id: 3 });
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

  it('r4 H4 · si el borrado de la tienda falla, todo corre en la misma transacción y el error sale (se revierte)', async () => {
    const { service, prisma, outer } = build(0);
    prisma.stores.delete.mockRejectedValue(Object.assign(new Error('FK'), { code: 'P2003' }));

    await expect(service.remove(12)).rejects.toThrow('FK');
    expect(outer.$transaction).toHaveBeenCalledTimes(1);
    // r7 H9 · a batch (an array): atomic, and without the timeout of an
    // interactive transaction, so a store with years of data deletes as before.
    const [batch, options] = outer.$transaction.mock.calls[0];
    expect(Array.isArray(batch)).toBe(true);
    expect(batch).toHaveLength(20);
    expect(options).toBeUndefined();
    expect(prisma.template_versions.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    expect(prisma.login_attempts.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
  });

  it('r4 H4 · una plantilla privada que congeló un perfil de facturación bloquea el borrado con 409 y no borra nada', async () => {
    const { service, prisma } = build(0);
    prisma.print_templates.findMany.mockResolvedValue([{ id: 31 }]);
    prisma.invoice_profile_versions.findMany.mockResolvedValue([
      {
        version: 2,
        config: { format: { template_id: 31 } },
        profile: { id: 4, name: 'Principal', store_id: null, current_version: 2 },
        _count: { invoices: 0 },
      },
    ]);

    const error: any = await service.remove(12).catch((e) => e);

    expect(error.errorCode).toBe('TEMPLATE_IN_USE_001');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().details.uses).toEqual([
      { kind: 'invoice_profile', ref: '4', label: 'Perfil de facturación: Principal', active: true },
    ]);
    expect(prisma.template_versions.deleteMany).not.toHaveBeenCalled();
    expect(prisma.print_templates.deleteMany).not.toHaveBeenCalled();
    expect(prisma.stores.delete).not.toHaveBeenCalled();
  });

  it('r9 H10 · una versión vieja del perfil sin facturas emitidas ya no bloquea el borrado', async () => {
    const { service, prisma } = build(0);
    prisma.print_templates.findMany.mockResolvedValue([{ id: 31 }]);
    prisma.invoice_profile_versions.findMany.mockResolvedValue([
      {
        version: 1,
        config: { format: { template_id: 31 } },
        profile: { id: 4, name: 'Principal', store_id: null, current_version: 2 },
        _count: { invoices: 0 },
      },
    ]);

    await service.remove(12);

    expect(prisma.print_templates.deleteMany).toHaveBeenCalledWith({ where: { store_id: 12 } });
    expect(prisma.stores.delete).toHaveBeenCalled();
  });
});
