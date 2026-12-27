import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrdersService } from './orders.service';
import { ErrorCodes } from 'src/common/errors';

/**
 * BE-2 pasos 2+6 — contrato de titular de órdenes (regla vigente).
 *
 * - findAll/findOne proyectan users{legal_name, document_type,
 *   document_number, person_type} y el OR de búsqueda matchea legal_name y
 *   phone case-insensitive con scope tenant.
 * - PATCH /store/orders/:id con cambio de titular se permite en CUALQUIER
 *   estado de la orden (incluidos shipped/delivered/finished/cancelled/
 *   refunded) y exige cliente del store (403
 *   ORD_EDIT_CUSTOMER_STORE_MISMATCH_001).
 * - El único bloqueo es por documento electrónico vigente: `sales_invoice`
 *   / `export_invoice` / `pos_equivalent_document` en `sent`/`accepted`
 *   (transmitido a la DIAN) ⇒ 409 ORD_TITULAR_INVOICED_001. `validated`/
 *   `rejected` también bloquean con el MISMO código (mensaje distinto: en
 *   proceso) porque `InvoicingService.update()` no acepta cambiar
 *   `customer_id` fuera de `draft`. `draft` propaga; `voided`/`cancelled`
 *   se ignoran (filtrados en la propia consulta).
 */
