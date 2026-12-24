import { VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResolutionsService } from './resolutions.service';
import { internalSeriesResolutionNumber } from '../utils/invoice-number-generator';

/**
 * Validación cruzada de resoluciones DIAN.
 *
 * Lo que estas pruebas protegen no es una regla de formulario: es un consecutivo
 * autorizado. `invoice-flow.service.ts` inyecta `resolution.technical_key` para
 * TODOS los tipos de documento y `dian-direct.provider.ts` la prefiere sobre
 * `config.software_pin`; una ClTec guardada en la resolución de un documento
 * soporte hace que su CUDS se firme con la clave equivocada, la DIAN lo rechaza
 * y el número que gastó no vuelve. El único punto donde eso se puede impedir es
 * al guardar la resolución, que es lo que se prueba aquí.
 *
 * El servicio es además el cuello común del panel del comerciante y de la
 * consola de super admin (`TenantResolutionsController` lo reusa vía
 * `TenantContextRunner`), así que probarlo cubre las dos consolas.
 */
describe('ResolutionsService (validación fiscal por tipo de documento)', () => {
  const ORGANIZATION_ID = 1;
  const STORE_ID = 7;
  const ACCOUNTING_ENTITY_ID = 42;

  /** ClTec de ejemplo con la forma que entrega la DIAN (hex de 40 caracteres). */
  const CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

  const createPrismaMock = (overrides: {
    resolution?: Record<string, unknown> | null;
    duplicate?: Record<string, unknown> | null;
    others?: Array<{ id: number }>;
    entity?: { fiscal_scope: string; store_id: number | null };
  } = {}) => {
    const withoutScopeFindFirst = jest
      .fn()
      .mockResolvedValue(overrides.duplicate ?? null);

    const scoped = {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest
          .fn()
          .mockResolvedValue(
            overrides.resolution === undefined ? null : overrides.resolution,
          ),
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
    };
    // El cliente scopeado no tiene `$transaction`: el servicio escribe por
    // `withoutScope()`. `create`/`update` se comparten con el scoped para que
    // las aserciones existentes sigan viendo la escritura.
    const unscoped: any = {
      // Guarda de numeración entre cuentas: sin entidad no hay NIT que cruzar.
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        // F8 · por defecto, entidad de tienda (modo STORE).
        findUnique: jest.fn().mockResolvedValue(
          overrides.entity ?? { fiscal_scope: 'STORE', store_id: STORE_ID },
        ),
      },
      stores: { findMany: jest.fn().mockResolvedValue([]) },
      invoice_resolution_establishments: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      invoice_resolutions: {
        findFirst: withoutScopeFindFirst,
        findMany: jest.fn().mockResolvedValue(overrides.others ?? []),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: scoped.create,
        update: scoped.update,
      },
      $transaction: jest.fn((fn: any) => fn(unscoped)),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };

    return {
      invoice_resolutions: scoped,
      invoices: { count: jest.fn().mockResolvedValue(0) },
      withoutScope: jest.fn().mockReturnValue(unscoped),
      __withoutScopeFindFirst: withoutScopeFindFirst,
      __unscoped: unscoped,
    };
  };

  type PrismaMock = ReturnType<typeof createPrismaMock>;

  const createService = (
    overrides: Parameters<typeof createPrismaMock>[0] = {},
  ): { service: ResolutionsService; prisma: PrismaMock; fiscalScope: any } => {
    const prisma = createPrismaMock(overrides);
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest
        .fn()
        // Entidad de la tienda (modo STORE) por defecto.
        .mockResolvedValue({ id: ACCOUNTING_ENTITY_ID, store_id: STORE_ID }),
    };
    // La ClTec ya no se escribe a pelo: pasa por `TechnicalKeyVaultService`,
    // que devuelve la terna (claro, cifrado, huella) que el servicio esparce
    // sobre el `data` de Prisma. El doble reproduce esa forma —no un `jest.fn()`
    // vacío— porque un `undefined` esparcido borraría las tres columnas y la
    // prueba pasaría sobre una escritura que en producción pierde la clave.
    const technicalKeyVault = {
      sealForWrite: jest.fn((raw: string | null | undefined) => ({
        technical_key: raw ?? null,
        technical_key_encrypted: raw ? `enc:${raw}` : null,
        technical_key_fingerprint: raw ? `fp:${raw}` : null,
      })),
    };
    const service = new ResolutionsService(
      prisma as any,
      fiscalScope as any,
      technicalKeyVault as any,
    );
    return { service, prisma, fiscalScope };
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
  });

  /** Ejecuta y devuelve la excepción, fallando si la operación pasó. */
  const capturarError = async (
    run: () => Promise<unknown>,
  ): Promise<VendixHttpException> => {
    try {
      await run();
    } catch (error) {
      return error as VendixHttpException;
    }
    throw new Error('Se esperaba un rechazo y la operación se guardó.');
  };

  const codigosDeViolacion = (error: VendixHttpException): string[] => {
    const body = error.getResponse() as any;
    return (body?.details?.violations ?? []).map((v: any) => v.code);
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION_ID,
      store_id: STORE_ID,
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('clave técnica', () => {
    // El documento soporte y el documento equivalente POS SÍ cuelgan de un rango
    // autorizado, y aun así su clave lleva el Software-PIN como 14º campo. Son
    // exactamente los casos donde una ClTec guardada quema numeración real.
    it.each([
      ['support_document', 'DSJL'],
      ['pos_equivalent_document', 'POS'],
      ['credit_note', 'NC'],
    ])(
      'rechaza guardar una clave técnica en %s',
      async (document_type, prefix) => {
        const { service, prisma } = createService();

        const error = await capturarError(() =>
          service.create({
            ...facturaVentaValida(),
            document_type: document_type as any,
            prefix,
            technical_key: CLTEC,
          } as any),
        );

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
        expect(error.getStatus()).toBe(422);
        expect(codigosDeViolacion(error)).toContain(
          'TECHNICAL_KEY_NOT_APPLICABLE',
        );
        // Nombra la corrección, no solo el fallo.
        expect(error.message).toContain('Clave técnica');
        expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
      },
    );

    it('rechaza una factura electrónica de venta sin clave técnica', async () => {
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          technical_key: undefined,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(error.getStatus()).toBe(422);
      expect(codigosDeViolacion(error)).toContain('TECHNICAL_KEY_REQUIRED');
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('acepta una factura electrónica de venta completa', async () => {
      const { service, prisma } = createService();

      await service.create(facturaVentaValida() as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
      const { data } = prisma.invoice_resolutions.create.mock.calls[0][0];
      expect(data.document_type).toBe('sales_invoice');
      expect(data.technical_key).toBe(CLTEC);
      // El cursor arranca justo antes del rango autorizado.
      expect(data.current_number).toBe(0);
    });
  });

  describe('número de resolución', () => {
    // Zanjado por evidencia: la DIAN autorizó a un cliente real el rango `DSJL`
    // bajo modalidad «DOCUMENTO SOPORTE» código 6. Que el XML omita
    // `sts:InvoiceControl` es otra cuestión.
    it('exige número de resolución al documento soporte', async () => {
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          document_type: 'support_document',
          prefix: 'DSJL',
          resolution_number: undefined,
          technical_key: undefined,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(codigosDeViolacion(error)).toContain('RESOLUTION_NUMBER_REQUIRED');
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    // La DIAN no autoriza rango para las notas, pero `generateNextNumber` sigue
    // exigiendo su fila por `document_type`: sin ella lanza
    // `FISCAL_RESOLUTION_MISSING` y no se puede emitir ninguna nota.
    it('acepta una nota crédito sin número de resolución y la rotula como interna', async () => {
      const { service, prisma } = createService();

      await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
      const { data } = prisma.invoice_resolutions.create.mock.calls[0][0];
      expect(data.document_type).toBe('credit_note');
      expect(data.resolution_number).toBe('INTERNA-NC');
      expect(data.technical_key).toBeNull();
    });
  });

  describe('rango y vigencia', () => {
    it('rechaza un rango invertido', async () => {
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          range_from: 9000,
          range_to: 100,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_009');
      expect(error.getStatus()).toBe(400);
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('rechaza un rango que arranca por debajo de 1', async () => {
      const { service } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          range_from: 0,
          range_to: 100,
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_009');
    });

    it('rechaza una vigencia invertida', async () => {
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          valid_from: '2027-01-15',
          valid_to: '2026-01-15',
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_010');
      expect(error.getStatus()).toBe(400);
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });
  });

  describe('edición de una resolución ya consumida', () => {
    /**
     * Fila deliberadamente sucia: documento soporte CON clave técnica, del tipo
     * que existía antes de esta validación, y ya consumida (`current_number`
     * pasó de `range_from`) — el caso real de la resolución SETP de habilitación,
     * que no se puede borrar porque quemó numeración.
     */
    const resolucionConsumidaSucia = {
      id: 55,
      organization_id: ORGANIZATION_ID,
      store_id: STORE_ID,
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
    };

    it('permite desactivarla aunque incumpla el contrato', async () => {
      const { service, prisma } = createService({
        resolution: resolucionConsumidaSucia,
      });

      await service.update(55, { is_active: false } as any);

      expect(prisma.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { data } = prisma.invoice_resolutions.update.mock.calls[0][0];
      expect(data).toEqual({ is_active: false });
    });

    it('permite borrar la clave técnica mal guardada', async () => {
      const { service, prisma } = createService({
        resolution: resolucionConsumidaSucia,
      });

      await service.update(55, { technical_key: null } as any);

      const { data } = prisma.invoice_resolutions.update.mock.calls[0][0];
      // Borrar la clave limpia las TRES columnas, no sólo el texto plano. Dejar
      // la copia cifrada sería peor que no borrar nada: el vault prefiere la
      // cifrada al revelar, así que el emisor seguiría hasheando la ClTec que el
      // comerciante creyó haber quitado.
      expect(data).toEqual({
        technical_key: null,
        technical_key_encrypted: null,
        technical_key_fingerprint: null,
      });
    });

    it('bloquea cambiar los campos que fijan su identidad fiscal', async () => {
      const { service, prisma } = createService({
        resolution: resolucionConsumidaSucia,
      });

      const error = await capturarError(() =>
        service.update(55, { prefix: 'OTRO' } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_005');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('bloquea bajar el techo del rango por debajo de lo ya numerado', async () => {
      const { service, prisma } = createService({
        resolution: resolucionConsumidaSucia,
      });

      const error = await capturarError(() =>
        service.update(55, { range_to: 10 } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_009');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('edición del rango: candado del emisor (018/017) ANTES del de la resolución, como el generador', async () => {
      const { service, prisma } = createService({
        resolution: resolucionConsumidaSucia,
      });
      const unscoped = prisma.__unscoped;

      await service.update(55, { range_to: 6000 } as any);

      const issuerCalls = (unscoped.$executeRaw as jest.Mock).mock;
      expect(issuerCalls.calls.length).toBeGreaterThan(0);
      expect(issuerCalls.calls[0][1]).toBe(
        `numbering:entity-${ACCOUNTING_ENTITY_ID}:dsjl:support_document`,
      );
      const raw = (unscoped.$executeRawUnsafe as jest.Mock).mock;
      const rowLockIndex = raw.calls.findIndex((c: any[]) => c.length >= 3);
      expect(rowLockIndex).toBeGreaterThanOrEqual(0);
      // Toda llave del emisor se toma por primera vez ANTES de la resolución;
      // las guardas la vuelven a pedir después (reentrante: no espera).
      const rowOrder = raw.invocationCallOrder[rowLockIndex];
      const before = new Set<string>();
      issuerCalls.calls.forEach((c: any[], i: number) => {
        if (issuerCalls.invocationCallOrder[i] < rowOrder) before.add(c[1]);
        else expect(before.has(c[1])).toBe(true);
      });
      expect(before.size).toBeGreaterThan(0);
    });

    it('rechaza añadirle una clave técnica al reeditarla', async () => {
      const { service, prisma } = createService({
        resolution: {
          ...resolucionConsumidaSucia,
          technical_key: null,
        },
      });

      const error = await capturarError(() =>
        service.update(55, { technical_key: CLTEC } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(codigosDeViolacion(error)).toContain(
        'TECHNICAL_KEY_NOT_APPLICABLE',
      );
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });
  });

  describe('tipo de documento', () => {
    it('rechaza un tipo que no está en el contrato', async () => {
      const { service } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          document_type: 'factura_inventada',
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
    });

    // La nómina electrónica numera con su propio `NumNE`: registrarle una
    // resolución no habilita nada y sugiere un rango autorizado inexistente.
    it('rechaza registrar una resolución de nómina electrónica', async () => {
      const { service } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          document_type: 'payroll',
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_008');
      expect(error.message).toContain('NumNE');
    });
  });

  describe('una sola serie de notas activa por (entidad, tipo)', () => {
    const notaInactiva = (document_type: string) => ({
      id: 60,
      document_type,
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      store_id: STORE_ID,
      prefix: 'NC',
      resolution_number: 'INTERNA-NC',
      range_from: 1,
      range_to: 1000,
      current_number: 0,
      is_active: false,
      technical_key: null,
    });

    it('crear una NC activa desactiva la previa de la misma entidad y tipo, en una transacción', async () => {
      const { service, prisma } = createService({ others: [{ id: 7 }] });

      const result: any = await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      expect(prisma.__unscoped.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.__unscoped.invoice_resolutions.updateMany).toHaveBeenCalledWith({
        where: {
          accounting_entity_id: ACCOUNTING_ENTITY_ID,
          document_type: 'credit_note',
          is_active: true,
          id: { not: 100 },
          // Solo las series de la tienda (y las viejas sin tienda: la entidad
          // STORE es solo suya). Nunca las de otra tienda.
          OR: [{ store_id: STORE_ID }, { store_id: null }],
        },
        data: { is_active: false },
      });
      expect(result.deactivated_resolution_ids).toEqual([7]);
      expect(result.technical_key_set).toBe(false);
    });

    it('activar una NC desactiva la otra NC activa y no toca ND ni otra entidad', async () => {
      const { service, prisma } = createService({
        resolution: notaInactiva('credit_note'),
        others: [{ id: 8 }],
      });

      const result: any = await service.update(60, { is_active: true } as any);

      const { where } =
        prisma.__unscoped.invoice_resolutions.updateMany.mock.calls[0][0];
      expect(where).toEqual({
        accounting_entity_id: ACCOUNTING_ENTITY_ID,
        document_type: 'credit_note',
        is_active: true,
        id: { not: 60 },
        // Solo la tienda de la serie (+ viejas sin tienda en modo STORE).
        OR: [{ store_id: STORE_ID }, { store_id: null }],
      });
      expect(where.document_type).not.toBe('debit_note');
      expect(result.deactivated_resolution_ids).toEqual([8]);
    });

    it('activar una sales_invoice con otra activa NO dispara la cascada', async () => {
      const { service, prisma } = createService({
        resolution: { ...notaInactiva('sales_invoice'), prefix: 'FE' },
        others: [{ id: 9 }],
      });

      const result: any = await service.update(60, { is_active: true } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      expect(result.deactivated_resolution_ids).toEqual([]);
    });

    it('desactivar una nota no dispara la cascada', async () => {
      const { service, prisma } = createService({
        resolution: { ...notaInactiva('credit_note'), is_active: true },
        others: [{ id: 8 }],
      });

      const result: any = await service.update(60, { is_active: false } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      expect(result.deactivated_resolution_ids).toEqual([]);
    });

    it('activar una NC toma el lock con la llave del generador, antes del write', async () => {
      const { service, prisma } = createService({
        resolution: notaInactiva('credit_note'),
      });

      await service.update(60, { is_active: true } as any);

      const raw = prisma.__unscoped.$executeRawUnsafe;
      expect(raw).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `invoice_resolution:${ACCOUNTING_ENTITY_ID}:credit_note:store:${STORE_ID}`,
      );
      expect(raw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.__unscoped.invoice_resolutions.update.mock.invocationCallOrder[0],
      );
    });

    it('modo ORGANIZATION: activar la NC de la tienda apaga SOLO las de esa tienda, no las viejas sin tienda', async () => {
      const { service, prisma, fiscalScope } = createService({
        entity: { fiscal_scope: 'ORGANIZATION', store_id: null },
        others: [{ id: 7 }],
      });
      fiscalScope.resolveAccountingEntityForFiscal.mockResolvedValue({
        id: ACCOUNTING_ENTITY_ID,
        store_id: null,
      });

      await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: undefined,
        technical_key: undefined,
      } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ store_id: STORE_ID }),
        }),
      );
      const { where } = prisma.__unscoped.invoice_resolutions.updateMany.mock.calls[0][0];
      expect(where).not.toHaveProperty('OR');
    });

    it('crear una NC toma el lock; crear sales_invoice no', async () => {
      const nota = createService();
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

      const venta = createService();
      await venta.service.create(facturaVentaValida() as any);
      expect(venta.prisma.__unscoped.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it('editar el rango de una NC ya activa NO desactiva nada', async () => {
      const { service, prisma } = createService({
        resolution: { ...notaInactiva('credit_note'), is_active: true },
        others: [{ id: 8 }],
      });

      const result: any = await service.update(60, { range_to: 2000 } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      expect(result.deactivated_resolution_ids).toEqual([]);
    });

    it('cambiar el tipo de una fila activa a nota sí dispara la cascada', async () => {
      const { service, prisma } = createService({
        resolution: { ...notaInactiva('debit_note'), is_active: true },
        others: [{ id: 8 }],
      });

      const result: any = await service.update(60, {
        document_type: 'credit_note',
        is_active: true,
      } as any);

      expect(prisma.__unscoped.invoice_resolutions.updateMany).toHaveBeenCalledTimes(1);
      expect(result.deactivated_resolution_ids).toEqual([8]);
    });

    it('crear una serie credit_note activa cuando no existe otra: OK y no desactiva nada', async () => {
      const { service, prisma } = createService({ others: [] });

      const result: any = await service.create({
        ...facturaVentaValida(),
        document_type: 'credit_note',
        prefix: 'NCX',
        resolution_number: undefined,
        technical_key: undefined,
        is_active: true,
      } as any);

      expect(prisma.__unscoped.invoice_resolutions.create).toHaveBeenCalledTimes(1);
      expect(result.deactivated_resolution_ids).toEqual([]);
    });

    it('alta de credit_note con valid_to a +100 años: OK; sales_invoice a +20 años sigue rechazándose', async () => {
      const year = new Date().getUTCFullYear();
      const { service, prisma } = createService({ others: [] });

      await expect(
        service.create({
          ...facturaVentaValida(),
          document_type: 'credit_note',
          prefix: 'NCY',
          resolution_number: undefined,
          technical_key: undefined,
          valid_to: `${year + 100}-01-15`,
        } as any),
      ).resolves.toBeDefined();
      expect(prisma.__unscoped.invoice_resolutions.create).toHaveBeenCalledTimes(1);

      await expect(
        service.create({
          ...facturaVentaValida(),
          valid_to: `${year + 20}-01-15`,
        } as any),
      ).rejects.toThrow(/fuera de rango/);
    });
  });

  describe('edición de una serie de nota (re-sembrado del cursor)', () => {
    const serieNota = (current_number: number) => ({
      id: 61,
      document_type: 'credit_note',
      accounting_entity_id: ACCOUNTING_ENTITY_ID,
      prefix: 'NCVS',
      resolution_number: 'INTERNA-NCVS',
      range_from: 1,
      range_to: 1000,
      current_number,
      valid_from: new Date('2026-01-15'),
      valid_to: new Date('2027-01-15'),
      is_active: true,
      technical_key: null,
    });

    it('serie SIN uso: edita prefijo, rango y vigencia y re-siembra current_number en range_from - 1', async () => {
      const { service, prisma } = createService({ resolution: serieNota(0) });

      await service.update(61, {
        prefix: 'NCX',
        range_from: 500,
        range_to: 900,
        valid_to: '2030-01-15',
      } as any);

      const { data } = prisma.__unscoped.invoice_resolutions.update.mock
        .calls[0][0];
      expect(data.prefix).toBe('NCX');
      expect(data.range_from).toBe(500);
      expect(data.range_to).toBe(900);
      expect(data.current_number).toBe(499);
    });

    it('serie USADA: cambiar el prefijo o range_from se rechaza con INVOICING_RESOLUTION_005 sin escribir', async () => {
      for (const dto of [{ prefix: 'NCX' }, { range_from: 5 }]) {
        const { service, prisma } = createService({ resolution: serieNota(3) });

        const error = await capturarError(() => service.update(61, dto as any));

        expect(error.errorCode).toBe('INVOICING_RESOLUTION_005');
        expect(prisma.__unscoped.invoice_resolutions.update).not.toHaveBeenCalled();
      }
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
      const { service, prisma } = createService({ resolution: facturaSinUso });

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
      const { service } = createService({ resolution: facturaSinUso });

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
      const ctx = createService({ others: [filaAjena] });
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

  describe('POR TIENDA · el alta de la tienda', () => {
    it('sin tienda en el contexto rechaza con ESTABLISHMENT_003 y no escribe', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORGANIZATION_ID,
        store_id: undefined,
      } as any);
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect((error.getResponse() as any).message).toContain(
        'cada numeración pertenece a una sola tienda',
      );
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
      expect(prisma.__unscoped.$transaction).not.toHaveBeenCalled();
    });

    it('guarda la numeración con el store_id de la tienda del contexto', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORGANIZATION_ID,
        store_id: STORE_ID,
      } as any);
      const { service, prisma } = createService();

      await service.create(facturaVentaValida() as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          store_id: STORE_ID,
          accounting_entity_id: ACCOUNTING_ENTITY_ID,
        }),
      });
    });
  });

  describe('F8 · tienda bajo modo ORGANIZATION', () => {
    const ORG_ENTITY = { fiscal_scope: 'ORGANIZATION', store_id: null };

    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORGANIZATION_ID,
        store_id: STORE_ID,
      } as any);
    });

    it('lista solo sus numeraciones (por tienda, notas incluidas)', async () => {
      const { service, prisma } = createService({ entity: ORG_ENTITY });
      prisma.invoice_resolutions.findMany.mockResolvedValue([
        {
          id: 1,
          prefix: 'TB',
          technical_key: null,
          establishments: [{ store_id: STORE_ID, store: { name: 'Tienda Sur' } }],
        },
      ]);

      const rows: any[] = await service.findAll();

      expect(prisma.invoice_resolutions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            archived_at: null,
            // Solo SUS numeraciones (por store_id o asignación), notas incluidas.
            OR: [
              { store_id: STORE_ID },
              { store_id: null, establishments: { some: { store_id: STORE_ID } } },
            ],
          },
        }),
      );
      expect(rows[0].establishments).toEqual([{ store_name: 'Tienda Sur' }]);
    });

    it('la tienda no asigna ni quita tiendas: eso se hace desde la organización', async () => {
      const { service, prisma } = createService({ entity: ORG_ENTITY });

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          establishment_store_ids: [],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_003');
      expect((error.getResponse() as any).message).toContain(
        'desde el panel de la organización',
      );
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('por id solo encuentra sus resoluciones (no las de otra tienda)', async () => {
      const { service, prisma } = createService({ entity: ORG_ENTITY });

      const error = await capturarError(() => service.findOne(1));

      expect(error.errorCode).toBe('INVOICING_FIND_002');
      expect(prisma.invoice_resolutions.findFirst.mock.calls[0][0].where).toEqual({
        id: 1,
        OR: [
          { store_id: STORE_ID },
          { store_id: null, establishments: { some: { store_id: STORE_ID } } },
        ],
      });
    });

    it('en modo STORE el listado no cambia', async () => {
      const { service, prisma } = createService();

      await service.findAll();

      expect(prisma.invoice_resolutions.findMany.mock.calls[0][0].where).toEqual(
        { archived_at: null },
      );
    });

    it('en modo STORE asignar otra tienda responde ESTABLISHMENT_001', async () => {
      const { service, prisma } = createService();

      const error = await capturarError(() =>
        service.create({
          ...facturaVentaValida(),
          establishment_store_ids: [STORE_ID + 1],
        } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_001');
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });
  });

  describe('prefijo compartido con numeración independiente (Rafael, 11-dic)', () => {
    const OTRA_ENTIDAD = 43;
    /** Resolución vigente de OTRA tienda (modo STORE, otra entidad). */
    const deOtraTienda = (partial: Record<string, unknown> = {}) => ({
      id: 901,
      organization_id: ORGANIZATION_ID,
      store_id: 8,
      accounting_entity_id: OTRA_ENTIDAD,
      document_type: 'sales_invoice',
      prefix: 'FE',
      range_from: 1,
      range_to: 5000,
      current_number: 0,
      is_active: true,
      archived_at: null,
      valid_to: new Date('2099-01-01'),
      store: { id: 8, name: 'Tienda Norte' },
      establishments: [],
      ...partial,
    });

    /**
     * Organización con dos entidades: la propia (42) y la de la otra tienda
     * (43). `mismoNit` decide si facturan con el mismo NIT. Con `nitDian` las
     * dos heredan el `tax_id` de la organización y su NIT real —el propio y el
     * de la otra tienda— está en la configuración DIAN. La base de
     * resoluciones responde como Postgres al filtro de la validación
     * (entidades, prefijo sin mayúsculas, tipo y solape de rango).
     */
    const organizacion = (
      prisma: PrismaMock,
      rows: any[],
      opts: { mismoNit: boolean } | { nitDian: [string, string] },
    ) => {
      const unscoped = prisma.__unscoped;
      const nit_dian = 'nitDian' in opts ? opts.nitDian : null;
      const tax: Record<number, string> =
        'nitDian' in opts
          ? {
              [ACCOUNTING_ENTITY_ID]: '900999999-1',
              [OTRA_ENTIDAD]: '900999999-1',
            }
          : {
              [ACCOUNTING_ENTITY_ID]: '900123456-1',
              [OTRA_ENTIDAD]: opts.mismoNit ? '900.123.456' : '800555444-2',
            };
      const dianOf = (id: number) =>
        nit_dian
          ? [{ nit: nit_dian[id === ACCOUNTING_ENTITY_ID ? 0 : 1] }]
          : [];
      unscoped.accounting_entities.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          tax[args?.where?.id] !== undefined
            ? {
                tax_id: tax[args.where.id],
                dian_configurations: dianOf(args.where.id),
              }
            : null,
        ),
      );
      unscoped.accounting_entities.findMany.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.organization_id === ORGANIZATION_ID
            ? Object.entries(tax).map(([id, tax_id]) => ({
                id: Number(id),
                tax_id,
                dian_configurations: dianOf(Number(id)),
              }))
            : [],
        ),
      );
      unscoped.invoice_resolutions.findMany.mockImplementation((args: any) => {
        const w = args?.where ?? {};
        if (!w.accounting_entity_id?.in || w.range_from === undefined) {
          return Promise.resolve([]);
        }
        return Promise.resolve(
          rows.filter(
            (r) =>
              w.accounting_entity_id.in.includes(r.accounting_entity_id) &&
              String(r.prefix).toLowerCase() ===
                String(w.prefix?.equals ?? w.prefix).toLowerCase() &&
              r.document_type === w.document_type &&
              r.range_from <= w.range_from.lte &&
              r.range_to >= w.range_to.gte &&
              (w.id?.not === undefined || r.id !== w.id.not),
          ),
        );
      });
    };

    it('Kava 11 / Licores K&K · NIT distinto, mismo prefijo y rango cruzado: el alta pasa', async () => {
      const { service, prisma } = createService();
      organizacion(prisma, [deOtraTienda({ prefix: 'LKVS' })], {
        mismoNit: false,
      });

      await service.create({ ...facturaVentaValida(), prefix: 'LKVS' } as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    });

    it('mismo NIT, mismo prefijo y rango cruzado: rechaza con 018 y el mensaje claro', async () => {
      const { service, prisma } = createService();
      organizacion(prisma, [deOtraTienda({ range_from: 4000, range_to: 9000 })], {
        mismoNit: true,
      });

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect((error.getResponse() as any).message).toBe(
        'El rango 1–5000 del prefijo FE se cruza con el de la tienda Tienda Norte, que factura con el mismo NIT; ajusta el rango o el prefijo.',
      );
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('la guarda 018 corre DENTRO de la transacción y tras el candado (NIT, prefijo, tipo) de la 017', async () => {
      const { service, prisma } = createService();
      organizacion(prisma, [deOtraTienda({ range_from: 4000, range_to: 9000 })], {
        mismoNit: true,
      });
      const unscoped = prisma.__unscoped;

      await capturarError(() => service.create(facturaVentaValida() as any));

      expect(unscoped.$transaction).toHaveBeenCalledTimes(1);
      const keys = (unscoped.$executeRaw as jest.Mock).mock.calls.map(
        (c: any[]) => c[1],
      );
      expect(keys).toEqual(['numbering:900123456:fe:sales_invoice']);
      const guardRead = (unscoped.invoice_resolutions.findMany as jest.Mock).mock
        .invocationCallOrder[0];
      expect((unscoped.$transaction as jest.Mock).mock.invocationCallOrder[0])
        .toBeLessThan(guardRead);
      expect((unscoped.$executeRaw as jest.Mock).mock.invocationCallOrder[0])
        .toBeLessThan(guardRead);
    });

    it('007 · el prefijo repetido en la MISMA entidad sigue rechazado, con un texto que no contradice la regla por NIT', async () => {
      const { service, prisma } = createService({
        duplicate: {
          id: 88,
          resolution_number: '18760000000001',
          document_type: 'sales_invoice',
          is_active: true,
        },
      });

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_007');
      expect(error.message).toBe(
        'Ya existe una resolución con prefijo "FE" (número 18760000000001). Ese prefijo ya está en otra resolución de esta misma entidad contable; edita esa resolución o usa otro prefijo.',
      );
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('mismo NIT, mismo prefijo y rangos disjuntos: el alta pasa', async () => {
      const { service, prisma } = createService();
      organizacion(
        prisma,
        [deOtraTienda({ range_from: 5001, range_to: 9000 })],
        { mismoNit: true },
      );

      await service.create(facturaVentaValida() as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    });

    it('mismo NIT: la fila archivada pero consumida que se cruza también rechaza', async () => {
      const { service, prisma } = createService();
      organizacion(
        prisma,
        [
          deOtraTienda({
            is_active: false,
            archived_at: new Date('2026-02-01'),
            current_number: 40,
          }),
        ],
        { mismoNit: true },
      );

      const error = await capturarError(() =>
        service.create(facturaVentaValida() as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    it('mismo NIT: una fila sin consumir que no está vigente no bloquea', async () => {
      const { service, prisma } = createService();
      organizacion(prisma, [deOtraTienda({ is_active: false })], {
        mismoNit: true,
      });

      await service.create(facturaVentaValida() as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    });

    it('mismo NIT: el mismo prefijo en OTRO tipo de documento no bloquea', async () => {
      const { service, prisma } = createService();
      organizacion(
        prisma,
        [deOtraTienda({ document_type: 'support_document' })],
        { mismoNit: true },
      );

      await service.create(facturaVentaValida() as any);

      expect(prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    });

    it('SETP sigue exento aunque el mismo NIT tenga el rango de pruebas', async () => {
      const { service, prisma } = createService();
      organizacion(
        prisma,
        [deOtraTienda({ prefix: 'SETP', range_from: 990000000, range_to: 995000000 })],
        { mismoNit: true },
      );

      const error = await service
        .create({
          ...facturaVentaValida(),
          prefix: 'SETP',
          range_from: 990000000,
          range_to: 995000000,
        } as any)
        .then(
          () => null,
          (e: any) => e,
        );

      expect(error?.errorCode).not.toBe('INVOICING_RESOLUTION_018');
    });

    const propia = {
      id: 77,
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
      is_active: true,
      technical_key: CLTEC,
      establishments: [],
    };

    it('editar la vigencia sin tocar prefijo ni rango no juzga (datos heredados)', async () => {
      const { service, prisma } = createService({ resolution: propia });
      organizacion(prisma, [deOtraTienda()], { mismoNit: true });

      await service.update(77, { valid_to: '2027-06-30', prefix: 'FE' } as any);

      expect(prisma.invoice_resolutions.update).toHaveBeenCalledTimes(1);
    });

    it('cambiar al prefijo de otra tienda con NIT distinto se guarda', async () => {
      const { service, prisma } = createService({
        resolution: { ...propia, prefix: 'FEX' },
      });
      organizacion(prisma, [deOtraTienda()], { mismoNit: false });

      await service.update(77, { prefix: 'FE' } as any);

      expect(prisma.invoice_resolutions.update).toHaveBeenCalledTimes(1);
    });

    it('tax_id heredado igual y NIT DIAN distinto: alta y edición pasan, las dos con el candado del NIT DIAN', async () => {
      const llaves = (prisma: PrismaMock) =>
        new Set(
          (prisma.__unscoped.$executeRaw as jest.Mock).mock.calls.map(
            (c: any[]) => c[1],
          ),
        );
      const nitDian: [string, string] = ['901111111-1', '902222222-2'];

      const alta = createService();
      organizacion(alta.prisma, [deOtraTienda()], { nitDian });
      await alta.service.create(facturaVentaValida() as any);
      expect(alta.prisma.invoice_resolutions.create).toHaveBeenCalledTimes(1);

      const edicion = createService({
        resolution: { ...propia, prefix: 'FEX' },
      });
      organizacion(edicion.prisma, [deOtraTienda()], { nitDian });
      await edicion.service.update(77, { prefix: 'FE' } as any);
      expect(edicion.prisma.invoice_resolutions.update).toHaveBeenCalledTimes(1);

      const esperada = new Set(['numbering:901111111:fe:sales_invoice']);
      expect(llaves(alta.prisma)).toEqual(esperada);
      expect(llaves(edicion.prisma)).toEqual(esperada);
    });

    it('NIT DIAN igual aunque el tax_id no lo diga: editar hacia un rango cruzado se rechaza con 018', async () => {
      const { service, prisma } = createService({
        resolution: { ...propia, prefix: 'FEX' },
      });
      organizacion(prisma, [deOtraTienda()], {
        nitDian: ['901111111-1', '901.111.111'],
      });

      const error = await capturarError(() =>
        service.update(77, { prefix: 'FE' } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('cambiar al prefijo de otra tienda con el mismo NIT y rango cruzado se rechaza', async () => {
      const { service, prisma } = createService({
        resolution: { ...propia, prefix: 'FEX' },
      });
      organizacion(prisma, [deOtraTienda()], { mismoNit: true });

      const error = await capturarError(() =>
        service.update(77, { prefix: 'FE' } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('mover el rango hasta cruzarse con otra serie del mismo NIT se rechaza', async () => {
      const { service, prisma } = createService({ resolution: propia });
      organizacion(
        prisma,
        [deOtraTienda({ range_from: 5001, range_to: 9000 })],
        { mismoNit: true },
      );

      const error = await capturarError(() =>
        service.update(77, { range_to: 6000 } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('reactivar una fila SIN consumir con prefijo de otra tienda de otro NIT se guarda', async () => {
      const { service, prisma } = createService({
        resolution: { ...propia, is_active: false },
      });
      organizacion(prisma, [deOtraTienda()], { mismoNit: false });

      await service.update(77, { is_active: true } as any);

      expect(prisma.invoice_resolutions.update).toHaveBeenCalledTimes(1);
    });

    it('reactivar una fila SIN consumir cuyo rango tomó otra serie del mismo NIT se rechaza', async () => {
      const { service, prisma } = createService({
        resolution: { ...propia, is_active: false },
      });
      organizacion(prisma, [deOtraTienda()], { mismoNit: true });

      const error = await capturarError(() =>
        service.update(77, { is_active: true } as any),
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_018');
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });
  });
});
