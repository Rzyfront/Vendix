import {
  InvoiceNumberGenerator,
  INTERNAL_SERIES_BLOCK,
  INTERNAL_SERIES_INITIAL_RANGE,
  INTERNAL_SERIES_VALIDITY_YEARS,
} from './invoice-number-generator';

/**
 * ClTec de 40 hexadecimales, la forma que emite la DIAN. Es load-bearing en los
 * fixtures de `sales_invoice`: el generador rechaza ese tipo si la resolución no
 * trae una clave utilizable, porque el 14º campo de su CUFE es esta clave y un
 * rechazo de la DIAN gasta el consecutivo autorizado sin devolverlo.
 */
const VALID_CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

describe('InvoiceNumberGenerator', () => {
  const createService = (txOverrides: any = {}) => {
    const resolution = {
      id: 9,
      prefix: 'FE',
      current_number: 10,
      // `range_from` is load-bearing: the generator floors the cursor at
      // `range_from - 1`, so omitting it made the floor comparison NaN and the
      // fixture only passed by accident.
      range_from: 1,
      range_to: 20,
      technical_key: VALID_CLTEC,
    };
    const tx = {
      $executeRawUnsafe: jest.fn(),
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue(resolution),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...resolution, current_number: 11 }),
      },
      // Entidad de tienda por defecto: modo STORE, sin filtro por establecimiento.
      accounting_entities: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ fiscal_scope: 'STORE', store_id: 5 }),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sur' }),
      },
      ...txOverrides,
    };
    const client = {
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const prisma = { withoutScope: () => client };
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn(),
    };

    // Doble de la bóveda con la MISMA preferencia que el servicio real: la
    // copia cifrada manda y la plana sólo es respaldo. El generador valida por
    // aquí justamente para no aprobar una clave distinta de la que se hashea.
    const technicalKeyVault = {
      reveal: jest.fn(
        (stored: any) =>
          stored?.technical_key_encrypted ?? stored?.technical_key ?? null,
      ),
    };

    return {
      service: new InvoiceNumberGenerator(
        prisma as any,
        fiscalScope as any,
        technicalKeyVault as any,
      ),
      tx,
      fiscalScope,
      technicalKeyVault,
    };
  };

  describe('F8 · resolución por establecimiento (modo ORGANIZATION)', () => {
    const orgEntity = () => ({
      accounting_entities: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ fiscal_scope: 'ORGANIZATION', store_id: null }),
      },
    });

    it('numera solo con la resolución asignada a la tienda que emite', async () => {
      const { service, tx } = createService(orgEntity());

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          store_id: 12,
          document_type: 'sales_invoice',
        }),
      ).resolves.toEqual({ invoice_number: 'FE11', resolution_id: 9 });

      expect(tx.invoice_resolutions.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
          establishments: { some: { store_id: 12 } },
        }),
        orderBy: { created_at: 'desc' },
      });
    });

    it('P2-1 · dos tiendas con resoluciones distintas numeran cada una con la suya, sin cruzar consecutivos', async () => {
      // Norte (11) tiene «FN» y Sur (12) tiene «FS», de la misma entidad de
      // organización. Base en memoria: la selección filtra por tienda y el
      // incremento va por la fila elegida.
      const rows = [
        { id: 31, prefix: 'FN', current_number: 4, range_from: 1, range_to: 100, technical_key: VALID_CLTEC, store_ids: [11] },
        { id: 32, prefix: 'FS', current_number: 500, range_from: 501, range_to: 600, technical_key: VALID_CLTEC, store_ids: [12] },
      ];
      const pick = (id: number) => {
        const { store_ids, ...row } = rows.find((r) => r.id === id)!;
        return { ...row };
      };
      const { service, tx } = createService({
        ...orgEntity(),
        invoice_resolutions: {
          findFirst: jest.fn(async ({ where }: any) => {
            const store_id = where.establishments?.some?.store_id;
            const row = rows.find((r) => r.store_ids.includes(store_id));
            return row ? pick(row.id) : null;
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            const row = rows.find((r) => r.id === where.id)!;
            if (!(row.current_number < where.current_number.lt)) return { count: 0 };
            row.current_number = data.current_number;
            return { count: 1 };
          }),
          findUnique: jest.fn(async ({ where }: any) => pick(where.id)),
        },
      });
      const emit = (store_id: number) =>
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          store_id,
          document_type: 'sales_invoice',
        });

      const issued: string[] = [];
      for (const store_id of [11, 12, 11, 12, 12]) {
        issued.push((await emit(store_id)).invoice_number);
      }
      // En paralelo también: cada una sigue su propio cursor.
      const parallel = await Promise.all([emit(11), emit(12)]);

      expect(issued).toEqual(['FN5', 'FS501', 'FN6', 'FS502', 'FS503']);
      expect(parallel.map((r) => r.invoice_number)).toEqual(['FN7', 'FS504']);
      expect(rows.map((r) => r.current_number)).toEqual([7, 504]);
      expect(
        tx.invoice_resolutions.updateMany.mock.calls.every(
          ([args]: any) => [31, 32].includes(args.where.id),
        ),
      ).toBe(true);
    });

    it.each(['sales_invoice', 'support_document', 'pos_equivalent_document'])(
      'sin resolución asignada (%s) rechaza con ESTABLISHMENT_002 y no consume consecutivo',
      async (document_type) => {
        const { service, tx } = createService({
          ...orgEntity(),
          invoice_resolutions: {
            // Hay una resolución SIN asignar en la entidad, pero el filtro la
            // excluye: la consulta con `establishments` devuelve null.
            findFirst: jest.fn().mockResolvedValue(null),
            updateMany: jest.fn(),
            update: jest.fn(),
            create: jest.fn(),
            findUnique: jest.fn(),
          },
        });

        const error = await service
          .generateNextNumber({
            organization_id: 1,
            accounting_entity_id: 77,
            store_id: 12,
            document_type: document_type as any,
          })
          .catch((e: any) => e);

        expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_002');
        expect(error.getStatus()).toBe(403);
        const { message, details } = error.getResponse();
        // P1-2: dice por qué se bloquea y que la salida es crear y asignar una
        // resolución NUEVA (la compartida con numeración usada no se reasigna).
        expect(message).toContain(
          'Esta tienda (Tienda Sur) no puede emitir',
        );
        expect(message).toContain('porque no tiene una resolución asignada');
        expect(message).toContain(
          'La organización debe crear una resolución nueva para esta tienda y asignársela en Organización → Facturación → Resoluciones.',
        );
        expect(message).toContain(
          'Una resolución que ya usó numeración no se puede asignar a otra tienda.',
        );
        expect(message).not.toMatch(/\b12\b/);
        const link = `/admin/invoicing/resolutions?create=${document_type}&establishment_store_id=12`;
        expect(details.remediation_link).toBe(link);
        expect(details.pending).toEqual([
          expect.objectContaining({ code: 'establishment.resolution', link }),
        ]);
        expect(tx.invoice_resolutions.findFirst).toHaveBeenCalledTimes(1);
        expect(tx.invoice_resolutions.updateMany).not.toHaveBeenCalled();
        expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
        expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
      },
    );

    it('sin tienda en el contexto no usa ninguna resolución', async () => {
      const { service, tx } = createService({
        ...orgEntity(),
        invoice_resolutions: {
          findFirst: jest.fn().mockResolvedValue(null),
          updateMany: jest.fn(),
          findUnique: jest.fn(),
        },
      });

      const error = await service
        .generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        })
        .catch((e: any) => e);

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_002');
      expect(error.getResponse().message).toContain('(sin tienda)');
      expect(tx.invoice_resolutions.findFirst.mock.calls[0][0].where).toEqual(
        expect.objectContaining({
          establishments: { some: { id: { lt: 0 } } },
        }),
      );
      expect(tx.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    });

    it('las notas siguen numerando con la serie interna de la entidad', async () => {
      const { service, tx } = createService(orgEntity());

      await service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        store_id: 12,
        document_type: 'credit_note',
      });

      const where = tx.invoice_resolutions.findFirst.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('establishments');
      expect(tx.accounting_entities.findUnique).not.toHaveBeenCalled();
    });

    it('en modo STORE la selección no cambia', async () => {
      const { service, tx } = createService();

      await service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        store_id: 12,
        document_type: 'sales_invoice',
      });

      const where = tx.invoice_resolutions.findFirst.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('establishments');
    });
  });

  it('locks and increments by accounting entity and fiscal document type', async () => {
    const { service, tx, fiscalScope } = createService();

    await expect(
      service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'support_document',
      }),
    ).resolves.toEqual({ invoice_number: 'FE11', resolution_id: 9 });

    expect(fiscalScope.resolveAccountingEntityForFiscal).not.toHaveBeenCalled();
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'invoice_resolution:77:support_document',
    );
    expect(tx.invoice_resolutions.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        accounting_entity_id: 77,
        document_type: 'support_document',
        is_active: true,
      }),
      orderBy: { created_at: 'desc' },
    });
    expect(tx.invoice_resolutions.updateMany).toHaveBeenCalledWith({
      where: { id: 9, current_number: { lt: 20 } },
      // ABSOLUTE assignment, not `{ increment: 1 }`. The value written is the
      // FLOORED cursor + 1, and only an absolute write can carry the floor. It is
      // safe because the advisory lock above serializes allocation, so no
      // concurrent transaction can slip between the read and this write.
      data: { current_number: 11 },
    });
  });

  /**
   * A resolution whose cursor drifted below its authorized floor (a fresh row left
   * at 0, a bad import) would emit numbers starting at 1 under a blind
   * `increment: 1`. The DIAN rejects every number outside the authorized range,
   * and each rejection still consumes the attempt — so the floor is what keeps a
   * drifted cursor from burning the whole block.
   */
  it('floors a drifted cursor at range_from instead of emitting out-of-range numbers', async () => {
    const { service, tx } = createService({
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          prefix: 'FE',
          current_number: 0,
          range_from: 990,
          range_to: 1000,
          technical_key: VALID_CLTEC,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          prefix: 'FE',
          current_number: 990,
          range_from: 990,
          range_to: 1000,
          technical_key: VALID_CLTEC,
        }),
      },
    });

    await expect(
      service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
      }),
    ).resolves.toEqual({ invoice_number: 'FE990', resolution_id: 9 });

    // First number of a drifted resolution is exactly `range_from`, not 1.
    expect(tx.invoice_resolutions.updateMany).toHaveBeenCalledWith({
      where: { id: 9, current_number: { lt: 1000 } },
      data: { current_number: 990 },
    });
  });

  it('resolves the fiscal accounting entity when not provided', async () => {
    const { service, fiscalScope } = createService();
    fiscalScope.resolveAccountingEntityForFiscal.mockResolvedValue({ id: 501 });

    await service.generateNextNumber({
      organization_id: 1,
      store_id: 30,
      document_type: 'sales_invoice',
    });

    expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
      organization_id: 1,
      store_id: 30,
    });
  });

  it('blocks exhausted fiscal ranges without allocating a number', async () => {
    const { service } = createService({
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          prefix: 'FE',
          current_number: 20,
          range_from: 1,
          range_to: 20,
          technical_key: VALID_CLTEC,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn(),
      },
    });

    await expect(
      service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
      }),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_EXHAUSTED' });
  });

  /**
   * REGRESIÓN DE UN INCIDENTE DE PRODUCCIÓN.
   *
   * Una resolución guardó una ClTec de 38 caracteres —hexadecimales válidos, dos
   * perdidos al copiarla— y nadie miró su forma. El XML salió impecable (la ClTec
   * no viaja en él), la DIAN recomputó el CUFE con la clave verdadera, los hashes
   * difirieron y rechazó la factura. El consecutivo autorizado ya estaba gastado
   * y eso no se recupera.
   *
   * Lo que estos tests fijan no es sólo que falle, sino DÓNDE: antes del
   * `updateMany` que mueve el cursor. Un fallo posterior sería indistinguible del
   * rechazo de la DIAN en lo único que importa — el número perdido.
   */
  describe('precondición de clave técnica (sales_invoice)', () => {
    const withKey = (technical_key: string | null) => {
      const row = {
        id: 9,
        prefix: 'FE',
        current_number: 10,
        range_from: 1,
        range_to: 20,
        technical_key,
      };
      return {
        invoice_resolutions: {
          findFirst: jest.fn().mockResolvedValue(row),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest
            .fn()
            .mockResolvedValue({ ...row, current_number: 11 }),
        },
      };
    };

    it('rechaza una clave truncada SIN asignar numeración', async () => {
      const truncated = VALID_CLTEC.slice(0, 38);
      const { service, tx } = createService(withKey(truncated));

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        }),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_011' });

      // Lo esencial: el cursor no se movió.
      expect(tx.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    });

    /**
     * EL CASO QUE LA VERSIÓN ANTERIOR APROBABA.
     *
     * Fila con la columna plana ya corregida (40 hex impecables) y la copia
     * cifrada todavía rancia. Validar `resolution.technical_key` la daba por
     * buena, pero `reveal()` PREFIERE la cifrada, así que el CUFE se hashaba
     * con la vieja y la DIAN rechazaba por «CUFE mal calculado» — con el
     * consecutivo autorizado ya gastado y un validador que había dicho que sí.
     *
     * La puerta tiene que mirar exactamente el valor que se va a hashear.
     */
    it('rechaza cuando la copia cifrada —la que se hashea— está truncada, aunque la plana esté bien', async () => {
      const row = {
        id: 9,
        prefix: 'FE',
        current_number: 10,
        range_from: 1,
        range_to: 20,
        technical_key: VALID_CLTEC,
        technical_key_encrypted: VALID_CLTEC.slice(0, 38),
      };
      const { service, tx, technicalKeyVault } = createService({
        invoice_resolutions: {
          findFirst: jest.fn().mockResolvedValue(row),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest
            .fn()
            .mockResolvedValue({ ...row, current_number: 11 }),
        },
      });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        }),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_011' });

      expect(technicalKeyVault.reveal).toHaveBeenCalled();
      expect(tx.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    });

    it('rechaza una resolución de venta sin clave', async () => {
      const { service, tx } = createService(withKey(null));

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        }),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_011' });
      expect(tx.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    });

    it('acepta la clave en mayúscula: el hex no distingue caso', async () => {
      // Un PDF que la renderiza en mayúscula no entrega una clave distinta. Se
      // normaliza a minúscula al guardar, así que bloquearla aquí sería un falso
      // positivo sobre una resolución perfectamente válida.
      const { service } = createService(withKey(VALID_CLTEC.toUpperCase()));

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        }),
      ).resolves.toMatchObject({ resolution_id: 9 });
    });

    /**
     * El 14º campo del CUDE de una nota o un documento equivalente es el
     * Software-PIN, no la ClTec. Exigírsela bloquearía documentos que
     * legítimamente no la tienen — y el primer test de este archivo emite un
     * `support_document` sin ella.
     */
    it('no exige clave a los tipos que se hashean con el Software-PIN', async () => {
      const { service } = createService(withKey(null));

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toMatchObject({ resolution_id: 9 });
    });
  });

  /**
   * SERIE INTERNA: la numeración que ponemos nosotros no puede bloquear.
   *
   * Emitir una nota exigía una fila de `invoice_resolutions` que nadie creaba
   * nunca —no hay seed, y la pantalla de resoluciones pide los datos de una
   * Autorización de Numeración que para una nota no existe—, así que ninguna
   * factura se podía corregir. El bloqueo no protegía nada: la DIAN no autoriza
   * numeración de notas (Oficio 346 de 2018) y el consecutivo es del emisor.
   *
   * Lo que estos tests fijan no es que las notas funcionen, sino la FRONTERA:
   * cada automatismo tiene su contraprueba en un tipo con rango autorizado. Que
   * el generador fabrique o amplíe numeración de una factura de venta es peor
   * que el bloqueo que vino a quitar — son documentos emitidos fuera de la
   * autorización, rechazados uno por uno, cada rechazo quemando un número.
   */
  describe('serie interna', () => {
    /** Fixture sin fila previa, con los dos carriles de escritura espiables. */
    const withoutRow = (created: any = null) => {
      const create = jest.fn().mockResolvedValue(
        created ?? {
          id: 31,
          prefix: 'NCVS',
          current_number: 0,
          range_from: 1,
          range_to: INTERNAL_SERIES_INITIAL_RANGE,
          technical_key: null,
        },
      );
      return {
        invoice_resolutions: {
          findFirst: jest.fn().mockResolvedValue(null),
          create,
          update: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 31, prefix: 'NCVS', current_number: 1 }),
        },
      };
    };

    it('abre la serie de una nota crédito cuando no hay ninguna fila', async () => {
      const overrides = withoutRow();
      const { service, tx } = createService(overrides);

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual({ invoice_number: 'NCVS1', resolution_id: 31 });

      expect(tx.invoice_resolutions.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          accounting_entity_id: 77,
          document_type: 'credit_note',
          prefix: 'NCVS',
          resolution_number: 'INTERNA-NCVS',
          range_from: 1,
          range_to: 10_000_000,
          current_number: 0,
          // Sin ClTec: el CUDE de una nota se firma con el Software-PIN, y una
          // clave aquí haría que `invoice-flow` inyectara la equivocada.
          technical_key: null,
          // A la entidad contable, no a una tienda: la búsqueda de consecutivo
          // no filtra por tienda, y sellarlo daría un `NC1` por tienda.
          store_id: null,
        }),
      });
    });

    it.each([
      ['credit_note', 'NCVS'],
      ['debit_note', 'NDVS'],
      ['support_adjustment_note', 'NASVS'],
      ['equivalent_adjustment_note', 'NAEVS'],
    ])(
      'abre la serie de %s con el prefijo %s y rotulo INTERNA-<prefijo>',
      async (document_type, prefix) => {
        const { service, tx } = createService(withoutRow());

        await service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: document_type as any,
        });

        expect(tx.invoice_resolutions.create).toHaveBeenCalledTimes(1);
        expect(tx.invoice_resolutions.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            document_type,
            prefix,
            resolution_number: `INTERNA-${prefix}`,
          }),
        });
      },
    );

    it('abre la serie con rango 1-10.000.000, cursor en 0 y vigencia de 100 años', async () => {
      const { service, tx } = createService(withoutRow());
      const before = Date.now();

      await service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'credit_note',
      });

      const { data } = tx.invoice_resolutions.create.mock.calls[0][0];
      expect(INTERNAL_SERIES_INITIAL_RANGE).toBe(10_000_000);
      expect(data.range_from).toBe(1);
      expect(data.range_to).toBe(10_000_000);
      expect(data.current_number).toBe(0);
      const expected_year =
        new Date(before).getFullYear() + INTERNAL_SERIES_VALIDITY_YEARS;
      expect(INTERNAL_SERIES_VALIDITY_YEARS).toBe(100);
      expect(data.valid_to.getFullYear()).toBe(expected_year);
      expect(data.valid_to.getTime()).toBeGreaterThan(data.valid_from.getTime());
    });

    it('reactiva una serie NC inactiva sin crear otra ni tocar prefijo, rango ni cursor', async () => {
      const dormant = {
        id: 31,
        prefix: 'NC',
        current_number: 7,
        range_from: 1,
        range_to: 1000,
        technical_key: null,
        is_active: false,
      };
      const invoice_resolutions = {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(dormant),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({ ...dormant, is_active: true }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...dormant, is_active: true, current_number: 8 }),
      };
      const { service, tx } = createService({ invoice_resolutions });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual({ invoice_number: 'NC8', resolution_id: 31 });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.update).toHaveBeenCalledTimes(1);
      const { data, where } = tx.invoice_resolutions.update.mock.calls[0][0];
      expect(where).toEqual({ id: 31 });
      expect(Object.keys(data).sort()).toEqual(
        ['is_active', 'valid_from', 'valid_to'].sort(),
      );
      expect(data.is_active).toBe(true);
    });

    it('serie activa y vigente del usuario (NCX): numera con ella sin crear ni reactivar nada', async () => {
      const user_series = {
        id: 44,
        prefix: 'NCX',
        current_number: 4,
        range_from: 1,
        range_to: 500,
        technical_key: null,
        is_active: true,
      };
      const invoice_resolutions = {
        findFirst: jest.fn().mockResolvedValue(user_series),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...user_series, current_number: 5 }),
      };
      const { service, tx } = createService({ invoice_resolutions });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual({ invoice_number: 'NCX5', resolution_id: 44 });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.findFirst).toHaveBeenCalledTimes(1);
    });

    it('la búsqueda de la dormida prefiere la serie activa: orderBy is_active desc, created_at desc', async () => {
      const { service, tx } = createService(withoutRow());

      await service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'credit_note',
      });

      const calls = tx.invoice_resolutions.findFirst.mock.calls;
      // 1ª = activa, 2ª = dormida.
      expect(calls[1][0].orderBy).toEqual([
        { is_active: 'desc' },
        { created_at: 'desc' },
      ]);
    });

    it('la búsqueda de la dormida excluye las series archivadas (no se reactivan)', async () => {
      const overrides = withoutRow();
      const { service, tx } = createService(overrides);

      await service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'credit_note',
      });

      const wheres = tx.invoice_resolutions.findFirst.mock.calls.map(
        (c: any[]) => c[0].where,
      );
      // activa (1ª) y dormida (2ª) filtran archivado; la del prefijo no.
      expect(wheres[0]).toHaveProperty('archived_at', null);
      expect(wheres[1]).toHaveProperty('archived_at', null);
      expect(wheres[2]).not.toHaveProperty('archived_at');
      expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
    });

    it('prefijo por defecto ocupado por una serie archivada: rechaza sin crear ni actualizar', async () => {
      const invoice_resolutions = {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null) // activa
          .mockResolvedValueOnce(null) // dormida (excluye archivadas)
          .mockResolvedValueOnce({ id: 55, archived_at: new Date() }), // prefijo ocupado
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        findUnique: jest.fn(),
      };
      const { service, tx } = createService({ invoice_resolutions });

      const attempt = service.generateNextNumber({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'credit_note',
      });
      await expect(attempt).rejects.toThrow('Crea una serie de notas nueva');
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_MISSING',
      });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.findFirst.mock.calls[2][0].where).toEqual({
        accounting_entity_id: 77,
        document_type: 'credit_note',
        prefix: 'NCVS',
      });
    });

    it('si la archivada era la legacy NC y el prefijo por defecto está libre, abre la serie nueva', async () => {
      // La dormida excluye archivadas (null); el prefijo NCVS no lo ocupa nadie.
      const overrides = withoutRow();
      const { service, tx } = createService(overrides);

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual(expect.objectContaining({ resolution_id: 31 }));

      expect(tx.invoice_resolutions.create).toHaveBeenCalledTimes(1);
      expect(tx.invoice_resolutions.create.mock.calls[0][0].data.prefix).toBe(
        'NCVS',
      );
    });

    /** CONTRAPRUEBA del auto-alta. */
    it('NO fabrica numeración para una factura de venta sin resolución', async () => {
      const { service, tx } = createService(withoutRow());

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
        }),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_MISSING' });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    /**
     * Pedir una resolución concreta y no encontrarla no es «no hay serie»: es
     * que ESA fila no sirve. Abrir otra ignoraría en silencio lo que se pidió.
     */
    it('no abre serie cuando el llamador nombró una resolución que no apareció', async () => {
      const { service, tx } = createService(withoutRow());

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
          resolution_id: 404,
        }),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_MISSING' });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
    });

    /**
     * `findFirst` filtra por `is_active` y vigencia. Una serie interna caducada
     * no aparece, y crear otra con el MISMO prefijo reiniciaría el cursor en 1 y
     * emitiría `NC1` por segunda vez. Dos documentos fiscales con el mismo
     * número es peor que el bloqueo que este código quita.
     */
    it('revive la serie dormida en vez de abrir una segunda con el mismo prefijo', async () => {
      const dormant = {
        id: 31,
        prefix: 'NC',
        current_number: 42,
        range_from: 1,
        range_to: 1000,
        technical_key: null,
      };
      const invoice_resolutions = {
        // Vacío en la búsqueda con filtros; presente en la de reutilización.
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(dormant),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({ ...dormant, is_active: true }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...dormant, current_number: 43 }),
      };
      const { service, tx } = createService({ invoice_resolutions });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual({ invoice_number: 'NC43', resolution_id: 31 });

      expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
      expect(tx.invoice_resolutions.update).toHaveBeenCalledWith({
        where: { id: 31 },
        data: expect.objectContaining({ is_active: true }),
      });
    });

    it('amplía el rango de una nota agotada en vez de bloquear', async () => {
      const exhausted = {
        id: 31,
        prefix: 'NC',
        current_number: 1000,
        range_from: 1,
        range_to: 1000,
        technical_key: null,
      };
      // Primer intento contra el techo viejo: nada que asignar. Segundo, ya
      // ampliado: asigna.
      const updateMany = jest
        .fn()
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      const invoice_resolutions = {
        findFirst: jest.fn().mockResolvedValue(exhausted),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({ ...exhausted, range_to: 2000 }),
        updateMany,
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...exhausted, current_number: 1001 }),
      };
      const { service, tx } = createService({ invoice_resolutions });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).resolves.toEqual({ invoice_number: 'NC1001', resolution_id: 31 });

      expect(tx.invoice_resolutions.update).toHaveBeenCalledWith({
        where: { id: 31 },
        data: { range_to: 1000 + INTERNAL_SERIES_BLOCK },
      });
      // El segundo intento mide contra el techo NUEVO. Repetir el viejo dejaría
      // la fila ampliada y el documento sin numerar igualmente.
      expect(updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 31, current_number: { lt: 2000 } },
        data: { current_number: 1001 },
      });
    });

    /** Un segundo fallo ya no es agotamiento: el techo acaba de subir. */
    it('no reintenta en bucle si tampoco asigna después de ampliar', async () => {
      const invoice_resolutions = {
        findFirst: jest.fn().mockResolvedValue({
          id: 31,
          prefix: 'NC',
          current_number: 1000,
          range_from: 1,
          range_to: 1000,
          technical_key: null,
        }),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn(),
      };
      const { service, tx } = createService({ invoice_resolutions });

      await expect(
        service.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        }),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_EXHAUSTED' });

      expect(tx.invoice_resolutions.updateMany).toHaveBeenCalledTimes(2);
      expect(tx.invoice_resolutions.update).toHaveBeenCalledTimes(1);
    });

    /**
     * Reportar el techo viejo describiría un agotamiento que ya no existe y
     * mandaría a quien lea la traza a ampliar un rango que acaba de crecer.
     */
    it('reporta el techo ampliado, no el que acaba de quedar obsoleto', async () => {
      const invoice_resolutions = {
        findFirst: jest.fn().mockResolvedValue({
          id: 31,
          prefix: 'NC',
          current_number: 1000,
          range_from: 1,
          range_to: 1000,
          technical_key: null,
        }),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn(),
      };
      const { service } = createService({ invoice_resolutions });

      const error: any = await service
        .generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'credit_note',
        })
        .catch((e: any) => e);

      expect(error.errorCode).toBe('FISCAL_RESOLUTION_EXHAUSTED');
      expect(error.getResponse().details).toMatchObject({ range_to: 2000 });
    });
  });
});
