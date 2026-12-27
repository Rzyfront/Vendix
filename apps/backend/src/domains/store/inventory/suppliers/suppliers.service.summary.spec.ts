import { RequestContextService } from '@common/context/request-context.service';
import { SuppliersService } from './suppliers.service';

describe('SuppliersService.getSupplierSummary: deuda con el proveedor (QUI-1421)', () => {
  const ACCOUNTS = [
    { status: 'open', balance: '120000', days_overdue: 0 },
    { status: 'partial', balance: '70000.50', days_overdue: 0 },
    { status: 'overdue', balance: '30000', days_overdue: 4 },
    { status: 'paid', balance: '0', days_overdue: 0 },
    { status: 'written_off', balance: '999', days_overdue: 9 },
  ];

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 2,
      store_id: 4,
    } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('suma lo abierto, lo que tiene abono y lo vencido; no lo pagado ni lo castigado', async () => {
    const findMany = jest.fn(({ where }: any) =>
      Promise.resolve(ACCOUNTS.filter((a) => where.status.in.includes(a.status))),
    );
    const service = new SuppliersService(
      {
        suppliers: {
          findFirst: jest.fn().mockResolvedValue({ id: 8, name: 'Andina' }),
        },
        purchase_orders: {
          aggregate: jest.fn().mockResolvedValue({ _count: { _all: 0 }, _sum: {} }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        accounts_payable: { findMany },
      } as any,
      { getOperatingScope: jest.fn().mockResolvedValue('STORE') } as any,
      { emit: jest.fn() } as any,
    );

    const summary = await service.getSupplierSummary(8);

    expect(summary.outstanding_debt).toBe(220_000.5);
    expect(summary.overdue_debt).toBe(30_000);
    expect(summary.max_days_overdue).toBe(4);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      organization_id: 2,
      supplier_id: 8,
      store_id: 4,
    });
  });
});
