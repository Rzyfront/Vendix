import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';
import { InvoicingService } from './invoicing.service';

/**
 * QUI-1114 — correcting a DIAN-rejected invoice before resending it with the
 * same number (Rafael, option A): acquirer, codes and descriptions; nothing
 * that changes the amount charged.
 */
describe('InvoicingService — corrección de factura rechazada (QUI-1114)', () => {
  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const baseInvoice = (): any => ({
    id: 10,
    status: 'rejected',
    invoice_type: 'sales_invoice',
    financial_account_id: null,
    contract_id: null,
    accounting_entity_id: 3,
    issue_date: new Date('2026-12-01T00:00:00Z'),
    customer_id: null,
    customer_name: 'Ferretería El Tornillo',
    customer_tax_id: '900123456',
    customer_document_type: '31',
    customer_verification_digit: '8',
    total_amount: 119000,
    invoice_items: [
      { id: 501, description: 'Tornilo', unit_code: 'EA', quantity: 1 },
      { id: 502, description: 'Cable', unit_code: 'EA', quantity: 3 },
    ],
    invoice_taxes: [],
  });

  const createService = (invoice: any = baseInvoice()) => {
    const prisma: any = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      invoice_items: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction = jest.fn((cb: (tx: any) => unknown) => cb(prisma));
    const service = new InvoicingService(
      prisma,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(requestContext, fn);

  it('corrige descripción y código de unidad de las líneas sin tocar importes', async () => {
    const { service, prisma } = createService();

    await run(() =>
      service.correctRejected(10, {
        items: [
          { id: 501, description: 'Tornillo 1/4"' },
          { id: 502, unit_code: ' mtr ' },
        ],
      }),
    );

    expect(prisma.invoices.updateMany).toHaveBeenCalledWith({
      where: { id: 10, status: 'rejected' },
      data: { updated_at: expect.any(Date) },
    });
    expect(prisma.invoice_items.updateMany).toHaveBeenCalledWith({
      where: { id: 501, invoice_id: 10 },
      data: { description: 'Tornillo 1/4"' },
    });
    expect(prisma.invoice_items.updateMany).toHaveBeenCalledWith({
      where: { id: 502, invoice_id: 10 },
      data: { unit_code: 'MTR' },
    });
    for (const [args] of prisma.invoice_items.updateMany.mock.calls) {
      for (const key of [
        'quantity',
        'unit_price',
        'discount_amount',
        'tax_amount',
        'total_amount',
      ]) {
        expect(args.data).not.toHaveProperty(key);
      }
    }
    // The generic update path (amounts) is never used.
    expect(prisma.invoices.update).not.toHaveBeenCalled();
  });

  it('corrige los datos del adquiriente de una factura sin cliente vinculado, separando NIT y DV', async () => {
    const { service, prisma } = createService();

    await run(() =>
      service.correctRejected(10, {
        customer_name: 'Ferretería El Tornillo S.A.S.',
        customer_tax_id: '900123456-8',
        customer_email: 'facturas@eltornillo.co',
      }),
    );

    expect(prisma.invoices.updateMany).toHaveBeenCalledWith({
      where: { id: 10, status: 'rejected' },
      data: expect.objectContaining({
        customer_name: 'Ferretería El Tornillo S.A.S.',
        customer_tax_id: '900123456',
        customer_verification_digit: '8',
        customer_email: 'facturas@eltornillo.co',
      }),
    });
  });

  it('con cliente vinculado no escribe el snapshot: indica corregir la ficha del cliente', async () => {
    const { service, prisma } = createService({
      ...baseInvoice(),
      customer_id: 217,
    });

    await expect(
      run(() => service.correctRejected(10, { customer_tax_id: '123' })),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
      message: expect.stringContaining('corrígelos en Clientes'),
    });
    expect(prisma.invoices.updateMany).not.toHaveBeenCalled();
  });

  it('no convierte una factura de Consumidor final en nominativa', async () => {
    const { service, prisma } = createService({
      ...baseInvoice(),
      customer_name: 'Consumidor Final',
      customer_tax_id: '222222222222',
      customer_document_type: '13',
      customer_verification_digit: null,
    });

    await expect(
      run(() =>
        service.correctRejected(10, {
          customer_tax_id: '1020304050',
          customer_document_type: '13',
        }),
      ),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
      message: expect.stringContaining('Anula la factura'),
    });
    expect(prisma.invoices.updateMany).not.toHaveBeenCalled();
  });

  it('rechaza líneas que no pertenecen a la factura', async () => {
    const { service, prisma } = createService();

    await expect(
      run(() =>
        service.correctRejected(10, {
          items: [{ id: 999, description: 'Otra cosa' }],
        }),
      ),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('solo aplica a facturas rechazadas', async () => {
    const { service, prisma } = createService({
      ...baseInvoice(),
      status: 'accepted',
    });

    await expect(
      run(() =>
        service.correctRejected(10, {
          items: [{ id: 501, description: 'Tornillo' }],
        }),
      ),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('si la factura cambió de estado en paralelo no corrige nada', async () => {
    const { service, prisma } = createService();
    prisma.invoices.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      run(() =>
        service.correctRejected(10, {
          items: [{ id: 501, description: 'Tornillo' }],
        }),
      ),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
    });
    expect(prisma.invoice_items.updateMany).not.toHaveBeenCalled();
  });

  it('la edición genérica de una rechazada explica qué se corrige y cuándo anular', async () => {
    const { service } = createService();

    await expect(
      run(() => service.update(10, { notes: 'x' } as any)),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_REJECTED_CORRECTION_001.code,
      message: expect.stringContaining('anula la factura y vuelve a facturar'),
    });
  });

  it('la edición genérica de una aceptada conserva su error de siempre', async () => {
    const { service } = createService({ ...baseInvoice(), status: 'accepted' });

    await expect(
      run(() => service.update(10, { notes: 'x' } as any)),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.INVOICING_STATUS_002.code,
    });
  });
});
