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
  let documents: object[];
  let notes: object[];

  const service = new WithholdingTaxService(
    {
      purchase_orders: { findFirst: orderFind },
      late_withholdings: { findFirst: lateFind },
      invoices: { findMany: invoicesFind },
      accounts_payable: { findMany: payablesFind },
      products: { findMany: jest.fn().mockResolvedValue([]) },
    } as any,
    undefined as any,
    undefined as any,
    undefined as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    { resolvePracticed } as any,
    {} as any,
  );

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    documents = [];
    notes = [];
    orderFind.mockReset().mockResolvedValue({
      supplier_id: 5,
      subtotal_amount: dec(2_000_000),
      tax_amount: dec(380_000),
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
      has_adjustments: false,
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
      has_adjustments: false,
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
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'unknown' });
  });

  it('la retención tardía no se avisa: el pago la descuenta o ya se resolvió', async () => {
    documents = [{ id: 9, withholding_amount: dec(107_000) }];
    lateFind.mockResolvedValue({ id: 1 });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
  });

  it('si la tienda no retiene no avisa; una compra ajena es 404', async () => {
    resolvePracticed.mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null });
    await expect(service.getPurchaseNotice(3)).resolves.toMatchObject({ status: 'none' });
    orderFind.mockResolvedValue(null);
    await expect(service.getPurchaseNotice(3)).rejects.toMatchObject({ status: 404 });
  });
});
