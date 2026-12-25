import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { ReturnReplacementService } from '../../dispatch-notes/return-replacement.service';
import { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNumberGenerator } from '../../dispatch-notes/utils/dispatch-number-generator';
import { CreditNoteBalanceService } from '../../invoicing/credit-notes/credit-note-balance.service';
import { CreditNotesService } from '../../invoicing/credit-notes/credit-notes.service';
import { InvoiceCalculatorService } from '../../invoicing/services/invoice-calculator.service';
import { ReturnCreditNoteAcceptedListener } from '../../orders/order-flow/listeners/return-credit-note-accepted.listener';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { RefundCalculationService } from '../../orders/order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../../orders/order-flow/services/refund-flow.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { UndeliveredReturnsService } from './undelivered-returns.service';
import { applyOrderEffect } from '../../orders/shared/returned-money.util';
import { addReturnedChargeToBalance } from '../../payments/utils/order-balance-sync.util';

/**
 * QUI-1383 — como encargado de despacho, quiero resolver una sola vez lo que no
 * se entregó de una orden facturada, aunque dos personas lo toquen a la vez.
 *
 * Corren de verdad la lectura de la ruta y la factura, los bloqueos, la
 * reposición y la deuda. La nota se guarda como la deja facturación: numerarla y
 * enviarla a la DIAN tiene sus propias pruebas y aquí nada sale.
 */
