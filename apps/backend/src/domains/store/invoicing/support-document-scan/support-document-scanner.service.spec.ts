import { ErrorCodes } from '@common/errors';
import { AiExtractionService } from '@common/ai-ingest/extraction/ai-extraction.service';
import type { AiScanFile } from '@common/ai-scan-jobs/interfaces/ai-scan-job.interface';
import { SupportDocumentScannerService } from './support-document-scanner.service';

const PDF = Buffer.from('%PDF-1.7 cuenta de cobro');
const file: AiScanFile = {
  buffer: PDF,
  mimeType: 'application/pdf',
  originalName: 'cuenta.pdf',
  size: PDF.length,
};
const SUPER_ADMIN = {
  store_id: undefined,
  organization_id: 1,
  user_id: 1,
  is_super_admin: true,
} as any;

const ANSWER = {
  document_kind: 'collection_account',
  vendor: {
    document_type: 'NIT',
    document_number: '1.020.304.050',
    name: 'Juana Pérez',
    person_type: 'NATURAL',
    address: 'Calle 10 # 5-20',
    city_name: 'Bogotá',
    department_name: 'Cundinamarca',
  },
  document: { reference: 'CC-012', issue_date: '2026-12-01', currency: 'COP' },
  lines: [
    { description: 'Arreglo de fachada', quantity: 1, unit_price: '$ 800.000', tax_rate: 0 },
  ],
  account_code: '513595',
  total: 800000,
  uncertain: [],
};

function build(
  answer: unknown,
  opts: { suppliers?: unknown[]; previous?: unknown; buyerNit?: string } = {},
) {
  const aiEngine = {
    assertVisionModelLinked: jest.fn().mockResolvedValue(undefined),
    run: jest.fn().mockResolvedValue({
      success: true,
      content: typeof answer === 'string' ? answer : JSON.stringify(answer),
      finish_reason: 'stop',
    }),
  };
  const accounts = [
    { code: '513595', name: 'Otros servicios' },
    { code: '110505', name: 'Caja general' },
  ];
  const prisma = {
    chart_of_accounts: { findMany: jest.fn().mockResolvedValue(accounts) },
    suppliers: { findMany: jest.fn().mockResolvedValue(opts.suppliers ?? []) },
  };
  const db = {
    chart_of_accounts: { findMany: jest.fn().mockResolvedValue(accounts) },
    organizations: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ name: 'Vendix', legal_name: null, tax_id: opts.buyerNit ?? null }),
    },
    vendor_support_documents: {
      findFirst: jest.fn().mockResolvedValue(opts.previous ?? null),
    },
  };
  const service = new SupportDocumentScannerService(
    aiEngine as any,
    prisma as any,
    { withoutScope: () => db } as any,
    {
      getPlatformContext: jest
        .fn()
        .mockResolvedValue({ organization_id: 1, accounting_entity_id: 1 }),
      getPlatformOrganizationId: jest.fn().mockResolvedValue(1),
    } as any,
    new AiExtractionService(aiEngine as any),
    {
      prepareForAi: jest.fn().mockResolvedValue({
        source: 'pdf',
        pages: [{ page_number: 1, mode: 'text', text: 'CUENTA DE COBRO ' + 'x'.repeat(220) }],
        page_count: 1,
        unreadable_pages: [],
      }),
    } as any,
  );
  return { service, aiEngine, prisma, db };
}

const missingOf = (result: { missing: { field: string }[] }) =>
  result.missing.map(({ field }) => field);

