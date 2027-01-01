import { RequestContextService } from '@common/context/request-context.service';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { PaymentAutoValidationJob } from './payment-auto-validation.job';
import { PaymentAutoValidationService } from './payment-auto-validation.service';

jest.mock('../../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class {},
  isManualConfirmationPending: (p: any) => p?.state === 'pending',
}));
jest.mock('../../payment-requests/payment-requests.service', () => ({ PaymentRequestsService: class {} }));
jest.mock('../../notifications/notifications.service', () => ({ NotificationsService: class {} }));

const STORE = 7;
const REF = 'order_payment:10';
const ACTIVATED = new Date('2027-06-01T10:00:00Z');
const REGISTERED = new Date('2027-06-01T11:00:00Z');
const NOTICE_AT = new Date('2027-06-01T11:03:00Z');
/** Tablas con `store_id`: dentro de la transacción toda lectura debe llevarlo. */
const STORE_TABLES = [
  'payment_assistant_settings', 'payment_requests', 'coupons', 'payment_validation_records', 'payment_validation_events',
  'bank_payment_notices', 'bank_payment_notice_uses', 'payment_ai_analyses',
  'service_deposits', 'lodging_deposits', 'lodging_reservation_payments',
];
/** Sin `store_id` propio: el alcance va por su dueño. */
const OWNED_TABLES: Record<string, string> = {
  layaway_payments: 'layaway_plan', ar_payments: 'accounts_receivable', wallet_transactions: 'wallet',
  dispatch_route_stops: 'dispatch_note',
};
const OUTSIDE_ORDERS = [...Object.keys(OWNED_TABLES), 'service_deposits', 'lodging_deposits', 'lodging_reservation_payments'];

/** Aplica el filtro de valor de la consulta, como lo haría la base. */
const fits = (filter: any, amount = 150_000) => amount >= filter.gte && amount <= filter.lte;
/** Por su valor, o por menos si la mesa sugirió propina. */
const fitsPayment = ([own, tipped]: any[], { amount = 150_000, gateway_response }: any) =>
  fits(own.amount, amount) || (amount < tipped.amount.lt && gateway_response?.suggested_tip > tipped.gateway_response.gt);
/** ¿La fila cumple alguna de las opciones de alcance (fechas y estados) de la consulta? */
const reaches = (options: any[], row: any) =>
  options.some((option) =>
    Object.entries<any>(option).every(([field, rule]) =>
      typeof rule === 'string' ? row[field] === rule
        : rule.in ? rule.in.includes(row[field])
          : !!row[field] && row[field] >= rule.gte));
/** El filtro propio de la consulta: `storeScopedTx` lo envuelve en `AND` con la tienda. */
const ownFilter = (where: any) => (where.AND?.[1]?.store_id === STORE ? where.AND[0] : where);

/** Lectura y análisis de IA terminados del comprobante, para el aviso 1. */
const reviewed = () => {
  const row = { status: 'done', attempts: 1, manual: false, receipt_sha256: 'a', created_at: REGISTERED, updated_at: REGISTERED };
  return [
    { ...row, kind: 'classification', notice_id: 1, verdict: 'CONSISTENT', result: null },
    { ...row, kind: 'receipt_read', notice_id: null, verdict: null, result: { amount: 150_000 } },
  ];
};

