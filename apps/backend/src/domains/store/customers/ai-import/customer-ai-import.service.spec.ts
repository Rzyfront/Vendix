import * as XLSX from 'xlsx';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { CustomerAiImportService } from './customer-ai-import.service';
import { SheetParserService } from '@common/ai-ingest/sheets/sheet-parser.service';
import { AiExtractionService } from '@common/ai-ingest/extraction/ai-extraction.service';
import { IngestProfileRegistry } from '@common/ai-ingest/profiles/registry';
import { CommitCustomerItemDto } from './dto/customer-ai-import.dto';

describe('CustomerAiImportService', () => {
  let service: CustomerAiImportService;
  let aiMock: { run: jest.Mock };
  let prismaMock: { addresses: { findMany: jest.Mock } };
  let customersMock: {
    create: jest.Mock;
    update: jest.Mock;
    findByDocumentInOrganization: jest.Mock;
    findCustomerMatchesInScope: jest.Mock;
    isCustomerInDuplicateScope: jest.Mock;
  };
  let addressesMock: { addCustomerLocation: jest.Mock };
  let registryMock: { register: jest.Mock };
  let pagesMock: { prepareForAi: jest.Mock };

  const AI_JSON = JSON.stringify({
    customers: [
      {
        person_type: 'JURIDICA',
        legal_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900.123.456',
        verification_digit: '7',
        locations: [
          { label: 'Sede Norte', address_line_1: 'Cra 1 # 2-3', city: 'Cali' },
        ],
      },
      {
        legal_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900123456',
        email: 'ACME@x.co',
        locations: [
          { label: 'Sede Sur', address_line_1: 'Cl 9 # 8-7', city: 'Cali' },
          { address_line_1: 'cra 1 #2-3', city: 'CALI' },
        ],
      },
    ],
    warnings: [],
  });

  const item = (
    over: Partial<CommitCustomerItemDto> = {},
  ): CommitCustomerItemDto =>
    ({
      action: 'create',
      person_type: 'NATURAL',
      first_name: 'Ana',
      last_name: 'Lopez',
      document_type: 'CC',
      document_number: '123',
      locations: [
        { address_line_1: 'Cl 1 # 2', city: 'Cali', label: 'Casa' },
        { address_line_1: 'Cl 3 # 4', city: 'Cali' },
      ],
      ...over,
    }) as CommitCustomerItemDto;

  const runInStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { store_id: 5, organization_id: 9 } as any,
      fn,
    );

  beforeEach(() => {
    aiMock = {
      run: jest
        .fn()
        .mockResolvedValue({ success: true, content: AI_JSON, model: 'm' }),
    };
    prismaMock = { addresses: { findMany: jest.fn().mockResolvedValue([]) } };
    customersMock = {
      create: jest.fn().mockResolvedValue({ id: 100 }),
      update: jest.fn().mockResolvedValue({ id: 100 }),
      findByDocumentInOrganization: jest.fn().mockResolvedValue(null),
      findCustomerMatchesInScope: jest.fn().mockResolvedValue([]),
      isCustomerInDuplicateScope: jest.fn().mockResolvedValue(true),
    };
    addressesMock = {
      addCustomerLocation: jest
        .fn()
        .mockResolvedValue({ address: { id: 1 }, created: true }),
    };
    registryMock = { register: jest.fn() };
    // ia-cargas F2: the PDF is read by DocumentPagesService (own spec); here
    // a digital PDF of one page with native text.
    pagesMock = {
      prepareForAi: jest.fn().mockResolvedValue({
        source: 'pdf',
        pages: [{ page_number: 1, mode: 'text', text: 'Acme S.A.S NIT 900123456-7' }],
        page_count: 1,
        unreadable_pages: [],
      }),
    };
    service = new CustomerAiImportService(
      prismaMock as any,
      customersMock as any,
      addressesMock as any,
      registryMock as any,
      new SheetParserService(),
      new AiExtractionService(aiMock as any),
      new IngestProfileRegistry(),
      pagesMock as any,
    );
  });

  it('onModuleInit registra el handler customer_import', () => {
    service.onModuleInit();
    expect(registryMock.register).toHaveBeenCalledWith(
      'customer_import',
      expect.any(Function),
    );
  });

  const PDF = Buffer.from('%PDF-1.4\n%fake');

  it('normalize fusiona el mismo documento en un cliente con N ubicaciones', async () => {
    const scan = await service.scanFromFiles([
      {
        buffer: PDF,
        mimeType: 'application/pdf',
        originalName: 'c.pdf',
        size: PDF.length,
      },
    ]);
    expect(scan.customers).toHaveLength(1);
    const [c] = scan.customers;
    expect(c.document_number).toBe('900123456');
    expect(c.person_type).toBe('JURIDICA');
    expect(c.email).toBe('acme@x.co');
    // 3 filas de ubicación, una repetida (misma dirección/ciudad) → 2.
    expect(c.locations.map((l) => l.label)).toEqual(['Sede Norte', 'Sede Sur']);
    expect(aiMock.run).toHaveBeenCalledWith(
      'customer_import_ocr',
      {},
      expect.any(Array),
      {
        responseSchema: expect.objectContaining({ name: 'customer_document' }),
        // One key per load: `async_queue` charges one job, not one per call.
        quotaKey: expect.stringMatching(/^ai-ingest:/),
        // Log-only (ai_engine_logs.attempt/validation_error); stripped before the provider.
        logContext: expect.objectContaining({ attempt: 1 }),
      },
    );
  });

  it('PDF: una respuesta cortada por longitud da un error claro y no reintentable', async () => {
    aiMock.run.mockResolvedValue({
      success: true,
      content: '{"customers":[{"legal_name":"Ac',
      finish_reason: 'length',
    });
    await expect(
      service.scanFromFiles([
        { buffer: PDF, mimeType: 'image/jpeg', originalName: 'k', size: PDF.length },
      ]),
    ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INCOMPLETE' });
  });

  it('F2: un PDF digital va como texto (nunca el PDF crudo como image_url)', async () => {
    await service.scanFromFiles([
      { buffer: PDF, mimeType: 'image/jpeg', originalName: 'k.pdf', size: PDF.length },
    ]);
    // The real type (pdf), not the S3-rebuilt mimetype, reaches the reader.
    expect(pagesMock.prepareForAi).toHaveBeenCalledWith(
      expect.objectContaining({ mimetype: 'application/pdf' }),
      expect.objectContaining({ maxPages: 10 }),
    );
    const [, , messages] = aiMock.run.mock.calls[0];
    const parts = messages[0].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts.some((p) => p.type === 'image_url')).toBe(false);
    expect(parts.map((p) => p.text).join('\n')).toContain('NIT 900123456-7');
    expect(JSON.stringify(messages)).not.toContain('application/pdf');
  });

  it('F2: PDF escaneado de 3 páginas → lotes de 2 páginas como imagen, progreso por páginas y una página fallida se avisa', async () => {
    const img = 'data:image/jpeg;base64,AAAA';
    pagesMock.prepareForAi.mockResolvedValue({
      source: 'pdf',
      pages: [1, 2, 3].map((n) => ({ page_number: n, mode: 'image', text: '', image: img })),
      page_count: 3,
      unreadable_pages: [],
    });
    const page = (doc: string) =>
      JSON.stringify({ customers: [{ first_name: 'Ana', last_name: 'Ruiz', document_type: 'CC', document_number: doc, locations: [] }] });
    aiMock.run
      .mockResolvedValueOnce({ success: true, content: page('111') })
      // The 1-page batch (page 3) is cut even alone → reported, not lost silently.
      .mockResolvedValue({ success: true, content: '{"customers":[', finish_reason: 'length' });
    const progress = jest.fn().mockResolvedValue(undefined);

    const scan = await service.scanFromFiles(
      [{ buffer: PDF, mimeType: 'application/pdf', originalName: 'k.pdf', size: PDF.length }],
      progress,
    );

    expect(aiMock.run).toHaveBeenCalledTimes(2);
    const firstParts = aiMock.run.mock.calls[0][2][0].content as Array<{ type: string }>;
    expect(firstParts.filter((p) => p.type === 'image_url')).toHaveLength(2);
    expect(scan.customers.map((c) => c.document_number)).toEqual(['111']);
    expect(scan.warnings.join(' ')).toContain('La página 3');
    expect(scan.stats).toMatchObject({ source: 'document', pages: 3, text_pages: 0 });
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ unit: 'páginas', total: 3, done: 3 }),
    );
  });

  it('F2: si ninguna página se puede leer, error claro AI_INGEST_*', async () => {
    pagesMock.prepareForAi.mockRejectedValue(
      new VendixHttpException(ErrorCodes.AI_INGEST_NO_PAGES),
    );
    await expect(
      service.scanFromFiles([
        { buffer: PDF, mimeType: 'application/pdf', originalName: 'k.pdf', size: PDF.length },
      ]),
    ).rejects.toMatchObject({ errorCode: 'AI_INGEST_NO_PAGES' });
    expect(aiMock.run).not.toHaveBeenCalled();
  });

  it('xlsx con columnas reconocibles no llama a la IA', async () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['nit', 'razon social', 'direccion'],
      ['900123456', 'Acme', 'Cra 1 # 2-3'],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Hoja1');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    // El mimetype que la cola reconstruye desde la key de S3 era image/jpeg.
    const scan = await service.scanFromFiles([
      { buffer, mimeType: 'image/jpeg', originalName: '1-c.xlsx', size: buffer.length },
    ]);

    expect(aiMock.run).not.toHaveBeenCalled();
    expect(scan.customers).toHaveLength(1);
    expect(scan.customers[0]).toMatchObject({
      legal_name: 'Acme',
      document_type: 'NIT',
      document_number: '900123456',
      source_rows: [2],
    });
  });

  it('rechaza un formato no soportado', async () => {
    await expect(
      service.scanFromFiles([
        {
          buffer: Buffer.from([0, 1, 2, 3, 0]),
          mimeType: 'application/octet-stream',
          originalName: 'a.bin',
          size: 5,
        },
      ]),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('commit rechaza un cliente existente fuera del alcance de la tienda (S8)', async () => {
    customersMock.isCustomerInDuplicateScope.mockResolvedValue(false);
    const result = await runInStore(() =>
      service.commit({
        customers: [
          {
            action: 'add_locations',
            existing_customer_id: 999,
            legal_name: 'Otra tienda SAS',
            locations: [{ address_line_1: 'Calle 1', city: 'Cali' }],
          },
        ],
      } as any),
    );
    expect(result.failed).toBe(1);
    expect(result.results[0].error).toContain('no pertenece a esta tienda');
    expect(addressesMock.addCustomerLocation).not.toHaveBeenCalled();
  });

  it('D6: si al crear el documento existe en otra tienda, se enlaza en vez de fallar', async () => {
    const conflict = new VendixHttpException(
      ErrorCodes.SYS_CONFLICT_001,
      'Ya existe',
      { kind: 'document', existing_customer_id: 321 },
    );
    customersMock.create.mockRejectedValueOnce(conflict);
    customersMock.isCustomerInDuplicateScope.mockResolvedValue(false);
    const result = await runInStore(() =>
      service.commit({
        customers: [
          {
            action: 'create',
            legal_name: 'Otra tienda SAS',
            document_type: 'NIT',
            document_number: '900',
            locations: [{ address_line_1: 'Calle 1', city: 'Cali' }],
          },
        ],
      } as any),
    );
    expect(result.failed).toBe(0);
    expect(addressesMock.addCustomerLocation).toHaveBeenCalledWith(321, expect.any(Object));
  });

  it('analyze descarta un DV que no corresponde al NIT y avisa', async () => {
    const result = await runInStore(() =>
      service.analyze({
        customers: [
          {
            person_type: 'JURIDICA',
            legal_name: 'Acme SAS',
            document_type: 'NIT',
            document_number: '811222333',
            verification_digit: '4',
            locations: [],
          },
        ],
      }),
    );
    const [c] = result.customers;
    expect(c.verification_digit).toBeNull();
    expect(c.status).toBe('warning');
    expect(c.messages.join(' ')).toContain('no corresponde al NIT');
  });

  it('analyze: coincide por documento y avisa del otro cliente que coincide por correo (S8)', async () => {
    customersMock.findCustomerMatchesInScope.mockResolvedValue([
      { id: 81, display_name: 'Ana Pérez', document_type: 'CC', document_number: '2', email: null, in_store: true, matched_by: ['document'] },
      { id: 80, display_name: 'Otra Ana', document_type: 'CC', document_number: '1', email: 'ana@x.co', in_store: true, matched_by: ['email'] },
    ]);
    const result = await runInStore(() =>
      service.analyze({
        customers: [
          { first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co', document_type: 'CC', document_number: '2', locations: [] },
        ],
      }),
    );
    expect(customersMock.findCustomerMatchesInScope).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      { document_type: 'CC', document_number: '2', email: 'ana@x.co' },
    );
    expect(result.customers[0].match).toMatchObject({
      existing_customer_id: 81,
      matched_by: ['document'],
      other_matches: [{ id: 80, display_name: 'Otra Ana', matched_by: ['email'] }],
    });
  });

  it('analyze: documento nuevo con correo de otro cliente no se fusiona (error)', async () => {
    customersMock.findCustomerMatchesInScope.mockResolvedValue([
      { id: 80, display_name: 'Otra Ana', document_type: 'CC', document_number: '1', email: 'ana@x.co', in_store: true, matched_by: ['email'] },
    ]);
    const result = await runInStore(() =>
      service.analyze({
        customers: [
          { first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co', document_type: 'CC', document_number: '999', locations: [] },
        ],
      }),
    );
    const [c] = result.customers;
    expect(c.match).toBeNull();
    expect(c.status).toBe('error');
    expect(c.messages.join(' ')).toContain('El correo ya lo usa otro cliente (Otra Ana)');
  });

  describe('mismo correo en otra tienda (QUI-1265)', () => {
    const analyzeAna = (over: object = {}) => {
      customersMock.findCustomerMatchesInScope.mockResolvedValue([
        { id: 80, display_name: 'Ana Pérez', document_type: 'CC', document_number: '1', email: 'ana@x.co', in_store: false, matched_by: ['email'] },
      ]);
      return runInStore(() =>
        service.analyze({
          customers: [
            {
              first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co',
              document_type: 'CC', document_number: '1',
              locations: [{ address_line_1: 'Cl 1 # 2', city: 'Cali' }],
              ...over,
            },
          ],
        }),
      ).then((r) => r.customers[0]);
    };

    it('con el mismo documento es la misma persona: se ofrece vincularla', async () => {
      const c = await analyzeAna();
      expect(c.match).toMatchObject({
        existing_customer_id: 80, in_store: false, display_name: 'Cliente de otra tienda',
      });
      expect(c.status).toBe('ready');
    });

    it.each([
      ['otro número', { document_number: '2' }],
      ['otro tipo', { document_type: 'CE' }],
    ])('con %s de documento sigue siendo un error', async (_name, over) => {
      const c = await analyzeAna(over);
      expect(c.match).toBeNull();
      expect(c.status).toBe('error');
      expect(c.messages.join(' ')).toContain('El correo ya lo usa un cliente de otra tienda');
      expect(c.messages.join(' ')).not.toContain('Ana');
    });

    it('sin dirección no se puede vincular y el mensaje lo dice', async () => {
      const c = await analyzeAna({ locations: [] });
      expect(c.match).toBeNull();
      expect(c.status).toBe('error');
      expect(c.messages.join(' ')).toContain('agrega una dirección');
      expect(c.messages.join(' ')).not.toContain('Ana');
    });

    it('las otras coincidencias son solo de esta tienda (QUI-1281)', async () => {
      const found = (id: number, in_store: boolean, by: string) => ({
        id, in_store, display_name: `Ficha ${id}`, document_type: 'CC', document_number: String(id),
        email: 'ana@x.co', matched_by: [by],
      });
      customersMock.findCustomerMatchesInScope.mockResolvedValue([
        found(81, true, 'document'), found(82, true, 'email'), found(80, false, 'email'),
      ]);
      const { customers } = await runInStore(() =>
        service.analyze({
          customers: [{ first_name: 'Ana', email: 'ana@x.co', document_type: 'CC', document_number: '81', locations: [] }],
        }),
      );
      expect(customers[0].match).toMatchObject({ existing_customer_id: 81, display_name: 'Ficha 81' });
      expect(customers[0].match!.other_matches.map((m) => m.id)).toEqual([82]);
    });
  });

  it('commit: si su documento ya es de otro cliente de la tienda, la fila falla y no se actualiza (QUI-1265)', async () => {
    addressesMock.addCustomerLocation.mockRejectedValue(
      new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Ya existe un cliente con este documento en esta tienda: Luis Gómez',
        { kind: 'document', existing_customer_id: 90 },
      ),
    );
    const result = await runInStore(() =>
      service.commit({
        customers: [item({ action: 'add_locations', existing_customer_id: 50 })],
      }),
    );
    expect(result).toMatchObject({ failed: 1, locations_added: 0 });
    expect(result.results[0]).toMatchObject({
      outcome: 'failed',
      error: 'Ya existe un cliente con este documento en esta tienda: Luis Gómez',
    });
  });

  it('analyze: sin documento, la coincidencia por correo es el cliente existente', async () => {
    customersMock.findCustomerMatchesInScope.mockResolvedValue([
      { id: 80, display_name: 'Otra Ana', document_type: null, document_number: null, email: 'ana@x.co', in_store: true, matched_by: ['email'] },
    ]);
    const result = await runInStore(() =>
      service.analyze({
        customers: [{ first_name: 'Ana', email: 'ana@x.co', locations: [] }],
      }),
    );
    expect(result.customers[0].match).toMatchObject({ existing_customer_id: 80, matched_by: ['email'] });
  });

  it('analyze marca cliente existente y ubicación ya registrada', async () => {
    customersMock.findCustomerMatchesInScope.mockResolvedValue([
      {
        id: 77,
        display_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900123456',
        email: null,
        in_store: true,
        matched_by: ['document'],
      },
    ]);
    prismaMock.addresses.findMany.mockResolvedValue([
      { id: 1, label: 'Sede Norte', address_line1: 'Cra 1 # 2-3', city: 'Cali' },
    ]);

    const result = await runInStore(() =>
      service.analyze({
        customers: [
          {
            legal_name: 'Acme S.A.S',
            document_type: 'NIT',
            document_number: '900123456',
            locations: [
              { address_line_1: 'cra 1 #2-3', city: 'CALI' },
              { address_line_1: 'Cl 9 # 8-7', city: 'Cali' },
              { address_line_1: 'Cl 5', city: null },
            ],
          },
        ],
      }),
    );

    const [c] = result.customers;
    expect(c.match).toMatchObject({
      existing_customer_id: 77,
      display_name: 'Acme S.A.S',
      in_store: true,
    });
    expect(c.match?.existing_locations).toHaveLength(1);
    expect(c.locations.map((l) => l.already_registered)).toEqual([
      true,
      false,
      false,
    ]);
    expect(c.locations[2].status).toBe('error');
    expect(c.status).toBe('error');
    expect(result.summary).toMatchObject({ existing: 1, with_errors: 1 });
  });

  it('commit create llama a create y luego addCustomerLocation por ubicación', async () => {
    const result = await runInStore(() =>
      service.commit({ customers: [item()] }),
    );
    expect(customersMock.create).toHaveBeenCalledTimes(1);
    expect(customersMock.create.mock.calls[0][0]).toBe(5);
    expect(addressesMock.addCustomerLocation).toHaveBeenCalledTimes(2);
    expect(addressesMock.addCustomerLocation.mock.calls[0][0]).toBe(100);
    expect(addressesMock.addCustomerLocation.mock.calls[0][1]).toMatchObject({
      address_line_1: 'Cl 1 # 2',
      city: 'Cali',
      country: 'CO',
      label: 'Casa',
    });
    expect(result).toMatchObject({
      created: 1,
      locations_added: 2,
      failed: 0,
    });
  });

  it('commit add_locations no llama a create', async () => {
    addressesMock.addCustomerLocation
      .mockResolvedValueOnce({ address: { id: 1 }, created: true })
      .mockResolvedValueOnce({ address: { id: 2 }, created: false });
    const result = await runInStore(() =>
      service.commit({
        customers: [item({ action: 'add_locations', existing_customer_id: 50 })],
      }),
    );
    expect(customersMock.create).not.toHaveBeenCalled();
    expect(customersMock.update).not.toHaveBeenCalled();
    expect(addressesMock.addCustomerLocation.mock.calls[0][0]).toBe(50);
    expect(result).toMatchObject({
      locations_added: 1,
      locations_already_registered: 1,
      created: 0,
    });
  });

  it('commit update_and_add_locations actualiza solo los campos con valor', async () => {
    const result = await runInStore(() =>
      service.commit({
        customers: [
          item({
            action: 'update_and_add_locations',
            existing_customer_id: 50,
            email: '  ',
            phone: '300 111',
          }),
        ],
      }),
    );
    expect(customersMock.update).toHaveBeenCalledWith(5, 50, {
      first_name: 'Ana',
      last_name: 'Lopez',
      phone: '300 111',
    });
    expect(result.updated).toBe(1);
  });

  it('commit skip no hace nada', async () => {
    const result = await runInStore(() =>
      service.commit({ customers: [item({ action: 'skip' })] }),
    );
    expect(customersMock.create).not.toHaveBeenCalled();
    expect(addressesMock.addCustomerLocation).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it('un cliente que falla no aborta a los demás', async () => {
    customersMock.create
      .mockRejectedValueOnce(
        new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Ya existe un cliente con ese correo',
          { kind: 'email' },
        ),
      )
      .mockResolvedValueOnce({ id: 101 });
    const result = await runInStore(() =>
      service.commit({
        customers: [item(), item({ first_name: 'Luis' })],
      }),
    );
    expect(result.failed).toBe(1);
    expect(result.created).toBe(1);
    expect(result.results[0]).toMatchObject({
      outcome: 'failed',
      error: 'Ya existe un cliente con ese correo',
    });
    expect(result.results[1].customer_id).toBe(101);
  });

  it('carrera SYS_CONFLICT_001 por documento cae a agregar ubicaciones', async () => {
    customersMock.create.mockRejectedValueOnce(
      new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Ya existe un cliente con este documento en la organización',
        { kind: 'document', existing_customer_id: 321 },
      ),
    );
    const result = await runInStore(() =>
      service.commit({ customers: [item()] }),
    );
    expect(addressesMock.addCustomerLocation.mock.calls[0][0]).toBe(321);
    expect(result).toMatchObject({ created: 0, failed: 0, locations_added: 2 });
    expect(result.results[0].outcome).toBe('locations_added');
  });
});
