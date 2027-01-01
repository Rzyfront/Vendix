import { Prisma } from '@prisma/client';

import { VendorSupportFiscalService } from './vendor-support-fiscal.service';

describe('VendorSupportFiscalService', () => {
  const PLATFORM_ORG_ID = 1;
  const PLATFORM_ACCOUNTING_ENTITY_ID = 100;
  const DIAN_CONFIG_ID = 7;
  const RESOLUTION_ID = 99;

  const baseDoc = {
    id: 42,
    organization_id: PLATFORM_ORG_ID,
    vendor_nit: '900123456',
    vendor_name: 'Proveedor SAS',
    invoice_number: 'F-2026-001',
    issue_date: new Date('2026-06-01T12:00:00.000Z'),
    subtotal: new Prisma.Decimal('100000'),
    tax_amount: new Prisma.Decimal('19000'),
    total: new Prisma.Decimal('119000'),
    currency: 'COP',
    description: 'Servicios de consultoría',
    status: 'approved',
    created_at: new Date('2026-06-01T15:00:00.000Z'),
  };

  /** Documento creado desde el formulario, con los datos reales del proveedor. */
  const fullDoc = {
    ...baseDoc,
    issue_date: new Date('2026-06-01T00:00:00.000Z'),
    vendor_document_type: '31',
    vendor_nit_dv: '8',
    vendor_person_type: '2',
    vendor_country_code: 'CO',
    vendor_department_code: '05',
    vendor_department_name: 'Antioquia',
    vendor_city_code: '05001',
    vendor_city_name: 'Medellín',
    vendor_address: 'Calle 10 # 20-30',
    vendor_postal_code: '050021',
    vendor_email: 'proveedor@example.com',
    items: [
      { description: 'Asesoría', quantity: 2, unit_price: 30000 },
      { description: 'Visita', quantity: 1, unit_price: 40000 },
    ],
    tax_rate: new Prisma.Decimal(19),
    payment_form: '2',
    payment_means_code: '47',
    due_date: new Date('2026-07-01T00:00:00.000Z'),
  };

  const createService = (
    overrides: {
      settings?: any;
      doc?: any;
      sendResult?: any;
      existing?: any;
      status?: any;
    } = {},
  ) => {
    const settings = {
      is_enabled: true,
      auto_transmit: true,
      environment: 'test',
      dian_configuration_id: DIAN_CONFIG_ID,
      invoice_resolution_id: RESOLUTION_ID,
      updated_by_user_id: null,
      updated_at: null,
      ...overrides.settings,
    };

    const platformSettings = {
      findUnique: jest.fn().mockResolvedValue({ value: settings }),
      upsert: jest.fn().mockResolvedValue({}),
    };
    const dianConfigurations = {
      findUnique: jest.fn().mockResolvedValue({
        id: DIAN_CONFIG_ID,
        organization_id: PLATFORM_ORG_ID,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        configuration_type: 'support_document',
        environment: 'test',
      }),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    };
    const vendorSupportDocuments = {
      findFirst: jest.fn().mockResolvedValue(overrides.doc ?? fullDoc),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const invoiceResolutions = {
      findFirst: jest.fn().mockResolvedValue({
        id: RESOLUTION_ID,
        resolution_number: '18764000009999',
        prefix: 'DSP',
        current_number: 100,
        range_from: 1,
        range_to: 999_999,
        valid_from: new Date('2026-01-01T00:00:00Z'),
        valid_to: new Date('2099-12-31T00:00:00Z'),
        is_active: true,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        document_type: 'support_document',
      }),
      findUnique: jest.fn().mockResolvedValue({
        id: RESOLUTION_ID,
        prefix: 'DSP',
        current_number: 101,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const fiscalTransmissions = {
      findFirst: jest.fn().mockResolvedValue(overrides.existing ?? null),
      findUnique: jest.fn().mockResolvedValue({
        id: 555,
        transmission_status: 'accepted',
      }),
      create: jest.fn().mockResolvedValue({
        id: 555,
        organization_id: PLATFORM_ORG_ID,
        store_id: null,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        document_number: 'DSP101',
        transmission_status: 'queued',
      }),
      update: jest.fn(async ({ data }: any) => ({
        id: 555,
        organization_id: PLATFORM_ORG_ID,
        store_id: null,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        document_number: 'DSP101',
        created_by_user_id: null,
        ...overrides.existing,
        ...data,
      })),
      count: jest.fn().mockResolvedValue(0),
    };
    const fiscalEvidences = {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    };

    const tx = {
      // The advisory lock runs through $executeRawUnsafe, not $queryRawUnsafe:
      // Prisma 7.4.1's driver adapter cannot map pg_advisory_xact_lock's void
      // result column and throws P2010 on the query variant.
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      invoice_resolutions: invoiceResolutions,
      fiscal_transmissions: fiscalTransmissions,
      vendor_support_documents: vendorSupportDocuments,
    };

    const wsClient: any = {
      platform_settings: platformSettings,
      dian_configurations: dianConfigurations,
      vendor_support_documents: vendorSupportDocuments,
      invoice_resolutions: invoiceResolutions,
      fiscal_transmissions: fiscalTransmissions,
      fiscal_evidences: fiscalEvidences,
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const prisma = {
      withoutScope: jest.fn(() => wsClient),
    };

    const platformOrgService = {
      getPlatformContext: jest.fn().mockResolvedValue({
        organization_id: PLATFORM_ORG_ID,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        fiscal_scope: 'ORGANIZATION',
        operating_scope: 'ORGANIZATION',
      }),
      requirePlatformContext: jest.fn().mockResolvedValue({
        organization_id: PLATFORM_ORG_ID,
        accounting_entity_id: PLATFORM_ACCOUNTING_ENTITY_ID,
        fiscal_scope: 'ORGANIZATION',
        operating_scope: 'ORGANIZATION',
      }),
    };

    const sendResult =
      overrides.sendResult ??
      ({
        success: true,
        tracking_id: 'TRK-1',
        cuds: 'CUDS-1',
        qr_code: 'https://qr/CUDS-1',
        xml_document: '<xml></xml>',
        message: 'ok',
        provider_data: {},
      } as any);
    const dianProvider = {
      sendSupportDocument: jest.fn().mockResolvedValue(sendResult),
      checkStatus: jest
        .fn()
        .mockResolvedValue({ status: overrides.status ?? 'rejected' }),
    };

    const service = new VendorSupportFiscalService(
      prisma as any,
      platformOrgService as any,
      dianProvider as any,
    );

    return {
      service,
      mocks: {
        prisma,
        wsClient,
        platformOrgService,
        dianProvider,
        platformSettings,
        dianConfigurations,
        vendorSupportDocuments,
        invoiceResolutions,
        fiscalTransmissions,
        fiscalEvidences,
        tx,
      },
    };
  };

  describe('buildProviderData', () => {
    it('maps a vendor_support_document into ProviderInvoiceData with correct totals and vendor identification', () => {
      const { service } = createService();
      const data = (service as any).buildProviderData(baseDoc, 'DSP101');

      expect(data.invoice_number).toBe('DSP101');
      expect(data.invoice_type).toBe('support_document');
      expect(data.customer_tax_id).toBe('900123456');
      expect(data.customer_name).toBe('Proveedor SAS');
      expect(data.subtotal_amount).toBe('100000.00');
      expect(data.tax_amount).toBe('19000.00');
      expect(data.total_amount).toBe('119000.00');
      expect(data.currency).toBe('COP');
      expect(data.items).toHaveLength(1);
      expect(data.items[0].total_amount).toBe('119000.00');
      expect(data.taxes).toHaveLength(1);
      expect(data.taxes[0].tax_name).toBe('IVA');
      expect(data.taxes[0].tax_type).toBe('iva');
      expect(data.order_reference).toBe('F-2026-001');
    });

    it('emits no tax rows when tax_amount is zero', () => {
      const { service } = createService();
      const data = (service as any).buildProviderData(
        { ...baseDoc, tax_amount: new Prisma.Decimal(0) },
        'DSP101',
      );
      expect(data.taxes).toEqual([]);
    });

    /**
     * QUI-INC — la tarifa del documento soporte ya no es el literal
     * `'19.00'`. `vendor_support_documents` no tiene desglose (sólo los tres
     * escalares de cabecera), así que la única tarifa que puede declararse es
     * la que REPRODUCE la cuota capturada; cualquier otra cosa se rechaza en
     * vez de firmarse ante la DIAN con una clasificación que nadie decidió.
     */
    it('QUI-INC: declara el 5 % cuando el par capturado reproduce el 5 %, no el 19 % literal', () => {
      const { service } = createService();
      const data = (service as any).buildProviderData(
        {
          ...baseDoc,
          subtotal: new Prisma.Decimal('100000'),
          tax_amount: new Prisma.Decimal('5000'),
          total: new Prisma.Decimal('105000'),
        },
        'DSP101',
      );

      expect(data.taxes).toHaveLength(1);
      expect(data.taxes[0].tax_rate).toBe('5.00');
      expect(data.taxes[0].tax_name).toBe('IVA');
      expect(data.taxes[0].tax_type).toBe('iva');
    });

    it('QUI-INC: tolera el redondeo de la captura (la base y la cuota se digitan ya redondeadas)', () => {
      const { service } = createService();
      // 3.333.333 × 19 % = 633.333,27 — la cuota se captura como 633.333.
      const data = (service as any).buildProviderData(
        {
          ...baseDoc,
          subtotal: new Prisma.Decimal('3333333'),
          tax_amount: new Prisma.Decimal('633333'),
          total: new Prisma.Decimal('3966666'),
        },
        'DSP101',
      );
      expect(data.taxes[0].tax_rate).toBe('19.00');
    });

    it('QUI-INC: rechaza en vez de inventar la tarifa cuando ninguna legal reproduce la cuota', () => {
      const { service } = createService();
      // Composición de las PO 641/647/679 medidas en producción: el cociente
      // daba 17,92 %, una tarifa que no existe en ningún catálogo.
      expect(() =>
        (service as any).buildProviderData(
          {
            ...baseDoc,
            subtotal: new Prisma.Decimal('4226533.08'),
            tax_amount: new Prisma.Decimal('757304.49'),
            total: new Prisma.Decimal('4983837.57'),
          },
          'DSP101',
        ),
      ).toThrow(
        expect.objectContaining({
          errorCode: 'VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001',
        }),
      );
    });

    it('QUI-INC: rechaza una cuota del 8 % (INC), que el literal 19 % habría declarado como IVA', () => {
      const { service } = createService();
      expect(() =>
        (service as any).buildProviderData(
          {
            ...baseDoc,
            subtotal: new Prisma.Decimal('100000'),
            tax_amount: new Prisma.Decimal('8000'),
            total: new Prisma.Decimal('108000'),
          },
          'DSP101',
        ),
      ).toThrow(
        expect.objectContaining({
          errorCode: 'VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001',
        }),
      );
    });

    it('QUI-INC: rechaza cuando hay cuota pero la base es cero (no hay contra qué verificar)', () => {
      const { service } = createService();
      expect(() =>
        (service as any).buildProviderData(
          {
            ...baseDoc,
            subtotal: new Prisma.Decimal('0'),
            tax_amount: new Prisma.Decimal('19000'),
            total: new Prisma.Decimal('19000'),
          },
          'DSP101',
        ),
      ).toThrow(
        expect.objectContaining({
          errorCode: 'VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001',
        }),
      );
    });
  });

  it('guardar la configuración no detiene la consulta de un set en validación', async () => {
    const statusAfterSaving = async (last_test_result: unknown) => {
      const { service, mocks } = createService();
      const configs = mocks.dianConfigurations;
      configs.findUnique.mockResolvedValue({
        id: DIAN_CONFIG_ID,
        enablement_status: 'testing',
        enablement_evidence: null,
        last_test_result,
      });
      jest.spyOn(service, 'getConfig').mockResolvedValue({} as any);
      await service.patchConfig(
        { is_enabled: false, auto_transmit: false, environment: 'test' } as any,
        1,
      );
      return configs.update.mock.calls[0][0].data.enablement_status;
    };
    expect(await statusAfterSaving({ pending: true, zip_key: 'z' })).toBe('testing');
    expect(
      await statusAfterSaving({ pending: true, abandoned: true }),
    ).toBe('not_started');
    expect(await statusAfterSaving(null)).toBe('not_started');
  });

  describe('transmit', () => {
    it('sin código postal de un residente no gasta número ni envía (DSAJ08a)', async () => {
      const { service, mocks } = createService({
        doc: { ...fullDoc, vendor_postal_code: null },
      });
      await expect(
        service.transmit(baseDoc.id, { manual: true }),
      ).rejects.toThrow(/código postal/);
      expect(mocks.invoiceResolutions.updateMany).not.toHaveBeenCalled();
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('skips when feature is disabled', async () => {
      const { service, mocks } = createService({
        settings: { is_enabled: false },
      });
      const result = await service.transmit(baseDoc.id);
      expect(result).toEqual({
        skipped: true,
        reason: 'vendor_support_fiscal_disabled',
      });
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('skips auto-transmit when auto_transmit is off and not manual', async () => {
      const { service, mocks } = createService({
        settings: { auto_transmit: false },
      });
      const result = await service.transmit(baseDoc.id);
      expect(result).toEqual({
        skipped: true,
        reason: 'vendor_support_fiscal_auto_transmit_disabled',
      });
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('creates a fiscal_transmission with correct source/document type and calls DianDirectProvider.sendSupportDocument', async () => {
      const { service, mocks } = createService();
      await service.transmit(baseDoc.id, { manual: true });

      // fiscal_transmission was created with the right source_type/document_type
      const createCall = mocks.fiscalTransmissions.create.mock.calls[0]?.[0];
      expect(createCall).toBeDefined();
      expect(createCall.data.source_type).toBe('vendor_support_document');
      expect(createCall.data.document_type).toBe('support_document');
      expect(createCall.data.source_id).toBe(baseDoc.id);
      expect(createCall.data.organization_id).toBe(PLATFORM_ORG_ID);
      expect(createCall.data.store_id).toBeNull();
      expect(createCall.data.accounting_entity_id).toBe(
        PLATFORM_ACCOUNTING_ENTITY_ID,
      );
      expect(createCall.data.dian_configuration_id).toBe(DIAN_CONFIG_ID);
      expect(createCall.data.idempotency_key).toBe(
        `vendor_support_document:${baseDoc.id}`,
      );
      expect(createCall.data.document_number).toBe('DSP101');

      // DIAN provider was called with the mapped invoice data
      expect(mocks.dianProvider.sendSupportDocument).toHaveBeenCalledTimes(1);
      const providerArg = mocks.dianProvider.sendSupportDocument.mock.calls[0][0];
      expect(providerArg.invoice_number).toBe('DSP101');
      expect(providerArg.invoice_type).toBe('support_document');
      expect(providerArg.customer_tax_id).toBe('900123456');
      // sts:InvoiceControl de la resolución DS (Res. 000167/2021 DSAB04–12).
      expect(providerArg.control).toEqual(
        expect.objectContaining({
          invoice_authorization: '18764000009999',
          prefix: 'DSP',
          range_from: '1',
          range_to: '999999',
        }),
      );

      // advisory lock was taken
      expect(mocks.tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `vendor_support_fiscal_resolution:${PLATFORM_ACCOUNTING_ENTITY_ID}:${RESOLUTION_ID}`,
      );
    });

    it('refuses to transmit a non-approved document when called manually', async () => {
      const { service } = createService({
        doc: { ...fullDoc, status: 'pending' },
      });
      await expect(
        service.transmit(baseDoc.id, { manual: true }),
      ).rejects.toThrow(/Aprueba el documento soporte/);
    });

    it('solo busca el documento en la organización de la plataforma', async () => {
      const { service, mocks } = createService();
      mocks.vendorSupportDocuments.findFirst.mockResolvedValue(null);
      await expect(service.transmit(42)).rejects.toThrow(/No se encontró/);
      expect(mocks.vendorSupportDocuments.findFirst).toHaveBeenCalledWith({
        where: { id: 42, organization_id: PLATFORM_ORG_ID },
      });
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('no envía un documento anterior sin los datos del proveedor ni gasta número', async () => {
      const { service, mocks } = createService({ doc: baseDoc });
      await expect(service.transmit(42, { manual: true })).rejects.toThrow(
        /Completa los datos del proveedor/,
      );
      expect(mocks.invoiceResolutions.updateMany).not.toHaveBeenCalled();
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('doble clic: con un envío en curso no vuelve a enviar', async () => {
      const { service, mocks } = createService({
        existing: {
          id: 555,
          document_number: 'DSP101',
          transmission_status: 'submitted',
          sent_at: new Date(),
        },
      });
      const error: any = await service
        .transmit(42, { manual: true })
        .catch((e) => e);
      expect(error.errorCode).toBe('FISCAL_SEND_IN_PROGRESS');
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('un documento aceptado no se reenvía', async () => {
      const { service, mocks } = createService({
        existing: {
          id: 555,
          document_number: 'DSP101',
          transmission_status: 'accepted',
        },
      });
      const result: any = await service.transmit(42, { manual: true });
      expect(result.already_accepted).toBe(true);
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('un rechazado se reenvía con el mismo número y sin gastar otro', async () => {
      const { service, mocks } = createService({
        existing: {
          id: 555,
          document_number: 'DSP101',
          transmission_status: 'rejected',
          provider_response: {
            dian_status_code: '99',
            dian_errors: [{ code: 'DSAJ01', message: 'x' }],
          },
        },
      });
      await service.transmit(42, { manual: true });
      expect(mocks.fiscalTransmissions.create).not.toHaveBeenCalled();
      expect(mocks.invoiceResolutions.updateMany).not.toHaveBeenCalled();
      expect(
        mocks.dianProvider.sendSupportDocument.mock.calls[0][0].invoice_number,
      ).toBe('DSP101');
    });

    const lastUpdate = (mocks: any) =>
      mocks.fiscalTransmissions.update.mock.calls.at(-1)[0].data;

    it('un rechazo claro de la DIAN guarda el motivo', async () => {
      const { service, mocks } = createService({
        sendResult: {
          success: false,
          tracking_id: 'CUDS-1',
          cuds: 'CUDS-1',
          message: 'Documento soporte rechazado: Regla DSAJ01: nombre',
          provider_data: {
            dian_status_code: '99',
            dian_errors: [{ code: 'DSAJ01', message: 'nombre' }],
          },
        },
      });
      await service.transmit(42, { manual: true });
      expect(lastUpdate(mocks)).toMatchObject({
        transmission_status: 'rejected',
        error_message: 'Documento soporte rechazado: Regla DSAJ01: nombre',
      });
      expect(mocks.dianProvider.checkStatus).not.toHaveBeenCalled();
    });

    const noAnswer = {
      success: false,
      tracking_id: 'CUDS-1',
      cuds: 'CUDS-1',
      message: 'rechazado',
      provider_data: { dian_status_code: 'unknown', timed_out: true },
    };

    it('aceptado con una evidencia que no se guarda sigue aceptado', async () => {
      const { service, mocks } = createService();
      mocks.fiscalEvidences.createMany.mockRejectedValue(new Error('db'));
      await service.transmit(42, { manual: true });
      expect(lastUpdate(mocks).transmission_status).toBe('accepted');
    });

    it('si no se puede guardar la aceptación queda por confirmar, nunca «no se envió»', async () => {
      const { service, mocks } = createService();
      mocks.fiscalTransmissions.update.mockRejectedValueOnce(new Error('db'));
      await service.transmit(42, { manual: true });
      expect(lastUpdate(mocks)).toMatchObject({
        error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
        cuds: 'CUDS-1',
      });
    });

    it('guarda el ambiente antes de enviar', async () => {
      const { service, mocks } = createService();
      await service.transmit(42, { manual: true });
      expect(
        mocks.fiscalTransmissions.create.mock.calls[0][0].data.provider_response,
      ).toEqual({ environment: 'test' });
    });

    it.each([
      [
        'aceptado en Sandbox',
        {
          transmission_status: 'accepted',
          provider_response: { environment: 'test' },
        },
        /Sandbox/,
      ],
      [
        'por confirmar en producción, con Sandbox elegido',
        {
          transmission_status: 'error',
          error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
          provider_response: { environment: 'production' },
        },
        /por confirmar en producción/,
      ],
    ])('no reenvía uno %s', async (_name, existing, message) => {
      const { service, mocks } = createService({
        existing: { id: 555, document_number: 'DSP101', ...existing },
      });
      await expect(service.transmit(42, { manual: true })).rejects.toThrow(
        message,
      );
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('sin respuesta de la DIAN no lo da por rechazado: queda por confirmar', async () => {
      const { service, mocks } = createService({ sendResult: noAnswer });
      await service.transmit(42, { manual: true });
      expect(mocks.dianProvider.checkStatus).toHaveBeenCalledWith('CUDS-1', {
        configuration_type: 'support_document',
      });
      expect(lastUpdate(mocks)).toMatchObject({
        transmission_status: 'error',
        error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
        cuds: 'CUDS-1',
      });
    });

    it.each([
      ['98 («en proceso»)', '98', []],
      ['66 («no encontrado»)', '66', []],
      ['98 con errores', '98', [{ code: 'X', message: 'x' }]],
      ['99 sin errores', '99', []],
    ])('respuesta %s: queda por confirmar, no rechazado', async (_name, code, dian_errors) => {
      const { service, mocks } = createService({
        sendResult: {
          ...noAnswer,
          provider_data: {
            dian_status_code: code,
            dian_status_description: 'En proceso de validación',
            dian_errors,
          },
        },
      });
      await service.transmit(42, { manual: true });
      expect(mocks.dianProvider.sendSupportDocument).toHaveBeenCalledTimes(1);
      expect(lastUpdate(mocks)).toMatchObject({
        transmission_status: 'error',
        error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
        error_message: expect.stringContaining('En proceso de validación'),
        cuds: 'CUDS-1',
      });
    });

    it('un error de certificado queda por confirmar y muestra su motivo', async () => {
      const { service, mocks } = createService({
        sendResult: {
          ...noAnswer,
          provider_data: {
            dian_status_code: 'unknown',
            soap_fault: 'InvalidSecurity',
          },
        },
      });
      await service.transmit(42, { manual: true });
      expect(lastUpdate(mocks)).toMatchObject({
        error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
        error_message: expect.stringMatching(/InvalidSecurity.*certificado/),
      });
    });

    it('regla 90 («ya procesado») se confirma y queda aceptado', async () => {
      const { service, mocks } = createService({
        sendResult: {
          ...noAnswer,
          provider_data: {
            dian_status_code: '99',
            dian_errors: [{ code: '90', message: 'procesado anteriormente' }],
            already_processed: true,
          },
        },
        status: 'accepted',
      });
      await service.transmit(42, { manual: true });
      expect(lastUpdate(mocks).transmission_status).toBe('accepted');
    });

    it('reintentar uno por confirmar primero pregunta y no lo envía si ya está', async () => {
      const { service, mocks } = createService({
        existing: {
          id: 555,
          document_number: 'DSP101',
          transmission_status: 'error',
          error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
          cuds: 'CUDS-1',
          xml_document: '<xml/>',
        },
        status: 'accepted',
      });
      await service.transmit(42, { manual: true });
      expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
      expect(lastUpdate(mocks)).toMatchObject({
        transmission_status: 'accepted',
        cuds: 'CUDS-1',
        xml_document: '<xml/>',
      });
    });
  });

  it.each([
    ['con certificado, software y PIN', { certificate_s3_key: 'c', software_id: 's', software_pin_encrypted: 'p' }, true],
    ['sin certificado', { software_id: 's', software_pin_encrypted: 'p' }, false],
  ])('credenciales del documento soporte: %s', async (_name, config, ready) => {
    const { service, mocks } = createService();
    mocks.dianConfigurations.findUnique.mockResolvedValue(config);
    expect((await service.getConfig()).credentials_ready).toBe(ready);
  });

  it.each([
    ['NIT en Colombia', '31', 'CO', true],
    ['pasaporte con dirección en Colombia', '41', 'CO', false],
    ['NIT de otro país', '50', 'US', false],
  ])('residencia: %s', (_name, type, country, resident) => {
    const { service } = createService();
    const data = service.buildProviderData(
      {
        ...fullDoc,
        vendor_document_type: type,
        vendor_country_code: country,
      } as any,
      'DSP101',
    );
    expect(data.support_seller).toEqual({ resident });
  });

  it('declara el documento del exterior con sus letras', () => {
    const { service } = createService();
    const data = service.buildProviderData(
      {
        ...fullDoc,
        vendor_document_type: '41',
        vendor_nit: 'AB123456',
        vendor_nit_dv: null,
      } as any,
      'DSP101',
    );
    expect(data.customer_tax_id).toBe('AB123456');
  });

  it('una compra anterior a la resolución no se envía y explica qué corregir', async () => {
    const { service, mocks } = createService({
      doc: { ...fullDoc, issue_date: new Date('2025-12-31T00:00:00.000Z') },
    });
    await expect(service.transmit(42, { manual: true })).rejects.toThrow(
      /anterior al inicio de la resolución/,
    );
    expect(mocks.fiscalTransmissions.create).not.toHaveBeenCalled();
    expect(mocks.dianProvider.sendSupportDocument).not.toHaveBeenCalled();
  });

  it('declara los datos reales del proveedor, los ítems y el pago elegidos', () => {
    const { service } = createService();
    const data = service.buildProviderData(fullDoc as any, 'DSP101');
    expect(data).toMatchObject({
      issue_date: '2026-06-01',
      due_date: '2026-07-01',
      customer_document_type: '31',
      customer_verification_digit: '8',
      customer_person_type: '2',
      customer_email: 'proveedor@example.com',
      customer_address: {
        address_line: 'Calle 10 # 20-30',
        city_code: '05001',
        country_code: 'CO',
      },
      support_seller: { resident: true },
      payment_form: '2',
      payment_means: '47',
      total_amount: '119000.00',
    });
    expect(data.items.map((i) => [i.quantity, i.tax_amount])).toEqual([
      ['2', '11400.00'],
      ['1', '7600.00'],
    ]);
    expect(data.taxes).toEqual([
      expect.objectContaining({ tax_rate: '19.00', tax_amount: '19000.00' }),
    ]);
  });
});