/** Tienda en memoria: cruce y acciones REALES; solo el confirmador de órdenes es falso. */
function build() {
  const state = {
    settings: {
      store_id: STORE, enabled: true, ai_enabled: true, mode: 'auto', auto_enabled_at: ACTIVATED,
      window_before_minutes: 10, window_after_minutes: 4320, pos_window_minutes: 15,
      amount_tolerance_abs: 0, amount_tolerance_pct: 0, auto_threshold: 80, auto_max_amount: 2_000_000,
      destination_accounts: [{ bank_account_id: 3 }],
    } as any,
    payment: {
      id: 10, order_id: 910, state: 'pending', amount: 150_000, created_at: REGISTERED, bank_account_id: 3,
      receipt_s3_key: 'comprobante.jpg', receipt_uploaded_at: null,
      orders: { id: 910, state: 'pending_payment', channel: 'ecommerce', users: null },
      store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'MANUAL' } },
    } as any,
    notices: [{
      id: 1, store_id: STORE, status: 'unassigned', parse_status: 'template', signature_verified: true,
      forwarder_authorized: true, amount: 150_000, occurred_at: NOTICE_AT, destination_account_last4: '1234',
      payer_name: null, reference: null, bank: 'bancolombia', status_reason: null,
    }] as any[],
    /** Otras transferencias del mismo valor, en cualquier estado. */
    twins: [] as any[],
    /** Anticipos del mismo valor con comprobante enviado. */
    requests: [] as any[],
    coupon: null as any,
    couponUse: null as any,
    /** Tabla con una transferencia igual cobrada fuera de una orden. */
    outside: null as string | null,
    outsideAmount: 150_000,
    /** Medio escrito en el abono de Cartera. */
    receivableMethod: 'bank_transfer' as string | null,
    order: { active_financial_split_id: null } as any,
    otherPayments: [] as any[],
    uses: [] as any[],
    records: [] as any[],
    events: [] as any[],
    released: null as any,
    storeSettings: {} as any,
    /** Otras tiendas activas de la organización y todas sus cuentas. */
    otherStores: [] as any[],
    accounts: [{ id: 3, store_id: STORE, account_number: '000001234', bank_name: 'Bancolombia', available_in_all_stores: true, store_assignments: [] }] as any[],
    analyses: reviewed() as any[],
    /** Lo que responden el plan y el saldo de IA de la tienda. */
    planIncludes: true,
    aiAllowed: true,
    /** Avisos de pausa ya guardados, de este servidor o de otro. */
    sentPauses: [] as string[],
  };

  const tables: Record<string, any> = {
    payment_assistant_settings: { findFirst: async () => state.settings },
    payments: {
      findFirst: async () => state.payment,
      findMany: async ({ where }: any) =>
        where.state === 'pending' ? (state.payment.state === 'pending' ? [state.payment] : [])
          : state.twins.filter((row) => fitsPayment(where.AND[2].OR, row) && reaches(where.AND[0].OR, row) && where.state.in.includes(row.state) && !(row.state === where.NOT.state && row.order_id === where.NOT.order_id)),
    },
    payment_requests: {
      findMany: async (args: any) => {
        const where = ownFilter(args.where);
        if (where.transfer_submitted_at) {
          return state.requests.filter((row) => fits(where.amount, row.amount) && reaches(where.OR, { transfer_submitted_at: NOTICE_AT, ...row }));
        }
        return state.requests.filter((row) => (JSON.stringify(where).includes('awaiting_confirmation') ? row.status === 'awaiting_confirmation' : !where.status || row.status === where.status));
      },
    },
    coupons: { findFirst: async () => state.coupon },
    coupon_uses: { findFirst: async () => state.couponUse },
    orders: {
      findFirst: async () => ({
        id: 910, store_id: STORE, order_number: 'V-910', grand_total: 150_000, remaining_balance: 150_000,
        payment_form: '1', refunds: [], payments: [{ id: 10, state: 'pending', amount: 150_000 }, ...state.otherPayments], ...state.order,
      }),
    },
    stores: { findFirst: async () => null, findMany: async () => state.otherStores },
    store_settings: { findFirst: async () => ({ settings: state.storeSettings }) },
    bank_accounts: {
      findMany: async ({ where }: any) => state.accounts.filter((a) => !where.id || where.id.in.includes(a.id)),
      findFirst: async () => ({ id: 3, account_number: '000001234', bank_name: 'Bancolombia' }),
    },
    payment_validation_records: {
      findFirst: async () => state.records[0] ?? null,
      findMany: async () => state.records,
      create: async ({ data }: any) => (state.records.push({ id: 50, ...data }), { id: 50 }),
      update: async ({ data }: any) => (Object.assign(state.records[0], data), { id: 50 }),
    },
    payment_validation_events: {
      findFirst: async () => state.released,
      create: async ({ data }: any) => void state.events.push(data),
    },
    bank_payment_notices: {
      findMany: async () => state.notices.filter((n) => ['unassigned', 'untrusted'].includes(n.status)),
      findFirst: async (args: any) => {
        const where = args.where.AND?.[0] ?? args.where;
        return where.id?.not ? (state.notices.find((n) => n.id !== where.id.not && where.status.in.includes(n.status) && (!where.OR || n.status_reason !== 'duplicate_source')) ?? null)
          : (state.notices.find((n) => n.id === where.id) ?? null);
      },
      update: async ({ where, data }: any) => Object.assign(state.notices.find((n) => n.id === where.id), data),
    },
    bank_payment_notice_uses: {
      findFirst: async () => state.uses[0] ?? null,
      findMany: async () => [],
      create: async ({ data }: any) => {
        if (state.uses.length) throw Object.assign(new Error('unique'), { code: 'P2002' });
        state.uses.push(data);
      },
    },
    payment_ai_analyses: { findMany: async () => state.analyses },
    notifications: { findFirst: async ({ where }: any) => state.sentPauses.find((key) => key === where.data.equals) ?? null },
    ...Object.fromEntries(
      OUTSIDE_ORDERS.map((name) => [name, {
        findMany: async (args: any) => {
          const where = ownFilter(args.where);
          const filter = name === 'dispatch_route_stops' ? where.OR[0].collected_amount : where.amount;
          return state.outside === name && fits(filter, state.outsideAmount) ? [{ id: 77, payment_method: state.receivableMethod }] : [];
        },
        findFirst: async (args: any) =>
          state.outside === name && fits(ownFilter(args.where).amount, state.outsideAmount) ? { id: 77 } : null,
      }]),
    ),
  };
  const wrap = (check: (name: string, args: any) => void) =>
    Object.fromEntries(
      Object.entries(tables).map(([name, model]) => [
        name,
        Object.fromEntries(
          Object.entries(model).map(([method, fn]: [string, any]) => [
            method,
            async (args: any) => {
              if (method.startsWith('find')) check(name, args);
              return fn(args);
            },
          ]),
        ),
      ]),
    ) as any;

  const prisma = wrap(() => undefined);
  // Lo ya cobrado sale de la fuente única (QUI-1488); aquí no hay nada.
  prisma.withoutScope = () => ({ $queryRaw: async () => [] });
  const tx = wrap((name, args) => {
    const owner = OWNED_TABLES[name];
    if (owner && args?.where?.[owner]?.store_id !== STORE) throw new Error(`lectura sin tienda dentro de la transacción: ${name}`);
    if (!STORE_TABLES.includes(name)) return;
    const scoped = [args?.where?.store_id, ...(args?.where?.AND ?? []).map((part: any) => part.store_id)];
    if (!scoped.includes(STORE)) throw new Error(`lectura sin tienda dentro de la transacción: ${name}`);
  });
  const locks: string[] = [];
  tx.$queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!Array.isArray(strings)) return [];
    const sql = strings.join('?');
    locks.push(/bank_payment_notices/.test(sql) ? 'notice' : 'settings');
    expect(values).toContain(STORE);
    return /bank_payment_notices/.test(sql) ? state.notices.filter((n) => n.id === values[0]) : [{ id: 1 }];
  });

  const hooks = { beforeLock: () => undefined as void, afterCommit: () => undefined as void };
  // Como el confirmador real, que bloquea la orden: la segunda llamada espera a la primera.
  let orderLock: Promise<unknown> = Promise.resolve();
  const orderFlow = {
    confirmPayment: jest.fn((_orderId: number, opts: any) => {
      const turn = orderLock.then(() => confirmLocked(opts));
      orderLock = turn.catch(() => undefined);
      return turn;
    }),
  };
  const confirmLocked = async (opts: any) => {
    hooks.beforeLock();
    if (state.payment.state !== 'pending') return { payment_confirmation_applied: false };
    const before = { ...state, notices: state.notices.map((n) => ({ ...n })), uses: [...state.uses], records: [...state.records], events: [...state.events] };
    try {
      await opts.automatic.guard(tx);
    } catch (error) {
      Object.assign(state, before);
      throw error;
    }
    state.payment.state = 'succeeded';
    hooks.afterCommit();
    return { payment_confirmation_applied: true };
  };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const events = { emit: jest.fn() };
  const matching = new PaymentMatchingService(prisma);
  const actions = new PaymentValidationActionsService(prisma, orderFlow as any, {} as any, matching, audit as any, undefined, events as any);
  const service = new PaymentAutoValidationService(prisma, matching, actions, notifications as any,
    { isGranted: async (feature: string, id: number) => feature === 'auto_payment_validation' && id === STORE && state.planIncludes } as any,
    { check: async () => ({ allowed: state.aiAllowed }) } as any);
  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated({ is_super_admin: false, is_owner: false, store_id: STORE, organization_id: 1 }, fn);
  return { state, hooks, locks, orderFlow, notifications, audit, events, service, sweep: () => run(() => service.sweepStore()), run };
}

