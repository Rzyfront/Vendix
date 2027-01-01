import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { InvoiceFlowService } from './invoice-flow.service';

/**
 * R9 · DT-76 — al aceptar un documento soporte sin la UVT del año, la
 * retención practicada no se pierde en silencio: su compra queda con una
 * retención tardía pendiente.
 */
describe('InvoiceFlowService — retención pendiente por falta de UVT (R9)', () => {
  const build = (resolvePracticed: jest.Mock) => {
    const withholdingFlow = {
      resolvePracticed,
      persistWithholdingLines: jest.fn(),
    };
    const lateWithholding = { registerPending: jest.fn().mockResolvedValue(undefined) };
    const service = new InvoiceFlowService(
      {
        products: {
          findMany: jest.fn().mockResolvedValue([{ id: 9, product_type: 'service' }]),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      withholdingFlow as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      lateWithholding as never,
    );
    return { service: service as any, withholdingFlow, lateWithholding };
  };

  afterEach(() => jest.useRealTimers());

  const invoice = {
    id: 55,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 3,
    supplier_id: 7,
    purchase_order_id: 100,
    subtotal_amount: '1000000.00',
    tax_amount: '190000.00',
  };

  it('documento soporte sin UVT → la compra queda con la retención pendiente', async () => {
    // 31-dic-2026, 7:30 p. m. en Colombia: en UTC ya es 2027, pero el año es el de Colombia.
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T00:30:00Z'));
    const { service, lateWithholding, withholdingFlow } = build(
      jest
        .fn()
        .mockRejectedValue(
          new VendixHttpException(ErrorCodes.WHT_UVT_NOT_FOUND, 'sin UVT'),
        ),
    );

    const batches = await service.resolveWithholdingBatches(invoice, true);
    const persisted = await service.persistWithholdingBatches(invoice, batches);

    expect(persisted).toEqual([]);
    expect(withholdingFlow.persistWithholdingLines).not.toHaveBeenCalled();
    expect(lateWithholding.registerPending).toHaveBeenCalledWith({
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 3,
      purchase_order_id: 100,
      supplier_id: 7,
      invoice_id: 55,
      year: 2026,
      base_amount: 1_000_000,
      iva_amount: 190_000,
    });
  });

  it('una nota de ajuste no se envía si no se pudo leer lo retenido en la compra', async () => {
    const { service } = build(jest.fn());
    service.prisma.invoices = { findFirst: jest.fn().mockResolvedValue({}) };
    service.prisma.withholding_calculations = {
      findMany: jest.fn().mockRejectedValue(new Error('connection reset')),
    };
    await expect(
      service.resolveWithholdingBatches(
        { ...invoice, invoice_type: 'support_adjustment_note', related_invoice_id: 9 },
        true,
      ),
    ).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001' });
  });

  it('un documento soporte sigue su curso si falla el cálculo automático', async () => {
    const { service } = build(jest.fn().mockRejectedValue(new Error('connection reset')));
    await expect(service.resolveWithholdingBatches(invoice, true)).resolves.toEqual([]);
  });

  it('QUI-1207: un documento de 2025 se calcula y se guarda con el año 2025', async () => {
    const lines = [{ concept_id: 1, amount: 25_000 }];
    const { service, withholdingFlow } = build(
      jest.fn().mockResolvedValue({
        lines,
        uvt_value_used: 49799,
        counterparty_type: null,
      }),
    );
    const viejo = { ...invoice, issue_date: new Date('2025-12-31T00:00:00Z') };

    const batches = await service.resolveWithholdingBatches(viejo, true);
    await service.persistWithholdingBatches(viejo, batches);

    expect(withholdingFlow.resolvePracticed).toHaveBeenCalledWith(
      expect.objectContaining({ year: 2025 }),
    );
    expect(withholdingFlow.persistWithholdingLines).toHaveBeenCalledWith(
      expect.objectContaining({ year: 2025, uvt_value_used: 49799 }),
    );
  });

  it('QUI-1208: el documento soporte dice si cada línea es un bien o un servicio', async () => {
    const { service, withholdingFlow } = build(
      jest.fn().mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
    );
    await service.resolveWithholdingBatches(
      {
        ...invoice,
        invoice_items: [
          { product_id: 9, total_amount: '1190.00', tax_amount: '190.00' },
          { product_id: null, total_amount: '500.00', tax_amount: '0' },
        ],
      },
      true,
    );
    expect(withholdingFlow.resolvePracticed.mock.calls[0][0].items).toEqual([
      { product_type: 'service', base: 1000, ivaAmount: 190 },
      { product_type: null, base: 500, ivaAmount: 0 },
    ]);
  });

  it('otro error de retención sigue degradando a vacío sin pendiente', async () => {
    const { service, lateWithholding } = build(
      jest.fn().mockRejectedValue(new Error('boom')),
    );

    const batches = await service.resolveWithholdingBatches(invoice, true);
    await service.persistWithholdingBatches(invoice, batches);

    expect(batches).toEqual([]);
    expect(lateWithholding.registerPending).not.toHaveBeenCalled();
  });

  it('documento soporte sin compra: no hay pago al que engancharla', async () => {
    const { service, lateWithholding } = build(
      jest
        .fn()
        .mockRejectedValue(
          new VendixHttpException(ErrorCodes.WHT_UVT_NOT_FOUND, 'sin UVT'),
        ),
    );
    const sinCompra = { ...invoice, purchase_order_id: null };

    const batches = await service.resolveWithholdingBatches(sinCompra, true);
    await service.persistWithholdingBatches(sinCompra, batches);

    expect(lateWithholding.registerPending).not.toHaveBeenCalled();
  });
});
