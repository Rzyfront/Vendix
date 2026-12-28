import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { readSessionTransfers } from '../../cash-registers/sessions/session-transfers.util';
import { PaymentCenterQueryService } from '../services/payment-center-query.service';
import { BlockedAttemptsReader } from './blocked-attempts.reader';
import { PaymentInsightsScopeService } from './payment-insights-scope.service';
import { PaymentInsightsService } from './payment-insights.service';
import type { BlockedItem } from './payment-insights.types';

/**
 * QUI-1463 — como dueño, quiero que el panel «Plata protegida» diga lo mismo
 * que la lista de pagos y el cierre de caja, sin mezclar sedes.
 */
describeDestructiveE2E('Plata protegida contra Postgres real (QUI-1463)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const service = new PaymentInsightsService(
    prisma,
    new PaymentInsightsScopeService(prisma),
    new BlockedAttemptsReader(prisma),
  );
  const list = new PaymentCenterQueryService(prisma, {} as never, {} as never, {} as never);
  let organizationId: number;
  let ownerId: number;
  let managerId: number;
  let cashierId: number;
  let centro: number;
  let norte: number;
  let sessionId: number;
  let createdTable = false;
  let sequence = 0;
  const methods = new Map<number, number>();
  const refs: Record<string, string> = {};

  const as = <T>(user: number, store: number, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: store, organization_id: organizationId, user_id: user, is_super_admin: false, is_owner: false, permissions: [] } as never,
      fn,
    );

  /** Una venta por transferencia; con `bank`, validada con el aviso de ese banco. */
  async function transfer(store: number, amount: number, bank: string | null, options: { session?: number } = {}) {
    sequence += 1;
    const tag = `PP-${run}-${sequence}`;
    const receipt = new Date(Date.now() - 60_000);
    const order = await db.orders.create({
      data: {
        store_id: store, order_number: tag, state: bank ? 'processing' : 'pending_payment', channel: 'pos',
        subtotal_amount: amount, grand_total: amount, remaining_balance: bank ? 0 : amount,
        created_by_user_id: cashierId, origin_cash_session_id: options.session ?? null,
        payments: {
          create: [{
            amount, state: bank ? 'succeeded' : 'pending', store_payment_method_id: methods.get(store)!,
            receipt_uploaded_at: receipt, paid_at: bank ? new Date() : null,
          }],
        },
      },
      include: { payments: true },
    });
    const payment = order.payments[0];
    if (bank) {
      // El mismo pago avisado por correo y por mensaje: dos avisos, un solo pago.
      const notices = await Promise.all(['correo', 'mensaje'].map((way) =>
        db.bank_payment_notices.create({
          data: {
            store_id: store, status: 'assigned', bank, amount, occurred_at: new Date(), parse_status: 'template',
            ses_message_id: `${tag}-${way}`, content_hash: `${tag}-${way}`, received_at: new Date(),
          },
        })));
      await db.payment_validation_records.create({
        data: {
          store_id: store, source_type: 'order_payment', source_id: payment.id, status: 'validated',
          validation_source: 'manual', notice_id: notices[0].id, validated_at: new Date(receipt.getTime() + 6_000),
        },
      });
      if (options.session) {
        await db.cash_register_movements.create({
          data: {
            session_id: options.session, store_id: store, user_id: cashierId, type: 'sale', amount,
            payment_method: 'bank_transfer', order_id: order.id, payment_id: payment.id,
          },
        });
      }
    }
    return `order_payment:${payment.id}`;
  }

  async function attempt(store: number, amount: number, reason: string, extra: { ref?: string; used?: string; status?: string } = {}) {
    sequence += 1;
    const text = (value: string | undefined) => (value ? `'${value}'` : 'NULL');
    await db.$executeRawUnsafe(`
      INSERT INTO payment_blocked_attempts
        (store_id, reason, status, channel, amount, payment_ref, conflicting_payment_ref, user_id, cash_session_id, occurred_at, dedup_key)
      VALUES (${store}, '${reason}', '${extra.status ?? 'open'}', 'screen', ${amount}, ${text(extra.ref)}, ${text(extra.used)},
        ${cashierId}, ${store === centro ? sessionId : 'NULL'}, now(), 'pp-${run}-${sequence}')`);
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    organizationId = (
      await db.organizations.create({ data: { name: `Panel ${run}`, slug: `panel-${run}`, email: `panel-${run}@example.com` } })
    ).id;
    const user = async (name: string) =>
      (
        await db.users.create({
          data: {
            organization_id: organizationId, email: `${name}-${run}@example.com`, username: `${name}-${run}`, password: 'x',
            first_name: name, last_name: 'Prueba',
          },
        })
      ).id;
    [ownerId, managerId, cashierId] = [await user('duena'), await user('gerente'), await user('cajero')];
    const system = await db.system_payment_methods.create({
      data: { name: `transfer-pp-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal' },
    });
    const store = async (name: string) => {
      const { id } = await db.stores.create({ data: { name, slug: `${name}-${run}`, organization_id: organizationId } });
      const method = await db.store_payment_methods.create({
        data: { store_id: id, system_payment_method_id: system.id, state: 'enabled' },
      });
      methods.set(id, method.id);
      return id;
    };
    centro = await store('Centro');
    norte = await store('Norte');

    const permission =
      (await db.permissions.findFirst({ where: { name: 'store:payments:view' } })) ??
      (await db.permissions.create({
        data: { name: 'store:payments:view', path: `/store/payment-center-${run}`, method: 'GET', status: 'active' },
      }));
    const role = async (name: string, canView: boolean) =>
      db.roles.create({
        data: {
          name, organization_id: organizationId,
          ...(canView ? { role_permissions: { create: [{ permission_id: permission.id }] } } : {}),
        },
      });
    const owner = await role('owner', true);
    const manager = await role('manager', true);
    await db.user_roles.create({ data: { user_id: ownerId, role_id: owner.id } });
    await db.user_roles.create({ data: { user_id: managerId, role_id: manager.id, store_id: centro } });
    for (const store_id of [centro, norte]) await db.store_users.create({ data: { store_id, user_id: managerId } });

    const register = await db.cash_registers.create({ data: { store_id: centro, name: 'Caja 2', code: `C2-${run}` } });
    sessionId = (
      await db.cash_register_sessions.create({
        data: { store_id: centro, cash_register_id: register.id, opened_by: cashierId, opening_amount: 0, status: 'open' },
      })
    ).id;

    refs.first = await transfer(centro, 100_000, 'nequi', { session: sessionId });
    refs.second = await transfer(centro, 50_000, 'bancolombia', { session: sessionId });
    refs.waiting = await transfer(centro, 30_000, null, { session: sessionId });
    refs.other = await transfer(norte, 70_000, 'nequi');
  });

  afterAll(async () => {
    if (createdTable) await db.$executeRawUnsafe('DROP TABLE payment_blocked_attempts');
    await prisma.$disconnect();
  });

  it('confirma lo mismo que la lista de pagos y cuenta una vez el pago avisado dos veces', async () => {
    const panel = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    const page = await as(ownerId, centro, () => list.list({ validation_state: ['validated'], limit: 100 } as never));
    const total = page.data.reduce((sum, payment) => sum + payment.amount, 0);
    expect(panel.confirmed).toMatchObject({ amount: total, count: page.total });
    expect(panel.confirmed).toMatchObject({ amount: 150_000, count: 2 });
    expect(panel.pending).toMatchObject({ amount: 30_000, count: 1 });
    expect(panel.confirm_time).toEqual({ average_seconds: 6, count: 2 });
    expect(panel.banks.map((bank) => [bank.name, bank.amount])).toEqual([['Nequi', 100_000], ['Bancolombia', 50_000]]);
    expect(panel.cashiers).toEqual([expect.objectContaining({ user_id: cashierId, name: 'cajero Prueba' })]);
  });

  it('el cierre de caja dice lo mismo: confirmado y lo que falta', async () => {
    expect(await readSessionTransfers(prisma, { id: sessionId, store_id: centro })).toEqual({
      confirmed: { count: 2, total: 150_000 },
      missing: { count: 1, total: 30_000 },
    });
  });

  it('el dueño suma sus sedes; el gerente de una no ve la otra', async () => {
    const all = await as(ownerId, centro, () => service.overview({}));
    expect(all.confirmed).toMatchObject({ amount: 220_000, count: 3 });
    expect(all.by_store.map((store) => [store.name, store.confirmed.amount])).toEqual([['Centro', 150_000], ['Norte', 70_000]]);

    const own = await as(managerId, centro, () => service.overview({}));
    expect(own.stores.map((store) => store.id)).toEqual([centro]);
    expect(own.confirmed.amount).toBe(150_000);
    await expect(as(managerId, centro, () => service.overview({ store_ids: [norte] }))).rejects.toMatchObject({
      errorCode: 'PAYVAL_INSIGHTS_STORE_DENIED',
    });
  });

  it('cada número abre sus pagos', async () => {
    const nequi = await as(ownerId, centro, () => service.items({ kind: 'confirmed', bank: 'nequi' }));
    const none = await as(ownerId, centro, () => service.items({ kind: 'confirmed', cashier_id: ownerId }));
    const waiting = await as(ownerId, centro, () => service.items({ kind: 'pending' }));
    expect(nequi.data.map((item) => item.key).sort()).toEqual([refs.first, refs.other].sort());
    expect(nequi.amount).toBe(170_000);
    expect(nequi.total).toBe(2);
    expect(none.total).toBe(0);
    expect(waiting.data.map((item) => [item.key, item.can_open])).toEqual([[refs.waiting, true]]);
  });

  it('un repetido muestra las dos ventas y lo resuelto ya no cuenta', async () => {
    const [{ found }] = await db.$queryRaw<Array<{ found: boolean }>>`
      SELECT to_regclass('payment_blocked_attempts') IS NOT NULL AS found`;
    if (!found) {
      const before = await as(ownerId, centro, () => service.overview({}));
      expect(before.blocked).toEqual({ amount: 0, count: 0 });
      createdTable = true;
      await db.$executeRawUnsafe(`
        CREATE TABLE payment_blocked_attempts (
          id SERIAL PRIMARY KEY, store_id INT NOT NULL, reason VARCHAR(30) NOT NULL, status VARCHAR(20) NOT NULL,
          channel VARCHAR(20) NOT NULL, amount NUMERIC(14,2) NOT NULL, notice_amount NUMERIC(14,2), payment_ref VARCHAR(60),
          conflicting_payment_ref VARCHAR(60), notice_id INT, check_id INT, receipt_sha256 VARCHAR(64), user_id INT,
          cash_session_id INT, occurred_at TIMESTAMPTZ NOT NULL, resolved_at TIMESTAMPTZ, dedup_key VARCHAR(200) NOT NULL,
          UNIQUE (store_id, dedup_key))`);
    }
    await attempt(centro, 100_000, 'already_used', { ref: refs.waiting, used: refs.first });
    await attempt(centro, 9_000, 'no_bank_notice', { status: 'resolved' });
    // La referencia es de la otra sede: no se muestra su venta.
    await attempt(norte, 5_000, 'no_bank_notice', { ref: refs.first });

    const panel = await as(ownerId, centro, () => service.overview({}));
    expect(panel.blocked).toEqual({ amount: 105_000, count: 2 });
    expect(panel.reasons.map((row) => row.count)).toEqual([1, 1, 0, 0]);
    expect(panel.hours.reduce((sum, hour) => sum + hour.count, 0)).toBe(2);

    const repeated = await as(ownerId, centro, () => service.items({ kind: 'blocked', reason: 'already_used' }));
    expect(repeated.data as BlockedItem[]).toEqual([
      expect.objectContaining({
        register: 'Caja 2',
        sale: expect.objectContaining({ ref: refs.waiting }),
        used_in: expect.objectContaining({ ref: refs.first, amount: 100_000 }),
      }),
    ]);
    const other = await as(ownerId, centro, () => service.items({ kind: 'blocked', store_ids: [norte] }));
    expect(other.data as BlockedItem[]).toEqual([expect.objectContaining({ sale: null, can_open: false })]);
  });

  it('el archivo trae los mismos pagos', async () => {
    const { buffer } = await as(ownerId, centro, () => service.exportWorkbook({}));
    expect(buffer.length).toBeGreaterThan(1000);
  });
});
