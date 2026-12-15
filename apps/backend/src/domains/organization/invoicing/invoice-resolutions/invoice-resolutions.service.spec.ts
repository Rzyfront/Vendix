import { ConflictException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';

import { VendixHttpException } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { ResolutionsService } from '../../../store/invoicing/resolutions/resolutions.service';
import { UpdateOrgInvoiceResolutionDto } from './dto/update-org-invoice-resolution.dto';
import { OrgInvoiceResolutionsService } from './invoice-resolutions.service';
import { internalSeriesResolutionNumber } from '../../../store/invoicing/utils/invoice-number-generator';

/**
 * Paridad de validación del carril de ORGANIZACIÓN.
 *
 * El carril de tienda quedó validado en el paso 2, pero éste no delega en él:
 * reimplementa la escritura porque aquí `store_id` es opcional y llega en el DTO
 * en vez de en el contexto. Un carril de escritura sin las mismas reglas es por
 * donde entra la configuración que rompe producción: `invoice-flow.service.ts`
 * inyecta `resolution.technical_key` para TODOS los tipos y
 * `dian-direct.provider.ts` la prefiere sobre `config.software_pin`, así que una
 * ClTec guardada en la resolución de un documento soporte hace que su CUDS se
 * firme con la clave equivocada, la DIAN lo rechaza y el consecutivo autorizado
 * que gastó no vuelve.
 *
 * Por eso el bloque central de este archivo no comprueba «el carril de
 * organización rechaza X»: comprueba que rechaza X **con el mismo código, el
 * mismo estado y el mismo texto** que el carril de tienda. Ésa es la propiedad
 * que se degrada sola si alguien edita un lado y no el otro.
 */
describe('OrgInvoiceResolutionsService (paridad de validación con el carril de tienda)', () => {
  const ORGANIZATION_ID = 1;
  const STORE_ID = 7;
  const ACCOUNTING_ENTITY_ID = 42;

  /** ClTec de ejemplo con la forma que entrega la DIAN (hex de 40 caracteres). */
  const CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

  // ---------------------------------------------------------------------------
  // Dobles del carril de organización
  // ---------------------------------------------------------------------------

  const createOrgPrismaMock = (
    overrides: {
      resolution?: Record<string, unknown> | null;
      duplicate?: Record<string, unknown> | null;
      others?: Array<{ id: number }>;
      entity?: { fiscal_scope: string; store_id: number | null };
      org_stores?: Array<{ id: number }>;
      assigned?: Array<Record<string, unknown>>;
    } = {},
  ) => {
    const unscoped = {
      // Guarda de numeración entre cuentas: sin entidad no hay NIT que cruzar.
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        // F8 · por defecto, la entidad consolidada de la organización.
        findUnique: jest.fn().mockResolvedValue(
          overrides.entity ?? { fiscal_scope: 'ORGANIZATION', store_id: null },
        ),
      },
      stores: {
        // Por defecto la tienda STORE_ID es de la organización.
        findMany: jest
          .fn()
          .mockResolvedValue(overrides.org_stores ?? [{ id: STORE_ID }]),
      },
      invoice_resolution_establishments: {
        findMany: jest.fn().mockResolvedValue(overrides.assigned ?? []),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue(overrides.duplicate ?? null),
        create: jest
          .fn()
          .mockImplementation(({ data }: any) =>
            Promise.resolve({ id: 100, ...data }),
          ),
        update: jest
          .fn()
          .mockImplementation(({ where, data }: any) =>
            Promise.resolve({ id: where.id, ...data }),
          ),
        delete: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(overrides.others ?? []),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: jest.fn(),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    unscoped.$transaction.mockImplementation((fn: any) => fn(unscoped));

    return {
      invoice_resolutions: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(overrides.resolution ?? null),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ id: STORE_ID }) },
      withoutScope: jest.fn().mockReturnValue(unscoped),
      __unscoped: unscoped,
    };
  };

  type OrgPrismaMock = ReturnType<typeof createOrgPrismaMock>;

  /**
   * Doble de `TechnicalKeyVaultService`. La ClTec ya no se escribe a pelo:
   * los dos carriles esparcen sobre el `data` de Prisma la terna que devuelve
   * `sealForWrite` (claro, cifrado, huella). Un `jest.fn()` sin retorno
   * esparciría `undefined` y borraría las tres columnas sin que la prueba lo
   * note.
   */
  const createTechnicalKeyVaultDouble = () => ({
    sealForWrite: jest.fn((raw: string | null | undefined) => ({
      technical_key: raw ?? null,
      technical_key_encrypted: raw ? `enc:${raw}` : null,
      technical_key_fingerprint: raw ? `fp:${raw}` : null,
    })),
  });

  const createOrgService = (
    overrides: Parameters<typeof createOrgPrismaMock>[0] & {
      fiscal_scope?: 'STORE' | 'ORGANIZATION';
    } = {},
  ): {
    service: OrgInvoiceResolutionsService;
    prisma: OrgPrismaMock;
    fiscalScope: any;
  } => {
    const mode = overrides.fiscal_scope ?? 'ORGANIZATION';
    // La entidad coincide con el modo: STORE → la de la tienda; ORGANIZATION →
    // la consolidada (sin tienda). Es lo que lee la guarda de asignación.
    const prisma = createOrgPrismaMock({
      entity: {
        fiscal_scope: mode,
        store_id: mode === 'STORE' ? STORE_ID : null,
      },
      ...overrides,
    });
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({
        id: ACCOUNTING_ENTITY_ID,
        store_id: mode === 'STORE' ? STORE_ID : null,
      }),
      requireFiscalScope: jest
        .fn()
        .mockResolvedValue(mode),
    };
    const service = new OrgInvoiceResolutionsService(
      prisma as any,
      fiscalScope as any,
      createTechnicalKeyVaultDouble() as any,
    );
    return { service, prisma, fiscalScope };
  };

  // ---------------------------------------------------------------------------
  // Doble del carril de tienda, sólo para confrontar sus rechazos con los de acá
  // ---------------------------------------------------------------------------

  const createStoreService = (): ResolutionsService => {
    const prisma = {
      invoice_resolutions: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest
          .fn()
          .mockImplementation(({ data }: any) =>
            Promise.resolve({ id: 100, ...data }),
          ),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      invoices: { count: jest.fn().mockResolvedValue(0) },
      withoutScope: jest.fn(),
    };
    const unscoped = {
      // Guarda de numeración entre cuentas: sin entidad no hay NIT que cruzar.
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: prisma.invoice_resolutions.create,
        update: prisma.invoice_resolutions.update,
      },
      $transaction: jest.fn((fn: any) => fn(unscoped)),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    prisma.withoutScope.mockReturnValue(unscoped);
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest
        .fn()
        .mockResolvedValue({ id: ACCOUNTING_ENTITY_ID }),
    };
    return new ResolutionsService(
      prisma as any,
      fiscalScope as any,
      createTechnicalKeyVaultDouble() as any,
    );
  };

  /** Alta válida de factura electrónica de venta, sobre la que cada caso muta un campo. */
  const facturaVentaValida = () => ({
    resolution_number: '18764000001234',
    document_type: 'sales_invoice' as const,
    resolution_date: '2026-01-15',
    prefix: 'FE',
    range_from: 1,
    range_to: 5000,
    valid_from: '2026-01-15',
    valid_to: '2027-01-15',
    technical_key: CLTEC,
    // POR TIENDA: la numeración es de una tienda, en los dos modos fiscales.
    store_id: STORE_ID,
  });

  /** Ejecuta y devuelve la excepción, fallando si la operación pasó. */
  const capturarError = async (run: () => Promise<unknown>): Promise<any> => {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error('Se esperaba un rechazo y la operación se guardó.');
  };

  const codigosDeViolacion = (error: VendixHttpException): string[] => {
    const body = error.getResponse() as any;
    return (body?.details?.violations ?? []).map((v: any) => v.code);
  };

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORGANIZATION_ID);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION_ID,
      store_id: STORE_ID,
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------

  describe('rechaza lo mismo, y con el mismo texto, que el carril de tienda', () => {
    /**
     * Cada caso es una configuración que la DIAN rechazaría. Se manda por los dos
     * carriles y se confronta el rechazo entero: código, estado HTTP, mensaje y
     * violaciones. Si alguien vuelve a escribir las reglas por separado, la
     * primera divergencia de redacción rompe esta prueba.
     */
    const casosIlegales: Array<[string, Record<string, unknown>]> = [
      [
        'clave técnica en documento soporte',
        {
          document_type: 'support_document',
          prefix: 'DSJL',
          technical_key: CLTEC,
        },
      ],
      [
        'clave técnica en documento equivalente POS',
        {
          document_type: 'pos_equivalent_document',
          prefix: 'POS',
          technical_key: CLTEC,
        },
      ],
      [
        'clave técnica en nota crédito',
        { document_type: 'credit_note', prefix: 'NC', technical_key: CLTEC },
      ],
      ['factura de venta sin clave técnica', { technical_key: undefined }],
      [
        'documento soporte sin número de resolución',
        {
          document_type: 'support_document',
          prefix: 'DSJL',
          resolution_number: undefined,
          technical_key: undefined,
        },
      ],
      ['rango invertido', { range_from: 9000, range_to: 100 }],
      ['rango por debajo de 1', { range_from: 0, range_to: 100 }],
      ['rango no entero', { range_from: 1000.5, range_to: 5000 }],
      [
        'vigencia invertida',
        { valid_from: '2027-01-15', valid_to: '2026-01-15' },
      ],
      ['resolución de nómina electrónica', { document_type: 'payroll' }],
      ['tipo de documento inventado', { document_type: 'factura_inventada' }],
    ];

    it.each(casosIlegales)('%s', async (_titulo, mutacion) => {
      const { service: orgService, prisma } = createOrgService();
      const storeService = createStoreService();
      const payload = { ...facturaVentaValida(), ...mutacion };

      const errorOrg = await capturarError(() =>
        orgService.create(payload as any),
      );
      const errorTienda = await capturarError(() =>
        storeService.create(payload as any),
      );

      expect(errorOrg).toBeInstanceOf(VendixHttpException);
      expect(errorOrg.errorCode).toBe(errorTienda.errorCode);
      expect(errorOrg.getStatus()).toBe(errorTienda.getStatus());
      // El texto también: es lo que lee quien está parado frente al formulario.
      expect(errorOrg.message).toBe(errorTienda.message);
      expect(codigosDeViolacion(errorOrg)).toEqual(
        codigosDeViolacion(errorTienda),
      );

      // Y nada tocó la base.
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('la clave técnica en documento soporte se rechaza con 008/422 y la violación nombrada', async () => {
      const { service } = createOrgService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          document_type: 'support_document',
          prefix: 'DSJL',
          technical_key: CLTEC,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(error.getStatus()).toBe(422);
      expect(codigosDeViolacion(error)).toContain('TECHNICAL_KEY_NOT_APPLICABLE');
      // Nombra la corrección concreta, no sólo el fallo.
      expect(error.message).toContain('Clave técnica');
    });
  });

  // ---------------------------------------------------------------------------

  describe('el hueco que este carril tenía abierto', () => {
    /**
     * `invoice_resolutions.resolution_number` es NOT NULL y las notas no tienen
     * número DIAN que poner, así que este carril respondía con un error de base
     * (500) en vez de guardar la fila rotulada como interna — que es justo la
     * fila sin la que `generateNextNumber` no puede emitir ninguna nota.
     */
    it('acepta una nota crédito sin número de resolución y la rotula como interna', async () => {
      const { service, prisma } = createOrgService();

      await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      const create = prisma.__unscoped.invoice_resolutions.create;
      expect(create).toHaveBeenCalledTimes(1);
      const { data } = create.mock.calls[0][0];
      expect(data.document_type).toBe('credit_note');
      expect(data.resolution_number).toBe('INTERNA-NC');
      expect(data.technical_key).toBeNull();
    });

    it('acepta una nota débito sin número de resolución', async () => {
      const { service, prisma } = createOrgService();

      await service.create({
        ...facturaVentaValida(),
        document_type: 'debit_note',
        prefix: 'ND',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.create.mock.calls[0][0];
      expect(data.resolution_number).toBe('INTERNA-ND');
    });
  });

  // ---------------------------------------------------------------------------

  describe('prefijo duplicado', () => {
    const duplicado = {
      id: 88,
      resolution_number: '18764000001234',
      document_type: 'sales_invoice',
      is_active: false,
    };

    it('responde VendixHttpException con INVOICING_RESOLUTION_007, no ConflictException crudo', async () => {
      const { service, prisma } = createOrgService({ duplicate: duplicado });

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      // El fondo del arreglo: un ConflictException crudo no lleva `error_code`,
      // así que el frontend no podía mapear el error ni señalar el campo.
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error).not.toBeInstanceOf(ConflictException);
      expect(error.errorCode).toBe('INVOICING_RESOLUTION_007');
      expect(error.getStatus()).toBe(409);
      // El texto no puede contradecir la regla nueva (el prefijo sí se repite
      // entre entidades): solo dice que esta misma entidad ya lo tiene.
      expect(error.message).toContain(
        'Ese prefijo ya está en otra resolución de esta misma entidad contable; usa otro prefijo.',
      );
      expect(error.message).not.toContain('no puede repetirse');
      expect((error.getResponse() as any).details).toMatchObject({
        resolution_id: 88,
        prefix: 'FE',
        is_active: false,
      });
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('mira el mismo eje del índice único y con el mismo cliente que escribe', async () => {
      const { service, prisma } = createOrgService({ duplicate: duplicado });

      await capturarError(() => service.create(facturaVentaValida() as any));

      // `(accounting_entity_id, prefix)` — sin `document_type`, sin `is_active`,
      // que es como está declarado `invoice_resolutions_entity_prefix_uidx`.
      const [args] =
        prisma.__unscoped.invoice_resolutions.findFirst.mock.calls[0];
      expect(args.where).toEqual({
        accounting_entity_id: ACCOUNTING_ENTITY_ID,
        prefix: 'FE',
      });
      expect(prisma.withoutScope).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------

  describe('PATCH que no menciona is_active', () => {
    const resolucionRetirada = {
      id: 55,
      organization_id: ORGANIZATION_ID,
      store_id: null,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type: 'support_document',
      resolution_number: '18764000001234',
      resolution_date: new Date('2026-01-15'),
      prefix: 'DSJL',
      range_from: 1,
      range_to: 5000,
      current_number: 0,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: false,
      technical_key: null,
      _count: { invoices: 0 },
    };

    /**
     * Prueba directa del defecto de `PartialType`: `@nestjs/mapped-types` copia
     * los inicializadores de propiedad del DTO base a través de toda la cadena de
     * herencia. Si alguien vuelve a poner un `is_active = true` en
     * `CreateResolutionDto` o en `CreateOrgInvoiceResolutionDto`, aparecería aquí
     * como clave propia de una instancia vacía — y el servicio lo escribiría.
     */
    it('el DTO de actualización no materializa ningún defecto', () => {
      expect(Object.keys(new UpdateOrgInvoiceResolutionDto())).toEqual([]);

      const dto = plainToInstance(UpdateOrgInvoiceResolutionDto, {
        technical_key: null,
      });
      expect(dto.is_active).toBeUndefined();
      expect(dto.document_type).toBeUndefined();
    });

    it('no reactiva una resolución desactivada', async () => {
      const { service, prisma } = createOrgService({
        resolution: resolucionRetirada,
      });

      await service.update(55, { technical_key: null } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      // Las tres columnas del vault se limpian juntas (ver el caso homónimo del
      // carril de tienda); lo que este caso vigila es que `is_active` NO viaje.
      expect(data).toEqual({
        technical_key: null,
        technical_key_encrypted: null,
        technical_key_fingerprint: null,
      });
      expect(data).not.toHaveProperty('is_active');
    });

    it('sigue permitiendo activarla cuando el PATCH sí lo pide', async () => {
      const { service, prisma } = createOrgService({
        resolution: resolucionRetirada,
      });

      await service.update(55, { is_active: true } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).toEqual({ is_active: true });
    });
  });

  // ---------------------------------------------------------------------------

  describe('mover el rango de una resolución que todavía no ha emitido', () => {
    /**
     * Fila intacta: `current_number` vale `range_from - 1`, que es como nace en
     * `create`. Nada se ha numerado todavía, así que el rango entero es
     * corregible.
     */
    const sinConsumir = {
      id: 55,
      organization_id: ORGANIZATION_ID,
      store_id: null,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type: 'support_document',
      resolution_number: '18764000001234',
      resolution_date: new Date('2026-01-15'),
      prefix: 'DSJL',
      range_from: 1000,
      range_to: 5000,
      current_number: 999,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: true,
      technical_key: null,
      _count: { invoices: 0 },
    };

    it('re-siembra el consecutivo en el piso nuevo', async () => {
      const { service, prisma } = createOrgService({ resolution: sinConsumir });

      await service.update(55, { range_from: 8000, range_to: 9000 } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      // Sin esto, el siguiente documento saldría con el 1000 —el piso viejo—,
      // que el rango nuevo ya no cubre: numeración no autorizada emitida por
      // una corrección que el comerciante creyó inofensiva.
      expect(data.current_number).toBe(7999);
    });

    it('edición del rango: candado del emisor (018/017) ANTES del de la resolución, como el generador', async () => {
      const { service, prisma } = createOrgService({ resolution: sinConsumir });
      const unscoped = prisma.__unscoped;

      await service.update(55, { range_to: 9000 } as any);

      const issuerCalls = (unscoped.$executeRaw as jest.Mock).mock;
      const raw = (unscoped.$executeRawUnsafe as jest.Mock).mock;
      const rowLockIndex = raw.calls.findIndex((c: any[]) => c.length >= 3);
      expect(rowLockIndex).toBeGreaterThanOrEqual(0);
      const rowOrder = raw.invocationCallOrder[rowLockIndex];
      // Toda llave del emisor se toma por primera vez ANTES de la resolución;
      // las guardas la vuelven a pedir después (reentrante: no espera).
      const before = new Set<string>();
      issuerCalls.calls.forEach((c: any[], i: number) => {
        if (issuerCalls.invocationCallOrder[i] < rowOrder) before.add(c[1]);
        else expect(before.has(c[1])).toBe(true);
      });
      expect([...before]).toEqual([
        `numbering:entity-${ACCOUNTING_ENTITY_ID}:dsjl:support_document`,
      ]);
    });

    it('no lo toca cuando el piso no se mueve', async () => {
      const { service, prisma } = createOrgService({ resolution: sinConsumir });

      await service.update(55, { range_to: 9000 } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).not.toHaveProperty('current_number');
    });

    it('no re-siembra una resolución que ya numeró: ahí el piso es inmutable', async () => {
      const { service } = createOrgService({
        resolution: { ...sinConsumir, current_number: 1200 },
      });

      const error = await capturarError(() =>
        service.update(55, { range_from: 8000 } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_005');
    });
  });

  // ---------------------------------------------------------------------------

  describe('edición de una resolución ya consumida', () => {
    /**
     * Fila deliberadamente sucia: documento soporte CON clave técnica —del tipo
     * que existía antes de esta validación— y ya consumida (`current_number` pasó
     * de `range_from`). Es el caso real de la resolución SETP de habilitación,
     * que no se puede borrar porque quemó numeración.
     */
    const consumidaSucia = {
      id: 55,
      organization_id: ORGANIZATION_ID,
      store_id: null,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type: 'support_document',
      resolution_number: '18764000001234',
      resolution_date: new Date('2026-01-15'),
      prefix: 'DSJL',
      range_from: 1,
      range_to: 5000,
      current_number: 37,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: true,
      technical_key: CLTEC,
      _count: { invoices: 3 },
    };

    it('bloquea cambiar los campos que fijan su identidad fiscal', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaSucia,
      });

      const error = await capturarError(() =>
        service.update(55, { prefix: 'OTRO' } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_005');
      expect(error.message).toContain('prefijo');
      expect(
        prisma.__unscoped.invoice_resolutions.update,
      ).not.toHaveBeenCalled();
    });

    it('bloquea bajar el techo del rango por debajo de lo ya numerado', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaSucia,
      });

      const error = await capturarError(() =>
        service.update(55, { range_to: 10 } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_009');
      expect(
        prisma.__unscoped.invoice_resolutions.update,
      ).not.toHaveBeenCalled();
    });

    it('permite desactivarla aunque incumpla el contrato', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaSucia,
      });

      await service.update(55, { is_active: false } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).toEqual({ is_active: false });
    });

    it('permite borrar la clave técnica mal guardada', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaSucia,
      });

      await service.update(55, { technical_key: null } as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).toEqual({
        technical_key: null,
        technical_key_encrypted: null,
        technical_key_fingerprint: null,
      });
    });

    it('rechaza añadirle una clave técnica al reeditarla', async () => {
      const { service } = createOrgService({
        resolution: { ...consumidaSucia, technical_key: null },
      });

      const error = await capturarError(() =>
        service.update(55, { technical_key: CLTEC } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(codigosDeViolacion(error)).toContain('TECHNICAL_KEY_NOT_APPLICABLE');
    });

    it('la archiva en vez de borrarla: la fila es el único registro de qué números se consumieron', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaSucia,
      });
      // El archivado revisa documentos en vuelo, cableado a la plataforma y
      // sets de prueba DIAN; el doble base no los modela, así que van vacíos.
      const unscoped = prisma.__unscoped as any;
      unscoped.invoice_resolutions.findUnique = jest
        .fn()
        .mockResolvedValue({ ...consumidaSucia, archived_at: null });
      unscoped.invoices = { count: jest.fn().mockResolvedValue(0) };
      unscoped.invoice_retry_queue = { count: jest.fn().mockResolvedValue(0) };
      unscoped.platform_settings = { findMany: jest.fn().mockResolvedValue([]) };
      unscoped.dian_configurations = { count: jest.fn().mockResolvedValue(0) };

      await service.remove(55);

      expect(unscoped.invoice_resolutions.delete).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { where, data } = unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(where).toEqual({ id: 55 });
      expect(data.is_active).toBe(false);
      expect(data.archived_at).toBeInstanceOf(Date);
    });
  });

  // ---------------------------------------------------------------------------

  describe('POR TIENDA · store_id es obligatorio en los dos modos fiscales', () => {
    it('con fiscal_scope=ORGANIZATION guarda la numeración en la tienda elegida y valida que sea de la organización', async () => {
      const { service, prisma } = createOrgService({
        fiscal_scope: 'ORGANIZATION',
      });

      await service.create(facturaVentaValida() as any);

      const { data } =
        prisma.__unscoped.invoice_resolutions.create.mock.calls[0][0];
      expect(data.store_id).toBe(STORE_ID);
      expect(data.organization_id).toBe(ORGANIZATION_ID);
      expect(data.accounting_entity_id).toBe(ACCOUNTING_ENTITY_ID);
      // El cursor arranca justo antes del rango autorizado.
      expect(data.current_number).toBe(0);
      expect(prisma.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: STORE_ID,
            organization_id: ORGANIZATION_ID,
          }),
        }),
      );
    });

    it('con fiscal_scope=ORGANIZATION escribe además la fila de asignación de ESA tienda', async () => {
      const { service, prisma } = createOrgService({
        fiscal_scope: 'ORGANIZATION',
      });

      await service.create(facturaVentaValida() as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolution_establishments.createMany).toHaveBeenCalledWith({
        data: [
          { invoice_resolution_id: 100, store_id: STORE_ID, source: 'manual' },
        ],
        skipDuplicates: true,
      });
    });

    it.each(['ORGANIZATION', 'STORE'] as const)(
      'con fiscal_scope=%s sin store_id rechaza con ESTABLISHMENT_003 y no escribe',
      async (fiscal_scope) => {
        const { service, prisma } = createOrgService({ fiscal_scope });
        const { store_id: _omit, ...sin_tienda } = facturaVentaValida();

        const error = await capturarError(() =>
          service.create(sin_tienda as any),
        );

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
        expect(error.getResponse().message).toContain('Elige la tienda');
        expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
      },
    );

    it('con dos tiendas en establishment_store_ids rechaza con ESTABLISHMENT_003 y no escribe', async () => {
      const { service, prisma } = createOrgService({
        fiscal_scope: 'ORGANIZATION',
        org_stores: [{ id: STORE_ID }, { id: 8 }],
      });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          establishment_store_ids: [STORE_ID, 8],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect(error.getResponse().message).toContain(
        'Una numeración solo puede asignarse a una tienda',
      );
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('con una asignación a una tienda distinta de store_id rechaza con ESTABLISHMENT_003', async () => {
      const { service, prisma } = createOrgService({
        fiscal_scope: 'ORGANIZATION',
      });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          establishment_store_ids: [99],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('con una tienda que no es de la organización rechaza con ESTABLISHMENT_003', async () => {
      const { service, prisma } = createOrgService({
        fiscal_scope: 'ORGANIZATION',
      });
      prisma.stores.findFirst.mockResolvedValue(null);

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('con fiscal_scope=STORE valida que la tienda sea de la organización y no escribe asignación', async () => {
      const { service, prisma } = createOrgService({ fiscal_scope: 'STORE' });

      await service.create(facturaVentaValida() as any);

      expect(prisma.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: STORE_ID,
            organization_id: ORGANIZATION_ID,
          }),
        }),
      );
      const { data } =
        prisma.__unscoped.invoice_resolutions.create.mock.calls[0][0];
      expect(data.store_id).toBe(STORE_ID);
      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });
  });

  describe('una sola serie de notas activa por (entidad, tipo)', () => {
    const fila = (document_type: string, is_active: boolean) => ({
      id: 61,
      organization_id: ORGANIZATION_ID,
      store_id: STORE_ID,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type,
      resolution_number: 'INTERNA-NC',
      resolution_date: new Date('2026-01-15'),
      prefix: 'NC',
      range_from: 1,
      range_to: 5000,
      current_number: 0,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active,
      technical_key: null,
      _count: { invoices: 0 },
    });

    it('crear una NC activa desactiva la previa de la misma entidad, en una transacción', async () => {
      const { service, prisma } = createOrgService({ others: [{ id: 7 }] });

      const result: any = await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      expect(prisma.__unscoped.$transaction).toHaveBeenCalledTimes(1);
      expect(
        prisma.__unscoped.invoice_resolutions.updateMany,
      ).toHaveBeenCalledWith({
        where: {
          accounting_entity_id: ACCOUNTING_ENTITY_ID,
          document_type: 'credit_note',
          is_active: true,
          id: { not: 100 },
          // Solo las series de ESA tienda (ORGANIZATION: la entidad es de todas).
          store_id: STORE_ID,
        },
        data: { is_active: false },
      });
      expect(result.deactivated_resolution_ids).toEqual([7]);
    });

    it('activar una NC vía PATCH desactiva la otra activa', async () => {
      const { service, prisma } = createOrgService({
        resolution: fila('credit_note', false),
        others: [{ id: 8 }],
      });

      const result: any = await service.update(61, { is_active: true } as any);

      expect(
        prisma.__unscoped.invoice_resolutions.updateMany.mock.calls[0][0].where,
      ).toEqual({
        accounting_entity_id: ACCOUNTING_ENTITY_ID,
        document_type: 'credit_note',
        is_active: true,
        id: { not: 61 },
        store_id: STORE_ID,
      });
      expect(result.deactivated_resolution_ids).toEqual([8]);
    });

    it('sales_invoice no dispara la cascada (alta ni PATCH)', async () => {
      const created = createOrgService({ others: [{ id: 9 }] });
      const r1: any = await created.service.create(facturaVentaValida() as any);
      expect(
        created.prisma.__unscoped.invoice_resolutions.updateMany,
      ).not.toHaveBeenCalled();
      expect(r1.deactivated_resolution_ids).toEqual([]);

      const patched = createOrgService({
        resolution: fila('sales_invoice', false),
        others: [{ id: 9 }],
      });
      const r2: any = await patched.service.update(61, {
        is_active: true,
      } as any);
      expect(
        patched.prisma.__unscoped.invoice_resolutions.updateMany,
      ).not.toHaveBeenCalled();
      expect(r2.deactivated_resolution_ids).toEqual([]);
    });

    it('activar una NC toma el lock con la llave del generador, antes del write', async () => {
      const { service, prisma } = createOrgService({
        resolution: fila('credit_note', false),
      });

      await service.update(61, { is_active: true } as any);

      const raw = prisma.__unscoped.$executeRawUnsafe;
      expect(raw).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `invoice_resolution:${ACCOUNTING_ENTITY_ID}:credit_note:store:${STORE_ID}`,
      );
      expect(raw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.__unscoped.invoice_resolutions.update.mock.invocationCallOrder[0],
      );
    });

    it('crear una NC toma el lock; crear sales_invoice no', async () => {
      const nota = createOrgService();
      await nota.service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);
      expect(nota.prisma.__unscoped.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `invoice_resolution:${ACCOUNTING_ENTITY_ID}:credit_note:store:${STORE_ID}`,
      );

      const venta = createOrgService();
      await venta.service.create(facturaVentaValida() as any);
      expect(venta.prisma.__unscoped.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it('editar el rango de una NC ya activa NO desactiva nada', async () => {
      const { service, prisma } = createOrgService({
        resolution: fila('credit_note', true),
        others: [{ id: 8 }],
      });

      const result: any = await service.update(61, { range_to: 9000 } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      expect(result.deactivated_resolution_ids).toEqual([]);
    });
  });

  describe('factura sin uso con ClTec que pasa a nota (F6-M1)', () => {
    const facturaSinUso = {
      id: 70,
      organization_id: ORGANIZATION_ID,
      store_id: STORE_ID,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type: 'sales_invoice',
      resolution_number: '18764000001234',
      resolution_date: new Date('2026-01-15'),
      prefix: 'FE',
      range_from: 1,
      range_to: 5000,
      current_number: 0,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: false,
      technical_key: CLTEC,
      _count: { invoices: 0 },
    };

    it('update(id, { document_type: credit_note }) no lanza, anula las 3 columnas de la ClTec y rotula el número interno', async () => {
      const { service, prisma } = createOrgService({ resolution: facturaSinUso });

      await service.update(70, { document_type: 'credit_note' } as any);

      const { data } = prisma.__unscoped.invoice_resolutions.update.mock
        .calls[0][0];
      expect(data.document_type).toBe('credit_note');
      expect(data.technical_key).toBeNull();
      expect(data.technical_key_encrypted).toBeNull();
      expect(data.technical_key_fingerprint).toBeNull();
      expect(data.resolution_number).toBe(internalSeriesResolutionNumber('FE'));
    });

    it('si el PATCH trae technical_key en una nota, se sigue rechazando (comportamiento intacto)', async () => {
      const { service } = createOrgService({ resolution: facturaSinUso });

      const error = await capturarError(() =>
        service.update(70, {
          document_type: 'credit_note',
          technical_key: CLTEC,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
    });
  });

  describe('guarda entre cuentas con solape real (D10, F6-L4)', () => {
    const filaAjena = { id: 900, prefix: 'NCVS', range_from: 1, range_to: 10000000 };

    const conSolape = () => {
      const ctx = createOrgService({ others: [filaAjena] });
      const unscoped = ctx.prisma.__unscoped;
      unscoped.accounting_entities.findFirst.mockResolvedValue({
        tax_id: '900123456-7',
        dian_configurations: [],
      });
      unscoped.accounting_entities.findMany.mockResolvedValue([
        { id: 99, tax_id: '900123456', dian_configurations: [] },
      ]);
      return ctx;
    };

    it('crear credit_note NCVS 1-10.000.000 resuelve pese a la fila ajena', async () => {
      const { service } = conSolape();

      await expect(
        service.create({
          ...facturaVentaValida(),
          document_type: 'credit_note',
          prefix: 'NCVS',
          range_from: 1,
          range_to: 10000000,
          valid_to: '2030-01-15',
          resolution_number: undefined,
          technical_key: undefined,
        } as any),
      ).resolves.toBeDefined();
    });

    it('el mismo alta como sales_invoice con solape lanza INVOICING_RESOLUTION_017', async () => {
      const { service } = conSolape();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          prefix: 'NCVS',
          range_from: 1,
          range_to: 10000000,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_017');
    });
  });

  describe('F8 · resoluciones por establecimiento', () => {
    const NORTE = 11;
    const SUR = 12;

    /** `stores.findFirst` responde con la tienda pedida (si es de la organización). */
    const tiendasDeLaOrg = (prisma: any, ids: number[]) =>
      prisma.stores.findFirst.mockImplementation(async ({ where }: any) =>
        ids.includes(where.id) ? { id: where.id } : null,
      );

    it('asigna la resolución a UNA tienda (la dueña), en la misma transacción del alta', async () => {
      const { service, prisma } = createOrgService({
        org_stores: [{ id: SUR }],
        assigned: [{ store_id: SUR, store: { name: 'Tienda Sur' } }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      // Primera lectura: la resolución recién creada aún no tiene tiendas.
      (prisma.__unscoped as any).invoice_resolution_establishments.findMany.mockResolvedValueOnce(
        [],
      );

      const result: any = await service.create({
        ...facturaVentaValida(),
        store_id: SUR,
        // Compatibilidad con clientes viejos: repetida y de la misma tienda.
        establishment_store_ids: [SUR, SUR],
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.stores.findMany).toHaveBeenCalledWith({
        where: { id: { in: [SUR] }, organization_id: ORGANIZATION_ID },
        select: { id: true },
      });
      expect(
        unscoped.invoice_resolutions.create.mock.calls[0][0].data.store_id,
      ).toBe(SUR);
      expect(
        unscoped.invoice_resolution_establishments.createMany,
      ).toHaveBeenCalledWith({
        data: [{ invoice_resolution_id: 100, store_id: SUR, source: 'manual' }],
        skipDuplicates: true,
      });
      expect(result.establishments).toEqual([{ store_name: 'Tienda Sur' }]);
      expect(result.establishment_store_ids).toEqual([SUR]);
    });

    it('rechaza asignar a otra tienda que la dueña (ESTABLISHMENT_003) sin crear nada', async () => {
      const { service, prisma } = createOrgService({ org_stores: [] });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          establishment_store_ids: [999],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect(error.getResponse().message).not.toContain('999');
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('en modo STORE, asignar otra tienda también se rechaza (ESTABLISHMENT_003) y no escribe', async () => {
      const { service, prisma } = createOrgService({ fiscal_scope: 'STORE' });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          store_id: STORE_ID,
          establishment_store_ids: [SUR],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect(error.getResponse().message).toContain(
        'Una numeración solo puede asignarse a una tienda',
      );
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('una serie de notas con asignación a otra tienda se rechaza', async () => {
      const { service } = createOrgService({ org_stores: [{ id: SUR }] });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          document_type: 'credit_note',
          resolution_number: undefined,
          technical_key: undefined,
          prefix: 'NCX',
          establishment_store_ids: [SUR],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
    });

    it('en ORGANIZATION las notas también se asignan a su tienda', async () => {
      const { service, prisma } = createOrgService();

      await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        resolution_number: undefined,
        technical_key: undefined,
        prefix: 'NCX',
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.create.mock.calls[0][0].data.store_id).toBe(
        STORE_ID,
      );
      expect(unscoped.invoice_resolution_establishments.createMany).toHaveBeenCalledWith({
        data: [
          { invoice_resolution_id: 100, store_id: STORE_ID, source: 'manual' },
        ],
        skipDuplicates: true,
      });
    });

    const consumidaDeNorte = {
      id: 60,
      organization_id: ORGANIZATION_ID,
      store_id: NORTE,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      document_type: 'sales_invoice',
      resolution_number: '18764000001234',
      resolution_date: new Date('2026-01-15'),
      prefix: 'FE',
      range_from: 1,
      range_to: 5000,
      current_number: 37,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: true,
      technical_key: CLTEC,
      _count: { invoices: 3 },
    };

    it('pasar a otra tienda una numeración con numeración consumida → RES_005, sin escribir nada', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaDeNorte,
        org_stores: [{ id: SUR }],
        assigned: [{ store_id: NORTE }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      const error = await capturarError(() =>
        service.update(60, { store_id: SUR } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_005');
      expect(error.getResponse().message).toContain('ya consumió números');
      expect(error.getResponse().message).toContain('no se puede pasar a otra tienda');
      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('reenviar la MISMA tienda de una numeración consumida no reescribe la asignación', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaDeNorte,
        org_stores: [{ id: NORTE }],
        assigned: [{ store_id: NORTE }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(60, { store_id: NORTE, range_to: 9000 } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      expect(unscoped.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolution_establishments.findMany).not.toHaveBeenCalled();
      expect(unscoped.stores.findMany).not.toHaveBeenCalled();
    });

    it('una numeración SIN consumir sí cambia de tienda: la asignación pasa a la nueva', async () => {
      const { service, prisma } = createOrgService({
        resolution: { ...consumidaDeNorte, current_number: 0 },
        org_stores: [{ id: SUR }],
        assigned: [{ store_id: NORTE }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(60, { store_id: SUR } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update.mock.calls[0][0].data.store_id).toBe(SUR);
      expect(unscoped.invoice_resolution_establishments.deleteMany).toHaveBeenCalledWith({
        where: { invoice_resolution_id: 60, store_id: { in: [NORTE] } },
      });
      expect(unscoped.invoice_resolution_establishments.createMany).toHaveBeenCalledWith({
        data: [{ invoice_resolution_id: 60, store_id: SUR, source: 'manual' }],
        skipDuplicates: true,
      });
    });

    /** Fila heredada: sin `store_id`, compartida por NORTE y SUR, ya consumida. */
    const compartidaConsumida = {
      ...consumidaDeNorte,
      id: 61,
      store_id: null,
      establishments: [
        { store_id: NORTE, store: { name: 'Tienda Norte' } },
        { store_id: SUR, store: { name: 'Tienda Sur' } },
      ],
    };

    it('P1-2 · editar la vigencia de una compartida consumida (el panel manda una de sus tiendas) no cambia asignaciones ni store_id', async () => {
      const { service, prisma } = createOrgService({
        resolution: compartidaConsumida,
        org_stores: [{ id: NORTE }, { id: SUR }],
        assigned: [{ store_id: NORTE }, { store_id: SUR }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(61, {
        store_id: NORTE,
        valid_to: '2027-06-30',
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { data } = unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).not.toHaveProperty('store_id');
      expect(data).not.toHaveProperty('accounting_entity_id');
      expect(data.valid_to).toEqual(new Date('2027-06-30'));
      expect(unscoped.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });

    it('P1-2 · con confirm_unshare: true sí la des-comparte (camino de siempre)', async () => {
      const { service, prisma } = createOrgService({
        resolution: compartidaConsumida,
        org_stores: [{ id: NORTE }],
        assigned: [{ store_id: NORTE }, { store_id: SUR }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(61, {
        store_id: NORTE,
        confirm_unshare: true,
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update.mock.calls[0][0].data.store_id).toBe(NORTE);
      expect(unscoped.invoice_resolution_establishments.deleteMany).toHaveBeenCalledWith({
        where: { invoice_resolution_id: 61, store_id: { in: [SUR] } },
      });
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });

    /** La misma fila heredada compartida, pero SIN consumir. */
    const compartidaSinConsumir = { ...compartidaConsumida, current_number: 0 };

    it('P2-B · compartida SIN consumir + store_id asignado ⇒ no borra asignaciones ni reescribe store_id', async () => {
      const { service, prisma } = createOrgService({
        resolution: compartidaSinConsumir,
        org_stores: [{ id: NORTE }, { id: SUR }],
        assigned: [{ store_id: NORTE }, { store_id: SUR }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(61, {
        store_id: NORTE,
        valid_to: '2027-06-30',
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { data } = unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).not.toHaveProperty('store_id');
      expect(data).not.toHaveProperty('accounting_entity_id');
      expect(unscoped.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });

    it('P2-B · compartida SIN consumir con confirm_unshare: true sí la des-comparte', async () => {
      const { service, prisma } = createOrgService({
        resolution: compartidaSinConsumir,
        org_stores: [{ id: NORTE }],
        assigned: [{ store_id: NORTE }, { store_id: SUR }],
      });
      tiendasDeLaOrg(prisma, [NORTE, SUR]);

      await service.update(61, {
        store_id: NORTE,
        confirm_unshare: true,
      } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update.mock.calls[0][0].data.store_id).toBe(NORTE);
      expect(unscoped.invoice_resolution_establishments.deleteMany).toHaveBeenCalledWith({
        where: { invoice_resolution_id: 61, store_id: { in: [SUR] } },
      });
    });

    /**
     * Prefijo compartido (Rafael, 11-dic): la organización tiene la entidad
     * propia y la de Tienda Sur (77). `mismoNit` decide si facturan con el
     * mismo NIT; la fila FE 1–5000 de Sur está vigente. Con `nitDian` las dos
     * heredan el `tax_id` de la organización y su NIT real —el de la entidad
     * propia y el de Sur— está en la configuración DIAN.
     */
    const ENTIDAD_SUR = 77;
    const conFeDeSur = (
      prisma: any,
      opts: { mismoNit: boolean } | { nitDian: [string, string] },
    ) => {
      const unscoped = prisma.__unscoped;
      const nit_dian = 'nitDian' in opts ? opts.nitDian : null;
      const tax: Record<number, string> =
        'nitDian' in opts
          ? {
              [ACCOUNTING_ENTITY_ID]: '900999999-1',
              [ENTIDAD_SUR]: '900999999-1',
            }
          : {
              [ACCOUNTING_ENTITY_ID]: '900123456-1',
              [ENTIDAD_SUR]: opts.mismoNit ? '900123456' : '811222333-4',
            };
      const dianOf = (id: number) =>
        nit_dian
          ? [{ nit: nit_dian[id === ACCOUNTING_ENTITY_ID ? 0 : 1] }]
          : [];
      unscoped.accounting_entities.findFirst.mockImplementation(async (args: any) =>
        tax[args?.where?.id] !== undefined
          ? {
              tax_id: tax[args.where.id],
              dian_configurations: dianOf(args.where.id),
            }
          : null,
      );
      unscoped.accounting_entities.findMany.mockImplementation(async (args: any) =>
        args?.where?.organization_id === ORGANIZATION_ID
          ? Object.entries(tax).map(([id, tax_id]) => ({
              id: Number(id),
              tax_id,
              dian_configurations: dianOf(Number(id)),
            }))
          : [],
      );
      unscoped.invoice_resolutions.findMany.mockImplementation(async (args: any) =>
        args?.where?.accounting_entity_id?.in?.includes(ENTIDAD_SUR) &&
        args?.where?.document_type === 'sales_invoice' &&
        String(args?.where?.prefix?.equals).toUpperCase() === 'FE'
          ? [
              {
                id: 903,
                prefix: 'FE',
                document_type: 'sales_invoice',
                accounting_entity_id: ENTIDAD_SUR,
                store_id: SUR,
                is_active: true,
                archived_at: null,
                valid_to: new Date('2099-01-01'),
                current_number: 0,
                range_from: 1,
                range_to: 5000,
                store: { id: SUR, name: 'Tienda Sur' },
                establishments: [],
              },
            ]
          : [],
      );
    };

    it('reactivar una fila SIN consumir con el prefijo FE de otra tienda de otro NIT se guarda', async () => {
      const { service, prisma } = createOrgService({
        resolution: { ...consumidaDeNorte, current_number: 0, is_active: false },
      });
      conFeDeSur(prisma, { mismoNit: false });

      await service.update(60, { is_active: true } as any);

      expect(prisma.__unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
    });

    it('tax_id heredado igual y NIT DIAN distinto: alta y reactivación pasan, las dos con el candado del NIT DIAN', async () => {
      const llaves = (prisma: any) =>
        new Set(
          (prisma.__unscoped.$executeRaw as jest.Mock).mock.calls.map(
            (c: any[]) => c[1],
          ),
        );
      const nitDian: [string, string] = ['901111111-1', '902222222-2'];

      const alta = createOrgService({ fiscal_scope: 'STORE' });
      conFeDeSur(alta.prisma, { nitDian });
      await alta.service.create(facturaVentaValida() as any);
      expect(
        alta.prisma.__unscoped.invoice_resolutions.create,
      ).toHaveBeenCalledTimes(1);

      const edicion = createOrgService({
        resolution: { ...consumidaDeNorte, current_number: 0, is_active: false },
      });
      conFeDeSur(edicion.prisma, { nitDian });
      await edicion.service.update(60, { is_active: true } as any);
      expect(
        edicion.prisma.__unscoped.invoice_resolutions.update,
      ).toHaveBeenCalledTimes(1);

      const esperada = new Set(['numbering:901111111:fe:sales_invoice']);
      expect(llaves(alta.prisma)).toEqual(esperada);
      expect(llaves(edicion.prisma)).toEqual(esperada);
    });

    it('reactivar una fila SIN consumir cuyo rango cruza otra serie del mismo NIT se rechaza con 018', async () => {
      const { service, prisma } = createOrgService({
        resolution: { ...consumidaDeNorte, current_number: 0, is_active: false },
      });
      conFeDeSur(prisma, { mismoNit: true });

      const error = await capturarError(() =>
        service.update(60, { is_active: true } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.__unscoped.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('P1-2 · una heredada consumida SIN asignaciones se edita en campos que no son tienda sin RES_005', async () => {
      const { service, prisma } = createOrgService({
        resolution: { ...consumidaDeNorte, id: 62, store_id: null, establishments: [] },
      });

      await service.update(62, { valid_to: '2027-06-30', range_to: 9000 } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { data } = unscoped.invoice_resolutions.update.mock.calls[0][0];
      expect(data).not.toHaveProperty('store_id');
      expect(data.range_to).toBe(9000);
      expect(unscoped.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });

    it('el alta con el prefijo FE que otra tienda de otro NIT tiene vigente pasa (numeración independiente)', async () => {
      const { service, prisma } = createOrgService({ fiscal_scope: 'STORE' });
      conFeDeSur(prisma, { mismoNit: false });

      await service.create(facturaVentaValida() as any);

      expect(prisma.__unscoped.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    });

    it('el alta que cruza el rango de otra tienda con el mismo NIT se rechaza con 018 y mensaje claro', async () => {
      const { service, prisma } = createOrgService({ fiscal_scope: 'STORE' });
      conFeDeSur(prisma, { mismoNit: true });

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(error.getResponse().message).toBe(
        'El rango 1–5000 del prefijo FE se cruza con el de la tienda Tienda Sur, que factura con el mismo NIT; ajusta el rango o el prefijo.',
      );
      expect(prisma.__unscoped.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('un PATCH con dos tiendas en la lista rechaza con ESTABLISHMENT_003', async () => {
      const { service, prisma } = createOrgService({
        resolution: { ...consumidaDeNorte, current_number: 0 },
        org_stores: [{ id: NORTE }, { id: SUR }],
      });

      const error = await capturarError(() =>
        service.update(60, { establishment_store_ids: [NORTE, SUR] } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect(prisma.__unscoped.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('un PATCH sin la lista no toca la asignación', async () => {
      const { service, prisma } = createOrgService({
        resolution: consumidaDeNorte,
      });

      await service.update(60, { is_active: false } as any);

      const unscoped: any = prisma.__unscoped;
      expect(unscoped.invoice_resolution_establishments.findMany).not.toHaveBeenCalled();
      expect(unscoped.stores.findMany).not.toHaveBeenCalled();
    });

    it('filtra el listado por tienda: suya por store_id o por asignación', async () => {
      const { service, prisma } = createOrgService();

      await service.findAll(undefined, false, SUR);

      expect(prisma.invoice_resolutions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organization_id: ORGANIZATION_ID,
            archived_at: null,
            OR: [
              { store_id: SUR },
              { store_id: null, establishments: { some: { store_id: SUR } } },
            ],
          },
        }),
      );
    });
  });
});
