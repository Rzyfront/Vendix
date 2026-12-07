import { ReservationFeesAnalyticsService } from './reservation-fees-analytics.service';
import { RequestContextService } from '@common/context/request-context.service';

type Mock = { orders: { findMany: jest.Mock }; store_settings: { findFirst: jest.Mock } };

const gr = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  order_number: `GR-${id}`,
  created_at: new Date('2026-12-05T15:00:00Z'),
  subtotal_amount: 100,
  tax_amount: 19,
  grand_total: 119,
  internal_notes: JSON.stringify({
    _flow_metadata: { source_order_id: 900 + id, source_order_number: `PO-${id}` },
  }),
  users: { first_name: 'Ana', last_name: 'Pérez' },
  payments: [],
  ...extra,
});

describe('ReservationFeesAnalyticsService (QUI-1015)', () => {
  let prisma: Mock;
  let service: ReservationFeesAnalyticsService;

  beforeEach(() => {
    prisma = {
      orders: { findMany: jest.fn() },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new ReservationFeesAnalyticsService(prisma as never);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1 } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('incluye GR con metadata de origen, excluye las sin metadata y suma el resumen', async () => {
    prisma.orders.findMany
      .mockResolvedValueOnce([
        gr(1),
        gr(2, { internal_notes: null }),
        gr(3, { internal_notes: 'texto libre' }),
        gr(4, { order_number: 'GR-4' }),
      ])
      .mockResolvedValueOnce([
        {
          id: 901,
          order_number: 'PO-1',
          internal_notes: JSON.stringify({
            _flow_metadata: {
              retention: { suggested: 119, refund_amount: 50, overridden: true, reason: 'Acuerdo' },
            },
          }),
        },
        { id: 904, order_number: 'PO-4', internal_notes: null },
      ]);

    const report = await service.getRetainedFees({
      date_from: '2026-12-01',
      date_to: '2026-12-06',
    } as never);

    expect(report.rows.map((r) => r.order_number)).toEqual(['GR-1', 'GR-4']);
    expect(report.rows[0]).toMatchObject({
      source_order_number: 'PO-1',
      customer_name: 'Ana Pérez',
      subtotal: 100,
      tax: 19,
      total_retained: 119,
      suggested: 119,
      adjusted: 'Sí',
      reason: 'Acuerdo',
      refunded: 50,
    });
    expect(report.rows[1]).toMatchObject({ adjusted: 'No', refunded: 0 });
    expect(report.summary).toEqual({ total_retained: 238, cancellation_count: 2, tax: 38 });
  });

  it('filtra en la consulta por GR-, línea de gastos de reserva, estado y rango', async () => {
    prisma.orders.findMany.mockResolvedValueOnce([]);
    const report = await service.getRetainedFees({
      date_from: '2026-12-01',
      date_to: '2026-12-06',
    } as never);

    const where = prisma.orders.findMany.mock.calls[0][0].where;
    expect(where.order_number).toEqual({ startsWith: 'GR-' });
    expect(where.state).toEqual({ notIn: ['cancelled', 'refunded'] });
    expect(where.order_items).toEqual({ some: { service_line_kind: 'reservation_fee' } });
    expect(where.created_at.gte).toBeInstanceOf(Date);
    expect(where.created_at.lte).toBeInstanceOf(Date);
    expect(prisma.orders.findMany).toHaveBeenCalledTimes(1);
    expect(report.summary).toEqual({ total_retained: 0, cancellation_count: 0, tax: 0 });
  });
});
