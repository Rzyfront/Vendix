import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CustomersBulkService } from './customers-bulk.service';
import { BulkCustomerUploadDto } from './dto/bulk-customer.dto';
import { BulkCustomersJobDto } from './dto/bulk-customers-job.dto';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';

describe('CustomersBulkService — tope de carga masiva', () => {
  const create = jest.fn();
  let service: CustomersBulkService;

  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      email: `c${i}@mail.com`,
      first_name: `C${i}`,
      row_number: i + 2,
    }));

  beforeEach(() => {
    create.mockReset();
    create.mockImplementation(async (_s, d) => ({ id: 1, ...d }));
    service = new CustomersBulkService({} as any, { create } as any, {} as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('acepta 10.000 filas', async () => {
    const result = await service.uploadCustomers({
      customers: rows(10000),
    } as any);
    expect(result.total_processed).toBe(10000);
    expect(result.successful).toBe(10000);
    expect(create).toHaveBeenCalledTimes(10000);
  }, 60000);

  it('rechaza 10.001 filas sin tocar la BD', async () => {
    await expect(
      service.uploadCustomers({ customers: rows(10001) } as any),
    ).rejects.toMatchObject({ errorCode: 'CUST_BULK_001' });
    expect(create).not.toHaveBeenCalled();
  });

  describe('DTO del POST JSON (tope por request)', () => {
    const check = (n: number) =>
      validate(plainToInstance(BulkCustomerUploadDto, { customers: rows(n) }));

    it('acepta 100 ítems', async () => {
      expect(await check(100)).toHaveLength(0);
    });

    it('rechaza 101 ítems con mensaje en español', async () => {
      const errors = await check(101);
      expect(errors).toHaveLength(1);
      expect(Object.values(errors[0].constraints ?? {})[0]).toContain(
        'máximo 100 clientes',
      );
    });
  });
});

describe('CustomersBulkService — ubicaciones por cliente', () => {
  const create = jest.fn();
  const findByDocumentInOrganization = jest.fn();
  const addCustomerLocation = jest.fn();
  let service: CustomersBulkService;
  let nextId: number;

  const addr = (over: Record<string, unknown> = {}) => ({
    address_line_1: 'Calle 10 # 20-30',
    city: 'Medellín',
    ...over,
  });

  beforeEach(() => {
    nextId = 100;
    create.mockReset();
    findByDocumentInOrganization.mockReset();
    addCustomerLocation.mockReset();
    create.mockImplementation(async (_s, d) => ({ id: nextId++, ...d }));
    findByDocumentInOrganization.mockResolvedValue(null);
    addCustomerLocation.mockResolvedValue({ address: { id: 1 }, created: true });
    service = new CustomersBulkService(
      {} as any,
      {
        create,
        findByDocumentInOrganization,
        resolveDuplicateStoreFilter: jest.fn().mockResolvedValue(null),
      } as any,
      { addCustomerLocation } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 7 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const upload = (customers: any[]) =>
    service.uploadCustomers({ customers } as any);

  it('groups rows with the same document into one customer with one location per row', async () => {
    const result = await upload([
      { first_name: 'Ana', document_number: '900123456', document_type: 'NIT', row_number: 2, location_name: 'Sede A', ...addr() },
      { first_name: 'Ana', document_number: '900123456', document_type: 'NIT', row_number: 3, location_name: 'Sede B', ...addr({ address_line_1: 'Carrera 5' }) },
      { first_name: 'Ana', document_number: '900123456-7', document_type: 'NIT', row_number: 4, location_name: 'Sede C', ...addr({ address_line_1: 'Av 80' }) },
    ]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(addCustomerLocation).toHaveBeenCalledTimes(3);
    expect(addCustomerLocation).toHaveBeenNthCalledWith(1, 100, expect.objectContaining({ label: 'Sede A', country: 'CO' }));
    expect(result.failed).toBe(0);
    expect(result.locations_added).toBe(3);
    expect(result.results.map((r) => r.row_number)).toEqual([2, 3, 4]);
    expect(result.results[1].status).toBe('location_added');
  });

  it('adds the address as a location of a customer that already exists in the organization', async () => {
    findByDocumentInOrganization.mockResolvedValue({ id: 55 });
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2, ...addr() },
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(addCustomerLocation).toHaveBeenCalledWith(55, expect.objectContaining({ address_line_1: 'Calle 10 # 20-30' }));
    expect(result.results[0]).toMatchObject({ status: 'location_added', row_number: 2 });
    expect(result.failed).toBe(0);
  });

  it('adds the location when create reports a document conflict (other page / race)', async () => {
    create.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
        kind: 'document',
        value: '1023456',
        type: 'CC',
        existing_customer_id: 77,
      }),
    );
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456', document_type: 'CC', row_number: 2, ...addr() },
    ]);
    expect(addCustomerLocation).toHaveBeenCalledWith(77, expect.anything());
    expect(result.results[0].status).toBe('location_added');
    expect(result.failed).toBe(0);
  });

  it('reports an identical address as a warning, not an error', async () => {
    findByDocumentInOrganization.mockResolvedValue({ id: 55 });
    addCustomerLocation.mockResolvedValue({ address: { id: 1 }, created: false });
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2, ...addr() },
    ]);
    expect(result.results[0]).toMatchObject({ status: 'warning', message: 'Ubicación ya registrada' });
    expect(result.failed).toBe(0);
    expect(result.warnings).toBe(1);
    expect(result.locations_added).toBe(0);
  });

  it('keeps duplicate_document for an existing document without address', async () => {
    create.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
        kind: 'document',
        value: '1023456789',
        type: 'CC',
        existing_customer_id: 55,
      }),
    );
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2 },
    ]);
    expect(addCustomerLocation).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
    expect(result.results[0].row_error?.code).toBe('duplicate_document');
  });

  it('maps JURIDICA rows to person_type, legal_name and verification_digit', async () => {
    await upload([
      { person_type: 'JURIDICA', legal_name: ' Acme S.A.S ', verification_digit: '7', document_type: 'NIT', document_number: '900123456', row_number: 2 },
    ]);
    expect(create).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        person_type: 'JURIDICA',
        legal_name: 'Acme S.A.S',
        verification_digit: '7',
        document_type: 'NIT',
        first_name: '',
      }),
    );
  });

  it('rejects a JURIDICA row without legal_name', async () => {
    const result = await upload([
      { person_type: 'JURIDICA', document_type: 'NIT', document_number: '900123456', row_number: 2 },
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(result.results[0].row_error?.code).toBe('missing_legal_name');
  });

  it('QUI-1217: «Sí»/«No» permission cells reach create as booleans; empty cells change nothing', async () => {
    await upload([
      { first_name: 'Ana', document_number: '1023456', document_type: 'CC', row_number: 2, contact_consent: 'Sí', smart_ads_consent: 'No' } as never,
      { first_name: 'Luis', document_number: '1023457', document_type: 'CC', row_number: 3, contact_consent: '' } as never,
    ]);
    expect(create).toHaveBeenNthCalledWith(
      1,
      1,
      expect.objectContaining({ contact_consent: true, smart_ads_consent: false, consent_source: 'import' }),
    );
    const second = create.mock.calls[1][1];
    expect(second).not.toHaveProperty('contact_consent');
    expect(second).not.toHaveProperty('smart_ads_consent');
  });

  it('behaves exactly as before for old-template rows (no new columns)', async () => {
    const result = await upload([
      { email: 'a@mail.com', first_name: 'Ana', last_name: 'G', document_number: '1023456', document_type: 'CC', phone: '300', row_number: 2 },
    ]);
    expect(create).toHaveBeenCalledWith(1, {
      email: 'a@mail.com',
      first_name: 'Ana',
      last_name: 'G',
      document_number: '1023456',
      document_type: 'CC',
      phone: '300',
      consent_source: 'import',
    });
    expect(addCustomerLocation).not.toHaveBeenCalled();
    expect(findByDocumentInOrganization).not.toHaveBeenCalled();
    expect(result).toMatchObject({ successful: 1, failed: 0 });
    expect(result.results[0].status).toBe('success');
  });
});

