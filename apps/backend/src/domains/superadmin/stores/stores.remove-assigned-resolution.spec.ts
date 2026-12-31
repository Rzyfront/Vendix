import { StoresService } from './stores.service';
import { createPrismaMock, type PrismaMock } from '../../../testing/prisma-mock';

/** F8 · mismo 409 en la consola de super admin. */
describe('Superadmin StoresService.remove — resolución asignada (F8)', () => {
  // Like the real GlobalPrismaService: `stores` has a getter, the models the
  // deletion helpers clean up are only reachable through `withoutScope()`.
  const build = (assigned: number) => {
    // r4 H4 / r7 H9 · the deletion runs in one batch `$transaction([...])` on
    // the unscoped client.
    const base = createPrismaMock({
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
      stores: ['delete'],
    });
    const scoped = createPrismaMock({ stores: ['findUnique'] });
    const global = Object.assign(scoped, { withoutScope: () => base });
    global.stores.findUnique.mockResolvedValue({
      id: 12,
      _count: { store_users: 0, products: 0, orders: 0 },
    });
    base.invoice_resolution_establishments.count.mockResolvedValue(assigned);
    base.print_templates.findMany.mockResolvedValue([]);
    base.invoice_profile_versions.findMany.mockResolvedValue([]);
    base.stores.delete.mockResolvedValue({ id: 12, organization_id: 3 });
    const service = new StoresService(
      global as never,
      {} as never,
      {} as never,
      {
        listObjectVersions: jest.fn(async () => ({ versions: [], next_key_marker: null, next_version_id_marker: null })),
        deleteFile: jest.fn(),
        signUrl: jest.fn(),
      } as never,
    );
    // Annotated: a spread drops the index signature of the mock models.
    const prisma: PrismaMock = base;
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

  it('r4 H4 · el borrado corre en una transacción: si la tienda no se borra, el error sale y se revierte', async () => {
    const { service, prisma } = build(0);
    prisma.stores.delete.mockRejectedValue(new Error('FK'));

    await expect(service.remove(12)).rejects.toThrow('FK');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // r7 H9 · a batch: atomic and without an interactive-transaction timeout.
    const [batch, options] = prisma.$transaction.mock.calls[0];
    expect(Array.isArray(batch)).toBe(true);
    expect(batch).toHaveLength(19);
    expect(options).toBeUndefined();
  });

  it('r4 H4 · una plantilla privada que usa un perfil de facturación bloquea con 409', async () => {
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
    expect(prisma.print_templates.deleteMany).not.toHaveBeenCalled();
    expect(prisma.stores.delete).not.toHaveBeenCalled();
  });
});
