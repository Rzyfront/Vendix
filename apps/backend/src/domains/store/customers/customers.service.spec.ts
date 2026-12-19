import { Test, TestingModule } from '@nestjs/testing';
import { CustomersService } from './customers.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import * as bcrypt from 'bcrypt';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-728 — DIAN Anexo Técnico 19 customer fiscal data.
 *
 * Verifies that `CustomersService.create()` correctly translates the validated
 * DTO payload into the canonical shape the UBL builder expects:
 *
 *   1. persona natural  → first_name + last_name, legal_name = null
 *   2. persona jurídica → legal_name populated, first/last names emptied
 *   3. NIT + DV match   → verification_digit stored, number bare
 *   4. NIT + DV mismatch → throws 400 CUSTOMER_NIT_DV_MISMATCH
 *   5. CC sin DV        → verification_digit = null
 *   6. responsabilidades fiscales + CIIU persisten verbatim
 *   7. responsabilidad inválida → rechazada al borde (clase-validator)
 *
 * The JURIDICA-without-legal_name case is covered by the DTO-level
 * `JuridicaNameRule`; we exercise that constraint directly with
 * `validateOrReject` instead of running the full service to keep the test
 * surface small.
 */
describe('CustomersService — QUI-728 customer fiscal data', () => {
  let service: CustomersService;
  let prismaService: StorePrismaService;
  let eventEmitter: EventEmitter2;

  const mockPrismaService = {
    withoutScope: () => ({
      $transaction: (cb: (tx: unknown) => unknown) => cb(mockPrismaService),
    }),
    stores: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    users: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    store_users: {
      upsert: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    // `$transaction([...ops])` runs the ops in order; each is awaited.
    // For tests we want the underlying `users.update` and `store_users.upsert`
    // mocks to capture the calls, so we evaluate them eagerly.
    $transaction: jest.fn(async (ops: unknown[]) => {
      const results: unknown[] = [];
      for (const op of ops) {
        results.push(await (op as Promise<unknown>));
      }
      return results;
    }),
    roles: {
      findFirst: jest.fn(),
    },
    // QUI-808 — findOne() agrega las stats del card de resumen: `groupBy`
    // para Pedidos/Gasto y `findFirst` para la última compra válida.
    orders: {
      groupBy: jest.fn(),
      findFirst: jest.fn(),
    },
    // QUI-1052 — la búsqueda de homónimos por nombre usa SQL crudo para
    // comparar con `public.immutable_unaccent` (pliega tildes, preserva ñ).
    $queryRaw: jest.fn(),
  };

  const mockEventEmitter = {
    emit: jest.fn(),
  };

  const mockStore = {
    id: 1,
    organization_id: 100,
    name: 'Test store',
  };

  const mockCustomerRole = { id: 5, name: 'customer' };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomersService,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: EventEmitter2,
          useValue: mockEventEmitter,
        },
      ],
    }).compile();

    service = module.get<CustomersService>(CustomersService);
    prismaService = module.get<StorePrismaService>(StorePrismaService);
    eventEmitter = module.get<EventEmitter2>(EventEmitter2);

    jest.clearAllMocks();

    // QUI-1052 — por defecto no hay homónimos por nombre (0 filas).
    mockPrismaService.$queryRaw.mockResolvedValue([]);

    // Common happy-path stubs for `create()`.
    mockPrismaService.stores.findUnique.mockResolvedValue(mockStore);
    mockPrismaService.users.findFirst.mockResolvedValue(null);
    mockPrismaService.roles.findFirst.mockResolvedValue(mockCustomerRole);
    mockPrismaService.users.create.mockImplementation(async ({ data }) => ({
      id: 42,
      ...data,
      email: data.email,
      user_roles: [],
      store_users: [],
    }));
    mockPrismaService.users.update.mockImplementation(async ({ data, where }) => ({
      id: where.id,
      ...data,
    }));

    // Avoid bcrypt round-trips; return a deterministic hash.
    jest
      .spyOn(bcrypt, 'hash')
      .mockResolvedValue('$2b$12$deterministicMockedHashForCustomerTests' as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('create() — persona natural', () => {
    it('persists first_name + last_name and leaves legal_name null', async () => {
      const result = await service.create(1, {
        first_name: 'Ana',
        last_name: 'Pérez',
        document_type: 'CC',
        document_number: '12345678',
        person_type: 'NATURAL',
      } as any);

      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
      const data = mockPrismaService.users.create.mock.calls[0][0].data;

      expect(data.first_name).toBe('Ana');
      expect(data.last_name).toBe('Pérez');
      expect(data.legal_name).toBeNull();
      expect(data.fiscal_responsibilities).toEqual([]);
      expect(data.ciiu_code).toBeNull();
      expect(data.verification_digit).toBeNull();
      expect(result.id).toBe(42);
    });
  });

  /**
   * QUI-1320 — Como cajero en el POS o en Órdenes, quiero crear un cliente
   * escribiendo solo su nombre, para no frenar la venta. El cliente queda en
   * esta tienda y su organización, sin correo, apellido, teléfono ni
   * documento, y sin buscar duplicados por datos que no vinieron.
   */
  describe('create() — QUI-1320 solo con el nombre', () => {
    it('crea el cliente en la tienda y la organización, con el resto vacío', async () => {
      const result = await service.create(1, { first_name: 'ana' } as any);

      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
      const data = mockPrismaService.users.create.mock.calls[0][0].data;
      expect(data.first_name).toBe('Ana');
      expect(data.last_name).toBe('');
      // Ausente (undefined) o null: Prisma guarda NULL en ambos casos.
      expect(data.email ?? null).toBeNull();
      expect(data.phone ?? null).toBeNull();
      expect(data.document_type ?? null).toBeNull();
      expect(data.document_number ?? null).toBeNull();
      expect(data.organizations).toEqual({ connect: { id: 100 } });
      expect(data.store_users.create.store_id).toBe(1);
      expect(typeof data.username).toBe('string');
      expect(data.username.length).toBeGreaterThan(0);
      expect(result.id).toBe(42);
    });

    it('no busca duplicados por correo ni por documento que no vinieron', async () => {
      await service.create(1, { first_name: 'Ana', email: '', document_number: '' } as any);

      const lookups = mockPrismaService.users.findFirst.mock.calls.map(
        ([args]) => JSON.stringify(args?.where ?? {}),
      );
      expect(lookups.some((where) => where.includes('"email"'))).toBe(false);
      expect(lookups.some((where) => where.includes('"document_number"'))).toBe(false);
      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
    });

    it('si viene el correo, se sigue validando (duplicado → 409)', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce({
        id: 7,
        first_name: 'Otra',
        last_name: 'Persona',
        email: 'ana@test.co',
        user_roles: [{ id: 1 }],
        store_users: [{ store_id: 1 }],
      });

      await expect(
        service.create(1, { first_name: 'Ana', email: 'ana@test.co' } as any),
      ).rejects.toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
      expect(mockPrismaService.users.create).not.toHaveBeenCalled();
    });
  });

  describe('create() — QUI-1217 permisos en la misma transacción', () => {
    const dto = {
      first_name: 'Ana',
      last_name: 'Pérez',
      document_type: 'CC',
      document_number: '12345678',
      contact_consent: false,
      consent_source: 'pos',
    } as any;

    it('records the permissions with the transaction that creates the customer', async () => {
      const record = jest.spyOn(service, 'recordCustomerConsent').mockResolvedValue(undefined);
      await service.create(1, dto);
      expect(record).toHaveBeenCalledWith(1, 42, dto, 'pos', mockPrismaService);
      expect(mockEventEmitter.emit).toHaveBeenCalledWith('customer.created', expect.anything());
    });

    it('a failure recording the permissions fails the creation (rolled back) and announces nothing', async () => {
      jest.spyOn(service, 'recordCustomerConsent').mockRejectedValue(new Error('db down'));
      await expect(service.create(1, dto)).rejects.toThrow('db down');
      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith('customer.created', expect.anything());
    });
  });

  describe('create() — QUI-1257 solo con usuario de WhatsApp', () => {
    const dto = { first_name: 'Laura', last_name: 'Gómez', phone: '', whatsapp_username: 'laura.g' } as any;

    it('crea el cliente sin teléfono y guarda el usuario en esta tienda', async () => {
      mockPrismaService.store_users.findFirst.mockResolvedValue(null);
      await service.create(1, dto);
      expect(mockPrismaService.users.create.mock.calls[0][0].data.phone).toBeNull();
      expect(mockPrismaService.store_users.update).toHaveBeenCalledWith({
        where: { store_id_user_id: { store_id: 1, user_id: 42 } },
        data: { whatsapp_username: 'laura.g' },
      });
    });

    it('si otro de la tienda ya lo tiene, falla dentro de la transacción y no anuncia nada', async () => {
      mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 7, user: { state: 'active' } });
      await expect(service.create(1, dto)).rejects.toMatchObject({ errorCode: 'CUST_WHATSAPP_USER_001' });
      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith('customer.created', expect.anything());
    });
  });

  describe('create() — persona jurídica', () => {
    it('persists legal_name and clears first/last names', async () => {
      const result = await service.create(1, {
        first_name: '',
        last_name: '',
        legal_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900000008',
        verification_digit: '3',
        person_type: 'JURIDICA',
        tax_regime: 'COMUN',
        fiscal_responsibilities: ['O-13', 'O-15'],
        ciiu_code: '4711',
      } as any);

      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
      const data = mockPrismaService.users.create.mock.calls[0][0].data;

      expect(data.legal_name).toBe('Acme S.A.S');
      expect(data.first_name).toBe('');
      expect(data.last_name).toBe('');
      expect(data.document_number).toBe('900000008');
      expect(data.verification_digit).toBe('3');
      expect(data.tax_regime).toBe('COMUN');
      expect(data.person_type).toBe('JURIDICA');
      expect(data.fiscal_responsibilities).toEqual(['O-13', 'O-15']);
      expect(data.ciiu_code).toBe('4711');
      expect(result.id).toBe(42);
    });
  });

  describe('create() — NIT verification digit', () => {
    it('stores the bare NIT and derived DV when DV matches', async () => {
      // computeNitDv('900000008') = '3' (DIAN módulo 11). Verified by hand.
      await service.create(1, {
        first_name: 'Acme',
        last_name: 'SAS',
        legal_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900000008',
        verification_digit: '3',
        person_type: 'JURIDICA',
      } as any);

      const data = mockPrismaService.users.create.mock.calls[0][0].data;
      expect(data.document_number).toBe('900000008');
      expect(data.verification_digit).toBe('3');
    });

    it('throws 400 CUSTOMER_NIT_DV_MISMATCH when DV disagrees', async () => {
      // computeNitDv('900000008') = '3', so passing '9' is intentionally wrong.
      await expect(
        service.create(1, {
          first_name: 'Acme',
          last_name: 'SAS',
          legal_name: 'Acme S.A.S',
          document_type: 'NIT',
          document_number: '900000008',
          verification_digit: '9',
          person_type: 'JURIDICA',
        } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.CUSTOMER_NIT_DV_MISMATCH.code,
      });
    });
  });

  describe('create() — CC sin DV', () => {
    it('leaves verification_digit as null when document_type is not NIT', async () => {
      await service.create(1, {
        first_name: 'Juan',
        last_name: 'Pérez',
        document_type: 'CC',
        document_number: '12345678',
        person_type: 'NATURAL',
      } as any);

      const data = mockPrismaService.users.create.mock.calls[0][0].data;
      expect(data.document_type).toBe('CC');
      expect(data.document_number).toBe('12345678');
      expect(data.verification_digit).toBeNull();
    });
  });

  describe('create() — documento ya existente (múltiples ubicaciones)', () => {
    it('rechaza con SYS_CONFLICT_001 y devuelve el cliente existente para elegir editar o agregar ubicación', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce({
        id: 77,
        first_name: '',
        last_name: '',
        legal_name: 'Distribuidora Andes SAS',
        email: 'compras@andes.co',
        phone: '3001112233',
        document_type: 'NIT',
        document_number: '900123456',
        person_type: 'JURIDICA',
        password: 'secret-hash',
        user_roles: [],
      });

      const error: any = await service
        .create(1, {
          legal_name: 'Distribuidora Andes SAS',
          document_type: 'NIT',
          document_number: '900123456',
          person_type: 'JURIDICA',
        } as any)
        .catch((e) => e);
      expect(error.errorCode).toBe('SYS_CONFLICT_001');
      expect(error.getResponse()).toMatchObject({
        details: {
          kind: 'document',
          existing_customer_id: 77,
          existing_customer: {
            id: 77,
            legal_name: 'Distribuidora Andes SAS',
            document_number: '900123456',
            person_type: 'JURIDICA',
            in_store: true,
          },
        },
      });
      expect(mockPrismaService.users.create).not.toHaveBeenCalled();
    });

    it('no expone columnas privadas del usuario existente', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce({
        id: 77,
        document_type: 'CC',
        document_number: '12345678',
        password: 'secret-hash',
        user_roles: [],
      });

      const error: any = await service
        .create(1, {
          first_name: 'Ana',
          last_name: 'Pérez',
          document_type: 'CC',
          document_number: '12345678',
        } as any)
        .catch((e) => e);

      const details = error.getResponse().details;
      expect(details.existing_customer.in_store).toBe(true);
      expect(details.existing_customer).not.toHaveProperty('password');
    });
  });

  describe('create() — alcance operativo de duplicados (S8)', () => {
    const build = (scope: 'STORE' | 'ORGANIZATION') =>
      new CustomersService(
        mockPrismaService as any,
        mockEventEmitter as any,
        { getOperatingScope: jest.fn().mockResolvedValue(scope) } as any,
      );

    it('QUI-1265: el correo bloquea por organización; el documento, solo por tienda', async () => {
      (mockPrismaService.users.findMany as jest.Mock).mockResolvedValue([]);
      mockPrismaService.users.findFirst
        .mockResolvedValueOnce(null) // correo libre en la organización
        .mockResolvedValueOnce({ id: 77, document_type: 'CC', document_number: '12345678', user_roles: [] });

      const error: any = await build('STORE')
        .create(1, {
          first_name: 'Ana',
          last_name: 'Pérez',
          email: 'ana@x.co',
          document_type: 'CC',
          document_number: '12345678',
        } as any)
        .catch((e) => e);

      expect(error.getResponse().details).toMatchObject({
        kind: 'document',
        existing_customer: { id: 77, in_store: true },
      });
      const hardChecks = (mockPrismaService.users.findFirst as jest.Mock).mock.calls.map(
        (c) => c[0].where,
      );
      const [byEmail, byDocument] = hardChecks;
      expect(byEmail.organization_id).toBe(100);
      expect(byEmail.store_users).toBeUndefined();
      expect(byDocument.organization_id).toBe(100);
      expect(byDocument.store_users).toEqual({ some: { store_id: 1 } });
      // La información de coincidencias sí se limita a la tienda.
      expect(
        (mockPrismaService.users.findMany as jest.Mock).mock.calls[0][0].where
          .store_users,
      ).toEqual({ some: { store_id: 1 } });
      expect(mockPrismaService.users.create).not.toHaveBeenCalled();
    });

    it('sin conflicto no consulta coincidencias extra', async () => {
      (mockPrismaService.users.findMany as jest.Mock).mockClear();
      await build('STORE').create(1, {
        first_name: 'Ana',
        last_name: 'Pérez',
        document_type: 'CC',
        document_number: '87654321',
      } as any);
      expect(mockPrismaService.users.findMany).not.toHaveBeenCalled();
    });

    it('en scope ORGANIZATION el documento también es por tienda (QUI-1265)', async () => {
      (mockPrismaService.users.findMany as jest.Mock).mockResolvedValue([]);
      await build('ORGANIZATION').create(1, {
        first_name: 'Ana',
        last_name: 'Pérez',
        document_type: 'CC',
        document_number: '12345678',
      } as any);
      const docCall = (mockPrismaService.users.findFirst as jest.Mock).mock.calls
        .map((c) => c[0].where)
        .find((w) => w.document_number);
      expect(docCall.organization_id).toBe(100);
      expect(docCall.store_users).toEqual({ some: { store_id: 1 } });
    });

    it('informa por qué datos coincide y los otros clientes que coinciden', async () => {
      (mockPrismaService.users.findMany as jest.Mock).mockResolvedValue([
        { id: 77, legal_name: 'Andes SAS', document_type: 'NIT', document_number: '900123456', email: null, store_users: [{ id: 1 }] },
        { id: 88, first_name: 'Ana', last_name: 'Pérez', document_type: 'CC', document_number: '1', email: 'compras@andes.co', store_users: [{ id: 2 }] },
        { id: 99, first_name: 'Eva', last_name: 'Ríos', document_type: 'CC', document_number: '2', email: 'compras@andes.co', store_users: [] },
      ]);
      mockPrismaService.users.findFirst
        .mockResolvedValueOnce(null) // correo: no hay en este alcance (otro mock de findMany sí)
        .mockResolvedValueOnce({ id: 77, legal_name: 'Andes SAS', document_type: 'NIT', document_number: '900123456', user_roles: [] });

      const error: any = await build('ORGANIZATION')
        .create(1, {
          legal_name: 'Andes SAS',
          person_type: 'JURIDICA',
          document_type: 'NIT',
          document_number: '900123456',
          email: 'compras@andes.co',
        } as any)
        .catch((e) => e);

      expect(error.getResponse().details).toMatchObject({
        kind: 'document',
        matched_by: ['document'],
        other_matches: [{ id: 88, display_name: 'Ana Pérez', matched_by: ['email'] }],
      });
      // Sin documento ni correo de terceros en el 409.
      expect(error.getResponse().details.other_matches).toEqual([
        { id: 88, display_name: 'Ana Pérez', matched_by: ['email'] },
      ]);
    });
  });

  describe('create() — responsabilidades fiscales + CIIU', () => {
    it('persists fiscal_responsibilities and ciiu_code verbatim', async () => {
      await service.create(1, {
        first_name: 'Acme',
        last_name: 'SAS',
        legal_name: 'Acme S.A.S',
        document_type: 'NIT',
        document_number: '900000008',
        verification_digit: '3',
        person_type: 'JURIDICA',
        fiscal_responsibilities: ['O-13', 'O-15', 'O-47'],
        ciiu_code: '4711',
      } as any);

      const data = mockPrismaService.users.create.mock.calls[0][0].data;
      expect(data.fiscal_responsibilities).toEqual(['O-13', 'O-15', 'O-47']);
      expect(data.ciiu_code).toBe('4711');
    });
  });

  describe('DTO — JURIDICA without legal_name + invalid responsabilidad', () => {
    // The service trusts the DTO layer to reject invalid payloads. Rather than
    // wiring a Nest ValidationPipe (heavy), we instantiate the DTO and run
    // class-validator's `validate()` directly so we can inspect the surfaced
    // errors. This is enough to prove the cross-field rules fire before the
    // service ever sees the data.
    it('JURIDICA without legal_name triggers JuridicaNameRule', async () => {
      const { validate } = await import('class-validator');
      const { CreateCustomerDto } = require('./dto/create-customer.dto');
      const dto = Object.assign(new CreateCustomerDto(), {
        first_name: 'Acme',
        last_name: 'SAS',
        document_type: 'NIT',
        document_number: '900000008',
        verification_digit: '3',
        person_type: 'JURIDICA',
        fiscal_responsibilities: ['O-13'],
      });

      const errors = await validate(dto as any);
      const messages = errors.flatMap((e) => Object.values(e.constraints ?? {}));
      expect(messages.some((m) => /razón social/i.test(m))).toBe(true);
    });

    it('fiscal_responsibilities with unknown codes triggers FiscalResponsibilityInCatalogRule', async () => {
      const { validate } = await import('class-validator');
      const { CreateCustomerDto } = require('./dto/create-customer.dto');
      const dto = Object.assign(new CreateCustomerDto(), {
        first_name: 'Ana',
        last_name: 'Pérez',
        document_type: 'CC',
        document_number: '12345678',
        person_type: 'NATURAL',
        fiscal_responsibilities: ['O-13', 'INVALID-CODE'],
      });

      const errors = await validate(dto as any);
      const messages = errors.flatMap((e) => Object.values(e.constraints ?? {}));
      expect(messages.some((m) => /catálogo RUT/.test(m))).toBe(true);
    });
  });

  /**
   * QUI-723 — POS finalize-sale find-or-create flow.
   *
   * The contract under test:
   *   - Match priority: email first, then exact (document_type, document_number).
   *   - Update strategy: CONSERVATIVE — only null/empty fields on the existing
   *     row get filled; never overwrite already-confirmed data.
   *   - No match: delegate to `create()` so we inherit username uniqueness,
   *     NIT/DV split, password hashing, and `customer.created` event.
   *   - `linkCustomerToStore` is called idempotently on every match.
   */
  describe('findOrCreateByEmailOrDocument — QUI-723', () => {
    const existingByEmail = {
      id: 7,
      first_name: 'Juan',
      last_name: 'Pérez',
      phone: null,
      document_type: 'CC',
      document_number: '12345678',
      email: 'juan@x.com',
      state: 'active',
      user_roles: [],
      store_users: [{ store_id: 1 }],
      addresses: [],
    };

    const existingByDocument = {
      id: 11,
      first_name: 'María',
      last_name: 'Gómez',
      phone: '+573101234567',
      document_type: 'CC',
      document_number: '99999999',
      email: 'maria@x.com',
      state: 'active',
      user_roles: [],
      store_users: [{ store_id: 1 }],
      addresses: [],
    };

    beforeEach(() => {
      // Common happy path: store exists; no email/document match unless a test
      // overrides with `mockResolvedValueOnce`.
      mockPrismaService.stores.findUnique.mockResolvedValue(mockStore);
      mockPrismaService.users.findFirst.mockResolvedValue(null);
    });

    it('matches by email and returns was_updated=false when nothing new arrives', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'juan@x.com',
      } as any);

      expect(result.was_created).toBe(false);
      expect(result.was_updated).toBe(false);
      expect(result.matched_by).toBe('email');
      expect(result.customer.id).toBe(7);
      expect(mockPrismaService.users.update).not.toHaveBeenCalled();
      expect(mockPrismaService.users.create).not.toHaveBeenCalled();
    });

    it('matches by email and fills a null phone (conservative update)', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'juan@x.com',
        phone: '+573001234567',
      } as any);

      expect(result.was_created).toBe(false);
      expect(result.was_updated).toBe(true);
      expect(result.matched_by).toBe('email');
      expect(mockPrismaService.users.update).toHaveBeenCalledTimes(1);
      const updateData = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(updateData).toEqual({ phone: '+573001234567' });
    });

    it('OVERWRITES a confirmed first_name when the request carries a different one (normalizes via toTitleCase)', async () => {
      // Per dev lead's clarified spec: matching unique identifier → edit
      // (overwrite) with the typed values. The cashier's typed name
      // becomes the new truth on the existing row.
      // buildUpdatePayload now applies the same `toTitleCase` normalization
      // that the create() path uses, so "OTRO NOMBRE" lands as "Otro Nombre".
      mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'juan@x.com',
        first_name: 'OTRO NOMBRE',
      } as any);

      expect(result.was_created).toBe(false);
      expect(result.was_updated).toBe(true);
      expect(result.matched_by).toBe('email');
      expect(mockPrismaService.users.update).toHaveBeenCalledTimes(1);
      const updateData = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(updateData).toEqual({ first_name: 'Otro Nombre' });
    });

    it('skips update + email when the cashier re-tipes the same values (diff is empty)', async () => {
      // Regression for the bug where the form reset between sales caused
      // a re-resolve with the same data to fire customer.updated and email
      // the customer with "Actualizamos tus datos" even though nothing
      // changed. With the diff-aware buildUpdatePayload, no field changes
      // → empty payload → no update → no event → no email.
      mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

      // existingByEmail.first_name = 'Juan', .last_name = 'Pérez'
      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'juan@x.com',
        first_name: 'juan',       // normalizes to 'Juan' — matches existing
        last_name: 'pérez',      // normalizes to 'Pérez' — matches existing
      } as any);

      expect(result.was_created).toBe(false);
      expect(result.was_updated).toBe(false);
      expect(result.matched_by).toBe('email');
      expect(mockPrismaService.users.update).not.toHaveBeenCalled();
    });

    it('matches by exact (document_type, document_number) when no email matches', async () => {
      // DTO has no email → email-lookup branch is skipped. The only
      // `findFirst` call comes from `findByDocumentInOrganization`.
      mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByDocument);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        document_type: 'CC',
        document_number: '99999999',
        phone: '+573109999999',
      } as any);

      expect(result.was_created).toBe(false);
      expect(result.matched_by).toBe('document');
      expect(result.customer.id).toBe(11);
      // Overwrite semantics: every non-empty DTO field lands in the
      // Per lead's clarified spec: the document pair is one of the
      // unique IDs that drove the match — it is NOT overwritten. Only
      // the "other fields" (first_name, last_name, phone) get
      // written back. The cashier typed phone, so phone lands in the
      // payload; the typed document pair is ignored on purpose.
      expect(result.was_updated).toBe(true);
      const updateData = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(updateData).toEqual({ phone: '+573109999999' });
    });

    it('does NOT match by document when document_type differs (CC 123 ≠ NIT 123)', async () => {
      // Both lookups return null → falls through to `create()`.
      mockPrismaService.users.findFirst.mockResolvedValue(null);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        document_type: 'NIT',
        document_number: '123',
        first_name: 'Acme',
        last_name: 'SAS',
        person_type: 'JURIDICA',
      } as any);

      expect(result.was_created).toBe(true);
      expect(result.was_updated).toBe(false);
      expect(result.matched_by).toBe(null);
      // create() is invoked with the original storeId.
      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
    });

    it('delegates to create() when nothing matches and returns was_created=true', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(null);

      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'nuevo@x.com',
        first_name: 'Nuevo',
        last_name: 'Cliente',
        document_type: 'CC',
        document_number: '88888888',
        person_type: 'NATURAL',
      } as any);

      expect(result.was_created).toBe(true);
      expect(result.was_updated).toBe(false);
      expect(result.matched_by).toBe(null);
      expect(result.customer.id).toBe(42); // from the create() mock
      expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
    });

    describe('QUI-1051 — never creates a blank customer', () => {
      it.each([
        ['name_only without any name', { name_only: true }],
        [
          'name_only with whitespace-only names',
          { name_only: true, first_name: '   ', last_name: '   ' },
        ],
        ['an empty body', {}],
        ['only a phone', { phone: '+573001234567' }],
        ['a whitespace-only document number', { document_type: 'CC', document_number: '  ' }],
      ])('rejects %s with 422 and creates nothing', async (_label, dto) => {
        await expect(
          service.findOrCreateByEmailOrDocument(1, dto as any),
        ).rejects.toMatchObject({
          errorCode: 'SYS_VALIDATION_001',
        });
        expect(mockPrismaService.users.create).not.toHaveBeenCalled();
        expect(mockPrismaService.users.findMany).not.toHaveBeenCalled();
      });

      it('says the name is required when name_only arrives without a name', async () => {
        await expect(
          service.findOrCreateByEmailOrDocument(1, {
            name_only: true,
            first_name: ' ',
          } as any),
        ).rejects.toThrow('El nombre del cliente es obligatorio');
      });

      it.each([
        ['only an email', { email: 'solo@x.com' }],
        ['a document number without type', { document_number: '12345678' }],
        [
          'a JURIDICA with only legal_name',
          { legal_name: 'Acme SAS', person_type: 'JURIDICA' },
        ],
      ])('does not reject %s', async (_label, dto) => {
        mockPrismaService.users.findFirst.mockResolvedValue(null);
        mockPrismaService.users.findMany.mockResolvedValue([]);

        await service
          .findOrCreateByEmailOrDocument(1, dto as any)
          .catch((err) => {
            expect(err?.errorCode).not.toBe('SYS_VALIDATION_001');
          });
        expect(mockPrismaService.stores.findUnique).toHaveBeenCalled();
      });

      it('still creates a name-only customer when a real name arrives', async () => {
        mockPrismaService.users.findFirst.mockResolvedValue(null);
        mockPrismaService.users.findMany.mockResolvedValue([]);

        const result = await service.findOrCreateByEmailOrDocument(1, {
          name_only: true,
          first_name: 'Ana',
        } as any);

        expect(result.was_created).toBe(true);
        expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
      });
    });

    // QUI-1052 — el match por nombre en la caja ignoraba tildes: "Ana Lucia
    // Gomez" creaba un duplicado de "Ana Lucía Gómez". Ahora compara con
    // `public.immutable_unaccent` (mismo criterio del buscador del POS:
    // pliega tildes y preserva ñ/Ñ, F-079).
    describe('QUI-1052 — homónimos por nombre ignorando tildes', () => {
      const resolveNameOnly = (first_name: string) =>
        service.findOrCreateByEmailOrDocument(1, {
          name_only: true,
          first_name,
        } as any);

      it('compara con immutable_unaccent y no con equals insensible a mayúsculas', async () => {
        mockPrismaService.$queryRaw.mockResolvedValue([]);

        await resolveNameOnly('Ana Lucia Gomez');

        const call = (mockPrismaService.$queryRaw as jest.Mock).mock.calls[0][0];
        const sqlText = (call.strings as string[]).join(' ? ').toLowerCase();

        // Función calificada por esquema: production la tiene en public.
        expect(sqlText).toContain('public.immutable_unaccent');
        expect(sqlText).toContain('btrim(u.first_name)');
        // Igualdad exacta (QUI-734), nunca subcadena.
        expect(sqlText).not.toContain('like');
        // Se filtra por organización y se excluyen archivados.
        expect(sqlText).toContain('organization_id');
        expect(sqlText).toContain("'archived'");
        expect(call.values).toContain(100);
        // QUI-1265: solo homónimos de esta tienda.
        expect(sqlText).toContain('su.store_id');
        expect(call.values).toContain('Ana Lucia Gomez');
      });

      it('reutiliza el cliente existente aunque el cajero omita las tildes', async () => {
        mockPrismaService.$queryRaw.mockResolvedValue([{ id: 77 }]);
        mockPrismaService.users.findMany.mockResolvedValue([
          { id: 77, first_name: 'Ana Lucía', last_name: 'Gómez' },
        ]);

        const result = await resolveNameOnly('Ana Lucia');

        expect(result.matched_by).toBe('name');
        expect(result.was_created).toBe(false);
        expect(mockPrismaService.users.create).not.toHaveBeenCalled();
      });

      it('sigue lanzando 409 cuando hay dos homónimos', async () => {
        mockPrismaService.$queryRaw.mockResolvedValue([{ id: 77 }, { id: 88 }]);
        mockPrismaService.users.findMany.mockResolvedValue([
          { id: 77, first_name: 'Ana Lucía', last_name: 'Gómez' },
          { id: 88, first_name: 'Ana', last_name: 'Gomez' },
        ]);

        const error: any = await resolveNameOnly('Ana Lucia').catch((e) => e);

        expect(error.errorCode).toBe('SYS_CONFLICT_001');
        expect(mockPrismaService.users.create).not.toHaveBeenCalled();
      });

      it('filtra por nombre Y apellido cuando el cajero escribe los dos', async () => {
        mockPrismaService.$queryRaw.mockResolvedValue([]);

        await service.findOrCreateByEmailOrDocument(1, {
          name_only: true,
          first_name: 'Ana Lucia',
          last_name: 'Gomez',
        } as any);

        const call = (mockPrismaService.$queryRaw as jest.Mock).mock.calls[0][0];
        const sqlText = (call.strings as string[]).join(' ? ').toLowerCase();

        expect(sqlText).toContain('btrim(u.first_name)');
        expect(sqlText).toContain('btrim(u.last_name)');
        expect(call.values).toContain('Ana Lucia');
        expect(call.values).toContain('Gomez');
      });

      it('crea el cliente cuando no hay coincidencias', async () => {
        mockPrismaService.$queryRaw.mockResolvedValue([]);

        const result = await resolveNameOnly('Ana Lucia');

        expect(result.was_created).toBe(true);
        expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
      });
    });

    it('accepts non-canonical document_number on the resolve path (no DocumentNumberMatchesType)', async () => {
      // Regression — the cashier typed `33001521212` (11 digits) for CC,
      // which the strict `@DocumentNumberMatchesType()` on CreateCustomerDto
      // rejected (CC regex is `^\d{6,10}$`). ResolveCustomerDto intentionally
      // skips that decorator so the lookup can still proceed.
      mockPrismaService.users.findFirst.mockResolvedValue(null);

      // 11-digit number that fails CC strict validation but is a valid lookup key.
      const result = await service.findOrCreateByEmailOrDocument(1, {
        email: 'largo@x.com',
        first_name: 'C',
        last_name: 'L',
        document_type: 'CC',
        document_number: '33001521212',
      } as any);

      expect(result.was_created).toBe(true);
      expect(result.matched_by).toBe(null);
    });

    describe('PAVS3 — backfill de documento en match por email/nombre', () => {
      const existingNoDoc = {
        id: 9,
        first_name: 'Andres',
        last_name: 'Meza',
        phone: '3007858751',
        document_type: null,
        document_number: null,
        email: 'andres@x.com',
        state: 'active',
        user_roles: [],
        store_users: [{ store_id: 1 }],
        addresses: [],
      };

      it('rellena tipo+numero cuando el match fue por email y el doc esta vacio', async () => {
        mockPrismaService.users.findFirst.mockResolvedValueOnce(existingNoDoc);

        const result = await service.findOrCreateByEmailOrDocument(1, {
          email: 'andres@x.com',
          first_name: 'Andres',
          last_name: 'Meza',
          document_type: 'CC',
          document_number: '1119392217',
        } as any);

        expect(result.was_created).toBe(false);
        expect(result.was_updated).toBe(true);
        expect(result.matched_by).toBe('email');
        expect(result.document_conflict).toBe(false);
        const updateData = mockPrismaService.users.update.mock.calls[0][0].data;
        expect(updateData).toEqual({
          document_type: 'CC',
          document_number: '1119392217',
        });
        expect(result.customer.document_number).toBe('1119392217');
      });

      it('no escribe nada cuando el documento traido es el mismo guardado', async () => {
        mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

        const result = await service.findOrCreateByEmailOrDocument(1, {
          email: 'juan@x.com',
          document_type: 'CC',
          document_number: '12345678',
        } as any);

        expect(result.was_created).toBe(false);
        expect(result.was_updated).toBe(false);
        expect(result.document_conflict).toBe(false);
        expect(mockPrismaService.users.update).not.toHaveBeenCalled();
      });

      it('NO sobreescribe un documento distinto y reporta document_conflict', async () => {
        mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

        const result = await service.findOrCreateByEmailOrDocument(1, {
          email: 'juan@x.com',
          document_type: 'CC',
          document_number: '99999999',
        } as any);

        expect(result.was_created).toBe(false);
        expect(result.was_updated).toBe(false);
        expect(result.document_conflict).toBe(true);
        expect(mockPrismaService.users.update).not.toHaveBeenCalled();
        expect(result.customer.document_number).toBe('12345678');
      });

      it('normaliza antes de comparar (puntos y espacios no disparan conflicto)', async () => {
        mockPrismaService.users.findFirst.mockResolvedValueOnce(existingByEmail);

        const result = await service.findOrCreateByEmailOrDocument(1, {
          email: 'juan@x.com',
          document_type: 'cc',
          document_number: '12.345.678',
        } as any);

        expect(result.document_conflict).toBe(false);
        expect(mockPrismaService.users.update).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * QUI-723 — coverage for every Colombian DIAN document type.
   *
   * Regression for the bug where `ResolveCustomerDto` only declared the
   * basic identity fields, so the global `ValidationPipe` rejected
   * `person_type`, `tax_regime`, `fiscal_responsibilities`, `ciiu_code`,
   * `is_withholding_agent` with `"property X should not exist"`. After
   * the DTO fix, every type must create with its full payload.
   *
   * Each test feeds the right shape for the type:
   *   - NATURAL types (CC, CE, TI, RC, PA, PEP, PPT, DIE, NUIP) send
   *     first_name + last_name, no persona-specific fields.
   *   - NIT sends `person_type: JURIDICA` plus `tax_regime` and
   *     `ciiu_code` so the post-create customer record is
   *     DIAN-grade (required for electronic invoicing).
   *
   * Note: written as individual `it()` blocks instead of `it.each` —
   * jest-each binds the per-iteration `done` callback into the trailing
   * tuple slot for async handlers in some versions, which corrupted
   * the payload shape during the first iteration.
   */
  describe('findOrCreateByEmailOrDocument — all DIAN document types', () => {
    const now = Date.now();

    const cases: Array<{
      type: string;
      number: string;
      person: string;
      taxRegime?: string;
      ciiuCode?: string;
    }> = [
      { type: 'CC', number: '12345678', person: 'NATURAL' },
      { type: 'CE', number: '87654321', person: 'NATURAL' },
      { type: 'NIT', number: '900123456', person: 'JURIDICA', taxRegime: 'COMUN', ciiuCode: '4711' },
      { type: 'TI', number: '12345678901', person: 'NATURAL' },
      { type: 'RC', number: '12345678901', person: 'NATURAL' },
      { type: 'PA', number: 'AB123456', person: 'NATURAL' },
      { type: 'PEP', number: '123456789', person: 'NATURAL' },
      { type: 'PPT', number: '123456789', person: 'NATURAL' },
      { type: 'DIE', number: 'AB12345678', person: 'NATURAL' },
      { type: 'NUIP', number: '12345678901', person: 'NATURAL' },
    ];

    for (const c of cases) {
      it(`creates a customer for type=${c.type}`, async () => {
        const payload: Record<string, unknown> = {
          email: `create-${c.type.toLowerCase()}-${now}-${c.type}@x.com`,
          first_name: `Test ${c.type}`,
          last_name: 'AllTypes',
          document_type: c.type,
          document_number: c.number,
          person_type: c.person,
        };
        if (c.taxRegime) payload.tax_regime = c.taxRegime;
        if (c.ciiuCode) payload.ciiu_code = c.ciiuCode;

        const result = await service.findOrCreateByEmailOrDocument(
          1,
          payload as any,
        );

        expect(result.was_created).toBe(true);
        expect(result.was_updated).toBe(false);
        expect(result.matched_by).toBe(null);
        expect(result.customer.document_type).toBe(c.type);
        expect(result.customer.document_number).toBe(c.number);
        expect(result.customer.person_type).toBe(c.person);
        if (c.taxRegime) expect(result.customer.tax_regime).toBe(c.taxRegime);
        if (c.ciiuCode) expect(result.customer.ciiu_code).toBe(c.ciiuCode);
        expect(mockPrismaService.users.create).toHaveBeenCalledTimes(1);
        const createCall = mockPrismaService.users.create.mock.calls[0][0];
        expect(createCall.data.document_type).toBe(c.type);
        expect(createCall.data.document_number).toBe(c.number);
        expect(createCall.data.person_type).toBe(c.person);
        if (c.taxRegime) expect(createCall.data.tax_regime).toBe(c.taxRegime);
        if (c.ciiuCode) expect(createCall.data.ciiu_code).toBe(c.ciiuCode);
      });
    }
  });

  // QUI-808 — este describe vivía FUERA del describe raíz (a partir de aquí
  // era un segundo `describe` de nivel superior), por lo que no veía
  // `mockPrismaService` ni `service`: TS2304 x10, y la suite entera no
  // corría estas pruebas. Se anida aquí para compartir el mismo scope que
  // los defines arriba (`beforeEach`, mocks, `service`).
  /**
   * QUI-808 — el card de resumen del cliente (Última compra / Pedidos /
   * Gasto total / Ticket promedio) en /admin/customers/:id leía siempre
   * undefined. Causa: findOne() no agregaba stats de orders. El fix
   * agrega un `groupBy` por `customer_id` y une los stats al usuario.
   */
  describe('CustomersService — findOne (QUI-808 customer summary stats)', () => {
    const STORE_ID = 7;
    const CUSTOMER_ID = 302;

    const makeUser = (overrides: any = {}) => ({
      id: CUSTOMER_ID,
      first_name: 'Adelin',
      last_name: 'Toro',
      email: 'adelin@vendix.com',
      state: 'active',
      addresses: [],
      ...overrides,
    });

    // El `mockImplementation` de un test sobrevive a `clearAllMocks`: se
    // limpia aquí para que el doble de órdenes no se filtre a otros bloques.
    afterEach(() => {
      mockPrismaService.orders.groupBy.mockReset();
      mockPrismaService.orders.findFirst.mockReset();
    });

    /**
     * Doble de `orders` que interpreta el `where` (store, cliente y estado) y
     * el `orderBy` como lo haría Postgres. Así los números esperados salen de
     * las órdenes del cliente y no de un `mockResolvedValue` escrito a mano.
     */
    type FakeOrder = {
      id: number;
      store_id: number;
      customer_id: number;
      state: string;
      grand_total: number | null;
      created_at: Date;
    };

    const matchesWhere = (order: FakeOrder, where: any): boolean => {
      if (where?.store_id !== undefined && order.store_id !== where.store_id) {
        return false;
      }
      if (
        where?.customer_id !== undefined &&
        order.customer_id !== where.customer_id
      ) {
        return false;
      }
      const state = where?.state;
      if (typeof state === 'string') return order.state === state;
      if (state?.notIn && state.notIn.includes(order.state)) return false;
      if (state?.in && !state.in.includes(order.state)) return false;
      return true;
    };

    const sortByOrderBy = (rows: FakeOrder[], orderBy: any): FakeOrder[] => {
      const keys: Array<Record<string, 'asc' | 'desc'>> = orderBy
        ? [].concat(orderBy)
        : [];
      return [...rows].sort((a: any, b: any) => {
        for (const key of keys) {
          const [field, dir] = Object.entries(key)[0];
          const diff = Number(a[field]) - Number(b[field]);
          if (diff !== 0) return dir === 'desc' ? -diff : diff;
        }
        return 0;
      });
    };

    const useFakeOrders = (orders: FakeOrder[]) => {
      mockPrismaService.orders.groupBy.mockImplementation(async (args: any) => {
        const rows = orders.filter((o) => matchesWhere(o, args.where));
        if (rows.length === 0) return [];
        const totals = rows
          .map((o) => o.grand_total)
          .filter((v): v is number => v !== null);
        return [
          {
            customer_id: CUSTOMER_ID,
            _count: { id: rows.length },
            _sum: {
              grand_total: totals.length
                ? totals.reduce((acc, v) => acc + v, 0)
                : null,
            },
            _max: {
              created_at: new Date(
                Math.max(...rows.map((o) => o.created_at.getTime())),
              ),
            },
          },
        ];
      });
      mockPrismaService.orders.findFirst.mockImplementation(
        async (args: any) => {
          const rows = orders.filter((o) => matchesWhere(o, args.where));
          return sortByOrderBy(rows, args.orderBy)[0] ?? null;
        },
      );
    };

    let nextOrderId = 0;
    const order = (
      state: string,
      grand_total: number | null,
      created_at: Date,
    ): FakeOrder => ({
      id: ++nextOrderId,
      store_id: STORE_ID,
      customer_id: CUSTOMER_ID,
      state,
      grand_total,
      created_at,
    });

    const EXCLUDED_STATES = ['cancelled', 'draft', 'refunded'];

    it('agrega total_orders, total_spend, last_order_date y last_order_total', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
      useFakeOrders([
        order('finished', 200000, new Date('2026-07-01T10:00:00Z')),
        order('finished', 250000, new Date('2026-08-15T10:00:00Z')),
        order('shipped', 300000, new Date('2026-08-01T10:00:00Z')),
      ]);

      const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.total_orders).toBe(3);
      expect(result.total_spend).toBe(750000);
      expect(result.last_order_date).toEqual(new Date('2026-08-15T10:00:00Z'));
      expect(result.last_order_total).toBe(250000);
      expect(result.id).toBe(CUSTOMER_ID);
      // La query debe estar escopada por store + customer.
      expect(mockPrismaService.orders.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: STORE_ID,
            customer_id: CUSTOMER_ID,
          }),
        }),
      );
    });

    it('el where de las stats excluye cancelled, refunded y draft', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
      useFakeOrders([]);

      await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(mockPrismaService.orders.groupBy).toHaveBeenCalledTimes(1);
      const groupByWhere =
        mockPrismaService.orders.groupBy.mock.calls[0][0].where;
      expect(groupByWhere).toMatchObject({
        store_id: STORE_ID,
        customer_id: CUSTOMER_ID,
      });
      expect([...groupByWhere.state.notIn].sort()).toEqual(EXCLUDED_STATES);

      // La última compra sale del mismo universo de órdenes válidas.
      expect(mockPrismaService.orders.findFirst).toHaveBeenCalledTimes(1);
      const lastOrderWhere =
        mockPrismaService.orders.findFirst.mock.calls[0][0].where;
      expect(lastOrderWhere).toMatchObject({
        store_id: STORE_ID,
        customer_id: CUSTOMER_ID,
      });
      expect([...lastOrderWhere.state.notIn].sort()).toEqual(EXCLUDED_STATES);
    });

    it('cliente con solo órdenes canceladas, reembolsadas o borrador da 0 · 0 · Sin compras', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
      useFakeOrders([
        order('cancelled', 1_500_000, new Date('2026-10-01T10:00:00Z')),
        order('cancelled', 800_000, new Date('2026-10-05T10:00:00Z')),
        order('refunded', 450_000, new Date('2026-10-10T10:00:00Z')),
        order('draft', 90_000, new Date('2026-10-20T10:00:00Z')),
      ]);

      const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.total_orders).toBe(0);
      expect(result.total_spend).toBe(0);
      expect(result.last_order_date).toBeNull();
      expect(result.last_order_total).toBeNull();
    });

    /**
     * Clientes reales del reporte de QA (12-nov, Vendix Electronics). Cada
     * caso reparte el gasto entre sus órdenes; la orden más reciente de todas
     * es una excluida, y la última válida es la última de `valid`.
     *
     * Camila Rojas: la columna de QA «sin canceladas / reembolsadas» deja su
     * borrador dentro (16 · $58.367.960). La regla también excluye `draft`,
     * así que son 15 pedidos y el gasto baja en el total del borrador, que el
     * reporte no trae: se asume $1.250.000.
     */
    const CAMILA_DRAFT_TOTAL = 1_250_000;
    type QaCase = {
      name: string;
      /** Órdenes por estado que sí cuentan como compra. */
      valid: Record<string, number>;
      /** Órdenes por estado excluido (cancelled / refunded / draft). */
      excluded: Record<string, number>;
      grossSpend: number;
      validSpend: number;
      expectedOrders: number;
    };
    const QA_CASES: QaCase[] = [
      {
        name: 'Edwin Amnin (315)',
        valid: { finished: 29, processing: 2, pending_payment: 2, shipped: 1 },
        excluded: { cancelled: 15 },
        grossSpend: 152_238_137,
        validSpend: 109_520_144,
        expectedOrders: 34,
      },
      {
        name: 'jose lopez (325)',
        valid: { finished: 8, pending_payment: 2, shipped: 1 },
        excluded: { refunded: 3, cancelled: 2 },
        grossSpend: 46_131_041,
        validSpend: 32_463_873,
        expectedOrders: 11,
      },
      {
        name: 'Camila Rojas (302)',
        valid: { finished: 14, shipped: 1 },
        excluded: { cancelled: 1, draft: 1 },
        grossSpend: 61_365_960,
        validSpend: 58_367_960 - CAMILA_DRAFT_TOTAL,
        expectedOrders: 15,
      },
    ];

    /** Reparte `total` en `n` montos enteros: n-1 iguales y el resto al final. */
    const splitAmount = (total: number, n: number): number[] => {
      const base = Math.floor(total / n);
      return Array.from({ length: n }, (_, i) =>
        i === n - 1 ? total - base * (n - 1) : base,
      );
    };

    const buildOrders = (
      byState: Record<string, number>,
      spend: number,
      startUtc: number,
    ): FakeOrder[] => {
      const states = Object.entries(byState).flatMap(([state, n]) =>
        Array.from({ length: n }, () => state),
      );
      const amounts = splitAmount(spend, states.length);
      const DAY = 24 * 60 * 60 * 1000;
      return states.map((state, i) =>
        order(state, amounts[i], new Date(startUtc + i * DAY)),
      );
    };

    it.each(QA_CASES)(
      'caso mixto de QA $name: cuenta solo las órdenes válidas',
      async ({ valid, excluded, grossSpend, validSpend, expectedOrders }) => {
        const validOrders = buildOrders(
          valid,
          validSpend,
          Date.UTC(2026, 0, 1),
        );
        // Las excluidas empiezan después de la última válida: la orden más
        // reciente del cliente es una cancelada/reembolsada/borrador.
        const excludedOrders = buildOrders(
          excluded,
          grossSpend - validSpend,
          Date.UTC(2026, 10, 1),
        );
        const lastValid = validOrders[validOrders.length - 1];

        mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
        useFakeOrders([...validOrders, ...excludedOrders]);

        const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

        expect(result.total_orders).toBe(expectedOrders);
        expect(result.total_spend).toBe(validSpend);
        expect(result.last_order_date).toEqual(lastValid.created_at);
        expect(result.last_order_total).toBe(lastValid.grand_total);
      },
    );

    it('cliente sin órdenes devuelve 0 / null sin NaN', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
      useFakeOrders([]);

      const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.total_orders).toBe(0);
      expect(result.total_spend).toBe(0);
      expect(result.last_order_date).toBeNull();
      expect(result.last_order_total).toBeNull();
    });

    it('SQL devuelve null en _sum → total_spend queda en 0, no null', async () => {
      // Edge case: cliente con órdenes pero todas con grand_total NULL
      // (descuentos al 100%, cortesías, etc.). SUM en Postgres ignora
      // NULL, así que el resultado es null, no 0. El fallback `?? 0` lo
      // convierte a 0 para que el frontend no reciba null.
      mockPrismaService.users.findFirst.mockResolvedValue(makeUser());
      useFakeOrders([
        order('finished', null, new Date('2026-08-01T10:00:00Z')),
        order('finished', null, new Date('2026-08-02T10:00:00Z')),
      ]);

      const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.total_orders).toBe(2);
      expect(result.total_spend).toBe(0); // null → 0, no null
      expect(result.last_order_date).toEqual(new Date('2026-08-02T10:00:00Z'));
      expect(result.last_order_total).toBe(0);
    });

    it('devuelve avatar_url firmado para que la ficha muestre la foto', async () => {
      const KEY = 'organizations/o/users/302/avatars/a.webp';
      const s3 = {
        signUrl: jest.fn(async (key: string) => `https://bucket.s3/${key}?sig`),
      };
      const withS3 = new CustomersService(
        mockPrismaService as any,
        mockEventEmitter as any,
        undefined,
        s3 as any,
      );
      mockPrismaService.users.findFirst.mockResolvedValue(
        makeUser({ avatar_url: KEY }),
      );
      mockPrismaService.orders.groupBy.mockResolvedValue([]);

      const result: any = await withS3.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.avatar_url).toBe(`https://bucket.s3/${KEY}?sig`);
      expect(s3.signUrl).toHaveBeenCalledWith(KEY);
    });

    it('sin foto avatar_url queda null', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(
        makeUser({ avatar_url: null }),
      );
      mockPrismaService.orders.groupBy.mockResolvedValue([]);

      const result: any = await service.findOne(STORE_ID, CUSTOMER_ID);

      expect(result.avatar_url).toBeNull();
    });
  });

  /**
   * Nueva factura precarga la dirección FISCAL del cliente. `addresses` sigue
   * siendo sólo shipping (contrato de POS/checkout/despacho); `billing_address`
   * se agrega aparte: billing primaria, si no la más reciente, o null.
   */
  describe('CustomersService — billing_address en las lecturas', () => {
    const ship = (id: number, is_primary = false) => ({
      id,
      type: 'shipping',
      is_primary,
      address_line1: `Envío ${id}`,
      city: 'Bogotá',
      country_code: 'CO',
    });
    const bill = (id: number, is_primary = false) => ({
      id,
      type: 'billing',
      is_primary,
      address_line1: `Fiscal ${id}`,
      address_line2: null,
      city: 'Medellín',
      state_province: 'Antioquia',
      country_code: 'CO',
      postal_code: null,
      municipality_code: '05001',
      phone_number: null,
      latitude: null,
    });

    it('findAll: una sola consulta trae shipping+billing; addresses queda sólo shipping', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([
        { id: 1, addresses: [ship(10, true), bill(11), bill(12, true), ship(13)] },
        { id: 2, addresses: [ship(20, true)] },
      ]);
      mockPrismaService.users.count.mockResolvedValue(2);

      const result = await service.findAll(7, {});

      const include = mockPrismaService.users.findMany.mock.calls[0][0].include;
      expect(include.addresses.where).toEqual({
        type: { in: ['shipping', 'billing'] },
        OR: [{ store_id: 7 }, { store_id: null }],
      });
      expect(include.addresses.orderBy).toEqual({ is_primary: 'desc' });

      const [first, second] = result.data as any[];
      expect(first.addresses.map((a: any) => a.id)).toEqual([10, 13]);
      expect(first.billing_address).toEqual({
        id: 12,
        address_line1: 'Fiscal 12',
        address_line2: null,
        city: 'Medellín',
        state_province: 'Antioquia',
        country_code: 'CO',
        postal_code: null,
        municipality_code: '05001',
        phone_number: null,
        type: 'billing',
        is_primary: true,
      });
      expect(second.addresses.map((a: any) => a.id)).toEqual([20]);
      expect(second.billing_address).toBeNull();
      expect(result.meta.total).toBe(2);
    });

    it('findAll: ordena por último editado (updated_at desc, nulos al final)', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([]);
      mockPrismaService.users.count.mockResolvedValue(0);

      await service.findAll(7, {});

      const args = mockPrismaService.users.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([
        { updated_at: { sort: 'desc', nulls: 'last' } },
        { id: 'desc' },
      ]);
    });

    it('findAll: filtra por departamento y ciudad en cualquier dirección del cliente', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([]);
      mockPrismaService.users.count.mockResolvedValue(0);

      await service.findAll(7, {
        state_province: 'Antioquia',
        city: 'Medellín',
      });

      const where = mockPrismaService.users.findMany.mock.calls[0][0].where;
      expect(where.addresses).toEqual({
        some: {
          OR: [{ store_id: 7 }, { store_id: null }],
          state_province: { equals: 'Antioquia', mode: 'insensitive' },
          city: { equals: 'Medellín', mode: 'insensitive' },
        },
      });
      // count must use the same filter so pagination matches the list.
      expect(mockPrismaService.users.count.mock.calls[0][0].where).toBe(where);
      // Tenant scope stays in place.
      expect(where.store_users).toEqual({ some: { store_id: 7 } });
    });

    it('findAll: solo departamento filtra sin ciudad; sin filtros no toca addresses', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([]);
      mockPrismaService.users.count.mockResolvedValue(0);

      await service.findAll(7, { state_province: '  Antioquia ' });
      await service.findAll(7, { state_province: '', city: '   ' });

      const [withDept, none] = mockPrismaService.users.findMany.mock.calls;
      expect(withDept[0].where.addresses).toEqual({
        some: {
          OR: [{ store_id: 7 }, { store_id: null }],
          state_province: { equals: 'Antioquia', mode: 'insensitive' },
        },
      });
      expect(none[0].where.addresses).toBeUndefined();
    });

    it('findAll: la búsqueda también encuentra por nombre de sede, sin soltar el scope de tienda', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([]);
      mockPrismaService.users.count.mockResolvedValue(0);

      await service.findAll(7, { search: 'Sede Norte' });

      const where = mockPrismaService.users.findMany.mock.calls[0][0].where;
      expect(where.store_users).toEqual({ some: { store_id: 7 } });
      expect(where.OR).toContainEqual({
        addresses: {
          some: {
            type: 'shipping',
            OR: [{ store_id: 7 }, { store_id: null }],
            label: { contains: 'Sede Norte', mode: 'insensitive' },
          },
        },
      });
      // count usa el mismo where: la paginación sigue cuadrando.
      expect(mockPrismaService.users.count.mock.calls[0][0].where).toBe(where);
    });

    it('todas las lecturas de clientes piden las direcciones de la tienda o sin tienda', async () => {
      const own = { OR: [{ store_id: 7 }, { store_id: null }] };
      mockPrismaService.users.findMany.mockResolvedValue([]);
      mockPrismaService.users.findFirst.mockResolvedValue({ id: 5, store_users: [], addresses: [] });
      mockPrismaService.orders.groupBy.mockResolvedValue([]);

      await service.findOne(7, 5);
      await service.findByDocumentInOrganization(100, '1020304050', 'CC', 7);
      for (const [args] of mockPrismaService.users.findFirst.mock.calls) {
        expect(args.include.addresses.where).toMatchObject(own);
      }

      mockPrismaService.orders.groupBy.mockResolvedValue([
        { customer_id: 5, _count: { _all: 2 } },
      ]);
      await service.getTopCustomers(7);
      await service.findCustomerCitiesForAgent(7, [5]);
      const [[top], [cities]] = mockPrismaService.users.findMany.mock.calls;
      expect(top.include.addresses.where).toMatchObject(own);
      expect(cities.select.addresses.where).toMatchObject(own);
    });

    it('sin billing primaria toma la más reciente', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue({
        id: 5,
        addresses: [bill(30), bill(31)],
      });
      mockPrismaService.orders.groupBy.mockResolvedValue([]);

      const result: any = await service.findOne(7, 5);

      expect(result.billing_address.id).toBe(31);
      expect(result.addresses).toEqual([]);
    });

    it('findByDocumentInOrganization (lookup por documento) también expone billing_address', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue({
        id: 6,
        store_users: [],
        addresses: [ship(40, true), bill(41, true)],
      });

      const result = await service.findByDocumentInOrganization(100, '1020304050', 'CC');

      expect(result.addresses.map((a: any) => a.id)).toEqual([40]);
      expect(result.billing_address.id).toBe(41);
    });

    it('findByDocumentInOrganization sin coincidencia sigue devolviendo null', async () => {
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      await expect(
        service.findByDocumentInOrganization(100, '1020304050', 'CC'),
      ).resolves.toBeNull();
    });
  });

  /**
   * B1 — `update()` no persistía `document_number`/`document_type` para
   * ningún tipo de documento salvo NIT: `nextDocumentNumber` arrancaba
   * `undefined` y solo se asignaba dentro de la rama NIT, así que
   * `prisma.users.update()` (que omite el campo cuando es `undefined`) nunca
   * escribía el número nuevo para CC/CE/PA/TI/PEP/PPT. La FE seguía
   * mostrando el documento viejo (CC) tras editar.
   */
  describe('CustomersService — update() B1 document persistence', () => {
    const STORE_ID = 1;
    const CUSTOMER_ID = 55;

    const makeExistingUser = (overrides: any = {}) => ({
      id: CUSTOMER_ID,
      organization_id: 100,
      first_name: 'Juan',
      last_name: 'Pérez',
      person_type: 'NATURAL',
      document_type: 'CC',
      document_number: '111',
      verification_digit: null,
      tax_regime: null,
      state: 'active',
      addresses: [],
      ...overrides,
    });

    beforeEach(() => {
      // `findOne()` reads `orders.groupBy` for the stats card; not under test
      // here, so it always resolves empty.
      mockPrismaService.orders.groupBy.mockResolvedValue([]);
    });

    it('CC→CE con número nuevo persiste el número (bug B1)', async () => {
      mockPrismaService.users.findFirst
        // 1st call: `findOne()` loads the existing customer.
        .mockResolvedValueOnce(makeExistingUser())
        // 2nd call: `findByDocumentInOrganization()` conflict check — no match.
        .mockResolvedValueOnce(null);

      await service.update(STORE_ID, CUSTOMER_ID, {
        document_type: 'CE',
        document_number: '222',
      } as any);

      expect(mockPrismaService.users.update).toHaveBeenCalledTimes(1);
      const data = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(data.document_type).toBe('CE');
      expect(data.document_number).toBe('222');
      // No era NIT antes ni ahora: sin DV que limpiar, pero el campo se
      // reafirma en null (no queda un DV huérfano de un NIT previo).
      expect(data.verification_digit).toBeNull();
      // Editar marca updated_at para que el listado lo suba al tope.
      expect(data.updated_at).toBeInstanceOf(Date);
    });

    it('cambio a NIT calcula y persiste el DV', async () => {
      mockPrismaService.users.findFirst
        .mockResolvedValueOnce(makeExistingUser())
        .mockResolvedValueOnce(null);

      // computeNitDv('900000008') = '3' (verificado en los specs de create()).
      await service.update(STORE_ID, CUSTOMER_ID, {
        document_type: 'NIT',
        document_number: '900000008',
        verification_digit: '3',
        person_type: 'JURIDICA',
        legal_name: 'Acme S.A.S',
      } as any);

      const data = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(data.document_type).toBe('NIT');
      expect(data.document_number).toBe('900000008');
      expect(data.verification_digit).toBe('3');
    });

    it('update sin cambiar el documento no pisa document_number/document_type', async () => {
      mockPrismaService.users.findFirst.mockResolvedValueOnce(
        makeExistingUser(),
      );

      await service.update(STORE_ID, CUSTOMER_ID, {
        phone: '3001234567',
      } as any);

      // Sin `document_type`/`document_number` en el DTO no hay chequeo de
      // conflicto: `findByDocumentInOrganization` NO debería llamarse de nuevo.
      expect(mockPrismaService.users.findFirst).toHaveBeenCalledTimes(1);
      const data = mockPrismaService.users.update.mock.calls[0][0].data;
      expect(data.document_number).toBeUndefined();
      expect(data.document_type).toBeUndefined();
      expect(data.verification_digit).toBeUndefined();
      expect(data.phone).toBe('3001234567');
    });

    it("'' en tax_regime/person_type no rompe la edición (DTO normaliza a null)", async () => {
      const { validate } = await import('class-validator');
      const { plainToInstance } = await import('class-transformer');
      const { UpdateCustomerDto } = await import(
        './dto/update-customer.dto'
      );

      // Simula el payload que el modal envía cuando el cliente no tiene
      // régimen/tipo de persona clasificado: `customer.tax_regime ?? ''`.
      const instance = plainToInstance(UpdateCustomerDto, {
        tax_regime: '',
        person_type: '',
      });

      expect(instance.tax_regime).toBeNull();
      expect(instance.person_type).toBeNull();

      const errors = await validate(instance);
      const offending = errors.filter((e) =>
        ['tax_regime', 'person_type'].includes(e.property),
      );
      expect(offending).toEqual([]);
    });

    it('conflicto por correo en update() envía details.kind=email sin revelar datos de otra tienda (QUI-1267)', async () => {
      mockPrismaService.users.findFirst
        .mockResolvedValueOnce(makeExistingUser())
        .mockResolvedValueOnce({ id: 999 });

      let caught: unknown;
      try {
        await service.update(STORE_ID, CUSTOMER_ID, {
          email: '  Repetido@Ejemplo.CO  ',
        } as any);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(VendixHttpException);
      const ex = caught as VendixHttpException;
      const body = ex.getResponse() as { details?: Record<string, unknown> };
      expect(ex.errorCode).toBe('SYS_CONFLICT_001');
      expect(body.details).toEqual({
        kind: 'email',
        value: 'repetido@ejemplo.co',
      });
      expect(body.details).not.toHaveProperty('existing_customer');
      expect(body.details).not.toHaveProperty('existing_customer_id');
      expect(mockPrismaService.users.update).not.toHaveBeenCalled();
    });

    const documentConflictBody = async (owner: Record<string, unknown>) => {
      mockPrismaService.users.findFirst
        .mockResolvedValueOnce(makeExistingUser())
        .mockResolvedValueOnce({
          id: 77,
          first_name: 'Ana',
          last_name: 'Gómez',
          legal_name: null,
          email: 'privado@ejemplo.co',
          phone: '3000000000',
          document_type: 'CC',
          document_number: '222',
          addresses: [],
          ...owner,
        });
      const error = await service
        .update(STORE_ID, CUSTOMER_ID, {
          document_type: 'CC',
          document_number: '222',
        } as any)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect((error as VendixHttpException).errorCode).toBe('SYS_CONFLICT_001');
      expect(mockPrismaService.users.update).not.toHaveBeenCalled();
      return (error as VendixHttpException).getResponse() as {
        message: string;
        details?: Record<string, unknown>;
      };
    };

    it('documento repetido en esta tienda: dice qué cliente lo tiene y no envía el resto de su ficha (QUI-1267)', async () => {
      const body = await documentConflictBody({
        store_users: [{ store_id: STORE_ID }],
      });

      expect(body.message).toBe(
        'Ya existe un cliente con este documento en esta tienda: Ana Gómez',
      );
      expect(body.details).toEqual({
        kind: 'document',
        existing_customer_id: 77,
      });
    });

    it('documento repetido en otra tienda: avisa sin nombre ni id (QUI-1267)', async () => {
      mockPrismaService.stores.findFirst.mockResolvedValueOnce({
        name: 'Centro',
      });
      const body = await documentConflictBody({
        store_users: [{ store_id: STORE_ID + 1 }],
      });

      // QUI-1265: se nombra la tienda que comparten, nunca a la persona.
      expect(body.message).toContain('también es de la tienda «Centro»');
      expect(body.details).toEqual({ kind: 'document' });
      expect(JSON.stringify(body)).not.toMatch(/Ana|Gómez|77|privado/);
    });

    describe('correo que ya estaba repetido antes de editar (QUI-1267)', () => {
      beforeEach(() => {
        // Otro usuario de la organización comparte el correo; el documento
        // nuevo está libre.
        mockPrismaService.users.findFirst.mockImplementation(
          async ({ where }: any) => {
            if (where.email) return { id: 999 };
            if (where.document_number) return null;
            return makeExistingUser({ email: 'Compartido@Ejemplo.co' });
          },
        );
      });
      afterEach(() => mockPrismaService.users.findFirst.mockReset());

      it.each([
        ['ficha', {}],
        ['edición masiva (lectura mínima)', { lean: true }],
      ])('guarda el documento nuevo si el correo no cambió: %s', async (_, options) => {
        await service.update(
          STORE_ID,
          CUSTOMER_ID,
          {
            email: ' compartido@ejemplo.co ',
            document_type: 'CC',
            document_number: '222',
          } as any,
          undefined,
          options,
        );

        expect(mockPrismaService.users.update).toHaveBeenCalledTimes(1);
        expect(
          mockPrismaService.users.update.mock.calls[0][0].data.document_number,
        ).toBe('222');
      });

      it('la lectura mínima trae el correo guardado para poder compararlo', async () => {
        await service.update(
          STORE_ID,
          CUSTOMER_ID,
          { email: 'compartido@ejemplo.co' } as any,
          undefined,
          { lean: true },
        );
        expect(
          mockPrismaService.users.findFirst.mock.calls[0][0].select.email,
        ).toBe(true);
      });

      it('sigue rechazando un correo distinto que ya usa otro', async () => {
        await expect(
          service.update(STORE_ID, CUSTOMER_ID, {
            email: 'otro@ejemplo.co',
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
        expect(mockPrismaService.users.update).not.toHaveBeenCalled();
      });
    });
  });
});
