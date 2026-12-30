import * as bcrypt from 'bcrypt';
import { InvoiceDataRequestsService } from './invoice-data-requests.service';

describe('InvoiceDataRequestsService (nominative conversion)', () => {
  const REQUEST_ID = 7;
  const STORE_ID = 2;
  const ORDER_ID = 30;
  const CUSTOMER_ID = 50;
  const NEW_INVOICE_ID = 901;
  const CREDIT_NOTE_ID = 555;

  const baseRequest = {
    id: REQUEST_ID,
    store_id: STORE_ID,
    order_id: ORDER_ID,
    invoice_id: null,
    token: 'tok-123',
    first_name: 'Ana',
    last_name: 'Diaz',
    document_type: 'CC',
    document_number: '123456',
    email: 'ana@example.com',
    phone: null,
    status: 'submitted',
    order: {
      id: ORDER_ID,
      customer_id: null,
      stores: { organization_id: 1 },
      order_items: [],
    },
  };

  const acceptedInvoice = {
    id: 100,
    status: 'accepted',
    currency: 'COP',
    invoice_items: [
      {
        product_id: 1,
        product_variant_id: null,
        description: 'Prod',
        quantity: 2,
        unit_price: 100,
        discount_amount: 0,
        tax_amount: 38,
      },
    ],
    invoice_taxes: [
      {
        tax_rate_id: 5,
        tax_name: 'IVA 19%',
        tax_rate: 19,
        taxable_amount: 200,
        tax_amount: 38,
        tax_type: 'iva',
      },
    ],
  };

  const createService = (overrides: any = {}) => {
    const prisma = {
      invoice_data_requests: {
        findFirst: jest.fn().mockResolvedValue(baseRequest),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ ...baseRequest, ...data }),
        ),
        ...overrides.invoice_data_requests,
      },
      order_items: { findMany: jest.fn().mockResolvedValue([]), ...overrides.order_items },
      users: {
        // Existing customer found, skips creation path
        findFirst: jest.fn().mockResolvedValue({ id: CUSTOMER_ID }),
        // P1-B — el carril 'accepted' valida identidad/carril del NUEVO
        // adquiriente ANTES de emitir la NC espejo (`resolveAcquirerRail`).
        // Persona natural con cédula plana (sin forma de NIT): no bloquea.
        findUnique: jest.fn().mockResolvedValue({
          id: CUSTOMER_ID,
          document_type: 'CC',
          document_number: '123456',
          legal_name: null,
          first_name: 'Ana',
          last_name: 'Diaz',
          person_type: null,
        }),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: CUSTOMER_ID, ...data }),
        ),
        create: jest.fn(),
        ...overrides.users,
      },
      roles: {
        findFirst: jest.fn().mockResolvedValue({ id: 4, name: 'customer' }),
        ...overrides.roles,
      },
      orders: {
        update: jest.fn().mockResolvedValue({ id: ORDER_ID }),
        ...overrides.orders,
      },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ id: 100 }),
        ...overrides.invoices,
      },
    };
    const event_emitter = { emit: jest.fn() };
    const invoicing = {
      createFromOrder: jest.fn().mockResolvedValue({ id: NEW_INVOICE_ID }),
      ...overrides.invoicing,
    };
    const credit_notes = {
      createCreditNote: jest.fn().mockResolvedValue({ id: CREDIT_NOTE_ID }),
      ...overrides.credit_notes,
    };
    const invoice_flow = {
      validate: jest.fn().mockImplementation((id: number) =>
        Promise.resolve({ id, status: 'validated' }),
      ),
      send: jest.fn().mockImplementation((id: number) =>
        Promise.resolve({ id, status: 'sent' }),
      ),
      ...overrides.invoice_flow,
    };

    // S3 is only touched when a request carries an attachment; these flows do
    // not, so the stub exists to satisfy the constructor, not to be exercised.
    const s3Service = {
      uploadImage: jest.fn(),
      downloadImage: jest.fn(),
      ...overrides.s3Service,
    };
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    const orderHistory = {
      record: jest.fn().mockResolvedValue(null),
      ...overrides.orderHistory,
    };

    return {
      service: new InvoiceDataRequestsService(
        prisma as any,
        event_emitter as any,
        invoicing as any,
        credit_notes as any,
        invoice_flow as any,
        s3Service as any,
        orderHistory as any,
      ),
      prisma,
      event_emitter,
      invoicing,
      credit_notes,
      invoice_flow,
      s3Service,
      orderHistory,
    };
  };

  const completedUpdateCall = (prisma: any) =>
    prisma.invoice_data_requests.update.mock.calls.find(
      ([args]: any[]) => args.data?.status === 'completed',
    );

  describe('processRequest — cliente por tienda (QUI-1265)', () => {
    const upsert = jest.fn();
    const run = async (
      findFirst: jest.Mock,
      email: string | null,
      document_type?: string,
    ) => {
      upsert.mockReset().mockResolvedValue({});
      const ctx = createService({
        invoice_data_requests: {
          findFirst: jest.fn().mockResolvedValue({
            ...baseRequest,
            email,
            ...(document_type ? { document_type } : {}),
          }),
        },
        users: { findFirst, create: jest.fn().mockResolvedValue({ id: 900 }) },
      });
      (ctx.prisma as any).store_users = { upsert };
      await ctx.service.processRequest(baseRequest.id, STORE_ID);
      return ctx;
    };

    it('busca el documento solo en la tienda', async () => {
      const findFirst = jest.fn().mockResolvedValue({ id: CUSTOMER_ID });
      await run(findFirst, 'ana@x.co');
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst.mock.calls[0][0].where.store_users).toEqual({
        some: { store_id: STORE_ID },
      });
      expect(upsert).not.toHaveBeenCalled();
    });

    it('mismo documento y correo en otra tienda: lo agrega a esta sin duplicarlo', async () => {
      const findFirst = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: CUSTOMER_ID });
      const { prisma } = await run(findFirst, 'Ana@X.co');
      expect(findFirst.mock.calls[1][0].where.email).toEqual({ equals: 'ana@x.co', mode: 'insensitive' });
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: { store_id: STORE_ID, user_id: CUSTOMER_ID } }),
      );
      expect(prisma.users.create).not.toHaveBeenCalled();
    });

    it('si el tipo de documento no coincide, se rechaza sin agregarlo a esta tienda', async () => {
      const findFirst = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: CUSTOMER_ID, document_type: 'CE' });
      await expect(run(findFirst, 'ana@x.co', 'CC')).rejects.toMatchObject({
        errorCode: 'INVOICING_DATA_REQUEST_005',
      });
      expect(upsert).not.toHaveBeenCalled();
    });

    it('solo el documento coincide en otra tienda: crea el cliente de esta', async () => {
      const { prisma } = await run(jest.fn().mockResolvedValue(null), null);
      expect(prisma.users.create).toHaveBeenCalledTimes(1);
      expect(upsert).not.toHaveBeenCalled();
    });

    it('el cliente nuevo nace con una contraseña aleatoria', async () => {
      const { prisma } = await run(jest.fn().mockResolvedValue(null), null);
      const { username, password } = prisma.users.create.mock.calls[0][0].data;
      expect(password).toMatch(/^\$2[aby]\$12\$/);
      expect(await bcrypt.compare(username, password)).toBe(false);
    });
  });

  describe('createRequestIfBillable (QUI-1528)', () => {
    const run = async (billable: boolean) => {
      const create = jest.fn().mockResolvedValue({ id: 9, token: 'tok-9' });
      const orderHasBillableLines = jest.fn().mockResolvedValue(billable);
      const ctx = createService({
        invoice_data_requests: { create },
        invoicing: { orderHasBillableLines },
      });
      const request = await ctx.service.createRequestIfBillable(STORE_ID, ORDER_ID);
      expect(orderHasBillableLines).toHaveBeenCalledWith(ORDER_ID);
      return { create, request, event_emitter: ctx.event_emitter };
    };

    it('un cupón cubre toda la venta: no crea la solicitud ni avisa', async () => {
      const { create, request, event_emitter } = await run(false);
      expect(request).toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(event_emitter.emit).not.toHaveBeenCalled();
    });

    it('con algo que facturar la crea como siempre', async () => {
      const { create, request } = await run(true);
      expect(request).toEqual(expect.objectContaining({ token: 'tok-9' }));
      expect(create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({ store_id: STORE_ID, order_id: ORDER_ID, status: 'pending' }),
      );
    });
  });

  describe('createRequest — QUI-1227 datos de facturación del checkout', () => {
    const withCreate = () => {
      const create = jest
        .fn()
        .mockImplementation(({ data }) => Promise.resolve({ id: 9, ...data }));
      return { create, ...createService({ invoice_data_requests: { create } }) };
    };
    const nit = {
      first_name: 'Ana',
      phone: '3001234567',
      email: 'compras@acme.co',
      document_type: 'NIT',
      document_number: '900123456',
      legal_name: 'ACME SAS',
    };

    it('con documento, nace completada con la razón social (sin pedir datos otra vez)', async () => {
      const { service, create, event_emitter } = withCreate();
      await service.createRequest(STORE_ID, ORDER_ID, undefined, nit, { buyer_sent_data: true });

      const data = create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        status: 'completed',
        legal_name: 'ACME SAS',
        document_type: 'NIT',
        document_number: '900123456',
      });
      expect(data.submitted_at).toBeInstanceOf(Date);
      expect(data.processed_at).toBeInstanceOf(Date);
      expect(event_emitter.emit).toHaveBeenCalledWith(
        'invoice_data_request.created',
        expect.objectContaining({ status: 'completed' }),
      );
      // Nunca dispara la conversión a nominativa (no hay factura que acreditar).
      expect(event_emitter.emit).not.toHaveBeenCalledWith(
        'invoice_data_request.submitted',
        expect.anything(),
      );
    });

    it('la razón social solo se guarda con NIT', async () => {
      const { service, create } = withCreate();
      await service.createRequest(
        STORE_ID,
        ORDER_ID,
        undefined,
        { ...nit, document_type: 'CC', last_name: 'Gil' },
        { buyer_sent_data: true },
      );
      const data = create.mock.calls[0][0].data;
      expect(data.status).toBe('completed');
      expect(data).not.toHaveProperty('legal_name');
    });

    it('sin documento sigue pendiente (Consumidor final, enlace «Datos de factura»)', async () => {
      const { service, create } = withCreate();
      await service.createRequest(
        STORE_ID,
        ORDER_ID,
        undefined,
        { first_name: 'Ana', phone: '3001234567' },
        { buyer_sent_data: true },
      );
      const data = create.mock.calls[0][0].data;
      expect(data.status).toBe('pending');
      expect(data).not.toHaveProperty('submitted_at');
    });

    it('sin la opción (POS) queda pendiente aunque traiga documento', async () => {
      const { service, create } = withCreate();
      await service.createRequest(STORE_ID, ORDER_ID, undefined, nit);
      expect(create.mock.calls[0][0].data.status).toBe('pending');
    });
  });

  it('aborts silently when another worker already claimed the request (CAS count 0)', async () => {
    const { service, prisma, invoicing } = createService({
      invoice_data_requests: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });

    await expect(
      service.processRequest(REQUEST_ID, STORE_ID),
    ).resolves.toBeNull();

    expect(prisma.invoice_data_requests.updateMany).toHaveBeenCalledWith({
      where: { id: REQUEST_ID, status: 'submitted' },
      data: expect.objectContaining({ status: 'processing' }),
    });
    expect(prisma.users.findFirst).not.toHaveBeenCalled();
    expect(invoicing.createFromOrder).not.toHaveBeenCalled();
    expect(prisma.invoice_data_requests.update).not.toHaveBeenCalled();
  });

  it('issues a new nominative invoice (validate + send) when the order has no invoice', async () => {
    const { service, prisma, invoicing, credit_notes, invoice_flow } =
      createService();

    const result = await service.processRequest(REQUEST_ID, STORE_ID);

    expect(invoicing.createFromOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(invoice_flow.validate).toHaveBeenCalledWith(NEW_INVOICE_ID);
    expect(invoice_flow.send).toHaveBeenCalledWith(NEW_INVOICE_ID);
    expect(credit_notes.createCreditNote).not.toHaveBeenCalled();

    const completed = completedUpdateCall(prisma);
    expect(completed).toBeDefined();
    expect(completed[0].data.new_invoice_id).toBe(NEW_INVOICE_ID);
    expect(result?.status).toBe('completed');
  });

  it('registra customer_changed en order_events cuando el cliente pasa de null a un usuario', async () => {
    const { service, orderHistory, prisma } = createService();

    await service.processRequest(REQUEST_ID, STORE_ID);

    expect(orderHistory.record).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 1,
        type: 'customer_changed',
        payload: { from_customer_id: null, to_customer_id: CUSTOMER_ID },
      }),
    );
  });

  it('updates a draft invoice in place without credit note or new invoice', async () => {
    const { service, prisma, invoicing, credit_notes } = createService({
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          ...acceptedInvoice,
          status: 'draft',
        }),
        update: jest.fn().mockResolvedValue({ id: 100 }),
      },
    });

    await service.processRequest(REQUEST_ID, STORE_ID);

    expect(prisma.invoices.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: expect.objectContaining({
        customer_id: CUSTOMER_ID,
        customer_name: 'Ana Diaz',
        customer_tax_id: '123456',
      }),
    });
    expect(credit_notes.createCreditNote).not.toHaveBeenCalled();
    expect(invoicing.createFromOrder).not.toHaveBeenCalled();

    const completed = completedUpdateCall(prisma);
    expect(completed[0].data.new_invoice_id).toBe(100);
  });

  it('QUI-1261 — con unidades reembolsadas no sale la nota crédito espejo ni la factura nueva', async () => {
    const { service, credit_notes, invoicing } = createService({
      invoices: {
        findFirst: jest.fn().mockResolvedValue(acceptedInvoice),
        update: jest.fn(),
      },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          {
            product_id: 1,
            product_variant_id: null,
            product_name: 'Camisa',
            quantity: 2,
            total_price: 1000,
            cancelled_at: null,
            refund_items: [{ quantity: 1 }],
          },
        ]),
      },
    });

    await service.processRequest(REQUEST_ID, STORE_ID).catch(() => undefined);

    expect(credit_notes.createCreditNote).not.toHaveBeenCalled();
    expect(invoicing.createFromOrder).not.toHaveBeenCalled();
  });

  it('issues a full mirror credit note + new nominative invoice for an accepted invoice', async () => {
    const { service, prisma, invoicing, credit_notes, invoice_flow } =
      createService({
        invoices: {
          findFirst: jest.fn().mockResolvedValue(acceptedInvoice),
          update: jest.fn(),
        },
      });

    await service.processRequest(REQUEST_ID, STORE_ID);

    expect(credit_notes.createCreditNote).toHaveBeenCalledWith(
      expect.objectContaining({
        related_invoice_id: 100,
        reason: 'Conversión a factura nominativa por solicitud del cliente',
        currency: 'COP',
      }),
    );
    // P2(c) — la NC espejo es un REEMPLAZO TOTAL (verbatim) del documento
    // aceptado, no una devolución parcial: sin `items:` ni `taxes:` en el
    // DTO, `createNote` copia cabecera + líneas + el vínculo tributo↔línea
    // directamente de `related_invoice` (carril TOTAL, P2(a)/P2(c)).
    expect(credit_notes.createCreditNote.mock.calls[0][0]).not.toHaveProperty(
      'items',
    );
    expect(credit_notes.createCreditNote.mock.calls[0][0]).not.toHaveProperty(
      'taxes',
    );
    expect(invoicing.createFromOrder).toHaveBeenCalledWith(ORDER_ID);
    // Both the mirror credit note and the new invoice are validated and sent
    expect(invoice_flow.validate).toHaveBeenCalledWith(CREDIT_NOTE_ID);
    expect(invoice_flow.validate).toHaveBeenCalledWith(NEW_INVOICE_ID);
    expect(invoice_flow.send).toHaveBeenCalledWith(CREDIT_NOTE_ID);
    expect(invoice_flow.send).toHaveBeenCalledWith(NEW_INVOICE_ID);
    // The original invoice is never mutated
    expect(prisma.invoices.update).not.toHaveBeenCalled();

    const completed = completedUpdateCall(prisma);
    expect(completed[0].data.new_invoice_id).toBe(NEW_INVOICE_ID);
  });

  it('defers (reverts to submitted) when the invoice is sent and awaiting DIAN', async () => {
    const { service, prisma, invoicing, credit_notes } = createService({
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          ...acceptedInvoice,
          status: 'sent',
        }),
        update: jest.fn(),
      },
    });

    const result = await service.processRequest(REQUEST_ID, STORE_ID);

    expect(credit_notes.createCreditNote).not.toHaveBeenCalled();
    expect(invoicing.createFromOrder).not.toHaveBeenCalled();
    expect(prisma.invoices.update).not.toHaveBeenCalled();

    expect(prisma.invoice_data_requests.update).toHaveBeenCalledWith({
      where: { id: REQUEST_ID },
      data: expect.objectContaining({ status: 'submitted' }),
    });
    expect(completedUpdateCall(prisma)).toBeUndefined();
    expect(result?.status).toBe('submitted');
  });

  it('still completes the request when the DIAN transmission fails (best-effort send)', async () => {
    const { service, prisma, invoice_flow } = createService({
      invoice_flow: {
        validate: jest.fn().mockResolvedValue({ id: NEW_INVOICE_ID }),
        send: jest.fn().mockRejectedValue(new Error('DIAN timeout')),
      },
    });

    const result = await service.processRequest(REQUEST_ID, STORE_ID);

    expect(invoice_flow.send).toHaveBeenCalledWith(NEW_INVOICE_ID);
    const completed = completedUpdateCall(prisma);
    expect(completed).toBeDefined();
    expect(completed[0].data.new_invoice_id).toBe(NEW_INVOICE_ID);
    expect(result?.status).toBe('completed');
  });
});