describe('SupportDocumentScannerService', () => {
  it('propone el documento completo desde un PDF', async () => {
    const { service } = build(ANSWER);
    const result = await service.scan([file]);

    expect(result.readable).toBe(true);
    expect(result.vendor).toMatchObject({
      document_type: '31',
      document_number: '1020304050',
      name: 'Juana Pérez',
      person_type: 'NATURAL',
      municipality_code: '11001',
      existing_supplier: null,
    });
    expect(result.vendor.verification_digit).toMatch(/^\d$/);
    expect(result.document).toMatchObject({
      reference: 'CC-012',
      issue_date: '2026-12-01',
    });
    expect(result.account).toEqual({ code: '513595', name: 'Otros servicios' });
    expect(result.lines).toEqual([
      { description: 'Arreglo de fachada', quantity: 1, unit_price: 800000, tax_rate: 0 },
    ]);
    expect(result.missing).toEqual([]);
  });

  it('lee el texto pegado sin archivo', async () => {
    const { service, aiEngine } = build(ANSWER);
    const result = await service.scan([], { text: 'Juana Pérez, fachada, 800 mil' });
    expect(result.readable).toBe(true);
    expect(JSON.stringify(aiEngine.run.mock.calls[0])).toContain('fachada, 800 mil');
  });

  it('sin archivo ni texto lo dice', async () => {
    await expect(build(ANSWER).service.scan([], { text: '  ' })).rejects.toMatchObject({
      errorCode: ErrorCodes.SUPPORT_DOCUMENT_SCAN_NO_INPUT.code,
    });
  });

  it('dice solo lo que no trae el documento', async () => {
    const { service } = build({
      ...ANSWER,
      vendor: { name: 'Juana Pérez' },
      document: {},
      lines: [{ description: 'Arreglo', quantity: null, unit_price: null }],
      total: null,
      account_code: null,
    });
    const result = await service.scan([file]);
    expect(missingOf(result)).toEqual([
      'vendor_document_number',
      'vendor_address',
      'vendor_city',
      'issue_date',
      'line_unit_price',
    ]);
    expect(result.lines[0]).toMatchObject({ quantity: 1, unit_price: null });
  });

  it('una respuesta inservible no es un error: readable false con lo que falta', async () => {
    const result = await build('no veo nada').service.scan([file]);
    expect(result.readable).toBe(false);
    expect(missingOf(result)).toContain('lines');
    expect(result.warnings[0]).toContain('No pudimos entender');
  });

  it('una cédula no sirve para la DIAN: pide el NIT', async () => {
    const result = await build({
      ...ANSWER,
      vendor: { ...ANSWER.vendor, document_type: 'CC' },
    }).service.scan([file]);
    expect(result.vendor.document_type).toBeNull();
    expect(result.vendor.document_number).toBe('1020304050');
    expect(missingOf(result)).toEqual(['vendor_document_type']);
  });

  it('reconoce al proveedor de la tienda y no pide sus datos', async () => {
    const result = await build(
      { ...ANSWER, vendor: { document_type: 'NIT', document_number: '1020304050' } },
      { suppliers: [{ id: 7, name: 'Juana', tax_id: '1.020.304.050' }] },
    ).service.scan([file]);
    expect(result.vendor.existing_supplier).toEqual({ id: 7, name: 'Juana' });
    expect(result.missing).toEqual([]);
  });

  it('ignora una cuenta que no es de gasto o costo', async () => {
    const result = await build({ ...ANSWER, account_code: '110505' }).service.scan([file]);
    expect(result.account).toBeNull();
  });

  it('en moneda extranjera no propone el valor', async () => {
    const result = await build({
      ...ANSWER,
      document: { ...ANSWER.document, currency: 'USD' },
    }).service.scan([file]);
    expect(result.lines[0].unit_price).toBeNull();
    expect(result.warnings.join(' ')).toContain('USD');
  });

  describe('plataforma', () => {
    const platform = { context: 'platform' as const, job_context: SUPER_ADMIN };

    it('rechaza a quien no es superadministrador', async () => {
      await expect(
        build(ANSWER).service.scan([file], {
          context: 'platform',
          job_context: { ...SUPER_ADMIN, is_super_admin: false },
        }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.SUPPORT_DOCUMENT_SCAN_PLATFORM_FORBIDDEN.code,
      });
    });

    it('completa lo que falta con el último documento del proveedor', async () => {
      const { service, prisma } = build(
        {
          ...ANSWER,
          vendor: { document_type: 'NIT', document_number: '1020304050' },
          account_code: null,
        },
        {
          previous: {
            vendor_name: 'Juana Pérez',
            vendor_person_type: '2',
            vendor_address: 'Calle 10',
            vendor_city_code: '11001',
            vendor_email: null,
            account_code: '513595',
          },
        },
      );
      const result = await service.scan([file], platform);
      expect(result.vendor).toMatchObject({ name: 'Juana Pérez', municipality_code: '11001' });
      expect(result.account?.code).toBe('513595');
      expect(result.missing).toEqual([]);
      expect(prisma.suppliers.findMany).not.toHaveBeenCalled();
    });

    it('pide la cuenta contable y no toma a Vendix como proveedor', async () => {
      const result = await build(
        { ...ANSWER, account_code: null },
        { buyerNit: '1020304050' },
      ).service.scan([file], platform);
      expect(result.vendor.document_number).toBeNull();
      expect(missingOf(result)).toEqual(
        expect.arrayContaining(['vendor_document_number', 'account_code']),
      );
    });
  });
});
