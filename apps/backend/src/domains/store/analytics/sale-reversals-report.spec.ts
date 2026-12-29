import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Workbook } from 'exceljs';
import type { Response } from 'express';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { buildCloseReversals, neverEntered } from '../cash-registers/sessions/cash-session-reversals.util';
import {
  NIGHT_NOT_SLEPT_REASON,
  NIGHT_NOT_SOLD_REASON,
} from '../hospitality/reservations/folio/night-release-reasons';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { SaleReversalsQueryDto } from './dto/sale-reversals-query.dto';
import { SaleReversalsController } from './sale-reversals.controller';
import { ReportFilterLabelsService } from './services/report-filter-labels.service';
import { SaleReversalsAnalyticsService } from './services/sale-reversals/sale-reversals-analytics.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1349 — the period of the fixture (store in Bogotá):
 *  - #1 a dish delivered at 12:10 and cancelled at 12:40 by Ana;
 *  - #2 a whole order cancelled before the history existed (nobody recorded);
 *  - #3 one of two coffees cancelled as a test;
 *  - #4 a refund of 11.900 in cash.
 */
const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);

const line = (partial: Record<string, unknown>) => ({
  id: 1,
  order_id: 1,
  product_id: 1,
  product_name: 'Hamburguesa',
  quantity: 1,
  weight: null,
  price_unit_quantity: null,
  total_price: '10000',
  tax_amount_item: '800',
  tax_rows: 1,
  tax_total: '800',
  stock_units: 1,
  cost_price: '4000',
  cancelled_at: null,
  cancellation_reason: null,
  cancellation_type: null,
  fired: false,
  prepared: true,
  delivered_at: null,
  delivered_by: null,
  ...partial,
});

const sale = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  order_number: `ORD-${id}`,
  created_at: at('16:00'),
  state: 'finished',
  grand_total: '10800',
  customer_name: null,
  seller_id: 8,
  seller_name: 'Luis Mesero',
  table_name: 'Mesa 4',
  ...extra,
});

const ANSWERS: Array<[RegExp, unknown[]]> = [
  // First: it also mentions the refunds.
  [/AS origin/, []],
  [/AS refunded_out/, [sale(1), sale(2, { state: 'cancelled' }), sale(3), sale(4)]],
  [/AS given_back/, []], // what earlier cancellations gave back (QUI-1378)
  [/AS queued_at/, []], // cash waiting for an open cash register (QUI-1378)
  [/AS recorded/, []], // cancelled cash that never was in a cash register (QUI-1378)
  [/AS in_cash/, []], // what refunds took out of the cash registers (QUI-1378)
  [/e\.event_type = \?/, []], // explanations (QUI-1378)
  [/AS revenue/, [{ revenue: '100000' }]],
  [
    /oi\.cancelled_at >=/,
    [
      line({
        cancelled_at: at('17:40'),
        cancellation_reason: 'Demora: esperó mucho',
        cancellation_type: 'delivered_waste',
        fired: true,
        delivered_at: at('17:10'),
        delivered_by: 'Luis Mesero',
      }),
    ],
  ],
  [
    /has_refunded_lines/,
    [
      {
        id: 2,
        cancelled_at: at('18:00'),
        internal_notes: JSON.stringify({ _flow_metadata: { cancellation_reason: 'no lo quiere' } }),
        event_id: null,
        event_reason: null,
        actor_user_id: null,
        actor_label: null,
        actor_type: null,
        subtotal_amount: '20000',
        tax_amount: '1600',
        grand_total: '26600',
        tip_amount: '0',
        shipping_tax_amount: '0',
        has_refunded_lines: false,
      },
    ],
  ],
  // Parts of a line cancelled at any time: before the general one below.
  [/AS units_before/, []],
  [
    /'partial' = 'true'/,
    [
      {
        id: 31,
        order_id: 3,
        order_item_id: 3,
        event_type: 'item_cancelled',
        created_at: at('19:00'),
        actor_user_id: 7,
        actor_label: 'Ana Ruiz',
        actor_type: 'user',
        payload: { partial: true, quantity_cancelled: 1, reason: 'Prueba', product_name: 'Café' },
      },
    ],
  ],
  [/FROM ar_payments a/, []], // collections of Cartera (QUI-1378)
  // Before the refunds: this query also mentions them.
  [/FROM payments p/, []],
  [
    /FROM refunds r/,
    [
      {
        id: 41,
        order_id: 4,
        created_at: at('20:00'),
        amount: '11900',
        tax_refund: '1900',
        reason: 'Producto en mal estado',
        refund_method: 'cash',
        person_id: 7,
        person_name: 'Ana Ruiz',
        payment_paid_at: at('18:30'),
        session_closed_at: null,
      },
    ],
  ],
  [/oi\.order_id = ANY/, [line({ id: 2, order_id: 2, product_name: 'Pizza', prepared: false, total_price: '20000', tax_total: '1600', cost_price: null })]],
  [/oi\.id = ANY/, [line({ id: 3, order_id: 3, product_name: 'Café', total_price: '5000', tax_rows: 0, tax_total: null, tax_amount_item: null })]],
  [
    /DISTINCT ON \(e\.order_item_id\)/,
    [
      {
        id: 11,
        order_id: 1,
        order_item_id: 1,
        event_type: 'item_delivery_reverted',
        created_at: at('17:40'),
        actor_user_id: 7,
        actor_label: 'Ana Ruiz',
        actor_type: 'user',
        payload: {},
      },
    ],
  ],
  [/kitchen_ticket_items/, [{ order_item_id: 1, fired_at: at('16:50'), ready_at: at('17:05'), station: 'Cocina' }]],
  [/inventory_transactions/, [{ order_item_id: 1, cost: '3500' }]],
  [/FROM refund_items ri\s+JOIN order_items/, [{
    refund_id: 41, order_item_id: 4, product_id: 5, product_name: 'Jugo', quantity: 2,
    refund_amount: '11900', tax_amount: '1900', inventory_action: 'restock', delivered_at: null, fired: false,
  }]],
  // QUI-1378 — cash session: the sessions of the day and what ties each order to one.
  [/s\.opened_by/, []],
  [/cash_register_movements/, []],
];