describe('CustomersBulkService — QUI-1047 filas inválidas no rechazan el archivo', () => {
  const create = jest.fn();
  let service: CustomersBulkService;

  beforeEach(() => {
    create.mockReset();
    create.mockImplementation(async (_s, d) => {
      if (d.email === 'existe@mail.com') {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Ya existe un cliente con este correo',
          { kind: 'email', value: d.email } as any,
        );
      }
      return { id: 1, ...d };
    });
    service = new CustomersBulkService({} as any, { create } as any, {} as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('el DTO del trabajo acepta el archivo aunque una fila tenga correo inválido', async () => {
    const errors = await validate(
      plainToInstance(BulkCustomersJobDto, {
        file_name: 'clientes.xlsx',
        customers: [
          { first_name: 'Ana', email: 'ana@mail.com', row_number: 2 },
          { first_name: 'Alejandra', email: 'alejandra.rios@', row_number: 6 },
        ],
      }),
      { whitelist: true, forbidNonWhitelisted: true },
    );
    expect(errors).toHaveLength(0);
  });

  it('crea las válidas y marca la de correo inválido y la duplicada con fila, columna y sugerencia', async () => {
    const result = await service.uploadCustomers({
      customers: [
        { first_name: 'Ana', email: 'ana@mail.com', row_number: 2 },
        { first_name: 'Beto', email: 'beto@mail.com', row_number: 3 },
        { first_name: 'Alejandra', email: 'alejandra.rios@', row_number: 6 },
        { first_name: 'Carla', email: 'existe@mail.com', row_number: 7 },
      ],
    } as any);

    expect(result.successful).toBe(2);
    expect(result.failed).toBe(2);
    expect(create).toHaveBeenCalledTimes(3);
    expect(create).not.toHaveBeenCalledWith(
      1,
      expect.objectContaining({ email: 'alejandra.rios@' }),
    );

    const invalid = result.results.find((r) => r.row_number === 6)!;
    expect(invalid.status).toBe('error');
    expect(invalid.error).toBe('validation');
    expect(invalid.message).toContain('Fila 6, Correo:');
    expect(invalid.row_error).toMatchObject({
      row: 6,
      column: 'Correo',
      field: 'email',
      value: 'alejandra.rios@',
      code: 'validation',
      suggestion: expect.stringContaining('usuario@dominio.com'),
    });

    const duplicate = result.results.find((r) => r.row_number === 7)!;
    expect(duplicate.status).toBe('error');
    expect(duplicate.row_error).toMatchObject({ row: 7, code: 'duplicate_email' });
    expect(result.results.map((r) => r.row_number)).toEqual([2, 3, 6, 7]);
  });

  it('marca como fallida la fila con un campo que no es de la plantilla (store_id)', async () => {
    const result = await service.uploadCustomers({
      customers: [
        { first_name: 'Ana', row_number: 2 },
        { first_name: 'Intruso', store_id: 99, row_number: 3 },
      ],
    } as any);

    expect(result.successful).toBe(1);
    expect(result.failed).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      1,
      expect.not.objectContaining({ store_id: 99 }),
    );
    expect(result.results[1].row_error).toMatchObject({
      row: 3,
      field: 'store_id',
      code: 'validation',
      message: expect.stringContaining('store_id'),
    });
  });

  it('todas válidas: sin cambios (todas creadas, sin fallidas)', async () => {
    const result = await service.uploadCustomers({
      customers: [
        { first_name: 'Ana', email: 'ana@mail.com', row_number: 2 },
        { first_name: 'Beto', email: '', document_type: 'CC', document_number: '12345678', row_number: 3 },
      ],
    } as any);

    expect(result.successful).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.results.every((r) => r.status === 'success')).toBe(true);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('CustomersBulkService — u0-06 characterization', () => {
  const create = jest.fn();
  const findByDocumentInOrganization = jest.fn();
  const addCustomerLocation = jest.fn();
  let service: CustomersBulkService;
  let nextId: number;

  const upload = (customers: any[]) =>
    service.uploadCustomers({ customers } as any);

  beforeEach(() => {
    nextId = 10;
    create.mockReset();
    findByDocumentInOrganization.mockReset();
    addCustomerLocation.mockReset();
    create.mockImplementation(async (_s, d) => ({ id: nextId++, ...d }));
    findByDocumentInOrganization.mockResolvedValue(null);
    addCustomerLocation.mockResolvedValue({ address: { id: 1 }, created: true });
    service = new CustomersBulkService(
      {} as any,
      { create, findByDocumentInOrganization } as any,
      { addCustomerLocation } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 7 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('happy path', () => {
    it('creates the customer with the exact payload and returns the exact counters', async () => {
      const result = await upload([
        {
          email: 'Ana@Mail.com',
          first_name: ' Ana ',
          last_name: ' Gomez ',
          document_number: '1023456',
          document_type: 'CC',
          phone: ' 300 ',
          row_number: 2,
        },
      ]);

      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(1, {
        email: 'Ana@Mail.com',
        first_name: 'Ana',
        last_name: 'Gomez',
        document_number: '1023456',
        document_type: 'CC',
        phone: '300',
        consent_source: 'import',
      });
      expect(addCustomerLocation).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        total_processed: 1,
        successful: 1,
        failed: 0,
        locations_added: 0,
        warnings: 0,
        results: [
          {
            customer: expect.objectContaining({ id: 10, first_name: 'Ana' }),
            status: 'success',
            message: 'Cliente creado exitosamente',
            row_number: 2,
          },
        ],
      });
    });

    it('defaults the document_type to CC and sends an empty email as null when the row has no document', async () => {
      await upload([{ first_name: 'Ana', row_number: 2 }]);
      expect(create).toHaveBeenCalledWith(1, {
        email: null,
        first_name: 'Ana',
        last_name: '',
        document_number: '',
        document_type: 'CC',
        phone: undefined,
        consent_source: 'import',
      });
    });

    it('FINDING: a document_number without document_type fails DTO validation (the CC default is not applied)', async () => {
      const result = await upload([
        { first_name: 'Ana', document_number: '5551234', row_number: 2 },
      ]);
      expect(create).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        error: 'validation',
        message:
          'Fila 2, Documento: document_type es requerido cuando se proporciona document_number',
      });
    });

    it('creates the customer and its location, counting locations_added', async () => {
      const result = await upload([
        {
          first_name: 'Ana',
          document_number: '5551234',
          document_type: 'CC',
          address_line_1: ' Calle 1 ',
          city: ' Cali ',
          row_number: 2,
        },
      ]);
      expect(addCustomerLocation).toHaveBeenCalledWith(10, {
        address_line_1: 'Calle 1',
        city: 'Cali',
        state: '',
        country: 'CO',
      });
      expect(result).toMatchObject({
        success: true,
        successful: 1,
        failed: 0,
        locations_added: 1,
        warnings: 0,
      });
    });

    it('creates the customer with a warning when the location cannot be saved', async () => {
      addCustomerLocation.mockRejectedValueOnce(new Error('boom'));
      const result = await upload([
        {
          first_name: 'Ana',
          document_number: '5551234',
          document_type: 'CC',
          address_line_1: 'Calle 1',
          city: 'Cali',
          row_number: 2,
        },
      ]);
      expect(result).toMatchObject({
        success: true,
        successful: 1,
        failed: 0,
        locations_added: 0,
        warnings: 1,
      });
      expect(result.results[0]).toMatchObject({
        status: 'warning',
        message: 'Cliente creado, pero la ubicación no se pudo guardar: boom',
      });
    });
  });

  describe('invalid rows', () => {
    it('reports a DTO-invalid row with the exact message, row and nothing written', async () => {
      const result = await upload([
        { first_name: 'Ana', email: 'no-es-correo', row_number: 4 },
      ]);
      expect(create).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        total_processed: 1,
        successful: 0,
        failed: 1,
        locations_added: 0,
        warnings: 0,
      });
      const r = result.results[0];
      expect(r.customer).toBeNull();
      expect(r.status).toBe('error');
      expect(r.error).toBe('validation');
      expect(r.row_number).toBe(4);
      expect(r.message).toMatch(/^Fila 4, Correo: /);
      expect(r.row_error).toMatchObject({
        row: 4,
        column: 'Correo',
        field: 'email',
        value: 'no-es-correo',
        code: 'validation',
      });
    });

    it('rejects a row with neither name nor document with CUST_BULK_002 mapped to the generic internal copy', async () => {
      const result = await upload([{ email: 'a@mail.com', row_number: 3 }]);
      expect(create).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, successful: 0, failed: 1 });
      expect(result.results[0]).toMatchObject({
        customer: null,
        status: 'error',
        error: 'CUST_BULK_002',
        row_number: 3,
        message: 'Error interno al procesar la fila',
        row_error: {
          row: 3,
          column: 'General',
          field: 'general',
          code: 'internal',
          message: 'Error interno al procesar la fila',
        },
      });
    });

    it('rejects a JURIDICA row without legal_name with the exact message', async () => {
      const result = await upload([
        { person_type: 'JURIDICA', document_type: 'NIT', document_number: '900123456', row_number: 5 },
      ]);
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        status: 'error',
        error: 'missing_legal_name',
        message: 'La razón social es obligatoria para personas jurídicas',
        row_number: 5,
      });
    });

    it('rejects an address row without city with the exact message', async () => {
      const result = await upload([
        { first_name: 'Ana', address_line_1: 'Calle 1', row_number: 6 },
      ]);
      expect(create).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        status: 'error',
        error: 'missing_city',
        message: 'La ciudad es obligatoria cuando la fila trae una dirección',
        row_number: 6,
        row_error: { column: 'Ciudad', field: 'city' },
      });
    });

    it('maps an unexpected create error to the internal copy and keeps processing', async () => {
      create.mockRejectedValueOnce(new Error('db down'));
      const result = await upload([
        { first_name: 'Ana', row_number: 2 },
        { first_name: 'Beto', row_number: 3 },
      ]);
      expect(result).toMatchObject({ success: false, successful: 1, failed: 1 });
      expect(result.results[0]).toMatchObject({
        status: 'error',
        error: 'INTERNAL',
        message: 'Error interno al procesar la fila',
        row_error: { code: 'internal' },
      });
      expect(result.results[1].status).toBe('success');
    });
  });

  describe('duplicates', () => {
    it('flags the second occurrence of an email in the file (case-insensitive) before touching the DB', async () => {
      const result = await upload([
        { first_name: 'Ana', email: 'dup@mail.com', row_number: 2 },
        { first_name: 'Beto', email: 'DUP@mail.com', row_number: 3 },
      ]);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(1, expect.objectContaining({ first_name: 'Ana' }));
      expect(result).toMatchObject({ success: false, successful: 1, failed: 1 });
      expect(result.results[1]).toMatchObject({
        customer: null,
        status: 'error',
        error: 'duplicate_email_in_file',
        row_number: 3,
        message: 'El correo "DUP@mail.com" aparece más de una vez en la plantilla',
        row_error: {
          row: 3,
          column: 'Correo',
          field: 'email',
          value: 'DUP@mail.com',
          code: 'duplicate_email_in_file',
          suggestion:
            'Deja solo una fila con este correo y elimina las demás (o usa correos distintos).',
        },
      });
    });

    it('does not flag a repeated email on a continuation row (same document with address)', async () => {
      const result = await upload([
        { first_name: 'Ana', email: 'x@mail.com', document_number: '9001234', document_type: 'CC', address_line_1: 'A', city: 'C', row_number: 2 },
        { first_name: 'Ana', email: 'x@mail.com', document_number: '9001234', document_type: 'CC', address_line_1: 'B', city: 'C', row_number: 3 },
      ]);
      expect(create).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: true, successful: 2, failed: 0, locations_added: 2 });
    });

    it('same document twice in the file WITHOUT address: both go to create (no in-file document dedup)', async () => {
      const result = await upload([
        { first_name: 'Ana', document_number: '7771234', document_type: 'CC', row_number: 2 },
        { first_name: 'Ana', document_number: '7771234', document_type: 'CC', row_number: 3 },
      ]);
      expect(create).toHaveBeenCalledTimes(2);
      expect(findByDocumentInOrganization).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, successful: 2, failed: 0 });
    });

    it('reports an email already existing in the store with the exact message and counters', async () => {
      create.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
          kind: 'email',
          value: 'ya@mail.com',
        }),
      );
      const result = await upload([
        { first_name: 'Ana', email: 'ya@mail.com', row_number: 2 },
      ]);
      expect(result).toMatchObject({ success: false, successful: 0, failed: 1 });
      expect(result.results[0]).toMatchObject({
        customer: null,
        status: 'error',
        error: 'SYS_CONFLICT_001',
        row_number: 2,
        message: 'El correo "ya@mail.com" ya está registrado en la organización',
        row_error: {
          row: 2,
          column: 'Correo',
          field: 'email',
          value: 'ya@mail.com',
          code: 'duplicate_email',
          suggestion: 'Usa otro correo electrónico o elimina la fila si es un duplicado.',
        },
      });
    });

    it('reports a document already existing in the store (no address) with the exact message', async () => {
      create.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
          kind: 'document',
          value: '1023456',
          type: 'CC',
          existing_customer_id: 55,
        }),
      );
      const result = await upload([
        { first_name: 'Ana', document_number: '1023456', document_type: 'CC', row_number: 2 },
      ]);
      expect(addCustomerLocation).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, successful: 0, failed: 1, locations_added: 0 });
      expect(result.results[0]).toMatchObject({
        status: 'error',
        error: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con el documento "1023456" de tipo "CC"',
        row_error: {
          column: 'Documento',
          field: 'document_number',
          code: 'duplicate_document',
          suggestion:
            'Verifica que el documento no esté duplicado en la plantilla o usa otro tipo de documento.',
        },
      });
    });

    it('maps an unknown conflict kind to the generic conflict copy', async () => {
      create.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'x', { kind: 'otro' }),
      );
      const result = await upload([{ first_name: 'Ana', row_number: 2 }]);
      expect(result.results[0]).toMatchObject({
        message:
          'El cliente no se pudo crear porque entra en conflicto con datos existentes',
        row_error: { code: 'conflict', column: 'General' },
      });
    });
  });
});

