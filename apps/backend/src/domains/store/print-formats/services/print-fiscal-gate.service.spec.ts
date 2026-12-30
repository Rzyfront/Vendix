import { PrintFiscalGateService } from './print-fiscal-gate.service';

/**
 * Rule (Rafael): an order prints as electronic invoice only with a sales
 * invoice ACCEPTED by the DIAN; anything else prints the POS ticket.
 */
describe('PrintFiscalGateService.resolvePosPrintTarget — order → document', () => {
  const STORE = 3;
  const ORG = 1;
  const ORDER = 4312;

  function build(opts: { invoice?: { id: number; invoice_number: string } | null; canEmit?: boolean }) {
    const findFirst = jest.fn().mockResolvedValue(opts.invoice ?? null);
    const orderFindFirst = jest.fn().mockResolvedValue({ state: 'created', payment_form: '1', grand_total: '58000', payments: [] });
    const storePrisma = { orders: { findFirst: orderFindFirst }, withoutScope: () => ({ invoices: { findFirst } }) } as any;
    const findMany = jest.fn().mockResolvedValue(
      opts.canEmit === undefined ? [] : [9, 10].map((id) => ({ id, accounting_entity_id: 1, store_id: STORE })),
    );
    const orgPrisma = { withoutScope: () => ({ dian_configurations: { findMany } }) } as any;
    const resolveOwnSoftwareConfig = opts.canEmit
      ? jest.fn().mockResolvedValue({})
      : jest.fn().mockRejectedValue(new Error('no lista'));
    const service = new PrintFiscalGateService(storePrisma, orgPrisma, { resolveOwnSoftwareConfig } as any);
    return { service, findFirst, orderFindFirst, resolveOwnSoftwareConfig };
  }

  it('prints the accepted sales invoice as electronic invoice', async () => {
    const { service } = build({ invoice: { id: 77, invoice_number: 'FE-10' } });
    const target = await service.resolvePosPrintTarget({ storeId: STORE, organizationId: ORG, orderId: ORDER });
    expect(target).toEqual({
      formatType: 'pos_electronic_invoice',
      documentId: 77,
      reason: 'electronic_invoice_already_issued',
      requiresInvoiceEmission: false,
    });
  });

  it('looks only at accepted sales invoices or POS equivalent documents of the order itself', async () => {
    const { service, findFirst } = build({ invoice: { id: 77, invoice_number: 'FE-10' } });
    await service.resolvePosPrintTarget({ storeId: STORE, organizationId: ORG, orderId: ORDER });
    const where = findFirst.mock.calls[0][0].where;
    expect(where).toEqual({
      order_id: ORDER,
      order: { store_id: STORE },
      invoice_type: { in: ['sales_invoice', 'pos_equivalent_document'] },
      dian_status: 'accepted',
      financial_account_id: null,
    });
  });

  it('prints the POS ticket when no accepted invoice remains (pending, rejected, credit note only)', async () => {
    const { service } = build({ invoice: null, canEmit: false });
    const target = await service.resolvePosPrintTarget({ storeId: STORE, organizationId: ORG, orderId: ORDER });
    expect(target).toEqual({
      formatType: 'pos_sale_ticket',
      documentId: ORDER,
      reason: 'no_fiscal_activation',
      requiresInvoiceEmission: false,
    });
  });

  it('QUI-1396: checks each accounting entity once and reads the payment only when asked', async () => {
    const params = { storeId: STORE, organizationId: ORG, orderId: ORDER };
    const plain = build({ canEmit: false });
    const target = await plain.service.resolvePosPrintTarget(params);
    expect(target.reason).toBe('no_fiscal_activation');
    expect(target).not.toHaveProperty('paymentPending');
    expect(plain.orderFindFirst).not.toHaveBeenCalled();
    expect(plain.resolveOwnSoftwareConfig).toHaveBeenCalledTimes(1);

    const asked = build({ canEmit: true });
    await expect(asked.service.resolvePosPrintTarget({ ...params, includePaymentStatus: true })).resolves.toEqual({
      formatType: 'pos_sale_ticket',
      documentId: ORDER,
      reason: 'fe_pending_emission',
      requiresInvoiceEmission: true,
      paymentPending: true,
    });

    // Ya facturada: sale la FE, sin leer el pago ni rotular.
    const invoiced = build({ invoice: { id: 77, invoice_number: 'FE-10' }, canEmit: true });
    const fe = await invoiced.service.resolvePosPrintTarget({ ...params, includePaymentStatus: true });
    expect(fe).not.toHaveProperty('paymentPending');
    expect(invoiced.orderFindFirst).not.toHaveBeenCalled();
  });

  it('QUI-1528: a sale a coupon left in $0 prints the POS ticket, never as «Pre-cuenta», even in a store that issues', async () => {
    const { service, orderFindFirst } = build({ canEmit: true });
    orderFindFirst.mockResolvedValue({
      state: 'finished',
      payment_form: '1',
      grand_total: '0.00',
      payments: [{ id: 99, state: 'succeeded', amount: '0.00', withheld_amount: '0' }],
    });
    const target = await service.resolvePosPrintTarget({
      storeId: STORE, organizationId: ORG, orderId: ORDER, includePaymentStatus: true,
    });
    expect(target).toMatchObject({ formatType: 'pos_sale_ticket', documentId: ORDER, paymentPending: false });
  });

  it('keeps the explicit invoice id path unchanged', async () => {
    const { service, findFirst } = build({});
    const target = await service.resolvePosPrintTarget({ storeId: STORE, organizationId: ORG, invoiceId: 55 });
    expect(target.formatType).toBe('pos_electronic_invoice');
    expect(target.documentId).toBe(55);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1324 — «Imprimir ticket» rotula «Pre-cuenta» el tiquete POS de una
 * cuenta que todavía no se ha pagado; pagada (o a crédito) sale sin rótulo.
 */
describe('PrintFiscalGateService.isOrderPaymentPending — pre-cuenta', () => {
  const STORE = 3;
  const ORDER = 4312;

  function build(order: Record<string, unknown> | null | Error) {
    const findFirst =
      order instanceof Error
        ? jest.fn().mockRejectedValue(order)
        : jest.fn().mockResolvedValue(order);
    const storePrisma = { orders: { findFirst } } as any;
    const orgPrisma = { withoutScope: () => ({ dian_configurations: { findMany: jest.fn() } }) } as any;
    const readiness = { resolveOwnSoftwareConfig: jest.fn() } as any;
    return { service: new PrintFiscalGateService(storePrisma, orgPrisma, readiness), findFirst };
  }

  const openOrder = (payments: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    state: 'created',
    payment_form: '1',
    grand_total: '58000.00',
    payments,
    ...extra,
  });

  it('is pending when the account has no settled payment', async () => {
    const { service, findFirst } = build(openOrder([]));
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(true);
    const args = findFirst.mock.calls[0][0];
    expect(args.where).toEqual({ id: ORDER, store_id: STORE });
    expect(args.select.payments.where).toEqual({
      state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
    });
    expect(args.select.refunds.select).toMatchObject({ state: true, amount: true });
  });

  it('is pending while a partial payment leaves balance', async () => {
    const { service } = build(openOrder([{ state: 'succeeded', amount: '20000.00', withheld_amount: '0' }]));
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(true);
  });

  it('is not pending once the settled payments cover the total', async () => {
    const { service } = build(openOrder([{ state: 'succeeded', amount: '58000.00', withheld_amount: '0' }], { state: 'finished' }));
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(false);
  });

  it('counts the withholding the customer practiced as paid', async () => {
    const { service } = build(openOrder([{ state: 'succeeded', amount: '56550.00', withheld_amount: '1450.00' }]));
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(false);
  });

  // Regla canónica `isOrderFullyPaid`: el reembolso `completed` descuenta lo
  // adeudado; uno pendiente o fallido no movió dinero y no cuenta.
  // Se devolvieron 40 de los 60 pagados: la orden todavía debe, no la cierra esa devolución.
  it('is pending when a refund does not lower the total (total 100, paid 60, refund 40)', async () => {
    const { service } = build(
      openOrder([{ state: 'partially_refunded', amount: '60.00', withheld_amount: '0' }], {
        state: 'finished',
        grand_total: '100.00',
        refunds: [{ state: 'completed', amount: '40.00' }],
      }),
    );
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(true);
  });

  it('QUI-1360: is pending when a charge was voided and the refunded product already left the total', async () => {
    const { service, findFirst } = build(
      openOrder([{ state: 'partially_refunded', amount: '60000', withheld_amount: '0' }], {
        grand_total: '50000',
        refunds: [{
          state: 'completed', amount: '50000',
          refund_items: [{ refund_amount: '50000', tax_amount: '0', order_items: { cancelled_at: new Date() } }],
        }],
      }),
    );
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(true);
    expect(findFirst.mock.calls[0][0].select.refunds.select.refund_items.select).toMatchObject({
      refund_amount: true, order_items: { select: { cancelled_at: true } },
    });
  });

  it('stays pending when the refund that would close the balance is not completed', async () => {
    const { service } = build(
      openOrder([{ state: 'succeeded', amount: '60.00', withheld_amount: '0' }], {
        grand_total: '100.00',
        refunds: [{ state: 'processing', amount: '40.00' }],
      }),
    );
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(true);
  });

  it('never marks a credit sale, a cancelled or refunded order, or a missing order', async () => {
    for (const order of [
      openOrder([], { payment_form: '2' }),
      openOrder([], { state: 'cancelled' }),
      openOrder([], { state: 'refunded' }),
      null,
    ]) {
      const { service } = build(order);
      await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(false);
    }
  });

  it('prints without the label when the payment read fails', async () => {
    const { service } = build(new Error('db down'));
    await expect(service.isOrderPaymentPending(STORE, ORDER)).resolves.toBe(false);
  });
});