describeDestructiveE2E('Entregas parciales facturadas contra Postgres real (QUI-1383)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let entityId: number;
  let userId: number;
  let customerId: number;
  let sequence = 0;

  const orderFlow: OrderFlowService = Object.assign(Object.create(OrderFlowService.prototype), {
    prisma,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    orderHistoryService: new OrderHistoryService(prisma),
    hasPendingKitchenItems: async () => false,
    updateOrderState: jest.fn(async () => undefined),
  });
  let numbered = 0;
  const creditNotes = new CreditNotesService(
    prisma,
    {
      generateNextNumber: async () => ({
        invoice_number: `NC-F-${run}-${++numbered}`,
        resolution_id: null,
      }),
    } as never,
    { emit: jest.fn() } as never,
    { findFiscalAccountingEntityId: async () => entityId } as never,
    { assertAreaActive: async () => undefined } as never,
    {} as never,
    new InvoiceCalculatorService(),
    new CreditNoteBalanceService(prisma),
  );
  const replacements = new ReturnReplacementService(
    prisma,
    new DispatchNumberGenerator(prisma),
    {} as never,
    new CreditNoteBalanceService(prisma),
  );
  const refundMath = new RefundCalculationService(prisma);
  const refundFlow: RefundFlowService = Object.assign(Object.create(RefundFlowService.prototype), {
    prisma,
    calculationService: refundMath,
  });
  const noteFlow = new DispatchNoteFlowService(
    prisma,
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const service = new UndeliveredReturnsService(prisma, creditNotes, replacements, orderFlow);
  const listener = new ReturnCreditNoteAcceptedListener(orderFlow, {
    runInStoreContext: (_id: number, fn: () => Promise<unknown>) => fn(),
  } as never);

  interface Sale {
    storeId: number;
    orderId: number;
    routeId: number;
    returnId: number;
    invoiceId: number;
    invoiceItemId: number;
    productId: number;
  }

  const asStaff = <T>(sale: Pick<Sale, 'storeId'>, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: sale.storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** 5 facturadas a $119 con IVA; volvieron 2 (o `returned`) y las demás se entregaron. */
  async function sale(
    options: { paid?: number; credit?: boolean; invoiced?: boolean; returned?: number } = {},
  ): Promise<Sale> {
    sequence += 1;
    const tag = `${run}-${sequence}`;
    const paid = options.paid ?? (options.credit ? 0 : 595);
    const store = await db.stores.create({
      data: { name: `Nota ${tag}`, slug: `nota-${tag}`, organization_id: organizationId },
    });
    const product = await db.products.create({
      data: { store_id: store.id, name: 'Café', slug: `cafe-${tag}`, base_price: 100 },
    });
    const order = await db.orders.create({
      data: {
        store_id: store.id,
        order_number: `OV-${tag}`,
        customer_id: customerId,
        state: 'delivered',
        subtotal_amount: 500,
        tax_amount: 95,
        grand_total: 595,
        total_paid: paid,
        remaining_balance: 595 - paid,
        ...(options.credit ? { payment_form: '2', credit_type: 'installments' } : {}),
        order_items: {
          create: [
            {
              product_id: product.id,
              product_name: 'Café',
              quantity: 5,
              unit_price: 100,
              total_price: 500,
              order_item_taxes: {
                create: [{ tax_name: 'IVA 19%', tax_type: 'iva', tax_rate: 0.19, tax_amount: 95 }],
              },
            },
          ],
        },
        ...(options.credit
          ? {
              order_installments: {
                create: [
                  { n: 1, amount: 395 },
                  { n: 2, amount: 200 },
                ].map(({ n, amount }) => ({
                  installment_number: n,
                  amount,
                  capital_amount: amount,
                  remaining_balance: amount,
                  due_date: new Date(`2027-0${n}-15`),
                })),
              },
            }
          : {}),
      },
      include: { order_items: true },
    });
    if (paid > 0) {
      await db.payments.create({
        data: { order_id: order.id, amount: paid, currency: 'COP', state: 'succeeded' },
      });
    }
    if (options.credit) {
      await db.accounts_receivable.create({
        data: {
          store_id: store.id,
          organization_id: organizationId,
          customer_id: customerId,
          source_type: 'credit_sale',
          source_id: order.id,
          original_amount: 595,
          balance: 595,
          issue_date: new Date('2026-12-01'),
          due_date: new Date('2027-01-15'),
        },
      });
    }
    const line = {
      product_id: product.id,
      ordered_quantity: 5,
      unit_price: 100,
      sales_order_item_id: order.order_items[0].id,
    };
    const note = await db.dispatch_notes.create({
      data: {
        store_id: store.id,
        dispatch_number: `RM-${tag}`,
        status: 'delivered',
        customer_id: customerId,
        customer_name: 'Cliente',
        order_id: order.id,
        dispatch_note_items: { create: [{ ...line, dispatched_quantity: 5, total_price: 500 }] },
      },
    });
    const ret = await db.dispatch_notes.create({
      data: {
        store_id: store.id,
        dispatch_number: `DV-${tag}`,
        status: 'received',
        direction: 'inbound',
        subtype: 'customer_return',
        customer_id: customerId,
        customer_name: 'Cliente',
        related_dispatch_id: note.id,
        dispatch_note_items: {
          create: [
            {
              ...line,
              dispatched_quantity: options.returned ?? 2,
              total_price: 100 * (options.returned ?? 2),
            },
          ],
        },
      },
    });
    const route = await db.dispatch_routes.create({
      data: {
        store_id: store.id,
        route_number: `PLN-${tag}`,
        status: 'closed',
        planned_date: new Date('2026-12-24'),
        driver_user_id: userId,
      },
    });
    await db.dispatch_route_stops.create({
      data: {
        route_id: route.id,
        dispatch_note_id: note.id,
        stop_sequence: 1,
        status: 'partial',
        result: 'partial',
        partial_collection_mode: 'full',
        return_dispatch_note_id: ret.id,
        settled_at: new Date(),
      },
    });
    let invoiceId = 0;
    let invoiceItemId = 0;
    if (options.invoiced !== false) {
      const invoice = await db.invoices.create({
        data: {
          organization_id: organizationId,
          store_id: store.id,
          accounting_entity_id: entityId,
          order_id: order.id,
          invoice_number: `FE-${tag}`,
          invoice_type: 'sales_invoice',
          fiscal_document_type: 'sales_invoice',
          status: 'accepted',
          issue_date: new Date('2026-12-20'),
          created_at: new Date('2026-12-20'),
          subtotal_amount: 500,
          tax_amount: 95,
          total_amount: 595,
          invoice_items: {
            create: [
              {
                product_id: product.id,
                description: 'Café',
                quantity: 5,
                unit_price: 100,
                tax_amount: 95,
                total_amount: 595,
                unit_code: 'NIU',
              },
            ],
          },
        },
        include: { invoice_items: true },
      });
      invoiceId = invoice.id;
      invoiceItemId = invoice.invoice_items[0].id;
      await db.invoice_taxes.create({
        data: {
          invoice_id: invoice.id,
          invoice_item_id: invoiceItemId,
          tax_name: 'IVA 19%',
          tax_type: 'iva',
          tax_rate: 19,
          taxable_amount: 500,
          tax_amount: 95,
        },
      });
    }
    return {
      storeId: store.id,
      orderId: order.id,
      routeId: route.id,
      returnId: ret.id,
      invoiceId,
      invoiceItemId,
      productId: product.id,
    };
  }

  /** Lo que hace `createNote`: bloquear, guardar la nota y ligarla, en una transacción. */
  const createNote = (s: Sale, status: 'draft' | 'accepted' = 'draft') =>
    asStaff(s, () =>
      db.$transaction(async (tx) => {
        sequence += 1;
        await tx.$queryRaw`SELECT id FROM dispatch_notes WHERE id = ${s.returnId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${s.orderId} FOR UPDATE`;
        const steps = creditNotes as unknown as Record<
          'assertReturnStillOpen' | 'linkUndeliveredReturn',
          (...args: unknown[]) => Promise<void>
        >;
        await steps.assertReturnStillOpen(tx, s.returnId, s.storeId, s.invoiceId, [
          { source_invoice_item_id: s.invoiceItemId, quantity: 2, unit_price: 100 },
        ]);
        const note = await tx.invoices.create({
          data: {
            organization_id: organizationId,
            store_id: s.storeId,
            accounting_entity_id: entityId,
            order_id: s.orderId,
            related_invoice_id: s.invoiceId,
            invoice_number: `NC-${run}-${sequence}`,
            invoice_type: 'credit_note',
            fiscal_document_type: 'credit_note',
            status,
            issue_date: new Date(),
            subtotal_amount: 200,
            tax_amount: 38,
            total_amount: 238,
            invoice_items: {
              create: [
                {
                  source_invoice_item_id: s.invoiceItemId,
                  product_id: s.productId,
                  description: 'Café',
                  quantity: 2,
                  unit_price: 100,
                  tax_amount: 38,
                  total_amount: 238,
                  unit_code: 'NIU',
                },
              ],
            },
          },
        });
        await steps.linkUndeliveredReturn(tx, s.returnId, note.id, userId);
        return note;
      }),
    );
  /** Nota por 2 hecha por otro camino: desde la factura o la de un reembolso. */
  const otherNote = async (s: Sale, refund_id: number | null = null) => {
    sequence += 1;
    return db.invoices.create({
      data: {
        organization_id: organizationId,
        store_id: s.storeId,
        accounting_entity_id: entityId,
        order_id: s.orderId,
        related_invoice_id: s.invoiceId,
        refund_id,
        invoice_number: `NC-${run}-${sequence}`,
        invoice_type: 'credit_note',
        fiscal_document_type: 'credit_note',
        status: 'draft',
        issue_date: new Date(),
        subtotal_amount: 200,
        tax_amount: 38,
        total_amount: 238,
        invoice_items: {
          create: [
            {
              source_invoice_item_id: s.invoiceItemId,
              product_id: s.productId,
              description: 'Café',
              quantity: 2,
              unit_price: 100,
              tax_amount: 38,
              total_amount: 238,
              unit_code: 'NIU',
            },
          ],
        },
      },
    });
  };
  const refundTwo = (s: Sale) => refundUnits(s, 2);
  const refundUnits = async (
    s: Sale,
    quantity: number,
    amount = quantity * 119,
    state: 'completed' | 'processing' = 'completed',
  ) => {
    const item = await db.order_items.findFirstOrThrow({ where: { order_id: s.orderId } });
    return db.refunds.create({
      data: {
        order_id: s.orderId,
        amount,
        state,
        refund_items: { create: [{ order_item_id: item.id, quantity, refund_amount: amount }] },
      },
      include: { refund_items: true },
    });
  };
  /** Lo que el formulario de reembolso ofrece por esas unidades. */
  const quote = async (
    s: Sale,
    quantity: number,
    answer: { route_returned_quantity?: number; is_route_answer_pending?: boolean } = {},
  ) => {
    const { route_returned_quantity, is_route_answer_pending } = answer;
    const item = await db.order_items.findFirstOrThrow({ where: { order_id: s.orderId } });
    return asStaff(s, () =>
      refundMath.calculate({
        order_id: s.orderId,
        items: [
          { order_item_id: item.id, quantity, route_returned_quantity, inventory_action: 'no_return' },
        ],
        is_route_answer_pending,
        include_shipping: false,
        include_pending_states: true,
      }),
    );
  };
  /** Abono desde Cuentas por cobrar: no deja fila en `payments`. */
  const abono = async (s: Sale, amount: number) => {
    const ar = await db.accounts_receivable.findFirstOrThrow({ where: { source_id: s.orderId } });
    await db.ar_payments.create({
      data: { accounts_receivable_id: ar.id, amount, payment_date: new Date() },
    });
    await db.accounts_receivable.update({
      where: { id: ar.id },
      data: { paid_amount: amount, balance: 595 - amount },
    });
    await db.orders.update({
      where: { id: s.orderId },
      data: { total_paid: amount, remaining_balance: 595 - amount },
    });
  };
  const accept = async (s: Sale, noteId: number) => {
    await db.invoices.update({ where: { id: noteId }, data: { status: 'accepted' } });
    await asStaff(s, () =>
      listener.handle({ invoice_id: noteId, invoice_type: 'credit_note', store_id: s.storeId }),
    );
  };
  const list = (s: Sale) => asStaff(s, () => service.list({ order_id: s.orderId }));
  const debt = async (s: Sale) => {
    const [order, ar, installments] = await Promise.all([
      db.orders.findUniqueOrThrow({ where: { id: s.orderId } }),
      db.accounts_receivable.findFirstOrThrow({ where: { source_id: s.orderId } }),
      db.order_installments.findMany({
        where: { order_id: s.orderId },
        orderBy: { installment_number: 'asc' },
      }),
    ]);
    return {
      order: Number(order.remaining_balance),
      receivable: Number(ar.balance),
      installments: installments.map((row) => Number(row.remaining_balance)),
    };
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Notas ${run}`,
        slug: `notas-${run}`,
        email: `notas-${run}@example.com`,
        tax_id: `NT${run}`,
        state: 'active',
      },
    });
    organizationId = org.id;
    entityId = (
      await db.accounting_entities.create({
        data: {
          organization_id: org.id,
          name: `Entidad ${run}`,
          legal_name: `Entidad ${run}`,
          tax_id: `NT${run}`,
          scope: 'ORGANIZATION',
          fiscal_scope: 'ORGANIZATION',
        },
      })
    ).id;
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${name}-${run}`,
          email: `${name}-${run}@example.com`,
          password: 'x',
          first_name: name,
          last_name: 'Prueba',
          organization_id: org.id,
        },
      });
    userId = (await person('despacho')).id;
    customerId = (await person('cliente')).id;
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
  });

  it('propone la nota por 2 con su impuesto y lo que hay que devolver', async () => {
    const s = await sale();
    const [row, ...rest] = await list(s);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      status: 'pending',
      items: [{ product_name: 'Café', quantity: 2 }],
      tax_amount: 38,
      total_amount: 238,
      refund_due: 238,
      debt_reduction: 0,
      can_credit: true,
      can_replace: true,
    });
    const byRoute = await asStaff(s, () => service.list({ route_id: s.routeId }));
    expect(byRoute.map((view) => view.id)).toEqual([s.returnId]);
  });

  it('una orden sin factura no pregunta nada', async () => {
    expect(await list(await sale({ invoiced: false }))).toEqual([]);
  });

  it('una nota vieja sin líneas no tumba la lista: solo no propone otra', async () => {
    const s = await sale();
    await db.invoices.create({
      data: {
        organization_id: organizationId,
        store_id: s.storeId,
        accounting_entity_id: entityId,
        related_invoice_id: s.invoiceId,
        invoice_number: `NC-V-${run}`,
        invoice_type: 'credit_note',
        fiscal_document_type: 'credit_note',
        status: 'accepted',
        issue_date: new Date(),
        total_amount: 119,
      },
    });
    expect((await list(s))[0]).toMatchObject({
      status: 'pending',
      can_credit: false,
      can_replace: true,
      total_amount: null,
    });
  });

  it('otra tienda no ve ni decide la devolución', async () => {
    const [mine, other] = [await sale(), await sale()];
    expect(await asStaff(other, () => service.list({ order_id: mine.orderId }))).toEqual([]);
    await expect(
      asStaff(other, () => service.decide(mine.returnId, 'replacement')),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_001' });
  });

  it('dos equipos a la vez dejan una sola nota', async () => {
    const s = await sale();
    const results = await Promise.allSettled([createNote(s), createNote(s)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await db.invoices.count({ where: { related_invoice_id: s.invoiceId, invoice_type: 'credit_note' } }),
    ).toBe(1);
    expect((await list(s))[0]).toMatchObject({ status: 'note_open', can_replace: false });
  });

  it('nota y reposición a la vez: gana una sola', async () => {
    const s = await sale();
    const results = await Promise.allSettled([
      createNote(s),
      asStaff(s, () => replacements.create(s.returnId, 'original_order')),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('dos toques en «Enviar reposición» dejan una, a $0', async () => {
    const s = await sale();
    await asStaff(s, () => service.decide(s.returnId, 'replacement'));
    expect((await list(s))[0].status).toBe('replacement_pending');
    const results = await Promise.allSettled(
      [1, 2].map(() => asStaff(s, () => replacements.create(s.returnId, 'original_order'))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const sent = await db.dispatch_notes.findMany({ where: { related_dispatch_id: s.returnId } });
    expect(sent.map((note) => Number(note.grand_total))).toEqual([0]);
    expect((await list(s))[0].status).toBe('replacement_open');
    // Entregada la reposición no queda nada por resolver, ni se puede acreditar.
    await db.dispatch_notes.update({ where: { id: sent[0].id }, data: { status: 'delivered' } });
    expect(await list(s)).toEqual([]);
    await expect(createNote(s)).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_002' });
  });

  it('la orden de devolución se convierte en nota y descuenta una vez', async () => {
    const s = await sale({ credit: true });
    await asStaff(s, () => service.decide(s.returnId, 'replacement'));
    expect(await debt(s)).toEqual({ order: 595, receivable: 595, installments: [395, 200] });

    const note = await createNote(s);
    expect((await debt(s)).order).toBe(595);
    await accept(s, note.id);
    await accept(s, note.id);
    // Baja desde la última cuota: 200 de la segunda y 38 de la primera.
    expect(await debt(s)).toEqual({ order: 357, receivable: 357, installments: [357, 0] });
    expect(
      await db.order_events.count({
        where: { order_id: s.orderId, event_type: 'balance_adjusted' },
      }),
    ).toBe(1);
    expect(await list(s)).toEqual([]);
  });

  it('dos avisos de aceptación a la vez bajan la deuda una vez', async () => {
    const s = await sale({ credit: true });
    const note = await createNote(s, 'accepted');
    await Promise.all([accept(s, note.id), accept(s, note.id)]);
    expect((await debt(s)).order).toBe(357);
  });

  it('si el aviso se perdió, la lista corrige la deuda', async () => {
    const s = await sale({ credit: true });
    await createNote(s, 'accepted');
    expect(await list(s)).toEqual([]);
    expect((await debt(s)).order).toBe(357);
  });

  it('pagada: con la nota aceptada queda a la vista lo que falta devolver', async () => {
    const s = await sale();
    const note = await createNote(s);
    await accept(s, note.id);
    expect((await list(s))[0]).toMatchObject({ status: 'refund_due', refund_due: 238 });
    const item = await db.order_items.findFirstOrThrow({ where: { order_id: s.orderId } });
    await db.refunds.create({
      data: {
        order_id: s.orderId,
        amount: 238,
        state: 'completed',
        refund_items: { create: [{ order_item_id: item.id, quantity: 2, refund_amount: 238 }] },
      },
    });
    expect(await list(s)).toEqual([]);
  });

  it.each(['manual', 'de un reembolso'])(
    'una nota %s en borrador ya lleva esas unidades: no se hace otra',
    async (kind) => {
      const s = await sale();
      const refund = kind === 'manual' ? null : await refundTwo(s);
      const other = await otherNote(s, refund?.id);
      expect((await list(s))[0]).toMatchObject({
        status: 'note_open',
        credit_note: { id: other.id, status: 'draft' },
        can_credit: false,
        can_replace: false,
        refund_due: refund ? 0 : 238,
      });
      await expect(createNote(s)).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_001' });
      // Borrada, vuelve a quedar por decidir.
      await db.invoices.delete({ where: { id: other.id } });
      expect((await list(s))[0]).toMatchObject({ status: 'pending', can_credit: true });
    },
  );

  it('la nota del reembolso guardada mientras se prepara la de la entrega gana', async () => {
    const s = await sale();
    const refund = await refundTwo(s);
    let saved!: () => void;
    const locked = new Promise<void>((resolve) => (saved = resolve));
    const guided = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${s.orderId} FOR UPDATE`;
      saved();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.invoices.create({
        data: {
          organization_id: organizationId,
          store_id: s.storeId,
          accounting_entity_id: entityId,
          order_id: s.orderId,
          related_invoice_id: s.invoiceId,
          refund_id: refund.id,
          invoice_number: `NC-R-${run}`,
          invoice_type: 'credit_note',
          fiscal_document_type: 'credit_note',
          status: 'draft',
          issue_date: new Date(),
          total_amount: 238,
          invoice_items: {
            create: [
              {
                source_invoice_item_id: s.invoiceItemId,
                description: 'Café',
                quantity: 2,
                unit_price: 100,
                total_amount: 238,
              },
            ],
          },
        },
      });
    });
    await locked;
    await expect(createNote(s)).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_001' });
    await guided;
    expect(
      await db.invoices.count({ where: { related_invoice_id: s.invoiceId, invoice_type: 'credit_note' } }),
    ).toBe(1);
  });

  it('con la nota de la entrega en borrador no se hace la del reembolso', async () => {
    const s = await sale();
    await createNote(s);
    const refund = await refundTwo(s);
    const check = creditNotes as unknown as {
      assertRefundWithoutNote: (client: unknown, refund: unknown) => Promise<void>;
    };
    await expect(
      asStaff(s, () => check.assertRefundWithoutNote(db, refund)),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_003' });
  });

  it('con una nota manual en borrador tampoco se repite la del reembolso', async () => {
    const check = creditNotes as unknown as {
      assertRefundWithoutNote: (client: unknown, refund: unknown) => Promise<void>;
    };
    const assertFree = (s: Sale, refund: unknown) =>
      asStaff(s, () => check.assertRefundWithoutNote(db, refund));
    const s = await sale();
    await fromInvoice(s, 3);
    await expect(assertFree(s, await refundTwo(s))).rejects.toMatchObject({
      errorCode: 'INVOICING_RETURN_NOTE_003',
    });
    // La nota lleva una de las dos: la otra sí queda por corregir.
    const half = await sale();
    await fromInvoice(half, 1);
    await expect(assertFree(half, await refundTwo(half))).rejects.toMatchObject({
      errorCode: 'INVOICING_RETURN_NOTE_004',
    });
    // Un reembolso anterior, que la nota dejó por fuera, no gasta sus unidades.
    const apart = await sale();
    const first = await refundUnits(apart, 1);
    await fromInvoice(apart, 1, { refund_answers: [{ refund_id: first.id, is_included: false }] });
    await expect(assertFree(apart, first)).resolves.toBeUndefined();
    await expect(assertFree(apart, await refundUnits(apart, 1))).rejects.toMatchObject({
      errorCode: 'INVOICING_RETURN_NOTE_003',
    });
  });

  /** El cuerpo que manda Facturación al hacer la nota parcial desde la factura. */
  const fromInvoice = (s: Sale, quantity = 2, over: Record<string, unknown> = {}) =>
    asStaff(s, () =>
      creditNotes.createCreditNote({
        related_invoice_id: s.invoiceId,
        note_concept_code: '1',
        reason: 'No se entregaron 2',
        items: [
          {
            source_invoice_item_id: s.invoiceItemId,
            quantity,
            unit_price: 100,
            unit_code: 'NIU',
          },
        ],
        ...over,
      }),
    );
  const fromDelivery = (s: Sale, over: Record<string, unknown> = {}) =>
    asStaff(s, () =>
      creditNotes.createCreditNote({
        related_invoice_id: s.invoiceId,
        return_dispatch_note_id: s.returnId,
        ...over,
      }),
    );
  /** Otra entrega parcial de la misma orden. */
  const secondReturn = async (s: Sale, quantity = 1): Promise<number> => {
    sequence += 1;
    const tag = `${run}-B${sequence}`;
    const first = await db.dispatch_notes.findUniqueOrThrow({
      where: { id: s.returnId },
      include: { dispatch_note_items: true },
    });
    const line = {
      product_id: s.productId,
      ordered_quantity: quantity,
      dispatched_quantity: quantity,
      unit_price: 100,
      total_price: 100 * quantity,
      sales_order_item_id: first.dispatch_note_items[0].sales_order_item_id,
    };
    const base = { store_id: s.storeId, customer_id: customerId, customer_name: 'Cliente' };
    const note = await db.dispatch_notes.create({
      data: {
        ...base,
        dispatch_number: `RM-${tag}`,
        status: 'delivered',
        order_id: s.orderId,
        dispatch_note_items: { create: [line] },
      },
    });
    const ret = await db.dispatch_notes.create({
      data: {
        ...base,
        dispatch_number: `DV-${tag}`,
        status: 'received',
        direction: 'inbound',
        subtype: 'customer_return',
        related_dispatch_id: note.id,
        dispatch_note_items: { create: [line] },
      },
    });
    await db.dispatch_route_stops.create({
      data: {
        route_id: s.routeId,
        dispatch_note_id: note.id,
        stop_sequence: 2,
        status: 'partial',
        result: 'partial',
        partial_collection_mode: 'full',
        return_dispatch_note_id: ret.id,
        settled_at: new Date(),
      },
    });
    return ret.id;
  };

  it('hecha desde la factura por lo que volvió: también baja la deuda, una vez', async () => {
    const s = await sale({ credit: true });
    const note = await fromInvoice(s);
    expect(Number(note.total_amount)).toBe(238);
    expect((await list(s))[0]).toMatchObject({ status: 'note_open', credit_note: { id: note.id } });
    await accept(s, note.id);
    await accept(s, note.id);
    expect(await debt(s)).toEqual({ order: 357, receivable: 357, installments: [357, 0] });
    expect(await list(s)).toEqual([]);
  });

  it('una persona desde la factura y otra desde la entrega: queda una sola nota', async () => {
    const s = await sale();
    const results = await Promise.allSettled([
      fromInvoice(s),
      asStaff(s, () =>
        creditNotes.createCreditNote({
          related_invoice_id: s.invoiceId,
          return_dispatch_note_id: s.returnId,
        }),
      ),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.flatMap((result) => (result.status === 'rejected' ? result.reason.errorCode : [])),
    ).toEqual(['INVOICING_RETURN_NOTE_001']);
  });

  it('a crédito pagada desde Cuentas por cobrar: se ve lo que hay que devolver', async () => {
    const s = await sale({ credit: true });
    await abono(s, 595);
    expect((await list(s))[0]).toMatchObject({ refund_due: 238, debt_reduction: 0 });
    await accept(s, (await createNote(s)).id);
    expect((await list(s))[0]).toMatchObject({ status: 'refund_due', refund_due: 238 });
    await refundTwo(s);
    expect(await list(s)).toEqual([]);
  });

  it('a crédito con abono parcial: baja la deuda y se devuelve el resto', async () => {
    const s = await sale({ credit: true });
    await abono(s, 400);
    expect((await list(s))[0]).toMatchObject({ refund_due: 43, debt_reduction: 195 });
    await accept(s, (await createNote(s)).id);
    expect((await list(s))[0]).toMatchObject({ status: 'refund_due', refund_due: 43 });
  });

  it('el reembolso ofrece justo lo que falta devolver y deja el caso resuelto', async () => {
    const s = await sale({ credit: true });
    await abono(s, 400);
    expect((await quote(s, 2)).total_refund).toBe(238);
    await accept(s, (await createNote(s)).id);
    const offered = await quote(s, 2);
    expect(offered).toMatchObject({ total_refund: 43, cash_refund: 43, debt_covered: 195 });
    expect(offered.subtotal_refund + offered.tax_refund).toBeCloseTo(43, 2);
    // Una entregada que también devuelve sí vale completa.
    expect((await quote(s, 3)).total_refund).toBe(162);
    await refundUnits(s, 2, 43);
    expect(await list(s)).toEqual([]);
    expect((await debt(s)).order).toBe(0);
    expect((await quote(s, 1)).total_refund).toBe(119);
  });

  it('QUI-1376: reembolsar lo que tenía el cliente no resuelve lo que volvió con la ruta', async () => {
    const s = await sale({ credit: true });
    await abono(s, 595);
    const refund = await refundUnits(s, 2);
    await db.refund_items.updateMany({
      where: { refund_id: refund.id },
      data: { route_returned_quantity: 0 },
    });
    await otherNote(s, refund.id);
    expect((await list(s))[0]).toMatchObject({ status: 'pending' });
  });

  it('si la nota ya bajó toda la deuda, no hay dinero por devolver', async () => {
    const s = await sale({ credit: true });
    await abono(s, 300);
    await accept(s, (await createNote(s)).id);
    expect((await debt(s)).order).toBe(57);
    await expect(quote(s, 2)).rejects.toMatchObject({ errorCode: 'REF_VALIDATE_001' });
    // QUI-1376: mientras se pregunta de cuáles son, el resumen sí se muestra.
    expect(await quote(s, 2, { is_route_answer_pending: true })).toMatchObject({
      total_refund: 0,
      debt_covered: 238,
    });
    // Si eran de las que tenía el cliente, valen completas.
    expect((await quote(s, 2, { route_returned_quantity: 0 })).total_refund).toBe(238);
  });

  it('el resumen pregunta de cuáles son, aunque la nota ya bajara toda la deuda', async () => {
    const s = await sale({ credit: true });
    await abono(s, 300);
    await accept(s, (await createNote(s)).id);
    const item = await db.order_items.findFirstOrThrow({ where: { order_id: s.orderId } });
    const summary = (route_returned_quantity?: number) =>
      asStaff(s, () =>
        refundFlow.previewRefund(s.orderId, {
          items: [
            { order_item_id: item.id, quantity: 1, route_returned_quantity, inventory_action: 'no_return' },
          ],
          include_shipping: false,
        } as never),
      );
    const asked = await summary();
    expect(asked.items[0].route_return).toEqual({ min: 0, max: 1 });
    expect(asked.total_refund).toBe(0);
    // La tenía el cliente: vale completa.
    expect((await summary(0)).total_refund).toBe(119);
  });

  it.each([
    ['owed', 295, 57, 0],
    ['discount', 195, 0, 43],
  ] as const)(
    'QUI-1397: a crédito, con dinero devuelto sin producto («%s») la nota baja la deuda completa, una vez',
    async (order_effect, before, after, refund_due) => {
      const s = await sale({ credit: true });
      const payment = await db.payments.create({
        data: { order_id: s.orderId, amount: 400, currency: 'COP', state: 'succeeded' },
      });
      await db.accounts_receivable.updateMany({
        where: { source_id: s.orderId, store_id: s.storeId },
        data: { paid_amount: 400, balance: 195 },
      });
      await db.orders.update({
        where: { id: s.orderId },
        data: { total_paid: 400, remaining_balance: 195 },
      });
      const refund = await db.refunds.create({
        data: {
          order_id: s.orderId, payment_id: payment.id, amount: 100, state: 'completed', order_effect,
        },
      });
      await db.$transaction(async (tx) => {
        const order = await tx.orders.findUniqueOrThrow({
          where: { id: s.orderId },
          include: { payments: true, refunds: { include: { refund_items: true } } },
        });
        await addReturnedChargeToBalance(tx, order as never, refund.id);
        await applyOrderEffect(tx, { order_id: s.orderId, refund_id: refund.id });
      });
      expect(await debt(s)).toMatchObject({ order: before, receivable: before });
      expect((await list(s))[0]).toMatchObject({ debt_reduction: before - after, refund_due });
      const note = await createNote(s);
      await accept(s, note.id);
      await accept(s, note.id);
      expect(await debt(s)).toMatchObject({ order: after, receivable: after });
    },
  );

  it.each([
    ['antes de la nota', 'reembolso', 2, 195],
    ['con la nota en borrador', 'nota', 2, 195],
    ['de una sola unidad', 'reembolso', 1, 76],
  ] as const)(
    'a crédito, un reembolso %s no baja otra vez la deuda',
    async (_name, first, units, expected) => {
      const s = await sale({ credit: true });
      await abono(s, 400);
      let note: Awaited<ReturnType<typeof createNote>>;
      if (first === 'nota') {
        note = await createNote(s);
        await refundUnits(s, units);
      } else {
        await refundUnits(s, units);
        expect((await list(s))[0]).toMatchObject({
          status: 'pending',
          debt_reduction: 195 - expected,
          refund_due: 0,
        });
        note = await createNote(s);
      }
      await accept(s, note.id);
      await accept(s, note.id);
      expect(await debt(s)).toMatchObject({ order: expected, receivable: expected });
      expect(await list(s)).toEqual([]);
    },
  );

  it.each([
    ['completed', 195],
    ['failed', 0],
  ] as const)('con un reembolso en trámite espera: si queda «%s», la deuda es %s', async (state, expected) => {
    const s = await sale({ credit: true });
    await abono(s, 400);
    const refund = await refundUnits(s, 2, 238, 'processing');
    await accept(s, (await createNote(s)).id);
    expect((await debt(s)).order).toBe(195);
    const resolution = () =>
      db.dispatch_return_resolutions.findFirstOrThrow({
        where: { return_dispatch_note_id: s.returnId },
      });
    expect((await resolution()).debt_applied_amount).toBeNull();
    await db.refunds.update({ where: { id: refund.id }, data: { state } });
    // El aviso llega igual si terminó o si falló: nadie tiene que abrir la orden.
    await asStaff(s, () => listener.handleRefund({ order_id: s.orderId, store_id: s.storeId }));
    expect((await resolution()).debt_applied_amount).not.toBeNull();
    expect((await debt(s)).order).toBe(expected);
  });

  it.each(['reembolsada', 'reembolsada y con su nota', 'con una nota manual en borrador', 'con una nota manual aceptada'])(
    'una devolución %s no se repone gratis tampoco desde Remisiones',
    async (kind) => {
      const s = await sale();
      const refund = kind.startsWith('reembolsada') ? await refundTwo(s) : null;
      if (kind !== 'reembolsada') {
        const note = await otherNote(s, refund?.id);
        if (kind.endsWith('aceptada')) {
          await db.invoices.update({ where: { id: note.id }, data: { status: 'accepted' } });
        }
      }
      for (const destination of ['original_order', 'standalone', 'new_order'] as const) {
        await expect(
          asStaff(s, () => replacements.create(s.returnId, destination)),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED' });
      }
      expect(await db.dispatch_notes.count({ where: { related_dispatch_id: s.returnId } })).toBe(0);
    },
  );

  it('borrar o anular la nota deja decidir otra vez; rechazada sigue respondiendo', async () => {
    const s = await sale();
    const note = await createNote(s);
    await db.invoices.update({ where: { id: note.id }, data: { status: 'rejected' } });
    expect((await list(s))[0].status).toBe('note_open');
    await expect(createNote(s)).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_001' });
    await db.invoices.delete({ where: { id: note.id } });
    expect((await list(s))[0].status).toBe('pending');
    const second = await createNote(s);
    await db.invoices.update({ where: { id: second.id }, data: { status: 'voided' } });
    expect((await list(s))[0].status).toBe('pending');
    await asStaff(s, () => service.decide(s.returnId, 'replacement'));
    await asStaff(s, () => service.decide(s.returnId, 'later'));
    expect((await list(s))[0].status).toBe('pending');
  });

  describe('nota hecha a mano que no coincide justo con lo que volvió', () => {
    it('a crédito y con otra unidad: la deuda baja por lo que volvió, una vez', async () => {
      const s = await sale({ credit: true });
      const note = await fromInvoice(s, 3);
      expect((await list(s))[0]).toMatchObject({
        status: 'note_open',
        credit_note: { id: note.id },
        total_amount: 238,
        debt_reduction: 238,
      });
      expect((await debt(s)).order).toBe(595);
      await Promise.all([accept(s, note.id), accept(s, note.id)]);
      expect(await debt(s)).toEqual({ order: 357, receivable: 357, installments: [357, 0] });
      expect(await list(s)).toEqual([]);
    });

    it('a crédito y por una de las dos: queda por decidir la otra y las dos bajan', async () => {
      const s = await sale({ credit: true });
      await accept(s, (await fromInvoice(s, 1)).id);
      expect((await debt(s)).order).toBe(476);
      expect((await list(s))[0]).toMatchObject({
        status: 'pending',
        items: [{ quantity: 1 }],
        total_amount: 119,
        debt_reduction: 119,
      });
      await accept(s, (await fromDelivery(s)).id);
      expect(await debt(s)).toMatchObject({ order: 357, receivable: 357 });
      expect(await list(s)).toEqual([]);
    });

    it('si el aviso se perdió, la lista corrige la deuda', async () => {
      const s = await sale({ credit: true });
      const note = await fromInvoice(s, 3);
      await db.invoices.update({ where: { id: note.id }, data: { status: 'accepted' } });
      expect(await list(s)).toEqual([]);
      expect((await debt(s)).order).toBe(357);
    });

    it('junta dos entregas: baja por cada una y ninguna queda sin nota', async () => {
      const s = await sale({ credit: true });
      const other = await secondReturn(s);
      const note = await fromInvoice(s, 3);
      expect((await list(s)).map((row) => [row.id, row.status, row.total_amount])).toEqual([
        [s.returnId, 'note_open', 238],
        [other, 'note_open', 119],
      ]);
      await accept(s, note.id);
      expect((await debt(s)).order).toBe(238);
      expect(await list(s)).toEqual([]);
    });

    it('lo que lleva de una entrega no tapa lo que falta de la otra', async () => {
      const s = await sale({ credit: true });
      const other = await secondReturn(s, 2);
      await accept(s, (await fromInvoice(s, 1)).id);
      await accept(s, (await fromDelivery(s)).id);
      expect((await debt(s)).order).toBe(357);
      expect(await list(s)).toMatchObject([{ id: other, status: 'pending', total_amount: 238 }]);
    });

    it('de contado: queda a la vista cuánto devolver, solo por lo que volvió', async () => {
      const s = await sale();
      await accept(s, (await fromInvoice(s, 3)).id);
      expect(await list(s)).toMatchObject([{ status: 'refund_due', refund_due: 238 }]);
      await refundTwo(s);
      expect(await list(s)).toEqual([]);
    });

    it('a crédito con abono: baja la deuda y el reembolso ofrece solo el resto', async () => {
      const s = await sale({ credit: true });
      await abono(s, 400);
      await accept(s, (await fromInvoice(s, 3)).id);
      expect((await debt(s)).order).toBe(0);
      expect(await list(s)).toMatchObject([{ status: 'refund_due', refund_due: 43 }]);
      expect((await quote(s, 2)).total_refund).toBe(43);
    });

    it('la unidad que la nota no lleva se reembolsa completa', async () => {
      const s = await sale({ credit: true });
      await abono(s, 300);
      await accept(s, (await fromInvoice(s, 1)).id);
      expect((await debt(s)).order).toBe(176);
      expect((await quote(s, 2)).total_refund).toBe(119);
    });

    it('incluye el reembolso de una que tenía el cliente: baja solo lo de la ruta', async () => {
      const s = await sale({ credit: true });
      await abono(s, 300);
      const refund = await refundUnits(s, 1);
      await db.refund_items.updateMany({
        where: { refund_id: refund.id },
        data: { route_returned_quantity: 0 },
      });
      const note = await fromInvoice(s, 3, {
        refund_answers: [{ refund_id: refund.id, is_included: true }],
      });
      await accept(s, note.id);
      expect((await debt(s)).order).toBe(57);
    });

    it('incluye el reembolso de una que volvió con la ruta: baja solo la otra', async () => {
      const s = await sale({ credit: true });
      await abono(s, 300);
      const refund = await refundUnits(s, 1);
      const note = await fromInvoice(s, 2, {
        refund_answers: [{ refund_id: refund.id, is_included: true }],
      });
      await accept(s, note.id);
      expect((await debt(s)).order).toBe(176);
      expect(await list(s)).toEqual([]);
    });

    it.each([
      ['completed', 295],
      ['failed', 57],
    ] as const)('con un reembolso en trámite espera: si queda «%s», la deuda es %s', async (state, expected) => {
      const s = await sale({ credit: true });
      await abono(s, 300);
      const note = await fromInvoice(s, 3);
      const refund = await refundUnits(s, 2, 238, 'processing');
      await accept(s, note.id);
      expect((await debt(s)).order).toBe(295);
      await db.refunds.update({ where: { id: refund.id }, data: { state } });
      await asStaff(s, () => listener.handleRefund({ order_id: s.orderId, store_id: s.storeId }));
      expect((await debt(s)).order).toBe(expected);
    });

    it('un descuento, un ajuste de precio o una anulación no bajan la deuda', async () => {
      for (const note_concept_code of ['2', '3', '4']) {
        const s = await sale({ credit: true });
        await accept(s, (await fromInvoice(s, 3, { note_concept_code })).id);
        expect((await debt(s)).order).toBe(595);
      }
    });

    it.each(['3', '4'])('con una nota de concepto %s, lo que volvió sigue por decidir', async (note_concept_code) => {
      const s = await sale({ credit: true });
      const discount = await fromInvoice(s, 3, { note_concept_code });
      expect((await list(s))[0]).toMatchObject({ status: 'pending', total_amount: 238 });
      await accept(s, discount.id);
      expect((await list(s))[0]).toMatchObject({ status: 'pending', debt_reduction: 238 });
      await accept(s, (await fromDelivery(s)).id);
      expect((await debt(s)).order).toBe(357);
      expect(await list(s)).toEqual([]);
    });

    it.each([
      ['la tarjeta', (s: Sale) => fromDelivery(s)],
      ['la factura', (s: Sale) => fromInvoice(s, 1)],
    ] as const)('dos notas por partes: al anular la primera, su unidad se resuelve desde %s', async (_name, again) => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      const second = await fromDelivery(s);
      await db.invoices.update({ where: { id: first.id }, data: { status: 'voided' } });
      expect((await list(s))[0]).toMatchObject({
        status: 'pending',
        items: [{ quantity: 1 }],
        total_amount: 119,
      });
      await accept(s, second.id);
      expect((await debt(s)).order).toBe(476);
      await accept(s, (await again(s)).id);
      expect(await debt(s)).toMatchObject({ order: 357, receivable: 357 });
      expect(await list(s)).toEqual([]);
    });

    it('dos personas a la vez por la parte que falta: queda una sola nota', async () => {
      const s = await sale({ credit: true });
      await fromInvoice(s, 1);
      const results = await Promise.allSettled([fromDelivery(s), fromDelivery(s)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    });

    it('anulada antes de enviarla, todo vuelve a quedar por decidir', async () => {
      const s = await sale({ credit: true });
      const note = await fromInvoice(s, 3);
      await db.invoices.update({ where: { id: note.id }, data: { status: 'voided' } });
      expect((await list(s))[0]).toMatchObject({ status: 'pending', total_amount: 238 });
      await accept(s, (await fromDelivery(s)).id);
      expect((await debt(s)).order).toBe(357);
    });
  });

  describe('reponer solo lo que se le debe al cliente', () => {
    const sentUnits = async (s: Sale) =>
      (
        await db.dispatch_note_items.findMany({
          where: { dispatch_note: { related_dispatch_id: s.returnId } },
        })
      ).map((line) => line.dispatched_quantity);

    it.each([
      ['de contado', false],
      ['a crédito', true],
    ])('%s con una de dos ya reembolsada: repone una', async (_name, credit) => {
      const s = await sale({ credit });
      if (credit) await abono(s, 595);
      await refundUnits(s, 1);
      expect((await list(s))[0]).toMatchObject({
        can_replace: true,
        replace_items: [{ product_name: 'Café', quantity: 1 }],
      });
      await asStaff(s, () => replacements.create(s.returnId, 'original_order'));
      expect(await sentUnits(s)).toEqual([1]);
      expect((await list(s))[0]).toMatchObject({
        status: 'replacement_open',
        items: [{ quantity: 1 }],
      });
    });

    it('si la reembolsada la tenía el cliente, repone las dos', async () => {
      const s = await sale();
      const refund = await refundUnits(s, 1);
      await db.refund_items.updateMany({
        where: { refund_id: refund.id },
        data: { route_returned_quantity: 0 },
      });
      expect((await list(s))[0].replace_items).toBeNull();
      await asStaff(s, () => replacements.create(s.returnId, 'original_order'));
      expect(await sentUnits(s)).toEqual([2]);
    });

    it('con una en una nota manual: repone la otra, y luego se ve lo que hay que devolver', async () => {
      const s = await sale();
      await accept(s, (await fromInvoice(s, 1)).id);
      await asStaff(s, () => replacements.create(s.returnId, 'standalone'));
      expect(await sentUnits(s)).toEqual([1]);
      await db.dispatch_notes.updateMany({
        where: { related_dispatch_id: s.returnId },
        data: { status: 'delivered' },
      });
      expect(await list(s)).toMatchObject([{ status: 'refund_due', refund_due: 119 }]);
    });

    it('con una en una nota vieja sin registrar: repone la otra', async () => {
      const s = await sale();
      const note = await otherNote(s);
      await db.invoice_items.updateMany({ where: { invoice_id: note.id }, data: { quantity: 1 } });
      await asStaff(s, () => replacements.create(s.returnId, 'standalone'));
      expect(await sentUnits(s)).toEqual([1]);
    });

    it('una reembolsada y la otra en nota: no queda nada por reponer', async () => {
      const s = await sale();
      const refund = await refundUnits(s, 1);
      await fromInvoice(s, 1, { refund_answers: [{ refund_id: refund.id, is_included: false }] });
      await expect(
        asStaff(s, () => replacements.create(s.returnId, 'original_order')),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED' });
    });
  });

  /**
   * Como dueño, cuando repongo una de las unidades que volvieron, quiero que las
   * demás sigan su propio camino: su nota baja la deuda y su dinero se devuelve.
   */
  describe('reponer una unidad no resuelve las demás', () => {
    const KINDS = [
      ['de contado', false],
      ['a crédito', true],
    ] as const;
    const replace = (s: Sale) =>
      asStaff(s, () => replacements.create(s.returnId, 'original_order'));
    const setReplacement = (s: Sale, status: 'delivered' | 'voided') =>
      db.dispatch_notes.updateMany({
        where: { related_dispatch_id: s.returnId },
        data: { status },
      });
    const voidNote = (id: number) =>
      db.invoices.update({ where: { id }, data: { status: 'voided' } });
    const summary = async (s: Sale, quantity: number, route_returned_quantity?: number) => {
      const item = await db.order_items.findFirstOrThrow({ where: { order_id: s.orderId } });
      return asStaff(s, () =>
        refundFlow.previewRefund(s.orderId, {
          items: [
            { order_item_id: item.id, quantity, route_returned_quantity, inventory_action: 'no_return' },
          ],
          include_shipping: false,
        } as never),
      );
    };

    it.each(KINDS)('%s: anulada la nota de la otra, vuelve a quedar por decidir y se resuelve', async (_name, credit) => {
      const s = await sale({ credit });
      const first = await fromInvoice(s, 1);
      await replace(s);
      await voidNote(first.id);
      const open = {
        status: 'pending',
        items: [{ product_name: 'Café', quantity: 1 }],
        total_amount: 119,
        can_credit: true,
        can_replace: false,
        replace_items: null,
      };
      // Con la reposición en camino y también ya entregada.
      expect(await list(s)).toMatchObject([open]);
      await setReplacement(s, 'delivered');
      expect(await list(s)).toMatchObject([open]);
      const again = await fromDelivery(s);
      expect(Number(again.total_amount)).toBe(119);
      await accept(s, again.id);
      await accept(s, again.id);
      if (credit) {
        expect(await debt(s)).toMatchObject({ order: 476, receivable: 476 });
      } else {
        expect(await list(s)).toMatchObject([{ status: 'refund_due', refund_due: 119 }]);
        await refundUnits(s, 1);
      }
      expect(await list(s)).toEqual([]);
    });

    it('a crédito: rehecha desde la factura también baja la deuda, una vez', async () => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      await replace(s);
      await setReplacement(s, 'delivered');
      await voidNote(first.id);
      await accept(s, (await fromInvoice(s, 1)).id);
      expect((await debt(s)).order).toBe(476);
      expect(await list(s)).toEqual([]);
    });

    it('a crédito: una nota por 3 solo baja la deuda por la que no se repuso', async () => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      await replace(s);
      await voidNote(first.id);
      await accept(s, (await fromInvoice(s, 3)).id);
      expect((await debt(s)).order).toBe(476);
    });

    it.each(KINDS)('%s: si falla el reembolso de la otra, vuelve a quedar por decidir', async (_name, credit) => {
      const s = await sale({ credit });
      if (credit) await abono(s, 595);
      const refund = await refundUnits(s, 1, 119, 'processing');
      await replace(s);
      expect(await list(s)).toMatchObject([
        { status: 'replacement_open', items: [{ quantity: 1 }] },
      ]);
      await setReplacement(s, 'delivered');
      await db.refunds.update({ where: { id: refund.id }, data: { state: 'failed' } });
      expect(await list(s)).toMatchObject([
        { status: 'pending', items: [{ quantity: 1 }], total_amount: 119, refund_due: 119 },
      ]);
    });

    it('anulada la reposición después de la nota de la otra, la repuesta vuelve a quedar por decidir', async () => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      await replace(s);
      await voidNote(first.id);
      await accept(s, (await fromDelivery(s)).id);
      expect((await debt(s)).order).toBe(476);
      await setReplacement(s, 'voided');
      expect(await list(s)).toMatchObject([
        { status: 'pending', items: [{ quantity: 1 }], total_amount: 119, can_replace: true },
      ]);
      await accept(s, (await fromDelivery(s)).id);
      expect(await debt(s)).toMatchObject({ order: 357, receivable: 357 });
      expect(await list(s)).toEqual([]);
    });

    it('repuestas todas, no se propone nada ni se acepta otra nota de la entrega', async () => {
      const s = await sale({ credit: true });
      await replace(s);
      expect(await list(s)).toMatchObject([{ status: 'replacement_open', items: [{ quantity: 2 }] }]);
      await expect(fromDelivery(s)).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_002' });
      await accept(s, (await fromInvoice(s, 1)).id);
      expect((await debt(s)).order).toBe(595);
    });

    it('la decisión de reponer no se arrastra a la unidad que quedó, y «Decidir después» funciona', async () => {
      const s = await sale();
      const first = await fromInvoice(s, 1);
      await asStaff(s, () => service.decide(s.returnId, 'replacement'));
      await replace(s);
      await voidNote(first.id);
      expect((await list(s))[0].status).toBe('pending');
      await expect(asStaff(s, () => service.decide(s.returnId, 'later'))).resolves.toBeUndefined();
      await expect(
        asStaff(s, () => service.decide(s.returnId, 'replacement')),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_RETURN_NOTE_001' });
    });

    it('a crédito: con una en nota y la otra repuesta, se reembolsa una distinta', async () => {
      const s = await sale({ credit: true });
      await accept(s, (await fromInvoice(s, 1)).id);
      await replace(s);
      await setReplacement(s, 'delivered');
      await abono(s, 476);
      await db.orders.update({ where: { id: s.orderId }, data: { remaining_balance: 0 } });
      // Vendix pregunta de cuál es en vez de rechazarlo.
      const asked = await summary(s, 1);
      expect(asked.items[0].route_return).toEqual({ min: 0, max: 1 });
      expect((await summary(s, 1, 0)).total_refund).toBe(119);
      // La de la nota ya bajó la deuda: por ella no sale dinero.
      await expect(quote(s, 1, { route_returned_quantity: 1 })).rejects.toMatchObject({
        errorCode: 'REF_VALIDATE_001',
      });
      // Tiene cuatro: valen completas sin preguntar nada raro.
      expect((await summary(s, 4, 0)).total_refund).toBe(476);
    });

    it('de contado: con una en nota y la otra repuesta, se sabe cuál ya está en bodega', async () => {
      const s = await sale();
      await accept(s, (await fromInvoice(s, 1)).id);
      await replace(s);
      await setReplacement(s, 'delivered');
      const asked = await summary(s, 1);
      expect(asked).toMatchObject({ total_refund: 119 });
      expect(asked.items[0].route_return).toEqual({ min: 0, max: 1 });
    });

    it.each(KINDS)('%s, tres unidades en tres destinos: nota, repuesta y reembolsada', async (_name, credit) => {
      const s = await sale({ credit, returned: 3 });
      if (credit) await abono(s, 300);
      const refund = await refundUnits(s, 1);
      const first = await fromInvoice(s, 1, {
        refund_answers: [{ refund_id: refund.id, is_included: false }],
      });
      await replace(s);
      const sent = await db.dispatch_note_items.findMany({
        where: { dispatch_note: { related_dispatch_id: s.returnId } },
      });
      expect(sent.map((line) => line.dispatched_quantity)).toEqual([1]);
      await setReplacement(s, 'delivered');
      await accept(s, first.id);
      // La nota baja solo su unidad; la reembolsada no baja la deuda.
      if (credit) expect((await debt(s)).order).toBe(176);
      // Queda la nota de la reembolsada: no baja la deuda. De contado, lo que se ve
      // por devolver es lo de la unidad que ya tiene nota.
      expect(await list(s)).toMatchObject([
        {
          status: 'pending',
          items: [{ quantity: 1 }],
          total_amount: 119,
          debt_reduction: 0,
          refund_due: credit ? 0 : 119,
        },
      ]);
      const last = await fromDelivery(s, {
        refund_answers: [{ refund_id: refund.id, is_included: true }],
      });
      await accept(s, last.id);
      if (credit) expect((await debt(s)).order).toBe(176);
      const shown = await list(s);
      // De contado falta devolver el dinero de la unidad de la nota.
      expect(shown).toMatchObject(credit ? [] : [{ status: 'refund_due', refund_due: 119 }]);
      expect(shown).toHaveLength(credit ? 0 : 1);
    });

    it('a crédito, tres destinos: anulada la nota, su unidad vuelve y la deuda baja una sola vez', async () => {
      const s = await sale({ credit: true, returned: 3 });
      await abono(s, 300);
      const refund = await refundUnits(s, 1);
      const answers = { refund_answers: [{ refund_id: refund.id, is_included: false }] };
      const first = await fromInvoice(s, 1, answers);
      await replace(s);
      await setReplacement(s, 'delivered');
      await voidNote(first.id);
      expect(await list(s)).toMatchObject([
        { status: 'pending', items: [{ quantity: 2 }], total_amount: 238, debt_reduction: 119 },
      ]);
      const both = await fromDelivery(s, {
        refund_answers: [{ refund_id: refund.id, is_included: true }],
      });
      await accept(s, both.id);
      expect((await debt(s)).order).toBe(176);
      expect(await list(s)).toEqual([]);
    });

    it('la nota de la entrega que incluye el reembolso no cuenta la repuesta', async () => {
      const s = await sale({ credit: true, returned: 3 });
      await abono(s, 300);
      const refund = await refundUnits(s, 1);
      const first = await fromInvoice(s, 1, {
        refund_answers: [{ refund_id: refund.id, is_included: false }],
      });
      await replace(s);
      await voidNote(first.id);
      const own = await fromDelivery(s, {
        refund_answers: [{ refund_id: refund.id, is_included: true }],
      });
      expect(Number(own.total_amount)).toBe(238);
      await accept(s, own.id);
      expect((await debt(s)).order).toBe(176);
      // Otro reembolso de una que tenía el cliente no es de esa nota.
      const check = creditNotes as unknown as {
        assertRefundWithoutNote: (client: unknown, refund: unknown) => Promise<void>;
      };
      await refundUnits(s, 1);
      const third = await refundUnits(s, 1);
      await expect(
        asStaff(s, () => check.assertRefundWithoutNote(db, third)),
      ).resolves.toBeUndefined();
    });

    it('repuesta en una orden nueva: solo cuentan las unidades que lleva', async () => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      sequence += 1;
      const order = await db.orders.create({
        data: {
          store_id: s.storeId,
          order_number: `OV-R-${run}-${sequence}`,
          customer_id: customerId,
          state: 'delivered',
          subtotal_amount: 0,
          grand_total: 0,
          internal_notes: `[reposicion-devolucion:${s.returnId}] Reposición`,
          order_items: {
            create: [
              { product_id: s.productId, product_name: 'Café', quantity: 1, unit_price: 0, total_price: 0 },
            ],
          },
        },
      });
      await voidNote(first.id);
      expect(await list(s)).toMatchObject([{ status: 'pending', total_amount: 119 }]);
      await db.orders.update({ where: { id: order.id }, data: { state: 'cancelled' } });
      expect(await list(s)).toMatchObject([{ status: 'pending', total_amount: 238 }]);
    });

    it('dos personas a la vez por la unidad que quedó: una sola nota', async () => {
      const s = await sale({ credit: true });
      const first = await fromInvoice(s, 1);
      await replace(s);
      await voidNote(first.id);
      const results = await Promise.allSettled([fromDelivery(s), fromDelivery(s)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    });
  });

  describe('dos notas por las mismas unidades', () => {
    it('la segunda, desde la factura, pide confirmación; confirmada, la deuda baja una vez', async () => {
      const s = await sale({ credit: true });
      const first = await fromDelivery(s);
      await expect(fromInvoice(s)).rejects.toMatchObject({
        errorCode: 'INVOICING_RETURN_NOTE_005',
        message: expect.stringContaining(first.invoice_number),
      });
      const second = await fromInvoice(s, 2, { confirm_repeated_units: true });
      await accept(s, first.id);
      await accept(s, second.id);
      expect((await debt(s)).order).toBe(357);
    });

    it('dos personas a la vez desde la factura: queda una y la otra recibe el aviso', async () => {
      const s = await sale({ credit: true });
      const results = await Promise.allSettled([fromInvoice(s, 3), fromInvoice(s, 3)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(
        results.flatMap((result) => (result.status === 'rejected' ? result.reason.errorCode : [])),
      ).toEqual(['INVOICING_RETURN_NOTE_005']);
    });

    it('con la primera ya aceptada no estorba a una devolución nueva', async () => {
      const s = await sale();
      await accept(s, (await fromDelivery(s)).id);
      await expect(fromInvoice(s, 1)).resolves.toMatchObject({ status: 'draft' });
    });

    it('la nota de la otra entrega no pide confirmar nada', async () => {
      const s = await sale();
      await secondReturn(s);
      await fromDelivery(s);
      await expect(fromInvoice(s, 1)).resolves.toMatchObject({ status: 'draft' });
    });
  });

  describe('anular la devolución', () => {
    const voidReturn = (s: Sale) =>
      asStaff(s, () => noteFlow.void(s.returnId, { void_reason: 'Registrada por error' } as never));

    it.each([
      ['de la entrega', 'draft', (s: Sale) => fromDelivery(s)],
      ['de la entrega', 'accepted', (s: Sale) => fromDelivery(s)],
      ['hecha a mano', 'draft', (s: Sale) => fromInvoice(s, 3)],
      ['de su reembolso', 'draft', async (s: Sale) => otherNote(s, (await refundTwo(s)).id)],
      ['de su reembolso', 'accepted', async (s: Sale) => otherNote(s, (await refundTwo(s)).id)],
      ['a mano sin ligar', 'draft', (s: Sale) => otherNote(s)],
    ] as const)('con una nota %s en «%s» no se puede', async (_name, status, create) => {
      const s = await sale();
      const note = await create(s);
      await db.invoices.update({ where: { id: note.id }, data: { status } });
      await expect(voidReturn(s)).rejects.toMatchObject({
        errorCode: 'DISPATCH_NOTE_VOID_RETURN_CREDITED',
      });
      const ret = await db.dispatch_notes.findUniqueOrThrow({ where: { id: s.returnId } });
      expect(ret.status).toBe('received');
    });

    it.each([
      ['de contado', false],
      ['a crédito', true],
    ])('%s y reembolsada por completo, con su nota aceptada, tampoco se puede', async (_name, credit) => {
      const s = await sale({ credit });
      if (credit) await abono(s, 595);
      const refund = await refundUnits(s, 5);
      const note = await otherNote(s, refund.id);
      await db.invoice_items.updateMany({ where: { invoice_id: note.id }, data: { quantity: 5 } });
      await db.invoices.update({ where: { id: note.id }, data: { status: 'accepted' } });
      await db.orders.update({ where: { id: s.orderId }, data: { state: 'refunded' } });
      // La orden cerrada sigue sin aparecer en la lista.
      expect(await list(s)).toEqual([]);
      await expect(voidReturn(s)).rejects.toMatchObject({
        errorCode: 'DISPATCH_NOTE_VOID_RETURN_CREDITED',
      });
    });

    it('la nota de un reembolso de lo que tenía el cliente no estorba', async () => {
      const s = await sale();
      const refund = await refundTwo(s);
      await db.refund_items.updateMany({
        where: { refund_id: refund.id },
        data: { route_returned_quantity: 0 },
      });
      await otherNote(s, refund.id);
      await expect(voidReturn(s)).resolves.toMatchObject({ status: 'voided' });
    });

    it('con la nota anulada, sí', async () => {
      const s = await sale();
      const note = await fromDelivery(s);
      await db.invoices.update({ where: { id: note.id }, data: { status: 'voided' } });
      await expect(voidReturn(s)).resolves.toMatchObject({ status: 'voided' });
    });

    it('a la vez que la nota: gana una sola', async () => {
      const s = await sale();
      const results = await Promise.allSettled([voidReturn(s), fromInvoice(s, 3), fromDelivery(s)]);
      const ret = await db.dispatch_notes.findUniqueOrThrow({ where: { id: s.returnId } });
      const linked =
        (await db.dispatch_return_resolutions.count({ where: { return_dispatch_note_id: s.returnId } })) +
        (await db.dispatch_return_manual_notes.count({ where: { return_dispatch_note_id: s.returnId } }));
      expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
      expect(linked).toBe(ret.status === 'voided' ? 0 : 1);
    });
  });
});