describe('InvoiceDataRequestsService (paso 3: summary guest)', () => {
  const service = new InvoiceDataRequestsService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const kitchenStatusFor = (rows: { id: number; status: string }[] | null) =>
    (service as any).kitchenStatusFor(rows);

  it('prefiere la fila in-flight sobre la terminal más reciente', () => {
    // order 448 / item 915 en dev: pending (id 31) + delivered (id 79),
    // el backend entrega desc por id → [delivered, pending].
    expect(
      kitchenStatusFor([
        { id: 79, status: 'delivered' },
        { id: 31, status: 'pending' },
      ]),
    ).toBe('pending');
  });

  it('sin filas in-flight devuelve la más reciente (desc por id)', () => {
    expect(
      kitchenStatusFor([
        { id: 78, status: 'cancelled' },
        { id: 55, status: 'cancelled' },
      ]),
    ).toBe('cancelled');
    expect(
      kitchenStatusFor([
        { id: 82, status: 'delivered' },
        { id: 80, status: 'cancelled' },
      ]),
    ).toBe('delivered');
  });

  it('sin filas (nunca disparado) devuelve null', () => {
    expect(kitchenStatusFor([])).toBeNull();
    expect(kitchenStatusFor(null)).toBeNull();
  });

  describe('QUI-1062 · prepMinutesMaxFor', () => {
    const prep = (items: any[]) =>
      (service as any).prepMinutesMaxFor(items, 15) as number | null;

    it('devuelve null cuando el pedido es solo de servicios', () => {
      expect(
        prep([
          { product_type: 'service', preparation_time_minutes: 60 },
          { product_type: 'service', preparation_time_minutes: null },
        ]),
      ).toBeNull();
    });

    it('ignora los servicios al calcular el MAX de un pedido mixto', () => {
      expect(
        prep([
          { product_type: 'service', preparation_time_minutes: 60 },
          { product_type: 'physical', preparation_time_minutes: 20 },
          { product_type: 'prepared', preparation_time_minutes: 25 },
        ]),
      ).toBe(25);
    });

    it('usa el default de la tienda cuando la línea no define preparación', () => {
      expect(
        prep([{ product_type: 'physical', preparation_time_minutes: null }]),
      ).toBe(15);
    });

    it('trata una línea sin product_type como física (pedidos heredados)', () => {
      expect(
        prep([{ product_type: null, preparation_time_minutes: 7 }]),
      ).toBe(7);
      expect(prep([{ preparation_time_minutes: null }])).toBe(15);
    });
  });
});

