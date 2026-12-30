import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { PaymentAssistantSettingsService } from '../services/payment-assistant-settings.service';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { PaymentValidationRevertService } from '../services/payment-validation-revert.service';
import { PAYMENT_AI_LIMITS } from '../payment-validation.types';
import { PAYMENT_DISCLAIMER, PAYMENT_DISCLAIMER_TEXT } from '../disclaimer/payment-disclaimer';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PaymentAutoValidationService } from './payment-auto-validation.service';

/**
 * QUI-1449 — como dueño de la tienda, quiero que el asistente valide una
 * transferencia una sola vez y nunca con el dinero de otro cliente.
 *
 * Aquí corren de verdad el confirmador, los bloqueos, los índices únicos y la
 * reversión, en conexiones distintas. Los mocks de la otra prueba no los ven.
 */
describeDestructiveE2E('Validación automática contra Postgres real (QUI-1449)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const LAST4 = '4321';
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let accountId: number;
  let transferId: number;
  let sequence = 0;

  const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const audit = { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const orderFlow = new OrderFlowService(
    prisma,
    events as any,
    { getSettings: async () => ({}) } as any,
    { assertSessionForSales: async () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    audit as any,
  );
  /** Lo que no es de este ticket: caja y mesas. */
  Object.assign(orderFlow, {
    assertCashSessionForCashOut: async () => undefined,
    recordPaymentCompensationInTx: async () => undefined,
    resolveTableSessions: () => undefined,
  });
  const matching = new PaymentMatchingService(prisma);
  const actions = new PaymentValidationActionsService(prisma, orderFlow, {} as any, matching, audit as any);
  /** El plan la incluye y hay saldo de IA (QUI-1522). */
  const plan = { isGranted: async () => true, assertGranted: async () => undefined, planNamesWith: async () => [] } as any;
  const pool = { check: async () => ({ allowed: true }) } as any;
  /** Otra instancia, como otro servidor. */
  const server = () => new PaymentAutoValidationService(prisma, matching, actions, notifications as any, plan, pool);
  const revert = new PaymentValidationRevertService(prisma, orderFlow, audit as any);
  const disclaimer = new PaymentDisclaimerService(prisma, audit as any, notifications as any);
  const settings = new PaymentAssistantSettingsService(prisma, {} as any, audit as any, { get: () => undefined } as any, disclaimer, plan);
  const accepted = { acknowledge_auto_risk: true, disclaimer_version: PAYMENT_DISCLAIMER.version };

  const asOwner = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, user_id: userId, is_super_admin: false, is_owner: true, permissions: [] } as never,
      fn,
    );

  /** Un valor distinto por caso: ningún caso le sirve de «cobro igual» a otro. */
  const nextAmount = () => 100_000 + ++sequence * 1_000;

  /** Comprobante ya leído y analizado por la IA (QUI-1522), con el tope de análisis gastado: vale para cualquier aviso. */
  async function reviewedReceipt(paymentId: number, amount: number) {
    const done = { store_id: storeId, source_type: 'order_payment', source_id: paymentId, status: 'done', attempts: 1, receipt_sha256: `sha-${paymentId}` };
    await db.payments.update({ where: { id: paymentId }, data: { receipt_s3_key: `prueba/${paymentId}.jpg` } });
    await db.payment_ai_analyses.create({ data: { ...done, kind: 'receipt_read', dedup_key: `read:${paymentId}`, result: { amount } } });
    for (let i = 0; i < PAYMENT_AI_LIMITS.max_auto_analyses_per_receipt; i++) {
      await db.payment_ai_analyses.create({ data: { ...done, kind: 'classification', dedup_key: `cls:${paymentId}:${i}`, verdict: 'CONSISTENT' } });
    }
  }

  async function pendingTransfer(amount: number) {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: storeId, order_number: `VA-${run}-${sequence}`, state: 'pending_payment', channel: 'ecommerce',
        subtotal_amount: amount, grand_total: amount, remaining_balance: amount,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: amount, total_price: amount }] },
        payments: { create: [{ amount, state: 'pending', store_payment_method_id: transferId, bank_account_id: accountId }] },
      },
      include: { payments: true },
    });
    await reviewedReceipt(order.payments[0].id, amount);
    return { orderId: order.id, paymentId: order.payments[0].id, ref: `order_payment:${order.payments[0].id}` };
  }

  async function bankNotice(amount: number) {
    sequence += 1;
    const tag = `${run}-${sequence}`;
    return db.bank_payment_notices.create({
      data: {
        store_id: storeId, status: 'unassigned', bank: 'bancolombia', amount, occurred_at: new Date(),
        destination_account_last4: LAST4, parse_status: 'template', signature_method: 'dkim', signature_verified: true,
        forwarder_authorized: true, ses_message_id: tag, content_hash: tag, received_at: new Date(),
      },
    });
  }

  const paymentState = async (id: number) => (await db.payments.findUniqueOrThrow({ where: { id } })).state;
  const receivedEvents = (orderId: number) =>
    events.emitAsync.mock.calls.filter(([name, payload]) => name === 'payment.received' && payload.order_id === orderId);

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: { name: `Auto ${run}`, slug: `auto-${run}`, email: `auto-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({ data: { name: `Auto ${run}`, slug: `auto-${run}`, organization_id: org.id } });
    storeId = store.id;
    const user = await db.users.create({
      data: {
        organization_id: org.id, email: `dueno-${run}@example.com`, username: `dueno-${run}`, password: 'x',
        first_name: 'Dueño', last_name: 'Prueba',
      },
    });
    userId = user.id;
    const system = await db.system_payment_methods.create({
      data: { name: `transfer-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal' },
    });
    transferId = (
      await db.store_payment_methods.create({
        data: { store_id: storeId, system_payment_method_id: system.id, state: 'enabled' },
      })
    ).id;
    accountId = (
      await db.bank_accounts.create({
        data: { organization_id: org.id, store_id: storeId, name: 'Ahorros', account_number: `00000${LAST4}`, bank_name: 'Bancolombia' },
      })
    ).id;
    await db.payment_assistant_settings.create({
      data: {
        store_id: storeId, enabled: true, ai_enabled: true, mode: 'auto', auto_enabled_at: new Date(Date.now() - 3600_000),
        destination_accounts: { create: [{ store_id: storeId, bank_account_id: accountId }] },
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('dos servidores a la vez: un solo cobro, un aviso usado y un registro', async () => {
    for (let round = 0; round < 5; round++) {
      const amount = nextAmount();
      const { orderId, paymentId, ref } = await pendingTransfer(amount);
      const notice = await bankNotice(amount);
      const results = await Promise.all([
        asOwner(() => server().validateOne(ref)),
        asOwner(() => server().validateOne(ref)),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await paymentState(paymentId)).toBe('succeeded');
      const order = await db.orders.findUniqueOrThrow({ where: { id: orderId } });
      expect(order).toMatchObject({ state: 'processing' });
      expect([Number(order.total_paid), Number(order.remaining_balance)]).toEqual([amount, 0]);
      expect(await db.bank_payment_notice_uses.count({ where: { notice_id: notice.id } })).toBe(1);
      const records = await db.payment_validation_records.findMany({
        where: { store_id: storeId, source_id: paymentId },
        include: { events: true },
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ status: 'validated', validation_source: 'assistant', notice_id: notice.id });
      expect(records[0].events.map((event) => event.action).sort()).toEqual(['auto_validated', 'notice_linked']);
      expect(receivedEvents(orderId)).toHaveLength(1);
    }
  });

  it('revertir anula el cobro, reabre la orden y libera el aviso, que ya no valida solo', async () => {
    const amount = nextAmount();
    const { orderId, paymentId, ref } = await pendingTransfer(amount);
    const notice = await bankNotice(amount);
    expect(await asOwner(() => server().validateOne(ref))).toBe(true);
    const out = await asOwner(() => revert.revert(ref, { reason: 'El dinero no llegó' }, 'dueño'));
    expect(out).toEqual({ ref, order_id: orderId, released_notice_id: notice.id });

    expect(await paymentState(paymentId)).toBe('cancelled');
    const order = await db.orders.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.state).toBe('created');
    expect([Number(order.total_paid), Number(order.remaining_balance)]).toEqual([0, amount]);
    expect(await db.bank_payment_notice_uses.count({ where: { notice_id: notice.id } })).toBe(0);
    expect(await db.bank_payment_notices.findUniqueOrThrow({ where: { id: notice.id } })).toMatchObject({ status: 'unassigned' });
    expect(await db.payment_validation_records.findFirstOrThrow({ where: { store_id: storeId, source_id: paymentId } })).toMatchObject({
      status: 'rejected', rejected_by_user_id: userId, rejection_reason: 'El dinero no llegó',
    });

    const other = await pendingTransfer(amount);
    expect(await asOwner(() => server().validateOne(other.ref))).toBe(false);
    const decision = await asOwner(() => server().explain(other.ref));
    expect(decision?.reasons.map((reason) => reason.code)).toEqual(['other_payment_same_amount', 'notice_released']);
  });

  /** La transferencia de Ana, registrada en otra parte y sin enlazar su aviso. */
  const reservation = (number: string) =>
    db.lodging_reservations.create({
      data: {
        store_id: storeId, reservation_number: number, customer_id: userId,
        arrival_date: new Date('2027-07-01'), departure_date: new Date('2027-07-02'),
      },
    });
  const routeStop = async (tag: string, data: Record<string, unknown>) => {
    const route = await db.dispatch_routes.create({
      data: { store_id: storeId, route_number: tag, planned_date: new Date() },
    });
    const note = await db.dispatch_notes.create({
      data: { store_id: storeId, customer_id: userId, customer_name: 'Ana', dispatch_number: tag },
    });
    return db.dispatch_route_stops.create({
      data: {
        route_id: route.id, dispatch_note_id: note.id, stop_sequence: 1, status: 'delivered', result: 'delivered',
        settled_at: new Date(), ...data,
      },
    });
  };
  const origins: Array<[string, (amount: number, tag: string) => Promise<unknown>]> = [
    ['abono de un separado', async (amount, tag) =>
      db.layaway_plans.create({
        data: {
          store_id: storeId, customer_id: userId, plan_number: tag, total_amount: amount, remaining_amount: 0, num_installments: 1,
          layaway_payments: { create: [{ amount, state: 'succeeded', store_payment_method_id: transferId }] },
        },
      })],
    ['abono de Cuentas por cobrar', async (amount) =>
      db.accounts_receivable.create({
        data: {
          store_id: storeId, organization_id: organizationId, customer_id: userId, source_type: 'manual',
          original_amount: amount, balance: 0, issue_date: new Date(), due_date: new Date(),
          ar_payments: { create: [{ amount, payment_date: new Date(), payment_method: 'bank_transfer' }] },
        },
      })],
    ['pago de hospedaje', async (amount, tag) =>
      db.lodging_reservation_payments.create({
        data: {
          store_id: storeId, reservation_id: (await reservation(tag)).id, amount, method: 'bank_transfer',
          status: 'completed', paid_at: new Date(),
        },
      })],
    ['depósito de hospedaje', async (amount, tag) =>
      db.lodging_deposits.create({
        data: { store_id: storeId, reservation_id: (await reservation(tag)).id, amount, kind: 'received', method: 'bank_transfer' },
      })],
    ['anticipo de un servicio', async (amount, tag) =>
      db.service_deposits.create({
        data: { store_id: storeId, customer_id: userId, amount, kind: 'received', method: 'bank_transfer', request_id: tag },
      })],
    ['recarga de billetera', async (amount) => {
      const wallet = await db.wallets.upsert({
        where: { store_id_customer_id: { store_id: storeId, customer_id: userId } },
        create: { store_id: storeId, organization_id: organizationId, customer_id: userId },
        update: {},
      });
      return db.wallet_transactions.create({
        data: {
          wallet_id: wallet.id, type: 'credit', state: 'completed', amount, balance_before: 0, balance_after: amount,
          reference_type: 'topup', description: 'Top-up via bank_transfer',
        },
      });
    }],
    ['recarga de billetera que todavía no tiene su aviso', async (amount) => {
      const wallet = await db.wallets.findFirstOrThrow({ where: { store_id: storeId } });
      return db.wallet_transactions.create({
        data: {
          wallet_id: wallet.id, type: 'credit', state: 'completed', amount, balance_before: 0, balance_after: amount,
          reference_type: 'topup', description: 'Abono de Ana', metadata: { payment_method: 'bank_transfer' },
        },
      });
    }],
    ...(['refunded', 'partially_refunded'] as const).map((state): [string, (amount: number) => Promise<unknown>] => [
      `pago de otra orden en estado ${state}`,
      async (amount) => {
        const other = await pendingTransfer(amount);
        return db.payments.update({ where: { id: other.paymentId }, data: { state } });
      },
    ]),
    ['abono inicial de un crédito, sin medio de pago guardado', async (amount) => {
      const other = await pendingTransfer(amount);
      return db.payments.update({
        where: { id: other.paymentId },
        data: { state: 'succeeded', store_payment_method_id: null, bank_account_id: null, gateway_response: { payment_type: 'direct' } },
      });
    }],
    ['transferencia pedida desde la mesa, con la cuenta abierta', async (amount) => {
      const other = await pendingTransfer(amount);
      await db.payments.update({ where: { id: other.paymentId }, data: { bank_account_id: null } });
      return db.orders.update({ where: { id: other.orderId }, data: { state: 'draft', channel: 'pos' } });
    }],
    ['transferencia de una mesa que ve «Total con propina»', async (amount) => {
      const other = await pendingTransfer(amount - 10_000);
      await db.payments.update({
        where: { id: other.paymentId },
        data: { bank_account_id: null, gateway_response: { method_type: 'bank_transfer', suggested_tip: 10_000 } },
      });
      return db.orders.update({ where: { id: other.orderId }, data: { state: 'draft', channel: 'pos' } });
    }],
    ['transferencia pedida desde la mesa hace una hora y confirmada después del aviso', async (amount) => {
      const other = await pendingTransfer(amount);
      await db.payments.update({
        where: { id: other.paymentId },
        data: { state: 'succeeded', bank_account_id: null, created_at: new Date(Date.now() - 3600_000), paid_at: new Date() },
      });
      return db.orders.update({ where: { id: other.orderId }, data: { state: 'processing', channel: 'pos' } });
    }],
    ...([
      ['por transferencia', { payment_method: 'transfer' }],
      ['en efectivo y transferencia', { payment_method: 'mixed' }],
    ] as const).map(([how, data]): [string, (amount: number, tag: string) => Promise<unknown>] => [
      `remisión sin orden cobrada en ruta ${how}`,
      (amount, tag) => routeStop(tag, data.payment_method === 'mixed'
        ? { ...data, collected_amount: amount + 5_000, payment_breakdown: { cash: 5_000, transfer: amount } }
        : { ...data, collected_amount: amount }),
    ]),
    ['comprobante rechazado', async (amount) => {
      const other = await pendingTransfer(amount);
      return db.payment_validation_records.create({
        data: { store_id: storeId, source_type: 'order_payment', source_id: other.paymentId, status: 'rejected', rejected_at: new Date() },
      });
    }],
    ['pedido cancelado a las 2 horas con su pago', async (amount) => {
      const other = await pendingTransfer(amount);
      await db.payments.update({
        where: { id: other.paymentId },
        data: { state: 'cancelled', created_at: new Date(Date.now() - 5 * 3600_000) },
      });
      return db.orders.update({ where: { id: other.orderId }, data: { state: 'cancelled' } });
    }],
    ...([
      ['confirmado después del aviso', 'succeeded'],
      ['todavía por validar', 'pending'],
      ['cancelado después del aviso', 'cancelled'],
    ] as const).map(([how, state]): [string, (amount: number) => Promise<unknown>] => [
      `pedido de hace 96 horas ${how}`,
      async (amount) => {
        const other = await pendingTransfer(amount);
        const now = new Date();
        return db.payments.update({
          where: { id: other.paymentId },
          data: { state, created_at: new Date(Date.now() - 96 * 3600_000), updated_at: now, paid_at: state === 'succeeded' ? now : null },
        });
      },
    ]),
    ['abono de Cuentas por cobrar escrito por Vex como «transferencia»', async (amount) =>
      db.accounts_receivable.create({
        data: {
          store_id: storeId, organization_id: organizationId, customer_id: userId, source_type: 'manual',
          original_amount: amount, balance: 0, issue_date: new Date(), due_date: new Date(),
          ar_payments: { create: [{ amount, payment_date: new Date(), payment_method: 'transferencia' }] },
        },
      })],
    ['anticipo enviado hace 96 horas y confirmado después del aviso', async (amount, tag) =>
      db.payment_requests.create({
        data: {
          store_id: storeId, public_token_hash: `${run}-${tag}`, purpose: 'booking', amount, description: 'Anticipo',
          status: 'paid', transfer_submitted_at: new Date(Date.now() - 96 * 3600_000), paid_at: new Date(), confirmed_at: new Date(),
        },
      })],
    ['anticipo con el comprobante rechazado', async (amount, tag) =>
      db.payment_requests.create({
        data: {
          store_id: storeId, public_token_hash: `${run}-${tag}`, purpose: 'booking', amount, description: 'Anticipo',
          status: 'pending', transfer_submitted_at: new Date(), rejection_reason: 'No llega',
        },
      })],
  ];

  it.each(origins)('el aviso de un cobro igual no valida el pago de otro cliente: %s', async (_name, charge) => {
    const amount = nextAmount();
    await bankNotice(amount);
    await charge(amount, `T${run % 1_000_000}-${sequence}`);
    const { paymentId, ref } = await pendingTransfer(amount);
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    expect(await paymentState(paymentId)).toBe('pending');
    const decision = await asOwner(() => server().explain(ref));
    expect(decision?.reasons.map((reason) => reason.code)).toEqual(['other_payment_same_amount']);
  });

  describe.each([
    ['tolerancia de $100', 100, 50, 102],
    ['tolerancia 0 y centavos', 0, 0.4, 2],
  ])('valor parecido, %s', (_name, tolerance, inside, beyond) => {
    const setTolerance = (value: number) =>
      db.payment_assistant_settings.update({ where: { store_id: storeId }, data: { amount_tolerance_abs: value } });
    beforeAll(() => setTolerance(tolerance));
    afterAll(() => setTolerance(0));

    it.each(origins)('frena dentro del rango y no fuera: %s', async (_origin, charge) => {
      for (const [difference, validates] of [[inside, false], [-inside, false], [beyond, true], [-beyond, true]] as const) {
        const amount = nextAmount();
        await bankNotice(amount);
        await charge(amount + difference, `T${run % 1_000_000}-${sequence}`);
        const { paymentId, ref } = await pendingTransfer(amount);
        if (!validates) {
          const decision = await asOwner(() => server().explain(ref));
          expect(decision?.reasons.map((reason) => reason.code)).toEqual(['other_payment_same_amount']);
        }
        expect(await asOwner(() => server().validateOne(ref))).toBe(validates);
        expect(await paymentState(paymentId)).toBe(validates ? 'succeeded' : 'pending');
      }
    });
  });

  it('dos tiendas con la misma cuenta: el dinero de una no valida el pago de la otra', async () => {
    const amount = nextAmount();
    await bankNotice(amount);
    const { paymentId, ref } = await pendingTransfer(amount);
    const south = await db.stores.create({ data: { name: `Sur ${run}`, slug: `sur-${run}`, organization_id: organizationId } });
    const codes = async () => (await asOwner(() => server().explain(ref)))?.reasons.map((reason) => reason.code);
    const share = (data: { store_id: number | null; available_in_all_stores: boolean }) =>
      db.bank_accounts.update({ where: { id: accountId }, data });

    // De la organización, para todas las tiendas.
    await share({ store_id: null, available_in_all_stores: true });
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    expect(await codes()).toEqual(['shared_account']);
    // Asignada a la otra tienda.
    await share({ store_id: null, available_in_all_stores: false });
    const assignment = await db.bank_account_stores.create({
      data: { bank_account_id: accountId, store_id: south.id, organization_id: organizationId },
    });
    expect(await codes()).toEqual(['shared_account']);
    await db.bank_account_stores.delete({ where: { id: assignment.id } });
    // Registrada aparte por la otra tienda, con el mismo número.
    await share({ store_id: storeId, available_in_all_stores: true });
    const copy = await db.bank_accounts.create({
      data: { organization_id: organizationId, store_id: south.id, name: 'Ahorros', account_number: `00000-${LAST4}`, bank_name: 'Bancolombia' },
    });
    expect(await codes()).toEqual(['shared_account']);
    expect(await paymentState(paymentId)).toBe('pending');

    // Solo de esta tienda otra vez: se valida.
    await db.bank_accounts.update({ where: { id: copy.id }, data: { status: 'inactive' } });
    expect(await asOwner(() => server().validateOne(ref))).toBe(true);
  });

  it('la misma cuenta registrada dos veces en la tienda es una sola cuenta', async () => {
    const amount = nextAmount();
    await bankNotice(amount);
    const copy = await db.bank_accounts.create({
      data: { organization_id: organizationId, store_id: storeId, name: 'Copia', account_number: `000-00${LAST4}`, bank_name: 'Bancolombia' },
    });
    const other = await pendingTransfer(amount);
    await db.payments.update({
      where: { id: other.paymentId },
      data: { state: 'succeeded', paid_at: new Date(), bank_account_id: copy.id },
    });
    const { ref } = await pendingTransfer(amount);
    const decision = await asOwner(() => server().explain(ref));
    expect(decision?.reasons.map((reason) => reason.code)).toEqual(['other_payment_same_amount']);

    // Con otro número es otra cuenta: ese cobro no frena.
    await db.bank_accounts.update({ where: { id: copy.id }, data: { account_number: '00009999' } });
    expect(await asOwner(() => server().validateOne(ref))).toBe(true);
  });

  it('la copia de un aviso que alguien descartó no valida', async () => {
    const amount = nextAmount();
    const notice = await bankNotice(amount);
    const copy = await bankNotice(amount);
    await db.bank_payment_notices.update({
      where: { id: copy.id },
      data: { status: 'discarded', status_reason: 'manual', occurred_at: notice.occurred_at },
    });
    const { ref } = await pendingTransfer(amount);
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    const decision = await asOwner(() => server().explain(ref));
    expect(decision?.reasons.map((reason) => reason.code)).toEqual(['repeated_notice']);
  });

  it('con el cupón de la orden agotado no cobra y dice por qué', async () => {
    const amount = nextAmount();
    await bankNotice(amount);
    const { orderId, paymentId, ref } = await pendingTransfer(amount);
    const coupon = await db.coupons.create({
      data: {
        store_id: storeId, code: `C${run}`, name: 'Cupón', discount_type: 'FIXED_AMOUNT', discount_value: 1000,
        max_uses: 1, current_uses: 1, valid_from: new Date(Date.now() - 86_400_000), valid_until: new Date(Date.now() + 86_400_000),
      },
    });
    await db.orders.update({ where: { id: orderId }, data: { coupon_id: coupon.id } });
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    expect(await paymentState(paymentId)).toBe('pending');
    const decision = await asOwner(() => server().explain(ref));
    expect(decision?.reasons.map((reason) => reason.code)).toEqual(['coupon_exhausted']);

    // Con un cupo más, el mismo pago se valida y el uso queda contado una vez.
    await db.coupons.update({ where: { id: coupon.id }, data: { max_uses: 2 } });
    expect(await asOwner(() => server().validateOne(ref))).toBe(true);
    expect(await db.coupons.findUniqueOrThrow({ where: { id: coupon.id } })).toMatchObject({ current_uses: 2 });
  });

  it('una recarga o una ruta en efectivo, o una reserva pagada desde su página, no frenan', async () => {
    const amount = nextAmount();
    await bankNotice(amount);
    const wallet = await db.wallets.findFirstOrThrow({ where: { store_id: storeId } });
    await db.wallet_transactions.create({
      data: {
        wallet_id: wallet.id, type: 'credit', state: 'completed', amount, balance_before: 0, balance_after: amount,
        reference_type: 'topup', description: 'Top-up via cash',
      },
    });
    // QUI-1499: escrita a mano, pero con su medio guardado.
    await db.wallet_transactions.create({
      data: {
        wallet_id: wallet.id, type: 'credit', state: 'completed', amount, balance_before: 0, balance_after: amount,
        reference_type: 'topup', description: 'Abono de Ana', metadata: { payment_method: 'cash' },
      },
    });
    await db.lodging_reservation_payments.create({
      data: {
        store_id: storeId, reservation_id: (await reservation(`P${run % 1_000_000}`)).id, amount, method: 'bank_transfer',
        status: 'completed', paid_at: new Date(), transaction_id: 'payment_request:1',
      },
    });
    await routeStop(`E${run % 1_000_000}`, { payment_method: 'cash', collected_amount: amount });
    const { ref } = await pendingTransfer(amount);
    expect(await asOwner(() => server().validateOne(ref))).toBe(true);
  });

  it('QUI-1464: con la automática en pausa, aceptar el aviso guarda una sola aceptación y cuenta desde ahora', async () => {
    await db.payment_disclaimer_acceptances.deleteMany({ where: { store_id: storeId } });
    const old = new Date(Date.now() - 3600_000);
    await db.payment_assistant_settings.update({
      where: { store_id: storeId }, data: { enabled: true, mode: 'auto', auto_enabled_at: old, auto_enabled_by_user_id: null },
    });
    expect(await asOwner(() => disclaimer.get())).toMatchObject({ pending: true, acceptance: null });
    expect([...(await disclaimer.acceptedStores([storeId]))]).toEqual([]);

    await Promise.all([1, 2].map(() => asOwner(() => disclaimer.accept(PAYMENT_DISCLAIMER.version))));
    const rows = await db.payment_disclaimer_acceptances.findMany({ where: { store_id: storeId } });
    expect(rows).toEqual([
      expect.objectContaining({ version: PAYMENT_DISCLAIMER.version, text: PAYMENT_DISCLAIMER_TEXT, accepted_by_user_id: userId }),
    ]);
    const row = await db.payment_assistant_settings.findUniqueOrThrow({ where: { store_id: storeId } });
    expect(row.auto_enabled_by_user_id).toBe(userId);
    expect(row.auto_enabled_at!.getTime()).toBeGreaterThan(old.getTime());
    expect([...(await disclaimer.acceptedStores([storeId]))]).toEqual([storeId]);
    expect(await asOwner(() => disclaimer.get())).toMatchObject({ pending: false, acceptance: { accepted_by: 'Dueño Prueba' } });
  });

  it('QUI-1522: sin comprobante que la IA revise no valida, y activar enciende la IA', async () => {
    const amount = nextAmount();
    await bankNotice(amount);
    const { paymentId, ref } = await pendingTransfer(amount);
    await db.payments.update({ where: { id: paymentId }, data: { receipt_s3_key: null } });
    expect(await asOwner(() => server().validateOne(ref))).toBe(false);
    expect((await asOwner(() => server().explain(ref)))?.reasons.map((reason) => reason.code)).toEqual(['receipt_missing']);
    expect(await paymentState(paymentId)).toBe('pending');

    const where = { store_id: storeId };
    await db.payment_assistant_settings.update({ where, data: { enabled: true, mode: 'indicator', ai_enabled: false } });
    await asOwner(() => settings.update({ mode: 'auto', ...accepted }));
    expect(await db.payment_assistant_settings.findUniqueOrThrow({ where })).toMatchObject({ mode: 'auto', ai_enabled: true });
    await expect(asOwner(() => settings.update({ ai_enabled: false }))).rejects.toMatchObject({ errorCode: 'PAYVAL_AUTO_REQUIRES_AI' });
  });

  it('QUI-1464: activar deja la aceptación guardada; con otra versión no activa ni guarda', async () => {
    await db.payment_disclaimer_acceptances.deleteMany({ where: { store_id: storeId } });
    await db.payment_assistant_settings.update({ where: { store_id: storeId }, data: { enabled: true, mode: 'indicator' } });
    await expect(
      asOwner(() => settings.update({ mode: 'auto', ...accepted, disclaimer_version: PAYMENT_DISCLAIMER.version + 1 })),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_DISCLAIMER_REQUIRED' });
    expect(await db.payment_disclaimer_acceptances.count({ where: { store_id: storeId } })).toBe(0);
    await asOwner(() => settings.update({ mode: 'auto', ...accepted }));
    expect(await db.payment_disclaimer_acceptances.count({ where: { store_id: storeId } })).toBe(1);
  });

  it('activar el modo y apagar el asistente a la vez nunca deja «apagado + automático»', async () => {
    for (let round = 0; round < 8; round++) {
      await db.payment_assistant_settings.update({ where: { store_id: storeId }, data: { enabled: true, mode: 'indicator' } });
      await Promise.allSettled([
        asOwner(() => settings.update({ mode: 'auto', ...accepted })),
        asOwner(() => settings.update({ enabled: false })),
      ]);
      expect(await db.payment_assistant_settings.findUniqueOrThrow({ where: { store_id: storeId } })).toMatchObject({
        enabled: false, mode: 'indicator',
      });
    }
  });
});
