import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { WithholdingTaxService } from './withholding-tax.service';

/** QUI-1422 — qué avisa «Pagar» sobre la retención de una compra. */
describe('WithholdingTaxService.getPurchaseNotice', () => {
  const dec = (value: number) => new Prisma.Decimal(value);
  const resolvePracticed = jest.fn();
  const orderFind = jest.fn();
  const lateFind = jest.fn();
  const invoicesFind = jest.fn();
  const payablesFind = jest.fn();
  const documentFind = jest.fn();
  const lateList = jest.fn();
  const paymentDeductions = jest.fn();
  const writtenOff = jest.fn();
  const pendingSettlement = jest.fn();
  let documents: object[];
  let notes: object[];

  const service = new WithholdingTaxService(
    {
      purchase_orders: { findFirst: orderFind },
      withoutScope: () => ({
        purchase_orders: { findFirst: orderFind },
        accounts_payable: { aggregate: writtenOff },
        accounting_entry_failures: { findFirst: pendingSettlement },
      }),
      late_withholdings: { findFirst: lateFind },
      invoices: { findMany: invoicesFind, findFirst: documentFind },
      accounts_payable: { findMany: payablesFind },
      products: { findMany: jest.fn().mockResolvedValue([]) },
    } as any,
    undefined as any,
    undefined as any,
    undefined as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    { resolvePracticed } as any,
    {} as any,
    { list: lateList, paymentDeductions } as any,
  );

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    documents = [];
    notes = [];
    paymentDeductions.mockReset().mockResolvedValue([]);
    pendingSettlement.mockReset().mockResolvedValue(null);
    writtenOff.mockReset().mockResolvedValue({ _sum: { balance: null } });
    orderFind.mockReset().mockResolvedValue({
      supplier_id: 5,
      subtotal_amount: dec(2_000_000),
      tax_amount: dec(380_000),
      total_amount: dec(2_380_000),
      payments: [],
      purchase_order_items: [
        { product_id: 7, unit_cost: dec(1_000_000), quantity_ordered: 2, tax_amount: dec(380_000) },
      ],
    });
    lateFind.mockReset().mockResolvedValue(null);
    payablesFind.mockReset().mockResolvedValue([{ source_id: 9, paid_amount: dec(0) }]);
    invoicesFind
      .mockReset()
      .mockImplementation(async ({ where }: any) =>
        where.invoice_type === 'support_document' ? documents : notes,
      );
    resolvePracticed.mockReset().mockResolvedValue({
      lines: [{ amount: 50_000 }, { amount: 57_000 }],
      uvt_value_used: 0,
      counterparty_type: null,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('sin documento soporte aceptado: la estimación, con los valores de la orden', async () => {
    await expect(service.getPurchaseNotice(3)).resolves.toEqual({
      status: 'estimated',
      amount: 107_000,
      paid_on_document: 0,
      paid_on_order: 0,
      purchase_balance: 2_380_000,
      has_adjustments: false,
      only_withholding_left: false,
      payment_deductions: [],
    });
    expect(resolvePracticed).toHaveBeenCalledWith(
      expect.objectContaining({
        supplier_id: 5,
        base: 2_000_000,
        ivaAmount: 380_000,
        items: [{ product_type: null, base: 2_000_000, ivaAmount: 380_000 }],
      }),
    );
    // Un borrador, un rechazado o uno anulado no practican nada.
    expect(invoicesFind.mock.calls[0][0].where).toEqual({
      purchase_order_id: 3,
      invoice_type: 'support_document',
      status: 'accepted',
    });
  });

  it('con documento aceptado: lo guardado, sin volver a estimar', async () => {
    documents = [{ id: 9, withholding_amount: dec(106_500) }];
    payablesFind.mockResolvedValue([{ source_id: 9, paid_amount: dec(300_000) }]);
    await expect(service.getPurchaseNotice(3)).resolves.toEqual({
      status: 'practiced',
      amount: 106_500,
      paid_on_document: 300_000,
      paid_on_order: 0,
      purchase_balance: 2_380_000,
      has_adjustments: false,
      only_withholding_left: false,
      payment_deductions: [],
    });
    expect(resolvePracticed).not.toHaveBeenCalled();
  });

  it('las notas de ajuste restan lo que devolvieron', async () => {
    documents = [{ id: 9, withholding_amount: dec(107_000) }];
    notes = [{ withholding_amount: dec(7_000) }];
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'practiced',
      amount: 100_000,
      has_adjustments: true,
    });
    notes = [{ withholding_amount: dec(107_000) }];
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
  });

  it('aceptado con sus efectos pendientes: no afirma ningún valor', async () => {
    documents = [{ id: 9, withholding_amount: dec(0) }];
    payablesFind.mockResolvedValue([]);
    pendingSettlement.mockResolvedValue({ id: 31 });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'unknown' });
    expect(pendingSettlement.mock.calls[0][0].where).toEqual({
      organization_id: 1,
      source_type: 'support_document_settlement',
      source_id: { in: [9] },
      resolved_at: null,
    });
  });

  it('QUI-1421: ya descontada del saldo de la compra, no la avisa otra vez', async () => {
    documents = [{ id: 9, withholding_amount: dec(107_000) }];
    payablesFind.mockResolvedValue([]);
    const order = await orderFind();
    orderFind.mockResolvedValue({ ...order, payments: [{ amount: dec(107_000) }] });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'none',
      amount: 0,
      purchase_balance: 2_273_000,
    });
    expect(resolvePracticed).not.toHaveBeenCalled();
  });

  it('con dos documentos soporte suma lo guardado y lo pagado en cada uno', async () => {
    documents = [
      { id: 9, withholding_amount: dec(57_000) },
      { id: 10, withholding_amount: dec(50_000) },
    ];
    payablesFind.mockResolvedValue([
      { source_id: 9, paid_amount: dec(100_000) },
      { source_id: 10, paid_amount: dec(200_000) },
    ]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'practiced',
      amount: 107_000,
      paid_on_document: 300_000,
    });
    // Uno anterior con su cuenta y otro ya descontado de la compra: avisa solo el primero.
    payablesFind.mockResolvedValue([{ source_id: 9, paid_amount: dec(0) }]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'practiced',
      amount: 57_000,
    });
    // Falta aplicar los efectos de uno: el total todavía no es definitivo.
    pendingSettlement.mockResolvedValue({ id: 31 });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'unknown' });
  });

  it('estimada: dice si lo que queda de la compra es solo la retención', async () => {
    const order = await orderFind();
    const paid = (...amounts: number[]) =>
      orderFind.mockResolvedValue({
        ...order,
        payments: amounts.map((amount) => ({ amount: dec(amount) })),
      });
    paid(1_000_000, 1_273_000);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'estimated',
      only_withholding_left: true,
    });
    paid(1_000_000, 1_272_999);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'estimated',
      only_withholding_left: false,
    });
  });

  it('con una parte castigada, el saldo de la compra no la cuenta', async () => {
    documents = [{ id: 9, withholding_amount: dec(107_000) }];
    writtenOff.mockResolvedValue({ _sum: { balance: dec(1_000_000) } });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'practiced',
      amount: 107_000,
      purchase_balance: 1_380_000,
    });
    expect(writtenOff.mock.calls[0][0].where).toEqual({
      source_type: 'purchase_order',
      source_id: 3,
      status: 'written_off',
    });
  });

  it('trae lo que el pago descuenta solo, con las aplazadas de otras compras', async () => {
    const payment_deductions = [
      { amount: 50_000, own: false },
      { amount: 107_000, own: true },
    ];
    paymentDeductions.mockResolvedValue(payment_deductions);
    // Estimada, practicada y tardía: en las tres sale menos dinero del registrado.
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'estimated',
      payment_deductions,
    });
    documents = [{ id: 9, withholding_amount: dec(107_000) }];
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'practiced',
      payment_deductions,
    });
    lateFind.mockResolvedValue({ status: 'pending' });
    lateList.mockResolvedValue([{ status: 'pending', estimated_amount: 107_000 }]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'late',
      payment_deductions,
    });
    // Sin retención propia el pago también las descuenta: la pantalla lo avisa.
    lateList.mockResolvedValue([{ status: 'pending', estimated_amount: 0 }]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'none',
      payment_deductions,
    });
    expect(paymentDeductions).toHaveBeenCalledWith({
      organization_id: 1,
      purchase_order_id: 3,
      supplier_id: 5,
    });
  });

  it('tardía pendiente: avisa lo que descontará el pago', async () => {
    documents = [{ id: 9, withholding_amount: dec(0) }];
    lateFind.mockResolvedValue({ status: 'pending' });
    const pending = (estimated_amount: number | null) =>
      lateList.mockResolvedValue([{ status: 'pending', estimated_amount }]);
    pending(107_000);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'late',
      amount: 107_000,
    });
    expect(lateList).toHaveBeenCalledWith({ purchase_order_id: 3 });
    // Falta la UVT: hay retención, pero todavía sin valor.
    pending(null);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'late', amount: 0 });
    // Ya con la UVT, la compra no genera retención.
    pending(0);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
    lateList.mockResolvedValue([]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'unknown' });
  });

  it.each(['applied', 'deferred', 'absorbed', 'not_applicable'])(
    'tardía «%s»: ya se resolvió, no avisa',
    async (status) => {
      lateList.mockClear();
      documents = [{ id: 9, withholding_amount: dec(107_000) }];
      lateFind.mockResolvedValue({ status });
      await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
      expect(lateList).not.toHaveBeenCalled();
    },
  );

  it('tardía y pagada en el documento soporte: lo dice, con o sin retención pendiente', async () => {
    documents = [{ id: 9, withholding_amount: dec(0) }];
    payablesFind.mockResolvedValue([{ source_id: 9, paid_amount: dec(2_380_000) }]);
    lateFind.mockResolvedValue({ status: 'pending' });
    lateList.mockResolvedValue([{ status: 'pending', estimated_amount: 107_000 }]);
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'late',
      amount: 107_000,
      paid_on_document: 2_380_000,
    });
    lateFind.mockResolvedValue({ status: 'absorbed' });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({
      status: 'paid_on_document',
      amount: 2_380_000,
    });
  });

  it('cuenta del documento soporte con tardía pendiente: su pago no la descuenta', async () => {
    documentFind.mockResolvedValue({ purchase_order_id: 3 });
    orderFind.mockResolvedValue({ payments: [] });
    lateFind.mockResolvedValue({ status: 'pending' });
    lateList.mockResolvedValue([{ status: 'pending', estimated_amount: 107_000 }]);
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({
      status: 'late',
      amount: 107_000,
      paid_on_order: 0,
    });
    orderFind.mockResolvedValue({ payments: [{ amount: dec(50_000) }] });
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({
      status: 'late',
      paid_on_order: 50_000,
    });
    // Ya descontada en la orden: queda avisar lo pagado allá.
    lateFind.mockResolvedValue({ status: 'applied' });
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({
      status: 'paid_on_order',
      amount: 50_000,
    });
  });

  it('lee las compras de la tienda y de la bodega central, nunca las de otra tienda', async () => {
    await service.getPurchaseNotice(3);
    expect(orderFind.mock.calls[0][0].where).toEqual({
      id: 3,
      organization_id: 1,
      location: { OR: [{ store_id: 2 }, { store_id: null }] },
    });
  });

  it('cuenta del documento soporte: avisa lo ya pagado en la orden', async () => {
    documentFind.mockResolvedValue({ purchase_order_id: 3 });
    orderFind.mockResolvedValue({ payments: [] });
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({ status: 'none' });
    orderFind.mockResolvedValue({ payments: [{ amount: dec(2_000_000) }, { amount: dec(273_000) }] });
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({
      status: 'paid_on_order',
      amount: 2_273_000,
    });
    // Documento sin compra: nada que comparar. Documento ajeno: no se afirma nada.
    documentFind.mockResolvedValue({ purchase_order_id: null });
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({ status: 'none' });
    documentFind.mockResolvedValue(null);
    await expect(service.getSupportDocumentNotice(9)).resolves.toMatchObject({ status: 'unknown' });
  });

  it('si la tienda no retiene no avisa; una compra ajena es 404', async () => {
    resolvePracticed.mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
    orderFind.mockResolvedValue(null);
    await expect(service.getPurchaseNotice(3)).rejects.toMatchObject({ status: 404 });
  });
});
