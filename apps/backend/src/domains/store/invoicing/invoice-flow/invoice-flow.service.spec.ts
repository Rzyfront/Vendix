import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { InvoiceFlowService } from './invoice-flow.service';
import { CustomerFiscalIdentityValidator } from '../validators/customer-fiscal-identity.validator';
import { FiscalDocumentValidator } from '../validators/fiscal-document.validator';

describe('InvoiceFlowService support documents', () => {
  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const supportDocument = {
    id: 100,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    invoice_number: 'DS100',
    invoice_type: 'support_document',
    status: 'validated',
    supplier_id: 50,
    supplier: {
      id: 50,
      name: 'Proveedor No Obligado',
      tax_id: '123456789',
      document_type: 'CC',
      tax_regime: 'no_responsable_iva',
    },
    customer_name: null,
    customer_tax_id: null,
    customer_address: null,
    subtotal_amount: { toString: () => '1000.00' },
    discount_amount: { toString: () => '0.00' },
    tax_amount: { toString: () => '190.00' },
    withholding_amount: { toString: () => '120.00' },
    total_amount: { toString: () => '1190.00' },
    currency: 'COP',
    issue_date: new Date('2026-03-10T10:00:00.000Z'),
    due_date: new Date('2026-03-20T00:00:00.000Z'),
    invoice_items: [
      {
        description: 'Servicio profesional',
        quantity: { toString: () => '1' },
        unit_price: { toString: () => '1000.00' },
        discount_amount: { toString: () => '0.00' },
        tax_amount: { toString: () => '190.00' },
        total_amount: { toString: () => '1190.00' },
      },
    ],
    invoice_taxes: [
      {
        tax_name: 'IVA',
        tax_rate: { toString: () => '19' },
        taxable_amount: { toString: () => '1000.00' },
        tax_amount: { toString: () => '190.00' },
      },
    ],
    // Resolución DS completa: el documento soporte declara sts:InvoiceControl
    // (Res. 000167/2021 DSAB04–DSAB12) y sin vigencia ni rango no se transmite.
    resolution: {
      id: 31,
      resolution_number: '18760000001',
      prefix: 'DS',
      range_from: 1,
      range_to: 1000,
      valid_from: new Date('2026-01-01T00:00:00Z'),
      valid_to: new Date('2099-12-31T00:00:00Z'),
      is_active: true,
    },
    related_invoice: null,
    notes: 'Documento soporte compra a no obligado',
  };

  /**
   * Rechazo RECIENTE. Los tres specs de reenvío juzgan la puerta fiscal, no el
   * plazo: si heredaran la `issue_date` de marzo de `supportDocument` los
   * cortaría antes `assertResendWindowOpen` y pasarían —o fallarían— por un
   * motivo que no es el que anuncian. El plazo tiene sus propios specs abajo.
   */
  const recentRejected = (hours_ago = 2) => {
    const instant = new Date(Date.now() - hours_ago * 60 * 60 * 1000);
    return {
      ...supportDocument,
      status: 'rejected',
      issue_date: instant,
      created_at: instant,
    };
  };

  const createService = (overrides: any = {}) => {
    const acceptedInvoice = {
      ...supportDocument,
      status: 'accepted',
      send_status: 'sent_ok',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accounting_status: 'provisional',
      cufe: 'mock-cuds',
    };
    const configClient = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue({ id: 900 }),
      },
    };
    const prisma = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue(supportDocument),
        update: jest.fn().mockResolvedValue(acceptedInvoice),
      },
      accounts_payable: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 700 }),
        update: jest.fn(),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      // `send()` resolves the tenant timezone to build IssueDate/IssueTime.
      // Returning null exercises the documented fallback to America/Bogota.
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // Puerta de pago de la emisión (INVOICING_ORDER_UNPAID_001): por defecto la
      // orden de origen está saldada para que estos specs sigan juzgando lo suyo.
      orders: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ grand_total: 0, payment_form: '1', payments: [] }),
      },
      withoutScope: () => configClient,
      ...overrides.prisma,
    };
    (prisma.invoices as any).updateMany ??= jest.fn().mockResolvedValue({ count: 1 });
    // QUI-1261: una factura de orden se valida con la fila de la orden bloqueada.
    // QUI-1382: los efectos de un documento soporte quedan antes en la bandeja.
    let settlement: Record<string, any> | null = null;
    const accounting_entry_failures = {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => {
        settlement = { id: 1, resolved_at: null, ...data };
        return settlement;
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(settlement ?? {}, data)),
    };
    (configClient as any).accounting_entry_failures = accounting_entry_failures;
    (configClient as any).$transaction = (fn: (tx: unknown) => unknown) =>
      fn({
        $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
          sql.join('?').includes('accounting_entry_failures') && settlement
            ? [settlement]
            : [],
        ),
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
        invoices: prisma.invoices,
        accounts_payable: prisma.accounts_payable,
        accounting_entry_failures,
      });
    const provider = {
      sendSupportDocument: jest.fn().mockResolvedValue({
        success: true,
        tracking_id: 'track-1',
        cuds: 'mock-cuds',
        qr_code: 'qr',
        xml_document: '<xml/>',
        provider_data: { mock: true },
      }),
      sendInvoice: jest.fn(),
      sendCreditNote: jest.fn(),
      checkStatus: jest.fn(),
    };
    const resolver = {
      resolve: jest.fn().mockResolvedValue(provider),
      ...overrides.resolver,
    };
    const eventEmitter = {
      emit: jest.fn(),
      ...overrides.eventEmitter,
    } as unknown as EventEmitter2;
    const retryQueue = {
      enqueue: jest.fn(),
      ...overrides.retryQueue,
    };
    const fiscalLedger = {
      ensureInvoiceTransmission: jest.fn().mockResolvedValue({ id: 800 }),
      markSubmitted: jest.fn().mockResolvedValue(undefined),
      claimSubmission: jest.fn().mockResolvedValue(undefined),
      releaseSubmission: jest.fn().mockResolvedValue(undefined),
      markUnanswered: jest.fn().mockResolvedValue(undefined),
      findInvoiceTransmission: jest.fn().mockResolvedValue(null),
      markAccepted: jest.fn().mockResolvedValue(undefined),
      markRejected: jest.fn(),
      markError: jest.fn(),
      findAcceptedInvoiceTransmission: jest.fn(),
      ...overrides.fiscalLedger,
    };
    const fiscalGate = {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscalGate,
    };

    // WithholdingFlowService is only reached for documents that practise
    // withholding; the flows under test do not, so a stub that reports "no
    // withholding" keeps the arity honest without inventing behaviour.
    const withholdingFlow = {
      resolvePracticed: jest.fn().mockResolvedValue({ lines: [], total: 0 }),
      // Las ventas resuelven DOS lados: lo que el cliente nos retiene
      // (`suffered`) y lo que nos autorretenemos (`self`). Sin estos dos stubs
      // la resolución revienta y el `try/catch` degrada a cero retenciones, con
      // lo que el test pasaría verde sin haber ejercido nunca ese camino.
      resolveSuffered: jest
        .fn()
        .mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
      // `resolveWithholdingBatches` agrupa por bien/servicio y llama a este
      // método en vez de `resolveSuffered` directo (Step 1 del plan
      // pago-multimetodo-pendientes). Sin este stub la resolución revienta y
      // el `try/catch` degrada a cero, tapando cualquier regresión ahí.
      resolveSufferedByOperation: jest
        .fn()
        .mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
      resolveSelf: jest
        .fn()
        .mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
      persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
      ...overrides.withholdingFlow,
    };

    // Las tres piezas que el flujo ganó con la reconstrucción fiscal. Se
    // declaran aprobando —no como `{}`— porque `validate()` y `send()` las
    // llaman en el camino feliz: un doble vacío haría reventar el flujo con
    // «no es una función» y el test diría «rechazó» donde el código real emite.
    const acquirerIdentity = {
      validate: jest
        .fn()
        .mockReturnValue({ emittable: true, blockers: [], warnings: [] }),
      ...overrides.acquirerIdentity,
    };
    const fiscalDocument = {
      validate: jest.fn().mockReturnValue({
        emittable: true,
        blockers: [],
        warnings: [],
        document_type: 'factura_venta',
        computed: {},
      }),
      // QUI-1161: la puerta previa a la numeración. Sin líneas en cero por
      // defecto; el caso que la ejerce inyecta el validador real.
      zeroValueLineFindings: jest.fn().mockReturnValue([]),
      ...overrides.fiscalDocument,
    };
    // `reveal` devuelve `null` a propósito: estos casos no ejercen el hash del
    // CUFE, y devolver una ClTec inventada afirmaría una clave que no existe.
    const technicalKeyVault = {
      reveal: jest.fn().mockReturnValue(null),
      sealForWrite: jest.fn().mockReturnValue({
        technical_key: null,
        technical_key_encrypted: null,
        technical_key_fingerprint: null,
      }),
      ...overrides.technicalKeyVault,
    };

    // A.1 CP-facturacion-fixes: numbering point moved to validate(). Numberless
    // drafts get FV-numbers here; already-numbered documents must not consume.
    const numberGenerator = {
      generateNextNumber: jest.fn().mockResolvedValue({
        invoice_number: 'FV-NEW-1',
        resolution_id: 7001,
      }),
      ...overrides.numberGenerator,
    };
    return {
      service: new InvoiceFlowService(
        prisma as any,
        resolver as any,
        eventEmitter,
        retryQueue as any,
        fiscalLedger as any,
        fiscalGate as any,
        withholdingFlow as any,
        acquirerIdentity as any,
        fiscalDocument as any,
        technicalKeyVault as any,
        numberGenerator as any,
        {
          assertNoteBeforeNumbering: jest.fn().mockResolvedValue(undefined),
          reserveValidation: jest.fn(async (id: number) => ({ id, status: 'validated' })),
          ensureForSend: jest.fn().mockResolvedValue(undefined),
          transition: jest.fn(async (id: number, data: Record<string, unknown>) => ({ id, ...data })),
        } as any,
      ),
      prisma,
      configClient,
      provider,
      resolver,
      eventEmitter,
      fiscalLedger,
      fiscalGate,
      withholdingFlow,
      numberGenerator,
    };
  };

  it('sends support documents through support_document provider flow and creates CxP', async () => {
    const { service, prisma, provider, resolver, eventEmitter, fiscalLedger } =
      createService();

    await RequestContextService.run(requestContext, () => service.send(100));

    expect(resolver.resolve).toHaveBeenCalledWith({
      configuration_type: 'support_document',
    });
    expect(fiscalLedger.ensureInvoiceTransmission).toHaveBeenCalledWith({
      allow_corrected_unsent: true,
      invoice: expect.objectContaining({
        id: 100,
        invoice_type: 'support_document',
      }),
      provider_data: expect.objectContaining({
        invoice_number: 'DS100',
        customer_name: 'Proveedor No Obligado',
        customer_tax_id: '123456789',
        customer_document_type: 'CC',
      }),
      dian_configuration_id: 900,
      user_id: 9,
    });
    expect(provider.sendSupportDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_number: 'DS100',
        invoice_type: 'support_document',
        control: expect.objectContaining({
          invoice_authorization: '18760000001',
          prefix: 'DS',
          range_from: '1',
          range_to: '1000',
        }),
      }),
    );
    expect(prisma.accounts_payable.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: 1,
        store_id: 2,
        supplier_id: 50,
        source_type: 'support_document',
        source_id: 100,
        document_number: 'DS100',
        original_amount: 1070,
        balance: 1070,
      }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'support_document.accepted',
      expect.objectContaining({
        invoice_id: 100,
        invoice_type: 'support_document',
        accounting_entity_id: 77,
        supplier_id: 50,
        withholding_amount: 120,
      }),
    );
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'invoice.accepted',
      expect.anything(),
    );
  });

  describe('reserva atómica y resolución por GetStatus', () => {
    const rule90 = {
      code: '90',
      text: 'Regla 90: Documento procesado anteriormente',
      severity: 'rechazo',
    };

    it('dos send() concurrentes: el proveedor se llama 1 vez y el segundo recibe FISCAL_SEND_IN_PROGRESS', async () => {
      const { VendixHttpException, ErrorCodes } = await import(
        'src/common/errors'
      );
      let claimed = false;
      const claimSubmission = jest.fn().mockImplementation(async () => {
        if (claimed) {
          throw new VendixHttpException(ErrorCodes.FISCAL_SEND_IN_PROGRESS);
        }
        claimed = true;
      });
      const { service, provider, fiscalLedger } = createService({
        fiscalLedger: { claimSubmission },
      });

      const results = await Promise.allSettled([
        RequestContextService.run(requestContext, () => service.send(100)),
        RequestContextService.run(requestContext, () => service.send(100)),
      ]);

      expect(provider.sendSupportDocument).toHaveBeenCalledTimes(1);
      const rejected = results.filter((r) => r.status === 'rejected') as any[];
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.errorCode).toBe('FISCAL_SEND_IN_PROGRESS');
      // Sin markError ni contingencia para el llamador que perdio la reserva.
      expect(fiscalLedger.markError).not.toHaveBeenCalled();
    });

    it('Regla 90 + GetStatus accepted: acepta la factura y emite el evento de aceptación', async () => {
      const { service, provider, prisma, eventEmitter, fiscalLedger } =
        createService();
      provider.sendSupportDocument.mockResolvedValue({
        success: false,
        tracking_id: 'track-1',
        cuds: 'cuds-1',
        message: 'rechazado',
        provider_data: {
          already_processed: true,
          timed_out: false,
          rule_messages: [rule90],
        },
      });
      provider.checkStatus.mockResolvedValue({
        tracking_id: 'track-1',
        status: 'accepted',
        cufe: undefined,
        message: 'ok',
        provider_data: { application_response_xml: '<ar/>' },
      });

      await RequestContextService.run(requestContext, () => service.send(100));

      expect(provider.checkStatus).toHaveBeenCalledWith('cuds-1');
      expect(fiscalLedger.markRejected).not.toHaveBeenCalled();
      expect(fiscalLedger.markAccepted).toHaveBeenCalledTimes(1);
      const accepted = prisma.invoices.update.mock.calls
        .map(([args]: any[]) => args)
        .find((args: any) => args.data?.status === 'accepted');
      expect(accepted).toBeDefined();
      expect(accepted.data.provider_response.provider_data.resolved_via).toBe(
        'get_status_regla_90',
      );
      expect(accepted.data.provider_response.message).toContain(
        'confirmado válido vía GetStatus',
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'support_document.accepted',
        expect.objectContaining({ invoice_id: 100 }),
      );
    });

    it('Regla 90 + GetStatus rejected: sigue el camino de rechazo con la Regla 90 en el mensaje', async () => {
      const { service, provider, fiscalLedger, prisma, eventEmitter } = createService();
      provider.sendSupportDocument.mockResolvedValue({
        success: false,
        tracking_id: 'track-1',
        cuds: 'cuds-1',
        provider_data: { already_processed: true, rule_messages: [rule90] },
      });
      provider.checkStatus.mockResolvedValue({ tracking_id: 'track-1', status: 'rejected' });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_PROVIDER_004' });

      expect(fiscalLedger.markRejected).toHaveBeenCalledTimes(1);
      expect(fiscalLedger.markAccepted).not.toHaveBeenCalled();
      const rejectedUpdate = prisma.invoices.update.mock.calls
        .map(([args]: any[]) => args)
        .find((args: any) => args.data?.status === 'rejected');
      expect(rejectedUpdate.data.provider_response.errors).toEqual([
        { code: '90', text: rule90.text },
      ]);
      // Señal para los webhooks de /v1 (post-piloto F4).
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'invoice.dian_rejected',
        expect.objectContaining({ invoice_id: 100 }),
      );
    });

    it('r2·1 · Regla 90 + GetStatus 98 «en proceso»: NO se quema ni se reemite (el original puede quedar aceptado)', async () => {
      const { service, provider, fiscalLedger } = createService();
      const reissue = jest.spyOn(service as any, 'reissueAfterDuplicateNumber');
      provider.sendSupportDocument.mockResolvedValue({
        success: false,
        tracking_id: 'track-1',
        cuds: 'cuds-1',
        provider_data: { already_processed: true, rule_messages: [rule90] },
      });
      provider.checkStatus.mockResolvedValue({
        tracking_id: 'track-1',
        status: 'rejected',
        provider_data: { dian_status_code: '98', dian_errors: [] },
      });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_PROVIDER_004' });

      expect(reissue).not.toHaveBeenCalled();
      expect(fiscalLedger.markAccepted).not.toHaveBeenCalled();
    });

    it('r2·1 · Regla 90 + GetStatus 99 con errores: sí intenta quemar y reemitir', async () => {
      const { service, provider } = createService();
      const reissue = jest
        .spyOn(service as any, 'reissueAfterDuplicateNumber')
        .mockResolvedValue({ id: 100, status: 'accepted' });
      provider.sendSupportDocument.mockResolvedValue({
        success: false,
        tracking_id: 'track-1',
        cuds: 'cuds-1',
        provider_data: { already_processed: true, rule_messages: [rule90] },
      });
      provider.checkStatus.mockResolvedValue({
        tracking_id: 'track-1',
        status: 'rejected',
        provider_data: { dian_status_code: '99', dian_errors: ['DSAB19b: rechazo'] },
      });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).resolves.toMatchObject({ status: 'accepted' });
      expect(reissue).toHaveBeenCalledTimes(1);
    });

    it('timeout + GetStatus no accepted: sin contingencia 04, error reintentable', async () => {
      const declareContingency = jest.fn();
      const enqueue = jest.fn().mockResolvedValue(undefined);
      const { service, provider, fiscalLedger, prisma } = createService({
        retryQueue: { declareContingency, enqueue },
      });
      provider.sendSupportDocument.mockResolvedValue({
        success: false,
        tracking_id: '',
        cuds: 'cuds-1',
        message: 'timeout',
        contingency_eligible: true,
        failure_class: 'timeout',
        provider_data: { timed_out: true },
      });
      provider.checkStatus.mockResolvedValue({ tracking_id: 't', status: 'pending' });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_PROVIDER_001' });

      expect(provider.checkStatus).toHaveBeenCalledWith('cuds-1');
      expect(declareContingency).not.toHaveBeenCalled();
      // Guarda la llave de este envío: con ella se le pregunta luego a la DIAN.
      expect(fiscalLedger.markUnanswered).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Error),
        expect.objectContaining({ cuds: 'cuds-1' }),
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
      const updates = prisma.invoices.update.mock.calls.map(
        ([args]: any[]) => args.data,
      );
      expect(
        updates.some(
          (d: any) =>
            d.contingency_type === '04' ||
            d.transmission_status === 'contingency',
        ),
      ).toBe(false);
    });
  });

  it('rejects support document send when supplier has no tax id', async () => {
    const { service, provider, fiscalLedger } = createService({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue({
            ...supportDocument,
            supplier: { ...supportDocument.supplier, tax_id: null },
            customer_tax_id: null,
          }),
        },
      },
    });

    await expect(
      RequestContextService.run(requestContext, () => service.send(100)),
    ).rejects.toMatchObject({
      errorCode: 'FISCAL_CONFIG_INCOMPLETE',
    });
    expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    expect(fiscalLedger.ensureInvoiceTransmission).not.toHaveBeenCalled();
  });

  it('blocks provider submission when the fiscal period is closed', async () => {
    const { service, provider, fiscalLedger } = createService({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue(supportDocument),
          update: jest.fn(),
        },
        // r5 H1: el cierre es el de Contabilidad (`fiscal_periods`).
        fiscal_periods: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 300, name: '2026-03' }),
        },
      },
    });

    await expect(
      RequestContextService.run(requestContext, () => service.send(100)),
    ).rejects.toMatchObject({
      errorCode: 'FISCAL_ACCOUNTING_BLOCKED',
    });
    expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    expect(fiscalLedger.ensureInvoiceTransmission).not.toHaveBeenCalled();
  });

  // Reenvío de un `rejected`: antes de este fix, `send()` sólo comprobaba que
  // la transición fuera legal (`VALID_TRANSITIONS.rejected` incluye `sent`) y
  // transmitía directo, sin volver a pasar por la puerta de prevalidación
  // fiscal que `validate()` sí exige. Un documento que la DIAN ya rechazó
  // podía reenviarse tal cual, gastando un segundo consecutivo irrecuperable
  // si el defecto seguía ahí.
  describe('reenvío de un documento rechazado', () => {
    it('revalida con la puerta fiscal antes de transmitir, sin imponerle una fecha de firma inventada', async () => {
      const rejectedInvoice = recentRejected();
      const fiscalDocumentValidate = jest.fn().mockReturnValue({
        emittable: true,
        blockers: [],
        warnings: [],
        document_type: 'support_document',
        computed: {},
      });

      const { service, provider, resolver } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(rejectedInvoice),
            update: jest
              .fn()
              .mockResolvedValue({ ...rejectedInvoice, status: 'accepted' }),
          },
        },
        fiscalDocument: { validate: fiscalDocumentValidate },
      });

      await RequestContextService.run(requestContext, () => service.send(100));

      // Se llamó ANTES de transmitir, y SIN `signing_date`. Antes se le pasaba
      // `new Date()` para juzgar FAD09e (IssueDate == fecha de firma), pero el
      // firmante ya no usa el reloj de pared: estampa el instante del propio
      // documento, así que las dos fechas coinciden por construcción.
      // Imponerle «ahora» bloquearía un reenvío que la DIAN sí acepta — que es
      // exactamente lo que dejó varadas a FVJL11 y FVJL12.
      expect(fiscalDocumentValidate).toHaveBeenCalled();
      expect(
        fiscalDocumentValidate.mock.calls[0][0].signing_date,
      ).toBeUndefined();
      expect(resolver.resolve).toHaveBeenCalled();
      expect(provider.sendSupportDocument).toHaveBeenCalled();
    });

    it('bloquea el reenvío sin transmitir si la revalidación sigue fallando', async () => {
      const rejectedInvoice = recentRejected();
      const fiscalDocumentValidate = jest.fn().mockReturnValue({
        emittable: false,
        blockers: [
          {
            code: 'RESOLUTION_EXPIRED',
            category: 'resolution',
            field: 'resolution',
            problem: 'La resolución vigente venció.',
            fix: 'Registra una resolución vigente antes de reenviar.',
          },
        ],
        warnings: [],
        document_type: 'support_document',
        computed: {},
      });

      const { service, provider, resolver, fiscalLedger } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(rejectedInvoice),
          },
        },
        fiscalDocument: { validate: fiscalDocumentValidate },
      });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toMatchObject({
        errorCode: 'INVOICING_PREVALIDATION_002',
      });

      // El bloqueo se cortó ANTES de reservar transmisión o llamar al
      // proveedor — el mismo principio que protege el consecutivo en
      // `validate()`: rechazar acá es recuperable, rechazar en la DIAN no.
      expect(fiscalLedger.ensureInvoiceTransmission).not.toHaveBeenCalled();
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    });

    // Un `rejected` con `issue_date` de otro día viola FAD09e al revalidar el
    // reenvío. Desde QUI-1382 un documento soporte rechazado se corrige y
    // conserva su número, así que el mensaje manda ahí y no a anular.
    it('si la revalidación choca con FAD09e, el mensaje manda a corregir la fecha y conservar el número', async () => {
      const rejectedInvoice = recentRejected();
      const fiscalDocumentValidate = jest.fn().mockReturnValue({
        emittable: false,
        blockers: [
          {
            code: 'ISSUE_DATE_AFTER_SIGNING_DATE',
            category: 'content',
            field: 'issue_date',
            problem:
              'Documento soporte declara fecha de emisión 2026-03-10 pero se va a firmar el 2026-09-02.',
            fix: 'Actualiza la fecha de emisión del documento a 2026-09-02 en el encabezado del documento antes de transmitirlo.',
          },
        ],
        warnings: [],
        document_type: 'support_document',
        computed: {},
      });

      const { service, provider, resolver, fiscalLedger } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(rejectedInvoice),
          },
        },
        fiscalDocument: { validate: fiscalDocumentValidate },
      });

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toMatchObject({
        errorCode: 'INVOICING_PREVALIDATION_004',
        message: expect.stringMatching(/corrige.*conserva su número/i),
      });

      const rejection = await RequestContextService.run(
        requestContext,
        () => service.send(100),
      ).catch((error) => error);
      expect(rejection.message).not.toMatch(/anúl|anula/i);
      expect(fiscalLedger.ensureInvoiceTransmission).not.toHaveBeenCalled();
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    });

    /**
     * PLAZO DE REENVÍO. Con el firmante tomando la fecha del propio documento,
     * `FAD09e` ya no puede fallar: emitir con fecha vieja pasa a ser un riesgo
     * de OTRA regla —llegar fuera de término—, y el rechazo cuesta el
     * consecutivo por segunda vez. Por eso la comparación de fechas se
     * reemplazó por un plazo.
     */
    describe('plazo de transmisión', () => {
      const passingValidation = () =>
        jest.fn().mockReturnValue({
          emittable: true,
          blockers: [],
          warnings: [],
          document_type: 'support_document',
          computed: {},
        });

      it('deja pasar el rechazo de anoche — el caso exacto de FVJL11 (26 h)', async () => {
        const { service, provider } = createService({
          prisma: {
            invoices: {
              findFirst: jest.fn().mockResolvedValue(recentRejected(26)),
              update: jest.fn().mockResolvedValue({
                ...recentRejected(26),
                status: 'accepted',
              }),
            },
          },
          fiscalDocument: { validate: passingValidation() },
        });

        await RequestContextService.run(requestContext, () =>
          service.send(100),
        );

        expect(provider.sendSupportDocument).toHaveBeenCalled();
      });

      it('corta el que ya pasó de 48 h, y lo corta ANTES de gastar nada', async () => {
        const fiscalDocumentValidate = passingValidation();
        const { service, provider, resolver, fiscalLedger } = createService({
          prisma: {
            invoices: {
              findFirst: jest.fn().mockResolvedValue(recentRejected(49)),
            },
          },
          fiscalDocument: { validate: fiscalDocumentValidate },
        });

        await expect(
          RequestContextService.run(requestContext, () => service.send(100)),
        ).rejects.toMatchObject({
          errorCode: 'INVOICING_PREVALIDATION_004',
          message: expect.stringMatching(/fuera de término|48/i),
        });

        // Se corta antes que la prevalidación fiscal, el consecutivo y el
        // proveedor: rechazar acá es recuperable, en la DIAN no.
        expect(fiscalDocumentValidate).not.toHaveBeenCalled();
        expect(fiscalLedger.ensureInvoiceTransmission).not.toHaveBeenCalled();
        expect(resolver.resolve).not.toHaveBeenCalled();
        expect(provider.sendSupportDocument).not.toHaveBeenCalled();
      });

      it('el mensaje nombra el camino que sí existe: corregir y conservar el número', async () => {
        const { service } = createService({
          prisma: {
            invoices: {
              findFirst: jest.fn().mockResolvedValue(recentRejected(72)),
            },
          },
          fiscalDocument: { validate: passingValidation() },
        });

        const error = await RequestContextService.run(requestContext, () =>
          service.send(100),
        ).catch((e) => e);

        expect(error.message).toMatch(/corrígelo con la fecha de hoy.*conserva su número/i);
        // `VendixHttpException` guarda el contexto en el cuerpo de la respuesta,
        // no en una propiedad suelta.
        const body = error.getResponse();
        expect(body.details.window_hours).toBe(48);
        expect(body.details.elapsed_hours).toBeGreaterThanOrEqual(72);
        expect(body.details.invoice_number).toBe('DS100');
      });

      it('el borde: 47 h pasa y 49 h no', async () => {
        const build = (hours: number) =>
          createService({
            prisma: {
              invoices: {
                findFirst: jest.fn().mockResolvedValue(recentRejected(hours)),
                update: jest.fn().mockResolvedValue({
                  ...recentRejected(hours),
                  status: 'accepted',
                }),
              },
            },
            fiscalDocument: { validate: passingValidation() },
          });

        const dentro = build(47);
        await RequestContextService.run(requestContext, () =>
          dentro.service.send(100),
        );
        expect(dentro.provider.sendSupportDocument).toHaveBeenCalled();

        const fuera = build(49);
        await expect(
          RequestContextService.run(requestContext, () =>
            fuera.service.send(100),
          ),
        ).rejects.toMatchObject({ errorCode: 'INVOICING_PREVALIDATION_004' });
        expect(fuera.provider.sendSupportDocument).not.toHaveBeenCalled();
      });
    });
  });

  describe('deferred numbering at validate (A.1 CP-facturacion-fixes)', () => {
    const numberlessDraft = {
      ...supportDocument,
      invoice_type: 'sales_invoice',
      invoice_number: null,
      resolution_id: null,
      status: 'draft',
    };

    it('assigns a consecutive to a numberless draft during validate', async () => {
      const update = jest.fn().mockImplementation(async ({ data }: any) => ({
        ...numberlessDraft,
        ...data,
        status: data?.status ?? numberlessDraft.status,
      }));
      const { service, prisma, numberGenerator } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(numberlessDraft),
            update,
          },
        },
      });

      await RequestContextService.run(requestContext, () =>
        service.validate(100),
      );

      // F8 · la tienda de la factura elige la resolución en modo organización.
      expect(numberGenerator.generateNextNumber).toHaveBeenCalledWith({
        document_type: 'sales_invoice',
        accounting_entity_id: 77,
        store_id: numberlessDraft.store_id,
      });
      expect(prisma.invoices.update).toHaveBeenCalledWith({
        where: { id: 100 },
        data: { invoice_number: 'FV-NEW-1', resolution_id: 7001 },
        include: expect.anything(),
      });
    });

    it('keeps the existing number and consumes nothing when already numbered', async () => {
      const numbered = { ...numberlessDraft, invoice_number: 'FV-55' };
      const { service, numberGenerator } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(numbered),
            update: jest.fn().mockImplementation(async ({ data }: any) => ({
              ...numbered,
              ...data,
            })),
          },
        },
      });

      await RequestContextService.run(requestContext, () =>
        service.validate(100),
      );

      expect(numberGenerator.generateNextNumber).not.toHaveBeenCalled();
    });

    // QUI-1161: la cava de Kava 11 en $0 hacía rechazar la factura (FAW01)
    // DESPUÉS de gastar el consecutivo. Se ataja antes de numerar.
    it('rejects a $0 line before taking a consecutive (QUI-1161)', async () => {
      const withZeroLine = {
        ...numberlessDraft,
        invoice_items: [
          {
            id: 1,
            description: 'Vino tinto',
            quantity: '1',
            unit_price: '1000.00',
            discount_amount: '0.00',
            tax_amount: '190.00',
            total_amount: '1190.00',
          },
          {
            id: 2,
            description: 'Cava',
            quantity: '1',
            unit_price: '0.00',
            discount_amount: '0.00',
            tax_amount: '0.00',
            total_amount: '0.00',
          },
        ],
      };
      const real = new FiscalDocumentValidator();
      const { service, prisma, numberGenerator } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(withZeroLine),
            update: jest.fn(),
          },
        },
        fiscalDocument: {
          zeroValueLineFindings: (input: any) =>
            real.zeroValueLineFindings(input),
        },
      });

      const error: any = await RequestContextService.run(requestContext, () =>
        service.validate(100),
      ).catch((caught: unknown) => caught);

      const body = error.getResponse();
      expect(error.errorCode).toBe('INVOICING_PREVALIDATION_004');
      expect(body.message).toContain('Cava');
      expect(body.details.blockers.map((b: any) => b.code)).toEqual([
        'LINE_AMOUNT_ZERO',
      ]);
      expect(numberGenerator.generateNextNumber).not.toHaveBeenCalled();
      expect(prisma.invoices.update).not.toHaveBeenCalled();
    });
  });

  // QUI-680: the plan only stops the EMISSION. A plan without electronic
  // invoicing must not number (validate), transmit (send) or accept a
  // document, and must stop before any side effect.
  describe('plan gate of the emission (QUI-680)', () => {
    const planDenied = Object.assign(
      new Error('Tu plan Emprendedor no incluye la emisión de documentos electrónicos.'),
      { errorCode: 'PLAN_MODULE_NOT_INCLUDED' },
    );
    const withPlanGate = (service: any, assertIncludes: jest.Mock) => {
      service.planEmissionGate = { assertIncludes };
      return service;
    };

    it('validate() stops before taking a consecutive when the plan lacks invoicing', async () => {
      const numberlessDraft = {
        ...supportDocument,
        invoice_type: 'sales_invoice',
        invoice_number: null,
        resolution_id: null,
        status: 'draft',
      };
      const { service, numberGenerator, prisma } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(numberlessDraft),
            update: jest.fn(),
          },
        },
      });
      const assertIncludes = jest.fn().mockRejectedValue(planDenied);
      withPlanGate(service, assertIncludes);

      await expect(
        RequestContextService.run(requestContext, () => service.validate(100)),
      ).rejects.toBe(planDenied);

      expect(assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 2 },
        { document: 'invoice' },
      );
      expect(numberGenerator.generateNextNumber).not.toHaveBeenCalled();
      expect(prisma.invoices.update).not.toHaveBeenCalled();
    });

    it('send() stops before the provider when the plan lacks invoicing', async () => {
      const { service, provider, resolver } = createService();
      const assertIncludes = jest.fn().mockRejectedValue(planDenied);
      withPlanGate(service, assertIncludes);

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toBe(planDenied);

      expect(assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 2 },
        expect.objectContaining({ document: 'support_document' }),
      );
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('accept() stops before changing state when the plan lacks invoicing', async () => {
      const { service, prisma } = createService();
      const assertIncludes = jest.fn().mockRejectedValue(planDenied);
      withPlanGate(service, assertIncludes);

      await expect(
        RequestContextService.run(requestContext, () => service.accept(100)),
      ).rejects.toBe(planDenied);

      expect(assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 2 },
        expect.objectContaining({ document: 'document_event' }),
      );
      expect(prisma.invoices.update).not.toHaveBeenCalled();
    });

    it('a plan that includes invoicing lets send() reach the provider', async () => {
      const { service, provider } = createService();
      const assertIncludes = jest.fn().mockResolvedValue(undefined);
      withPlanGate(service, assertIncludes);

      await RequestContextService.run(requestContext, () => service.send(100));

      expect(assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 2 },
        expect.objectContaining({ document: 'support_document' }),
      );
      expect(provider.sendSupportDocument).toHaveBeenCalled();
    });

    // F2 (DT-4, F2-R8): plan → área, y el área habla con código.
    it('F2: send() con plan sin FE y área inactiva ⇒ manda el plan; el área no se pregunta', async () => {
      const { service, fiscalGate, provider } = createService({
        fiscalGate: { isAreaEnabled: jest.fn().mockResolvedValue(false) },
      });
      withPlanGate(service, jest.fn().mockRejectedValue(planDenied));

      await expect(
        RequestContextService.run(requestContext, () => service.send(100)),
      ).rejects.toBe(planDenied);
      expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
      expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('F2-R8: send() con plan con FE y área inactiva ⇒ 403 INVOICING_AREA_001 (no ForbiddenException sin código)', async () => {
      const { service, provider } = createService({
        fiscalGate: { isAreaEnabled: jest.fn().mockResolvedValue(false) },
      });
      withPlanGate(service, jest.fn().mockResolvedValue(undefined));

      const error: any = await RequestContextService.run(requestContext, () =>
        service.send(100),
      ).catch((e) => e);
      expect(error.errorCode).toBe('INVOICING_AREA_001');
      expect(error.getStatus()).toBe(403);
      expect(error.message).toMatch(/^Así no va a funcionar la emisión: falta activar la facturación electrónica\./);
      expect(error.getResponse().details.pending[0].action_route).toBe('/admin/fiscal/wizard');
      expect(provider.sendSupportDocument).not.toHaveBeenCalled();
    });

    it('F2-R8: accept() con plan con FE y área inactiva ⇒ INVOICING_AREA_001 sin cambiar estado', async () => {
      const { service, prisma } = createService({
        fiscalGate: { isAreaEnabled: jest.fn().mockResolvedValue(false) },
      });
      withPlanGate(service, jest.fn().mockResolvedValue(undefined));

      await expect(
        RequestContextService.run(requestContext, () => service.accept(100)),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_AREA_001' });
      expect(prisma.invoices.update).not.toHaveBeenCalled();
    });

    // Q46 = B · DT-72: rechazar lo ya emitido también pide el plan.
    it('F2-R3: reject() con plan sin FE ⇒ 403 de plan con el número, sin cambiar estado', async () => {
      const sent = { ...supportDocument, status: 'sent', invoice_number: 'DS-77' };
      const { service, prisma } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(sent),
            update: jest.fn(),
          },
        },
      });
      const assertIncludes = jest.fn().mockRejectedValue(planDenied);
      withPlanGate(service, assertIncludes);

      await expect(
        RequestContextService.run(requestContext, () => service.reject(100)),
      ).rejects.toBe(planDenied);
      expect(assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 2 },
        { document: 'document_event', document_number: 'DS-77' },
      );
      expect(prisma.invoices.update).not.toHaveBeenCalled();
    });

    it('F2-R14: reject() con plan con FE ⇒ igual que antes (rechaza)', async () => {
      const sent = { ...supportDocument, status: 'sent', invoice_number: 'DS-77' };
      const update = jest.fn().mockImplementation(async ({ data }: any) => ({ ...sent, ...data }));
      const { service } = createService({
        prisma: { invoices: { findFirst: jest.fn().mockResolvedValue(sent), update } },
      });
      withPlanGate(service, jest.fn().mockResolvedValue(undefined));

      const result: any = await RequestContextService.run(requestContext, () =>
        service.reject(100),
      );
      expect(result.status).toBe('rejected');
      expect(update).toHaveBeenCalledTimes(1);
    });
  });

  // Incidente Óptica Panorama SAS (NIT 800214345-7) / Pollo Árabe: una factura
  // MANUAL (`customer_id` NULL) cuyo snapshot trae NIT/31 + DV 7 + correo salió
  // transmitida a la DIAN como Cédula + persona natural, sin DV ni correo.
  // `resolveAcquirerIdentity` (`utils/acquirer-identity.resolver.ts`) es ahora la
  // fuente ÚNICA que alimenta TANTO `buildAcquirerIdentityInput` (la puerta de
  // `validate()`, vía `CustomerFiscalIdentityValidator` REAL — sin mockear en
  // este bloque, a propósito) COMO la construcción de `provider_data` dentro de
  // `send()`. Este describe ejercita los DOS puntos de entrada reales sobre la
  // MISMA factura — no llama a `resolveAcquirerIdentity` dos veces por su
  // cuenta, que sería la prueba tautológica que ya se documentó como
  // antipatrón — y comprueba que lo que el validador real aprueba es
  // exactamente lo que la emisión transmite.
  describe('Paridad real — incidente Óptica Panorama SAS: validate() real y send() coinciden', () => {
    const buildIncidentInvoice = (overrides: any) => ({
      id: overrides.id,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      invoice_number: 'FV-500',
      invoice_type: 'sales_invoice',
      customer_id: null,
      customer: null,
      supplier_id: null,
      supplier: null,
      // El snapshot de la factura MANUAL — sin ficha vinculada — es la ÚNICA
      // fuente de identidad. Antes de este fix, `send()` no leía estos campos
      // salvo `customer_name`/`customer_tax_id`/`customer_address`.
      customer_name: 'Óptica Panorama SAS',
      customer_tax_id: '800214345',
      customer_document_type: '31',
      customer_verification_digit: '7',
      customer_email: 'facturacion@opticapanorama.co',
      customer_phone: null,
      customer_tax_regime: null,
      customer_fiscal_responsibilities: ['O-48'],
      // Sin `order_id`/`sales_order_id`: es la factura MANUAL del incidente.
      // El fixture por defecto trae una dirección real del snapshot (nunca la
      // de la tienda) para que este describe siga probando identidad sin
      // depender de si la dirección falta o no — desde Task B (2026-09-28) su
      // ausencia ya no bloquea nada (ver el test dedicado, que sobreescribe
      // esto a `null`).
      customer_address: {
        address_line: 'Calle 100 # 20-30',
        municipality_code: '11001',
        city: 'Bogotá',
        department_code: '11',
        state_province: 'Bogotá D.C.',
        country_code: 'CO',
        postal_code: '110111',
      },
      subtotal_amount: { toString: () => '1000.00' },
      discount_amount: { toString: () => '0.00' },
      tax_amount: { toString: () => '190.00' },
      withholding_amount: { toString: () => '0.00' },
      total_amount: { toString: () => '1190.00' },
      currency: 'COP',
      issue_date: new Date('2026-03-10T10:00:00.000Z'),
      due_date: new Date('2026-03-20T00:00:00.000Z'),
      invoice_items: [
        {
          id: 1,
          description: 'Consulta óptica',
          quantity: { toString: () => '1' },
          unit_price: { toString: () => '1000.00' },
          discount_amount: { toString: () => '0.00' },
          tax_amount: { toString: () => '190.00' },
          total_amount: { toString: () => '1190.00' },
        },
      ],
      invoice_taxes: [
        {
          tax_name: 'IVA',
          tax_rate: { toString: () => '19' },
          taxable_amount: { toString: () => '1000.00' },
          tax_amount: { toString: () => '190.00' },
        },
      ],
      resolution: {
        id: 7001,
        resolution_number: '18760000001',
        prefix: 'FV',
        range_from: 1,
        range_to: 999999999,
        valid_from: new Date('2020-01-01T00:00:00.000Z'),
        valid_to: new Date('2035-01-01T00:00:00.000Z'),
        is_active: true,
      },
      related_invoice: null,
      notes: null,
      financial_account_id: null,
      ...overrides,
    });

    it('validate() (validador real) aprueba la factura y send() transmite NIT/31 + DV 7 + jurídica + correo — nunca CC', async () => {
      const findFirst = jest.fn().mockImplementation(async ({ where }: any) =>
        where.id === 501
          ? buildIncidentInvoice({ id: 501, status: 'draft' })
          : buildIncidentInvoice({ id: 502, status: 'validated', order: { order_number: 'ORD2612300001', channel: 'pos' } }),
      );
      const update = jest.fn().mockImplementation(async ({ where, data }: any) => ({
        ...buildIncidentInvoice({ id: where.id, status: 'validated' }),
        ...data,
      }));

      const { service, provider } = createService({
        prisma: { invoices: { findFirst, update } },
      });
      // ÚNICO mock reemplazado por la implementación REAL: el resto de la
      // infraestructura (Prisma, proveedor, cola de reintentos…) sigue
      // simulada — lo que se ejercita de verdad es la puerta de identidad.
      (service as any).acquirerIdentity = new CustomerFiscalIdentityValidator();
      // El default de `createService` deja `sendInvoice` sin resolver (a
      // diferencia de `sendSupportDocument`); esta factura es `sales_invoice`,
      // así que necesita su propia respuesta de aceptación simulada.
      provider.sendInvoice.mockResolvedValue({
        success: true,
        tracking_id: 'track-fv-500',
        cufe: 'a'.repeat(96),
        qr_code: 'qr',
        xml_document: '<xml/>',
        provider_data: { mock: true },
      });

      // ENTRADA REAL 1 — `validate()`. Si el validador real siguiera viendo
      // esto como Cédula/persona natural incompleta no habría bloqueante que
      // lo delate (el tipo SÍ está declarado), pero de haber cualquier
      // discrepancia con lo que `send()` transmite, este test la vuelve visible
      // comparando ambos resultados sobre la MISMA factura.
      await expect(
        RequestContextService.run(requestContext, () => service.validate(501)),
      ).resolves.toBeDefined();

      // ENTRADA REAL 2 — `send()`.
      await RequestContextService.run(requestContext, () => service.send(502));

      expect(provider.sendInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          // QUI-1536 — la nota del XML lleva el código de la orden de origen.
          notes: 'Orden POS: #ORD2612300001',
          customer_tax_id: '800214345',
          // El snapshot trae el CÓDIGO DIAN ('31'); `resolveAcquirerIdentity`
          // lo normaliza al LITERAL canónico ('NIT') antes de que
          // `DianDirectProvider`/`UblCommonBuilder` lo consuman — nunca el
          // código crudo ni, sobre todo, el 'CC' que inventaba el defecto.
          customer_document_type: 'NIT',
          customer_verification_digit: '7',
          customer_person_type: 'JURIDICA',
          customer_email: 'facturacion@opticapanorama.co',
          customer_name: 'Óptica Panorama SAS',
          // P1-A: la dirección transmitida es la del SNAPSHOT de la propia
          // factura manual (municipio Bogotá 11001 declarado por el
          // fixture), nunca la de la tienda emisora — esa cascada de
          // respaldo sólo entra cuando NINGUNA dirección real existe.
          customer_address: expect.objectContaining({
            address_line: 'Calle 100 # 20-30',
            municipality_code: '11001',
          }),
        }),
      );
    });

    it('send(): el update de aceptación re-persiste el snapshot del adquirente que viajó a la DIAN', async () => {
      const findFirst = jest
        .fn()
        .mockResolvedValue(buildIncidentInvoice({ id: 510, status: 'validated' }));
      const update = jest.fn().mockImplementation(async ({ where, data }: any) => ({
        ...buildIncidentInvoice({ id: where.id, status: 'validated' }),
        ...data,
      }));
      const { service, provider } = createService({
        prisma: { invoices: { findFirst, update } },
      });
      provider.sendInvoice.mockResolvedValue({
        success: true,
        tracking_id: 'track-fv-510',
        cufe: 'b'.repeat(96),
        qr_code: 'qr',
        xml_document: '<xml/>',
        provider_data: { mock: true },
      });

      await RequestContextService.run(requestContext, () => service.send(510));

      const accepted = update.mock.calls
        .map(([args]: any[]) => args)
        .find((args: any) => args.data?.status === 'accepted');
      expect(accepted).toBeDefined();
      expect(accepted.data).toEqual(
        expect.objectContaining({
          customer_name: 'Óptica Panorama SAS',
          customer_tax_id: '800214345',
          // Literal canónico que viajó al proveedor, no el código '31'.
          customer_document_type: 'NIT',
          customer_verification_digit: '7',
          customer_email: 'facturacion@opticapanorama.co',
          customer_fiscal_responsibilities: ['O-48'],
          customer_person_type: 'JURIDICA',
        }),
      );
      // Lo que se persiste es exactamente lo que se transmitió.
      const sent = provider.sendInvoice.mock.calls[0][0];
      expect(accepted.data.customer_document_type).toBe(sent.customer_document_type);
      expect(accepted.data.customer_person_type).toBe(sent.customer_person_type);
      // `?? undefined`: un dato ausente no pisa la columna con null.
      expect(accepted.data.customer_phone).toBeUndefined();
    });

    it('Task B: factura MANUAL sin ficha vinculada (NIT) y SIN dirección en el snapshot: validate() real EMITE con aviso no bloqueante (revierte P1-A)', async () => {
      // Mismo incidente Óptica Panorama, pero sin la dirección que el
      // fixture por defecto trae. P1-A (`baa9a4294`) bloqueaba esta
      // combinación (jurídica O manual) con `ADDRESS_UNRESOLVABLE`. Task B
      // (2026-09-28) revierte ese bloqueo: DIAN Res. 000165/2023 art. 69 no
      // permite exigirle dirección al adquiriente, ni siquiera jurídico ni en
      // factura manual, así que su ausencia nunca puede impedir la
      // numeración. `other_addresses` ahora SIEMPRE es `undefined`
      // (`buildAcquirerIdentityInput`), así que `checkAddress` degrada a
      // `ADDRESS_REQUIRED` (aviso), nunca a `ADDRESS_UNRESOLVABLE` (bloqueo).
      const findFirst = jest.fn().mockResolvedValue(
        buildIncidentInvoice({ id: 503, status: 'draft', customer_address: null }),
      );
      const update = jest.fn().mockImplementation(async ({ where, data }: any) => ({
        ...buildIncidentInvoice({ id: where.id, status: 'validated', customer_address: null }),
        ...data,
      }));
      const { service } = createService({
        prisma: { invoices: { findFirst, update } },
      });
      (service as any).acquirerIdentity = new CustomerFiscalIdentityValidator();

      await expect(
        RequestContextService.run(requestContext, () => service.validate(503)),
      ).resolves.toBeDefined();
    });

    // Fixture común a los dos tests "nacidos de orden" (POS/ecommerce) que
    // siguen: MISMA forma que `linkedCustomerNoAddress` (arriba), pero con
    // `order_id` poblado — el carril `sale_rail: 'on_demand'` que nunca captura
    // dirección del cliente en el mostrador.
    const buildPosInvoice = (overrides: any) => ({
      id: overrides.id,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      invoice_number: 'FV-700',
      invoice_type: 'sales_invoice',
      status: 'draft',
      order_id: 900,
      sales_order_id: null,
      supplier_id: null,
      supplier: null,
      customer_name: null,
      customer_tax_id: null,
      customer_document_type: null,
      customer_verification_digit: null,
      customer_email: null,
      customer_phone: null,
      customer_tax_regime: null,
      customer_fiscal_responsibilities: null,
      customer_address: null,
      subtotal_amount: { toString: () => '1000.00' },
      discount_amount: { toString: () => '0.00' },
      tax_amount: { toString: () => '190.00' },
      withholding_amount: { toString: () => '0.00' },
      total_amount: { toString: () => '1190.00' },
      currency: 'COP',
      issue_date: new Date('2026-03-10T10:00:00.000Z'),
      due_date: new Date('2026-03-20T00:00:00.000Z'),
      invoice_items: [
        {
          id: 1,
          description: 'Producto de mostrador',
          quantity: { toString: () => '1' },
          unit_price: { toString: () => '1000.00' },
          discount_amount: { toString: () => '0.00' },
          tax_amount: { toString: () => '190.00' },
          total_amount: { toString: () => '1190.00' },
        },
      ],
      invoice_taxes: [
        {
          tax_name: 'IVA',
          tax_rate: { toString: () => '19' },
          taxable_amount: { toString: () => '1000.00' },
          tax_amount: { toString: () => '190.00' },
        },
      ],
      resolution: {
        id: 7001,
        resolution_number: '18760000001',
        prefix: 'FV',
        range_from: 1,
        range_to: 999999999,
        valid_from: new Date('2020-01-01T00:00:00.000Z'),
        valid_to: new Date('2035-01-01T00:00:00.000Z'),
        is_active: true,
      },
      related_invoice: null,
      notes: null,
      financial_account_id: null,
      ...overrides,
    });

    it('P1-A: POS — persona NATURAL nacida de una orden, SIN dirección propia: validate() real emite (regresión de 1109a03d7)', async () => {
      // Cliente CC registrado sólo con nombre+documento (nunca se le pidió
      // dirección en el POS) — exactamente la regresión reportada: antes de
      // este fix, CUALQUIER `customer_id` vinculado poblaba `other_addresses`
      // y esta venta quedaba bloqueada por `ADDRESS_UNRESOLVABLE`.
      const posInvoice = buildPosInvoice({
        id: 700,
        customer_id: 400,
        customer: {
          id: 400,
          legal_name: null,
          first_name: 'Juan',
          last_name: 'Pérez',
          document_type: 'CC',
          document_number: '1118860776',
          verification_digit: null,
          addresses: [],
        },
      });
      const findFirst = jest.fn().mockResolvedValue(posInvoice);
      const { service } = createService({
        prisma: {
          invoices: {
            findFirst,
            // Este escenario SÍ llega al final feliz de `validate()`
            // (identidad resuelta, ya numerada) — a diferencia de los demás
            // "P1-A: POS" de este bloque, que rechazan antes de este punto.
            // El override reemplaza `invoices` COMPLETO (spread superficial
            // en `createService`), así que sin este mock explícito la llamada
            // real `this.prisma.invoices.update({ data: { status:
            // 'validated' } })` revienta con "is not a function".
            update: jest
              .fn()
              .mockResolvedValue({ ...posInvoice, status: 'validated' }),
          },
        },
      });
      (service as any).acquirerIdentity = new CustomerFiscalIdentityValidator();

      await expect(
        RequestContextService.run(requestContext, () => service.validate(700)),
      ).resolves.toBeDefined();
    });

    it('Task B: POS — persona JURÍDICA (NIT) nacida de una orden, SIN dirección propia: validate() real EMITE con aviso no bloqueante (revierte P1-A)', async () => {
      // P1-A declaraba una excepción para jurídica: aun naciendo de una
      // orden, exigía dirección porque la DIAN la cruza en exógena/
      // retenciones. Task B revierte también esta rama: ese cruce es sobre un
      // dato que el art. 69 le prohíbe al comerciante exigir, así que no
      // puede condicionar la NUMERACIÓN de una venta legítima. El aviso
      // `ADDRESS_REQUIRED` se sigue emitiendo (no bloqueante) para que la UI
      // ofrezca capturarla.
      const posInvoice = buildPosInvoice({
        id: 701,
        customer_id: 401,
        customer: {
          id: 401,
          legal_name: 'Distribuidora Jurídica SAS',
          first_name: null,
          last_name: null,
          document_type: 'NIT',
          document_number: '900555666',
          verification_digit: '1',
          addresses: [],
        },
      });
      const findFirst = jest.fn().mockResolvedValue(posInvoice);
      const { service } = createService({
        prisma: {
          invoices: {
            findFirst,
            update: jest
              .fn()
              .mockResolvedValue({ ...posInvoice, status: 'validated' }),
          },
        },
      });
      (service as any).acquirerIdentity = new CustomerFiscalIdentityValidator();

      await expect(
        RequestContextService.run(requestContext, () => service.validate(701)),
      ).resolves.toBeDefined();
    });

    // Task B (2026-09-28) revierte el requisito #4 del incidente original:
    // ya NO existe una dirección FISCAL de la tienda a la que `send()` pueda
    // caer (`acquirer-address.resolver.ts` eliminó ese escalón), y su
    // ausencia tampoco bloquea `validate()`. `buildAcquirerIdentityInput`
    // ahora SIEMPRE manda `other_addresses: undefined` — nunca el universo de
    // direcciones del cliente — así que `checkAddress` jamás escala a
    // `ADDRESS_UNRESOLVABLE`; sólo deja el aviso `ADDRESS_REQUIRED`.
    it('Task B: adquiriente nominativo con ficha vinculada SIN ninguna dirección propia: validate() real EMITE con aviso no bloqueante', async () => {
      const linkedCustomerNoAddress = {
        id: 601,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        invoice_number: 'FV-600',
        invoice_type: 'sales_invoice',
        status: 'draft',
        customer_id: 300,
        customer: {
          id: 300,
          legal_name: 'Cliente Sin Dirección SAS',
          document_type: 'NIT',
          document_number: '900555666',
          verification_digit: '1',
          // Ficha REAL, vinculada, sin ninguna fila de dirección.
          addresses: [],
        },
        supplier_id: null,
        supplier: null,
        customer_name: null,
        customer_tax_id: null,
        customer_document_type: null,
        customer_verification_digit: null,
        customer_email: null,
        customer_phone: null,
        customer_tax_regime: null,
        customer_fiscal_responsibilities: null,
        customer_address: null,
        subtotal_amount: { toString: () => '1000.00' },
        discount_amount: { toString: () => '0.00' },
        tax_amount: { toString: () => '190.00' },
        withholding_amount: { toString: () => '0.00' },
        total_amount: { toString: () => '1190.00' },
        currency: 'COP',
        issue_date: new Date('2026-03-10T10:00:00.000Z'),
        due_date: new Date('2026-03-20T00:00:00.000Z'),
        invoice_items: [
          {
            id: 1,
            description: 'Servicio',
            quantity: { toString: () => '1' },
            unit_price: { toString: () => '1000.00' },
            discount_amount: { toString: () => '0.00' },
            tax_amount: { toString: () => '190.00' },
            total_amount: { toString: () => '1190.00' },
          },
        ],
        invoice_taxes: [
          {
            tax_name: 'IVA',
            tax_rate: { toString: () => '19' },
            taxable_amount: { toString: () => '1000.00' },
            tax_amount: { toString: () => '190.00' },
          },
        ],
        resolution: null,
        related_invoice: null,
        notes: null,
      };

      const { service } = createService({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue(linkedCustomerNoAddress),
            update: jest
              .fn()
              .mockImplementation(async ({ where, data }: any) => ({
                ...linkedCustomerNoAddress,
                ...data,
                id: where.id,
              })),
          },
        },
      });
      (service as any).acquirerIdentity = new CustomerFiscalIdentityValidator();

      await expect(
        RequestContextService.run(requestContext, () => service.validate(601)),
      ).resolves.toBeDefined();
    });
  });
});

