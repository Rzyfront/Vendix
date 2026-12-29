import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { readSessionTransfers } from '../../cash-registers/sessions/session-transfers.util';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { PaymentCenterQueryService } from '../services/payment-center-query.service';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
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
  const list = new PaymentCenterQueryService(prisma, {} as never, {} as never, {} as never, {} as never);
  const audit = { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) };
  /** El confirmador real: el cierre se prueba con lo que de verdad deja al validar. */
  const orderFlow = new OrderFlowService(
    prisma,
    { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
    { getSettings: async () => ({}) } as any,
    { assertSessionForSales: async () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    audit as any,
  );
  Object.assign(orderFlow, { resolveTableSessions: () => undefined });
  const actions = new PaymentValidationActionsService(
    prisma, orderFlow, {} as any, new PaymentMatchingService(prisma), audit as any,
  );
  let organizationId: number;
  let ownerId: number;
  let managerId: number;
  let cashierId: number;
  let centro: number;
  let norte: number;
  let sessionId: number;
  let counterSessionId: number;
  let createdTable = false;
  let createdChecks = false;
  let sequence = 0;
  const methods = new Map<number, number>();
  const refs: Record<string, string> = {};

  const as = <T>(user: number, store: number, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: store, organization_id: organizationId, user_id: user, is_super_admin: false, is_owner: false, permissions: [] } as never,
      fn,
    );

  /** Una venta por transferencia; con `bank`, validada desde Pagos y con el aviso de ese banco. */
  async function transfer(store: number, amount: number, bank: string | null, options: { session?: number } = {}) {
    sequence += 1;
    const tag = `PP-${run}-${sequence}`;
    const receipt = new Date(Date.now() - 60_000);
    const order = await db.orders.create({
      data: {
        store_id: store, order_number: tag, state: 'pending_payment', channel: 'pos',
        subtotal_amount: amount, grand_total: amount, remaining_balance: amount,
        created_by_user_id: cashierId, origin_cash_session_id: options.session ?? null,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: amount, total_price: amount }] },
        payments: {
          create: [{
            amount, state: 'pending', store_payment_method_id: methods.get(store)!,
            receipt_uploaded_at: receipt,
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
      await as(ownerId, store, () => actions.validate(`order_payment:${payment.id}`));
      const { count } = await db.payment_validation_records.updateMany({
        where: { store_id: store, source_type: 'order_payment', source_id: payment.id, status: 'validated' },
        data: { notice_id: notices[0].id, validated_at: new Date(receipt.getTime() + 6_000) },
      });
      expect(count).toBe(1);
    }
    return `order_payment:${payment.id}`;
  }

  /** Venta de mostrador por transferencia: nace cobrada, con su movimiento y sin validación. */
  async function counterSale(amount: number) {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: centro, order_number: `PP-${run}-${sequence}`, state: 'finished', channel: 'pos',
        subtotal_amount: amount, grand_total: amount, total_paid: amount, remaining_balance: 0,
        created_by_user_id: cashierId, origin_cash_session_id: counterSessionId,
        payments: { create: [{ amount, state: 'succeeded', store_payment_method_id: methods.get(centro)!, paid_at: new Date() }] },
      },
      include: { payments: true },
    });
    return movement(counterSessionId, amount, order.id, order.payments[0].id);
  }

  const movement = (session: number, amount: number, order_id: number, payment_id: number) =>
    db.cash_register_movements.create({
      data: {
        session_id: session, store_id: centro, user_id: cashierId, type: 'sale', amount,
        payment_method: 'bank_transfer', order_id, payment_id,
      },
    });

  /** Como los guarda la consulta de pagos (QUI-1462): con quien preguntó (la dueña) y sin la caja, salvo que la prueba la dé. */
  async function attempt(store: number, amount: number, reason: string, extra: { ref?: string; used?: string; status?: string; check?: number; sha?: string; session?: number | null } = {}) {
    sequence += 1;
    const text = (value: string | undefined) => (value ? `'${value}'` : 'NULL');
    await db.$executeRawUnsafe(`
      INSERT INTO payment_blocked_attempts
        (store_id, reason, status, channel, amount, payment_ref, conflicting_payment_ref, check_id, receipt_sha256,
         user_id, cash_session_id, occurred_at, dedup_key)
      VALUES (${store}, '${reason}', '${extra.status ?? 'open'}', 'screen', ${amount}, ${text(extra.ref)}, ${text(extra.used)},
        ${extra.check ?? 'NULL'}, ${text(extra.sha)}, ${ownerId}, ${extra.session ?? 'NULL'}, now(), 'pp-${run}-${sequence}')`);
  }

  /** La consulta en la que se preguntó por un pago. */
  async function check(ref: string | null, sha: string): Promise<number> {
    const [row] = await db.$queryRawUnsafe<Array<{ id: number }>>(`
      INSERT INTO payment_checks (store_id, user_id, channel, receipt_sha256, payment_ref, status, answer, updated_at)
      VALUES (${centro}, ${ownerId}, 'screen', '${sha}', ${ref ? `'${ref}'` : 'NULL'}, 'pending', '{}', now()) RETURNING id`);
    return row.id;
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

    const counter = await db.cash_registers.create({ data: { store_id: centro, name: 'Caja 3', code: `C3-${run}` } });
    counterSessionId = (
      await db.cash_register_sessions.create({
        data: { store_id: centro, cash_register_id: counter.id, opened_by: cashierId, opening_amount: 0, status: 'open' },
      })
    ).id;

    refs.first = await transfer(centro, 100_000, 'nequi', { session: sessionId });
    refs.second = await transfer(centro, 50_000, 'bancolombia', { session: sessionId });
    refs.waiting = await transfer(centro, 30_000, null, { session: sessionId });
    refs.other = await transfer(norte, 70_000, 'nequi');
  });

  afterAll(async () => {
    if (createdTable) await db.$executeRawUnsafe('DROP TABLE payment_blocked_attempts');
    if (createdChecks) await db.$executeRawUnsafe('DROP TABLE payment_checks');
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
      not_arrived: { count: 0, total: 0 },
    });
  });

  it('una venta de mostrador por transferencia no sale como faltante', async () => {
    await counterSale(80_000);
    const counter = { id: counterSessionId, store_id: centro };
    expect(await readSessionTransfers(prisma, counter)).toBeNull();

    // Un pago validado que sí tiene movimiento cuenta una vez, en el turno de su movimiento.
    const id = Number(refs.second.split(':')[1]);
    const { order_id } = await db.payments.findUniqueOrThrow({ where: { id } });
    const moved = await movement(counterSessionId, 50_000, order_id!, id);
    expect(await readSessionTransfers(prisma, counter)).toEqual({
      confirmed: { count: 1, total: 50_000 },
      missing: { count: 0, total: 0 },
      not_arrived: { count: 0, total: 0 },
    });
    expect((await readSessionTransfers(prisma, { id: sessionId, store_id: centro }))?.confirmed).toEqual({ count: 1, total: 100_000 });
    await db.cash_register_movements.delete({ where: { id: moved.id } });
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

  it('un comprobante con dos motivos cuenta una vez en los totales y en la lista', async () => {
    const before = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    await attempt(centro, 40_000, 'edit_signals', { check: 91, sha: 'f'.repeat(64) });
    await attempt(centro, 40_000, 'no_bank_notice', { check: 91, sha: 'f'.repeat(64) });

    const panel = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    expect(panel.blocked).toEqual({ amount: before.blocked.amount + 40_000, count: before.blocked.count + 1 });
    expect(panel.reasons.map((row) => row.count)).toEqual([1, 1, 0, 1]);
    const list = await as(ownerId, centro, () => service.items({ kind: 'blocked', store_ids: [centro] }));
    expect([list.total, list.amount]).toEqual([panel.blocked.count, panel.blocked.amount]);
    expect(list.data[0]).toMatchObject({ reason: 'no_bank_notice', also: ['edit_signals'] });
  });

  it('la misma foto en tres ventas son tres intentos y la plata de las tres', async () => {
    const before = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    const reused = (panel: typeof before) => panel.reasons.find((row) => row.reason === 'already_used')!;
    const photo = { sha: 'e'.repeat(64), used: refs.first };
    const sales = [
      await transfer(centro, 100_000, null, { session: counterSessionId }),
      await transfer(centro, 100_000, null, { session: counterSessionId }),
      await transfer(centro, 100_000, null, { session: counterSessionId }),
    ];
    for (const [i, ref] of sales.entries()) await attempt(centro, 100_000, 'already_used', { ...photo, ref, check: 200 + i });
    // La misma foto, preguntada antes sin venta y después con ella.
    await attempt(centro, 100_000, 'no_bank_notice', { sha: photo.sha, check: 199 });
    await attempt(centro, 100_000, 'no_bank_notice', { sha: photo.sha, check: 200, ref: sales[0] });

    const panel = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    expect(panel.blocked).toEqual({ amount: before.blocked.amount + 300_000, count: before.blocked.count + 3 });
    expect(reused(panel)).toMatchObject({ amount: reused(before).amount + 300_000, count: reused(before).count + 3 });

    for (const reason of [undefined, 'already_used', 'no_bank_notice'] as const) {
      const total = reason ? panel.reasons.find((row) => row.reason === reason)! : panel.blocked;
      const list = await as(ownerId, centro, () => service.items({ kind: 'blocked', reason, store_ids: [centro], limit: 100 }));
      expect([list.total, list.amount]).toEqual([total.count, total.amount]);
      // La caja sale del turno en el que nació la venta.
      if (reason === 'already_used') {
        const mine = (list.data as BlockedItem[]).filter((item) => sales.includes(item.sale?.ref ?? ''));
        expect(mine.map((item) => item.register)).toEqual(['Caja 3', 'Caja 3', 'Caja 3']);
      }
    }
  });

  it('lo confirmado dice cuántos pagos tuvieron devolución', async () => {
    const id = Number(refs.second.split(':')[1]);
    await db.payments.update({ where: { id }, data: { state: 'refunded' } });
    const panel = await as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    expect(panel.confirmed).toMatchObject({ amount: 150_000, count: 2, refunded_count: 1 });
    await db.payments.update({ where: { id }, data: { state: 'succeeded' } });
  });

  it('el archivo trae los mismos pagos', async () => {
    const { buffer } = await as(ownerId, centro, () => service.exportWorkbook({}));
    expect(buffer.length).toBeGreaterThan(1000);
  });

  describe('después de frenarse', () => {
    const panel = () => as(ownerId, centro, () => service.overview({ store_ids: [centro] }));
    const person = (data: Awaited<ReturnType<typeof panel>>, id: number) =>
      data.cashiers.find((row) => row.user_id === id)?.blocked ?? { amount: 0, count: 0 };
    const listed = async (extra: Record<string, unknown> = {}) =>
      (await as(ownerId, centro, () => service.items({ kind: 'blocked', store_ids: [centro], limit: 100, ...extra }))).data as BlockedItem[];
    const confirmByHand = (ref: string) => as(ownerId, centro, () => actions.validate(ref));

    beforeAll(async () => {
      const [{ found }] = await db.$queryRaw<Array<{ found: boolean }>>`
        SELECT to_regclass('payment_checks') IS NOT NULL AS found`;
      if (found) return;
      createdChecks = true;
      await db.$executeRawUnsafe(`
        CREATE TABLE payment_checks (
          id SERIAL PRIMARY KEY, store_id INT NOT NULL, user_id INT NOT NULL, channel VARCHAR(20) NOT NULL,
          receipt_sha256 VARCHAR(64), payment_ref VARCHAR(60), status VARCHAR(20) NOT NULL, answer JSONB NOT NULL,
          applied_payment_ref VARCHAR(60), updated_at TIMESTAMPTZ NOT NULL)`);
    });

    it('lo frenado va con quien hizo la venta; sin venta, con quien preguntó', async () => {
      const before = await panel();
      const ref = await transfer(centro, 61_000, null);
      await attempt(centro, 61_000, 'amount_mismatch', { ref });
      const sold = await panel();
      expect(person(sold, cashierId)).toEqual({ amount: person(before, cashierId).amount + 61_000, count: person(before, cashierId).count + 1 });
      expect(person(sold, ownerId)).toEqual(person(before, ownerId));
      const mine = (await listed({ cashier_id: cashierId })).find((item) => item.sale?.ref === ref);
      expect(mine?.cashier).toBe('cajero Prueba');

      await attempt(centro, 7_000, 'no_bank_notice', { sha: '1'.repeat(64) });
      const asked = await panel();
      expect(person(asked, ownerId).count).toBe(person(sold, ownerId).count + 1);
      expect(person(asked, cashierId)).toEqual(person(sold, cashierId));
    });

    it('un pago confirmado a mano deja de estar frenado, aunque el banco nunca avisara', async () => {
      const before = await panel();
      const ref = await transfer(centro, 62_000, null);
      const sha = '2'.repeat(64);
      const asked = await check(ref, sha);
      await attempt(centro, 62_000, 'no_bank_notice', { ref, check: asked, sha });
      // Las señales de edición se guardan sin la venta: solo con su consulta.
      await attempt(centro, 62_000, 'edit_signals', { check: asked, sha });
      expect((await panel()).blocked).toEqual({ amount: before.blocked.amount + 62_000, count: before.blocked.count + 1 });

      await confirmByHand(ref);
      const after = await panel();
      expect(after.blocked).toEqual(before.blocked);
      expect(after.reasons).toEqual(before.reasons);
      expect(after.confirmed.amount).toBe(before.confirmed.amount + 62_000);
      expect((await listed()).some((item) => item.sale?.ref === ref)).toBe(false);

      // Si esa confirmación se deshace, vuelve a contar.
      await db.payment_validation_records.updateMany({
        where: { store_id: centro, source_type: 'order_payment', source_id: Number(ref.split(':')[1]) },
        data: { status: 'pending' },
      });
      expect((await panel()).blocked.count).toBe(before.blocked.count + 1);
    });

    it('lo preguntado sin venta sale cuando se confirma la venta de esa foto', async () => {
      const before = await panel();
      const ref = await transfer(centro, 63_000, null);
      const sha = '3'.repeat(64);
      await attempt(centro, 63_000, 'no_bank_notice', { check: await check(null, sha), sha });
      await db.payment_receipt_fingerprints.create({
        data: { store_id: centro, source_type: 'order_payment', source_id: Number(ref.split(':')[1]), receipt_sha256: sha },
      });
      expect((await panel()).blocked.count).toBe(before.blocked.count + 1);
      await confirmByHand(ref);
      expect((await panel()).blocked).toEqual(before.blocked);

      // La misma foto, presentada otra vez después: ese intento sí queda.
      await attempt(centro, 63_000, 'edit_signals', { check: await check(null, sha), sha });
      expect((await panel()).blocked.count).toBe(before.blocked.count + 1);
    });

    it('un comprobante ya usado o con otro valor se queda aunque la venta se pague después', async () => {
      const before = await panel();
      const ref = await transfer(centro, 64_000, null);
      await attempt(centro, 64_000, 'already_used', { ref, used: refs.first });
      await confirmByHand(ref);
      expect((await panel()).blocked).toEqual({ amount: before.blocked.amount + 64_000, count: before.blocked.count + 1 });
    });
  });
});
