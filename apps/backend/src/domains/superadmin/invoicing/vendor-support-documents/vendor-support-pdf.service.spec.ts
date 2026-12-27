import { Prisma } from '@prisma/client';

import { VendorSupportPdfService } from './vendor-support-pdf.service';

describe('VendorSupportPdfService (QUI-1377)', () => {
  const build = (transmission: unknown) => {
    const renderIssuedDocument = jest
      .fn()
      .mockResolvedValue(Buffer.from('%PDF'));
    const db = {
      vendor_support_documents: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          vendor_name: 'Ana Pérez',
          vendor_nit: '1020',
          vendor_document_type: '13',
          vendor_address: 'Calle 1',
          vendor_city_name: 'Medellín',
          vendor_country_code: 'CO',
          invoice_number: 'CC-1',
          issue_date: new Date('2026-06-01T00:00:00Z'),
          due_date: null,
          items: [{ description: 'Asesoría', quantity: 2, unit_price: 50000 }],
          tax_rate: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          subtotal: new Prisma.Decimal(100000),
          total: new Prisma.Decimal(100000),
          withholdings: [
            { name: 'Honorarios', concept_code: 'HON', amount: 10000 },
          ],
          withholding_amount: new Prisma.Decimal(10000),
          currency: 'COP',
        }),
      },
      fiscal_transmissions: {
        findFirst: jest.fn().mockResolvedValue(transmission),
        findMany: jest.fn(),
      },
    };
    const service = new VendorSupportPdfService(
      { withoutScope: () => db } as any,
      {
        requirePlatformContext: jest
          .fn()
          .mockResolvedValue({ organization_id: 1 }),
      } as any,
      { renderIssuedDocument } as any,
    );
    return { service, renderIssuedDocument, db };
  };

  it('arma el PDF del aceptado con el proveedor, el CUDS y la resolución firmada', async () => {
    const { service, renderIssuedDocument } = build({
      document_number: 'VEDS12',
      cuds: 'abc',
      xml_document:
        '<sts:InvoiceAuthorization>187600</sts:InvoiceAuthorization><cbc:IssueTime>10:20:30-05:00</cbc:IssueTime>',
    });
    const result = await service.render(7);
    expect(result.file_name).toBe('VEDS12.pdf');
    expect(renderIssuedDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_number: 'VEDS12',
        counterparty_title: 'DATOS DEL PROVEEDOR',
        document_key_label: 'CUDS',
        cufe: 'abc',
        customer_name: 'Ana Pérez',
        customer_document_type: 'CC',
        issue_date: '01/06/2026',
        issue_time: '10:20:30',
        resolution_number: '187600',
        withholding_amount: 10000,
        total_amount: 100000,
      }),
    );
  });

  it.each([
    ['test', /prueba/],
    ['production', /validado por la DIAN/],
  ])('la leyenda dice la verdad en %s', async (environment, legend) => {
    const { service, renderIssuedDocument } = build({
      document_number: 'VEDS12',
      provider_response: { environment },
    });
    await service.render(7);
    expect(renderIssuedDocument.mock.calls[0][0].validity_legend).toMatch(
      legend,
    );
  });

  it('sin aceptación de la DIAN no hay PDF', async () => {
    const { service } = build(null);
    await expect(service.render(7)).rejects.toThrow(/cuando la DIAN acepta/);
  });

  it('QUI-1381: la nota de ajuste sale con su original, su motivo y sus valores', async () => {
    const { service, renderIssuedDocument, db } = build(null);
    db.fiscal_transmissions.findMany.mockResolvedValue([
      {
        id: 91,
        source_type: 'vendor_support_adjustment',
        source_id: 7,
        document_number: 'NASV1',
        cuds: 'CUDS-NOTA',
        transmission_status: 'accepted',
        provider_response: { environment: 'production' },
        evidences: [
          {
            id: 1,
            metadata: {
              kind: 'vendor_support_adjustment',
              subtotal: '1000.00',
              tax_amount: '190.00',
              withholding_amount: '100.00',
              total: '1190.00',
              withholdings: [{ name: 'Honorarios', concept_code: 'HON', amount: 100 }],
              provider_data: {
                issue_date: '2026-06-10',
                issue_time: '10:20:30-05:00',
                original_invoice_number: 'DS100',
                original_invoice_issue_date: '2026-06-01',
                original_invoice_cufe: 'CUDS-ORIGINAL',
                notes: 'Rebaja o descuento: acordado',
                items: [
                  { description: 'Asesoría', quantity: '1', unit_price: '1000.00', tax_amount: '190.00', total_amount: '1190.00' },
                ],
                taxes: [
                  { tax_name: 'IVA', tax_rate: '19.00', taxable_amount: '1000.00', tax_amount: '190.00' },
                ],
              },
            },
          },
        ],
      },
    ]);
    const { file_name } = await service.renderAdjustment(7, 91);
    expect(file_name).toBe('NASV1.pdf');
    const data = renderIssuedDocument.mock.calls[0][0];
    expect(data).toMatchObject({
      document_title: 'NOTA DE AJUSTE AL DOCUMENTO SOPORTE',
      invoice_number: 'NASV1',
      issue_date: '10/06/2026',
      customer_name: 'Ana Pérez',
      total_amount: 1190,
      withholding_amount: 100,
      cufe: 'CUDS-NOTA',
    });
    expect(data.notes).toMatch(/DS100 del 01\/06\/2026/);
    expect(data.notes).toMatch(/Rebaja o descuento: acordado/);
  });
});