function expectUntouched(t: ReturnType<typeof build>) {
  expect(t.state.uses).toHaveLength(0);
  expect(t.state.records).toHaveLength(0);
  expect(t.state.events).toHaveLength(0);
  expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  expect(t.audit.log).not.toHaveBeenCalled();
}

describe('PaymentAutoValidationService (QUI-1449)', () => {
  it('valida una vez el pago que cumple todo, con registro, historial y aviso en la app', async () => {
    const t = build();
    expect(await t.sweep()).toBe(1);
    expect(t.orderFlow.confirmPayment).toHaveBeenCalledWith(910, expect.objectContaining({ paymentId: 10, manualValidation: true, source: 'job' }));
    expect(t.locks).toEqual(['notice', 'settings']);
    expect(t.state.uses).toEqual([expect.objectContaining({ store_id: STORE, notice_id: 1, source_id: 10, method: 'auto', used_by_user_id: null })]);
    expect(t.state.notices[0].status).toBe('assigned');
    expect(t.state.records[0]).toMatchObject({ store_id: STORE, status: 'validated', validation_source: 'assistant', notice_id: 1, score: 100, validated_by_user_id: null });
    expect(t.state.events.map((e) => e.action)).toEqual(['auto_validated', 'notice_linked']);
    expect(t.state.events[0].reason).toMatch(/^Puntaje 100\. Valor exacto/);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment.validated', newValues: { status: 'validated', validation_source: 'assistant' } }));
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledWith(
      STORE, 'payment_auto_validated', expect.any(String), expect.stringContaining('#V-910'),
      { ref: REF, route: `/admin/payments/detail/${REF}` },
    );

    // Con la orden cobrada, para que el equipo que recibió la transferencia saque su ticket.
    expect(t.events.emit).toHaveBeenCalledWith('payment_validation.confirmed', expect.objectContaining({
      source: 'assistant', ticket: { order_id: 910, payment_id: 10 },
    }));

    // El siguiente barrido ya no hace nada.
    expect(await t.sweep()).toBe(0);
    expect(t.orderFlow.confirmPayment).toHaveBeenCalledTimes(1);
  });

  it('la copia que llegó por otro correo no es otro cobro: valida una vez (QUI-1467)', async () => {
    const t = build();
    t.state.notices.push({ ...t.state.notices[0], id: 2, status: 'discarded', status_reason: 'duplicate_source' });
    expect(await t.sweep()).toBe(1);
    expect(t.state.uses).toEqual([expect.objectContaining({ notice_id: 1 })]);
  });

  it('el aviso llega después del pago: espera y lo valida al llegar', async () => {
    const t = build();
    const [notice] = t.state.notices.splice(0);
    expect(await t.sweep()).toBe(0);
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ status: 'waiting', reasons: [{ code: 'no_notice' }] });
    t.state.notices.push(notice);
    expect(await t.sweep()).toBe(1);
  });

  it.each<[string, (s: ReturnType<typeof build>['state']) => void]>([
    ['opción apagada', (s) => { s.settings.mode = 'indicator'; }],
    ['pago anterior a la activación', (s) => { s.payment.created_at = new Date(ACTIVATED.getTime() - 1000); }],
    ['orden cancelada', (s) => { s.payment.orders.state = 'cancelled'; }],
    ['pago sin cuenta de destino', (s) => { s.payment.bank_account_id = null; }],
    ['aviso no confiable', (s) => { s.notices[0].status = 'untrusted'; }],
    ['aviso sin firma', (s) => { s.notices[0].signature_verified = false; }],
    ['valor dentro de la tolerancia, no exacto', (s) => { s.settings.amount_tolerance_abs = 100; s.notices[0].amount = 149_950; }],
    ['valor sobre el tope', (s) => { s.settings.auto_max_amount = 149_999; }],
    ['puntaje bajo el umbral', (s) => { s.notices[0].occurred_at = new Date(REGISTERED.getTime() + 5 * 3600_000); }],
    ['dos avisos iguales sin usar', (s) => { s.notices.push({ ...s.notices[0], id: 2 }); }],
    ['aviso repetido ya usado', (s) => { s.notices.push({ ...s.notices[0], id: 2, status: 'assigned' }); }],
    ['copia de un aviso que alguien descartó', (s) => { s.notices.push({ ...s.notices[0], id: 2, status: 'discarded' }); }],
    ['aviso liberado por una reversión', (s) => { s.released = { id: 1 }; }],
    ['otra transferencia igual cobrada sin aviso', (s) => {
      s.twins = [{ id: 11, state: 'succeeded', created_at: REGISTERED, bank_account_id: null, orders: { channel: 'pos' } }];
    }],
    ['otra transferencia igual registrada horas después del aviso', (s) => {
      s.twins = [{ id: 11, state: 'succeeded', created_at: new Date(NOTICE_AT.getTime() + 5 * 3600_000), bank_account_id: 3, orders: { channel: 'pos' } }];
    }],
    ['otra transferencia igual en espera de confirmar, en una mesa abierta', (s) => {
      s.twins = [{ id: 11, order_id: 911, state: 'pending', created_at: new Date(NOTICE_AT.getTime() - 3600_000), bank_account_id: null, orders: { channel: 'pos' } }];
    }],
    ...([['después del aviso', 5], ['poco antes del aviso', -10]] as const).map(([when, minutes]): [string, (s: ReturnType<typeof build>['state']) => void] => [
      `otra transferencia igual pedida en una mesa hace una hora y confirmada ${when}`,
      (s) => {
        s.twins = [{
          id: 11, order_id: 911, state: 'succeeded', bank_account_id: null, orders: { channel: 'pos' },
          created_at: new Date(NOTICE_AT.getTime() - 3600_000), paid_at: new Date(NOTICE_AT.getTime() + minutes * 60_000),
        }];
      },
    ]),
    ['cobro igual sin medio de pago guardado', (s) => {
      s.twins = [{ id: 11, state: 'succeeded', created_at: REGISTERED, bank_account_id: null, store_payment_method_id: null, gateway_response: { payment_type: 'direct' }, orders: { channel: 'pos' } }];
    }],
    ['cuenta de la organización disponible en todas las tiendas', (s) => {
      s.otherStores = [{ id: 8 }];
      s.accounts[0].store_id = null;
    }],
    ['cuenta de la organización asignada a dos tiendas', (s) => {
      s.otherStores = [{ id: 8 }];
      Object.assign(s.accounts[0], { store_id: null, available_in_all_stores: false, store_assignments: [{ store_id: STORE }, { store_id: 8 }] });
    }],
    ['la misma cuenta registrada aparte en otra tienda', (s) => {
      s.otherStores = [{ id: 8 }];
      s.accounts.push({ ...s.accounts[0], id: 4, store_id: 8, account_number: '00000-1234' });
    }],
    ['otra transferencia igual con el comprobante rechazado', (s) => {
      s.twins = [{ id: 11, order_id: 911, state: 'pending', created_at: REGISTERED, bank_account_id: 3, orders: { channel: 'ecommerce' } }];
    }],
    ['otra transferencia igual cancelada con su pedido', (s) => {
      s.twins = [{ id: 11, order_id: 911, state: 'cancelled', created_at: new Date(NOTICE_AT.getTime() - 5 * 3600_000), bank_account_id: 3, orders: { channel: 'ecommerce' } }];
    }],
    ...['pending', 'expired', 'cancelled'].map((status): [string, (s: ReturnType<typeof build>['state']) => void] => [
      `anticipo igual con comprobante enviado y ahora en ${status}`, (s) => { s.requests = [{ id: 21, status }]; },
    ]),
    ['cupón de la orden sin usos disponibles', (s) => { s.order = { coupon_id: 4 }; s.coupon = { current_uses: 5, max_uses: 5 }; }],
    ...OUTSIDE_ORDERS.map((name): [string, (s: ReturnType<typeof build>['state']) => void] => [
      `transferencia igual cobrada en ${name}`, (s) => { s.outside = name; },
    ]),
    ['orden dividida en cuentas', (s) => { s.order = { active_financial_split_id: 5 }; }],
    ['contra entrega sin recibir en la orden', (s) => {
      s.otherPayments = [{ id: 12, state: 'pending', store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'ON_DELIVERY' } } }];
    }],
    ['cobro en línea sin confirmar en la orden', (s) => {
      s.otherPayments = [{ id: 12, state: 'pending', gateway_response: { payment_type: 'online' }, store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } } }];
    }],
    ['aviso ya reservado por una validación a mano', (s) => { s.uses.push({ id: 9 }); }],
    ['inventario de la bodega de la caja', (s) => { s.storeSettings = { inventory: { pos_stock_scope: 'register_location' } }; }],
  ])('deja el pago por validar: %s', async (_name, change) => {
    const t = build();
    change(t.state);
    expect(await t.sweep()).toBe(0);
    expect(t.orderFlow.confirmPayment).not.toHaveBeenCalled();
    expect(t.state.payment.state).toBe('pending');
  });

  // El aviso de Ana ($150.000) también cruza con su cobro si vale casi lo mismo.
  const near: Array<[string, Record<string, number>, number, number]> = [
    ['tolerancia de $100', { amount_tolerance_abs: 100 }, 150_050, 150_101],
    ['tolerancia 0 y centavos', {}, 150_000.4, 150_002],
    ['tolerancia de 0,5 % sobre el valor del otro cobro', { amount_tolerance_pct: 0.5 }, 150_753, 150_755],
  ];
  describe.each(near)('otro cobro de valor parecido, %s', (_name, tolerance, inside, beyond) => {
    it.each<[string, (s: ReturnType<typeof build>['state'], amount: number) => void]>([
      ['confirmado sin su aviso', (s, amount) => {
        s.twins = [{ id: 11, order_id: 911, state: 'succeeded', amount, created_at: REGISTERED, bank_account_id: 3, orders: { channel: 'ecommerce' } }];
      }],
      ['anticipo con comprobante enviado', (s, amount) => { s.requests = [{ id: 21, status: 'pending', amount }]; }],
      ...OUTSIDE_ORDERS.map((name): [string, (s: ReturnType<typeof build>['state'], amount: number) => void] => [
        `cobrado en ${name}`, (s, amount) => { Object.assign(s, { outside: name, outsideAmount: amount }); },
      ]),
    ])('%s: frena dentro del rango y no fuera', async (_origin, charge) => {
      const t = build();
      Object.assign(t.state.settings, tolerance);
      charge(t.state, inside);
      expect(await t.sweep()).toBe(0);
      expect(await t.run(() => t.service.explain(REF))).toMatchObject({ reasons: [{ code: 'other_payment_same_amount' }] });
      expectUntouched(t);
      charge(t.state, beyond);
      expect(await t.sweep()).toBe(1);
    });
  });

  it('confirmar tarde la transferencia de una mesa no libera su aviso para el pago de otro cliente', async () => {
    const t = build();
    const table: any = {
      id: 11, order_id: 911, state: 'pending', bank_account_id: null, orders: { channel: 'pos' },
      created_at: new Date(NOTICE_AT.getTime() - 40 * 60_000), paid_at: null,
    };
    t.state.twins = [table];
    expect(await t.sweep()).toBe(0);
    Object.assign(table, { state: 'succeeded', paid_at: new Date(NOTICE_AT.getTime() + 5 * 60_000) });
    expect(await t.sweep()).toBe(0);
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ reasons: [{ code: 'other_payment_same_amount' }] });
    expectUntouched(t);
  });

  it.each([
    ['por validar', { state: 'pending' }],
    ['confirmada a mano sin su aviso', { state: 'succeeded', paid_at: NOTICE_AT }],
  ])('una mesa a la que se le mostró «Total con propina» también espera ese dinero: %s', async (_name, how) => {
    const t = build();
    const table = {
      id: 11, order_id: 911, bank_account_id: null, orders: { channel: 'pos' }, created_at: REGISTERED,
      amount: 136_364, gateway_response: { suggested_tip: 13_636 }, ...how,
    };
    t.state.twins = [table];
    expect(await t.sweep()).toBe(0);
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ reasons: [{ code: 'other_payment_same_amount' }] });
    expectUntouched(t);
    // Con otra propina, el total de la mesa ya no es el del aviso.
    t.state.twins = [{ ...table, gateway_response: { suggested_tip: 10_000 } }];
    expect(await t.sweep()).toBe(1);
  });

  const DAYS_AGO = new Date(NOTICE_AT.getTime() - 96 * 3600_000);
  const AFTER = new Date(NOTICE_AT.getTime() + 2 * 60_000);
  const old = { id: 11, order_id: 911, bank_account_id: 3, created_at: DAYS_AGO, updated_at: DAYS_AGO, paid_at: null, orders: { channel: 'ecommerce' } };
  it.each<[string, (s: ReturnType<typeof build>['state']) => void]>([
    ['confirmado 2 minutos después del aviso', (s) => { s.twins = [{ ...old, state: 'succeeded', paid_at: AFTER }]; }],
    ['todavía por validar', (s) => { s.twins = [{ ...old, state: 'pending' }]; }],
    ['cancelado después del aviso', (s) => { s.twins = [{ ...old, state: 'cancelled', updated_at: AFTER }]; }],
    ['de hace una hora, con la ventana de la tienda en 0', (s) => {
      Object.assign(s.settings, { window_after_minutes: 0 });
      s.notices[0].occurred_at = REGISTERED;
      s.twins = [{ ...old, created_at: new Date(REGISTERED.getTime() - 3600_000), state: 'succeeded', paid_at: AFTER }];
    }],
    ['anticipo confirmado después del aviso', (s) => { s.requests = [{ id: 21, status: 'paid', transfer_submitted_at: DAYS_AGO, updated_at: AFTER }]; }],
    ['anticipo con el comprobante rechazado', (s) => { s.requests = [{ id: 21, status: 'pending', transfer_submitted_at: DAYS_AGO, updated_at: DAYS_AGO }]; }],
  ])('un cobro igual pedido antes de la ventana también frena: %s', async (_name, change) => {
    const t = build();
    change(t.state);
    expect(await t.sweep()).toBe(0);
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ reasons: [{ code: 'other_payment_same_amount' }] });
    expectUntouched(t);
  });

  it('un cobro igual pedido, cobrado o cancelado hace 96 horas no frena', async () => {
    const t = build();
    t.state.twins = [
      { ...old, state: 'succeeded', paid_at: DAYS_AGO },
      { ...old, id: 12, state: 'cancelled' },
    ];
    t.state.requests = [{ id: 21, status: 'paid', transfer_submitted_at: DAYS_AGO, updated_at: DAYS_AGO }];
    expect(await t.sweep()).toBe(1);
  });

  it.each<[string | null, number]>([
    ['transferencia', 0], ['Transferencia Bancaria', 0], ['Nequi', 0], ['efectivo y transferencia', 0], ['', 0], [null, 0],
    ['cash', 1], [' Efectivo ', 1], ['en efectivo', 1], ['card', 1], ['Tarjeta débito', 1], ['credit_card', 1], ['datáfono', 1], ['check', 1],
  ])('abono de Cartera con el medio «%s»: valida %i', async (method, validated) => {
    const t = build();
    Object.assign(t.state, { outside: 'ar_payments', receivableMethod: method });
    expect(await t.sweep()).toBe(validated);
  });

  it.each([['con guiones', '000-001234', 0], ['sin ceros', '1234', 0], ['otro número', '000009999', 1]])(
    'cobro igual contra otra cuenta registrada en la tienda, %s (%s): valida %i',
    async (_name, account_number, validated) => {
      const t = build();
      t.state.accounts.push({ ...t.state.accounts[0], id: 8, account_number: account_number as string });
      t.state.twins = [{ id: 12, order_id: 912, state: 'succeeded', created_at: REGISTERED, bank_account_id: 8, orders: { channel: 'ecommerce' } }];
      expect(await t.sweep()).toBe(validated);
    },
  );

  it('un cobro igual en caja muy anterior al aviso, o a otra cuenta, no lo frena', async () => {
    const t = build();
    t.state.twins = [
      { id: 11, state: 'succeeded', created_at: new Date(NOTICE_AT.getTime() - 3600_000), bank_account_id: 3, orders: { channel: 'pos' } },
      {
        id: 13, state: 'succeeded', bank_account_id: 3, orders: { channel: 'pos' },
        created_at: new Date(NOTICE_AT.getTime() - 3600_000), paid_at: new Date(NOTICE_AT.getTime() - 1800_000),
      },
      { id: 12, state: 'succeeded', created_at: REGISTERED, bank_account_id: 8, orders: { channel: 'ecommerce' } },
    ];
    expect(await t.sweep()).toBe(1);
  });

  it.each<[string, (s: ReturnType<typeof build>['state']) => void]>([
    ['cuenta propia, con otras tiendas en la organización', (s) => {
      s.otherStores = [{ id: 8 }];
      s.accounts.push({ ...s.accounts[0], id: 4, store_id: 8, account_number: '999991234' });
    }],
    ['cuenta de la organización, con una sola tienda', (s) => { s.accounts[0].store_id = null; }],
    ['cuenta de la organización asignada solo a esta tienda', (s) => {
      s.otherStores = [{ id: 8 }];
      Object.assign(s.accounts[0], { store_id: null, available_in_all_stores: false, store_assignments: [{ store_id: STORE }] });
    }],
    ...[
      { service_deposit: { source: 'deposit' } },
      { lodging_folio: { source: 'online_reservation_payment' } },
      { payment_method: 'cash' },
    ].map((gateway_response): [string, (s: ReturnType<typeof build>['state']) => void] => [
      `pago sin medio que no es una transferencia: ${JSON.stringify(gateway_response)}`,
      (s) => {
        s.twins = [{ id: 11, state: 'succeeded', created_at: REGISTERED, bank_account_id: null, store_payment_method_id: null, gateway_response, orders: { channel: 'ecommerce' } }];
      },
    ]),
  ])('no lo frena: %s', async (_name, change) => {
    const t = build();
    change(t.state);
    expect(await t.sweep()).toBe(1);
  });

  it('el mismo comprobante subido otra vez se valida con la lectura que ya tenía', async () => {
    const t = build();
    const before = new Date(REGISTERED.getTime() - 60_000);
    const read = {
      kind: 'receipt_read', status: 'done', attempts: 1, notice_id: null, manual: false, verdict: null, receipt_sha256: 'a',
      result: { amount: 150_000, receipt_key: 'viejo.jpg' }, created_at: before, updated_at: before,
    };
    Object.assign(t.state.payment, { receipt_s3_key: 'nuevo.jpg', receipt_uploaded_at: REGISTERED });
    t.state.analyses = [{ ...read, kind: 'classification', notice_id: 1, verdict: 'CONSISTENT', result: null }, read];
    expect(await t.sweep()).toBe(0);
    read.result.receipt_key = 'nuevo.jpg';
    expect(await t.sweep()).toBe(1);
  });

  it('una transferencia cancelada en la misma orden no lo frena: es el mismo cobro, hecho de nuevo', async () => {
    const t = build();
    t.state.twins = [{ id: 9, order_id: 910, state: 'cancelled', created_at: REGISTERED, bank_account_id: 3, orders: { channel: 'ecommerce' } }];
    expect(await t.sweep()).toBe(1);
  });

  it.each<[string, any, any]>([
    ['con usos disponibles', { current_uses: 4, max_uses: 5 }, null],
    ['sin límite', { current_uses: 90, max_uses: null }, null],
    ['agotado, pero ya contado en esta orden', { current_uses: 5, max_uses: 5 }, { id: 1 }],
  ])('un cupón no lo frena: %s', async (_name, coupon, use) => {
    const t = build();
    Object.assign(t.state, { order: { coupon_id: 4 }, coupon, couponUse: use });
    expect(await t.sweep()).toBe(1);
  });

  it('si la orden bajó y la transferencia la supera, no se valida sola y dice por qué', async () => {
    const t = build();
    t.state.order = { active_financial_split_id: null, grand_total: 120_000, remaining_balance: 120_000 };
    expect(await t.sweep()).toBe(0);
    expectUntouched(t);
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ status: 'blocked', reasons: [{ code: 'over_balance' }] });
  });

  it('con el cupón agotado explica el motivo en vez de prometer que lo valida', async () => {
    const t = build();
    Object.assign(t.state, { order: { coupon_id: 4 }, coupon: { current_uses: 5, max_uses: 5 } });
    expect(await t.run(() => t.service.explain(REF))).toMatchObject({ status: 'blocked', reasons: [{ code: 'coupon_exhausted' }] });
  });

  // Lo mismo, pero el cambio ocurre entre el barrido y el bloqueo.
  it.each<[string, (s: ReturnType<typeof build>['state']) => void]>([
    ['apagan la opción', (s) => { s.settings.mode = 'indicator'; }],
    ['apagan la IA', (s) => { s.settings.ai_enabled = false; }],
    ['bajan el tope', (s) => { s.settings.auto_max_amount = 1; }],
    ['el aviso se descarta', (s) => { s.notices[0].status = 'discarded'; }],
    ['llega otro aviso igual', (s) => { s.notices.push({ ...s.notices[0], id: 2 }); }],
    ['otra tienda empieza a usar la cuenta', (s) => { s.otherStores = [{ id: 8 }]; s.accounts[0].store_id = null; }],
    ['registran un abono igual', (s) => { s.outside = 'layaway_payments'; }],
    ['registran otra transferencia igual', (s) => {
      s.twins = [{ id: 11, order_id: 911, state: 'pending', created_at: REGISTERED, bank_account_id: null, orders: { channel: 'pos' } }];
    }],
    ['el cupón se agota', (s) => { s.order = { coupon_id: 4 }; s.coupon = { current_uses: 5, max_uses: 5 }; }],
    ['cancelan un producto', (s) => { s.order = { grand_total: 120_000, remaining_balance: 120_000 }; }],
    ['la orden se cancela', (s) => { s.payment.orders.state = 'cancelled'; }],
    ['alguien ya lo validó', (s) => { s.payment.state = 'succeeded'; }],
  ])('dentro de la transacción vuelve a comprobar: %s', async (_name, change) => {
    const t = build();
    t.hooks.beforeLock = () => change(t.state);
    expect(await t.sweep()).toBe(0);
    expect(t.orderFlow.confirmPayment).toHaveBeenCalledTimes(1);
    expectUntouched(t);
  });

  it('dos servidores a la vez: solo uno valida y avisa', async () => {
    const t = build();
    // El otro servidor confirma primero; este ya había decidido validar.
    const other = t.run(() => t.service.validateOne(REF));
    const mine = t.run(() => t.service.validateOne(REF));
    expect((await Promise.all([other, mine])).filter(Boolean)).toHaveLength(1);
    expect(t.orderFlow.confirmPayment).toHaveBeenCalledTimes(2);
    expect(t.state.uses).toHaveLength(1);
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('un efecto posterior al cobro que falla no deshace ni repite la validación', async () => {
    const t = build();
    t.hooks.afterCommit = () => { throw new Error('mesa'); };
    expect(await t.sweep()).toBe(1);
    expect(t.state.records[0].validation_source).toBe('assistant');
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  describe('QUI-1522: valida el sistema junto con la IA y solo si el plan la incluye', () => {
    it.each<[string, string, (s: ReturnType<typeof build>['state']) => void]>([
      ['el plan no la incluye', 'plan_not_included', (s) => { s.planIncludes = false; }],
      ['la IA quedó apagada', 'ai_off', (s) => { s.settings.ai_enabled = false; }],
      ['no hay saldo de IA', 'ai_unavailable', (s) => { s.aiAllowed = false; }],
      ['la IA no pudo leer el comprobante', 'receipt_unread', (s) => {
        s.analyses = [{ ...reviewed()[1], status: 'failed', attempts: 3, result: null }];
      }],
      ['la IA no avaló el comprobante', 'receipt_unconfirmed', (s) => {
        s.analyses = [{ ...reviewed()[0], verdict: 'INSUFFICIENT_DATA' }, reviewed()[1]];
      }],
      ['el archivo no es un comprobante', 'receipt_unconfirmed', (s) => {
        s.analyses = [reviewed()[0], { ...reviewed()[1], result: { amount: 150_000, not_receipt: true } }];
      }],
      ['la lectura quedó sin saldo', 'ai_unavailable', (s) => {
        s.aiAllowed = false;
        s.analyses = [{ ...reviewed()[1], status: 'no_balance', result: null }];
      }],
      ['no hay comprobante', 'receipt_missing', (s) => { s.payment.receipt_s3_key = null; }],
    ])('no valida nada si %s; al volver, retoma sola', async (_name, code, change) => {
      const t = build();
      const before = { settings: { ...t.state.settings }, payment: { ...t.state.payment }, analyses: t.state.analyses, planIncludes: true, aiAllowed: true };
      change(t.state);
      expect(await t.sweep()).toBe(0);
      expect(t.orderFlow.confirmPayment).not.toHaveBeenCalled();
      expectUntouched(t);
      expect((await t.run(() => t.service.explain(REF)))?.reasons.map((reason) => reason.code)).toEqual([code]);
      // Los ajustes se conservan.
      expect(t.state.settings).toMatchObject({ mode: 'auto', auto_enabled_at: ACTIVATED });

      Object.assign(t.state, before);
      expect(await t.sweep()).toBe(1);
    });

    describe('aviso de pausa', () => {
      let now: number;
      beforeEach(() => {
        now = REGISTERED.getTime();
        jest.spyOn(Date, 'now').mockImplementation(() => now);
      });
      afterEach(() => jest.restoreAllMocks());
      const later = (minutes: number) => { now += minutes * 60_000; };

      it.each<[string, string, (s: ReturnType<typeof build>['state']) => void]>([
        ['plan', 'Tu plan no incluye', (s) => { s.planIncludes = false; }],
        ['ai_off', 'IA encendida', (s) => { s.settings.ai_enabled = false; }],
        ['ai_balance', 'no hay saldo', (s) => { s.aiAllowed = false; }],
      ])('si la pausa dura, avisa una sola vez (%s)', async (cause, text, change) => {
        const t = build();
        change(t.state);
        await t.sweep();
        later(29);
        await t.sweep();
        expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
        later(1);
        // Un fallo al avisar no frena el barrido y se reintenta.
        t.notifications.createAndBroadcast.mockRejectedValueOnce(new Error('x'));
        for (let i = 0; i < 4; i += 1) expect(await t.sweep()).toBe(0);
        expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
        const key = `payment_auto_paused:${cause}:0`;
        expect(t.notifications.createAndBroadcast).toHaveBeenLastCalledWith(
          STORE, 'payment_auto_validated', expect.stringContaining('en pausa'), expect.stringContaining(text),
          { route: '/admin/payments/assistant', pause_key: key }, { dedupe_key: key, rethrow: true },
        );
      });

      it('una interrupción corta no avisa: al volver, la cuenta empieza de nuevo', async () => {
        const t = build();
        t.state.notices = [];
        t.state.aiAllowed = false;
        await t.sweep();
        later(20);
        t.state.aiAllowed = true;
        await t.sweep();
        t.state.aiAllowed = false;
        await t.sweep();
        later(20);
        await t.sweep();
        expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
      });

      it('si ya se avisó, otro servidor no repite; tras volver a validar, una pausa nueva sí se avisa', async () => {
        const t = build();
        t.state.sentPauses = ['payment_auto_paused:plan:0'];
        t.state.planIncludes = false;
        await t.sweep();
        later(30);
        await t.sweep();
        expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();

        t.state.planIncludes = true;
        expect(await t.sweep()).toBe(1);
        t.notifications.createAndBroadcast.mockClear();
        t.state.planIncludes = false;
        await t.sweep();
        later(30);
        await t.sweep();
        expect(t.notifications.createAndBroadcast.mock.calls.map((call) => call[4].pause_key)).toEqual(['payment_auto_paused:plan:50']);
      });
    });

    it('el plan se pierde entre el barrido y el pago: ese pago ya no se valida', async () => {
      const t = build();
      t.state.planIncludes = false;
      expect(await t.run(() => t.service.validateOne(REF))).toBe(false);
      expectUntouched(t);
    });

    it('el saldo se acaba entre el barrido y el pago: ese pago ya no se valida', async () => {
      const t = build();
      t.state.aiAllowed = false;
      expect(await t.run(() => t.service.validateOne(REF))).toBe(false);
      expectUntouched(t);
    });
  });

  it('con la opción apagada el detalle no explica nada', async () => {
    const t = build();
    t.state.settings.mode = 'indicator';
    expect(await t.run(() => t.service.explain(REF))).toBeNull();
  });
});

describe('PaymentAutoValidationJob', () => {
  it('recorre solo las tiendas que activaron la opción, cada una en su contexto; una que falla no frena a las demás', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { store_id: 1, store: { organization_id: 11 } },
      { store_id: 2, store: { organization_id: 12 } },
      { store_id: 3, store: { organization_id: 13 } },
      { store_id: 4, store: { organization_id: 14 } },
    ]);
    const paused: unknown[] = [];
    const seen: unknown[] = [];
    const auto = {
      // El plan de la 4 no la incluye: ni valida ni le pide aceptar nada (QUI-1522).
      planAllows: jest.fn(async () => RequestContextService.getStoreId() !== 4),
      sweepStore: jest.fn(async () => {
        seen.push([RequestContextService.getStoreId(), RequestContextService.getOrganizationId()]);
        if (seen.length === 1) throw new Error('boom');
        return 1;
      }),
    };
    const disclaimer = {
      acceptedStores: jest.fn().mockResolvedValue(new Set([1, 2])),
      notifyPaused: jest.fn(async () => { paused.push(RequestContextService.getStoreId()); }),
    };
    const job = new PaymentAutoValidationJob(
      { withoutScope: () => ({ payment_assistant_settings: { findMany } }) } as any, auto as any, disclaimer as any,
    );
    expect(await job.sweep()).toBe(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { enabled: true, mode: 'auto', auto_enabled_at: { not: null } } }));
    // La 3 no ha aceptado el aviso vigente: no valida nada, solo se le avisa (QUI-1464).
    expect(disclaimer.acceptedStores).toHaveBeenCalledWith([1, 2, 3, 4]);
    expect(seen).toEqual([[1, 11], [2, 12]]);
    expect(paused).toEqual([3]);
  });
});
