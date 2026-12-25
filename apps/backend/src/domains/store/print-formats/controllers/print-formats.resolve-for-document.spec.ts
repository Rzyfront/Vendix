import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { PrintFormatsController } from './print-formats.controller';
import {
  ResolveDocumentTypeEnum,
  ResolvePrintDocumentDto,
} from '../dto/print-resolve.dto';

/**
 * QUI-1324 c3 — `POST /store/print-formats/resolve-for-document`.
 *
 * Como cajero en el POS, quiero que «Imprimir ticket» de una cuenta sin pagar
 * salga rotulado «Pre-cuenta», sin que la impresión masiva ni la
 * auto-impresión paguen la consulta del pago, y sin rotular nunca una factura
 * electrónica.
 *
 * Pasos en pantalla: con una orden abierta pulsa «Imprimir ticket» (sale
 * «Pre-cuenta»); imprime en lote varias órdenes (salen sin rótulo); imprime la
 * FE de una venta facturada (sale la FE, sin rótulo).
 */
describe('PrintFormatsController.resolveForDocument — payment_pending (QUI-1324)', () => {
  const STORE = 3;
  const ORG = 7;

  function build(target: { formatType: string; documentId: number; reason: string; requiresInvoiceEmission: boolean; paymentPending?: boolean }) {
    const fiscalGate = { resolvePosPrintTarget: jest.fn().mockResolvedValue(target) };
    const controller = new PrintFormatsController(
      {} as any,
      {} as any,
      new ResponseService(),
      {} as any,
      fiscalGate as any,
    );
    return { controller, fiscalGate };
  }

  const ticketTarget = {
    formatType: 'pos_sale_ticket',
    documentId: 4312,
    reason: 'no_fiscal_activation',
    requiresInvoiceEmission: false,
  };

  const dto = (extra: Partial<ResolvePrintDocumentDto>): ResolvePrintDocumentDto =>
    Object.assign(new ResolvePrintDocumentDto(), {
      document_type: ResolveDocumentTypeEnum.POS_ORDER,
      document_id: 4312,
      ...extra,
    });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE, organization_id: ORG } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('without include_payment_status never reads the payment (bulk print, auto-print)', async () => {
    const { controller, fiscalGate } = build(ticketTarget);

    const res: any = await controller.resolveForDocument(dto({}));

    expect(fiscalGate.resolvePosPrintTarget).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 4312, includePaymentStatus: false }),
    );
    expect(res.data).toEqual(
      expect.objectContaining({ format_type: 'pos_sale_ticket', document_id: 4312, payment_pending: false }),
    );
  });

  it('with include_payment_status reads the payment of the POS ticket', async () => {
    const { controller, fiscalGate } = build({ ...ticketTarget, paymentPending: true });

    const res: any = await controller.resolveForDocument(dto({ include_payment_status: true }));

    expect(fiscalGate.resolvePosPrintTarget).toHaveBeenCalledWith({
      storeId: STORE,
      organizationId: ORG,
      orderId: 4312,
      includePaymentStatus: true,
    });
    expect(res.data.payment_pending).toBe(true);
  });

  it('with include_payment_status an electronic invoice (pos_invoice) is never payment_pending', async () => {
    const { controller, fiscalGate } = build({
      formatType: 'pos_electronic_invoice',
      documentId: 90,
      reason: 'electronic_invoice_already_issued',
      requiresInvoiceEmission: false,
    });

    const res: any = await controller.resolveForDocument(
      dto({ document_type: ResolveDocumentTypeEnum.POS_INVOICE, document_id: 90, include_payment_status: true }),
    );

    expect(fiscalGate.resolvePosPrintTarget).toHaveBeenCalledWith({
      storeId: STORE,
      organizationId: ORG,
      invoiceId: 90,
    });
    expect(res.data).toEqual(
      expect.objectContaining({ format_type: 'pos_electronic_invoice', payment_pending: false }),
    );
  });

  it('with include_payment_status an order already invoiced resolves to the FE and is never payment_pending', async () => {
    const { controller } = build({
      formatType: 'pos_electronic_invoice',
      documentId: 90,
      reason: 'electronic_invoice_already_issued',
      requiresInvoiceEmission: false,
    });

    const res: any = await controller.resolveForDocument(dto({ include_payment_status: true }));

    expect(res.data.payment_pending).toBe(false);
  });
});