// PR #858 hallazgo 2 — el cobro de la orden ya persistió la retención
// SUFRIDA con `invoice_id: null` + `order_id`. Al aceptarse la factura de esa
// orden se ENLAZAN esas filas (updateMany con `invoice_id`) y no se inserta
// otra `suffered`; `self` sigue insertándose. Sin filas previas, o sin orden,
// se inserta como siempre.
describe('InvoiceFlowService.persistWithholdingBatches — enlace de la sufrida del cobro', () => {
  const sufferedLine = {
    withholding_type: 'retefuente',
    concept_code: 'RF-COMPRAS',
    concept_id: 5,
    rate: 0.025,
    base: 100000,
    amount: 2500,
    role: 'suffered',
    account_role: 'withholding.suffered.retefuente_receivable',
  } as any;
  const selfLine = {
    ...sufferedLine,
    concept_code: 'AUTO',
    concept_id: 6,
    role: 'self',
    amount: 400,
    account_role: 'withholding.self.retefuente_payable',
  } as any;
  const batches = [
    {
      role: 'suffered',
      resolution: { lines: [sufferedLine], uvt_value_used: 49799, counterparty_type: 'juridica' },
    },
    {
      role: 'self',
      resolution: { lines: [selfLine], uvt_value_used: 49799, counterparty_type: null },
    },
  ];
  const invoice = {
    id: 300,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    customer_id: 44,
    supplier_id: null,
    order_id: 900,
  };

  const build = (priorRows: Array<{ id: number }>) => {
    const prisma = {
      withholding_calculations: {
        findMany: jest.fn().mockResolvedValue(priorRows),
        updateMany: jest.fn().mockResolvedValue({ count: priorRows.length }),
      },
    };
    const withholdingFlow = {
      persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
    };
    const service = new InvoiceFlowService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      withholdingFlow as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        assertNoteBeforeNumbering: jest.fn().mockResolvedValue(undefined),
        reserveValidation: jest.fn(async (id: number) => ({ id, status: 'validated' })),
        ensureForSend: jest.fn().mockResolvedValue(undefined),
        transition: jest.fn(async (id: number, data: Record<string, unknown>) => ({ id, ...data })),
      } as any,
    );
    return { service, prisma, withholdingFlow };
  };

  it('con filas sufridas previas de la orden: las enlaza y no inserta suffered', async () => {
    const { service, prisma, withholdingFlow } = build([{ id: 11 }, { id: 12 }]);

    const breakdown = await (service as any).persistWithholdingBatches(invoice, batches);

    expect(prisma.withholding_calculations.findMany).toHaveBeenCalledWith({
      where: { organization_id: 1, order_id: 900, role: 'suffered', invoice_id: null },
      select: { id: true },
    });
    expect(prisma.withholding_calculations.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [11, 12] } },
      data: { invoice_id: 300, accounting_entity_id: 77 },
    });
    const persistedRoles = withholdingFlow.persistWithholdingLines.mock.calls.map(
      (call: any[]) => call[0].role,
    );
    expect(persistedRoles).toEqual(['self']);
    // El payload de `invoice.accepted` no cambia respecto del histórico.
    expect(breakdown).toEqual([sufferedLine, selfLine]);
  });

  it('sin filas previas: inserta la suffered como siempre', async () => {
    const { service, prisma, withholdingFlow } = build([]);

    await (service as any).persistWithholdingBatches(invoice, batches);

    expect(prisma.withholding_calculations.updateMany).not.toHaveBeenCalled();
    const persistedRoles = withholdingFlow.persistWithholdingLines.mock.calls.map(
      (call: any[]) => call[0].role,
    );
    expect(persistedRoles).toEqual(['suffered', 'self']);
    expect(withholdingFlow.persistWithholdingLines.mock.calls[0][0]).toMatchObject({
      invoice_id: 300,
      customer_id: 44,
      lines: [sufferedLine],
    });
  });

  it('factura sin orden: ni busca filas previas, inserta como siempre', async () => {
    const { service, prisma, withholdingFlow } = build([{ id: 11 }]);

    await (service as any).persistWithholdingBatches({ ...invoice, order_id: null }, batches);

    expect(prisma.withholding_calculations.findMany).not.toHaveBeenCalled();
    expect(prisma.withholding_calculations.updateMany).not.toHaveBeenCalled();
    expect(withholdingFlow.persistWithholdingLines).toHaveBeenCalledTimes(2);
  });
});

