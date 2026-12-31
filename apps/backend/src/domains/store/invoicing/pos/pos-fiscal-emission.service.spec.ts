import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PosFiscalController } from './pos-fiscal.controller';
import { PosFiscalEmissionService } from './pos-fiscal-emission.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { mockRequestContext } from 'src/testing/prisma-mock';

// Reproduce el defecto reportado: un fallo PERMANENTE de `send()` (no un
// error transitorio que la cola reintenta solo) llegaba al POS como
// `state: 'pending'` en vez de `failed`, porque `deriveState` sólo miraba
// `invoice.status` / `has_live_retry` / `blocked_error` y ninguno de los tres
// se mueve cuando `send()` lanza sin cambiar la fila. El cajero veía «Enviando
// a la DIAN…» sobre un documento que no iba a salir nunca, y `registerFailure`
// —que sólo actúa sobre `state === 'failed'`— nunca dejaba constancia.
describe('PosFiscalEmissionService', () => {
  const createService = (overrides: any = {}) => {
    const validatedInvoice = {
      id: 5,
      invoice_number: 'FE-5',
      status: 'validated',
      transmission_status: null,
      cufe: null,
      pdf_url: null,
      contingency_deadline: null,
    };

    const prisma: any = {
      orders: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 1, store_id: 1, stores: { organization_id: 9 } }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(validatedInvoice),
      },
      invoice_data_requests: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      fiscal_operation_events: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900 }),
      },
      // Plan order-truth-and-invoice-tz (Step 6) — guard anti-duplicado de
      // `recordInvoiceIssued`: sin fila previa por defecto.
      order_events: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      ...overrides.prisma,
    };
    // R4 (pos-venta-completada): libro de transmisiones, leído sin scope por
    // `source_id` de una factura ya leída con scope. Sin fila por defecto.
    prisma.fiscal_transmissions = prisma.fiscal_transmissions ?? {
      findFirst: jest.fn().mockResolvedValue(null),
    };
    prisma.withoutScope = jest.fn(() => prisma);
    prisma.$executeRawUnsafe = jest.fn().mockResolvedValue(0);
    prisma.$transaction = jest.fn((callback) => callback(prisma));

    const invoicing = {
      getElectronicEmissionEligibility: jest
        .fn()
        .mockResolvedValue({ eligible: true, reason: null }),
      getPosInvoicingSettings: jest
        .fn()
        .mockResolvedValue({ on_failure: 'block' }),
      createFromOrder: jest.fn(),
      // QUI-1161: por defecto la orden tiene algo que facturar.
      orderHasBillableLines: jest.fn().mockResolvedValue(true),
      ...overrides.invoicing,
    };

    const invoice_flow = {
      validate: jest.fn().mockResolvedValue(undefined),
      send: jest.fn().mockResolvedValue(undefined),
      ...overrides.invoice_flow,
    };

    const retry_queue = {
      getRetryStatusByInvoiceIds: jest.fn().mockResolvedValue(new Map()),
      recordBlocked: jest.fn().mockResolvedValue(undefined),
      ...overrides.retry_queue,
    };

    const fiscal_scope = {
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(77),
      ...overrides.fiscal_scope,
    };

    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    const orderHistory = {
      record: jest.fn().mockResolvedValue(null),
      ...overrides.orderHistory,
    };

    const creditNoteBalance = {
      isFullyReversedByAcceptedNotes: jest.fn().mockResolvedValue(false),
      ...overrides.creditNoteBalance,
    };

    return {
      service: new PosFiscalEmissionService(
        prisma as any,
        invoicing as any,
        invoice_flow as any,
        retry_queue as any,
        fiscal_scope as any,
        orderHistory as any,
        creditNoteBalance as any,
      ),
      prisma,
      creditNoteBalance,
      invoicing,
      invoice_flow,
      retry_queue,
      fiscal_scope,
      orderHistory,
      validatedInvoice,
    };
  };

  it('reporta `failed` (no `pending`) cuando send() falla sin encolar reintento, y deja constancia', async () => {
    const { service, prisma, invoice_flow, retry_queue } = createService();
    invoice_flow.send.mockRejectedValue(
      new Error('El certificado de firma expiró.'),
    );
    // Una sola fila para las TRES lecturas que hace el flujo (la inicial, la
    // que releé tras el catch, y la de `registerFailure`): ninguna la mueve,
    // que es justo el punto — un fallo permanente no cambia `invoices.status`.
    prisma.invoices.findFirst.mockResolvedValue({
      id: 5,
      invoice_number: 'FE-5',
      status: 'validated',
      transmission_status: null,
      cufe: null,
      pdf_url: null,
      contingency_deadline: null,
      organization_id: 10,
      store_id: 20,
    });

    const result = await service.emitForOrder(1);

    expect(result.state).toBe('failed');
    expect(result.message).toContain('certificado');
    expect(result.invoice_id).toBe(5);

    // La constancia que `registerFailure` deja para que el documento no se
    // pierda en cuanto el cajero pase a la siguiente venta.
    expect(retry_queue.recordBlocked).toHaveBeenCalledWith(
      5,
      10,
      20,
      expect.stringContaining('certificado'),
    );
  });

  describe('protocolo de prevalidación compartido (emit-readiness)', () => {
    const blocker = {
      code: 'ISSUER_CERT_MISSING',
      severity: 'blocker',
      field: 'certificate',
      problem: 'Falta el certificado de firma.',
      fix: 'Sube el certificado en Configuración DIAN.',
      target: 'config',
      cta: 'Ir a configuración',
    };

    it('readiness con 1 blocker: no llama send() y devuelve requirements', async () => {
      const { service, invoice_flow } = createService({
        invoice_flow: {
          getEmitReadiness: jest.fn().mockResolvedValue({ blockers: [blocker] }),
        },
      });

      const result = await service.emitForOrder(1);

      expect(invoice_flow.send).not.toHaveBeenCalled();
      expect(result.state).toBe('failed');
      expect(result.message).toBe(blocker.problem);
      expect(result.requirements).toEqual([blocker]);
    });

    it('readiness sin blockers: llama send()', async () => {
      const { service, invoice_flow } = createService({
        invoice_flow: {
          getEmitReadiness: jest.fn().mockResolvedValue({ blockers: [] }),
        },
      });

      await service.emitForOrder(1);

      expect(invoice_flow.send).toHaveBeenCalledWith(5);
    });

    it('readiness lanza: sigue el flujo actual y llama send()', async () => {
      const { service, invoice_flow } = createService({
        invoice_flow: {
          getEmitReadiness: jest.fn().mockRejectedValue(new Error('boom')),
        },
      });

      await service.emitForOrder(1);

      expect(invoice_flow.send).toHaveBeenCalledWith(5);
    });

    it('validate() lanza con details.blockers: requirements poblado', async () => {
      const { VendixHttpException, ErrorCodes } = require('src/common/errors');
      const draft = {
        id: 5,
        invoice_number: 'FE-5',
        status: 'draft',
        transmission_status: null,
        cufe: null,
        pdf_url: null,
        contingency_deadline: null,
      };
      const { service, prisma, invoice_flow } = createService();
      prisma.invoices.findFirst.mockResolvedValue(draft);
      invoice_flow.validate.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.INVOICING_FIND_003,
          'No pasó la prevalidación',
          { blockers: [blocker] },
        ),
      );

      const result = await service.emitForOrder(1);

      expect(invoice_flow.send).not.toHaveBeenCalled();
      expect(result.state).toBe('failed');
      expect(result.requirements).toEqual([blocker]);
    });

    it('getStatusForOrder failed por prevalidación pobla requirements; si readiness falla los omite', async () => {
      const draft = {
        id: 5,
        invoice_number: 'FE-5',
        status: 'draft',
        transmission_status: null,
        cufe: null,
        pdf_url: null,
        contingency_deadline: null,
      };
      const failedRetry = new Map([
        [5, { status: 'failed', attempts: 0, max_attempts: 3, next_retry_at: new Date(), last_error: 'x' }],
      ]);
      const ok = createService({
        invoice_flow: {
          getEmitReadiness: jest.fn().mockResolvedValue({ blockers: [blocker] }),
        },
        retry_queue: {
          getRetryStatusByInvoiceIds: jest.fn().mockResolvedValue(failedRetry),
        },
      });
      ok.prisma.invoices.findFirst.mockResolvedValue(draft);
      const withReq = await ok.service.getStatusForOrder(1);
      expect(withReq.state).toBe('failed');
      expect(withReq.requirements).toEqual([blocker]);

      const bad = createService({
        invoice_flow: {
          getEmitReadiness: jest.fn().mockRejectedValue(new Error('boom')),
        },
        retry_queue: {
          getRetryStatusByInvoiceIds: jest.fn().mockResolvedValue(failedRetry),
        },
      });
      bad.prisma.invoices.findFirst.mockResolvedValue(draft);
      const without = await bad.service.getStatusForOrder(1);
      expect(without.state).toBe('failed');
      expect(without.requirements).toBeUndefined();
    });

    it('getStatusForOrder en pending no consulta readiness', async () => {
      const getEmitReadiness = jest.fn();
      const { service } = createService({ invoice_flow: { getEmitReadiness } });
      await service.getStatusForOrder(1);
      expect(getEmitReadiness).not.toHaveBeenCalled();
    });
  });

  it('sigue reportando `pending` cuando NO hubo ningún intento fallido todavía', async () => {
    const { service } = createService();

    // `getStatusForOrder` nunca pasa `failure_message` — es sondeo puro, sin
    // intentar transmitir. Debe seguir viéndose como «en camino».
    const result = await service.getStatusForOrder(1);

    expect(result.state).toBe('pending');
  });

  it('no toca `registerFailure` cuando el reintento sigue vivo (el fallo es transitorio)', async () => {
    const { service, invoice_flow, retry_queue } = createService();
    invoice_flow.send.mockRejectedValue(new Error('ETIMEDOUT'));
    retry_queue.getRetryStatusByInvoiceIds.mockResolvedValue(
      new Map([
        [
          5,
          {
            status: 'pending',
            attempts: 1,
            max_attempts: 5,
            next_retry_at: new Date(),
            last_error: 'ETIMEDOUT',
          },
        ],
      ]),
    );

    const result = await service.emitForOrder(1);

    expect(result.state).toBe('pending');
    expect(retry_queue.recordBlocked).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Cobertura fiscal: la venta cobrada que NUNCA llegó a tener fila de factura.
  //
  // `createFromOrder` puede lanzar ANTES de escribir nada (sin resolución
  // vigente, período cerrado, identidad del emisor incompleta). Entonces no hay
  // `invoice_id`, y `invoice_retry_queue.invoice_id` es NOT NULL: la cola no
  // puede guardar la constancia. El documento no existe y el cobro sí — esa es
  // exactamente la condición que nombra INVOICING_FISCAL_COVERAGE_001.
  //
  // Las DOS mitades se afirman por separado, porque son dos mecanismos
  // distintos y una sola aserción no dice cuál de los dos funciona:
  //   (a) que la constancia SE ESCRIBE en `fiscal_operation_events`,
  //   (b) que el semáforo LA LEE y deja de decir «Emitiendo…» para siempre.
  // ---------------------------------------------------------------------------

  it('(a) escribe la constancia en fiscal_operation_events cuando createFromOrder lanza antes de crear la fila', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma, invoicing, fiscal_scope } = createService();

    // No hay NINGUNA factura del pedido: ni antes ni después del intento.
    prisma.invoices.findFirst.mockResolvedValue(null);
    invoicing.createFromOrder.mockRejectedValue(
      new Error('No hay resolución de facturación vigente para esta tienda.'),
    );

    const result = await service.emitForOrder(1);

    expect(result.state).toBe('failed');
    expect(result.invoice_id).toBeNull();

    // La constancia: quién (org/tienda/entidad fiscal), sobre qué (el pedido) y
    // por qué (el error tipado + el mensaje que vio el cajero).
    expect(fiscal_scope.findFiscalAccountingEntityId).toHaveBeenCalledWith({
      organization_id: 10,
      store_id: 20,
    });
    expect(prisma.fiscal_operation_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: 10,
        store_id: 20,
        accounting_entity_id: 77,
        event_type: 'pos_sale_without_fiscal_document',
        resource_type: 'order',
        resource_id: 1,
        metadata: expect.objectContaining({
          error_code: 'INVOICING_FISCAL_COVERAGE_001',
          error: expect.stringContaining('resolución'),
        }),
      }),
    });
  });

  it('dos fallos de creación del mismo pedido dejan exactamente una constancia', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma, invoicing } = createService();
    prisma.invoices.findFirst.mockResolvedValue(null);
    invoicing.createFromOrder.mockRejectedValue(new Error('Sin resolución vigente'));

    let recorded = false;
    prisma.fiscal_operation_events.findFirst.mockImplementation(async () =>
      recorded ? { id: 900 } : null,
    );
    prisma.fiscal_operation_events.create.mockImplementation(async () => {
      recorded = true;
      return { id: 900 };
    });

    const first = await service.emitForOrder(1);
    const second = await service.emitForOrder(1);

    expect(first.state).toBe('failed');
    expect(second.state).toBe('failed');
    expect(prisma.fiscal_operation_events.create).toHaveBeenCalledTimes(1);
    expect(prisma.fiscal_operation_events.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: 10,
        store_id: 20,
        accounting_entity_id: 77,
        event_type: 'pos_sale_without_fiscal_document',
        resource_type: 'order',
        resource_id: 1,
      },
      select: { id: true },
    });
  });

  it('serializa intentos concurrentes del mismo pedido antes de leer y escribir', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma, invoicing } = createService();
    prisma.invoices.findFirst.mockResolvedValue(null);
    invoicing.createFromOrder.mockRejectedValue(new Error('Sin resolución vigente'));

    let recorded = false;
    let writes = 0;
    let releasePrevious = Promise.resolve();
    prisma.$transaction.mockImplementation(async (callback) => {
      const previous = releasePrevious;
      let release!: () => void;
      releasePrevious = new Promise<void>((resolve) => { release = resolve; });
      const tx = {
        $executeRawUnsafe: jest.fn(async () => previous),
        fiscal_operation_events: {
          findFirst: jest.fn(async () => recorded ? { id: 900 } : null),
          create: jest.fn(async () => {
            recorded = true;
            writes++;
            return { id: 900 };
          }),
        },
      };
      try {
        await callback(tx);
      } finally {
        release();
      }
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'pos_uncovered_sale:10:20:1',
      );
    });

    const results = await Promise.all([
      service.emitForOrder(1),
      service.emitForOrder(1),
    ]);

    expect(results.map(({ state }) => state)).toEqual(['failed', 'failed']);
    expect(writes).toBe(1);
  });

  // QUI-1396: dos emisores piden la factura de la misma venta a la vez.
  describe('el segundo toque', () => {
    const draft = {
      id: 88,
      invoice_number: null,
      status: 'draft',
      transmission_status: null,
      cufe: null,
      pdf_url: null,
      contingency_deadline: null,
      created_at: new Date(),
    };
    const conflict = (code: any) => new VendixHttpException(code, 'otro emisor');
    const expectNoFailureTrace = (ctx: ReturnType<typeof createService>) => {
      expect(ctx.prisma.fiscal_operation_events.create).not.toHaveBeenCalled();
      expect(ctx.retry_queue.recordBlocked).not.toHaveBeenCalled();
    };

    beforeEach(() => mockRequestContext({ organization_id: 10, store_id: 20 }));

    it.each([
      ['pending', draft],
      ['issued', { ...draft, status: 'accepted', invoice_number: 'FE-88', cufe: 'abc' }],
    ])('la factura nació en medio: responde `%s`, sin constancia de fallo ni alerta', async (state, winner) => {
      const ctx = createService();
      ctx.prisma.invoices.findFirst.mockResolvedValueOnce(null).mockResolvedValue(winner);
      ctx.invoicing.createFromOrder.mockRejectedValue(conflict(ErrorCodes.INVOICING_CREATE_002));

      const result = await ctx.service.emitForOrder(1);
      await ctx.service.markAutoSendFailedAlert(1, result);

      expect(result).toMatchObject({ state, invoice_id: 88 });
      expect(result.created_invoice_id).toBeUndefined();
      expect(ctx.invoice_flow.validate).not.toHaveBeenCalled();
      expect(ctx.invoice_flow.send).not.toHaveBeenCalled();
      expectNoFailureTrace(ctx);
      expect(ctx.prisma.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' } }),
      );
    });

    it('otro emisor validó el borrador primero: responde cómo va', async () => {
      const ctx = createService({
        invoicing: { refreshOrderDraftPaymentMeans: jest.fn() },
      });
      ctx.prisma.invoices.findFirst
        .mockResolvedValueOnce(draft)
        .mockResolvedValueOnce(draft)
        .mockResolvedValue({ ...draft, status: 'sent', invoice_number: 'FE-88' });
      ctx.invoice_flow.validate.mockRejectedValue(conflict(ErrorCodes.INVOICING_STATUS_001));

      expect((await ctx.service.emitForOrder(1)).state).toBe('pending');
      expect(ctx.invoice_flow.send).not.toHaveBeenCalled();
      expectNoFailureTrace(ctx);
    });

    it('otro emisor la está enviando a la DIAN: sigue en camino', async () => {
      const ctx = createService();
      ctx.invoice_flow.send.mockRejectedValue(conflict(ErrorCodes.FISCAL_SEND_IN_PROGRESS));

      expect((await ctx.service.emitForOrder(1)).state).toBe('pending');
      expectNoFailureTrace(ctx);
    });

    it.each([
      ['pending', { transmission_status: 'accepted' }],
      ['failed', { transmission_status: 'cancelled' }],
      ['failed', { fiscal_transmission_id: 9 }],
    ])('conflicto de envío: responde `%s` con %j', async (state, details) => {
      const ctx = createService();
      ctx.invoice_flow.send.mockRejectedValue(
        new VendixHttpException(ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT, undefined, details),
      );

      expect((await ctx.service.emitForOrder(1)).state).toBe(state);
      if (state === 'pending') expectNoFailureTrace(ctx);
    });

    const unsaved = (minutes: number) => {
      const ctx = createService();
      const at = new Date(Date.now() - minutes * 60_000);
      ctx.prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'accepted',
        error_message: null,
        sent_at: at,
        accepted_at: at,
        updated_at: at,
      });
      // La misma fila en todas las lecturas: el guardado nunca llegó.
      ctx.prisma.invoices.findFirst.mockResolvedValue({
        ...ctx.validatedInvoice,
        organization_id: 10,
        store_id: 20,
      });
      ctx.invoice_flow.send.mockRejectedValue(
        new VendixHttpException(ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT, undefined, {
          transmission_status: 'accepted',
        }),
      );
      return ctx;
    };

    it('aceptación reciente sin guardar en la factura: en proceso, sin constancia', async () => {
      const ctx = unsaved(1);

      expect((await ctx.service.emitForOrder(1)).state).toBe('pending');
      expectNoFailureTrace(ctx);
    });

    it('aceptación vieja sin guardar: fallo con constancia, sin otra factura ni otro número', async () => {
      const ctx = unsaved(10);

      const result = await ctx.service.emitForOrder(1);

      expect(result).toMatchObject({ state: 'failed', invoice_id: 5 });
      expect(result.message).toContain('ya aceptó');
      expect(ctx.retry_queue.recordBlocked).toHaveBeenCalledWith(
        5,
        10,
        20,
        expect.stringContaining('ya aceptó'),
      );
      expect(ctx.invoicing.createFromOrder).not.toHaveBeenCalled();
      expect(ctx.invoice_flow.validate).not.toHaveBeenCalled();
      expect((await ctx.service.getStatusForOrder(1)).state).toBe('failed');
    });
  });

  it('la tienda que no emite se responde sin leer la venta', async () => {
    const { service, prisma, invoicing } = createService();
    prisma.invoices.findFirst.mockResolvedValue(null);
    invoicing.getElectronicEmissionEligibility.mockResolvedValue({
      eligible: false,
      reason: 'No emite',
    });

    expect((await service.getStatusForOrder(1)).state).toBe('not_applicable');
    expect(invoicing.orderHasBillableLines).not.toHaveBeenCalled();
    expect(prisma.fiscal_operation_events.findFirst).not.toHaveBeenCalled();
    expect(invoicing.getPosInvoicingSettings).not.toHaveBeenCalled();
  });

  it('(b) getStatusForOrder reporta `failed` leyendo la constancia, en vez de «Emitiendo…» para siempre', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma } = createService();

    // Sigue sin haber factura — es el estado permanente de una venta descubierta.
    prisma.invoices.findFirst.mockResolvedValue(null);
    prisma.fiscal_operation_events.findFirst.mockResolvedValue({
      metadata: {
        error_code: 'INVOICING_FISCAL_COVERAGE_001',
        error: 'No hay resolución de facturación vigente para esta tienda.',
      },
    });

    const result = await service.getStatusForOrder(1);

    expect(result.state).toBe('failed');
    expect(result.message).toContain('resolución');

    // La sonda DEBE pedir el campo que la aserción de arriba afirma: si el
    // `select` no trajera `metadata`, el mensaje se compararía contra
    // `undefined` y el test pasaría sin que el dato viajara.
    expect(prisma.fiscal_operation_events.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          event_type: 'pos_sale_without_fiscal_document',
          resource_type: 'order',
          resource_id: 1,
        }),
        select: expect.objectContaining({ metadata: true }),
      }),
    );
  });

  it('NO-REGRESIÓN: una emisión aceptada sigue devolviendo `issued` y no escribe constancia de fallo', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma } = createService();

    prisma.invoices.findFirst.mockResolvedValue({
      id: 5,
      invoice_number: 'FE-5',
      status: 'accepted',
      transmission_status: 'accepted',
      cufe: 'CUFE-5',
      pdf_url: null,
      contingency_deadline: null,
    });

    const result = await service.emitForOrder(1);

    expect(result.state).toBe('issued');
    expect(result.invoice_id).toBe(5);
    expect(prisma.fiscal_operation_events.create).not.toHaveBeenCalled();
  });

  describe('S4 — factura aceptada revertida por completo', () => {
    const acceptedInvoice = {
      id: 5,
      invoice_number: 'FE-5',
      status: 'accepted',
      transmission_status: 'accepted',
      cufe: 'CUFE-5',
      pdf_url: null,
      contingency_deadline: null,
    };

    it('crea una factura nueva en vez de devolver el estado de la vieja revertida', async () => {
      mockRequestContext({ organization_id: 10, store_id: 20 });
      const { service, prisma, invoicing, invoice_flow, creditNoteBalance } =
        createService({
          invoicing: { createFromOrder: jest.fn().mockResolvedValue({ invoice_number: 'FE-6' }) },
        });
      creditNoteBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(true);
      prisma.invoices.findFirst
        .mockResolvedValueOnce(acceptedInvoice)
        .mockResolvedValue({
          ...acceptedInvoice,
          id: 6,
          invoice_number: 'FE-6',
          status: 'validated',
          transmission_status: null,
          cufe: null,
        });

      await service.emitForOrder(1);

      expect(creditNoteBalance.isFullyReversedByAcceptedNotes).toHaveBeenCalledWith(5);
      expect(invoicing.createFromOrder).toHaveBeenCalledWith(1);
      expect(invoice_flow.send).toHaveBeenCalledWith(6);
    });

    it('NO-REGRESIÓN: aceptada sin reversión total devuelve su estado y no crea otra', async () => {
      mockRequestContext({ organization_id: 10, store_id: 20 });
      const { service, prisma, invoicing, creditNoteBalance } = createService();
      prisma.invoices.findFirst.mockResolvedValue(acceptedInvoice);

      const result = await service.emitForOrder(1);

      expect(creditNoteBalance.isFullyReversedByAcceptedNotes).toHaveBeenCalledWith(5);
      expect(result.state).toBe('issued');
      expect(result.invoice_id).toBe(5);
      expect(invoicing.createFromOrder).not.toHaveBeenCalled();
    });
  });

  it('registra invoice_issued en order_events la primera vez que la emisión queda `issued`', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma, orderHistory } = createService();

    prisma.invoices.findFirst.mockResolvedValue({
      id: 5,
      invoice_number: 'FE-5',
      status: 'accepted',
      transmission_status: 'accepted',
      cufe: 'CUFE-5',
      pdf_url: null,
      contingency_deadline: null,
    });

    await service.emitForOrder(1);

    expect(orderHistory.record).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        orderId: 1,
        storeId: 1,
        organizationId: 9,
        type: 'invoice_issued',
        payload: { invoice_id: 5, invoice_number: 'FE-5' },
      }),
    );
  });

  it('NO duplica invoice_issued cuando emitForOrder se reinvoca sobre una factura ya aceptada', async () => {
    mockRequestContext({ organization_id: 10, store_id: 20 });
    const { service, prisma, orderHistory } = createService({
      prisma: {
        order_events: {
          findFirst: jest.fn().mockResolvedValue({ id: 501 }),
        },
      },
    });

    prisma.invoices.findFirst.mockResolvedValue({
      id: 5,
      invoice_number: 'FE-5',
      status: 'accepted',
      transmission_status: 'accepted',
      cufe: 'CUFE-5',
      pdf_url: null,
      contingency_deadline: null,
    });

    await service.emitForOrder(1);

    expect(orderHistory.record).not.toHaveBeenCalled();
  });

  describe('banner INVOICE_AUTO_SEND_FAILED (orders.fiscal_alert_code)', () => {
    const MARK = {
      where: {
        id: 1,
        OR: [
          { fiscal_alert_code: null },
          { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
        ],
      },
      data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
    };
    const CLEAR = {
      where: { id: 1, fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      data: { fiscal_alert_code: null },
    };
    const failedStatus: any = { order_id: 1, state: 'failed', message: 'x', invoice_id: 5 };

    it('emisión aceptada LIMPIA sólo su propio código', async () => {
      const { service, prisma } = createService();
      prisma.invoices.findFirst.mockResolvedValue({
        id: 5, invoice_number: 'FE-5', status: 'accepted',
        transmission_status: 'accepted', cufe: 'CUFE-5', pdf_url: null,
        contingency_deadline: null,
      });

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('issued');
      expect(prisma.orders.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.orders.updateMany).toHaveBeenCalledWith(CLEAR);
    });

    it('emisión fallida desde emitForOrder NO marca (sólo el listener automático marca)', async () => {
      const { service, prisma, invoice_flow } = createService();
      invoice_flow.send.mockRejectedValue(new Error('El certificado de firma expiró.'));

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('failed');
      expect(prisma.orders.updateMany).not.toHaveBeenCalled();
    });

    it('markAutoSendFailedAlert con estado failed y factura validated marca INVOICE_AUTO_SEND_FAILED sin pisar códigos ajenos', async () => {
      const { service, prisma } = createService();

      await service.markAutoSendFailedAlert(1, failedStatus);

      expect(prisma.orders.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.orders.updateMany).toHaveBeenCalledWith(MARK);
    });

    it('markAutoSendFailedAlert sin factura (createFromOrder lanzó) también marca', async () => {
      const { service, prisma } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);

      await service.markAutoSendFailedAlert(1, { ...failedStatus, invoice_id: null });

      expect(prisma.orders.updateMany).toHaveBeenCalledWith(MARK);
    });

    it.each(['pending', 'contingency', 'not_applicable', 'issued'])(
      'markAutoSendFailedAlert con estado %s no escribe nada',
      async (state) => {
        const { service, prisma } = createService();

        await service.markAutoSendFailedAlert(1, { ...failedStatus, state });

        expect(prisma.orders.updateMany).not.toHaveBeenCalled();
      },
    );

    it('markAutoSendFailedAlert que relee la factura ya accepted LIMPIA en vez de marcar', async () => {
      const { service, prisma } = createService();
      prisma.invoices.findFirst.mockResolvedValue({ id: 5, status: 'accepted' });

      await service.markAutoSendFailedAlert(1, failedStatus);

      expect(prisma.orders.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.orders.updateMany).toHaveBeenCalledWith(CLEAR);
    });

    it.each(['voided', 'cancelled'])(
      'markAutoSendFailedAlert sobre factura %s no marca (anulación deliberada)',
      async (status) => {
        const { service, prisma } = createService();
        prisma.invoices.findFirst.mockResolvedValue({ id: 5, status });

        await service.markAutoSendFailedAlert(1, failedStatus);

        expect(prisma.orders.updateMany).not.toHaveBeenCalled();
      },
    );

    it('markAutoSendFailedAlert nunca lanza aunque la escritura falle', async () => {
      const { service, prisma } = createService();
      prisma.orders.updateMany.mockRejectedValue(new Error('db down'));

      await expect(
        service.markAutoSendFailedAlert(1, failedStatus),
      ).resolves.toBeUndefined();
    });
  });
  // F2-R4/F2-R7 (DT-4, DT-44): el carril POS pregunta el candado con el texto
  // del documento POS; plan sin emisión ⇒ `not_applicable` con ese texto, sin
  // consumir consecutivo ni marcar la venta.
  describe('F2 · candado de emisión en el POS', () => {
    const HELD_REASON =
      'Así no va a funcionar la emisión: falta el certificado digital. La emisión electrónica empieza a funcionar cuando completes lo pendiente.';
    const PLAN_TEXT =
      'La venta quedó registrada, pero no se emitió el documento electrónico POS porque tu plan Emprendedor no tiene facturación electrónica.';

    it('getStatusForOrder: plan sin emisión ⇒ not_applicable con el texto POS', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getElectronicEmissionEligibility.mockResolvedValue({
        eligible: false,
        reason: PLAN_TEXT,
        code: 'PLAN_MODULE_NOT_INCLUDED',
        alert: false,
      });

      const result = await service.getStatusForOrder(1);

      expect(invoicing.getElectronicEmissionEligibility).toHaveBeenCalledWith('pos_equivalent');
      expect(result.state).toBe('not_applicable');
      expect(result.message).toBe(PLAN_TEXT);
    });

    it('emitForOrder: plan sin emisión ⇒ no crea factura (no consume consecutivo)', async () => {
      const { service, prisma, invoicing, invoice_flow } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getElectronicEmissionEligibility.mockResolvedValue({
        eligible: false,
        reason: PLAN_TEXT,
        code: 'PLAN_MODULE_NOT_INCLUDED',
        alert: false,
      });

      const result = await service.emitForOrder(1);

      expect(invoicing.getElectronicEmissionEligibility).toHaveBeenCalledWith('pos_equivalent');
      expect(result.state).toBe('not_applicable');
      expect(result.message).toBe(PLAN_TEXT);
      expect(invoicing.createFromOrder).not.toHaveBeenCalled();
      expect(invoice_flow.send).not.toHaveBeenCalled();
    });

    // F5-R8 (Q6 = A) · fix P2-5: área activa con pendientes ⇒ la venta queda
    // cobrada, el documento no se crea (no gasta consecutivo) y se dice por qué.
    it('emitForOrder: emisión retenida por pendientes ⇒ no crea factura ni transmite, con el motivo', async () => {
      const { service, prisma, invoicing, invoice_flow } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getElectronicEmissionEligibility.mockResolvedValue({
        eligible: false,
        reason: HELD_REASON,
        code: 'INVOICING_PENDING_001',
        pending: [{ key: 'dian.certificate', label: 'Certificado digital', action_route: '/admin/invoicing/activation' }],
        alert: true,
      });

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('not_applicable');
      expect(result.message).toBe(HELD_REASON);
      expect(invoicing.createFromOrder).not.toHaveBeenCalled();
      expect(invoice_flow.send).not.toHaveBeenCalled();
    });
  });

  // QUI-1161 — una venta cuyas líneas están TODAS en $0 sin impuesto no tiene
  // nada que facturar: no es un fallo de la emisión, no deja constancia de
  // «venta sin documento» y el POS se lo dice al cajero en vez de quedarse en
  // «Emitiendo…» para siempre.
  describe('QUI-1161 · venta sin valor a facturar', () => {
    const NOTHING_TO_INVOICE =
      'Esta venta no tiene valor a facturar: todas sus líneas están en $0. No se emitió factura electrónica ni se usó ningún número.';

    it('emitForOrder: createFromOrder dice «nada que facturar» ⇒ not_applicable con motivo, sin constancia ni banner', async () => {
      const { service, prisma, invoicing, invoice_flow, retry_queue } =
        createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.createFromOrder.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.INVOICING_CREATE_004,
          'La orden #1 no tiene valor a facturar.',
          { order_id: 1, excluded_lines: 1 },
        ),
      );

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('not_applicable');
      expect(result.reason).toBe('nothing_to_invoice');
      expect(result.message).toBe(NOTHING_TO_INVOICE);
      expect(result.blockers).toEqual([]);
      expect(invoice_flow.validate).not.toHaveBeenCalled();
      expect(invoice_flow.send).not.toHaveBeenCalled();
      expect(retry_queue.recordBlocked).not.toHaveBeenCalled();
      expect(prisma.fiscal_operation_events.create).not.toHaveBeenCalled();
      expect(prisma.orders.updateMany).not.toHaveBeenCalled();
    });

    it('emitForOrder: cualquier otro fallo de createFromOrder sigue siendo failed', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.createFromOrder.mockRejectedValue(
        new VendixHttpException(ErrorCodes.INVOICING_CREATE_003, 'Otro fallo.'),
      );

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('failed');
      expect(result.reason).toBeUndefined();
    });

    it('getStatusForOrder: sin documento y sin nada que facturar ⇒ not_applicable, no «Emitiendo…»', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.orderHasBillableLines.mockResolvedValue(false);

      const result = await service.getStatusForOrder(1);

      expect(invoicing.orderHasBillableLines).toHaveBeenCalledWith(1);
      expect(result.state).toBe('not_applicable');
      expect(result.reason).toBe('nothing_to_invoice');
      expect(result.message).toBe(NOTHING_TO_INVOICE);
    });

    it('getStatusForOrder: sin documento y con algo que facturar ⇒ sigue en pending', async () => {
      // Sólo mientras la emisión automática está en curso de verdad: tienda con
      // auto_emit y venta recién cobrada (el oyente post-commit la emite).
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: true, on_failure: 'block' });
      prisma.orders.findFirst.mockResolvedValue({ id: 1, channel: 'pos', created_at: new Date(), updated_at: new Date() });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('pending');
      expect(result.message).toBe('Emitiendo el documento electrónico…');
      expect(result.reason).toBeUndefined();
    });
  });

  describe('reparto financiero activo', () => {
    it('runEmission no crea, valida ni transmite cuando la orden tiene split activo', async () => {
      const { service, prisma, invoicing, invoice_flow } = createService();
      prisma.orders.findFirst.mockResolvedValue({
        id: 1,
        active_financial_split_id: 4,
      });

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('not_applicable');
      expect(invoicing.createFromOrder).not.toHaveBeenCalled();
      expect(invoice_flow.validate).not.toHaveBeenCalled();
      expect(invoice_flow.send).not.toHaveBeenCalled();
    });

    it('la factura «de la orden» excluye las facturas de cuenta', async () => {
      const { service, prisma } = createService();

      await service.getStatusForOrder(1);

      expect(prisma.invoices.findFirst.mock.calls[0][0].where).toMatchObject({
        order_id: 1,
        financial_account_id: null,
      });
    });
  });
  describe('cod-auto-invoicing S2 — order draft is refreshed with how the order was really paid', () => {
    const draft = {
      id: 7,
      invoice_number: null,
      status: 'draft',
      transmission_status: null,
      cufe: null,
      pdf_url: null,
      contingency_deadline: null,
    };

    it('refreshes payment form/means of an existing order draft before validating it', async () => {
      const calls: string[] = [];
      const { service, prisma, invoicing, invoice_flow } = createService({
        invoicing: {
          refreshOrderDraftPaymentMeans: jest.fn(async () => {
            calls.push('refresh');
          }),
        },
        invoice_flow: {
          validate: jest.fn(async () => {
            calls.push('validate');
          }),
          send: jest.fn().mockResolvedValue(undefined),
        },
      });
      prisma.invoices.findFirst.mockResolvedValue(draft);

      await service.emitForOrder(1);

      expect(invoicing.refreshOrderDraftPaymentMeans).toHaveBeenCalledWith(7, 1);
      expect(calls.slice(0, 2)).toEqual(['refresh', 'validate']);
      expect(invoice_flow.validate).toHaveBeenCalledWith(7);
    });

    it('does not recalculate the draft created in this same call, and reuses what validate() returned', async () => {
      const validated = { ...draft, status: 'validated', invoice_number: 'FE-7' };
      const getEmitReadiness = jest.fn().mockResolvedValue({ blockers: [] });
      const { service, prisma, invoicing, invoice_flow } = createService({
        invoicing: {
          createFromOrder: jest.fn().mockResolvedValue({ id: 7 }),
          refreshOrderDraftPaymentMeans: jest.fn(),
        },
        invoice_flow: {
          validate: jest.fn().mockResolvedValue(validated),
          getEmitReadiness,
        },
      });
      prisma.invoices.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(draft)
        .mockResolvedValueOnce(validated)
        .mockResolvedValue({ ...validated, status: 'accepted' });

      const result = await service.emitForOrder(1);

      expect(result.state).toBe('issued');
      expect(invoicing.refreshOrderDraftPaymentMeans).not.toHaveBeenCalled();
      expect(getEmitReadiness).toHaveBeenCalledWith(7, validated);
      expect(invoice_flow.send).toHaveBeenCalledTimes(1);
    });

    it('a refresh failure never stops the emission', async () => {
      const { service, prisma, invoice_flow } = createService({
        invoicing: {
          refreshOrderDraftPaymentMeans: jest.fn().mockRejectedValue(new Error('db down')),
        },
      });
      prisma.invoices.findFirst.mockResolvedValue(draft);

      await service.emitForOrder(1);

      expect(invoice_flow.validate).toHaveBeenCalledWith(7);
    });
  });
  // R4 (pos-venta-completada): «Factura» en una tienda con FE se quedaba
  // cargando para siempre porque el sondeo leía `pending` sobre ventas que
  // nadie estaba emitiendo. `pending` sólo es honesto con algo en vuelo.
  describe('R4 — pending sólo con una emisión en vuelo', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

    it('sin documento y con auto_emit apagado ⇒ not_applicable «not_emitted», no «Emitiendo…»', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      prisma.orders.findFirst.mockResolvedValue({ id: 1, channel: 'pos', created_at: new Date(), updated_at: new Date() });
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: false, on_failure: 'block' });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('not_applicable');
      expect(result.reason).toBe('not_emitted');
      expect(result.message).toContain('Factura');
    });

    it('sin documento, auto_emit encendido pero venta de hace 10 min ⇒ not_emitted (el oyente no la creó)', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: true, on_failure: 'block' });
      prisma.orders.findFirst.mockResolvedValue({ id: 1, channel: 'pos', created_at: minutesAgo(10), updated_at: minutesAgo(10) });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('not_applicable');
      expect(result.reason).toBe('not_emitted');
    });

    // El pedido en línea se factura con su propio ajuste, no con el del mostrador.
    it.each([
      ['en línea, solo ecommerce encendido', { channel: 'ecommerce' }, false, true, 'pending'],
      ['en línea, solo pos encendido', { channel: 'ecommerce' }, true, false, 'not_applicable'],
      ['mesa abierta por QR, solo pos encendido', { channel: 'ecommerce', delivery_type: 'dine_in' }, true, false, 'pending'],
      ['WhatsApp registrado por la tienda, solo pos encendido', { channel: 'whatsapp', created_by_user_id: 3 }, true, false, 'pending'],
    ])('la emisión en vuelo mira el ajuste del carril: %s', async (_name, order, pos, ecommerce, state) => {
      const { service, prisma, invoicing } = createService({
        invoicing: { getEcommerceInvoicingSettings: jest.fn().mockResolvedValue({ auto_emit: ecommerce }) },
      });
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: pos, on_failure: 'block' });
      prisma.orders.findFirst.mockResolvedValue({ id: 1, ...order, created_at: new Date(), updated_at: new Date() });

      expect((await service.getStatusForOrder(1)).state).toBe(state);
    });

    it.each([
      ['en planilla', 'dispatch_route', 'not_applicable'],
      ['en el mostrador', 'direct', 'pending'],
    ])('sin documento y cobrada %s: el estado es %s → %s', async (_name, payment_type, state) => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: true, on_failure: 'block' });
      prisma.orders.findFirst.mockResolvedValue({
        id: 1, channel: 'pos', delivery_type: 'home_delivery', created_at: new Date(), updated_at: new Date(),
        payments: [{ gateway_response: { payment_type } }],
      });

      expect((await service.getStatusForOrder(1)).state).toBe(state);
    });

    // La nota con envío se factura en borrador y se cobra después: al cobrar, la
    // emisión automática apenas empieza y el ticket debe esperarla.
    describe('factura anterior al cobro', () => {
      const status = async (opts: {
        invoice?: Record<string, unknown>;
        order?: Record<string, unknown>;
        payment?: Record<string, unknown>;
        auto_emit?: boolean;
        blocked_at?: Date;
      }) => {
        const { service, prisma, invoicing, retry_queue, validatedInvoice } = createService({
          invoicing: { getEcommerceInvoicingSettings: jest.fn().mockResolvedValue({ auto_emit: false }) },
        });
        prisma.invoices.findFirst.mockResolvedValue({
          ...validatedInvoice, status: 'draft', created_at: minutesAgo(60), updated_at: minutesAgo(60), ...opts.invoice,
        });
        invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: opts.auto_emit ?? true, on_failure: 'block' });
        prisma.orders.findFirst.mockResolvedValue({
          id: 1, channel: 'pos', delivery_type: 'home_delivery', state: 'delivered', payment_form: '1',
          created_at: minutesAgo(60), updated_at: new Date(),
          grand_total: 100, tip_amount: 0, active_financial_split_id: null, refunds: [],
          payments: [{ id: 1, state: 'succeeded', amount: 100, withheld_amount: 0, gateway_response: {}, created_at: minutesAgo(60), paid_at: minutesAgo(1), ...opts.payment }],
          ...opts.order,
        });
        if (opts.blocked_at) {
          retry_queue.getRetryStatusByInvoiceIds.mockResolvedValue(
            new Map([[5, { status: 'failed', attempts: 0, max_attempts: 5, next_retry_at: new Date(), last_error: 'Falta el NIT', updated_at: opts.blocked_at }]]),
          );
        }
        return (await service.getStatusForOrder(1)).state;
      };
      const route = { payment_type: 'dispatch_route' };

      it.each([
        ['borrador viejo recién cobrado', {}, 'pending'],
        ['borrador viejo y venta de mostrador recién cobrada', { order: { delivery_type: 'direct_delivery', state: 'finished' } }, 'pending'],
        ['cobrada hace 10 min', { payment: { paid_at: minutesAgo(10) } }, 'failed'],
        ['sin emisión automática', { auto_emit: false }, 'failed'],
        ['aún sin entregar', { order: { state: 'processing' } }, 'failed'],
        ['a crédito', { order: { payment_form: '2' } }, 'failed'],
        ['un abono que no completa la venta', { order: { delivery_type: 'direct_delivery', state: 'finished' }, payment: { amount: 40 } }, 'failed'],
        ['orden dividida en cuentas', { order: { delivery_type: 'direct_delivery', state: 'finished', active_financial_split_id: 3 } }, 'failed'],
        ['rechazada antes del cobro', { invoice: { status: 'rejected' } }, 'pending'],
        ['rechazada después del cobro', { invoice: { status: 'rejected', updated_at: new Date() } }, 'failed'],
        ['bloqueada antes del cobro', { blocked_at: minutesAgo(30) }, 'pending'],
        ['bloqueada después del cobro', { blocked_at: new Date() }, 'failed'],
        ['cobrada en planilla con factura previa', { payment: { gateway_response: route, created_at: minutesAgo(1) } }, 'pending'],
        ['cobrada en planilla y facturada después', { invoice: { created_at: minutesAgo(5) }, payment: { gateway_response: route, created_at: minutesAgo(6) } }, 'failed'],
      ])('%s', async (_name, opts, expected) => {
        expect(await status(opts)).toBe(expected);
      });
    });

    it('una venta de mostrador cobrada en planilla sí se emite sola', async () => {
      const { service, prisma, invoicing } = createService();
      prisma.invoices.findFirst.mockResolvedValue(null);
      invoicing.getPosInvoicingSettings.mockResolvedValue({ auto_emit: true, on_failure: 'block' });
      prisma.orders.findFirst.mockResolvedValue({
        id: 1, channel: 'pos', delivery_type: 'direct_delivery', created_at: new Date(), updated_at: new Date(),
        payments: [{ gateway_response: { payment_type: 'dispatch_route' } }],
      });

      expect((await service.getStatusForOrder(1)).state).toBe('pending');
    });

    it('consultar el estado admite a quien lee órdenes; emitir sigue siendo de la caja', () => {
      const permissions = (method: 'getFiscalStatus' | 'emit') =>
        Reflect.getMetadata(PERMISSIONS_KEY, PosFiscalController.prototype[method]);
      expect(permissions('getFiscalStatus')).toEqual(['store:pos:access', 'store:orders:read']);
      expect(permissions('emit')).toEqual(['store:pos:access']);
    });

    it('el enlace de datos de factura solo lo recibe quien usa la caja', async () => {
      const controller = new PosFiscalController(
        { getStatusForOrder: async () => ({ state: 'issued', invoice_data_token: 'secreto' }) } as any,
        { success: (data: unknown) => data } as any,
      );
      const tokenFor = async (user: object) =>
        ((await controller.getFiscalStatus(1, { user })) as any).invoice_data_token;
      const can = (name: string, status = 'active') => ({ roles: [], permissions: [{ name, status }] });

      expect(await tokenFor(can('store:pos:access'))).toBe('secreto');
      expect(await tokenFor({ roles: ['super_admin'], permissions: [] })).toBe('secreto');
      expect(await tokenFor(can('store:orders:read'))).toBeNull();
      expect(await tokenFor(can('store:pos:access', 'inactive'))).toBeNull();
    });

    it('validada con la transmisión en error hace 5 min y sin reintento vivo ⇒ failed reintentable', async () => {
      const { service, prisma } = createService();
      prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'error',
        error_message: 'socket hang up',
        sent_at: minutesAgo(5),
        updated_at: minutesAgo(5),
      });

      const result = await service.getStatusForOrder(1);

      expect(prisma.fiscal_transmissions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { source_type: 'invoice', source_id: 5 },
        }),
      );
      expect(result.state).toBe('failed');
      expect(result.message).toContain('Reintentar');
      expect(result.message).toContain('socket hang up');
    });

    it('validada con la transmisión en error hace segundos ⇒ sigue pending (la cola puede estar encolándola)', async () => {
      const { service, prisma } = createService();
      prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'error',
        error_message: 'socket hang up',
        sent_at: new Date(),
        updated_at: new Date(),
      });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('pending');
    });

    it('validada con envío `submitted` hace 1 min ⇒ pending (en vuelo hacia la DIAN)', async () => {
      const { service, prisma } = createService();
      prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'submitted',
        error_message: null,
        sent_at: minutesAgo(1),
        updated_at: minutesAgo(1),
      });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('pending');
    });

    it('validada con envío `submitted` huérfano de hace 10 min ⇒ failed reintentable', async () => {
      const { service, prisma } = createService();
      prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'submitted',
        error_message: null,
        sent_at: minutesAgo(10),
        updated_at: minutesAgo(10),
      });

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('failed');
      expect(result.message).toContain('Reintentar');
    });

    it('validada sin transmisión y creada hace 10 min ⇒ failed reintentable; recién creada ⇒ pending', async () => {
      const old = createService();
      old.prisma.invoices.findFirst.mockResolvedValue({ ...old.validatedInvoice, created_at: minutesAgo(10) });
      expect((await old.service.getStatusForOrder(1)).state).toBe('failed');

      const fresh = createService();
      fresh.prisma.invoices.findFirst.mockResolvedValue({ ...fresh.validatedInvoice, created_at: new Date() });
      expect((await fresh.service.getStatusForOrder(1)).state).toBe('pending');
    });

    it('un reintento vivo en la cola manda sobre la transmisión en error: sigue pending', async () => {
      const { service, prisma, retry_queue } = createService();
      prisma.fiscal_transmissions.findFirst.mockResolvedValue({
        transmission_status: 'error',
        error_message: 'ETIMEDOUT',
        sent_at: minutesAgo(5),
        updated_at: minutesAgo(5),
      });
      retry_queue.getRetryStatusByInvoiceIds.mockResolvedValue(
        new Map([[5, { status: 'pending', attempts: 1, max_attempts: 5, next_retry_at: new Date(), last_error: 'ETIMEDOUT' }]]),
      );

      const result = await service.getStatusForOrder(1);

      expect(result.state).toBe('pending');
    });
  });
});