describe('InvoiceDataRequestsService#getOrderSummaryByToken (reservas en la confirmación)', () => {
  it('devuelve las reservas del pedido con servicio, fecha y horario para «¡Pedido confirmado!»', async () => {
    const date = new Date('2026-12-17T00:00:00.000Z');
    const prisma = {
      invoice_data_requests: {
        findUnique: jest.fn().mockResolvedValue({
          token: 'tok-1',
          status: 'pending',
          expires_at: null,
          first_name: 'Ana',
          last_name: null,
          store: { id: 2, name: 'Tienda', logo_url: null },
          order: {
            id: 30,
            order_number: 'VNT-1',
            order_items: [],
            payments: [],
            invoices: [],
            order_promotions: [],
            coupon_uses: [],
            bookings: [
              {
                id: 9,
                booking_number: 'BKG-20261217-0001',
                date,
                start_time: '08:00',
                end_time: '12:00',
                status: 'pending',
                product_id: 5,
                product: { name: 'Playa de la Piscina y el Faro' },
              },
            ],
          },
        }),
      },
    };
    const service = new InvoiceDataRequestsService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const summary: any = await service.getOrderSummaryByToken('tok-1');

    expect(summary.order.bookings).toEqual([
      {
        id: 9,
        booking_number: 'BKG-20261217-0001',
        date,
        start_time: '08:00',
        end_time: '12:00',
        status: 'pending',
        product_id: 5,
        product_name: 'Playa de la Piscina y el Faro',
      },
    ]);
  });

  it('QUI-1152: el enlace público nunca entrega el marcador de la reserva en la nota del ítem', async () => {
    const line = (id: number, notes: string | null) => ({
      id,
      product_name: 'Tour',
      quantity: 1,
      unit_price: 100,
      total_price: 100,
      tax_amount_item: 0,
      notes,
      kitchen_ticket_items: [],
      products: { product_type: 'service', product_images: [] },
    });
    const prisma = {
      invoice_data_requests: {
        findUnique: jest.fn().mockResolvedValue({
          token: 'tok-2',
          status: 'pending',
          expires_at: null,
          store: { id: 2, name: 'Tienda', logo_url: null },
          order: {
            id: 31,
            order_number: 'VNT-2',
            order_items: [
              line(1, 'Llevar bloqueador [BOOKING:{"booking_id":7,"notes":"a}]b"}]'),
              line(2, '[BOOKING:{"booking_id":8}]'),
              line(3, null),
            ],
            payments: [],
            invoices: [],
            order_promotions: [],
            coupon_uses: [],
            bookings: [],
          },
        }),
      },
    };
    const service = new InvoiceDataRequestsService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { signThumbnailUrl: async () => null } as any,
      {} as any,
    );

    const summary: any = await service.getOrderSummaryByToken('tok-2');

    expect(summary.order.items.map((it: { notes: string | null }) => it.notes)).toEqual([
      'Llevar bloqueador',
      null,
      null,
    ]);
  });
});

