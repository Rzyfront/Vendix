import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentsService } from './payments.service';

/** Relaciones y campos pedidos que no existen en el esquema real de Prisma. */
function unknownFields(model: string, args: any, path = model): string[] {
  const fields = Prisma.dmmf.datamodel.models.find(
    (m) => m.name === model,
  )!.fields;
  return Object.entries<any>({ ...args.select, ...args.include }).flatMap(
    ([name, value]) => {
      const field = fields.find((f) => f.name === name);
      if (!field) return [`${path}.${name}`];
      return field.kind === 'object' && typeof value === 'object'
        ? unknownFields(field.type, value, `${path}.${name}`)
        : [];
    },
  );
}

describe('PaymentsService.findAll — listado de pagos (QUI-1403)', () => {
  let service: PaymentsService;
  let prisma: any;

  const withStore = (store_id?: number) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id, organization_id: 1 } as any);

  beforeEach(() => {
    prisma = {
      payments: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    service = Object.create(PaymentsService.prototype);
    (service as any).prisma = prisma;
    withStore(10);
  });

  afterEach(() => jest.restoreAllMocks());

  it('solo pide relaciones y campos que existen en el esquema', async () => {
    await service.findAll({}, {});

    const { include } = prisma.payments.findMany.mock.calls[0][0];
    expect(unknownFields('payments', { include })).toEqual([]);
  });

  it('pide la orden y el nombre y tipo del método de pago', async () => {
    await service.findAll({}, {});

    const { include } = prisma.payments.findMany.mock.calls[0][0];
    expect(include.orders.select).toMatchObject({ id: true, order_number: true });
    expect(include.store_payment_method).toEqual({
      select: {
        id: true,
        display_name: true,
        system_payment_method: {
          select: { name: true, display_name: true, type: true },
        },
      },
    });
  });

  it('devuelve también los pagos sin método, con su paginación', async () => {
    const rows = [
      { id: 2, store_payment_method: null },
      { id: 1, store_payment_method: { id: 5, display_name: 'Efectivo' } },
    ];
    prisma.payments.findMany.mockResolvedValue(rows);
    prisma.payments.count.mockResolvedValue(12);

    await expect(service.findAll({ page: 2, limit: 10 }, {})).resolves.toEqual({
      data: rows,
      pagination: { total: 12, page: 2, limit: 10, totalPages: 2 },
    });
    expect(prisma.payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {}, skip: 10, take: 10 }),
    );
  });

  it('sin tienda en el contexto no consulta pagos', async () => {
    withStore(undefined);

    await expect(service.findAll({}, {})).rejects.toMatchObject({
      errorCode: 'STORE_CONTEXT_001',
    });
    expect(prisma.payments.findMany).not.toHaveBeenCalled();
    expect(prisma.payments.count).not.toHaveBeenCalled();
  });
});
