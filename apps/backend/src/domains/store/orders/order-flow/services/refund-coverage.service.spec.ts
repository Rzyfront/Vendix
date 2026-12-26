import { Prisma } from '@prisma/client';
import { RefundCoverageService } from './refund-coverage.service';

/**
 * nc-reembolso — «pendiente de NC» se calcula UNA vez en backend
 * (`pending_nc_refund_ids` + `fe_notice`) contando TODA NC vigente de la
 * factura (ligada o no al reembolso), con el mismo saldo de la guarda
 * anti-exceso (`CreditNoteBalanceService.credited`).
 */
describe('RefundCoverageService — cobertura NC de reembolsos (nc-reembolso)', () => {
  const ORDER_ID = 1;
  const ORDER_ITEM_ID = 7;
  const INVOICE_ID = 50;
  const INVOICE_ITEM_ID = 500;

  const SHIPPING_INVOICE_ITEM_ID = 501;
  const UNIT_PRICE = 1000;

  type Refund = { id: number; qty: number; shipping?: number; state?: string; gateway_response?: unknown; discount?: number };
  type BridgeRow = { refund_item_id: number; status: string; qty: number };
  type CreditedNoteMock = {
    refund_id: number | null;
    qty?: number;
    amount?: number;
    shipping?: number;
    /** QUI-1370: ¿incluye cada reembolso? */
    answers?: Record<number, boolean>;
  };

  const dec = (n: number) => new Prisma.Decimal(n);

  function harness(opts: {
    itemQty?: number;
    refunds: Refund[];
    fe?: boolean;
    /** Lo acreditado en la línea del producto (monto por defecto = qty × precio). */
    credited?: { qty: number; fully: boolean; amount?: number };
    /** Línea de envío en la factura: facturado y acreditado. */
    shippingLine?: { invoiced: number; credited: number };
    /** Desglose por NC que acredita (`CreditNoteBalanceService.credited().notes`). */
    notes?: CreditedNoteMock[];
    /** NC vivas ligadas según `LIVE_REFUND_CREDIT_NOTE_WHERE`. */
    linkedRefundIds?: number[];
    bridge?: BridgeRow[];
    creditedFails?: boolean;
    legacyInvoiceLine?: boolean;
  }) {
    const itemQty = opts.itemQty ?? 1;
    const refunds = opts.refunds.map((r) => ({
      id: r.id,
      state: r.state ?? 'completed',
      gateway_response: r.gateway_response ?? null,
      shipping_refund: r.shipping ? dec(r.shipping) : null,
      order_discount_amount: dec(r.discount ?? 0),
      refund_items:
        r.qty > 0
          ? [
              {
                id: r.id * 10,
                order_item_id: ORDER_ITEM_ID,
                quantity: r.qty,
                refund_amount: dec(UNIT_PRICE * r.qty),
              },
            ]
          : [],
    }));
    const bridge = (opts.bridge ?? []).map((b, i) => ({
      refund_item_id: b.refund_item_id,
      covered_qty: b.qty,
      covered_amount: dec(UNIT_PRICE * b.qty),
      credit_note: { id: 900 + i, invoice_number: `NCVS${i + 1}`, status: b.status },
    }));
    const invoice_items: any[] = [
      {
        id: INVOICE_ITEM_ID,
        product_id: 3,
        product_variant_id: null,
        financial_source_line: opts.legacyInvoiceLine
          ? null
          : { source_order_item_id: ORDER_ITEM_ID, kind: 'item' },
      },
    ];
    if (opts.shippingLine) {
      invoice_items.push({
        id: SHIPPING_INVOICE_ITEM_ID,
        product_id: null,
        product_variant_id: null,
        financial_source_line: { source_order_item_id: null, kind: 'shipping' },
      });
    }
    const prisma: any = {
      orders: { findFirst: jest.fn().mockResolvedValue({ id: ORDER_ID }) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: ORDER_ITEM_ID,
            product_name: 'Aguardiente',
            quantity: itemQty,
            product_id: 3,
            product_variant_id: null,
          },
        ]),
      },
      refunds: { findMany: jest.fn().mockResolvedValue(refunds) },
      dispatch_route_stops: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(
          opts.fe === false
            ? null
            : { id: INVOICE_ID, invoice_number: 'LKVS5', invoice_items },
        ),
        findMany: jest
          .fn()
          .mockResolvedValue((opts.linkedRefundIds ?? []).map((refund_id) => ({ refund_id }))),
      },
      withoutScope: jest.fn().mockReturnValue({
        credit_note_refund_items: { findMany: jest.fn().mockResolvedValue(bridge) },
      }),
    };
    const credited = opts.credited ?? { qty: 0, fully: false };
    const lines = new Map<number, any>([
      [
        INVOICE_ITEM_ID,
        {
          invoiced_quantity: dec(itemQty),
          invoiced_total: dec(UNIT_PRICE * itemQty),
          credited_quantity: dec(credited.qty),
          credited_total: dec(credited.amount ?? UNIT_PRICE * credited.qty),
        },
      ],
    ]);
    if (opts.shippingLine) {
      lines.set(SHIPPING_INVOICE_ITEM_ID, {
        invoiced_quantity: dec(1),
        invoiced_total: dec(opts.shippingLine.invoiced),
        credited_quantity: dec(opts.shippingLine.credited > 0 ? 1 : 0),
        credited_total: dec(opts.shippingLine.credited),
      });
    }
    const notes = (opts.notes ?? []).map((n, i) => {
      const noteLines = new Map<number, any>();
      if (n.qty) {
        noteLines.set(INVOICE_ITEM_ID, {
          quantity: dec(n.qty),
          total: dec(n.amount ?? UNIT_PRICE * n.qty),
        });
      }
      if (n.shipping) {
        noteLines.set(SHIPPING_INVOICE_ITEM_ID, { quantity: dec(1), total: dec(n.shipping) });
      }
      return {
        credit_note_id: 800 + i,
        refund_id: n.refund_id,
        refund_answers: new Map(
          Object.entries(n.answers ?? {}).map(([id, included]) => [Number(id), included]),
        ),
        lines: noteLines,
      };
    });
    const balance: any = {
      credited: opts.creditedFails
        ? jest.fn().mockRejectedValue(new Error('legacy_source_unresolved'))
        : jest.fn().mockResolvedValue({ fully_credited: credited.fully, lines, notes }),
    };
    return { service: new RefundCoverageService(prisma, balance), prisma, balance };
  }

  it('NC aceptada NO ligada que cubre el total: sin banner ni reembolsos pendientes', async () => {
    const { service, balance } = harness({
      refunds: [{ id: 11, qty: 1 }],
      credited: { qty: 1, fully: true },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(balance.credited).toHaveBeenCalledWith(INVOICE_ID);
    expect(result.fe_notice).toBeNull();
    expect(result.pending_nc_refund_ids).toEqual([]);
    expect(result.lines[0]).toMatchObject({ refunded_qty: 1, nc_covered_qty: 1 });
  });

  it('NC NO ligada que cubre la cantidad reembolsada aunque la factura no esté saldada: cubierto', async () => {
    const { service } = harness({
      itemQty: 3,
      refunds: [{ id: 11, qty: 1 }],
      credited: { qty: 1, fully: false },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.fe_notice).toBeNull();
    expect(result.pending_nc_refund_ids).toEqual([]);
  });

  it('QUI-1370: la nota manual cubre los reembolsos que incluye, nunca los que son otra devolución', async () => {
    const pendingOf = async (answers: Record<number, boolean>, qty = 1) =>
      (await harness({
        itemQty: 5,
        refunds: [{ id: 11, qty: 1 }, { id: 12, qty: 1 }],
        credited: { qty, fully: false },
        notes: [{ refund_id: null, qty, answers }],
      }).service.getCoverage(ORDER_ID)).pending_nc_refund_ids;

    expect(await pendingOf({ 11: false, 12: true })).toEqual([11]);
    expect(await pendingOf({ 11: false, 12: false })).toEqual([11, 12]);
    expect(await pendingOf({ 11: true, 12: true }, 2)).toEqual([]);
    // #12 llegó después de la nota: se compara como siempre.
    expect(await pendingOf({ 11: false })).toEqual([11]);
  });

  it('QUI-1370: en borrador, el reembolso que la nota incluye no se vuelve a pedir', async () => {
    const { service, prisma } = harness({ itemQty: 5, refunds: [{ id: 11, qty: 1 }, { id: 12, qty: 1 }] });
    prisma.invoices.findMany.mockResolvedValue([
      { id: 90, refund_id: null, refund_answers: [{ refund_id: 11 }] },
    ]);
    expect((await service.getCoverage(ORDER_ID)).pending_nc_refund_ids).toEqual([12]);
  });

  it('QUI-1397: el dinero devuelto como descuento pide su nota por el valor, y no la pide dos veces', async () => {
    const coverage = (credited: number, answers?: Record<number, boolean>) =>
      harness({
        itemQty: 5,
        refunds: [{ id: 11, qty: 0, discount: 800 }, { id: 12, qty: 0 }],
        credited: { qty: 0, fully: false, amount: credited },
        notes: answers ? [{ refund_id: null, qty: 1, amount: credited, answers }] : [],
      }).service.getCoverage(ORDER_ID);

    // #12 quedó debiendo: la venta no cambió y no lleva nota.
    const pending = await coverage(0);
    expect(pending.pending_nc_refund_ids).toEqual([11]);
    expect(pending.fe_notice?.message).toContain('por el valor que quedó como descuento');
    expect((await coverage(800, { 11: true })).pending_nc_refund_ids).toEqual([]);
    expect((await coverage(800, { 11: false })).pending_nc_refund_ids).toEqual([11]);
  });

  it('QUI-1383: el reembolso que ya cubre la nota de la entrega parcial no pide otra', async () => {
    const { service, prisma } = harness({ itemQty: 5, refunds: [{ id: 11, qty: 2 }] });
    const pending = async (dispatched_quantity: number) => {
      prisma.refunds.findMany.mockImplementation(async ({ where }: any) =>
        where?.id?.lt ? [] : refundsRead,
      );
      prisma.dispatch_route_stops.findMany.mockResolvedValue([
        {
          return_dispatch_note: {
            dispatch_note_items: [
              { sales_order_item_id: ORDER_ITEM_ID, product_id: 3, product_variant_id: null, dispatched_quantity },
            ],
            return_resolution: { credit_note: { id: 90, invoice_number: 'NC-1', status: 'draft' } },
          },
        },
      ]);
      return (await service.getCoverage(ORDER_ID)).pending_nc_refund_ids;
    };
    const refundsRead = await prisma.refunds.findMany();
    expect(await pending(2)).toEqual([]);
    expect(await pending(1)).toEqual([11]);
  });

  it('QUI-1359: sin confirmar por la pasarela no se pide su NC; al confirmarse, el aviso vuelve', async () => {
    const pendingOf = async (refund: Partial<Refund>) =>
      (await harness({ itemQty: 2, refunds: [{ id: 11, qty: 1, ...refund }, { id: 12, qty: 1 }] })
        .service.getCoverage(ORDER_ID)).pending_nc_refund_ids;
    const waiting = { awaiting_gateway: true };

    expect(await pendingOf({ state: 'processing', gateway_response: waiting })).toEqual([12]);
    expect(await pendingOf({ state: 'completed', gateway_response: waiting })).toEqual([11, 12]);
    expect(await pendingOf({ state: 'processing', gateway_response: { gateway_reversed: true } })).toEqual([11, 12]);
    // Uno en proceso que no espera a la pasarela sigue como antes.
    expect(await pendingOf({ state: 'processing' })).toEqual([11, 12]);

    const only = await harness({ refunds: [{ id: 11, qty: 1, state: 'processing', gateway_response: waiting }] })
      .service.getCoverage(ORDER_ID);
    expect(only.fe_notice).toBeNull();
    expect(only.lines[0]).toMatchObject({ refunded_qty: 1 });
  });

  it('NC ligada al reembolso: ese reembolso queda cubierto y el otro sigue pendiente', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [
        { id: 11, qty: 1 },
        { id: 12, qty: 1 },
      ],
      credited: { qty: 1, fully: false },
      notes: [{ refund_id: 11, qty: 1 }],
      linkedRefundIds: [11],
      bridge: [{ refund_item_id: 110, status: 'accepted', qty: 1 }],
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([12]);
    expect(result.fe_notice).toMatchObject({
      related_invoice_id: INVOICE_ID,
      suggested_refund_ids: [12],
      uncovered_order_item_ids: [ORDER_ITEM_ID],
    });
  });

  it('cobertura parcial NO ligada: sugiere solo el remanente, nunca lo ya cubierto', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [
        { id: 11, qty: 1 },
        { id: 12, qty: 1 },
      ],
      credited: { qty: 1, fully: false },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([12]);
    expect(result.fe_notice?.suggested_refund_ids).toEqual([12]);
  });

  it('sin crédito en el saldo (la NC del puente está rechazada y el saldo no la cuenta): el reembolso sigue pendiente', async () => {
    const { service } = harness({
      refunds: [{ id: 11, qty: 1 }],
      credited: { qty: 0, fully: false },
      bridge: [{ refund_item_id: 110, status: 'rejected', qty: 1 }],
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([11]);
    expect(result.fe_notice?.suggested_refund_ids).toEqual([11]);
    expect(result.lines[0].nc_covered_qty).toBe(0);
  });

  it('NC ligada que acredita aunque no esté «viva» (rechazo no definitivo): cubre a SU reembolso, no al más antiguo', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [
        { id: 11, qty: 1 },
        { id: 12, qty: 1 },
      ],
      credited: { qty: 1, fully: false },
      // La NC de 12 consume saldo (noteConsumesCredit) pero no entra en
      // LIVE_REFUND_CREDIT_NOTE_WHERE: linkedRefundIds queda vacío.
      notes: [{ refund_id: 12, qty: 1 }],
      linkedRefundIds: [],
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([11]);
  });

  it('NC NO ligada «por valor» (media unidad acreditada): el reembolso de la unidad sigue pendiente', async () => {
    const { service } = harness({
      itemQty: 1,
      refunds: [{ id: 11, qty: 1 }],
      credited: { qty: 1, amount: 500, fully: false },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([11]);
    expect(result.fe_notice?.uncovered_order_item_ids).toEqual([ORDER_ITEM_ID]);
    expect(result.lines[0]).toMatchObject({ nc_covered_qty: 1, nc_covered_amount: 500 });
  });

  it('reembolso solo de envío con el envío ya acreditado por una NC NO ligada: cubierto', async () => {
    const { service } = harness({
      itemQty: 1,
      refunds: [{ id: 11, qty: 0, shipping: 300 }],
      credited: { qty: 0, fully: false },
      shippingLine: { invoiced: 300, credited: 300 },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([]);
    expect(result.fe_notice).toBeNull();
  });

  it('reembolso solo de envío sin el envío acreditado: pendiente, aunque haya crédito en otras líneas', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [{ id: 11, qty: 0, shipping: 300 }],
      credited: { qty: 1, fully: false },
      shippingLine: { invoiced: 300, credited: 0 },
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([11]);
    expect(result.fe_notice).toMatchObject({ uncovered_order_item_ids: [] });
  });

  it('el envío acreditado por la NC ligada a otro reembolso no cubre a un segundo reembolso de envío', async () => {
    const { service } = harness({
      itemQty: 1,
      refunds: [
        { id: 11, qty: 0, shipping: 300 },
        { id: 12, qty: 0, shipping: 300 },
      ],
      credited: { qty: 0, fully: false },
      shippingLine: { invoiced: 600, credited: 300 },
      notes: [{ refund_id: 11, shipping: 300 }],
      linkedRefundIds: [11],
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.pending_nc_refund_ids).toEqual([12]);
  });

  it('factura heredada sin linaje: proyecta lo acreditado por producto/variante único', async () => {
    const { service } = harness({
      refunds: [{ id: 11, qty: 1 }],
      credited: { qty: 1, fully: false },
      itemQty: 2,
      legacyInvoiceLine: true,
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.lines[0].nc_covered_qty).toBe(1);
    expect(result.pending_nc_refund_ids).toEqual([]);
  });

  it('si el saldo no se puede leer degrada al puente: solo cubren las NC ligadas vivas', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [
        { id: 11, qty: 1 },
        { id: 12, qty: 1 },
      ],
      creditedFails: true,
      linkedRefundIds: [11],
      bridge: [{ refund_item_id: 110, status: 'accepted', qty: 1 }],
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(result.lines[0]).toMatchObject({ nc_covered_qty: 1, nc_covered_amount: 1000 });
    expect(result.pending_nc_refund_ids).toEqual([12]);
  });

  it('sin reembolsos con dinero comprometido no lee la factura ni su saldo', async () => {
    const { service, prisma, balance } = harness({ refunds: [] });

    const result = await service.getCoverage(ORDER_ID);

    expect(prisma.invoices.findFirst).not.toHaveBeenCalled();
    expect(balance.credited).not.toHaveBeenCalled();
    expect(result.fe_notice).toBeNull();
    expect(result.pending_nc_refund_ids).toEqual([]);
  });

  it('sin factura electrónica aceptada no hay nada fiscal que sugerir', async () => {
    const { service, balance } = harness({
      refunds: [{ id: 11, qty: 1 }],
      fe: false,
    });

    const result = await service.getCoverage(ORDER_ID);

    expect(balance.credited).not.toHaveBeenCalled();
    expect(result.fe_notice).toBeNull();
    expect(result.pending_nc_refund_ids).toEqual([]);
  });
});