describe('QUI-1349 · «Devoluciones y cancelaciones»', () => {
  const SESSION = {
    id: 77, store_id: 1, opened_by: 7, closed_by: 7, opened_at: at('13:00'), closed_at: at('21:00'),
  };
  const queries: Array<{ text: string; values: unknown[] }> = [];
  let industries: string[];
  let emptyBefore: boolean;

  const prisma = {
    stores: { findFirst: jest.fn(async () => ({ name: 'Sede Norte', industries })) },
    store_settings: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
    cash_register_sessions: { findFirst: jest.fn(async () => SESSION as unknown) },
    cash_register_movements: { findMany: jest.fn(async () => [{ type: 'refund', reference: 'refund:41' }]) },
    refunds: { findMany: jest.fn(async () => [{ id: 41 }]) },
    users: { findMany: jest.fn(async () => [{ id: 7, first_name: 'Ana', last_name: 'Ruiz' }]) },
    withoutScope: () => ({
      $queryRaw: async (sql: { sql: string; values: unknown[] }) => {
        queries.push({ text: sql.sql, values: sql.values });
        // The previous period has nothing.
        const dates = sql.values.filter((v): v is Date => v instanceof Date);
        if (emptyBefore && dates.some((d) => d < at('00:00'))) return [];
        // First by position in the text: a query can mention another's table.
        const answer = ANSWERS.find(([pattern]) => pattern.test(sql.sql));
        if (!answer) throw new Error(`unexpected query: ${sql.sql}`);
        return answer[1];
      },
    }),
  };
  const service = new SaleReversalsAnalyticsService(prisma as never);
  const controller = new SaleReversalsController(
    service,
    new ResponseService(),
    new ReportFilterLabelsService(prisma as never),
  );
  const period = { date_from: '2026-12-10', date_to: '2026-12-10' };

  beforeEach(() => {
    queries.length = 0;
    industries = ['restaurant'];
    emptyBefore = true;
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 9, is_super_admin: false, is_owner: false });
  });
  afterEach(() => jest.restoreAllMocks());

  it('el plato entregado y cancelado trae mesero, quién canceló, horas, motivo y valor', async () => {
    const { data } = await service.getList({ ...period, view: 'kitchen' } as never);
    expect(data[0]).toMatchObject({
      order_number: 'ORD-1',
      table_name: 'Mesa 4',
      seller_name: 'Luis Mesero',
      person_name: 'Ana Ruiz',
      stage: 'delivered',
      delivered_at: at('17:10'),
      at: at('17:40'),
      reason: 'Demora: esperó mucho',
      reason_label: 'Demora',
      amount: 10800,
      food: 'lost',
      cost: 3500, // ingredients of the recipe, not the 4.000 saved in the sale
    });
  });

  it('«Total de la orden» incluye lo devuelto que ya había salido de él, y suma con lo reembolsado', async () => {
    // Un producto de 23.800 devuelto sin entregar: el total guardado quedó en 45.000.
    await answering('AS refunded_out', [sale(4, { grand_total: '45000', refunded_out: '23800' })], async () => {
      const { data } = await service.getList({ ...period, view: 'refunds' } as never);
      expect(data[0]).toMatchObject({ order_total: 68800 });
    });
    const sql = queries.find((q) => /AS refunded_out/.test(q.text))!.text.replace(/\s+/g, ' ');
    expect(sql).toContain("r.state = 'completed'");
    expect(sql).toContain('roi.cancelled_at IS NOT NULL');
  });

  it('una orden cancelada suma su total, y sin historia dice «Sin registro»', async () => {
    const { data } = await service.getList({ ...period, view: 'sales' } as never);
    const order = (data as any[]).find((s) => s.order_id === 2);
    expect(order.cancelled_amount).toBe(26600);
    expect(order.movements.map((m: any) => m.product_name).sort()).toEqual([
      'Envío, propina y descuentos',
      'Pizza',
    ]);
    expect(new Set(order.movements.map((m: any) => m.person_name))).toEqual(new Set(['Sin registro']));
    expect(order.movements[0].reason_label).toBe('Cliente cambió de opinión');
  });

  it('lo que canceló el sistema no queda a nombre de nadie, aunque el historial traiga un usuario', async () => {
    const orders = ANSWERS.find(([p]) => p.source === 'has_refunded_lines')![1] as any[];
    const before = { ...orders[0] };
    Object.assign(orders[0], {
      event_id: 50, actor_user_id: 7, actor_label: 'Ana Ruiz', actor_type: 'user',
      event_reason: 'Pago en línea no completado en 2 horas: cancelación automática',
    });
    const { data } = await service.getList({ ...period, view: 'sales' } as never);
    Object.assign(orders[0], before);
    const order = (data as any[]).find((s) => s.order_id === 2);
    expect(new Set(order.movements.map((m: any) => m.person_name))).toEqual(new Set(['Automático']));
  });

  /** Changes what one query answers, only inside `run`. */
  const answering = async (source: string, rows: unknown[], run: () => Promise<void>) => {
    const answer = ANSWERS.find(([p]) => p.source === source)!;
    const before = answer[1];
    answer[1] = rows;
    try {
      await run();
    } finally {
      answer[1] = before;
    }
  };

  it('una venta pagada y luego cancelada conserva quién la cobró y avisa si fue cerca del cierre', async () => {
    const paid = {
      order_id: 4, paid_at: at('18:30'), collector_id: 7, collector_name: 'Ana Ruiz',
      method: 'Efectivo', is_cash: true,
    };
    await answering('FROM payments p', [paid], () =>
      answering('cash_register_movements', [{ order_id: 4, closed_at: at('20:30') }], async () => {
        const { data } = await service.getList({ ...period, view: 'refunds' } as never);
        expect(data[0]).toMatchObject({ collector_name: 'Ana Ruiz', payment_methods: ['Efectivo'] });
        const { review } = await service.getSummary(period as never);
        expect(review.signals.map((s) => s.type)).toContain('same_person_near_close');
      }),
    );
    // The money of a cancelled order stays in `cancelled`: only if it was received.
    const sql = queries.find((q) => /FROM payments p/.test(q.text))!.text.replace(/\s+/g, ' ');
    expect(sql).toContain("p.state = 'cancelled' AND ( (o.state = 'cancelled' AND p.paid_at IS NOT NULL)");
    expect(sql).toContain('r.payment_id = p.id');
    // A POS payment has no paid_at: its sale in the cash register proves it came in.
    expect(sql).toMatch(/OR \(o\.state = 'cancelled' AND EXISTS \( SELECT 1 FROM cash_register_movements sold/);
  });

  it('un consumo cargado a la habitación es una venta, no una cancelación', async () => {
    await service.getSummary(period as never);
    const reads = queries.filter((q) => /has_refunded_lines/.test(q.text));
    expect(reads).toHaveLength(2); // the period and the previous one
    for (const { text } of reads) {
      expect(text.replace(/\s+/g, ' ')).toContain(
        'NOT EXISTS ( SELECT 1 FROM lodging_room_charges rc WHERE rc.source_order_id = o.id )',
      );
    }
  });

  it('cambiar una reserva de hotel no cuenta sus noches viejas como canceladas', async () => {
    await service.getSummary(period as never);
    const reads = queries.filter((q) => /oi\.cancelled_at >=/.test(q.text));
    expect(reads).toHaveLength(2); // the period and the previous one
    for (const { text, values } of reads) {
      expect(text).toContain('oi.cancellation_reason IS DISTINCT FROM');
      expect(values).toContain(NIGHT_NOT_SOLD_REASON);
    }
  });

  it('las noches no dormidas por salida anticipada son automáticas y se pueden excluir', async () => {
    const night = line({
      cancelled_at: at('17:40'), cancellation_reason: NIGHT_NOT_SLEPT_REASON,
      cancellation_type: 'before_fire', prepared: false,
    });
    await answering('oi\\.cancelled_at >=', [night], () =>
      answering('DISTINCT ON \\(e\\.order_item_id\\)', [], async () => {
        const list = async (extra: object) =>
          (await service.getList({ ...period, view: 'cancellations', ...extra } as never)).data as any[];
        expect((await list({})).find((r) => r.order_id === 1)).toMatchObject({
          reason_category: 'automatic', person_name: 'Automático', tags: ['automatic'],
        });
        expect((await list({ exclude: ['automatic'] })).some((r) => r.order_id === 1)).toBe(false);
      }),
    );
  });

  it.each([
    [{ kitchen_ready: true }, 'ready'],
    [{}, 'sent'],
  ])('un plato de un ticket a medias toma su etapa del historial: %j → %s', async (payload, stage) => {
    const dish = line({
      cancelled_at: at('17:40'), cancellation_reason: 'Agotado',
      cancellation_type: 'after_fire_waste', fired: true,
    });
    const event = {
      id: 11, order_id: 1, order_item_id: 1, event_type: 'item_cancelled', created_at: at('17:40'),
      actor_user_id: 7, actor_label: 'Ana Ruiz', actor_type: 'user', payload,
    };
    await answering('oi\\.cancelled_at >=', [dish], () =>
      answering('DISTINCT ON \\(e\\.order_item_id\\)', [event], () =>
        answering('kitchen_ticket_items', [{ order_item_id: 1, fired_at: at('16:50'), ready_at: null }], async () => {
          const { data } = await service.getList({ ...period, view: 'kitchen' } as never);
          expect((data as any[]).find((r) => r.order_id === 1)).toMatchObject({ stage });
        }),
      ),
    );
  });

  it.each([
    ['Reserva H-0025 cancelada: cambio de planes', 'cambio de planes'],
    ['Reserva H-0025 marcada como no-show: no llegó', 'no llegó'],
    ['Reserva H-0025 cancelada', null],
  ])('la reserva de hotel cancelada conserva su motivo: «%s»', async (internal_notes, reason) => {
    const [order] = ANSWERS.find(([p]) => p.source === 'has_refunded_lines')![1] as object[];
    await answering('has_refunded_lines', [{ ...order, internal_notes }], async () => {
      const { data } = await service.getList({ ...period, view: 'sales' } as never);
      const sale = (data as any[]).find((s) => s.order_id === 2);
      expect(sale.movements[0]).toMatchObject({ reason, person_name: 'Sin registro' });
    });
  });

  it('el costo de cocina reparte lo enviado aunque parte se cancelara antes del período', async () => {
    const costWith = async (rows: unknown[]) => {
      let cost: number | null = null;
      await answering('AS units_before', rows, async () => {
        const { data } = await service.getList({ ...period, view: 'kitchen' } as never);
        cost = (data as any[])[0].cost;
      });
      return cost;
    };
    const cut = { order_item_id: 1, units_before: '2' };
    // Two were sent for 3.500; one was already cancelled days before the period.
    expect(await costWith([{ ...cut, created_at: at('16:55') }])).toBe(1750);
    // Cancelled before sending: it never took ingredients.
    expect(await costWith([{ ...cut, created_at: at('16:40') }])).toBe(3500);
  });

  it('el filtro de personas las ofrece todas', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: 500 + i, order_id: 3, order_item_id: 3, event_type: 'item_cancelled', created_at: at('19:00'),
      actor_user_id: 100 + i, actor_label: `Persona ${i}`, actor_type: 'user',
      payload: { partial: true, quantity_cancelled: 1, reason: 'Agotado' },
    }));
    await answering("'partial' = 'true'", rows, async () => {
      const { people } = await service.getSummary(period as never);
      expect(people.filter((p) => p.id >= 100)).toHaveLength(60);
    });
  });

  it('marca como masivas las cancelaciones seguidas aunque cambie el minuto, y no las espaciadas', async () => {
    const source = "oi\\.cancelled_at >=";
    const cancelledEvery = (seconds: number) =>
      Array.from({ length: 12 }, (_, i) =>
        line({
          id: 100 + i,
          order_id: 100 + i,
          cancelled_at: new Date(at('17:00').getTime() + 30_000 + i * seconds * 1000),
          cancellation_reason: 'Agotado',
        }),
      );
    const bulkRows = async (rows: unknown[]) => {
      let count = 0;
      await answering(source, rows, async () => {
        const { data } = await service.getList({
          ...period, view: 'cancellations', reason_category: ['out_of_stock'], limit: 100,
        } as never);
        count = (data as any[]).filter((r) => r.tags.includes('bulk')).length;
      });
      return count;
    };
    expect(await bulkRows(cancelledEvery(5))).toBe(12); // 6 before and 6 after 17:01
    expect(await bulkRows(cancelledEvery(60))).toBe(0);
  });

  it('el resumen separa lo cancelado de lo devuelto y no inventa crecimiento', async () => {
    const summary = await service.getSummary(period as never);
    expect(summary.cancellations).toMatchObject({
      amount: 10800 + 26600 + 5000,
      sales: 3,
      cancelled_orders: 1,
      rate: 40, // (10.000 + 25.000 + 5.000) / 100.000, sin impuestos
      previous_amount: 0,
      amount_growth: null,
    });
    expect(summary.refunds).toMatchObject({
      amount: 11900,
      count: 1,
      median_minutes_since_payment: 90,
    });
    expect(summary.refunds.by_product[0]).toMatchObject({ label: 'Jugo', count: 2 });
    expect(summary.cancellations.by_hour.map((h) => h.key)).toEqual(['12', '13', '14']);
    expect(summary.kitchen?.lost).toEqual({ count: 1, cost: 3500 });
    // Envío, propina y descuentos suman en el total, pero no son un producto.
    expect(summary.cancellations.by_product.map((p) => p.label).sort()).toEqual([
      'Café', 'Hamburguesa', 'Pizza',
    ]);
    expect(summary.review.signals.map((s) => s.type)).toContain('delivered_cancelled');
  });

  it('filtra por persona y motivo, y deja por fuera las pruebas', async () => {
    const amounts = async (extra: object) =>
      (await service.getSummary({ ...period, ...extra } as never)).cancellations.amount;
    expect(await amounts({ person_user_id: [0] })).toBe(26600);
    expect(await amounts({ reason_category: ['delay'] })).toBe(10800);
    expect(await amounts({ exclude: ['test'] })).toBe(37400);
  });

  it('lo que no pasa por cocina no cuenta en Cocina', async () => {
    const { data } = await service.getList({ ...period, view: 'kitchen' } as never);
    expect((data as any[]).map((r) => r.product_name)).toEqual(['Hamburguesa', 'Café']);
  });

  it('cocina solo existe en restaurantes', async () => {
    industries = ['retail'];
    expect((await service.getSummary(period as never)).kitchen).toBeNull();
    expect(await service.getList({ ...period, view: 'kitchen' } as never)).toMatchObject({ total: 0 });
  });

  it('toda consulta principal filtra la tienda y sin tienda no lee nada', async () => {
    await service.getSummary(period as never);
    for (const q of queries) {
      if (/FROM refund_items ri\s+JOIN order_items/.test(q.text)) continue; // by refund id
      if (/inventory_transactions/.test(q.text)) {
        expect(q.values).toContain(9); // by organization and by lines of this store
        continue;
      }
      expect(q.text).toMatch(/store_id = /);
      expect(q.values).toContain(1);
    }
    queries.length = 0;
    (RequestContextService.getContext as jest.Mock).mockReturnValue(undefined);
    await expect(service.getSummary(period as never)).rejects.toThrow();
    expect(queries).toHaveLength(0);
  });

  it('las tres rutas piden el permiso de reportes', () => {
    for (const name of ['getSummary', 'getList', 'export'] as const) {
      expect(
        Reflect.getMetadata(PERMISSIONS_KEY, SaleReversalsController.prototype[name]),
      ).toEqual(['store:analytics:read']);
    }
  });

  const download = async (query: object) => {
    let body: Buffer | undefined;
    const res = {
      set: jest.fn(),
      setHeader: jest.fn(),
      send: (b: Buffer) => (body = b),
      end: (b: Buffer) => (body = b),
    } as unknown as Response;
    await controller.export(query as never, res);
    const workbook = new Workbook();
    await workbook.xlsx.load(body as never);
    return workbook;
  };

  it('el Excel trae una hoja por pestaña y los filtros con tienda y persona', async () => {
    const workbook = await download({ ...period, person_user_id: [7, 0], exclude: ['bulk'] });
    const names = workbook.worksheets.map((w) => w.name);
    for (const name of ['Por venta', 'Cancelaciones', 'Cocina', 'Devoluciones', 'Para revisar']) {
      expect(names).toContain(name);
    }
    const text = JSON.stringify(workbook.worksheets.map((w) => w.getSheetValues()));
    expect(text).toContain('Sede Norte');
    expect(text).toContain('Ana Ruiz, Sin registro');
    expect(text).toContain('Masivas o de soporte');
    industries = ['retail'];
    expect((await download(period)).worksheets.map((w) => w.name)).not.toContain('Cocina');
  });

  describe('QUI-1378 · sesión de caja y entregados sin explicación', () => {
    const session = { cash_session_id: 77 };
    const window = { id: 77, opened_by: 7, opened_at: at('13:00'), closed_at: at('21:00') };
    const other = { id: 78, opened_by: 8, opened_at: at('13:00'), closed_at: at('21:00') };
    const link = (order_id: number, session_id: number | null) => ({
      order_id, origin: session_id, session_id, collected: true,
    });

    it('trae solo lo de esa sesión, y sus reembolsos con la misma regla del cierre', async () => {
      await answering('s\\.opened_by', [window, other], () =>
        answering('AS origin', [link(1, 77), link(2, 78), link(3, 77)], async () => {
          const summary = await service.getSummary(session as never);
          // #2 belongs to the other cash register.
          expect(summary.cancellations).toMatchObject({ amount: 10800 + 5000, rate: null, amount_growth: null });
          expect(summary.refunds).toMatchObject({ amount: 11900, count: 1 });
          const { data } = await service.getList({ ...session, view: 'sales' } as never);
          expect((data as any[]).map((s) => s.order_id).sort()).toEqual([1, 3, 4]);
        }),
      );
      const refunds = queries.find((q) => /FROM refunds r/.test(q.text))!;
      expect(refunds.values).toContainEqual([41]);
      expect(prisma.refunds.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ id: { in: [41] } }, { cash_session_id: 77 }]),
          }),
        }),
      );
    });

    it('la dirección del reporte acepta los filtros nuevos y rechaza lo que no conoce', async () => {
      const check = (plain: object) => {
        const dto = plainToInstance(SaleReversalsQueryDto, plain, { enableImplicitConversion: true });
        return validate(dto, { whitelist: true, forbidNonWhitelisted: true }).then((errors) => ({ dto, errors }));
      };
      const { dto, errors } = await check({
        cash_session_id: '77', delivery_state: 'delivered', unexplained: 'false',
      });
      expect(errors).toEqual([]);
      expect(dto).toMatchObject({ cash_session_id: 77, delivery_state: ['delivered'], unexplained: false });
      expect((await check({ delivery_state: 'otro' })).errors).toHaveLength(1);
    });

    it('con cierre a ciegas, una caja abierta no se consulta por sesión; cerrada, sí', async () => {
      const blind = { settings: { pos: { cash_register: { blind_close: true } } } };
      prisma.store_settings.findFirst.mockResolvedValue(blind as never);
      try {
        prisma.cash_register_sessions.findFirst.mockResolvedValueOnce({ ...(SESSION as object), status: 'open' });
        await expect(service.getSummary(session as never)).rejects.toMatchObject({ status: 403 });
        prisma.cash_register_sessions.findFirst.mockResolvedValueOnce({ ...(SESSION as object), status: 'closed' });
        await answering('s\\.opened_by', [window, other], () =>
          answering('AS origin', [link(1, 77)], async () => {
            const { refunds } = await service.getSummary(session as never);
            expect(refunds).toMatchObject({ count: 1 });
          }),
        );
      } finally {
        prisma.store_settings.findFirst.mockResolvedValue(null);
      }
    });

    it('una sesión de otra tienda no existe', async () => {
      prisma.cash_register_sessions.findFirst.mockResolvedValueOnce(null);
      await expect(service.getSummary({ cash_session_id: 99 } as never)).rejects.toMatchObject({ status: 404 });
      expect(prisma.cash_register_sessions.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { id: 99, store_id: 1 } }),
      );
    });

    const doubtful = line({
      cancelled_at: at('17:40'), cancellation_reason: null, cancellation_type: null,
      fired: true, delivered_at: at('17:10'),
    });
    const items = async (extra: object = {}) =>
      (await service.getList({ ...period, view: 'cancellations', ...extra } as never)).data as any[];

    it('entregado y cancelado sin motivo queda «Sin explicación», con estación, y se puede filtrar', async () => {
      await answering('oi\\.cancelled_at >=', [doubtful], async () => {
        const rows = await items({ unexplained: true });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ order_id: 1, unexplained: true, station: 'Cocina', tax: 800 });
        expect(await items({ delivery_state: ['delivered'] })).toHaveLength(1);
      });
    });

    it('con un motivo claro no queda pendiente', async () => {
      expect(await items({ unexplained: true })).toHaveLength(0); // «Demora: esperó mucho»
      await answering('oi\\.cancelled_at >=', [{ ...doubtful, cancellation_reason: 'Demora: esperó mucho' }], async () => {
        expect(await items({ unexplained: true })).toHaveLength(0);
      });
    });

    /** What the real cancellation of a delivered product leaves in the line. */
    const cancelDelivered = async (reason: string, destination: 'restock' | 'waste') => {
      const tx = {
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'created' }]),
        kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        payments: { findFirst: jest.fn().mockResolvedValue(null) },
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ cancelled_at: null, quantity: 1 }),
          update: jest.fn(),
          findMany: jest.fn().mockResolvedValue([]),
        },
        orders: { findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }), update: jest.fn() },
      };
      const db = {
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        order_items: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1, product_id: 1, product_variant_id: null, product_name: 'Hamburguesa', quantity: 1,
            delivered_at: at('17:10'), cancelled_at: null, kitchen_ticket_items: [],
          }),
        },
        $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
      };
      const none = {} as never;
      const flow = new OrderFlowService(
        db as never, none, none, none, none,
        { releaseReservationQuantity: jest.fn() } as never,
        none, none, { logCustom: jest.fn() } as never,
      );
      jest.spyOn(flow, 'getOrder').mockResolvedValue({
        id: 1, state: 'created', store_id: 1, active_financial_split_id: null, payments: [],
        stores: { organization_id: 9 },
      } as never);
      await flow.cancelDeliveredOrderItem(1, 1, reason, destination);
      const { data } = tx.order_items.update.mock.calls[0][0];
      return line({ ...data, cancelled_at: at('17:40'), fired: true, delivered_at: at('17:10') });
    };

    it.each([
      ['waste', 'lost', 'Se perdió · Sin explicación'],
      ['restock', 'returned', 'Volvió a inventario · Sin explicación'],
    ] as const)('cancelar un entregado con «asdf» queda pendiente aunque guarde el destino %s', async (destination, food, label) => {
      await answering('oi\\.cancelled_at >=', [await cancelDelivered('asdf', destination)], async () => {
        const rows = await items({ unexplained: true });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ unexplained: true, food, reason: 'asdf' });
        const text = JSON.stringify((await download(period)).worksheets.map((w) => w.getSheetValues()));
        expect(text).toContain(label);
      });
      await answering('oi\\.cancelled_at >=', [await cancelDelivered('Producto en mal estado', destination)], async () => {
        expect(await items({ unexplained: true })).toHaveLength(0);
      });
    });

    it('un reembolso dice si devolvió efectivo, también con «Medio de pago original»', async () => {
      const [refund] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
      const other = async (extra: object) => {
        let result: number | undefined;
        await answering('FROM refunds r', [{ ...refund, ...extra }], async () => {
          const { rows } = await service.forCashSession(window as never);
          result = rows.find((r) => r.kind === 'refund')!.refund_other;
        });
        return result;
      };
      expect(await other({ refund_method: 'cash' })).toBe(0);
      expect(await other({ refund_method: 'bank_transfer', payment_is_cash: true })).toBe(11900);
      expect(await other({ refund_method: 'original_payment', payment_is_cash: true })).toBe(0);
      expect(await other({ refund_method: 'original_payment', payment_is_cash: false })).toBe(11900);
      expect(await other({ refund_method: 'original_payment', payment_is_cash: null })).toBe(11900);
      // With withholding, only the net left the store.
      expect(await other({ refund_method: 'bank_transfer', withholding_reversed: '300' })).toBe(11600);
    });

    it('QUI-1398: los intereses devueltos cuentan como dinero que salió, no como venta', async () => {
      const [refund] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
      const transfer = { ...refund, refund_method: 'bank_transfer', interest_refund: '400' };
      await answering('FROM refunds r', [transfer], async () => {
        const { rows, sales } = await service.forCashSession(window as never);
        const row = rows.find((r) => r.kind === 'refund')!;
        expect(row).toMatchObject({ amount: 12300, base: 10000, tax: 1900, refund_other: 12300 });
        const close = buildCloseReversals({ rows: [row], sales }, [], true)!;
        expect(close.refunds.total).toBe(12300);
        expect(close.money.other_out).toBe(12300);
      });
    });

    it('una venta mixta devuelta por «Pago original» muestra los dos medios, con el efectivo cobrado primero', async () => {
      const [refund] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
      const payment = (id: number, method: string, amount: string, is_cash: boolean) => ({
        id, order_id: 4, paid_at: at('18:30'), collector_id: null, collector_name: null, method, amount, is_cash,
      });
      const out = {
        order_id: 4, reference: 'refund:41', payment_id: 1, method: 'Efectivo', amount: '60000',
        in_cash: true, created_at: at('20:00'),
      };
      const mixed = {
        ...refund, amount: '100000', refund_method: 'original_payment', payment_id: 1,
        payment_method: 'Efectivo', payment_is_cash: true,
      };
      await answering('FROM refunds r', [mixed], () =>
        answering('FROM payments p', [payment(1, 'Efectivo', '60000', true), payment(2, 'Tarjeta', '40000', false)], () =>
          answering('AS in_cash', [out], async () => {
            const { rows } = await service.forCashSession(window as never);
            expect(rows.find((r) => r.kind === 'refund')).toMatchObject({
              amount: 100000, refund_other: 40000, refund_paid_by: ['Efectivo', 'Tarjeta'],
            });
            // The report and its Excel say the same as the closing.
            const { data } = await service.getList({ ...session, view: 'refunds' } as never);
            expect((data as any[])[0].refund_method).toBe('Efectivo, Tarjeta');
            const { refunds } = await service.getSummary(session as never);
            expect(refunds.by_method.map((m) => m.label)).toEqual(['Efectivo, Tarjeta']);
            const text = JSON.stringify((await download(session as never)).worksheets.map((w) => w.getSheetValues()));
            expect(text).toContain('Efectivo, Tarjeta');
            expect(text).not.toContain('Medio de pago original');
          }),
        ),
      );
    });

    describe('venta a crédito cancelada con abonos de Cartera', () => {
      // Order 2 of the period: 26.600, cancelled at 18:00 without delivering it.
      const abono = (extra: object = {}) => ({
        order_id: 2, paid_at: at('17:00'), amount: '10000', method: 'cash', reference: null,
        collector_id: 7, collector_name: 'Ana Ruiz', ...extra,
      });
      const read = async (abonos: object[], payments: object[], refund: object) => {
        const [base] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
        const leg = {
          ...base, order_id: 2, refund_method: 'original_payment', payment_id: null,
          payment_method: null, ar_payment_id: 5, ar_reference: null, ...refund,
        };
        let result!: Awaited<ReturnType<typeof service.forCashSession>>;
        await answering('FROM ar_payments a', abonos, () =>
          answering('FROM payments p', payments, () =>
            answering('FROM refunds r', [leg], () =>
              answering('s\\.opened_by', [window], () =>
                answering('AS origin', [link(2, 77)], async () => {
                  result = await service.forCashSession(window as never);
                }),
              ),
            ),
          ),
        );
        const mine = result.rows.filter((r) => r.order_id === 2);
        const cancelled = mine.filter((r) => r.kind === 'cancellation');
        return {
          never_entered: neverEntered(cancelled, result.sales),
          refund: mine.find((r) => r.kind === 'refund')!,
          sale: result.sales.get(2)!,
        };
      };

      it('solo un abono en efectivo: «nunca entró» descuenta lo abonado', async () => {
        const { never_entered, refund, sale: context } = await read(
          [abono()], [], { amount: '10000', ar_method: 'cash', payment_is_cash: true },
        );
        expect(never_entered).toBe(16600);
        expect(refund).toMatchObject({ refund_other: 0, refund_paid_by: ['Efectivo'] });
        expect(context).toMatchObject({
          collector: { id: 7, name: 'Ana Ruiz' }, payment_methods: ['Efectivo'], paid_in_cash: true,
        });
      });

      it('cuota inicial en efectivo y abono por transferencia: la transferencia es «otros medios»', async () => {
        const initial = {
          id: 1, order_id: 2, paid_at: at('16:00'), collector_id: 7, collector_name: 'Ana Ruiz',
          method: 'Efectivo', amount: '5000', is_cash: true,
        };
        const { never_entered, refund } = await read(
          [abono({ method: 'bank_transfer' })], [initial],
          { amount: '10000', ar_method: 'bank_transfer', payment_is_cash: false },
        );
        expect(never_entered).toBe(11600);
        expect(refund).toMatchObject({ refund_other: 10000, refund_paid_by: ['Transferencia'] });
      });

      it('un abono con saldo a favor no dice que alguien recibió dinero', async () => {
        const reference = 'Saldo a favor · pago en línea #9';
        const { refund, sale: context } = await read(
          [abono({ method: null, reference })], [],
          { amount: '10000', ar_method: null, ar_reference: reference, payment_is_cash: null },
        );
        expect(refund).toMatchObject({ refund_other: 10000, refund_paid_by: ['Saldo a favor'] });
        expect(context.collector).toMatchObject({ id: 0 });
      });

      it('no cuenta dos veces lo que ya está en los pagos de la venta', async () => {
        await read([], [], { amount: '10000', ar_method: 'cash', payment_is_cash: true });
        const { text, values } = queries.find((q) => /FROM ar_payments a/.test(q.text))!;
        expect(text).toContain('a.payment_id IS NULL');
        expect(text.replace(/\s+/g, ' ')).toContain('own.order_id = ar.source_id AND a.reference = ?::text || own.id::text');
        expect(values).toContain('Saldo a favor · pago en línea #');
      });
    });

    describe('cancelada en un turno y con el efectivo entregado en otro posterior', () => {
      // Order 2 (26.600) is collected in #77 and cancelled at 18:00 by somebody
      // without a cash session; the cash leaves later, from #79.
      const later = { id: 79, store_id: 1, opened_by: 9, closed_by: 9, opened_at: at('22:00'), closed_at: at('23:00') };
      const out = { session_id: 79, order_id: 2, type: 'refund', reference: 'order_cancelled' };
      const REFUND = { id: 51, order_id: 2, cash_session_id: null, notes: 'Cancelación; pagos en efectivo: 1' };
      const read = async (
        scope: object,
        movements: object[],
        { state = 'completed', links = null as object[] | null } = {},
      ) => {
        const [base] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
        const paid = {
          id: 1, order_id: 2, paid_at: at('17:00'), collector_id: 7, collector_name: 'Ana Ruiz',
          method: 'Efectivo', amount: '26600', is_cash: true,
        };
        prisma.cash_register_movements.findMany
          .mockResolvedValueOnce(movements as never)
          .mockResolvedValueOnce([]);
        prisma.refunds.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...REFUND, state }] as never);
        let result!: Awaited<ReturnType<typeof service.forCashSession>>;
        await answering('FROM payments p', [paid], () =>
          answering('FROM refunds r', [{ ...base, id: 51, order_id: 2, amount: '26600', created_at: at('18:00'), notes: REFUND.notes }], () =>
            answering('s\\.opened_by', [window, later], () =>
              answering('AS origin', links ?? [
                { ...link(2, 77), paid_out: false },
                { order_id: 2, origin: 77, session_id: 79, collected: false, paid_out: true, cancelled_at: at('18:00') },
              ], async () => {
                result = await service.forCashSession(scope as never);
              }),
            ),
          ),
        );
        return result;
      };
      const refundsRead = () => queries.find((q) => /FROM refunds r\s+JOIN orders/.test(q.text))!.values;

      it('el turno de donde salió el efectivo muestra la orden, su devolución y el dinero', async () => {
        const data = await read(later, [out]);
        const mine = data.rows.filter((r) => r.order_id === 2);
        expect(new Set(mine.map((r) => r.kind))).toEqual(new Set(['cancellation', 'refund']));
        expect(refundsRead()).toContainEqual([51]);
        const block = buildCloseReversals(
          { ...data, rows: mine }, [{ order_id: 2, reference: 'order_cancelled', amount: 26600, is_cash: true }], true,
        )!;
        expect(block).toMatchObject({
          cancellations: { count: 1, total: 26600 }, refunds: { count: 1, total: 26600 },
          money: { cash_out: 26600, other_out: 0, never_entered: 0 },
        });
        // The order is read by its id: it was cancelled before this session opened.
        const orders = queries.find((q) => /has_refunded_lines/.test(q.text))!;
        expect(orders.text).toContain('OR c.id = ANY(');
        expect(orders.values).toContainEqual([2]);
        // What nobody claims from before this session is not its problem.
        expect(data.unassigned).toBe(0);
      });

      it('el turno donde se cobró ya no la muestra: sale una sola vez', async () => {
        const data = await read(window, []);
        expect(data.rows.filter((r) => r.order_id === 2)).toEqual([]);
      });

      it('mientras la salida está en cola, el turno de la orden dice «por salir de caja»', async () => {
        const queued = (extra: object = {}) => ({
          order_id: 2, refund_id: 0, amount: '26600', queued_at: at('18:00'), ...extra,
        });
        const close = async (rows: object[], state = 'completed', links = [link(2, 77)] as object[]) => {
          let money: any;
          await answering('AS queued_at', rows, async () => {
            const data = await read(window, [], { state, links });
            const mine = data.rows.filter((r) => r.order_id === 2);
            money = buildCloseReversals({ ...data, rows: mine }, [], true)!.money;
          });
          return money;
        };
        expect(await close([queued()])).toMatchObject({ cash_out: 0, cash_due: 26600, to_return: 0 });
        expect(queries.find((q) => /AS queued_at/.test(q.text))!.values).toContainEqual(['2']);
        // The one of an earlier cancellation of the same order is not this one.
        expect(await close([queued({ queued_at: at('14:00') })])).toMatchObject({ cash_due: 0 });
        // It could not even be queued: the refund was never closed.
        expect(await close([], 'processing')).toMatchObject({ cash_due: 0, to_return: 26600 });
        // Written down, although closing the refund failed afterwards.
        const left = { order_id: 2, origin: 77, session_id: 77, collected: false, paid_out: true, cancelled_at: at('18:00') };
        expect(await close([], 'processing', [link(2, 77), left])).toMatchObject({ to_return: 0 });
      });
    });

    describe('efectivo devuelto que ninguna caja ha registrado', () => {
      const close = async (refund: object, queued: object[], outside: object[] = []) => {
        const [base] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
        let money: any;
        await answering('FROM refunds r', [{ ...base, amount: '26600', refund_method: 'cash', ...refund }], () =>
          answering('AS recorded', outside, () =>
            answering('AS queued_at', queued, async () => {
              const { rows, ...data } = await service.forCashSession(window as never);
              money = buildCloseReversals({ ...data, rows: rows.filter((r) => r.kind === 'refund') }, [], true)!.money;
            }),
          ),
        );
        return money;
      };
      const queued = { order_id: 4, refund_id: 41, amount: '26600', queued_at: at('23:00') };

      it('una devolución normal en cola sale «por salir de caja»', async () => {
        expect(await close({}, [queued])).toMatchObject({ cash_out: 0, cash_due: 26600, unrecorded_cash: 0 });
        // Two payments in cash are two rows; the ones of another refund do not count.
        const two = [{ ...queued, amount: '20000' }, { ...queued, amount: '6600' }, { ...queued, refund_id: 99 }];
        expect(await close({}, two)).toMatchObject({ cash_due: 26600 });
      });

      it('la cola se lee con la forma que de verdad guarda una devolución normal', async () => {
        const db = {
          accounting_entry_failures: {
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({ id: 1 }),
          },
        };
        const movements = new MovementsService({ withoutScope: () => db } as never, {} as never);
        jest.spyOn((movements as any).logger, 'error').mockImplementation(() => undefined);
        await movements.recordRefundCashMovementDurable({
          organization_id: 9, store_id: 1, user_id: 8, refund_id: 41, order_id: 4, payment_id: 1,
          amount: 26600, channel: 'cash', force_outbox: true,
        });
        const payload = db.accounting_entry_failures.create.mock.calls[0][0].data.event_payload;
        expect(payload).toMatchObject({ refund_id: 41, channel: 'cash' });
        expect(payload).not.toHaveProperty('payment_method');
        expect(payload).not.toHaveProperty('reference');

        await close({}, []);
        const text = queries.find((q) => /AS queued_at/.test(q.text))!.text.replace(/\s+/g, ' ');
        const method = "COALESCE(f.event_payload->>'payment_method', f.event_payload->>'channel')";
        expect(text).toContain(`AND ${method} = ?`);
        // The one queued only to note its session down already left.
        expect(text).toContain("m.reference = COALESCE(f.event_payload->>'reference', 'refund:' ||");
      });

      it('cobrada sin caja y cancelada: lo devuelto sale «sin salida de caja registrada»', async () => {
        const refund = { notes: 'Cancelación; pagos en efectivo: 1, 2' };
        expect(await close(refund, [], [{ refund_id: 41, recorded: '0' }])).toMatchObject({
          cash_due: 0, unrecorded_cash: 26600,
        });
        // One of its payments did go through a cash session: only the rest is missing.
        expect(await close(refund, [], [{ refund_id: 41, recorded: '20000' }])).toMatchObject({ unrecorded_cash: 6600 });
        const waiting = { ...queued, amount: '20000' };
        expect(await close(refund, [waiting], [{ refund_id: 41, recorded: '0' }])).toMatchObject({
          cash_due: 20000, unrecorded_cash: 6600,
        });
      });
    });

    describe('cancelada por alguien sin caja, cobrada por transferencia', () => {
      // Order 2 (26.600) comes from #77; support (99) cancels it at 18:00.
      const NOTES = 'Cancelación ADR-13; pierna pago #1 (bank_transfer)';
      const read = async (
        scope: { id: number },
        { own = [] as object[], elsewhere = [] as object[], created_at = at('18:00'), links = [link(2, 77)] as object[], refund = {} as object, method = 'original_payment' } = {},
      ) => {
        const [base] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
        const candidate = { id: 52, cash_session_id: null, notes: NOTES, ...refund };
        prisma.cash_register_movements.findMany
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(elsewhere as never);
        prisma.refunds.findMany
          .mockResolvedValueOnce(own as never)
          .mockResolvedValueOnce([candidate] as never);
        const transfer = {
          id: 1, order_id: 2, paid_at: at('17:00'), collector_id: 7, collector_name: 'Ana Ruiz',
          method: 'Transferencia', amount: '26600', is_cash: false,
        };
        const leg = {
          ...base, id: 52, order_id: 2, amount: '26600', created_at, notes: NOTES, person_id: 99,
          refund_method: method, payment_id: 1, payment_method: 'Transferencia', payment_is_cash: false,
        };
        let result!: Awaited<ReturnType<typeof service.forCashSession>>;
        await answering('FROM payments p', [transfer], () =>
          answering('FROM refunds r', [leg], () =>
            answering('s\\.opened_by', [window, other], () =>
              answering('AS origin', links, async () => {
                result = await service.forCashSession(scope as never);
              }),
            ),
          ),
        );
        return { ...result, rows: result.rows.filter((r) => r.order_id === 2) };
      };

      it('el cierre de su caja muestra la devolución, el medio y el dinero', async () => {
        const data = await read({ ...window, store_id: 1 } as never);
        expect(buildCloseReversals(data, [], true)).toMatchObject({
          cancellations: { count: 1, total: 26600 }, refunds: { count: 1, total: 26600 },
          money: { cash_out: 0, other_out: 26600, never_entered: 0 },
        });
        expect(data.rows.find((r) => r.kind === 'refund')!.refund_paid_by).toEqual(['Transferencia']);
        const [{ where }] = prisma.refunds.findMany.mock.calls.at(-1) as any;
        expect(where).toMatchObject({ cash_session_id: null, orders: { store_id: 1 } });
        expect(JSON.stringify(where)).not.toContain('processed_by_user_id');
      });

      it.each([
        ['la pasarela la rechazó', { manual_payout_required: true }],
        ['la pasarela no confirma', { awaiting_gateway: true }],
        ['es saldo a favor del cliente', { manual_payout_required: true, customer_credit: true }],
      ])('si %s, el dinero sigue en la tienda: «pendiente por devolver»', async (_, gateway_response) => {
        const refund = { state: 'processing', gateway_response };
        const data = await read({ ...window, store_id: 1 } as never, { refund });
        // The report by session reads these rows: it does not count it either.
        expect(data.rows.some((r) => r.kind === 'refund')).toBe(false);
        expect(buildCloseReversals(data, [], true)).toMatchObject({
          cancellations: { count: 1, total: 26600 }, refunds: { count: 0, total: 0 }, in_both: 0,
          money: { cash_out: 0, other_out: 0, never_entered: 0, to_return: 26600 },
        });
        expect((await read({ ...window, ...other }, { refund })).to_return).toBe(0);
      });

      it('si la pasarela ya la devolvió cuenta como devuelta, y el medio sale en español', async () => {
        const refund = { state: 'processing', gateway_response: { awaiting_gateway: false, gateway_reversed: true } };
        const data = await read({ ...window, store_id: 1 } as never, { refund, method: 'gateway' });
        expect(buildCloseReversals(data, [], true)).toMatchObject({
          refunds: { count: 1, total: 26600 }, money: { other_out: 26600, to_return: 0 },
        });
        expect(data.rows.find((r) => r.kind === 'refund')!.refund_method).toBe('Pasarela de pago');
      });

      it('la otra caja abierta no la muestra, aunque la regla del cierre la reclame', async () => {
        const own = [{ id: 52, cash_session_id: null, notes: NOTES }];
        expect((await read({ ...window, ...other }, { own })).rows).toEqual([]);
      });

      it('pagada a mano desde otra caja, es de esa', async () => {
        const elsewhere = [{ type: 'refund', reference: 'refund:52' }];
        await read(window, { elsewhere });
        const { values } = queries.find((q) => /FROM refunds r\s+JOIN orders/.test(q.text))!;
        expect(values).toContainEqual([]);
      });

      it('la devolución de una cancelación anterior no sigue a la orden de ahora', async () => {
        // Cancelled at 14:00, with cash from #78, and again at 18:00.
        const first = { order_id: 2, origin: 77, session_id: 78, collected: false, paid_out: true, cancelled_at: at('14:00') };
        const again = { created_at: at('14:00'), links: [link(2, 77), first] };
        const kinds = async (scope: { id: number }) => (await read(scope, again)).rows.map((r) => r.kind);
        expect(new Set(await kinds(window))).toEqual(new Set(['cancellation']));
        expect(await kinds({ ...window, ...other })).toEqual(['refund']);
      });
    });

    describe('devolución normal por transferencia', () => {
      // The administrator (8) has #78 open, refunds order 4 and later closes #77 too.
      const cashier = { ...window, store_id: 1, opened_by: 7, closed_by: 8 };
      const admin = { ...other, store_id: 1, closed_by: 8 };
      const REFUND = {
        id: 41, cash_session_id: null, notes: null, processed_at: at('20:00'), refund_method: 'bank_transfer',
      };
      const close = async (
        scope: typeof cashier,
        { recorded_in = null as number | null, person_id = 8, links = [link(4, 77)] as object[], sessions = [cashier, admin] } = {},
      ) => {
        const [base] = ANSWERS.find(([p]) => p.source === 'FROM refunds r')![1] as object[];
        const movement = { type: 'refund', reference: 'refund:41' };
        prisma.cash_register_movements.findMany
          .mockResolvedValueOnce((recorded_in === scope.id ? [movement] : []) as never)
          .mockResolvedValueOnce((recorded_in ? [movement] : []) as never);
        const ruled = recorded_in === scope.id || [scope.opened_by, scope.closed_by].includes(person_id);
        prisma.refunds.findMany
          .mockResolvedValueOnce((ruled ? [REFUND] : []) as never)
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([REFUND] as never);
        const read = [{ ...base, amount: '50000', refund_method: 'bank_transfer', person_id }];
        let result!: Awaited<ReturnType<typeof service.forCashSession>>;
        await answering('s\\.opened_by', sessions, () =>
          answering('AS origin', links, async () => {
            // As the database does: only the refunds asked for.
            await answering('FROM refunds r', read, async () => {
              result = await service.forCashSession(scope as never);
            });
          }),
        ).finally(() => {
          prisma.cash_register_movements.findMany.mockReset().mockResolvedValue([movement] as never);
          prisma.refunds.findMany.mockReset().mockResolvedValue([{ id: 41 }] as never);
        });
        const asked = queries.filter((q) => /FROM refunds r\s+JOIN orders/.test(q.text) && /tax_refund/.test(q.text)).at(-1)!;
        const wanted = asked.values.some((v) => Array.isArray(v) && v.includes(41));
        const rows = result.rows.filter((r) => r.refund_id === 41 && wanted);
        const block = buildCloseReversals({ rows, sales: result.sales }, [], true);
        return { total: block?.refunds.total ?? 0, other_out: block?.money.other_out ?? 0, unassigned: result.unassigned };
      };

      it.each([
        ['registrada en la caja del administrador', 78],
        ['sin movimiento, porque la tienda no registra pagos no efectivo', null],
      ])('%s: sale en un solo cierre aunque cierre también la otra', async (_, recorded_in) => {
        expect(await close(admin, { recorded_in })).toMatchObject({ total: 50000, other_out: 50000 });
        expect(await close(cashier, { recorded_in })).toMatchObject({ total: 0, other_out: 0 });
      });

      it('hecha sin caja abierta, sale en la de su orden', async () => {
        expect(await close(cashier, { person_id: 99 })).toMatchObject({ total: 50000, other_out: 50000 });
        expect(await close(admin, { person_id: 99 })).toMatchObject({ total: 0 });
      });

      it('si nada la relaciona con una caja, el cierre lo avisa', async () => {
        const { unassigned: before } = await close(cashier, { person_id: 99 });
        const lost = await close(cashier, { person_id: 99, links: [] });
        expect(lost).toMatchObject({ total: 0, unassigned: before + 1 });
      });
    });

    it('cobro anulado en un turno y orden cancelada en otro: en el segundo nunca entró', async () => {
      // Order 2 (26.600), cancelled at 18:00.
      const never = async (voided_at: string | null, again: object[] = []) => {
        const paid = {
          id: 1, order_id: 2, paid_at: at('12:00'), collector_id: 7, collector_name: 'Ana Ruiz',
          method: 'Efectivo', amount: '26600', is_cash: true, voided_at,
        };
        let result = 0;
        await answering('FROM payments p', [paid, ...again.map((p) => ({ ...paid, id: 2, voided_at: null, ...p }))], () =>
          answering('s\\.opened_by', [window], () =>
            answering('AS origin', [link(2, 77)], async () => {
              const { rows, sales } = await service.forCashSession(window as never);
              result = neverEntered(rows.filter((r) => r.order_id === 2 && r.kind === 'cancellation'), sales);
            }),
          ),
        );
        return result;
      };
      expect(await never(at('12:30').toISOString())).toBe(26600);
      // Voided in this shift: its money did come in and go out here.
      expect(await never(at('17:30').toISOString())).toBe(0);
      expect(await never(null)).toBe(0);
      // Voided earlier and 10.000 collected in this one: only those came in.
      const again = [{ paid_at: at('17:40'), amount: '10000' }];
      expect(await never(at('12:30').toISOString(), again)).toBe(16600);
    });

    it('una cancelación que ninguna caja puede reclamar se cuenta aparte', async () => {
      await answering('s\\.opened_by', [{ ...window, opened_by: 5 }, other], () =>
        answering('AS origin', [link(1, null), link(2, 77), link(3, 77)], async () => {
          const { rows, unassigned } = await service.forCashSession(window as never);
          expect(unassigned).toBe(1);
          expect(rows.some((r) => r.kind === 'cancellation' && r.order_id === 1)).toBe(false);
        }),
      );
    });

    it('el Excel de una sesión no escribe un período que no aplicó', async () => {
      const text = (query: object) =>
        download(query as never).then((w) => JSON.stringify(w.worksheets.map((s) => s.getSheetValues())));
      expect(await text(period)).toContain('Desde');
      expect(await text({ ...period, ...session })).not.toContain('Desde');
    });

    it('al aclararlo deja de estar pendiente y queda quién y cuándo, sin tocar el dato original', async () => {
      await answering('oi\\.cancelled_at >=', [doubtful], async () => {
        const [{ key }] = await items({ unexplained: true });
        const event = {
          id: 90, order_id: 1, order_item_id: 1, event_type: 'item_outcome_explained', created_at: at('22:00'),
          actor_user_id: 7, actor_label: 'Ana Ruiz', actor_type: 'user',
          payload: { row_key: key, outcome: 'lost', note: 'Se cayó' },
        };
        await answering('e\\.event_type = \\?', [event], async () => {
          expect(await items({ unexplained: true })).toHaveLength(0);
          const row = (await items()).find((r) => r.key === key);
          expect(row).toMatchObject({
            unexplained: false, reason: null, amount: 10800,
            explanation: { outcome: 'lost', note: 'Se cayó', by: 'Ana Ruiz', at: at('22:00') },
          });
          const text = JSON.stringify((await download(period)).worksheets.map((w) => w.getSheetValues()));
          expect(text).toContain('Se dio de baja o se perdió');
          expect(text).toContain('Se cayó');
        });
      });
    });
  });
});
