import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { SaleReversalsAnalyticsService } from '../../analytics/services/sale-reversals/sale-reversals-analytics.service';
import { SessionReversalsService } from './session-reversals.service';

/**
 * Como dueño, en el cierre quiero ver una sola vez el dinero de una venta
 * anulada: si entró a la caja y se devolvió, no puede salir también como
 * «Cancelado sin cobrar (nunca entró)».
 */
describeDestructiveE2E('Pagos anulados en «Canceladas y devueltas» contra Postgres real', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const service = new SessionReversalsService(
    prisma,
    new SaleReversalsAnalyticsService(prisma),
    {} as never,
  );
  const run = Date.now();
  const ago = (minutes: number) => new Date(run - minutes * 60_000);
  let sequence = 0;

  beforeAll(() => assertDisposableDatabase());
  afterAll(() => prisma.$disconnect());

  /** Una venta de $105.000 cancelada, con los pagos como los guarda el POS: sin `paid_at`. `at` y `voided`: hace cuántos minutos. */
  async function closing(
    ...payments: { amount: number; entered: boolean; at?: number; voided?: number | null }[]
  ) {
    const tag = `anulado-${run}-${++sequence}`;
    const organization = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com` },
    });
    const store = await db.stores.create({ data: { name: tag, slug: tag, organization_id: organization.id } });
    const user = await db.users.create({
      data: {
        username: tag, email: `${tag}@example.com`, password: 'x', first_name: 'Ana', last_name: 'Demo',
        state: 'active', organization_id: organization.id,
      },
    });
    const register = await db.cash_registers.create({
      data: { store_id: store.id, name: 'Caja', code: tag.slice(-20) },
    });
    const session = await db.cash_register_sessions.create({
      data: {
        store_id: store.id, cash_register_id: register.id, opened_by: user.id, closed_by: user.id,
        status: 'closed', opening_amount: 0, opened_at: ago(120), closed_at: ago(1),
      },
    });
    const order = await db.orders.create({
      data: {
        store_id: store.id, order_number: tag, state: 'cancelled', currency: 'COP',
        subtotal_amount: 105000, grand_total: 105000, created_at: ago(60),
        origin_cash_session_id: session.id,
        internal_notes: JSON.stringify({
          _flow_metadata: { cancelled_at: ago(20).toISOString(), cancellation_reason: 'Ya no lo quiere' },
        }),
        order_items: {
          create: { product_name: 'Torta', quantity: 1, unit_price: 105000, total_price: 105000 },
        },
      },
    });
    for (const payment of payments) {
      const { amount, entered, at = 50, voided = 30 } = payment;
      const paid = await db.payments.create({
        data: {
          order_id: order.id, amount, currency: 'COP', state: 'cancelled', created_at: ago(at),
          collected_by_user_id: entered ? user.id : null,
          // Cancelar la orden no escribe quién anuló el pago; anular el pago sí.
          ...(voided && { gateway_response: { cancelled_by: 'Ana', cancelled_at: ago(voided).toISOString() } }),
        },
      });
      if (entered) {
        const movement = {
          session_id: session.id, store_id: store.id, user_id: user.id, order_id: order.id,
          payment_id: paid.id, amount, payment_method: 'cash',
        };
        await db.cash_register_movements.create({ data: { ...movement, type: 'sale', created_at: ago(at) } });
        await db.cash_register_movements.create({
          data: {
            ...movement, type: 'refund', reference: voided ? 'payment_cancelled' : 'order_cancelled',
            created_at: ago(voided || 20),
          },
        });
      }
    }
    const refunds = await db.cash_register_movements.findMany({ where: { session_id: session.id, type: 'refund' } });
    const { reversals, reversals_failed } = await RequestContextService.run(
      { store_id: store.id, organization_id: organization.id, user_id: user.id, is_super_admin: false, is_owner: true },
      () =>
        service.closeBlock(
          session,
          refunds.map((m) => ({
            order_id: m.order_id, reference: m.reference, amount: Number(m.amount), is_cash: true,
          })),
        ),
    );
    // El bloque atrapa sus errores: sin esto, una falla parecería «no hubo nada».
    expect(reversals_failed).toBeUndefined();
    return { total: reversals?.cancellations.total, ...reversals?.money };
  }

  it('orden cancelada sin fecha y tocada después: el cierre no dice «Canceladas (0)»', async () => {
    const block = async (state: 'cancelled' | 'finished', internal_notes: string | null) => {
      const tag = `ceros-${run}-${++sequence}`;
      const organization = await db.organizations.create({
        data: { name: tag, slug: tag, email: `${tag}@example.com` },
      });
      const store = await db.stores.create({ data: { name: tag, slug: tag, organization_id: organization.id } });
      const user = await db.users.create({
        data: {
          username: tag, email: `${tag}@example.com`, password: 'x', first_name: 'Ana', last_name: 'Demo',
          state: 'active', organization_id: organization.id,
        },
      });
      const register = await db.cash_registers.create({
        data: { store_id: store.id, name: 'Caja', code: tag.slice(-20) },
      });
      const session = await db.cash_register_sessions.create({
        data: {
          store_id: store.id, cash_register_id: register.id, opened_by: user.id, closed_by: user.id,
          status: 'closed', opening_amount: 0, opened_at: ago(120), closed_at: ago(60),
        },
      });
      await db.orders.create({
        data: {
          store_id: store.id, order_number: tag, state, currency: 'COP', subtotal_amount: 5000,
          grand_total: 5000, created_at: ago(90), origin_cash_session_id: session.id, internal_notes,
        },
      });
      return RequestContextService.run(
        { store_id: store.id, organization_id: organization.id, user_id: user.id, is_super_admin: false, is_owner: true },
        () => service.closeBlock(session, []),
      );
    };
    const undated = await block('cancelled', null);
    expect(undated).toMatchObject({ reversals: { refunds: { count: 0 }, uncertain: ['cancellation'] } });
    const zeros = { reversals: { cancellations: { count: 0, total: 0 }, refunds: { count: 0, total: 0 } } };
    expect(await block('finished', null)).toMatchObject(zeros);
    // Cancelled in a later shift, and it says when: here it is a true 0.
    const later = JSON.stringify({ _flow_metadata: { cancelled_at: ago(30).toISOString() } });
    expect(await block('cancelled', later)).toMatchObject(zeros);
  });

  it('dos cajas a la vez: lo que salió de una no borra el «Canceladas (0)» de la otra', async () => {
    const tag = `dos-cajas-${run}-${++sequence}`;
    const organization = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com` },
    });
    const store = await db.stores.create({ data: { name: tag, slug: tag, organization_id: organization.id } });
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${tag}-${name}`, email: `${tag}-${name}@example.com`, password: 'x', first_name: name,
          last_name: 'Demo', state: 'active', organization_id: organization.id,
        },
      });
    const admin = await person('admin');
    const cashier = await person('cajera');
    const open = async (code: string, opened_by: number) => {
      const register = await db.cash_registers.create({
        data: { store_id: store.id, name: code, code: `${code}-${tag}`.slice(0, 20) },
      });
      return db.cash_register_sessions.create({
        data: {
          store_id: store.id, cash_register_id: register.id, opened_by, closed_by: admin.id,
          status: 'closed', opening_amount: 0, opened_at: ago(120), closed_at: ago(1),
        },
      });
    };
    const a = await open('A', admin.id);
    const b = await open('B', cashier.id);
    const order = await db.orders.create({
      data: {
        store_id: store.id, order_number: tag, state: 'cancelled', currency: 'COP',
        subtotal_amount: 5000, grand_total: 5000, created_at: ago(60), origin_cash_session_id: b.id,
        internal_notes: JSON.stringify({ _flow_metadata: { cancelled_at: ago(20).toISOString() } }),
        order_items: { create: { product_name: 'Torta', quantity: 1, unit_price: 5000, total_price: 5000 } },
      },
    });
    const paid = await db.payments.create({
      data: { order_id: order.id, amount: 5000, currency: 'COP', state: 'cancelled', created_at: ago(50) },
    });
    const movement = {
      store_id: store.id, order_id: order.id, payment_id: paid.id, amount: 5000, payment_method: 'cash',
    };
    await db.cash_register_movements.create({
      data: { ...movement, session_id: b.id, user_id: cashier.id, type: 'sale', created_at: ago(50) },
    });
    const out = await db.cash_register_movements.create({
      data: {
        ...movement, session_id: a.id, user_id: admin.id, type: 'refund', reference: 'order_cancelled',
        created_at: ago(20),
      },
    });
    await db.refunds.create({
      data: {
        order_id: order.id, payment_id: paid.id, amount: 5000, state: 'completed', refund_method: 'cash',
        notes: `Cancelación; pagos en efectivo: ${paid.id}`, processed_by_user_id: admin.id,
        processed_at: ago(20), created_at: ago(20),
      },
    });
    const close = (session: typeof a, movements: Parameters<typeof service.closeBlock>[1]) =>
      RequestContextService.run(
        { store_id: store.id, organization_id: organization.id, user_id: admin.id, is_super_admin: false, is_owner: true },
        () => service.closeBlock(session, movements),
      );
    const inA = await close(a, [
      { order_id: order.id, reference: out.reference, amount: 5000, is_cash: true },
    ]);
    expect(inA.reversals).toMatchObject({ cancellations: { count: 1, total: 5000 }, refunds: { count: 1 } });
    const inB = await close(b, []);
    expect(inB.reversals).toMatchObject({
      cancellations: { count: 0, total: 0 }, refunds: { count: 0 }, uncertain: ['refund'], refunds_elsewhere: 1,
    });

    // B also owes a transfer of its own: that does not hide the refund of A.
    const owed = await db.orders.create({
      data: {
        store_id: store.id, order_number: `${tag}-2`, state: 'cancelled', currency: 'COP',
        subtotal_amount: 8000, grand_total: 8000, created_at: ago(60), origin_cash_session_id: b.id,
        internal_notes: JSON.stringify({ _flow_metadata: { cancelled_at: ago(15).toISOString() } }),
        order_items: { create: { product_name: 'Café', quantity: 1, unit_price: 8000, total_price: 8000 } },
      },
    });
    const transfer = await db.payments.create({
      data: { order_id: owed.id, amount: 8000, currency: 'COP', state: 'cancelled', created_at: ago(50) },
    });
    await db.cash_register_movements.create({
      data: {
        session_id: b.id, store_id: store.id, user_id: cashier.id, order_id: owed.id, payment_id: transfer.id,
        amount: 8000, payment_method: 'bank_transfer', type: 'sale', created_at: ago(50),
      },
    });
    await db.refunds.create({
      data: {
        order_id: owed.id, payment_id: transfer.id, amount: 8000, state: 'processing',
        refund_method: 'bank_transfer', notes: `Cancelación ADR-13; pago ${transfer.id}`,
        processed_by_user_id: admin.id, processed_at: ago(15), created_at: ago(15),
      },
    });
    expect((await close(b, [])).reversals).toMatchObject({
      cancellations: { count: 1, total: 8000 }, refunds: { count: 0 }, money: { to_return: 8000 },
      uncertain: ['refund'], refunds_elsewhere: 1,
    });
    // Only what is owed: 0 refunded is true.
    await db.refunds.deleteMany({ where: { order_id: order.id } });
    const alone = (await close(b, [])).reversals;
    expect(alone).toMatchObject({ refunds: { count: 0 }, money: { to_return: 8000 } });
    expect(alone).not.toHaveProperty('uncertain');
  });

  it('cobrada, anulada y cancelada: salió de la caja y no dice «nunca entró»', async () => {
    expect(await closing({ amount: 105000, entered: true })).toMatchObject({
      total: 105000, cash_out: 105000, never_entered: 0,
    });
  });

  it('cancelada sin cobrar: nunca entró', async () => {
    expect(await closing()).toMatchObject({ total: 105000, cash_out: 0, never_entered: 105000 });
  });

  it('pago parcial anulado: solo lo que faltaba nunca entró', async () => {
    expect(await closing({ amount: 40000, entered: true })).toMatchObject({
      total: 105000, cash_out: 40000, never_entered: 65000,
    });
  });

  it('abono anulado, abono nuevo y orden cancelada: no resta dos veces el mismo dinero', async () => {
    const again = await closing(
      { amount: 40000, entered: true },
      { amount: 40000, entered: true, at: 25, voided: null },
    );
    expect(again).toMatchObject({ total: 105000, never_entered: 65000 });
  });

  it('contra entrega que nadie cobró: anularla no la vuelve dinero recibido', async () => {
    expect(await closing({ amount: 105000, entered: false })).toMatchObject({
      total: 105000, cash_out: 0, never_entered: 105000,
    });
  });
});
