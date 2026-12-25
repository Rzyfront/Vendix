import { RequestContextService } from '@common/context/request-context.service';
import { TaxesService } from './taxes.service';

/**
 * FQ5 (RQ5.8 · I-08): «Archivar» no borra. La categoría queda archivada y se
 * puede restaurar; los productos y tarifas que ya la usan no se tocan, así que
 * no hay FK que rompa ni 409 que mostrar.
 */
describe('TaxesService.remove / restore — archivar sin borrar', () => {
  let prisma: any;
  let service: TaxesService;

  beforeEach(() => {
    prisma = {
      withoutScope: () => prisma,
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7 }),
        update: jest.fn(({ data }) => Promise.resolve({ id: 7, ...data })),
        delete: jest.fn(),
      },
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    service = new TaxesService(prisma, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('archivar marca archived_at y nunca hace DELETE', async () => {
    const result = await service.remove(7, {});
    expect(result.archived_at).toBeInstanceOf(Date);
    expect(prisma.tax_categories.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 }, data: { archived_at: expect.any(Date) } }),
    );
    expect(prisma.tax_categories.delete).not.toHaveBeenCalled();
  });

  it('restaurar limpia archived_at', async () => {
    const result = await service.restore(7, {});
    expect(result.archived_at).toBeNull();
    expect(prisma.tax_categories.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 }, data: { archived_at: null } }),
    );
  });

  it('la categoría de otra tienda (no encontrada) ⇒ 404 y no se archiva', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue(null);
    await expect(service.remove(99, {})).rejects.toMatchObject({ status: 404 });
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('QUI-1396: la lista completa no se cuenta aparte; una página llena o parcial sí', async () => {
    const rows = (total: number) => Array.from({ length: total }, (_, id) => ({ id }));
    prisma.tax_categories.count = jest.fn().mockResolvedValue(250);
    prisma.tax_categories.findMany = jest.fn().mockResolvedValue(rows(7));
    const whole = await service.findAll({ page: 1, limit: 100 } as any);
    expect(whole.meta).toEqual({ total: 7, page: 1, limit: 100, totalPages: 1 });
    expect(prisma.tax_categories.count).not.toHaveBeenCalled();

    prisma.tax_categories.findMany.mockResolvedValue(rows(100));
    const full = await service.findAll({ page: 1, limit: 100 } as any);
    expect(full.meta).toMatchObject({ total: 250, totalPages: 3 });

    prisma.tax_categories.findMany.mockResolvedValue([]);
    const past = await service.findAll({ page: 9, limit: 100 } as any);
    expect(past.meta.total).toBe(250);
  });

  it('la lista por defecto solo trae activas; status=inactive trae las archivadas', async () => {
    prisma.tax_categories.findMany = jest.fn().mockResolvedValue([]);
    prisma.tax_categories.count = jest.fn().mockResolvedValue(0);
    await service.findAll({ page: 1, limit: 10 } as any);
    // A4 (impuestos-venta) + C3 (Parte C): ambas listas excluyen las
    // retenciones legadas y el ICA (no se cobra en el precio).
    const salesOnly = {
      OR: [
        { tax_type: null },
        { tax_type: { notIn: ['withholding', 'reteiva', 'reteica', 'ica'] } },
      ],
    };
    expect(prisma.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      archived_at: null,
      AND: [salesOnly],
    });
    await service.findAll({ page: 1, limit: 10, status: 'inactive' } as any);
    expect(prisma.tax_categories.findMany.mock.calls[1][0].where).toEqual({
      archived_at: { not: null },
      AND: [salesOnly],
    });
  });
});