describe('InvoiceDataRequestsService#deriveLineGross (ADR-10, impuesto por unidad)', () => {
  const service = new InvoiceDataRequestsService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const deriveLineGross = (item: Record<string, unknown>) =>
    (service as any).deriveLineGross(item);

  it('neto 100, impuesto 19/u, qty 3 => 119 / 357', () => {
    const r = deriveLineGross({
      unit_price: 100,
      total_price: 300,
      tax_amount_item: 19,
      final_unit_price: null,
      quantity: 3,
    });
    expect(r.unit_price_gross).toBe(119);
    expect(r.line_total_gross).toBe(357);
  });

  it('tax_amount_item null => bruto = neto', () => {
    const r = deriveLineGross({
      unit_price: 100,
      total_price: 300,
      tax_amount_item: null,
      final_unit_price: null,
      quantity: 3,
    });
    expect(r.unit_price_gross).toBe(100);
    expect(r.line_total_gross).toBe(300);
  });

  it('final_unit_price poblado se respeta', () => {
    const r = deriveLineGross({
      unit_price: 100,
      total_price: 300,
      tax_amount_item: 999,
      final_unit_price: 119,
      quantity: 3,
    });
    expect(r.unit_price_gross).toBe(119);
    expect(r.line_total_gross).toBe(357);
  });
});

