import { ErrorCodes } from '@common/errors';
import { AiExtractionService } from '@common/ai-ingest/extraction/ai-extraction.service';
import { computeNitDv } from '@common/utils/nit.util';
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
    // La IA no lee el código postal, y la DIAN lo exige (DSAJ08a).
    expect(missingOf(result)).toEqual(['vendor_postal_code']);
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
      'vendor_postal_code',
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
    expect(missingOf(result)).toEqual(['vendor_document_type', 'vendor_postal_code']);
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

  describe('precios con decimales', () => {
    const priceOf = async (unit_price: unknown, total: unknown = null) => {
      const { lines, warnings } = await build({
        ...ANSWER,
        lines: [{ description: 'Fachada', quantity: 1, unit_price, tax_rate: 0 }],
        total,
      }).service.scan([file]);
      return { price: lines[0].unit_price, warnings: warnings.join(' ') };
    };

    it.each([
      ['$ 84.033,61', 84034],
      ['84,033.61', 84034],
      ['84033.61', 84034],
      [84033.61, 84034],
      [84033.613445, 84034],
      ['$ 1.200.000,50', 1200001],
      ['950,40', 950],
      // Un «24.995» que la IA leyó como decimal.
      [24.995, 24995],
    ])('%p se propone como %p y se avisa', async (read, expected) => {
      const { price, warnings } = await priceOf(read, read);
      expect(price).toBe(expected);
      expect(warnings).toContain('Ajustamos un precio a pesos sin centavos');
      expect(warnings).not.toContain('no coincide');
    });

    it.each([
      ['$ 800.000', 800000],
      ['1.200.000,00', 1200000],
      ['24,990', 24990],
      [84033, 84033],
    ])('%p ya está en pesos: %p sin aviso', async (read, expected) => {
      expect(await priceOf(read, read)).toEqual({ price: expected, warnings: '' });
    });
  });

  describe('un precio menor de 1.000 con decimales: lo decide el total', () => {
    const read = async (lines: unknown[], total: unknown) =>
      build({ ...ANSWER, lines, total }).service.scan([file]);
    const line = (unit_price: unknown, quantity: unknown = 1, tax_rate = 0) => ({
      description: 'Fotocopias',
      quantity,
      unit_price,
      tax_rate,
    });

    it.each([
      [950.5, 10, 0, 9505, 951],
      [950.5, 1, 0, 950500, 950500],
      [24.99, 2, 19, 59476, 24990],
      [84.033613, 1000, 19, 100000, 84],
    ])('%p × %p con IVA %p y total %p → %p', async (price, qty, rate, total, expected) => {
      const result = await read([line(price, qty, rate)], total);
      expect(result.lines[0].unit_price).toBe(expected);
      expect(result.warnings.join(' ')).toContain('Ajustamos un precio');
      expect(missingOf(result)).not.toContain('line_unit_price');
    });

    it.each([
      ['sin total', 950.5, null],
      ['con un total igual de dudoso', 950.5, 950.5],
      ['con un total que no cuadra con ninguna', 950.5, 40000],
    ])('%s lo deja vacío y lo pide', async (_case, price, total) => {
      const result = await read([line(price)], total);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0].unit_price).toBeNull();
      expect(missingOf(result)).toContain('line_unit_price');
      expect(result.warnings).toEqual([
        expect.stringContaining('No quedó claro si estos valores van en miles: 950,5'),
      ]);
    });
  });

  it.each([
    ['0,315', 0.315],
    ['1,500', 1.5],
    ['2,500 kg', 2.5],
    ['0.315 KGM', 0.315],
    ['3 m2', 3],
    ['1.500', 1500],
    ['1.500,5', 1500.5],
    ['1,234,567', 1234567],
    [0.315, 0.315],
    ['', 1],
  ])('cantidad %p → %p', async (quantity, expected) => {
    const result = await build({
      ...ANSWER,
      lines: [{ description: 'Café', quantity, unit_price: 20000, tax_rate: 0 }],
      total: null,
    }).service.scan([file]);
    expect(result.lines[0].quantity).toBe(expected);
  });

  it.each([
    ['CC', '1020304050', '1020304050-', true],
    ['CC', '1020304050', '1020304050', true],
    ['CC', '79123456', '79.123.456-', true],
    // Sin guion podría ser la cédula de otra persona.
    ['CC', '79123456', '79123456', false],
    ['NIT', '79123456', '79123456', true],
  ])('%s %s frente a la ficha «%s» con dígito: %p', async (type, number, stored, matches) => {
    const result = await build(
      { ...ANSWER, vendor: { ...ANSWER.vendor, document_type: type, document_number: number } },
      { suppliers: [{ id: 7, name: 'Juana', tax_id: `${stored}${computeNitDv(number)}` }] },
    ).service.scan([file]);
    expect(!!result.vendor.existing_supplier).toBe(matches);
  });

  it('a crédito sin vencimiento lo pide', async () => {
    const result = await build({
      ...ANSWER,
      document: { ...ANSWER.document, payment_form: 'credit' },
    }).service.scan([file]);
    expect(missingOf(result)).toContain('due_date');
  });

  it('busca también entre los proveedores inactivos', async () => {
    const { service, prisma } = build(ANSWER);
    await service.scan([file]);
    expect(prisma.suppliers.findMany.mock.calls[0][0].where.state).toEqual({
      not: 'archived',
    });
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
            vendor_postal_code: '110111',
            vendor_email: null,
            account_code: '513595',
          },
        },
      );
      const result = await service.scan([file], platform);
      expect(result.vendor).toMatchObject({ name: 'Juana Pérez', municipality_code: '11001', postal_code: '110111' });
      expect(result.account?.code).toBe('513595');
      expect(result.missing).toEqual([]);
      expect(prisma.suppliers.findMany).not.toHaveBeenCalled();
    });

    it('con varias tarifas carga solo los conceptos de una y dice cuántos faltan', async () => {
      const answer = {
        ...ANSWER,
        lines: [
          { description: 'Diseño', quantity: 1, unit_price: 100000, tax_rate: 19 },
          { description: 'Libro', quantity: 1, unit_price: 50000, tax_rate: 0 },
        ],
        total: 169000,
      };
      const result = await build(answer).service.scan([file], platform);
      expect(result.lines.map((line) => line.description)).toEqual(['Diseño']);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('IVA de 19 % y quedaron por fuera 1');
      // La tienda lleva el IVA por concepto: no pierde ninguno.
      expect((await build(answer).service.scan([file])).lines).toHaveLength(2);
    });

    it('pide la referencia, que aquí es obligatoria', async () => {
      const result = await build({
        ...ANSWER,
        document: { ...ANSWER.document, reference: null },
      }).service.scan([file], platform);
      expect(missingOf(result)).toEqual(['vendor_postal_code', 'reference']);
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
