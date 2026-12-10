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

  type Refund = { id: number; qty: number };
  type BridgeRow = { refund_item_id: number; status: string; qty: number };

  function harness(opts: {
    itemQty?: number;
    refunds: Refund[];
    fe?: boolean;
    credited?: { qty: number; fully: boolean };
    linkedRefundIds?: number[];
    bridge?: BridgeRow[];
  }) {
    const refunds = opts.refunds.map((r) => ({
      id: r.id,
      state: 'completed',
      shipping_refund: null,
      refund_items: [
        {
          id: r.id * 10,
          order_item_id: ORDER_ITEM_ID,
          quantity: r.qty,
          refund_amount: new Prisma.Decimal(1000 * r.qty),
        },
      ],
    }));
    const bridge = (opts.bridge ?? []).map((b, i) => ({
      refund_item_id: b.refund_item_id,
      covered_qty: b.qty,
      covered_amount: new Prisma.Decimal(1000 * b.qty),
      credit_note: { id: 900 + i, invoice_number: `NCVS${i + 1}`, status: b.status },
    }));
    const prisma: any = {
      orders: { findFirst: jest.fn().mockResolvedValue({ id: ORDER_ID }) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: ORDER_ITEM_ID,
            product_name: 'Aguardiente',
            quantity: opts.itemQty ?? 1,
            product_id: 3,
            product_variant_id: null,
          },
        ]),
      },
      refunds: { findMany: jest.fn().mockResolvedValue(refunds) },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(
          opts.fe === false
            ? null
            : {
                id: INVOICE_ID,
                invoice_number: 'LKVS5',
                invoice_items: [
                  {
                    id: INVOICE_ITEM_ID,
                    product_id: 3,
                    product_variant_id: null,
                    financial_source_line: { source_order_item_id: ORDER_ITEM_ID },
                  },
                ],
              },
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
    const balance: any = {
      credited: jest.fn().mockResolvedValue({
        fully_credited: credited.fully,
        lines: new Map([
          [
            INVOICE_ITEM_ID,
            {
              credited_quantity: new Prisma.Decimal(credited.qty),
              credited_total: new Prisma.Decimal(1000 * credited.qty),
            },
          ],
        ]),
      }),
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

  it('NC ligada al reembolso: ese reembolso queda cubierto y el otro sigue pendiente', async () => {
    const { service } = harness({
      itemQty: 2,
      refunds: [
        { id: 11, qty: 1 },
        { id: 12, qty: 1 },
      ],
      credited: { qty: 1, fully: false },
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

  it('NC rechazada no cuenta: el reembolso sigue pendiente de NC', async () => {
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