describe('InvoiceDataRequestsService — comprobante del invitado', () => {
  const build = (type: string, receipt_s3_key: string | null = null) => {
    const payment = {
      id: 63,
      order_id: 30,
      state: 'pending',
      amount: 100,
      paid_at: null,
      receipt_s3_key,
      store_payment_method: {
        display_name: 'Pago',
        system_payment_method: { display_name: 'Pago', type },
      },
    };
    const prisma = {
      invoice_data_requests: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          token: 'tok-3',
          status: 'pending',
          expires_at: null,
          store_id: 2,
          order_id: 30,
          store: { id: 2, name: 'Tienda', logo_url: null },
          order: {
            id: 30,
            state: 'pending_payment',
            order_items: [],
            payments: [payment],
            invoices: [],
            order_promotions: [],
            coupon_uses: [],
            bookings: [],
          },
        }),
      },
      payments: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const service = new InvoiceDataRequestsService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    (service as any).s3Service = {
      getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/pago.pdf'),
      headObject: jest.fn().mockResolvedValue({ contentType: 'application/pdf' }),
    };
    const upload = jest
      .spyOn(service as any, 'uploadGuestReceipt')
      .mockResolvedValue('receipts/pago.pdf');
    return { service, prisma, upload };
  };
  const file = {
    buffer: Buffer.from('%PDF'),
    mimetype: 'application/pdf',
    size: 4,
    originalname: 'pago.pdf',
  } as any;

  it('datáfono: rechaza la subida tardía con mensaje claro y sin tocar el pago', async () => {
    const { service, prisma, upload } = build('voucher');
    await expect(service.uploadGuestPaymentReceipt('tok-3', 63, file)).rejects.toMatchObject({
      errorCode: 'PAY_VALIDATE_001',
      message: 'Este medio de pago no recibe comprobante. Solo la transferencia bancaria lo permite.',
    });
    expect(upload).not.toHaveBeenCalled();
    expect(prisma.payments.updateMany).not.toHaveBeenCalled();
  });

  it('datáfono: un comprobante subido antes se sigue viendo', async () => {
    const { service } = build('voucher', 'receipts/anterior.pdf');
    expect((await service.getGuestPaymentReceiptUrl('tok-3', 63)).url).toContain('signed.example');
  });

  it('transferencia: la subida tardía sigue funcionando', async () => {
    const { service, upload } = build('bank_transfer');
    await expect(service.uploadGuestPaymentReceipt('tok-3', 63, file)).resolves.toMatchObject({
      payment_id: 63,
      has_receipt: true,
    });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('el resumen entrega el tipo del método, para ofrecer la subida solo en transferencia', async () => {
    const { service } = build('voucher');
    const summary: any = await service.getOrderSummaryByToken('tok-3');
    expect(summary.order.payments[0].method_type).toBe('voucher');
  });
});
