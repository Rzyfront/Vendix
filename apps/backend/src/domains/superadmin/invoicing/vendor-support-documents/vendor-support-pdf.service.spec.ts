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
    return { service, renderIssuedDocument };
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
});
