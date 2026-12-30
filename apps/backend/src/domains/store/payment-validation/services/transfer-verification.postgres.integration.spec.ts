import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { readSessionTransfers } from '../../cash-registers/sessions/session-transfers.util';
import { PaymentTimeoutCleanupJob } from '../../../../jobs/payment-timeout-cleanup.job';
import { UnseenTransfersJob } from '../alerts/unseen-transfers.job';
import { PaymentAutoValidationService } from '../auto/payment-auto-validation.service';
import { OrderPaymentSealService } from './order-payment-seal.service';
import { PaymentMatchingService } from './payment-matching.service';
import { PaymentValidationActionsService } from './payment-validation-actions.service';
import { PaymentValidationRevertService } from './payment-validation-revert.service';

const MINUTE = 60_000;

/**
 * QUI-1488 — como cajero, quiero que la transferencia que ya cobré quede «Por
 * verificar» hasta que llegue al banco, sin que verificarla mueva la caja.
 */
describeDestructiveE2E('Transferencias cobradas por verificar contra Postgres real (QUI-1488)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const LAST4 = '9876';
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let accountId: number;
  let transferId: number;
  let cashId: number;
  let sessionId: number;
  let sourceId: number;
  let sequence = 0;

  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const events = { emit: jest.fn() };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  // Si algo de lo ya cobrado pasara por el confirmador, la prueba fallaría aquí.
  const untouched = jest.fn().mockRejectedValue(new Error('lo ya cobrado no se confirma ni se anula'));
  const orderFlow = { confirmPayment: untouched, cancelPayment: untouched, rejectManualPayment: untouched };
  const requests = { confirm: untouched, reject: untouched };
  const matching = new PaymentMatchingService(prisma);
  const actions = new PaymentValidationActionsService(
    prisma, orderFlow as any, requests as any, matching, audit as any, undefined, events as any,
  );
  const server = () => new PaymentAutoValidationService(
    prisma, matching, actions, notifications as any,
    { isGranted: async () => true } as any, { check: async () => ({ allowed: true }) } as any,
  );
  const revert = new PaymentValidationRevertService(prisma, orderFlow as any, audit as any, events as any);
  const alerts = () => new UnseenTransfersJob(prisma, matching, notifications as any);

  const asOwner = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, user_id: userId, is_super_admin: false, is_owner: true, permissions: [] } as never,
      fn,
    );
  const nextAmount = () => 200_000 + ++sequence * 1_000;

  /** Una venta de mostrador ya cobrada y entregada. */
  async function soldAtCounter(
    amount: number,
    opts: { at?: Date; method?: number; account?: number | null; response?: Prisma.InputJsonObject } = {},
  ) {
    sequence += 1;
    const at = opts.at ?? new Date();
    const order = await db.orders.create({
      data: {
        store_id: storeId, order_number: `TV-${run}-${sequence}`, state: 'finished', channel: 'pos',
        subtotal_amount: amount, grand_total: amount, total_paid: amount, remaining_balance: 0,
        origin_cash_session_id: sessionId, created_at: at,
        payments: {
          create: [{
            amount, state: 'succeeded', store_payment_method_id: opts.method ?? transferId,
            bank_account_id: opts.account === undefined ? accountId : opts.account, created_at: at, paid_at: at,
            gateway_response: opts.response,
          }],
        },
      },
      include: { payments: true },
    });
    const paymentId = order.payments[0].id;
    return { orderId: order.id, paymentId, ref: `order_payment:${paymentId}` };
  }

  /** Comprobante ya leído y avalado por la IA (QUI-1522) con cada aviso de ese valor que ya llegó. */
  async function reviewedReceipt(paymentId: number, amount: number) {
    const done = { store_id: storeId, source_type: 'order_payment', source_id: paymentId, status: 'done', attempts: 1, receipt_sha256: `sha-${paymentId}` };
    await db.payments.update({ where: { id: paymentId }, data: { receipt_s3_key: `prueba/${paymentId}.jpg` } });
    await db.payment_ai_analyses.create({ data: { ...done, kind: 'receipt_read', dedup_key: `read:${paymentId}`, result: { amount } } });
    for (const { id } of await db.bank_payment_notices.findMany({ where: { store_id: storeId, amount }, select: { id: true } })) {
      await db.payment_ai_analyses.create({
        data: { ...done, kind: 'classification', dedup_key: `cls:${paymentId}:${id}`, notice_id: id, verdict: 'CONSISTENT' },
      });
    }
  }

  /** Con «Esperar»: cobrada por la tienda, sin comprobante y pendiente hasta verificarse. */
  async function awaitingBank(channel: 'ecommerce' | 'whatsapp', awaited = true, metadata: Prisma.InputJsonObject = {}) {
    sequence += 1;
    const amount = 200_000 + sequence * 1_000;
    const order = await db.orders.create({
      data: {
        store_id: storeId, order_number: `TV-${run}-${sequence}`, state: 'pending_payment', channel,
        delivery_type: channel === 'ecommerce' ? 'dine_in' : 'pickup',
        subtotal_amount: amount, grand_total: amount, total_paid: 0, remaining_balance: amount,
        created_at: new Date(Date.now() - 3 * 60 * MINUTE),
        payments: {
          create: [{
            amount, state: 'pending', store_payment_method_id: transferId, bank_account_id: accountId,
            gateway_response: awaited ? { metadata: { awaiting_bank: true, ...metadata } } : {},
          }],
        },
      },
      include: { payments: true },
    });
    return { orderId: order.id, ref: `order_payment:${order.payments[0].id}` };
  }

  async function bankNotice(amount: number, at = new Date()) {
    sequence += 1;
    const tag = `tv-${run}-${sequence}`;
    return db.bank_payment_notices.create({
      data: {
        store_id: storeId, status: 'unassigned', bank: 'bancolombia', amount, occurred_at: at,
        destination_account_last4: LAST4, parse_status: 'template', signature_method: 'dkim', signature_verified: true,
        forwarder_authorized: true, ses_message_id: tag, content_hash: tag, received_at: at,
      },
    });
  }

  /** Todo lo que verificar no puede tocar. */
  async function money(orderId: number) {
    const order = await db.orders.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
    return {
      order: [order.state, Number(order.total_paid), Number(order.remaining_balance)],
      payments: order.payments.map((p) => [p.state, Number(p.amount), p.paid_at?.getTime()]),
      movements: await db.cash_register_movements.count({ where: { store_id: storeId } }),
      entries: await db.accounting_entries.count({ where: { organization_id: organizationId } }),
      invoices: await db.invoices.count({ where: { store_id: storeId } }),
    };
  }
  const loaded = (ref: string) => asOwner(() => matching.loadMatchablePayment(ref));
  const session = () => asOwner(() => readSessionTransfers(prisma, { id: sessionId, store_id: storeId }));

  beforeAll(async () => {
    assertDisposableDatabase();
    // CI crea el esquema sin correr las migraciones: la fila la pone la prueba.
    const started_at = new Date(Date.now() - 6 * 60 * MINUTE);
    await db.transfer_verification_rollout.upsert({ where: { id: 1 }, create: { id: 1, started_at }, update: { started_at } });
    const org = await db.organizations.create({
      data: { name: `Transfer ${run}`, slug: `transfer-${run}`, email: `transfer-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({ data: { name: `Transfer ${run}`, slug: `transfer-${run}`, organization_id: org.id } });
    storeId = store.id;
    const user = await db.users.create({
      data: {
        organization_id: org.id, email: `caja-${run}@example.com`, username: `caja-${run}`, password: 'x',
        first_name: 'Caja', last_name: 'Prueba',
      },
    });
    userId = user.id;
    const method = async (type: 'bank_transfer' | 'cash') => {
      const system = await db.system_payment_methods.create({
        data: { name: `${type}-tv-${run}`, display_name: type, type, provider: 'internal' },
      });
      return (
        await db.store_payment_methods.create({
          data: { store_id: storeId, system_payment_method_id: system.id, state: 'enabled' },
        })
      ).id;
    };
    transferId = await method('bank_transfer');
    cashId = await method('cash');
    accountId = (
      await db.bank_accounts.create({
        data: { organization_id: org.id, store_id: storeId, name: 'Ahorros', account_number: `00000${LAST4}`, bank_name: 'Bancolombia' },
      })
    ).id;
    await db.payment_assistant_settings.create({
      data: {
        store_id: storeId, enabled: true, ai_enabled: true, mode: 'auto', notices_email_enabled: true,
        auto_enabled_at: new Date(Date.now() - 5 * 60 * MINUTE),
        destination_accounts: { create: [{ store_id: storeId, bank_account_id: accountId }] },
      },
    });
    sourceId = (
      await db.payment_notice_sources.create({
        data: {
          organization_id: org.id, store_id: storeId, name: 'Principal', email: `avisos-${run}@example.com`, status: 'active',
          is_primary: true, mailbox_local_part: `tv-${run}`, mailbox_domain: 'example.com',
          confirmed_at: new Date(Date.now() - 6 * 60 * MINUTE), stores: { create: [{ store_id: storeId }] },
        },
      })
    ).id;
    const register = await db.cash_registers.create({ data: { store_id: storeId, name: 'Caja', code: `C${run % 1_000_000}` } });
    sessionId = (
      await db.cash_register_sessions.create({
        data: { cash_register_id: register.id, store_id: storeId, opened_by: userId, opening_amount: 0 },
      })
    ).id;
  });

  beforeEach(() => jest.clearAllMocks());

  afterAll(async () => {
    // Las demás pruebas de esta base corren como antes de publicar el cambio.
    await db.transfer_verification_rollout.deleteMany({ where: { id: 1 } });
    await prisma.$disconnect();
  });

  it('la transferencia de caja queda por verificar; el efectivo y lo anterior al cambio, no', async () => {
    const transfer = await soldAtCounter(nextAmount());
    const cash = await soldAtCounter(nextAmount(), { method: cashId, account: null });
    const old = await soldAtCounter(nextAmount(), { at: new Date(Date.now() - 48 * 60 * MINUTE) });
    expect(await loaded(transfer.ref)).toMatchObject({ collected: true, collected_state: 'pending' });
    expect((await loaded(cash.ref)).collected).toBeFalsy();
    expect((await loaded(old.ref)).collected).toBeFalsy();
  });

  it('hotel: lo que cobra la recepción se verifica; el anticipo o el pago en línea aplicado, no', async () => {
    const folio = { folio_id: 1, accounting: 'customer_advance' };
    const direct = await soldAtCounter(nextAmount(), { response: { lodging_folio: folio } });
    expect(await loaded(direct.ref)).toMatchObject({ collected: true, collected_state: 'pending' });
    for (const source of ['deposit', 'online_reservation_payment']) {
      const applied = await soldAtCounter(nextAmount(), { response: { lodging_folio: { ...folio, source } } });
      expect((await loaded(applied.ref)).collected).toBeFalsy();
    }
    await asOwner(() => actions.validate(direct.ref));
    expect((await loaded(direct.ref)).collected_state).toBe('validated');
  });

  it('una recarga de saldo por transferencia queda por verificar; en efectivo o sin medio guardado, no', async () => {
    const wallet = await db.wallets.create({
      data: { store_id: storeId, organization_id: organizationId, customer_id: userId },
    });
    const topUp = async (amount: number, metadata?: Prisma.InputJsonObject) => {
      const row = await db.wallet_transactions.create({
        data: {
          wallet_id: wallet.id, type: 'credit', state: 'completed', amount, balance_before: 0, balance_after: amount,
          reference_type: 'topup', description: 'Pagó con lo de siempre', metadata,
        },
      });
      return { id: row.id, ref: `wallet_topup:${row.id}` };
    };
    const amount = nextAmount();
    const transfer = await topUp(amount, { payment_method: 'bank_transfer', reference: 'TRX-9' });
    expect(await loaded(transfer.ref)).toMatchObject({
      collected: true, collected_state: 'pending', amount, customer_name: 'Caja Prueba', receipt_reference: 'TRX-9',
    });
    for (const other of [await topUp(nextAmount(), { payment_method: 'cash' }), await topUp(nextAmount())]) {
      await expect(loaded(other.ref)).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_FOUND' });
    }

    // El cierre de la caja donde se recibió también la cuenta.
    const inSession = async () => (await session())?.missing.total ?? 0;
    const before = await inSession();
    await db.cash_register_movements.create({
      data: {
        session_id: sessionId, store_id: storeId, user_id: userId, type: 'sale', amount,
        payment_method: 'bank_transfer', source_type: 'wallet_topup', source_id: transfer.id,
      },
    });
    expect((await inSession()) - before).toBe(amount);

    const notice = await bankNotice(amount);
    await asOwner(() => actions.validate(transfer.ref, { notice_id: notice.id }));
    expect((await loaded(transfer.ref)).collected_state).toBe('validated');
    expect(Number((await db.wallets.findUniqueOrThrow({ where: { id: wallet.id } })).balance)).toBe(0);
    // Las demás pruebas suman las transferencias de este turno.
    await db.cash_register_movements.deleteMany({ where: { source_type: 'wallet_topup', store_id: storeId } });
  });

  it('verificar con su aviso no mueve el dinero, avisa una vez y el aviso no sirve para otra venta', async () => {
    const amount = nextAmount();
    const first = await soldAtCounter(amount);
    const second = await soldAtCounter(amount);
    const notice = await bankNotice(amount);
    const before = await money(first.orderId);
    // Dos personas y dos ventas a la vez por el mismo aviso: solo una se queda con él.
    const results = await Promise.allSettled(
      [first.ref, second.ref].map((ref) => asOwner(() => actions.validate(ref, { notice_id: notice.id }))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      errorCode: 'PAYVAL_NOTICE_ALREADY_USED',
    });
    expect(await money(first.orderId)).toEqual(before);
    expect(untouched).not.toHaveBeenCalled();
    // Una vez a la caja y una vez a la orden, que se refresca sola (QUI-1520).
    expect(events.emit.mock.calls.map(([name]) => name)).toEqual(['payment_validation.confirmed', 'order.payments_changed']);
    expect(events.emit).toHaveBeenCalledWith('order.payments_changed', { store_id: storeId, order_id: expect.any(Number) });
    expect(await db.bank_payment_notice_uses.count({ where: { notice_id: notice.id } })).toBe(1);
    expect([(await loaded(first.ref)).collected_state, (await loaded(second.ref)).collected_state].sort()).toEqual([
      'pending', 'validated',
    ]);
  });

  it('la automática verifica una sola vez con dos servidores, sin mover el dinero', async () => {
    const amount = nextAmount();
    const { orderId, paymentId, ref } = await soldAtCounter(amount);
    const notice = await bankNotice(amount);
    const before = await money(orderId);
    // Sin comprobante la IA no tiene qué revisar: no se verifica sola (QUI-1522).
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    await reviewedReceipt(paymentId, amount);
    const results = await Promise.all([1, 2].map(() => asOwner(() => server().validateOne(ref))));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await money(orderId)).toEqual(before);
    expect(await db.payment_validation_records.findFirstOrThrow({ where: { store_id: storeId, source_id: paymentId } })).toMatchObject({
      status: 'validated', validation_source: 'assistant', notice_id: notice.id, collected: true,
    });
    expect(untouched).not.toHaveBeenCalled();
  });

  it('QUI-1520: sello de la orden: validada sola, posible estafa con puntaje, y nada en las demás', async () => {
    const seals = (ids: number[]) => asOwner(() => new OrderPaymentSealService(prisma, matching).ofOrders(ids));
    const amount = nextAmount();
    const automatic = await soldAtCounter(amount);
    await bankNotice(amount);
    // Con IA obligatoria (QUI-1522) el comprobante es lo que se revisa: sin él no se valida sola.
    await reviewedReceipt(automatic.paymentId, amount);
    expect(await asOwner(() => server().validateOne(automatic.ref))).toBe(true);
    const byHand = await soldAtCounter(nextAmount());
    await asOwner(() => actions.validate(byHand.ref));
    const waiting = await soldAtCounter(nextAmount());
    const cash = await soldAtCounter(nextAmount(), { method: cashId, account: null });

    const suspectAmount = nextAmount();
    const suspect = await soldAtCounter(suspectAmount);
    await bankNotice(suspectAmount);
    const unscored = await soldAtCounter(nextAmount());
    for (const [index, { paymentId }] of [suspect, unscored].entries()) {
      await db.payments.update({
        where: { id: paymentId },
        data: { receipt_s3_key: `prueba/${run}-${index}.png`, receipt_uploaded_at: new Date(Date.now() - MINUTE) },
      });
      await db.payment_ai_analyses.create({
        data: {
          store_id: storeId, kind: 'receipt_read', dedup_key: `read:order_payment:${paymentId}:${run}`,
          source_type: 'order_payment', source_id: paymentId, status: 'done', receipt_sha256: `sha-${run}-${index}`,
          result: { reuse: { reused: true, reasons: ['same_image'], matches: [] } },
        },
      });
    }

    const ids = [automatic, byHand, waiting, cash, suspect, unscored].map((sale) => sale.orderId);
    const found = await seals(ids);
    expect(found).toHaveLength(3);
    const of = (sale: { orderId: number }) => found.find((seal) => seal.order_id === sale.orderId);
    expect(of(automatic)).toMatchObject({ status: 'validated', payment_ref: automatic.ref, validated_at: expect.any(String) });
    expect(of(suspect)).toMatchObject({ status: 'possible_fraud', payment_ref: suspect.ref, score: expect.any(Number), alert: 'reused' });
    expect(of(unscored)).toMatchObject({ status: 'possible_fraud', payment_ref: unscored.ref, score: null, alert: 'reused' });

    // Con la validación automática apagada, todo se ve como siempre.
    await db.payment_assistant_settings.update({ where: { store_id: storeId }, data: { mode: 'indicator' } });
    try {
      expect(await seals(ids)).toEqual([]);
    } finally {
      await db.payment_assistant_settings.update({ where: { store_id: storeId }, data: { mode: 'auto' } });
    }
  });

  it('dos ventas con el mismo valor y un solo aviso: la automática no escoge', async () => {
    const amount = nextAmount();
    const first = await soldAtCounter(amount);
    const second = await soldAtCounter(amount);
    await bankNotice(amount);
    for (const { ref, paymentId } of [first, second]) {
      await reviewedReceipt(paymentId, amount);
      expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    }
  });

  it('«No llegó» y quitar la verificación solo anotan; después se puede verificar', async () => {
    const amount = nextAmount();
    const { orderId, ref } = await soldAtCounter(amount);
    const before = await money(orderId);
    await asOwner(() => actions.reject(ref, { reason: 'No aparece en el banco' }));
    expect((await loaded(ref)).collected_state).toBe('rejected');
    const changed = 'payment_validation.collected_changed';
    expect(events.emit.mock.calls).toEqual([
      [changed, { store_id: storeId, payment_ref: ref, status: 'not_arrived' }],
      // La orden abierta y Ventas se releen solas (QUI-1520).
      ['order.payments_changed', { store_id: storeId, order_id: orderId }],
    ]);
    const notice = await bankNotice(amount);
    await asOwner(() => actions.validate(ref, { notice_id: notice.id }));
    expect((await loaded(ref)).collected_state).toBe('validated');
    // Quien escucha puede fallar: lo que la persona hizo ya quedó guardado.
    events.emit.mockImplementationOnce(() => {
      throw new Error('sin quien escuche');
    });
    await asOwner(() => revert.revert(ref, { reason: 'Era de otra venta' }, 'dueño'));
    expect(events.emit).toHaveBeenLastCalledWith(changed, { store_id: storeId, payment_ref: ref, status: 'pending' });
    expect(await db.bank_payment_notice_uses.count({ where: { notice_id: notice.id } })).toBe(0);
    expect(await money(orderId)).toEqual(before);
    expect(untouched).not.toHaveBeenCalled();
  });

  it('el cierre de caja cuenta verificado, por verificar y no llegó del turno', async () => {
    const before = await session();
    const verified = await soldAtCounter(nextAmount());
    const missing = await soldAtCounter(nextAmount());
    const lost = await soldAtCounter(nextAmount());
    await soldAtCounter(nextAmount(), { method: cashId, account: null });
    await asOwner(() => actions.validate(verified.ref));
    await asOwner(() => actions.reject(lost.ref, { reason: 'No aparece' }));
    const after = await session();
    const added = (key: 'confirmed' | 'missing' | 'not_arrived') => (after?.[key].count ?? 0) - (before?.[key].count ?? 0);
    expect([added('confirmed'), added('missing'), added('not_arrived')]).toEqual([1, 1, 1]);
    expect(missing.ref).toBeTruthy();
  });

  it('un abono de Cartera por transferencia sale de «Por verificar» cuando se devolvió completo', async () => {
    const amount = nextAmount();
    const { orderId } = await soldAtCounter(nextAmount(), { method: cashId, account: null });
    const receivable = await db.accounts_receivable.create({
      data: {
        store_id: storeId, organization_id: organizationId, customer_id: userId, source_type: 'credit_sale',
        source_id: orderId, original_amount: amount, balance: 0, issue_date: new Date(), due_date: new Date(),
        ar_payments: { create: [{ amount, payment_date: new Date(), payment_method: 'transferencia' }] },
      },
      include: { ar_payments: true },
    });
    const abonoId = receivable.ar_payments[0].id;
    const ref = `ar_payment:${abonoId}`;
    expect(await loaded(ref)).toMatchObject({ collected: true, collected_state: 'pending' });
    const refund = await db.refunds.create({
      data: { order_id: orderId, ar_payment_id: abonoId, amount, state: 'processing' },
    });
    expect((await loaded(ref)).collected_state).toBe('pending');
    await db.refunds.update({ where: { id: refund.id }, data: { state: 'completed' } });
    expect(await loaded(ref)).toMatchObject({ collected: false, collected_state: 'not_required' });
  });

  it('a las 2 horas no se cancela sola la mesa por QR ni el pedido de WhatsApp que espera al banco', async () => {
    const waiting = [
      await awaitingBank('ecommerce'),
      await awaitingBank('whatsapp'),
      await awaitingBank('ecommerce', true, { bank_rejected_at: new Date().toISOString() }),
    ];
    const abandoned = await awaitingBank('ecommerce', false);
    const cleanup = new PaymentTimeoutCleanupJob(
      db as any,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      { record: jest.fn().mockResolvedValue(null) } as any,
      { cancelOrderBookings: jest.fn().mockResolvedValue({ cancelled: [] }) } as any,
    );
    await cleanup.handlePendingPaymentTimeout();
    const states = async (orderId: number) => {
      const order = await db.orders.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
      return [order.state, order.payments[0].state];
    };
    for (const { orderId } of waiting) expect(await states(orderId)).toEqual(['pending_payment', 'pending']);
    // El pedido en línea que nadie pagó se sigue cancelando.
    expect(await states(abandoned.orderId)).toEqual(['cancelled', 'cancelled']);
  });

  describe('alerta «No hemos visto este pago en el banco»', () => {
    // Las ventas de los casos anteriores no cuentan: ya se dan por avisadas.
    beforeEach(async () => {
      await asOwner(() => alerts().sweepStore(storeId, new Date(Date.now() - 6 * 60 * MINUTE), new Date(Date.now() + 11 * MINUTE)));
      jest.clearAllMocks();
    });
    const sweep = (now = new Date()) =>
      asOwner(() => alerts().sweepStore(storeId, new Date(Date.now() - 6 * 60 * MINUTE), now));

    it('avisa a los 10 minutos, una sola vez aunque corran dos servidores', async () => {
      const { orderId, ref } = await soldAtCounter(nextAmount());
      const before = await money(orderId);
      expect(await sweep(new Date(Date.now() + 5 * MINUTE))).toBe(0);
      const late = new Date(Date.now() + 11 * MINUTE);
      const counts = await Promise.all([sweep(late), sweep(late)]);
      expect(counts.sort()).toEqual([0, 1]);
      expect(await sweep(late)).toBe(0);
      expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      expect(notifications.createAndBroadcast.mock.calls[0]).toEqual([
        storeId, 'payment_not_seen', 'No hemos visto este pago en el banco', expect.any(String),
        expect.objectContaining({ ref }), { rethrow: true },
      ]);
      expect(await money(orderId)).toEqual(before);
      expect((await loaded(ref)).collected_state).toBe('pending');
    });

    it('con «Esperar» avisa la de una mesa por QR y la de WhatsApp; el pedido en línea sin comprobante, no', async () => {
      const table = await awaitingBank('ecommerce');
      const chat = await awaitingBank('whatsapp');
      await awaitingBank('ecommerce', false);
      expect(await sweep(new Date(Date.now() + 11 * MINUTE))).toBe(2);
      expect(notifications.createAndBroadcast.mock.calls[0][4].refs.sort()).toEqual([table.ref, chat.ref].sort());
    });

    it('el pago por QR cuenta desde que el mesero lo confirma, no desde que el comensal lo pidió', async () => {
      const confirmed = new Date(Date.now() + 12 * MINUTE);
      await awaitingBank('ecommerce', true, { awaiting_since: confirmed.toISOString() });
      expect(await sweep(new Date(Date.now() + 13 * MINUTE))).toBe(0);
      expect(await sweep(new Date(confirmed.getTime() + 11 * MINUTE))).toBe(1);
    });

    it('no avisa si ya hay un aviso del banco que le sirve ni si alguien ya la verificó', async () => {
      const amount = nextAmount();
      await soldAtCounter(amount);
      await bankNotice(amount);
      const verified = await soldAtCounter(nextAmount());
      await asOwner(() => actions.validate(verified.ref));
      expect(await sweep(new Date(Date.now() + 11 * MINUTE))).toBe(0);
      expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    });

    it('si el aviso no se pudo enviar, lo intenta en el siguiente minuto', async () => {
      await soldAtCounter(nextAmount());
      const late = new Date(Date.now() + 11 * MINUTE);
      notifications.createAndBroadcast.mockRejectedValueOnce(new Error('sin conexión'));
      await expect(sweep(late)).rejects.toThrow('sin conexión');
      expect(await sweep(late)).toBe(1);
    });

    it('sin avisos del banco conectados no alerta', async () => {
      await soldAtCounter(nextAmount());
      await db.payment_notice_sources.update({ where: { id: sourceId }, data: { confirmed_at: null } });
      expect(await sweep(new Date(Date.now() + 11 * MINUTE))).toBe(0);
      expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    });
  });
});