/**
 * MOTOR ÚNICO DE PREVALIDACIÓN — `getDraftEmitReadiness`.
 *
 * `validate-draft` tiene que devolver TODO lo que falta como hallazgos con
 * `field` / `target` / `cta`, en vez de lanzar el primer rechazo de las puertas
 * de datos. Ver `exception-to-finding.util.ts`.
 */
describe('InvoiceFlowService.getDraftEmitReadiness (motor único)', () => {
  // Imports locales para no tocar la cabecera del archivo.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { VendixHttpException, ErrorCodes } = require('../../../../common/errors');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const {
    FiscalProductionReadinessService,
  } = require('../providers/fiscal-production-readiness.service');

  const cleanFiscalDocument = (extra: any = {}) => ({
    emittable: true,
    document_type: 'sales_invoice',
    findings: [],
    blockers: [],
    warnings: [],
    computed: {},
    ...extra,
  });

  const buildService = (options: { readiness?: any } = {}) => {
    const service = new InvoiceFlowService(
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      new CustomerFiscalIdentityValidator(),
      {} as any,
      { reveal: jest.fn().mockReturnValue(null) } as any,
      {} as any,
      {
        assertNoteBeforeNumbering: jest.fn().mockResolvedValue(undefined),
        reserveValidation: jest.fn(async (id: number) => ({ id, status: 'validated' })),
        ensureForSend: jest.fn().mockResolvedValue(undefined),
        transition: jest.fn(async (id: number, data: Record<string, unknown>) => ({ id, ...data })),
      } as any,
      options.readiness,
    );
    jest
      .spyOn(service as any, 'runFiscalDocumentPrevalidation')
      .mockResolvedValue(cleanFiscalDocument());
    return service;
  };

  const validResolution = () => ({
    id: 3,
    resolution_number: '18760000001',
    prefix: 'FE',
    range_from: 1,
    range_to: 1000,
    current_number: 10,
    valid_from: new Date('2020-01-01T00:00:00Z'),
    valid_to: new Date('2099-01-01T00:00:00Z'),
    is_active: true,
  });

  const baseDraft = (overrides: any = {}) => ({
    id: -1,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    fiscal_document_type: 'sales_invoice',
    invoice_type: 'sales_invoice',
    invoice_number: 'FE11',
    customer_id: null,
    supplier_id: null,
    customer: null,
    supplier: null,
    customer_name: null,
    customer_tax_id: null,
    customer_document_type: null,
    foreign_currency: null,
    exchange_rate: null,
    resolution: validResolution(),
    invoice_items: [{ id: -1, description: 'x' }],
    ...overrides,
  });

  it('la proyección lanza CALC_005: veredicto con blocker, sin lanzar', async () => {
    const service = buildService();
    const verdict = await service.getDraftEmitReadiness(async () => {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CALC_005,
        'La línea 3 no cierra',
        { line_index: 2 },
      );
    });
    expect(verdict.emittable).toBe(false);
    expect(verdict.blockers).toHaveLength(1);
    expect(verdict.blockers[0]).toMatchObject({
      code: 'INVOICING_CALC_005',
      field: 'items[2].unit_price',
      target: 'form',
    });
    expect(verdict.findings).toEqual(verdict.blockers);
  });

  it('un error desconocido de la proyección se relanza', async () => {
    const service = buildService();
    await expect(
      service.getDraftEmitReadiness(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('proyección exitosa por función: suma lo recolectado por la proyección', async () => {
    const service = buildService();
    const collected = {
      code: 'INVOICING_WITHHOLDING_002',
      severity: 'blocker' as const,
      field: 'withholdings',
      problem: 'p',
      fix: 'f',
      target: 'form' as const,
    };
    const verdict = await service.getDraftEmitReadiness(async () => ({
      invoice: baseDraft(),
      resolution_secret: null,
      collected_findings: [collected],
    }));
    expect(verdict.emittable).toBe(false);
    expect(verdict.blockers).toContainEqual(collected);
  });

  describe('bloque del emisor', () => {
    const readinessWith = (config: any, entity: any) => {
      const client = {
        dian_configurations: { findFirst: jest.fn().mockResolvedValue(config) },
        accounting_entities: { findFirst: jest.fn().mockResolvedValue(entity) },
        invoice_resolutions: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      return new FiscalProductionReadinessService(
        { withoutScope: () => client } as any,
        {
          isUsingFallbackKey: () => false,
          needsReencryption: () => false,
        } as any,
      );
    };
    const completeEntity = {
      fiscal_scope: 'STORE',
      legal_name: 'ACME SAS',
      name: 'ACME',
      organization: {
        legal_name: 'ACME SAS',
        name: 'ACME',
        addresses: [],
        organization_settings: null,
      },
      store: {
        addresses: [
          {
            address_line1: 'Calle 1',
            city: 'Bogotá',
            state_province: 'Bogotá D.C.',
            municipality_code: '11001',
          },
        ],
        store_settings: null,
      },
    };
    const config = (overrides: any = {}) => ({
      id: 1,
      nit: '900123456',
      operation_mode: 'own_software',
      enablement_status: 'enabled',
      environment: 'production',
      certificate_nit: '900123456',
      certificate_expiry: new Date('2099-01-01T00:00:00Z'),
      ...overrides,
    });

    it('certificado vencido: blocker de configuración con cta a la config DIAN', async () => {
      const service = buildService({
        readiness: readinessWith(
          config({ certificate_expiry: new Date('2020-01-01T00:00:00Z') }),
          completeEntity,
        ),
      });
      const verdict = await service.getDraftEmitReadiness(baseDraft(), {
        resolution_secret: null,
      });
      expect(verdict.emittable).toBe(false);
      expect(verdict.blockers).toContainEqual(
        expect.objectContaining({
          code: 'DIAN_CERT_003',
          target: 'config',
          cta: '/admin/invoicing/dian-config',
        }),
      );
    });

    it('NIT del certificado distinto del fiscal: DIAN_CERT_004 de configuración', async () => {
      const service = buildService({
        readiness: readinessWith(
          config({ certificate_nit: '800999888' }),
          completeEntity,
        ),
      });
      const verdict = await service.getDraftEmitReadiness(baseDraft());
      expect(verdict.blockers.map((b) => b.code)).toContain('DIAN_CERT_004');
    });

    it('identidad del emisor sin municipio: issuer.municipality_code a /admin/fiscal/wizard', async () => {
      const entity = {
        ...completeEntity,
        store: { addresses: [{ address_line1: 'x', state_province: 'Bog' }], store_settings: null },
      };
      const service = buildService({
        readiness: readinessWith(config(), entity),
      });
      const verdict = await service.getDraftEmitReadiness(baseDraft());
      expect(verdict.blockers).toContainEqual(
        expect.objectContaining({
          code: 'FISCAL_IDENTITY_INCOMPLETE',
          field: 'issuer.municipality_code',
          target: 'config',
          cta: '/admin/fiscal/wizard',
        }),
      );
    });

    it('emisor completo y certificado vigente: sin hallazgos del emisor', async () => {
      const service = buildService({
        readiness: readinessWith(config(), completeEntity),
      });
      const verdict = await service.getDraftEmitReadiness(baseDraft());
      expect(
        verdict.findings.filter((f) => f.target === 'config'),
      ).toEqual([]);
      expect(verdict.emittable).toBe(true);
    });

    it('sin configuración DIAN en producción: blocker a la configuración DIAN', async () => {
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const service = buildService({
          readiness: readinessWith(null, completeEntity),
        });
        const verdict = await service.getDraftEmitReadiness(baseDraft());
        expect(verdict.blockers).toContainEqual(
          expect.objectContaining({
            code: 'FISCAL_CONFIG_INCOMPLETE',
            target: 'config',
            cta: '/admin/invoicing/dian-config',
          }),
        );
      } finally {
        process.env.NODE_ENV = original;
      }
    });

    it('fuera de producción sin configuración DIAN no bloquea (proveedor mock)', async () => {
      const service = buildService({
        readiness: readinessWith(null, completeEntity),
      });
      const verdict = await service.getDraftEmitReadiness(baseDraft());
      expect(verdict.blockers).toEqual([]);
    });
  });

  describe('resolución y TRM', () => {
    it('resolución inactiva: FISCAL_RESOLUTION_MISSING con field resolution y cta', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({ resolution: { ...validResolution(), is_active: false } }),
      );
      expect(verdict.blockers).toContainEqual(
        expect.objectContaining({
          code: 'FISCAL_RESOLUTION_MISSING',
          target: 'config',
          cta: '/admin/invoicing/resolutions',
        }),
      );
    });

    it('si el prevalidador ya reportó numeración no se repite la del emisor', async () => {
      const service = buildService();
      (service as any).runFiscalDocumentPrevalidation.mockResolvedValue(
        cleanFiscalDocument({
          emittable: false,
          findings: [
            {
              code: 'RESOLUTION_MISSING',
              severity: 'blocker',
              category: 'resolution',
              field: 'resolution',
              problem: 'p',
              fix: 'f',
            },
          ],
          blockers: [
            {
              code: 'RESOLUTION_MISSING',
              severity: 'blocker',
              category: 'resolution',
              field: 'resolution',
              problem: 'p',
              fix: 'f',
            },
          ],
        }),
      );
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({ resolution: null }),
      );
      expect(verdict.blockers.map((b) => b.code)).toEqual(['RESOLUTION_MISSING']);
      expect(verdict.blockers[0]).toMatchObject({
        target: 'config',
        cta: '/admin/invoicing/resolutions',
      });
    });

    it('divisa distinta de COP sin tasa (o con tasa 1): exchange_rate en el formulario', async () => {
      const service = buildService();
      for (const exchange_rate of [null, 1]) {
        const verdict = await service.getDraftEmitReadiness(
          baseDraft({ foreign_currency: 'USD', exchange_rate }),
        );
        expect(verdict.blockers).toContainEqual(
          expect.objectContaining({
            code: 'INVOICING_TRM_001',
            field: 'exchange_rate',
            target: 'form',
          }),
        );
      }
    });

    it('divisa con tasa real: sin hallazgo de TRM', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({ foreign_currency: 'USD', exchange_rate: 4000 }),
      );
      expect(verdict.blockers.map((b) => b.code)).not.toContain(
        'INVOICING_TRM_001',
      );
    });
  });

  describe('datos mínimos (identidad del adquiriente)', () => {
    it('sin cliente (sin customer_id ni número): cero blockers de identidad, modo final_consumer', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(baseDraft());
      expect(verdict.identity.mode).toBe('final_consumer');
      expect(verdict.identity.blockers).toEqual([]);
      expect(verdict.blockers).toEqual([]);
      expect(verdict.emittable).toBe(true);
    });

    it('nominativo sin document_type CON customer_id: config + cta a la ficha', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({
          customer_id: 5,
          customer_name: 'Ana Pérez',
          customer_tax_id: '900123456',
        }),
      );
      const finding = verdict.blockers.find(
        (b) => b.code === 'DOCUMENT_TYPE_REQUIRED',
      );
      expect(finding).toMatchObject({
        target: 'config',
        cta: '/admin/customers/5',
        details: { customer_id: 5 },
      });
      // El mismo hallazgo vive en el informe de identidad sin aplanar.
      expect(
        verdict.identity.blockers.find((b) => b.code === 'DOCUMENT_TYPE_REQUIRED'),
      ).toMatchObject({ target: 'config', cta: '/admin/customers/5' });
    });

    it('nominativo sin document_type SIN customer_id: target form', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({ customer_name: 'Ana Pérez', customer_tax_id: '900123456' }),
      );
      const finding = verdict.blockers.find(
        (b) => b.code === 'DOCUMENT_TYPE_REQUIRED',
      );
      expect(finding).toMatchObject({ target: 'form' });
      expect(finding?.cta).toBeUndefined();
    });

    it('nominativo completo sin dirección, correo, responsabilidades ni código postal: sólo warnings', async () => {
      const service = buildService();
      const verdict = await service.getDraftEmitReadiness(
        baseDraft({
          customer_name: 'Ana Pérez',
          customer_tax_id: '79123456',
          customer_document_type: '13',
          customer_person_type: 'NATURAL',
        }),
      );
      expect(verdict.identity.blockers).toEqual([]);
      expect(verdict.emittable).toBe(true);
      expect(verdict.warnings.length).toBeGreaterThan(0);
    });
  });

  describe('getEmitReadiness (factura persistida) = mismo veredicto que el borrador', () => {
    const persisted = (overrides: any = {}) => ({
      ...baseDraft({ id: 9 }),
      status: 'draft',
      invoice_number: 'FE11',
      invoice_items: [{ id: 1, description: 'x' }],
      ...overrides,
    });

    it('identidad incompleta con customer_id: blocker config + cta a la ficha, y la raíz lo lista', async () => {
      const service = buildService();
      jest
        .spyOn(service as any, 'getInvoice')
        .mockResolvedValue(
          persisted({
            customer_id: 5,
            customer_name: 'Ana Pérez',
            customer_tax_id: '900123456',
          }),
        );
      const report = await service.getEmitReadiness(9);
      const finding = report.blockers.find(
        (b) => b.code === 'DOCUMENT_TYPE_REQUIRED',
      );
      expect(finding).toMatchObject({
        target: 'config',
        cta: '/admin/customers/5',
        details: { customer_id: 5 },
      });
      expect(report.emittable).toBe(false);
      expect(report.invoice_id).toBe(9);
    });

    it('certificado vencido (mock de fiscalReadiness): blocker dian_config.certificate_expiry', async () => {
      const collectIssuerReadiness = jest.fn().mockResolvedValue([
        {
          code: 'DIAN_CERT_003',
          severity: 'blocker',
          field: 'dian_config.certificate_expiry',
          problem: 'vencido',
          fix: 'renueva',
          target: 'config',
          cta: '/admin/invoicing/dian-config',
        },
      ]);
      const service = buildService({ readiness: { collectIssuerReadiness } });
      jest.spyOn(service as any, 'getInvoice').mockResolvedValue(persisted());
      const report = await service.getEmitReadiness(9);
      expect(report.emittable).toBe(false);
      expect(report.blockers).toContainEqual(
        expect.objectContaining({
          field: 'dian_config.certificate_expiry',
          target: 'config',
        }),
      );
      expect(report.findings).toEqual(
        expect.arrayContaining(report.blockers),
      );
    });

    it('sin problemas: emittable true', async () => {
      const service = buildService({
        readiness: { collectIssuerReadiness: jest.fn().mockResolvedValue([]) },
      });
      jest.spyOn(service as any, 'getInvoice').mockResolvedValue(persisted());
      const report = await service.getEmitReadiness(9);
      expect(report.emittable).toBe(true);
    });
  });
});