describe('CustomersBulkService — QUI-1217 permisos de clientes que ya existen', () => {
  const create = jest.fn();
  const findByDocumentInOrganization = jest.fn();
  const addCustomerLocation = jest.fn();
  const recordCustomerConsent = jest.fn();
  const findFirst = jest.fn();
  const customerHasDocument = jest.fn();
  let service: CustomersBulkService;

  const conflict = (id: number) =>
    new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
      kind: 'document',
      value: '1023456789',
      type: 'CC',
      existing_customer_id: id,
    });

  beforeEach(() => {
    [create, findByDocumentInOrganization, addCustomerLocation, recordCustomerConsent, findFirst, customerHasDocument].forEach((m) =>
      m.mockReset(),
    );
    findByDocumentInOrganization.mockResolvedValue(null);
    addCustomerLocation.mockResolvedValue({ address: { id: 1 }, created: true });
    recordCustomerConsent.mockResolvedValue(undefined);
    findFirst.mockResolvedValue({ id: 900 });
    customerHasDocument.mockImplementation(
      async (id: number, type: string, number: string) =>
        id === 55 && type === 'CC' && number === '1023456789',
    );
    service = new CustomersBulkService(
      { store_users: { findFirst } } as any,
      {
        create,
        findByDocumentInOrganization,
        recordCustomerConsent,
        customerHasDocument,
        resolveDuplicateStoreFilter: jest.fn().mockResolvedValue(null),
      } as any,
      { addCustomerLocation } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 7 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const upload = (customers: any[]) => service.uploadCustomers({ customers } as any);

  it('a row of an existing customer of the store with «No» records the opt-out instead of failing', async () => {
    create.mockRejectedValueOnce(conflict(55));
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2, contact_consent: 'No' },
    ]);
    expect(findFirst).toHaveBeenCalledWith({ where: { store_id: 1, user_id: 55 }, select: { id: true } });
    expect(recordCustomerConsent).toHaveBeenCalledWith(1, 55, { contact_consent: false }, 'import');
    expect(result.results[0]).toMatchObject({
      status: 'warning',
      message: 'El cliente ya existía: se actualizaron sus permisos de contacto',
      row_number: 2,
    });
    expect(result).toMatchObject({ failed: 0, successful: 1, warnings: 1 });
  });

  it('a customer of another store is never touched: the row keeps duplicate_document', async () => {
    findFirst.mockResolvedValue(null);
    create.mockRejectedValueOnce(conflict(55));
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2, contact_consent: 'No' },
    ]);
    expect(recordCustomerConsent).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
    expect(result.results[0].row_error?.code).toBe('duplicate_document');
  });

  it('a failure recording the permission keeps duplicate_document and does not stop the file', async () => {
    recordCustomerConsent.mockRejectedValueOnce(new Error('db down'));
    create.mockRejectedValueOnce(conflict(55)).mockImplementationOnce(async (_s, d) => ({ id: 101, ...d }));
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2, contact_consent: 'No' },
      { first_name: 'Luis', document_number: '1023457', document_type: 'CC', row_number: 3 },
    ]);
    expect(result.results.map((r) => r.status)).toEqual(['error', 'success']);
  });

  it('an existing customer row with address applies its permissions and adds the location', async () => {
    findByDocumentInOrganization.mockResolvedValue({ id: 55 });
    const result = await upload([
      {
        first_name: 'Ana',
        document_number: '1023456789',
        document_type: 'CC',
        row_number: 2,
        address_line_1: 'Calle 10 # 20-30',
        city: 'Medellín',
        smart_ads_consent: 'Sí',
      },
    ]);
    expect(recordCustomerConsent).toHaveBeenCalledWith(1, 55, { smart_ads_consent: true }, 'import');
    expect(addCustomerLocation).toHaveBeenCalledWith(55, expect.anything());
    expect(result.results[0].status).toBe('location_added');
  });

  it('without permission cells an existing customer row behaves as before', async () => {
    create.mockRejectedValueOnce(conflict(55));
    const result = await upload([
      { first_name: 'Ana', document_number: '1023456789', document_type: 'CC', row_number: 2 },
    ]);
    expect(findFirst).not.toHaveBeenCalled();
    expect(recordCustomerConsent).not.toHaveBeenCalled();
    expect(result.results[0].row_error?.code).toBe('duplicate_document');
  });

  // QUI-1265 — el documento se busca por tienda.
  const emailConflict = (
    owner: Record<string, unknown> = {
      existing_customer_id: 55,
      existing_customer: { id: 55, in_store: false },
    },
  ) =>
    new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'dup', {
      kind: 'email',
      value: 'ana@x.co',
      ...owner,
    });
  const rowWithAddress = {
    first_name: 'Ana',
    email: 'ana@x.co',
    document_number: '1023456789',
    document_type: 'CC',
    row_number: 2,
    address_line_1: 'Calle 10 # 20-30',
    city: 'Medellín',
  };

  it('looks the document up in the current store only', async () => {
    create.mockResolvedValue({ id: 101 });
    const result = await upload([rowWithAddress]);
    expect(findByDocumentInOrganization).toHaveBeenCalledWith(7, '1023456789', 'CC', 1);
    expect(result.results[0].status).toBe('success');
  });

  it('same email and document in another store: adds that customer here, no duplicate', async () => {
    create.mockRejectedValueOnce(emailConflict());
    const result = await upload([rowWithAddress]);
    expect(addCustomerLocation).toHaveBeenCalledWith(55, expect.anything());
    expect(result.results[0].status).toBe('location_added');
  });

  it('customer of another store: its permissions are saved once the location links it here', async () => {
    let linked = false;
    findFirst.mockImplementation(async () => (linked ? { id: 900 } : null));
    addCustomerLocation.mockImplementation(async () => {
      linked = true;
      return { address: { id: 1 }, created: true };
    });
    create.mockRejectedValueOnce(emailConflict());
    const result = await upload([{ ...rowWithAddress, contact_consent: 'No' }]);
    expect(recordCustomerConsent).toHaveBeenCalledWith(1, 55, { contact_consent: false }, 'import');
    expect(result.results[0].status).toBe('location_added');
  });

  it('location saved but permissions failed: warns instead of reporting the location as failed', async () => {
    recordCustomerConsent.mockRejectedValueOnce(new Error('db down'));
    create.mockRejectedValueOnce(emailConflict());
    const result = await upload([{ ...rowWithAddress, contact_consent: 'No' }]);
    expect(result).toMatchObject({ failed: 0, successful: 1, warnings: 1, locations_added: 1 });
    expect(result.results[0]).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('permisos de contacto no se pudieron guardar'),
    });
  });

  it('same email and document of a staff user (not a customer): keeps the email error', async () => {
    create.mockRejectedValueOnce(emailConflict({}));
    const result = await upload([rowWithAddress]);
    expect(addCustomerLocation).not.toHaveBeenCalled();
    expect(result.results[0].row_error?.code).toBe('duplicate_email');
  });

  it('same email but another document: keeps the email error', async () => {
    create.mockRejectedValueOnce(emailConflict());
    const result = await upload([{ ...rowWithAddress, document_number: '1099999999' }]);
    expect(addCustomerLocation).not.toHaveBeenCalled();
    expect(result.results[0].row_error?.code).toBe('duplicate_email');
  });
});
