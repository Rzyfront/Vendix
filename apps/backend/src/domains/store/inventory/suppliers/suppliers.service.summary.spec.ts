import { RequestContextService } from '@common/context/request-context.service';
import { SuppliersService } from './suppliers.service';

describe('SuppliersService: deuda con el proveedor (QUI-1421)', () => {
  // `days_overdue` guardado queda viejo: 0 o 1 en cuentas vencidas hace semanas.
  const account = (status: string, balance: string, due: string, days_overdue = 0) => ({
    status,
    balance,
    due_date: new Date(`${due}T00:00:00.000Z`),
    days_overdue,
    source_type: null,
    source_id: null,
  });
  const ACCOUNTS = [
    account('open', '120000', '2026-12-26'),
    account('partial', '70000.50', '2027-01-15'),
    account('overdue', '30000', '2026-10-27', 1),
    account('overdue', '5000', '2026-12-25', 0),
    account('paid', '0', '2026-10-01', 3),
    account('written_off', '999', '2026-10-01', 9),
  ];

  let findMany: jest.Mock;
  let service: SuppliersService;

  beforeEach(() => {
    // 26 de diciembre a las 10 p. m. en Bogotá; en UTC ya es 27.
    jest.useFakeTimers().setSystemTime(new Date('2026-12-27T03:00:00.000Z'));
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 2,
      store_id: 4,
    } as any);
    findMany = jest.fn(({ where }: any) =>
      Promise.resolve(
        ACCOUNTS.filter((a) => !where.status || where.status.in.includes(a.status)),
      ),
    );
    service = new SuppliersService(
      {
        suppliers: {
          findFirst: jest.fn().mockResolvedValue({ id: 8, name: 'Andina' }),
        },
        purchase_orders: {
          aggregate: jest.fn().mockResolvedValue({ _count: { _all: 0 }, _sum: {} }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        store_settings: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ stores: { timezone: 'America/Bogota' } }),
        },
        accounts_payable: { findMany, count: jest.fn().mockResolvedValue(6) },
      } as any,
      { getOperatingScope: jest.fn().mockResolvedValue('STORE') } as any,
      { emit: jest.fn() } as any,
    );
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('suma lo abierto, lo que tiene abono y lo vencido; no lo pagado ni lo castigado', async () => {
    const summary = await service.getSupplierSummary(8);

    expect(summary.outstanding_debt).toBe(225_000.5);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      organization_id: 2,
      supplier_id: 8,
      store_id: 4,
    });
  });

  it('la mora sale de la fecha de vencimiento; lo que vence hoy sigue al día', async () => {
    const summary = await service.getSupplierSummary(8);

    expect(summary.overdue_debt).toBe(35_000);
    expect(summary.max_days_overdue).toBe(60);
  });

  it('cada cuenta por pagar de la ficha muestra la misma mora', async () => {
    const { data } = await service.getSupplierPayables(8);

    expect(data.map((a) => a.days_overdue)).toEqual([0, 0, 60, 1, 3, 9]);
  });

  it('una compra pagada o castigada completa no muestra próximo pago', async () => {
    const order = (id: number, payment_status: string) => ({
      id,
      status: 'received',
      payment_status,
      total_amount: '120000',
      payment_due_date: new Date('2099-01-20T00:00:00.000Z'),
    });
    const prisma = (service as any).prisma;
    prisma.purchase_orders.count = jest.fn().mockResolvedValue(3);
    prisma.purchase_orders.findMany = jest
      .fn()
      .mockResolvedValue([order(1, 'paid'), order(2, 'unpaid'), order(3, 'partial')]);
    prisma.$queryRawUnsafe = jest.fn().mockResolvedValue([]);
    findMany.mockResolvedValue([
      { source_id: 2, balance: '120000' },
      { source_id: 3, balance: '60000' },
    ]);

    const { data } = await service.getSupplierPurchaseOrders(8);

    expect(data.map((o) => o.next_payment_date)).toEqual([null, null, '2099-01-20']);
  });
});
