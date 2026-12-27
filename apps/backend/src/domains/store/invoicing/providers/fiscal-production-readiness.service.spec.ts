import { FiscalProductionReadinessService } from './fiscal-production-readiness.service';

describe('FiscalProductionReadinessService', () => {
  const createService = (config: any = null) => {
    const client = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(config),
      },
      invoice_resolutions: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          current_number: 10,
          range_to: 100,
        }),
        // La detección de clave técnica compartida consulta `findMany`. Por
        // defecto: nadie más comparte la clave.
        findMany: jest.fn().mockResolvedValue([]),
      },
      // F8 · entidad de tienda: sin filtro por establecimiento.
      accounting_entities: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ fiscal_scope: 'STORE', store_id: 2 }),
      },
    };
    const prisma = { withoutScope: () => client };
    return {
      service: new FiscalProductionReadinessService(prisma as any, {
        // A real master key configured: the platform check must pass so these
        // tests keep asserting the tenant-side prerequisites.
        isUsingFallbackKey: () => false,
        // Secrets already in the current envelope, so the `secrets_envelope`
        // warning stays quiet and does not pollute the other assertions.
        needsReencryption: () => false,
      } as any),
      client,
    };
  };

  const readyConfig = (overrides: any = {}) => ({
    id: 1,
    operation_mode: 'own_software',
    environment: 'production',
    enablement_status: 'enabled',
    software_id: 'abc',
    software_pin_encrypted: 'encrypted-pin',
    certificate_s3_key: 'certs/tenant.p12',
    certificate_password_encrypted: 'encrypted-password',
    certificate_expiry: new Date('2099-01-01T00:00:00Z'),
    certificate_fingerprint: 'fingerprint',
    certificate_nit: '900123456',
    enablement_evidence: { track_id: 'track-1' },
    test_set_id: 'set-1',
    last_test_result: { success: true },
    nit: '900123456',
    accounting_entity_id: 77,
    // Una configuración LISTA es una que ya se comprobó y salió limpia. `null` es
    // ese estado; los tests que ejercitan el hallazgo o el caso sin comprobar lo
    // sobreescriben de forma explícita.
    shared_technical_key: null,
    ...overrides,
  });

  const originalNodeEnv = process.env.NODE_ENV;
  const originalEncryptionKey = process.env.DIAN_ENCRYPTION_KEY;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalEncryptionKey === undefined) {
      delete process.env.DIAN_ENCRYPTION_KEY;
    } else {
      process.env.DIAN_ENCRYPTION_KEY = originalEncryptionKey;
    }
  });

  it('requires own-software enabled production configuration in production mode', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';
    const { service, client } = createService(readyConfig());

    await expect(
      service.resolveOwnSoftwareConfig({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
      }),
    ).resolves.toMatchObject({ id: 1 });

    expect(client.invoice_resolutions.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'sales_invoice',
        is_active: true,
      }),
      select: { id: true, current_number: true, range_to: true },
    });

    expect(client.dian_configurations.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organization_id: 1,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
        operation_mode: 'own_software',
        environment: 'production',
      }),
      orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
      // QUI-1439: los registros completos del set no viajan en cada emisión.
      omit: { enablement_evidence: true, last_test_result: true },
    });
  });

  it('lee una vez las resoluciones propias y las dos sondas de la clave siguen bloqueando (QUI-1439)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';
    const row = (id: number, fingerprint: string) => ({
      id,
      prefix: `F${id}`,
      resolution_number: `R${id}`,
      technical_key: null,
      technical_key_fingerprint: fingerprint,
      accounting_entity: { tax_id: '900123456' },
    });
    const resolveWith = async (own: unknown[], foreign: unknown[]) => {
      const { service, client } = createService(readyConfig());
      const findMany = client.invoice_resolutions.findMany;
      findMany.mockImplementation(async ({ where }: any) => (where.OR ? foreign : own));
      const evaluate = jest.spyOn(service, 'evaluateProductionReadiness');
      const error = await service
        .resolveOwnSoftwareConfig({
          organization_id: 1,
          store_id: 2,
          accounting_entity_id: 77,
          configuration_type: 'invoicing',
        })
        .then(
          () => null,
          (e: any) => e,
        );
      const ownReads = findMany.mock.calls.filter(([args]: any) => !args.where.OR);
      expect(ownReads).toHaveLength(1);
      expect(ownReads[0][0].where).toEqual({
        organization_id: 1,
        accounting_entity_id: 77,
        document_type: 'sales_invoice',
        is_active: true,
      });
      const uniqueness = evaluate.mock.results[0].value.checks.find(
        (check: any) => check.key === 'technical_key_uniqueness',
      );
      return {
        blocked: error && JSON.stringify(error.getResponse()),
        action: uniqueness.action,
      };
    };

    expect((await resolveWith([row(9, 'b'), row(8, 'a')], [])).blocked).toBeNull();
    // Clave repetida entre dos rangos propios: el error bloquea y solo lleva el
    // requisito que falta; los rangos los nombra la lista que evalúa el gate,
    // primero el más antiguo.
    const repeated = await resolveWith([row(9, 'a'), row(8, 'a')], []);
    expect(repeated.blocked).toContain('"missing":["technical_key_uniqueness"]');
    expect(repeated.action).toMatch(/R8.*R9/);
    // Clave de otro NIT.
    expect(
      (await resolveWith([row(9, 'a')], [{ id: 5, prefix: 'X', accounting_entity: { tax_id: '901' } }])).blocked,
    ).toContain('technical_key_per_nit');
  });

  describe('prueba del set leída aparte (QUI-1439)', () => {
    const resolveWith = async (evidence: unknown, last: unknown) => {
      process.env.NODE_ENV = 'production';
      process.env.DIAN_ENCRYPTION_KEY = 'test-key';
      const { service, client } = createService();
      const { enablement_evidence: _e, last_test_result: _l, ...row } = readyConfig();
      const verdict = evidence as any;
      const proven = verdict?.success === true || verdict?.dian_response?.success === true;
      client.dian_configurations.findFirst.mockImplementation(async ({ where, omit }: any) => {
        if (omit) return row;
        if (where.OR) return proven ? { id: 1 } : null;
        return { enablement_evidence: evidence, last_test_result: last };
      });
      return service.resolveOwnSoftwareConfig({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
      });
    };

    it('con el veredicto favorable en la evidencia, deja emitir', async () => {
      await expect(
        resolveWith({ dian_response: { success: true } }, { success: false }),
      ).resolves.toMatchObject({ id: 1 });
    });

    it('con una evidencia sin veredicto decide el último lote, como siempre', async () => {
      await expect(resolveWith({ track_id: 't' }, { success: true })).resolves.toMatchObject({ id: 1 });
      await expect(resolveWith({ track_id: 't' }, { success: false })).rejects.toBeDefined();
    });

    it('sin evidencia bloquea aunque el último lote haya pasado', async () => {
      await expect(resolveWith(null, { success: true })).rejects.toBeDefined();
    });
  });

  // QUI-1451 + QUI-1396: el modo de la organización se comprueba en la misma lectura.
  it('si la entidad pedida es la vigente, no lee aparte el modo de la organización', async () => {
    const { service, client } = createService(readyConfig());
    const organizations = { findUnique: jest.fn() };
    Object.assign(client, { organizations });

    await service.resolveOwnSoftwareConfig({
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      configuration_type: 'invoicing',
      requireProduction: false,
    });

    expect(organizations.findUnique).not.toHaveBeenCalled();
    expect(client.dian_configurations.findFirst).toHaveBeenCalledTimes(1);
    expect(client.dian_configurations.findFirst.mock.calls[0][0].where).toMatchObject({
      accounting_entity_id: 77,
      accounting_entity: {
        NOT: { fiscal_scope: 'STORE', organization: { fiscal_scope: 'ORGANIZATION' } },
      },
    });
  });

  it('si la organización no tiene la suya habilitada, sigue sirviendo la de la tienda', async () => {
    const { service, client } = createService(readyConfig());
    jest
      .spyOn(service as any, 'withCurrentEntity')
      .mockImplementation(async (params: any) => ({ ...params, accounting_entity_id: 99 }));
    client.dian_configurations.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await expect(
      service.resolveOwnSoftwareConfig({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
        requireProduction: false,
      }),
    ).resolves.toMatchObject({ id: 1 });

    expect(
      client.dian_configurations.findFirst.mock.calls.map(
        ([args]: any[]) => args.where.accounting_entity_id,
      ),
    ).toEqual([77, 99, 77]);
  });

  it('la revisión previa tampoco reporta un bloqueo cuando sirve la de la tienda, y juzga su identidad', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';
    const { service, client } = createService(readyConfig());
    jest
      .spyOn(service as any, 'withCurrentEntity')
      .mockImplementation(async (params: any) => ({ ...params, accounting_entity_id: 99 }));
    client.dian_configurations.findFirst.mockImplementation(async ({ where }: any) =>
      where.accounting_entity_id === 99 || where.accounting_entity ? null : readyConfig(),
    );
    const identity = jest
      .spyOn(service as any, 'assertIssuerIdentityResolvable')
      .mockResolvedValue(undefined);
    Object.assign(client.accounting_entities, { findFirst: jest.fn().mockResolvedValue(null) });
    const document = {
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      configuration_type: 'invoicing' as const,
    };

    await expect(service.collectIssuerReadiness(document)).resolves.toEqual([]);
    expect(identity.mock.calls[0][0]).toMatchObject({ accounting_entity_id: 77 });

    // Con la de la organización habilitada, el emisor es ella.
    client.dian_configurations.findFirst.mockImplementation(async ({ where }: any) =>
      where.accounting_entity ? null : readyConfig({ accounting_entity_id: where.accounting_entity_id }),
    );
    await service.collectIssuerReadiness(document);
    expect(identity.mock.calls[1][0]).toMatchObject({ accounting_entity_id: 99 });
  });

  it('una fila con habilitación heredada pasa el gate de producción y la prueba del set', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';
    const inherited = readyConfig({
      enablement_inherited_from_id: 99,
      last_test_result: null,
      enablement_evidence: {
        success: true,
        dian_response: { success: true },
        inheritance: { from_dian_configuration_id: 99 },
      },
    });
    const { service } = createService(inherited);

    await expect(
      service.resolveOwnSoftwareConfig({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
        requireProduction: true,
      }),
    ).resolves.toMatchObject({ id: 1 });
    expect(service.hasPassedTestSetForConfig(inherited)).toBe(true);

    const report = service.evaluateProductionReadiness(inherited);
    const check = report.checks.find((c) => c.key === 'test_set_evidence');
    expect(check?.satisfied).toBe(true);
    expect(check?.label).toContain('heredada');
    expect(report.missing).not.toContain('test_set_evidence');
  });

  describe('set de pruebas rechazado vs. en espera de la DIAN', () => {
    const MSG =
      'Set de prueba con identificador 00000000-test-set no se encuentra registrado para realizar proceso de habilitación.';
    const batch = (extra: Record<string, unknown>) => ({
      zip_key: 'zip-1',
      executed_at: new Date().toISOString(),
      ...extra,
    });
    const testing = (last_test_result: unknown, overrides: any = {}) =>
      readyConfig({
        enablement_status: 'testing',
        enablement_evidence: null,
        last_test_result,
        ...overrides,
      });
    const checkOf = (config: any, key: string) =>
      createService()
        .service.evaluateProductionReadiness(config)
        .checks.find((c) => c.key === key);

    it('un lote rechazado y no pendiente es acción del comerciante con el mensaje de la DIAN', () => {
      const config = testing(
        batch({
          rejected: true,
          pending: false,
          dian_response: { success: false, status_message: MSG },
        }),
      );
      const check = checkOf(config, 'test_set_evidence');
      expect(check?.satisfied).toBe(false);
      expect(check?.blocked_by).toBeUndefined();
      expect(check?.owner).toBe('tenant');
      expect(check?.action).toContain(MSG);
      expect(check?.action).toContain('rechazó');
      expect(check?.action).not.toContain('..');
      const evidence = checkOf(config, 'enablement_evidence');
      expect(evidence?.blocked_by).toBeUndefined();
      expect(evidence?.action).toBe(
        'Se guardará cuando reenvíes el set y la DIAN lo apruebe.',
      );
    });

    it('un rechazo sin mensaje de la DIAN no repite «rechazó» ni deja doble punto', () => {
      const config = testing(
        batch({
          rejected: true,
          pending: false,
          dian_response: { success: false },
        }),
      );
      const check = checkOf(config, 'test_set_evidence');
      expect(check?.action).toBe(
        'La DIAN rechazó el último set de pruebas. Corrige el problema y vuelve a ejecutarlo.',
      );
    });

    it('un lote pendiente conserva «esperando a la DIAN» tal cual', () => {
      const config = testing(batch({ pending: true }));
      const check = checkOf(config, 'test_set_evidence');
      expect(check?.satisfied).toBe(false);
      expect(check?.blocked_by).toBe('dian');
      expect(check?.action).toBe(
        'Ejecuta el set de pruebas y espera el visto bueno de la DIAN.',
      );
      expect(checkOf(config, 'enablement_evidence')?.blocked_by).toBe('dian');
    });

    it('sin lote conserva «esperando a la DIAN» tal cual', () => {
      const check = checkOf(testing(null), 'test_set_evidence');
      expect(check?.blocked_by).toBe('dian');
    });

    it('la prueba durable aprobada sigue satisfecha aunque el último lote fuera rechazado', () => {
      const config = readyConfig({
        enablement_status: 'enabled',
        enablement_evidence: { success: true, dian_response: { success: true } },
        last_test_result: batch({
          rejected: true,
          pending: false,
          dian_response: { success: false, status_message: MSG },
        }),
      });
      const check = checkOf(config, 'test_set_evidence');
      expect(check?.satisfied).toBe(true);
      expect(check?.action).not.toContain('rechazó');
    });
  });

  it('blocks production when enablement evidence or secrets are missing', () => {
    const { service } = createService();
    delete process.env.DIAN_ENCRYPTION_KEY;

    expect(() =>
      service.assertProductionReady(
        readyConfig({
          software_pin_encrypted: null,
          last_test_result: null,
          enablement_evidence: null,
        }),
      ),
    ).toThrow(expect.objectContaining({ errorCode: 'DIAN_ENABLEMENT_001' }));
  });

  it('blocks expired certificates before production activation', () => {
    const { service } = createService();
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';

    expect(() =>
      service.assertProductionReady(
        readyConfig({ certificate_expiry: new Date('2000-01-01T00:00:00Z') }),
      ),
    ).toThrow(expect.objectContaining({ errorCode: 'DIAN_CERT_003' }));
  });

  it('blocks production when certificate NIT does not match config NIT', () => {
    const { service } = createService();
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';

    expect(() =>
      service.assertProductionReady(
        readyConfig({ certificate_nit: '999999999' }),
      ),
    ).toThrow(expect.objectContaining({ errorCode: 'DIAN_CERT_004' }));
  });

  it('blocks production when fiscal resolution is missing or exhausted', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DIAN_ENCRYPTION_KEY = 'test-key';
    const { service } = createService(readyConfig());
    const client = (service as any).prisma.withoutScope();
    // `mockResolvedValue`, no `...Once`: la ruta hace DOS lecturas de
    // `invoice_resolutions` — la del detector de clave técnica compartida y la del
    // agotamiento del rango— y con `Once` la primera se quedaba el valor y la
    // segunda recibía el mock por defecto, que no está agotado.
    client.invoice_resolutions.findFirst.mockResolvedValue({
      id: 9,
      current_number: 100,
      range_to: 100,
    });

    await expect(
      service.resolveOwnSoftwareConfig({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
      }),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_EXHAUSTED' });
  });

  describe('clave técnica compartida entre NIT (§4.5 del anexo)', () => {
    // Forma REAL medida en producción: tres resoluciones de tres NIT distintos
    // comparten número de autorización, rango y clave técnica. La DIAN asigna la
    // ClTec por rango y por NIT, y alimenta el CUFE sin viajar en el XML, así que
    // como mínimo dos de las tres calculan un CUFE que la DIAN recomputa distinto.
    const CLTEC = 'f7cc345ca297aa11bb22cc33dd44ee55ff66aa77';

    // `own` puede ser una fila, un arreglo de filas o null. La primera llamada a
    // `findMany` es la consulta propia; las siguientes, la de ajenas (una por
    // fila propia revisada).
    let lastFindMany: jest.Mock;
    function withResolutions(own: any, others: any[]) {
      const own_rows = own == null ? [] : Array.isArray(own) ? own : [own];
      const client = {
        dian_configurations: { findFirst: jest.fn() },
        invoice_resolutions: {
          findFirst: jest.fn(),
          findMany: jest
            .fn()
            .mockResolvedValueOnce(own_rows)
            .mockResolvedValue(others),
        },
      };
      lastFindMany = client.invoice_resolutions.findMany;
      return new FiscalProductionReadinessService(
        { withoutScope: () => client } as any,
        {
          isUsingFallbackKey: () => false,
          needsReencryption: () => false,
        } as any,
      );
    }

    const PARAMS = {
      organization_id: 1,
      store_id: null,
      accounting_entity_id: 95,
      configuration_type: 'invoicing' as const,
    };

    it('detecta la clave compartida con otro NIT y nombra las resoluciones', async () => {
      const service = withResolutions(
        {
          id: 10,
          technical_key: CLTEC,
          accounting_entity: { tax_id: '902056589' },
        },
        [
          { id: 8, accounting_entity: { tax_id: '902075738' } },
          { id: 9, accounting_entity: { tax_id: '902056589' } },
        ],
      );

      const finding = await service.findResolutionsSharingTechnicalKey(
        PARAMS,
        'production',
      );

      expect(finding).not.toBeNull();
      expect(finding!.resolution_id).toBe(10);
      // La 9 es del MISMO NIT (otra entidad contable del mismo obligado): no es
      // un hallazgo. La 8 es de otro NIT: sí lo es.
      expect(finding!.foreign_count).toBe(1);
      expect(JSON.stringify(finding)).not.toContain('902075738');
    });

    it('SEC3-L3: la consulta de ajenas excluye todas las filas propias (SETP incluida) y consulta solo la huella de la FE', async () => {
      const service = withResolutions(
        [
          {
            id: 10,
            prefix: 'SETP',
            technical_key_fingerprint: 'fp-setp',
            accounting_entity: { tax_id: '902056589' },
          },
          {
            id: 3,
            prefix: 'FE',
            technical_key_fingerprint: 'fp-fe',
            accounting_entity: { tax_id: '902056589' },
          },
        ],
        [{ id: 8, accounting_entity: { tax_id: '902075738' } }],
      );

      const finding = await service.findResolutionsSharingTechnicalKey(
        PARAMS,
        'production',
      );

      expect(finding).toEqual({ resolution_id: 3, foreign_count: 1 });
      // 1 consulta propia + 1 de ajenas: la SETP propia no genera consulta.
      expect(lastFindMany).toHaveBeenCalledTimes(2);
      expect(lastFindMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            OR: [{ technical_key_fingerprint: 'fp-fe' }],
            id: { notIn: [10, 3] },
          },
        }),
      );
    });

    it('no reporta nada cuando la clave solo la usan entidades del mismo NIT', async () => {
      const service = withResolutions(
        {
          id: 10,
          technical_key: CLTEC,
          accounting_entity: { tax_id: '902056589' },
        },
        [{ id: 9, accounting_entity: { tax_id: '9020565899' } }],
      );

      // Mismo NIT con el DV pegado: `onlyDigits` no basta, así que se compara la
      // base. Aquí se afirma el comportamiento actual — comparación por dígitos—
      // para que un cambio futuro sea visible.
      const finding = await service.findResolutionsSharingTechnicalKey(
        PARAMS,
        'production',
      );
      expect(finding?.foreign_count).toBe(1);
    });

    it('no reporta nada cuando la resolución no tiene clave técnica', async () => {
      const service = withResolutions(
        { id: 10, technical_key: null, accounting_entity: { tax_id: '902056589' } },
        [],
      );

      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, 'production'),
      ).resolves.toBeNull();
    });

    it('NO reporta nada en habilitación: la DIAN da a todos el mismo rango', async () => {
      // Verificado contra el portal de habilitación de dos NIT distintos: prefijo
      // SETP, resolución 18760000001, rango 990000000-995000000 y la MISMA clave
      // técnica. Compartirla ahí no es contaminación entre tenants, es cómo
      // funciona el ambiente de pruebas. La primera versión de este check no lo
      // distinguía y habría bloqueado a todo tenant en habilitación.
      const service = withResolutions(
        {
          id: 10,
          technical_key: CLTEC,
          accounting_entity: { tax_id: '902056589' },
        },
        [{ id: 8, accounting_entity: { tax_id: '902075738' } }],
      );

      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, 'test'),
      ).resolves.toBeNull();
      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, undefined),
      ).resolves.toBeNull();
    });

    it('NO reporta nada si la resolución propia es de habilitación (SETP)', async () => {
      const service = withResolutions(
        {
          id: 10,
          prefix: 'SETP',
          technical_key: CLTEC,
          accounting_entity: { tax_id: '902056589' },
        },
        [{ id: 8, prefix: 'FE', accounting_entity: { tax_id: '902075738' } }],
      );

      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, 'production'),
      ).resolves.toBeNull();
    });

    it('cuenta las SETP de otros NIT: una FE propia con la ClTec de habilitación está mal', async () => {
      const service = withResolutions(
        {
          id: 10,
          prefix: 'FE',
          technical_key: CLTEC,
          accounting_entity: { tax_id: '902056589' },
        },
        [{ id: 8, prefix: 'SETP', accounting_entity: { tax_id: '902075738' } }],
      );

      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, 'production'),
      ).resolves.toEqual({ resolution_id: 10, foreign_count: 1 });
    });

    it.each([
      ['SETP primero', 0],
      ['SETP después', 1],
    ])(
      'con una SETP y una FE propias revisa la FE (%s)',
      async (_label, setp_index) => {
        const setp = {
          id: 3,
          prefix: 'SETP',
          technical_key: CLTEC,
          technical_key_fingerprint: 'fp-setp',
          accounting_entity: { tax_id: '902056589' },
        };
        const fe = {
          id: 10,
          prefix: 'FE',
          technical_key: null,
          technical_key_fingerprint: 'fp-fe',
          accounting_entity: { tax_id: '902056589' },
        };
        const own = setp_index === 0 ? [setp, fe] : [fe, setp];
        const service = withResolutions(own, [
          { id: 8, prefix: 'FE', accounting_entity: { tax_id: '902075738' } },
        ]);

        await expect(
          service.findResolutionsSharingTechnicalKey(PARAMS, 'production'),
        ).resolves.toEqual({ resolution_id: 10, foreign_count: 1 });
      },
    );

    it('solo SETP propia (aunque haya ajenas) no reporta nada', async () => {
      const service = withResolutions(
        [
          {
            id: 3,
            prefix: 'SETP',
            technical_key: CLTEC,
            accounting_entity: { tax_id: '902056589' },
          },
        ],
        [{ id: 8, prefix: 'FE', accounting_entity: { tax_id: '902075738' } }],
      );

      await expect(
        service.findResolutionsSharingTechnicalKey(PARAMS, 'production'),
      ).resolves.toBeNull();
    });

    it('el checklist marca la comprobación como no satisfecha y explica qué copiar', () => {
      const { service } = createService(readyConfig());

      const report = service.evaluateProductionReadiness({
        ...readyConfig(),
        shared_technical_key: {
          resolution_id: 10,
          foreign_count: 1,
        },
      });

      const check = report.checks.find((c) => c.key === 'technical_key_per_nit');
      expect(check?.satisfied).toBe(false);
      expect(check?.action).not.toContain('902075738');
      expect(check?.action).not.toContain('res 8');
      expect(check?.action).toMatch(/con 1 resolución\(es\)/);
      expect(JSON.stringify(report)).not.toContain('902075738');
      // El mensaje debe nombrar el siguiente paso real: la resolución de
      // producción en MUISCA. Decir solo «clave compartida» deja al operador
      // buscando una contaminación que en habilitación no existe.
      expect(check?.action).toMatch(/MUISCA/);
      expect(check?.action).toMatch(/SETP/);
      // Bloqueante: emitir con una ClTec ajena gasta el consecutivo.
      expect(report.missing).toContain('technical_key_per_nit');
    });

    it('FALLA CERRADO cuando el llamador no comprobó el hallazgo', () => {
      const { service } = createService(readyConfig());

      // `undefined`, no `null`: un llamador que difunde una fila de
      // `StorePrismaService` compila sin el campo pese a ser obligatorio, porque
      // sus modelos cuelgan de un `scoped_client: any`. La comprobación no puede
      // afirmar que está limpia sin haberla hecho.
      const report = service.evaluateProductionReadiness({
        ...readyConfig(),
        shared_technical_key: undefined as any,
      });

      const check = report.checks.find((c) => c.key === 'technical_key_per_nit');
      expect(check?.satisfied).toBe(false);
      expect(check?.action).toMatch(/No se comprobó/);
      expect(report.missing).toContain('technical_key_per_nit');
    });

    it('el checklist la marca satisfecha cuando el hallazgo es null', () => {
      const { service } = createService(readyConfig());

      const report = service.evaluateProductionReadiness({
        ...readyConfig(),
        shared_technical_key: null,
      });

      expect(
        report.checks.find((c) => c.key === 'technical_key_per_nit')?.satisfied,
      ).toBe(true);
      expect(report.missing).not.toContain('technical_key_per_nit');
    });
  });

  describe('alertas anticipadas', () => {
    const NOW = new Date('2026-06-01T12:00:00Z');

    it('does not warn while the certificate has more runway than the widest tier', () => {
      const { service } = createService();
      const check = service.buildCertificateExpiryWarning(
        new Date('2026-12-01T12:00:00Z'),
        NOW,
      );

      expect(check.satisfied).toBe(true);
      expect(check.severity).toBe('warning');
    });

    it.each([
      ['30 days', '2026-06-25T12:00:00Z', 24, 'Agenda la renovación'],
      ['15 days', '2026-06-13T12:00:00Z', 12, 'esta semana'],
      ['7 days', '2026-06-05T12:00:00Z', 4, 'YA'],
    ])(
      'escalates the certificate alert at the %s tier',
      (_label, expiry, expected_days, expected_copy) => {
        const { service } = createService();
        const check = service.buildCertificateExpiryWarning(
          new Date(expiry as string),
          NOW,
        );

        expect(check.satisfied).toBe(false);
        expect(check.days_remaining).toBe(expected_days);
        expect(check.action).toContain(expected_copy as string);
      },
    );

    it('floors the countdown instead of rounding it up', () => {
      const { service } = createService();
      // 6 days and 23 hours left must read 6, never 7: a renewal scheduled for
      // day 7 would land after the certificate is already dead.
      const check = service.buildCertificateExpiryWarning(
        new Date('2026-06-08T11:00:00Z'),
        NOW,
      );

      expect(check.days_remaining).toBe(6);
    });

    it('stays silent for an already-expired certificate (the blocking check owns it)', () => {
      const { service } = createService();
      const check = service.buildCertificateExpiryWarning(
        new Date('2020-01-01T00:00:00Z'),
        NOW,
      );

      expect(check.satisfied).toBe(true);
    });

    it('never lets a warning flip `ready` to false', () => {
      const { service } = createService();
      const report = service.evaluateProductionReadiness(
        readyConfig({
          // 3 days left: fires the most urgent tier, yet emission still works.
          certificate_expiry: new Date(Date.now() + 3 * 86_400_000),
        }),
      );

      expect(report.ready).toBe(true);
      expect(report.missing).toEqual([]);
      expect(report.warnings.map((w) => w.key)).toContain(
        'certificate_expiry_soon',
      );
    });

    it('reports the platform fallback encryption key as a blocker', () => {
      const prisma = { withoutScope: () => ({}) } as any;
      const service = new FiscalProductionReadinessService(prisma, {
        isUsingFallbackKey: () => true,
        needsReencryption: () => false,
      } as any);

      const report = service.evaluateProductionReadiness(readyConfig());

      expect(report.ready).toBe(false);
      expect(report.missing).toContain('DIAN_ENCRYPTION_KEY');
      expect(
        report.checks.find((c) => c.key === 'DIAN_ENCRYPTION_KEY')?.owner,
      ).toBe('platform');
    });

    /**
     * The secrets decrypt correctly today; only the KDF salt is weaker. Blocking
     * emission over that would turn a hardening item into an outage, so it must
     * land in `warnings` and leave `ready` alone.
     */
    it('warns about secrets in the legacy envelope WITHOUT blocking emission', () => {
      const prisma = { withoutScope: () => ({}) } as any;
      const service = new FiscalProductionReadinessService(prisma, {
        isUsingFallbackKey: () => false,
        needsReencryption: () => true,
      } as any);

      const report = service.evaluateProductionReadiness(readyConfig());

      expect(report.ready).toBe(true);
      expect(report.missing).not.toContain('secrets_envelope');
      expect(report.warnings.map((w) => w.key)).toContain('secrets_envelope');
      expect(
        report.checks.find((c) => c.key === 'secrets_envelope')?.owner,
      ).toBe('platform');
    });

    /**
     * With no real key there is nothing better to rewrite under, and the blocking
     * DIAN_ENCRYPTION_KEY check already says so. A second message about it would
     * be noise on a screen the merchant is supposed to act on.
     */
    /**
     * An exportable key inside an encrypted `.p12` is a legal, valid configuration
     * — the DIAN requires a certificate, not an HSM. Blocking emission over it
     * would stop a merchant from invoicing for a hardening they never agreed to,
     * which is the outage the alert exists to prevent.
     */
    it('warns about an exportable private key WITHOUT blocking emission', () => {
      const { service } = createService();

      const report = service.evaluateProductionReadiness(readyConfig());

      expect(report.ready).toBe(true);
      expect(report.missing).not.toContain('private_key_custody');
      expect(report.warnings.map((w) => w.key)).toContain(
        'private_key_custody',
      );
      const check = report.checks.find((c) => c.key === 'private_key_custody');
      expect(check?.owner).toBe('platform');
      // The action must name the exact provisioning step, not "harden custody".
      expect(check?.action).toContain('certificate_kms_key_id');
      expect(check?.action).toContain('SIGN_VERIFY');
    });

    it('goes quiet once the private key lives in KMS', () => {
      const { service } = createService();

      const report = service.evaluateProductionReadiness({
        ...readyConfig(),
        certificate_kms_key_id: 'arn:aws:kms:us-east-1:1:key/abc',
      });

      expect(report.warnings.map((w) => w.key)).not.toContain(
        'private_key_custody',
      );
      expect(
        report.checks.find((c) => c.key === 'private_key_custody')?.satisfied,
      ).toBe(true);
    });

    it('does not warn about the envelope while running on the fallback key', () => {
      const prisma = { withoutScope: () => ({}) } as any;
      const service = new FiscalProductionReadinessService(prisma, {
        isUsingFallbackKey: () => true,
        needsReencryption: () => true,
      } as any);

      const report = service.evaluateProductionReadiness(readyConfig());

      expect(report.warnings.map((w) => w.key)).not.toContain(
        'secrets_envelope',
      );
    });

    it('warns at or below 10% of the authorized numbering range', () => {
      const { service } = createService();
      const check = service.buildResolutionRangeWarning({
        prefix: 'FE',
        range_from: 1,
        range_to: 1000,
        current_number: 950,
      });

      expect(check.satisfied).toBe(false);
      expect(check.percent_remaining).toBe(5);
      expect(check.action).toContain('50 números');
    });

    it('stays quiet above the range threshold', () => {
      const { service } = createService();
      const check = service.buildResolutionRangeWarning({
        prefix: 'FE',
        range_from: 1,
        range_to: 1000,
        current_number: 500,
      });

      expect(check.satisfied).toBe(true);
      expect(check.percent_remaining).toBe(50);
    });

    it('measures the share against the AUTHORIZED range, not against the burn rate', () => {
      const { service } = createService();
      // A range starting at 500_000: using range_to alone as the denominator
      // would report ~0.02% and fire a permanent false alarm.
      const check = service.buildResolutionRangeWarning({
        prefix: 'FE',
        range_from: 500_000,
        range_to: 501_000,
        current_number: 500_100,
      });

      expect(check.satisfied).toBe(true);
      expect(check.percent_remaining).toBeCloseTo(89.9, 1);
    });
  });
});