describe('OrdersService — contrato titular (BE-2)', () => {
  const prisma: any = {
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
    orders: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    store_users: { findFirst: jest.fn() },
    // Release-853 paso 10 — gate titular vs factura.
    invoices: { findFirst: jest.fn(), findMany: jest.fn() },
    // findOne: division financiera + modo cocina (kitchen_mode).
    order_financial_accounts: { findMany: jest.fn() },
    store_settings: { findFirst: jest.fn() },
    accounts_receivable: { findFirst: jest.fn() },
    // QUI-1284 — findOne: abonos de Cartera sin `payment_id`.
    ar_payments: { findMany: jest.fn(async () => []) },
    users: { findMany: jest.fn(async () => []) },
    // QUI-1012 — findOne: rastro de entrega de una venta cerrada sin programar.
    withoutScope: () => ({
      order_events: { findMany: async () => [], count: async () => 0 },
      kitchen_ticket_items: { count: async () => 0 },
    }),
  };
  const orderFlow = { forceOrderState: jest.fn(), cancelOrder: jest.fn() };
  const invoicing = { update: jest.fn() };
  const creditBalance = { isFullyReversedByAcceptedNotes: jest.fn() };

  const service = new OrdersService(
    prisma,
    { signUrl: jest.fn(async (u: string) => u) } as any,
    { emit: jest.fn() } as unknown as EventEmitter2,
    {} as any,
    { validateOrThrow: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    orderFlow as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    invoicing as any,
    undefined,
    undefined,
    undefined,
    creditBalance as any,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    // Default: orden sin factura (los casos con factura lo sobrescriben).
    prisma.invoices.findFirst.mockResolvedValue(null);
    prisma.accounts_receivable.findFirst.mockResolvedValue(null);
    prisma.invoices.findMany.mockResolvedValue([]);
    creditBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(false);
    prisma.order_financial_accounts.findMany.mockResolvedValue([]);
    prisma.store_settings.findFirst.mockResolvedValue(null);
  });

  const draftOrder = {
    id: 924,
    store_id: 1,
    order_number: 'D-1',
    state: 'draft',
    customer_id: 12,
    customer_alias: null,
    active_financial_split_id: null,
    subtotal_amount: '1000.00',
    tax_amount: '0.00',
    discount_amount: '0.00',
    tip_amount: '0.00',
    order_items: [],
    payments: [],
    users: { id: 12, first_name: 'Miguel', last_name: 'P' },
  };

  describe('PATCH titular — cualquier estado de la orden', () => {
    it.each([
      'created',
      'draft',
      'pending_payment',
      'processing',
      'pending_delivery',
      'shipped',
      'delivered',
      'finished',
      'cancelled',
      'refunded',
    ])(
      'permite cambio de titular en estado=%s sin factura vigente (200)',
      async (state) => {
        prisma.orders.findFirst.mockResolvedValue({ ...draftOrder, state });
        prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
        prisma.orders.update.mockResolvedValue({
          ...draftOrder,
          state,
          customer_id: 217,
        });
        const result = await service.update(924, { customer_id: 217 } as any);
        expect(result.customer_id).toBe(217);
        expect(prisma.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 924 },
            data: expect.objectContaining({ customer_id: 217 }),
          }),
        );
      },
    );

    it('permite cambio de customer_alias en finished (ya no hay gate de estado)', async () => {
      prisma.orders.findFirst.mockResolvedValue({
        ...draftOrder,
        state: 'finished',
      });
      prisma.orders.update.mockResolvedValue({
        ...draftOrder,
        state: 'finished',
        customer_alias: 'Mesa 5',
      });
      const result = await service.update(924, { customer_alias: 'Mesa 5' } as any);
      expect(result.customer_alias).toBe('Mesa 5');
      expect(prisma.orders.update).toHaveBeenCalled();
    });

    it('permite metadata sin titular en finished (el gate solo cubre titular)', async () => {
      prisma.orders.findFirst.mockResolvedValue({
        ...draftOrder,
        state: 'finished',
      });
      prisma.orders.update.mockResolvedValue({ ...draftOrder, state: 'finished' });
      await service.update(924, { internal_notes: 'nota' } as any);
      expect(prisma.orders.update).toHaveBeenCalled();
    });
  });

  describe('PATCH titular — pertenencia al store', () => {
    it('rechaza customer_id de otra tienda con 403 en draft', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue(null);
      await expect(
        service.update(924, { customer_id: 194 } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_EDIT_CUSTOMER_STORE_MISMATCH_001.code,
      });
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith({
        where: { store_id: 1, user_id: 194 },
        select: { id: true },
      });
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('aplica cambio de titular en draft cuando el cliente es del store (200)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_id: 217 });
      const result = await service.update(924, { customer_id: 217 } as any);
      expect(result.customer_id).toBe(217);
      expect(prisma.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 924 },
          data: expect.objectContaining({ customer_id: 217 }),
        }),
      );
    });
  });

  describe('PATCH titular — gate de cartera abierta', () => {
    it('CxC abierta de la orden → 409 ORD_TITULAR_OPEN_RECEIVABLE_001 y la orden no se toca', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder, state: 'finished' });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.accounts_receivable.findFirst.mockResolvedValue({ id: 55 });
      await expect(
        service.update(924, { customer_id: 217 } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_TITULAR_OPEN_RECEIVABLE_001.code,
      });
      expect(prisma.accounts_receivable.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            source_type: { in: ['credit_sale', 'order'] },
            source_id: 924,
            balance: { gt: 0 },
          }),
        }),
      );
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('cambiar sólo customer_alias no consulta la cartera', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder, state: 'finished' });
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_alias: 'Mesa 5' });
      await service.update(924, { customer_alias: 'Mesa 5' } as any);
      expect(prisma.accounts_receivable.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('PATCH titular — gate de factura electrónica vigente', () => {
    it('sales_invoice sent → 409 ORD_TITULAR_INVOICED_001 (transmitida) y la orden no se toca', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 77, status: 'sent' });
      await expect(
        service.update(924, { customer_id: 217 } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_TITULAR_INVOICED_001.code,
      });
      expect(prisma.invoices.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order_id: 924,
            invoice_type: {
              in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
            },
            status: { notIn: ['voided', 'cancelled'] },
          }),
        }),
      );
      expect(invoicing.update).not.toHaveBeenCalled();
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('sales_invoice accepted → 409 ORD_TITULAR_INVOICED_001 (fijar errorCode)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 78, status: 'accepted' });
      const error: any = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);
      expect(error.errorCode).toBe(ErrorCodes.ORD_TITULAR_INVOICED_001.code);
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('sales_invoice accepted y revertida por completo con NC aceptadas → permite el cambio de titular', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 78, status: 'accepted' });
      creditBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(true);
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_id: 217 });
      const result = await service.update(924, { customer_id: 217 } as any);
      expect(creditBalance.isFullyReversedByAcceptedNotes).toHaveBeenCalledWith(78);
      expect(result.customer_id).toBe(217);
      expect(invoicing.update).not.toHaveBeenCalled();
    });

    it('sales_invoice accepted con NC parcial o no aceptada → sigue 409 ORD_TITULAR_INVOICED_001', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 78, status: 'accepted' });
      creditBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(false);
      const error: any = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);
      expect(error.errorCode).toBe(ErrorCodes.ORD_TITULAR_INVOICED_001.code);
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('solo consulta la reversión para facturas accepted (una sent sigue bloqueando sin consultarla)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 79, status: 'sent' });
      creditBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(true);
      const error: any = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);
      expect(error.errorCode).toBe(ErrorCodes.ORD_TITULAR_INVOICED_001.code);
      expect(creditBalance.isFullyReversedByAcceptedNotes).not.toHaveBeenCalled();
    });

    it('pos_equivalent_document sent → 409 ORD_TITULAR_INVOICED_001', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 81, status: 'sent' });
      await expect(
        service.update(924, { customer_id: 217 } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_TITULAR_INVOICED_001.code,
      });
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it.each(['validated', 'rejected'])(
      'factura %s (no transmitida) → 409 mismo código, mensaje "en proceso" (InvoicingService no acepta customer_id fuera de draft)',
      async (status) => {
        prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
        prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
        prisma.invoices.findFirst.mockResolvedValue({ id: 82, status });
        const error: any = await service
          .update(924, { customer_id: 217 } as any)
          .catch((e: unknown) => e);
        expect(error.errorCode).toBe(ErrorCodes.ORD_TITULAR_INVOICED_001.code);
        expect(String(error.getResponse()?.message || '')).toMatch(
          /en proceso/i,
        );
        expect(invoicing.update).not.toHaveBeenCalled();
        expect(prisma.orders.update).not.toHaveBeenCalled();
      },
    );

    it('factura voided → OK (la propia consulta la excluye, no bloquea ni propaga)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      // El filtro `status: { notIn: ['voided','cancelled'] }` de
      // `findActiveTitularInvoice` excluye la factura anulada: la consulta
      // real nunca la devolvería, así que el mock refleja ese resultado.
      prisma.invoices.findFirst.mockResolvedValue(null);
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_id: 217 });
      const result = await service.update(924, { customer_id: 217 } as any);
      expect(result.customer_id).toBe(217);
      expect(invoicing.update).not.toHaveBeenCalled();
      expect(prisma.orders.update).toHaveBeenCalled();
    });

    it('factura draft → aplica a la orden y propaga con InvoicingService.update', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 79, status: 'draft' });
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_id: 217 });
      const result = await service.update(924, { customer_id: 217 } as any);
      expect(result.customer_id).toBe(217);
      expect(invoicing.update).toHaveBeenCalledWith(79, { customer_id: 217 });
      expect(prisma.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 924 },
          data: expect.objectContaining({ customer_id: 217 }),
        }),
      );
    });

    it('si la propagación falla, la orden no se cambia', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({ id: 79, status: 'draft' });
      invoicing.update.mockRejectedValueOnce(new Error('draft roto'));
      await expect(
        service.update(924, { customer_id: 217 } as any),
      ).rejects.toThrow('draft roto');
      expect(prisma.orders.update).not.toHaveBeenCalled();
    });

    it('sin factura → igual que antes (no propaga, aplica directo)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.orders.update.mockResolvedValue({ ...draftOrder, customer_id: 217 });
      const result = await service.update(924, { customer_id: 217 } as any);
      expect(result.customer_id).toBe(217);
      expect(invoicing.update).not.toHaveBeenCalled();
      expect(prisma.orders.update).toHaveBeenCalled();
    });

    it('cambio solo de alias no consulta la guarda (findOne lee las facturas una sola vez)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.orders.update.mockResolvedValue({
        ...draftOrder,
        customer_alias: 'Mesa 5',
      });
      await service.update(924, { customer_alias: 'Mesa 5' } as any);
      // La guarda usa `findFirst`; findOne() resuelve todo con una lectura.
      expect(prisma.invoices.findFirst).not.toHaveBeenCalled();
      expect(prisma.invoices.findMany).toHaveBeenCalledTimes(1);
      expect(invoicing.update).not.toHaveBeenCalled();
      expect(prisma.orders.update).toHaveBeenCalled();
    });
  });

  describe('PATCH titular — compensación (release-854 paso 1)', () => {
    it('si orders.update falla tras propagar, revierte el borrador al customer_id previo y relanza el error original', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({
        id: 79,
        status: 'draft',
        customer_id: 12,
      });
      const original = new Error('boom de BD');
      prisma.orders.update.mockRejectedValueOnce(original);

      const caught = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);

      expect(caught).toBe(original);
      expect(invoicing.update).toHaveBeenCalledTimes(2);
      expect(invoicing.update).toHaveBeenNthCalledWith(1, 79, {
        customer_id: 217,
      });
      expect(invoicing.update).toHaveBeenNthCalledWith(2, 79, {
        customer_id: 12,
      });
    });

    it('si la reversión también falla, registra order_id e invoice_id y relanza el error original', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      prisma.invoices.findFirst.mockResolvedValue({
        id: 79,
        status: 'draft',
        customer_id: 12,
      });
      const original = new Error('boom de BD');
      prisma.orders.update.mockRejectedValueOnce(original);
      // 1.ª llamada (propagación) OK, 2.ª (reversión) falla.
      invoicing.update
        .mockResolvedValueOnce(undefined as any)
        .mockRejectedValueOnce(new Error('reversión rota'));
      const loggerError = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      const caught = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);

      try {
        expect(caught).toBe(original);
        expect(invoicing.update).toHaveBeenCalledTimes(2);
        expect(loggerError).toHaveBeenCalledTimes(1);
        expect(String(loggerError.mock.calls[0][0])).toContain('order_id=924');
        expect(String(loggerError.mock.calls[0][0])).toContain('invoice_id=79');
      } finally {
        loggerError.mockRestore();
      }
    });

    it('sin propagación (sin factura) el fallo de orders.update no toca facturación', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.store_users.findFirst.mockResolvedValue({ id: 7 });
      const original = new Error('boom de BD');
      prisma.orders.update.mockRejectedValueOnce(original);

      const caught = await service
        .update(924, { customer_id: 217 } as any)
        .catch((e: unknown) => e);

      expect(caught).toBe(original);
      expect(invoicing.update).not.toHaveBeenCalled();
    });
  });

  describe('findOne — active_sales_invoice (release-854 paso 2)', () => {
    const invoice = (over: Record<string, unknown>) => ({
      invoice_type: 'sales_invoice',
      status: 'accepted',
      customer_id: 12,
      financial_account_id: null,
      ...over,
    });
    it('NC como última factura + sales_invoice aceptada → active_sales_invoice.status === accepted', async () => {
      prisma.orders.findFirst.mockResolvedValue({
        ...draftOrder,
        invoices: [{ id: 90, invoice_type: 'credit_note', status: 'accepted' }],
      });
      prisma.invoices.findMany.mockResolvedValue([
        invoice({ id: 90, invoice_type: 'credit_note' }),
        invoice({ id: 77 }),
      ]);

      const result = await service.findOne(924);

      expect(result.active_sales_invoice).toEqual({
        id: 77,
        status: 'accepted',
        fully_reversed: false,
      });
      // QUI-1396: una sola lectura, con todas las facturas vigentes de la orden.
      expect(prisma.invoices.findFirst).not.toHaveBeenCalled();
      expect(prisma.invoices.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.invoices.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { order_id: 924, status: { notIn: ['voided', 'cancelled'] } },
          orderBy: { id: 'desc' },
        }),
      );
    });

    it.each(['export_invoice', 'pos_equivalent_document'])(
      '%s vigente cuenta como titular; la más reciente gana',
      async (invoice_type) => {
        prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
        prisma.invoices.findMany.mockResolvedValue([
          invoice({ id: 80, invoice_type, status: 'sent' }),
          invoice({ id: 77 }),
        ]);
        const result = await service.findOne(924);
        expect(result.active_sales_invoice).toMatchObject({ id: 80, status: 'sent' });
      },
    );

    it('la factura de una cuenta dividida no es el titular', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.invoices.findMany.mockResolvedValue([
        invoice({ id: 81, financial_account_id: 5 }),
      ]);
      const result = await service.findOne(924);
      expect(result.active_sales_invoice).toBeNull();
      expect(result.account_invoices).toHaveLength(1);
    });

    it('factura accepted revertida por completo → fully_reversed true (la fila se conserva)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      prisma.invoices.findMany.mockResolvedValue([
        invoice({ id: 90, invoice_type: 'credit_note' }),
        invoice({ id: 77 }),
      ]);
      creditBalance.isFullyReversedByAcceptedNotes.mockResolvedValue(true);
      const result = await service.findOne(924);
      expect(result.active_sales_invoice).toEqual({
        id: 77,
        status: 'accepted',
        fully_reversed: true,
      });
    });

    it('sin factura vigente → active_sales_invoice es null', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });

      const result = await service.findOne(924);

      expect(result.active_sales_invoice).toBeNull();
    });
  });

  describe('findAll — búsqueda y proyección de titular', () => {
    it('el OR de búsqueda incluye legal_name y phone case-insensitive', async () => {
      prisma.orders.findMany.mockResolvedValue([]);
      prisma.orders.count.mockResolvedValue(0);
      await service.findAll({ search: 'Cascada', page: 1, limit: 10 } as any);
      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([
          {
            users: {
              OR: ['first_name', 'last_name', 'email', 'legal_name', 'phone'].map((field) => ({
                [field]: { contains: 'Cascada', mode: 'insensitive' },
              })),
            },
          },
        ]),
      );
    });

    it('proyecta users con identidad fiscal en el listado', async () => {
      prisma.orders.findMany.mockResolvedValue([]);
      prisma.orders.count.mockResolvedValue(0);
      await service.findAll({ page: 1, limit: 10 } as any);
      const include = prisma.orders.findMany.mock.calls[0][0].include;
      expect(include.users.select).toEqual(
        expect.objectContaining({
          legal_name: true,
          document_type: true,
          document_number: true,
          person_type: true,
        }),
      );
    });

    it('el detalle no pide la configuración de la pasarela (QUI-1405)', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      await service.findOne(924);
      const { payments } = prisma.orders.findFirst.mock.calls[0][0].include;
      expect(payments.include.store_payment_method.omit).toEqual({ custom_config: true });
    });

    it('proyecta users con identidad fiscal en el detalle', async () => {
      prisma.orders.findFirst.mockResolvedValue({ ...draftOrder });
      await service.findOne(924);
      const include = prisma.orders.findFirst.mock.calls[0][0].include;
      expect(include.users.select).toEqual(
        expect.objectContaining({
          legal_name: true,
          document_type: true,
          document_number: true,
          person_type: true,
          phone: true,
        }),
      );
    });
  });
});
