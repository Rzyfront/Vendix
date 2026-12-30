import { AiTopupService } from './ai-topup.service';
import { AiTopupOffersService } from './ai-topup-offers.service';
import type { AiTopupPurchaseInput } from './ai-topup.service';

/**
 * Cuotas de IA T7 / QUI-1475 — money invariants of the paid AI top-up.
 * In-memory fake of the only table the service writes (`store_ai_topups`),
 * enforcing the same unique indexes and CHECK as the migration.
 */

/** Sizes the migration 20270622110000 creates. */
const OFFERS = [
  { id: 1, code: 'small', name: 'Pequeña', tokens: 40_000_000, price: 12_000, sort_order: 1 },
  { id: 2, code: 'medium', name: 'Mediana', tokens: 100_000_000, price: 25_000, sort_order: 2 },
  { id: 3, code: 'large', name: 'Grande', tokens: 250_000_000, price: 55_000, sort_order: 3 },
].map((o) => ({ ...o, currency: 'COP', validity_days: 30, is_active: true, version: 1 }));
const MEDIUM = OFFERS[1];

const buy = (
  idempotencyKey: string,
  extra: Partial<AiTopupPurchaseInput> = {},
): AiTopupPurchaseInput => ({
  idempotencyKey,
  offerCode: 'medium',
  offerVersion: 1,
  paymentMethod: 'card',
  ...extra,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-02T12:00:00.000Z');

type Row = {
  id: number;
  store_id: number;
  store_subscription_id: number | null;
  tokens_purchased: number;
  tokens_used: number;
  amount: number;
  currency: string;
  state: string;
  idempotency_key: string;
  reference: string;
  gateway_transaction_id: string | null;
  payment_method_id: number | null;
  failure_reason: string | null;
  purchased_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  metadata?: any;
  offer_code: string | null;
  validity_days: number;
  payment_method: string;
  gateway_payment_method: string | null;
};

function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(cond as any[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (key === 'store_id_idempotency_key') {
      const c = cond as any;
      if (row.store_id !== c.store_id || row.idempotency_key !== c.idempotency_key)
        return false;
      continue;
    }
    const value = (row as any)[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as any;
      if ('path' in c) {
        if (value?.[c.path[0]] !== c.equals) return false;
        continue;
      }
      if ('gt' in c && !(value && value > c.gt)) return false;
      if ('lte' in c && !(value && value <= c.lte)) return false;
      if ('gte' in c && !(value && value >= c.gte)) return false;
      if ('in' in c && !c.in.includes(value)) return false;
      // SQL: NULL <> 'x' is not true.
      if ('not' in c && (value === null || value === c.not)) return false;
      continue;
    }
    if (cond instanceof Date) {
      if (value?.getTime() !== cond.getTime()) return false;
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const orders = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  return [...rows].sort((a, b) => {
    for (const o of orders) {
      const [k, dir] = Object.entries(o)[0] as [string, string];
      const av = (a as any)[k];
      const bv = (b as any)[k];
      if (av === bv) continue;
      if (av === null) return 1;
      if (bv === null) return -1;
      const r = av < bv ? -1 : 1;
      return dir === 'desc' ? -r : r;
    }
    return 0;
  });
}

/** Same CHECK as migrations 20270119100000 + 20270119110000. */
const STATES = ['pending', 'paid', 'failed', 'reversed'];

function makeDb() {
  const rows: Row[] = [];
  const offers = OFFERS.map((o) => ({ ...o }));
  let nextId = 1;
  const uniqueViolation = () => Object.assign(new Error('unique'), { code: 'P2002' });

  const table = {
    count: jest.fn(async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).length),
    findMany: jest.fn(async ({ where, orderBy, take, skip = 0 }: any = {}) =>
      sortRows(rows.filter((r) => matches(r, where)), orderBy)
        .slice(skip, take ? skip + take : undefined)
        .map((r) => ({ ...r })),
    ),
    findFirst: jest.fn(async ({ where, orderBy }: any = {}) => {
      const r = sortRows(rows.filter((x) => matches(x, where)), orderBy)[0];
      return r ? { ...r } : null;
    }),
    findUnique: jest.fn(async ({ where }: any) => {
      const r = rows.find((x) => matches(x, where));
      return r ? { ...r } : null;
    }),
    create: jest.fn(async ({ data }: any) => {
      if (rows.some((r) => r.reference === data.reference)) throw uniqueViolation();
      if (
        rows.some(
          (r) => r.store_id === data.store_id && r.idempotency_key === data.idempotency_key,
        )
      )
        throw uniqueViolation();
      if (
        data.state === 'pending' &&
        rows.some((r) => r.store_id === data.store_id && r.state === 'pending')
      )
        throw uniqueViolation();
      const row: Row = {
        gateway_transaction_id: null,
        failure_reason: null,
        purchased_at: null,
        expires_at: null,
        store_subscription_id: null,
        payment_method_id: null,
        offer_code: null,
        validity_days: 30,
        payment_method: 'card',
        gateway_payment_method: null,
        ...data,
        amount: Number(data.amount),
        id: nextId++,
      };
      rows.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const r = rows.find((x) => x.id === where.id)!;
      const used =
        data.tokens_used?.increment !== undefined
          ? r.tokens_used + data.tokens_used.increment
          : r.tokens_used;
      // Same CHECK as the migration.
      if (used < 0 || used > r.tokens_purchased) throw new Error('check violation');
      const { tokens_used: _ignored, ...rest } = data;
      if (rest.state && !STATES.includes(rest.state)) throw new Error('state check violation');
      Object.assign(r, rest);
      r.tokens_used = used;
      return { ...r };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((x) => matches(x, where));
      if (
        data.state === 'pending' &&
        hit.some((h) =>
          rows.some((x) => x !== h && x.store_id === h.store_id && x.state === 'pending'),
        )
      )
        throw uniqueViolation();
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
  };

  // Two `FOR UPDATE` queries: reverse() locks one row by id; consume() locks
  // the live rows of the store, earliest expiry first.
  const queryRaw = jest.fn(async (sql: any) => {
    if (sql.values.length === 1) {
      const [id] = sql.values as [number];
      return rows.filter((r) => r.id === id).map((r) => ({ id: r.id }));
    }
    const [storeId, now] = sql.values as [number, Date];
    return sortRows(
      rows.filter(
        (r) =>
          r.store_id === storeId &&
          r.state === 'paid' &&
          r.expires_at! > now &&
          r.tokens_used < r.tokens_purchased,
      ),
      [{ expires_at: 'asc' }, { id: 'asc' }],
    ).map((r) => ({ id: r.id, tokens_purchased: r.tokens_purchased, tokens_used: r.tokens_used }));
  });

  // Serialize transactions like the row lock does.
  let chain: Promise<unknown> = Promise.resolve();
  const prisma: any = {
    store_ai_topups: table,
    ai_topup_offers: {
      findMany: jest.fn(async ({ where }: any = {}) =>
        offers.filter((o) => where?.is_active === undefined || o.is_active === where.is_active),
      ),
      findUnique: jest.fn(async ({ where }: any) => {
        const offer = offers.find((o) => o.code === where.code);
        return offer ? { ...offer } : null;
      }),
    },
    users: { findUnique: jest.fn(async () => ({ email: 'dueno@example.com' })) },
    store_subscriptions: {
      // Stores 1 and 2 are active; store 3 is cancelled (P3-3).
      findUnique: jest.fn(async ({ where }: any) =>
        where.store_id === 1 || where.store_id === 2
          ? { id: where.store_id * 10, state: 'active' }
          : where.store_id === 3
            ? { id: 30, state: 'cancelled' }
            : null,
      ),
    },
    subscription_payment_methods: {
      findMany: jest.fn(async () => [
        {
          id: 77,
          type: 'card',
          state: 'active',
          provider_token: 'tok_1',
          provider_payment_source_id: '5555',
          cof_registered_at: T0,
          expiry_month: '12',
          expiry_year: '2099',
          consecutive_failures: 0,
          is_default: true,
          brand: 'VISA',
          last4: '4242',
          created_at: T0,
        },
      ]),
    },
    $transaction: jest.fn((fn: any) => {
      const run = chain.then(() => fn({ ...prisma, $queryRaw: queryRaw }));
      chain = run.catch(() => undefined);
      return run;
    }),
  };
  return { prisma, rows, table, queryRaw, offers };
}

function addPaid(
  rows: Row[],
  storeId: number,
  purchasedAt: Date,
  used = 0,
  tokens = MEDIUM.tokens,
): Row {
  const row: Row = {
    id: rows.length + 100,
    store_id: storeId,
    store_subscription_id: storeId * 10,
    tokens_purchased: tokens,
    tokens_used: used,
    amount: MEDIUM.price,
    currency: 'COP',
    state: 'paid',
    idempotency_key: `seed-${rows.length}`,
    reference: `seed_ref_${rows.length}`,
    gateway_transaction_id: `txn-seed-${rows.length}`,
    payment_method_id: 77,
    offer_code: null,
    validity_days: 30,
    payment_method: 'card',
    gateway_payment_method: null,
    failure_reason: null,
    purchased_at: purchasedAt,
    expires_at: new Date(purchasedAt.getTime() + 30 * DAY_MS),
    created_at: purchasedAt,
    updated_at: purchasedAt,
  };
  rows.push(row);
  return row;
}

function approved(id = 'txn-1', cents = MEDIUM.price * 100) {
  return {
    success: true,
    status: 'succeeded',
    transactionId: id,
    gatewayResponse: { id, status: 'APPROVED', amount_in_cents: cents },
  };
}

function setup() {
  const db = makeDb();
  const platformGw = {
    getActiveCredentials: jest.fn(async () => ({
      public_key: 'pub_test',
      private_key: 'prv_test',
      events_secret: 'ev',
      integrity_secret: 'int',
      environment: 'sandbox',
    })),
  };
  const wompiProcessor = { processPayment: jest.fn() };
  const client = { getTransactionsByReference: jest.fn(async () => ({ data: [] })) };
  const factory = { getClient: jest.fn(() => client) };
  (client as any).validateWebhookSignature = jest.fn(() => true);
  (client as any).generateIntegritySignature = jest.fn(
    (reference: string, cents: number, currency: string) => `${reference}|${cents}|${currency}`,
  );
  const planAdvice = { forOffers: jest.fn(async () => ({})) };
  const alerts = { capture: jest.fn() };
  const invoices = {
    vatOfSale: jest.fn(async (): Promise<string | null> => null),
    owe: jest.fn(async () => undefined),
    returned: jest.fn(async () => false),
    announce: jest.fn(),
    viewsFor: jest.fn(async () => new Map()),
  };
  const service = new AiTopupService(
    db.prisma,
    platformGw as any,
    wompiProcessor as any,
    factory as any,
    new AiTopupOffersService(db.prisma),
    planAdvice as any,
    invoices as any,
    alerts as any,
  );
  return { ...db, service, invoices, alerts, wompiProcessor, client, platformGw, factory, planAdvice };
}

describe('AiTopupService.purchase — charge and credit', () => {
  it('charges the subscription saved card (COF) for the offer price and credits on APPROVED', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());

    const view = await service.purchase(1, buy('key-00000001'), T0);

    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
    const call = wompiProcessor.processPayment.mock.calls[0][0];
    expect(call.amount).toBe(25_000);
    expect(call.currency).toBe('COP');
    expect(call.storeId).toBe(1);
    expect(call.metadata.payment_source_id).toBe('5555');
    expect(call.metadata.reference).toMatch(/^vendix_aitopup_1_/);
    expect(call.idempotencyKey).toBe(`ai_topup_${rows[0].id}`);

    expect(view.state).toBe('paid');
    expect(view.tokens_remaining).toBe(100_000_000);
    expect(rows[0].gateway_transaction_id).toBe('txn-1');
    expect(await service.getActiveBalance(1, T0)).toEqual({
      tokens: 100_000_000,
      next_expires_at: new Date(T0.getTime() + 30 * DAY_MS),
    });
  });

  it('is idempotent: the same key never charges twice', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());

    const a = await service.purchase(1, buy('key-00000001'), T0);
    const b = await service.purchase(1, buy('key-00000001'), T0);

    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
    expect(b.id).toBe(a.id);
    expect(rows).toHaveLength(1);
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(100_000_000);
  });

  it('a second purchase while one is pending returns the pending one without charging', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue({
      success: true,
      status: 'pending',
      transactionId: 'txn-p',
      gatewayResponse: { id: 'txn-p', status: 'PENDING' },
    });

    const a = await service.purchase(1, buy('key-00000001'), T0);
    const b = await service.purchase(1, buy('key-00000002'), T0);

    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
    expect(b.id).toBe(a.id);
    expect(rows).toHaveLength(1);
  });

  it('two concurrent purchases with different keys open only one charge', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());

    const [a, b] = await Promise.all([
      service.purchase(1, buy('key-00000001'), T0),
      service.purchase(1, buy('key-00000002'), T0),
    ]);

    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(a.id).toBe(b.id);
  });

  it.each([
    ['PENDING', { success: true, status: 'pending', transactionId: 'txn-p' }],
    ['DECLINED', { success: false, status: 'failed', transactionId: 'txn-d', message: 'DECLINED' }],
    ['processor error without transaction', { success: false, status: 'failed', message: 'boom' }],
  ])('credits nothing when the charge is %s', async (_label, result) => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue(result);

    const view = await service.purchase(1, buy('key-00000001'), T0);

    expect(view.state).not.toBe('paid');
    expect(view.tokens_remaining).toBe(0);
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(0);
  });

  it('a decline is final (failed); an error without gateway answer stays pending', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValueOnce({
      success: false,
      status: 'failed',
      transactionId: 'txn-d',
      message: 'DECLINED',
    });
    const declined = await service.purchase(1, buy('key-00000001'), T0);
    expect(declined.state).toBe('failed');
    expect(declined.failure_reason).toBe('DECLINED');

    wompiProcessor.processPayment.mockRejectedValueOnce(new Error('timeout'));
    const unknown = await service.purchase(1, buy('key-00000002'), T0);
    expect(unknown.state).toBe('pending');
  });

  it('does not credit an APPROVED charge for a different amount', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved('txn-x', 100));

    const view = await service.purchase(1, buy('key-00000001'), T0);

    expect(view.state).toBe('failed');
    expect(view.failure_reason).toBe('amount_mismatch');
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(0);
  });

  it('refuses to charge without a saved card on the subscription', async () => {
    const { service, wompiProcessor, prisma } = setup();
    prisma.subscription_payment_methods.findMany.mockResolvedValue([]);

    await expect(
      service.purchase(1, buy('key-00000001'), T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_001' });
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
  });

  it('refuses a store without subscription', async () => {
    const { service, wompiProcessor } = setup();
    await expect(
      service.purchase(9, buy('key-00000001'), T0),
    ).rejects.toBeDefined();
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
  });
});

describe('AiTopupService — confirmation of a pending charge', () => {
  it('credits once when the gateway later reports APPROVED, even if confirmed twice', async () => {
    const { service, wompiProcessor, client } = setup();
    wompiProcessor.processPayment.mockResolvedValue({
      success: true,
      status: 'pending',
      transactionId: 'txn-p',
    });
    const pending = await service.purchase(1, buy('key-00000001'), T0);
    expect(pending.state).toBe('pending');

    client.getTransactionsByReference.mockResolvedValue({
      data: [
        {
          id: 'txn-p',
          status: 'APPROVED',
          amount_in_cents: 2_500_000,
          created_at: T0.toISOString(),
        },
      ],
    } as any);
    const later = new Date(T0.getTime() + 60_000);
    const a = await service.confirm(1, pending.id, {}, later);
    const b = await service.confirm(1, pending.id, {}, later);

    expect(a.state).toBe('paid');
    expect(b.state).toBe('paid');
    // P2-1: the 30 days run from Wompi's payment time, not from detection.
    expect(a.purchased_at).toEqual(T0);
    expect(a.expires_at).toEqual(new Date(T0.getTime() + 30 * DAY_MS));
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);
  });

  it('keeps pending when the gateway lookup fails; closes an orphan only after 1 h with a successful empty lookup', async () => {
    const { service, wompiProcessor, client } = setup();
    wompiProcessor.processPayment.mockRejectedValue(new Error('timeout'));
    const pending = await service.purchase(1, buy('key-00000001'), T0);

    client.getTransactionsByReference.mockRejectedValueOnce(new Error('down'));
    expect((await service.confirm(1, pending.id, {}, new Date(T0.getTime() + 2 * 3600_000))).state).toBe('pending');

    client.getTransactionsByReference.mockResolvedValueOnce({ data: [] });
    expect((await service.confirm(1, pending.id, {}, new Date(T0.getTime() + 60_000))).state).toBe('pending');

    client.getTransactionsByReference.mockResolvedValueOnce({ data: [] });
    expect((await service.confirm(1, pending.id, {}, new Date(T0.getTime() + 3600_000))).state).toBe('failed');
  });

  it('rejects confirming a top-up of another store', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue({ success: true, status: 'pending', transactionId: 'p' });
    const mine = await service.purchase(1, buy('key-00000001'), T0);

    await expect(service.confirm(2, mine.id, {}, T0)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_002',
    });
  });
});

describe('AiTopupService — expiry (R18, R28) and consumption order', () => {
  it('each top-up expires 30 days after its own purchase and is then worth zero', async () => {
    const { service, rows } = setup();
    addPaid(rows, 1, T0);
    addPaid(rows, 1, new Date(T0.getTime() + 10 * DAY_MS));

    const day29 = new Date(T0.getTime() + 29 * DAY_MS);
    const day31 = new Date(T0.getTime() + 31 * DAY_MS);
    const day41 = new Date(T0.getTime() + 41 * DAY_MS);

    expect((await service.getActiveBalance(1, day29)).tokens).toBe(200_000_000);
    expect((await service.getActiveBalance(1, day31)).tokens).toBe(100_000_000);
    expect(await service.getActiveBalance(1, day41)).toEqual({ tokens: 0, next_expires_at: null });
    expect((await service.consume(1, 5, day41)).consumed).toBe(0);
  });

  it('consumes the earliest-expiring top-up first', async () => {
    const { service, rows } = setup();
    const later = addPaid(rows, 1, new Date(T0.getTime() + 10 * DAY_MS));
    const earlier = addPaid(rows, 1, T0, 99_999_000);

    const res = await service.consume(1, 3_000, new Date(T0.getTime() + 11 * DAY_MS));

    expect(res).toEqual({ consumed: 3_000, unconsumed: 0 });
    expect(earlier.tokens_used).toBe(100_000_000);
    expect(later.tokens_used).toBe(2_000);
  });

  it('never goes below zero: the excess is reported as unconsumed', async () => {
    const { service, rows } = setup();
    const row = addPaid(rows, 1, T0, 0, 1_000);

    const res = await service.consume(1, 1_500, T0);

    expect(res).toEqual({ consumed: 1_000, unconsumed: 500 });
    expect(row.tokens_used).toBe(1_000);
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(0);
  });

  it('concurrent consumption cannot spend the same tokens twice', async () => {
    const { service, rows } = setup();
    const row = addPaid(rows, 1, T0, 0, 1_000);

    const results = await Promise.all([
      service.consume(1, 700, T0),
      service.consume(1, 700, T0),
    ]);

    expect(results.map((r) => r.consumed).sort()).toEqual([300, 700]);
    expect(row.tokens_used).toBe(1_000);
  });

  it('never consumes another store top-ups, nor pending/failed ones', async () => {
    const { service, rows } = setup();
    const other = addPaid(rows, 2, T0);
    const pending = addPaid(rows, 1, T0);
    pending.state = 'pending';

    const res = await service.consume(1, 10, T0);

    expect(res).toEqual({ consumed: 0, unconsumed: 10 });
    expect(other.tokens_used).toBe(0);
    expect(pending.tokens_used).toBe(0);
  });
});

describe('AiTopupService.listForStore', () => {
  it('returns offer, balance and only live/pending top-ups of the store', async () => {
    const { service, rows } = setup();
    addPaid(rows, 1, T0);
    addPaid(rows, 1, new Date(T0.getTime() - 40 * DAY_MS)); // expired
    addPaid(rows, 2, T0); // other store

    const res = await service.listForStore(1, T0);

    expect(res.offers.map((o) => [o.code, o.tokens, o.price])).toEqual([
      ['small', 40_000_000, 12_000],
      ['medium', 100_000_000, 25_000],
      ['large', 250_000_000, 55_000],
    ]);
    expect(res.saved_card).toEqual({ brand: 'VISA', last4: '4242' });
    expect(res.balance.tokens).toBe(100_000_000);
    expect(res.topups).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Review r1 corrections (BRIEF-C-FIX1)
// ---------------------------------------------------------------------------

function pendingResult(id = 'txn-p') {
  return { success: true, status: 'pending', transactionId: id };
}

describe('AiTopupService — definitive rejection closes at once (P2-3)', () => {
  it('a revoked saved card (no transaction id) fails now and does not block the next purchase', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValueOnce({
      success: false,
      status: 'failed',
      message: 'Wompi API error: 404',
      errorCode: 'PAYMENT_SOURCE_REVOKED',
    });

    const first = await service.purchase(1, buy('key-00000001'), T0);
    expect(first.state).toBe('failed');
    expect(first.failure_reason).toBe('payment_source_revoked');
    expect(first.tokens_remaining).toBe(0);

    // A minute later, with the card updated, a new purchase charges again
    // instead of returning a «Pago en confirmación» for one hour.
    wompiProcessor.processPayment.mockResolvedValueOnce(approved('txn-2'));
    const second = await service.purchase(
      1,
      buy('key-00000002'),
      new Date(T0.getTime() + 60_000),
    );
    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(2);
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe('paid');
    expect(rows.filter((r) => r.state === 'pending')).toHaveLength(0);
  });

  it('a processor validation error raised before any gateway call fails now', async () => {
    const { service, wompiProcessor } = setup();
    const { VendixHttpException, ErrorCodes } = jest.requireActual(
      '../../../../common/errors',
    );
    wompiProcessor.processPayment.mockRejectedValue(
      new VendixHttpException(ErrorCodes.PAYMENT_SOURCE_NOT_FOUND),
    );
    const view = await service.purchase(1, buy('key-00000001'), T0);
    expect(view.state).toBe('failed');
    expect(view.failure_reason).toBe('charge_not_attempted');
  });

  it('a timeout (charge may exist) still stays pending — never closed blind', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockRejectedValue(new Error('socket hang up'));
    const view = await service.purchase(1, buy('key-00000001'), T0);
    expect(view.state).toBe('pending');
  });
});

describe('AiTopupService — subscription state (P3-3)', () => {
  it('refuses to sell a top-up to a cancelled subscription, before charging', async () => {
    const { service, wompiProcessor, rows } = setup();
    await expect(
      service.purchase(3, buy('key-00000001'), T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_003' });
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });
});

describe('AiTopupService — asynchronous confirmation without the panel (P2-1)', () => {
  it('the gateway payment time is clamped to [row creation, now]', async () => {
    const { service, wompiProcessor } = setup();
    // A clock-skewed Wompi time earlier than our own row cannot predate it.
    const paidAt = new Date(T0.getTime() - 5_000);
    wompiProcessor.processPayment.mockResolvedValue({
      ...approved(),
      gatewayResponse: {
        id: 'txn-1',
        status: 'APPROVED',
        amount_in_cents: 2_500_000,
        created_at: T0.toISOString(),
        finalized_at: paidAt.toISOString(),
      },
    });
    const view = await service.purchase(
      1,
      buy('key-00000001'),
      T0,
    );
    expect(view.purchased_at).toEqual(T0);
    expect(view.expires_at).toEqual(new Date(T0.getTime() + 30 * DAY_MS));
  });

  it('the cron credits an approved pending charge with the payment time, even days later', async () => {
    const { service, wompiProcessor, client } = setup();
    wompiProcessor.processPayment.mockResolvedValue(pendingResult());
    await service.purchase(1, buy('key-00000001'), T0);
    const paidAt = new Date(T0.getTime() + 2 * 60_000);
    client.getTransactionsByReference.mockResolvedValue({
      data: [
        {
          id: 'txn-p',
          status: 'APPROVED',
          amount_in_cents: 2_500_000,
          created_at: T0.toISOString(),
          finalized_at: paidAt.toISOString(),
        },
      ],
    } as any);

    const threeDaysLater = new Date(T0.getTime() + 3 * DAY_MS);
    const run = await service.reconcilePending(threeDaysLater);

    expect(run).toEqual({ checked: 1, settled: 1 });
    const balance = await service.getActiveBalance(1, threeDaysLater);
    expect(balance.tokens).toBe(100_000_000);
    expect(balance.next_expires_at).toEqual(new Date(paidAt.getTime() + 30 * DAY_MS));
  });

  it('the cron leaves a charge that is still in flight (< 2 min) alone', async () => {
    const { service, wompiProcessor, client } = setup();
    wompiProcessor.processPayment.mockResolvedValue(pendingResult());
    await service.purchase(1, buy('key-00000001'), T0);

    const run = await service.reconcilePending(new Date(T0.getTime() + 30_000));

    expect(run).toEqual({ checked: 0, settled: 0 });
    expect(client.getTransactionsByReference).not.toHaveBeenCalled();
  });

  it('verifies the webhook with the platform secret and only accepts top-up references', async () => {
    const { service, client } = setup();
    const body = (reference: string) => ({
      event: 'transaction.updated',
      data: { transaction: { id: 'x', reference, status: 'APPROVED' } },
      signature: { properties: [], checksum: 'aa' },
      timestamp: 1,
    });

    expect(await service.verifyWebhook(body('vendix_saas_1_2_3'))).toEqual({
      valid: false,
      reason: 'no_reference',
    });
    (client as any).validateWebhookSignature.mockReturnValueOnce(false);
    expect(await service.verifyWebhook(body('vendix_aitopup_1_2_ab'))).toEqual({
      valid: false,
      reason: 'bad_signature',
    });
    expect(await service.verifyWebhook(body('vendix_aitopup_1_2_ab'))).toEqual({
      valid: true,
      reference: 'vendix_aitopup_1_2_ab',
    });
  });

  it('a webhook credits the pending top-up by re-reading Wompi; an unknown reference is a no-op', async () => {
    const { service, wompiProcessor, client, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(pendingResult());
    await service.purchase(1, buy('key-00000001'), T0);
    client.getTransactionsByReference.mockResolvedValue({
      data: [
        { id: 'txn-p', status: 'APPROVED', amount_in_cents: 2_500_000, created_at: T0.toISOString() },
      ],
    } as any);

    const view = await service.handleWebhookEvent(rows[0].reference, new Date(T0.getTime() + 60_000));
    expect(view?.state).toBe('paid');
    expect(await service.handleWebhookEvent('vendix_aitopup_9_9_zz', T0)).toBeNull();
  });
});

describe('AiTopupService — reversal after crediting (P2-2)', () => {
  it('a VOIDED webhook for the credited transaction removes the unused balance', async () => {
    const { service, rows, client } = setup();
    const paid = addPaid(rows, 1, T0);
    client.getTransactionsByReference.mockResolvedValue({
      data: [{ id: paid.gateway_transaction_id, status: 'VOIDED', created_at: T0.toISOString() }],
    } as any);

    const later = new Date(T0.getTime() + DAY_MS);
    const view = await service.handleWebhookEvent(paid.reference, later);

    expect(view?.state).toBe('reversed');
    expect(view?.failure_reason).toBe('voided');
    expect(view?.tokens_remaining).toBe(0);
    expect((await service.getActiveBalance(1, later)).tokens).toBe(0);
    expect(await service.consume(1, 1000, later)).toEqual({ consumed: 0, unconsumed: 1000 });
  });

  it('a webhook for a paid top-up whose transaction is still APPROVED changes nothing', async () => {
    const { service, rows, client } = setup();
    const paid = addPaid(rows, 1, T0);
    client.getTransactionsByReference.mockResolvedValue({
      data: [{ id: paid.gateway_transaction_id, status: 'APPROVED', created_at: T0.toISOString() }],
    } as any);
    const view = await service.handleWebhookEvent(paid.reference, T0);
    expect(view?.state).toBe('paid');
  });

  it('Wompi down when the void is announced: not taken as processed, and the cron takes the tokens back', async () => {
    const { service, rows, client } = setup();
    const paid = addPaid(rows, 1, T0);
    const answer = (status: string) =>
      ({
        data: [{ id: paid.gateway_transaction_id, status, created_at: T0.toISOString() }],
      }) as any;
    const at = (min: number) => new Date(T0.getTime() + min * 60_000);

    client.getTransactionsByReference.mockRejectedValue(new Error('timeout'));
    await expect(service.handleWebhookEvent(paid.reference, at(5))).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_008',
    });
    // Still paid, and the panel sees nothing odd.
    expect((await service.listHistory(1, { page: 1, limit: 10 }, at(5))).items[0]).toMatchObject({
      state: 'paid',
      failure_reason: null,
    });
    // Still down: it keeps its turn.
    expect(await service.reconcilePending(at(10))).toEqual({ checked: 1, settled: 0 });

    client.getTransactionsByReference.mockResolvedValue(answer('VOIDED'));
    expect(await service.reconcilePending(at(15))).toEqual({ checked: 1, settled: 1 });
    expect(rows[0]).toMatchObject({ state: 'reversed', failure_reason: 'voided' });
    expect((await service.getActiveBalance(1, at(15))).tokens).toBe(0);
    expect(await service.reconcilePending(at(20))).toEqual({ checked: 0, settled: 0 });
  });

  it('credentials that cannot be read count as Wompi not asked: the cron tries again', async () => {
    const { service, rows, platformGw } = setup();
    const paid = addPaid(rows, 1, T0);
    platformGw.getActiveCredentials.mockRejectedValueOnce(new Error('decrypt failed'));
    await expect(service.handleWebhookEvent(paid.reference, T0)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_008',
    });
    expect((await service.reconcilePending(new Date(T0.getTime() + 300_000))).checked).toBe(1);
  });

  it('a paid top-up that turns out fine is asked once more and keeps its tokens', async () => {
    const { service, rows, client } = setup();
    const paid = addPaid(rows, 1, T0);
    const later = new Date(T0.getTime() + 10 * 60_000);
    client.getTransactionsByReference.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.handleWebhookEvent(paid.reference, T0)).rejects.toThrow();

    client.getTransactionsByReference.mockResolvedValue({
      data: [{ id: paid.gateway_transaction_id, status: 'APPROVED', created_at: T0.toISOString() }],
    } as any);
    expect(await service.reconcilePending(later)).toEqual({ checked: 1, settled: 0 });
    expect(rows[0]).toMatchObject({ state: 'paid', failure_reason: null });
    expect((await service.getActiveBalance(1, later)).tokens).toBe(MEDIUM.tokens);
    expect((await service.reconcilePending(later)).checked).toBe(0);
  });

  it('a void announced while the cron was asking keeps its own turn', async () => {
    const { service, rows, client } = setup();
    const paid = addPaid(rows, 1, T0);
    const later = new Date(T0.getTime() + 10 * 60_000);
    client.getTransactionsByReference.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.handleWebhookEvent(paid.reference, T0)).rejects.toThrow();

    client.getTransactionsByReference.mockImplementationOnce(async () => {
      client.getTransactionsByReference.mockRejectedValueOnce(new Error('timeout'));
      await expect(
        service.handleWebhookEvent(paid.reference, new Date(later.getTime() + 1)),
      ).rejects.toThrow();
      return {
        data: [
          { id: paid.gateway_transaction_id, status: 'APPROVED', created_at: T0.toISOString() },
        ],
      } as any;
    });
    await service.reconcilePending(later);
    expect((await service.reconcilePending(new Date(later.getTime() + 300_000))).checked).toBe(1);
  });

  it('a refund after partial use keeps spent tokens, never goes negative, and logs the case', async () => {
    const { Logger } = jest.requireActual('@nestjs/common');
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const { service, rows } = setup();
      const paid = addPaid(rows, 1, T0, 40_000_000);
      const other = addPaid(rows, 1, new Date(T0.getTime() + DAY_MS));

      const view = await service.reverse(
        paid.id,
        { reason: 'refunded', source: 'superadmin', note: 'Wompi refund #1', actorUserId: 9 },
        new Date(T0.getTime() + 2 * DAY_MS),
      );

      expect(view.state).toBe('reversed');
      expect(view.tokens_used).toBe(40_000_000);
      expect(view.tokens_remaining).toBe(0);
      expect(rows.find((r) => r.id === paid.id)!.metadata.reversal).toMatchObject({
        reason: 'refunded',
        source: 'superadmin',
        actor_user_id: 9,
        tokens_used_at_reversal: 40_000_000,
        tokens_forfeited: 60_000_000,
      });
      expect(errorSpy.mock.calls.some((c) => String(c[0]).includes('AI_TOPUP_REVERSED_AFTER_CONSUMPTION'))).toBe(true);
      // Only the other, untouched top-up still counts.
      const now = new Date(T0.getTime() + 2 * DAY_MS);
      expect((await service.getActiveBalance(1, now)).tokens).toBe(other.tokens_purchased);

      // Idempotent.
      const again = await service.reverse(paid.id, { reason: 'refunded', source: 'superadmin' }, now);
      expect(again.state).toBe('reversed');
      expect(again.tokens_used).toBe(40_000_000);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('only a paid top-up can be reversed', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue(pendingResult());
    const pending = await service.purchase(1, buy('key-00000001'), T0);
    await expect(
      service.reverse(pending.id, { reason: 'chargeback', source: 'superadmin' }, T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_004' });
    await expect(
      service.reverse(999, { reason: 'chargeback', source: 'superadmin' }, T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_002' });
  });
});

describe('AiTopupService — real DB contract behind the fakes (P3-1)', () => {
  // The concurrency specs above run on an in-memory fake that serializes
  // transactions. These pin the SQL / migration pieces that give the same
  // guarantees in Postgres, so the fake cannot drift from the real contract.
  const fs = jest.requireActual('fs');
  const path = jest.requireActual('path');
  const migrations = path.resolve(__dirname, '../../../../../prisma/migrations');
  const read = (dir: string) => fs.readFileSync(path.join(migrations, dir, 'migration.sql'), 'utf8');

  it('consume locks the live rows FOR UPDATE, earliest expiry first', async () => {
    const { service, rows, queryRaw } = setup();
    addPaid(rows, 1, T0);
    await service.consume(1, 10, T0);
    const sql = (queryRaw.mock.calls[0][0] as any).strings.join('?');
    expect(sql).toMatch(/state = 'paid'/);
    expect(sql).toMatch(/ORDER BY expires_at ASC, id ASC\s+FOR UPDATE/);
  });

  it('the migrations carry one-pending-per-store, non-negative balance and the state CHECK', () => {
    const base = read('20270119100000_store_ai_topups');
    expect(base).toMatch(/UNIQUE INDEX IF NOT EXISTS "store_ai_topups_one_pending_per_store"\s+ON "store_ai_topups"\("store_id"\) WHERE "state" = 'pending'/);
    expect(base).toMatch(/CHECK \("tokens_used" >= 0 AND "tokens_used" <= "tokens_purchased"\)/);
    const reversed = read('20270119110000_store_ai_topups_reversed_state');
    expect(reversed).toMatch(/CHECK \("state" IN \('pending', 'paid', 'failed', 'reversed'\)\)/);
    expect(reversed).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP TABLE)\b/);
  });
});

// ---------------------------------------------------------------------------
// QUI-1475 — three sizes, PSE/Nequi and what each purchase was sold with
// ---------------------------------------------------------------------------

describe('AiTopupService — sizes decided by the server (QUI-1475)', () => {
  it.each([
    ['small', 40_000_000, 12_000],
    ['medium', 100_000_000, 25_000],
    ['large', 250_000_000, 55_000],
  ])('%s charges its exact price and credits its tokens', async (code, tokens, price) => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved('txn-1', price * 100));

    const view = await service.purchase(1, buy('key-00000001', { offerCode: code }), T0);

    expect(wompiProcessor.processPayment.mock.calls[0][0].amount).toBe(price);
    expect(view).toMatchObject({ state: 'paid', tokens_remaining: tokens, amount: price });
    expect(rows[0]).toMatchObject({ offer_code: code, validity_days: 30, payment_method: 'card' });
  });

  it('refuses a size that is off or changed after the screen loaded, before charging', async () => {
    const { service, wompiProcessor, rows, offers } = setup();
    offers[0].is_active = false;
    offers[1].version = 2;
    offers[1].price = 30_000;

    await expect(
      service.purchase(1, buy('key-00000001', { offerCode: 'small' }), T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_005' });
    await expect(service.purchase(1, buy('key-00000002'), T0)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_006',
    });
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('a change of the size does not touch what was already sold', async () => {
    const { service, offers, client } = setup();
    const sold = await service.purchase(1, buy('key-00000001', { paymentMethod: 'checkout' }), T0);
    Object.assign(offers[1], { tokens: 5_000_000, price: 90_000, validity_days: 5, version: 2 });
    client.getTransactionsByReference.mockResolvedValue({
      data: [{ id: 't', status: 'APPROVED', amount_in_cents: 2_500_000, created_at: T0.toISOString() }],
    } as any);

    const paid = await service.confirm(1, sold.id, {}, T0);

    expect(paid).toMatchObject({ state: 'paid', tokens_remaining: 100_000_000 });
    expect(paid.expires_at).toEqual(new Date(T0.getTime() + 30 * DAY_MS));
  });

  it('the validity sold is the one that counts', async () => {
    const { service, wompiProcessor, offers } = setup();
    offers[1].validity_days = 60;
    wompiProcessor.processPayment.mockResolvedValue(approved());
    const view = await service.purchase(1, buy('key-00000001'), T0);
    expect(view.expires_at).toEqual(new Date(T0.getTime() + 60 * DAY_MS));
  });

  it('one key never stands for two different purchases', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());
    await service.purchase(1, buy('key-00000001'), T0);
    await expect(
      service.purchase(1, buy('key-00000001', { offerCode: 'large' }), T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_007' });
    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
  });
});

describe('AiTopupService — PSE and Nequi in the Wompi window (QUI-1475)', () => {
  const window = (extra: Partial<AiTopupPurchaseInput> = {}) =>
    buy('key-00000001', {
      paymentMethod: 'checkout',
      userId: 7,
      returnUrl: 'https://tienda.example.com/admin/subscription',
      ...extra,
    });
  const txn = (status: string, extra: Record<string, unknown> = {}) =>
    ({
      data: [
        {
          id: 'txn-w',
          status,
          amount_in_cents: 2_500_000,
          payment_method_type: 'PSE',
          created_at: T0.toISOString(),
          ...extra,
        },
      ],
    }) as any;
  const later = new Date(T0.getTime() + 10 * 60_000);

  it('a store without a saved card gets the window signed for the exact amount', async () => {
    const { service, wompiProcessor, prisma, rows } = setup();
    prisma.subscription_payment_methods.findMany.mockResolvedValue([]);

    const view = await service.purchase(1, window({ offerCode: 'small' }), T0);

    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    expect(view).toMatchObject({ state: 'pending', awaiting_payment: true, tokens_remaining: 0 });
    expect(view.checkout).toEqual({
      public_key: 'pub_test',
      currency: 'COP',
      amount_in_cents: 1_200_000,
      reference: rows[0].reference,
      signature_integrity: `${rows[0].reference}|1200000|COP`,
      redirect_url: `https://tienda.example.com/admin/subscription?recarga=${view.id}`,
      customer_email: 'dueno@example.com',
    });
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(0);
  });

  it('a double tap opens one payment only: same row, same reference', async () => {
    const { service, rows } = setup();
    const [a, b] = await Promise.all([
      service.purchase(1, window(), T0),
      service.purchase(1, window(), T0),
    ]);
    const c = await service.purchase(1, window({ idempotencyKey: 'key-00000002' }), T0);
    expect(rows).toHaveLength(1);
    expect(new Set([a, b, c].map((v) => v.checkout?.reference)).size).toBe(1);
  });

  it('credits once when approved and keeps how it was paid', async () => {
    const { service, client, rows } = setup();
    const { id } = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));

    await service.handleWebhookEvent(rows[0].reference, later);
    const view = await service.confirm(1, id, {}, later);

    expect(view).toMatchObject({ state: 'paid', gateway_payment_method: 'PSE' });
    expect(view.checkout).toBeUndefined();
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);
  });

  it.each(['DECLINED', 'ERROR'])('%s adds no tokens and lets the store try again', async (status) => {
    const { service, client, rows } = setup();
    const { id } = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValueOnce(txn(status));

    expect((await service.confirm(1, id, {}, later)).state).toBe('failed');
    expect((await service.getActiveBalance(1, later)).tokens).toBe(0);

    const again = await service.purchase(1, window({ idempotencyKey: 'key-00000002' }), later);
    expect(again.id).not.toBe(id);
    expect(again.checkout?.reference).not.toBe(rows[0].reference);
  });

  it('an unpaid window does not block another size nor the card', async () => {
    const { service, wompiProcessor, rows } = setup();
    await service.purchase(1, window(), T0);
    const large = await service.purchase(
      1,
      window({ idempotencyKey: 'key-00000002', offerCode: 'large' }),
      later,
    );
    expect(large.checkout?.amount_in_cents).toBe(5_500_000);
    expect(rows[0]).toMatchObject({ state: 'failed', failure_reason: 'abandoned' });

    wompiProcessor.processPayment.mockResolvedValue(approved());
    const card = await service.purchase(1, buy('key-00000003'), later);
    expect(card.state).toBe('paid');
  });

  it('while the bank works on it, or cannot be asked, nothing new is opened', async () => {
    const { service, client, rows, wompiProcessor } = setup();
    const first = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockRejectedValueOnce(new Error('down'));
    const blind = await service.purchase(1, buy('key-00000002'), later);
    client.getTransactionsByReference.mockResolvedValueOnce(txn('PENDING'));
    const busy = await service.purchase(1, buy('key-00000003'), later);

    expect([blind.id, busy.id]).toEqual([first.id, first.id]);
    expect([blind.payment_unverified, busy.payment_unverified]).toEqual([true, false]);
    expect(busy.awaiting_payment).toBe(false);
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('says when the bank could not be asked, so nobody reads that nothing was charged', async () => {
    const { service, client } = setup();
    const { id } = await service.purchase(1, window(), T0);

    client.getTransactionsByReference.mockRejectedValue(new Error('down'));
    const blind = await service.confirm(1, id, {}, later);
    expect(blind).toMatchObject({ awaiting_payment: true, payment_unverified: true });
    expect(blind.checkout).toBeUndefined();
    expect((await service.listForStore(1, later)).topups[0].payment_unverified).toBe(true);
    // Every lookup has a limit: a hung gateway must not hang the window or the cron.
    expect(client.getTransactionsByReference).toHaveBeenLastCalledWith(
      expect.any(String),
      10_000,
    );

    client.getTransactionsByReference.mockResolvedValue({ data: [] } as any);
    expect(await service.confirm(1, id, {}, later)).toMatchObject({
      awaiting_payment: true,
      payment_unverified: false,
    });
    expect((await service.listForStore(1, later)).topups[0].payment_unverified).toBe(false);
  });

  it('a payment that turns out approved is shown instead of charging another one', async () => {
    const { service, client, rows, wompiProcessor } = setup();
    const first = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));

    const second = await service.purchase(1, buy('key-00000002'), later);

    expect(second).toMatchObject({ id: first.id, state: 'paid' });
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('a second approval of the same payment is credited once and kept for support', async () => {
    const { service, client, rows } = setup();
    await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
    await service.handleWebhookEvent(rows[0].reference, later);
    client.getTransactionsByReference.mockResolvedValue({
      data: [...txn('APPROVED').data, ...txn('APPROVED', { id: 'txn-extra' }).data],
    } as any);
    await service.handleWebhookEvent(rows[0].reference, later);

    expect(rows[0].metadata).toMatchObject({ extra_approvals: ['txn-extra'] });
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);

    // Support gives one back: the other one still pays for the tokens.
    client.getTransactionsByReference.mockResolvedValue({
      data: [...txn('VOIDED').data, ...txn('APPROVED', { id: 'txn-extra' }).data],
    } as any);
    expect((await service.handleWebhookEvent(rows[0].reference, later))?.state).toBe('paid');
    expect(rows[0].gateway_transaction_id).toBe('txn-extra');
    expect(rows[0].metadata).toMatchObject({
      extra_approvals: [],
      returned_transaction_id: 'txn-w',
    });
  });

  it('a payment made twice tells support once, however many times Wompi repeats it', async () => {
    const { service, client, rows, alerts } = setup();
    await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
    await service.handleWebhookEvent(rows[0].reference, later);
    expect(alerts.capture).not.toHaveBeenCalled();

    client.getTransactionsByReference.mockResolvedValue({
      data: [...txn('APPROVED').data, ...txn('APPROVED', { id: 'txn-extra' }).data],
    } as any);
    await service.handleWebhookEvent(rows[0].reference, later);
    await service.handleWebhookEvent(rows[0].reference, later);

    expect(alerts.capture).toHaveBeenCalledTimes(1);
    expect(alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ai_topup',
        severity: 'critical',
        storeId: 1,
        groupKey: `ai_topup|double_approval|${rows[0].id}`,
        details: expect.objectContaining({ 'Pagos por devolver': 1, 'Valor de la recarga': 25_000 }),
      }),
    );
  });

  it('two approvals found at once: one is credited and the other is kept for support', async () => {
    const { service, client, rows, alerts } = setup();
    await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue({
      data: [...txn('APPROVED').data, ...txn('APPROVED', { id: 'txn-extra' }).data],
    } as any);
    await service.handleWebhookEvent(rows[0].reference, later);

    expect(rows[0]).toMatchObject({
      state: 'paid',
      gateway_transaction_id: 'txn-w',
      metadata: { extra_approvals: ['txn-extra'] },
    });
    expect(alerts.capture).toHaveBeenCalledTimes(1);
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);
  });

  it('the second payment leaves the list for support once Wompi says it was given back', async () => {
    const { service, client, rows } = setup();
    await service.purchase(1, window(), T0);
    const both = (extra: string) =>
      ({
        data: [...txn('APPROVED').data, ...txn(extra, { id: 'txn-extra' }).data],
      }) as any;
    client.getTransactionsByReference.mockResolvedValue(both('APPROVED'));
    await service.handleWebhookEvent(rows[0].reference, later);
    expect(rows[0].metadata.extra_approvals).toEqual(['txn-extra']);

    client.getTransactionsByReference.mockResolvedValue(both('VOIDED'));
    expect((await service.handleWebhookEvent(rows[0].reference, later))?.state).toBe('paid');
    expect(rows[0].metadata.extra_approvals).toEqual([]);
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);
  });

  describe('credited while the bank still works on another payment of it', () => {
    const at = (min: number) => new Date(later.getTime() + min * 60_000);
    const both = (first: string, second: string) =>
      ({
        data: [...txn(first).data, ...txn(second, { id: 'txn-b' }).data],
      }) as any;

    async function credited() {
      const ctx = setup();
      await ctx.service.purchase(1, window(), T0);
      ctx.client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'PENDING'));
      const view = await ctx.service.handleWebhookEvent(ctx.rows[0].reference, at(0));
      expect(view).toMatchObject({ state: 'paid', failure_reason: null });
      return ctx;
    }

    it('the cron keeps asking and keeps the second approval for support', async () => {
      const { service, client, rows } = await credited();
      expect(await service.reconcilePending(at(5))).toEqual({ checked: 1, settled: 0 });
      // Wompi down or without an answer: it keeps its turn.
      client.getTransactionsByReference.mockResolvedValueOnce({ data: [] });
      expect((await service.reconcilePending(at(10))).checked).toBe(1);

      client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'APPROVED'));
      expect((await service.reconcilePending(at(15))).checked).toBe(1);
      expect(rows[0]).toMatchObject({
        state: 'paid',
        gateway_transaction_id: 'txn-w',
        failure_reason: null,
        metadata: { extra_approvals: ['txn-b'] },
      });
      expect((await service.getActiveBalance(1, at(15))).tokens).toBe(100_000_000);
      expect((await service.reconcilePending(at(20))).checked).toBe(0);
    });

    it('stops asking once the bank rejects the other one', async () => {
      const { service, client, rows } = await credited();
      client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'DECLINED'));
      expect((await service.reconcilePending(at(5))).checked).toBe(1);
      expect(rows[0]).toMatchObject({ state: 'paid', failure_reason: null });
      expect((await service.reconcilePending(at(10))).checked).toBe(0);
    });

    it('a payment started after crediting is followed from its first announcement', async () => {
      const { service, client, rows } = setup();
      await service.purchase(1, window(), T0);
      client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
      await service.handleWebhookEvent(rows[0].reference, at(0));
      client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'PENDING'));
      await service.handleWebhookEvent(rows[0].reference, at(1));

      client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'APPROVED'));
      expect((await service.reconcilePending(at(5))).checked).toBe(1);
      expect(rows[0].metadata.extra_approvals).toEqual(['txn-b']);
    });
  });

  describe('a second payment approved after the first one was returned', () => {
    const at = (min: number) => new Date(later.getTime() + min * 60_000);
    const both = (first: string, second: string) =>
      ({
        data: [...txn(first).data, ...txn(second, { id: 'txn-b' }).data],
      }) as any;

    async function returned() {
      const ctx = setup();
      await ctx.service.purchase(1, window(), T0);
      ctx.client.getTransactionsByReference.mockResolvedValue(both('APPROVED', 'PENDING'));
      await ctx.service.handleWebhookEvent(ctx.rows[0].reference, at(0));
      ctx.client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'PENDING'));
      const view = await ctx.service.handleWebhookEvent(ctx.rows[0].reference, at(1));
      expect(view?.state).toBe('reversed');
      return ctx;
    }

    it('is kept for support when Wompi announces it, without giving tokens', async () => {
      const { Logger } = jest.requireActual('@nestjs/common');
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { service, client, rows, alerts } = await returned();
        client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'APPROVED'));
        await service.handleWebhookEvent(rows[0].reference, at(2));

        expect(rows[0]).toMatchObject({
          state: 'reversed',
          failure_reason: 'voided',
          metadata: { extra_approvals: ['txn-b'], reversal: { reason: 'voided' } },
        });
        expect(
          errorSpy.mock.calls.some((c) => String(c[0]).includes('AI_TOPUP_DOUBLE_APPROVAL')),
        ).toBe(true);
        expect(alerts.capture).toHaveBeenCalledTimes(1);
        expect((await service.getActiveBalance(1, at(2))).tokens).toBe(0);

        // Support gives it back: nothing is left to return.
        client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'VOIDED'));
        await service.handleWebhookEvent(rows[0].reference, at(3));
        expect(rows[0].metadata.extra_approvals).toEqual([]);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('is found by the cron if the announcement never comes, and then it stops asking', async () => {
      const { service, client, rows } = await returned();
      expect((await service.reconcilePending(at(5))).checked).toBe(1);
      client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'APPROVED'));
      expect((await service.reconcilePending(at(10))).checked).toBe(1);
      expect(rows[0].metadata.extra_approvals).toEqual(['txn-b']);
      expect((await service.reconcilePending(at(15))).checked).toBe(0);
    });

    it('is not taken as processed while Wompi is down, and the cron asks again', async () => {
      const { service, client, rows } = await returned();
      client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'DECLINED'));
      await service.reconcilePending(at(5));
      expect((await service.reconcilePending(at(6))).checked).toBe(0);

      client.getTransactionsByReference.mockRejectedValue(new Error('timeout'));
      await expect(service.handleWebhookEvent(rows[0].reference, at(7))).rejects.toMatchObject({
        errorCode: 'AI_TOPUP_008',
      });
      client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'APPROVED'));
      await service.reconcilePending(at(10));
      expect(rows[0].metadata.extra_approvals).toEqual(['txn-b']);
    });

    it('announced while the cron was asking keeps its own turn', async () => {
      const { service, client, rows } = await returned();
      client.getTransactionsByReference.mockImplementationOnce(async () => {
        client.getTransactionsByReference.mockRejectedValueOnce(new Error('timeout'));
        await expect(service.handleWebhookEvent(rows[0].reference, at(6))).rejects.toThrow();
        return both('VOIDED', 'DECLINED');
      });
      await service.reconcilePending(at(5));
      client.getTransactionsByReference.mockResolvedValue(both('VOIDED', 'APPROVED'));
      expect((await service.reconcilePending(at(10))).checked).toBe(1);
      expect(rows[0].metadata.extra_approvals).toEqual(['txn-b']);
    });
  });

  it('leaving a payment asks the bank first: approved is credited, unknown is not closed', async () => {
    const { service, client } = setup();
    const { id } = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockRejectedValueOnce(new Error('down'));
    await expect(service.abandon(1, id, later)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_008',
    });
    client.getTransactionsByReference.mockResolvedValueOnce(txn('APPROVED'));
    expect((await service.abandon(1, id, later)).state).toBe('paid');
  });

  it('the bank takes the payment right before it is closed: it stays open and nothing else is charged', async () => {
    const { service, prisma, rows, wompiProcessor } = setup();
    const { id } = await service.purchase(1, window(), T0);
    const { updateMany } = prisma.store_ai_topups;
    const write = updateMany.getMockImplementation();
    // The webhook saves the transaction between the lookup and the close.
    const webhookFirst = async (args: any) => {
      if (args.data.failure_reason === 'abandoned') rows[0].gateway_transaction_id = 'txn-late';
      return write(args);
    };

    updateMany.mockImplementation(webhookFirst);
    const other = await service.purchase(1, buy('key-00000002'), later);
    expect(other).toMatchObject({ id, state: 'pending', awaiting_payment: false });
    rows[0].gateway_transaction_id = null;
    const left = await service.abandon(1, id, later);
    expect(left).toMatchObject({ id, state: 'pending', awaiting_payment: false });

    expect(rows).toHaveLength(1);
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
  });

  it('money that arrives after leaving is still credited, by webhook or by the cron', async () => {
    const { service, client, rows } = setup();
    const { id } = await service.purchase(1, window(), T0);
    expect((await service.abandon(1, id, later)).state).toBe('failed');

    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
    const run = await service.reconcilePending(new Date(T0.getTime() + DAY_MS));

    expect(run).toEqual({ checked: 1, settled: 1 });
    expect(rows[0]).toMatchObject({ state: 'paid', failure_reason: null });
    await service.handleWebhookEvent(rows[0].reference, later);
    expect((await service.getActiveBalance(1, later)).tokens).toBe(100_000_000);
  });

  describe('one top-up at a time', () => {
    const days = (n: number, min = 0) => new Date(T0.getTime() + n * DAY_MS + min * 60_000);

    it('a payment the bank is working on cannot be left, nor another one paid, until it ends', async () => {
      const { service, client, rows, wompiProcessor } = setup();
      wompiProcessor.processPayment.mockResolvedValue(approved());
      const { id } = await service.purchase(1, window(), T0);
      client.getTransactionsByReference.mockResolvedValue(txn('PENDING'));

      expect(await service.abandon(1, id, later)).toMatchObject({ id, state: 'pending', awaiting_payment: false });
      for (const other of [
        buy('key-00000002'),
        window({ idempotencyKey: 'key-00000003' }),
        window({ idempotencyKey: 'key-00000004', offerCode: 'large' }),
      ]) {
        const answer = await service.purchase(1, other, days(2));
        expect(answer).toMatchObject({ id, state: 'pending' });
        expect(answer.checkout).toBeUndefined();
      }
      expect(rows).toHaveLength(1);
      expect(wompiProcessor.processPayment).not.toHaveBeenCalled();

      client.getTransactionsByReference.mockResolvedValue(txn('DECLINED'));
      expect((await service.purchase(1, buy('key-00000005'), days(2, 5))).state).toBe('paid');
    });

    it('a payment the bank never settles frees the store after 3 days, and is credited if it arrives', async () => {
      const { service, client, rows, wompiProcessor } = setup();
      wompiProcessor.processPayment.mockResolvedValue(approved('txn-2'));
      await service.purchase(1, window(), T0);
      client.getTransactionsByReference.mockResolvedValue(txn('PENDING'));
      await service.reconcilePending(days(3, -1));
      expect(rows[0].state).toBe('pending');

      await service.reconcilePending(days(3));
      expect(rows[0]).toMatchObject({ state: 'failed', failure_reason: 'bank_timeout' });
      // Asking again does not block the store again.
      await service.reconcilePending(days(3, 5));
      expect(rows[0].state).toBe('failed');
      expect((await service.purchase(1, buy('key-00000002'), days(3, 6))).state).toBe('paid');

      client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
      await service.reconcilePending(days(3, 10));
      expect(rows[0]).toMatchObject({ state: 'paid', failure_reason: null });
    });

    it('the same for a card payment', async () => {
      const { service, client, rows, wompiProcessor } = setup();
      wompiProcessor.processPayment.mockResolvedValue({ success: true, status: 'pending', transactionId: 'txn-w' });
      await service.purchase(1, buy('key-00000001'), T0);
      client.getTransactionsByReference.mockResolvedValue(txn('PENDING'));
      await service.reconcilePending(days(3));
      expect(rows[0]).toMatchObject({ state: 'failed', failure_reason: 'bank_timeout' });
      client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
      await service.reconcilePending(days(4));
      expect(rows[0].state).toBe('paid');
    });

    it('a window that was left and then paid in its old tab blocks another payment', async () => {
      const { service, client, rows, wompiProcessor } = setup();
      const { id } = await service.purchase(1, window(), T0);
      await service.abandon(1, id, later);
      client.getTransactionsByReference.mockResolvedValue(txn('PENDING'));

      expect(await service.purchase(1, buy('key-00000002'), later)).toMatchObject({ id, state: 'pending' });
      expect(rows).toHaveLength(1);
      expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
    });

    it('if Wompi does not answer about a window left a moment ago, nothing else is charged', async () => {
      const { service, client, rows, wompiProcessor } = setup();
      wompiProcessor.processPayment.mockResolvedValue(approved());
      const { id } = await service.purchase(1, window(), T0);
      await service.abandon(1, id, later);

      client.getTransactionsByReference.mockRejectedValue(new Error('timeout'));
      await expect(service.purchase(1, buy('key-00000002'), later)).rejects.toMatchObject({
        errorCode: 'AI_TOPUP_008',
      });
      expect(rows).toHaveLength(1);
      expect(wompiProcessor.processPayment).not.toHaveBeenCalled();

      // It answers that nobody paid it: the sale goes on.
      client.getTransactionsByReference.mockResolvedValue({ data: [] } as any);
      expect((await service.purchase(1, buy('key-00000003'), later)).state).toBe('paid');
    });

    it('an old window Wompi does not answer about never blocks the store', async () => {
      const { service, client, wompiProcessor } = setup();
      wompiProcessor.processPayment.mockResolvedValue(approved());
      const { id } = await service.purchase(1, window(), T0);
      await service.abandon(1, id, later);
      client.getTransactionsByReference.mockRejectedValue(new Error('timeout'));
      expect((await service.purchase(1, buy('key-00000002'), days(1))).state).toBe('paid');
    });

    it('that payment takes the place of a newer window nobody paid', async () => {
      const { service, client, rows } = setup();
      const { id } = await service.purchase(1, window(), T0);
      const large = window({ idempotencyKey: 'key-00000002', offerCode: 'large' });
      const second = await service.purchase(1, large, later);
      const inBank = rows[0].reference;
      client.getTransactionsByReference.mockImplementation((async (reference: string) =>
        reference === inBank ? txn('PENDING') : { data: [] }) as any);

      const third = await service.purchase(1, { ...large, idempotencyKey: 'key-00000003' }, later);
      expect(third).toMatchObject({ id, state: 'pending', awaiting_payment: false });
      expect(rows.find((r) => r.id === second.id)).toMatchObject({ state: 'failed', failure_reason: 'abandoned' });
      expect(rows).toHaveLength(2);
    });

    it('a payment of one store never blocks another store', async () => {
      const { service, client } = setup();
      const first = await service.purchase(1, window(), T0);
      client.getTransactionsByReference.mockResolvedValue(txn('PENDING'));
      const other = await service.purchase(2, window(), later);
      expect(other.id).not.toBe(first.id);
      expect(other.checkout).toBeDefined();
    });
  });

  it('a late approval for another amount is never credited', async () => {
    const { service, client, rows } = setup();
    const { id } = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED', { amount_in_cents: 100 }));
    expect((await service.confirm(1, id, {}, later)).failure_reason).toBe('amount_mismatch');
    client.getTransactionsByReference.mockClear();
    await service.reconcilePending(new Date(T0.getTime() + DAY_MS));
    expect(client.getTransactionsByReference).not.toHaveBeenCalled();
    expect(rows[0].state).toBe('failed');
  });

  it('rejected and tried again in the same window goes back to pending', async () => {
    const { service, client } = setup();
    const { id } = await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValueOnce(txn('DECLINED'));
    expect((await service.confirm(1, id, {}, later)).state).toBe('failed');
    client.getTransactionsByReference.mockResolvedValueOnce(txn('PENDING', { id: 'txn-w2' }));
    expect(await service.confirm(1, id, {}, later)).toMatchObject({
      state: 'pending',
      awaiting_payment: false,
      failure_reason: null,
    });
  });

  it('a newer rejection does not hide another payment the bank is still working on', async () => {
    const { service, client, rows } = setup();
    const { id } = await service.purchase(1, window(), T0);
    const pse = txn('PENDING', { id: 'txn-pse', created_at: '2026-12-02T12:01:00.000Z' });
    const nequi = txn('DECLINED', { id: 'txn-nequi', created_at: '2026-12-02T12:03:00.000Z' });
    client.getTransactionsByReference.mockResolvedValue({
      data: [...pse.data, ...nequi.data],
    } as any);

    expect(await service.confirm(1, id, {}, later)).toMatchObject({
      state: 'pending',
      awaiting_payment: false,
    });
    // It cannot be left while the bank works on it.
    expect((await service.abandon(1, id, later)).state).toBe('pending');
    // Another purchase shows the one in process instead of charging.
    expect((await service.purchase(1, window({ idempotencyKey: 'key-otra-compra' }), later)).id).toBe(id);
    expect(rows).toHaveLength(1);

    // A rejection noted before the bank took the other payment is reopened.
    Object.assign(rows[0], { state: 'failed', gateway_transaction_id: 'txn-nequi' });
    expect(await service.confirm(1, id, {}, later)).toMatchObject({ state: 'pending' });
    expect(rows[0].gateway_transaction_id).toBe('txn-pse');
  });

  it('a returned payment takes back the unused tokens', async () => {
    const { service, client, rows } = setup();
    await service.purchase(1, window(), T0);
    client.getTransactionsByReference.mockResolvedValue(txn('APPROVED'));
    await service.handleWebhookEvent(rows[0].reference, later);
    client.getTransactionsByReference.mockResolvedValue(txn('VOIDED'));
    expect((await service.handleWebhookEvent(rows[0].reference, later))?.state).toBe('reversed');
    expect((await service.getActiveBalance(1, later)).tokens).toBe(0);
  });
});

describe('AiTopupService.listHistory (QUI-1475)', () => {
  it('lists paid, expired and returned top-ups of the store, newest first, without failed tries', async () => {
    const { service, rows } = setup();
    const old = addPaid(rows, 1, new Date(T0.getTime() - 40 * DAY_MS), 10);
    const live = addPaid(rows, 1, T0);
    addPaid(rows, 2, T0);
    addPaid(rows, 1, T0).state = 'failed';

    const { items, total } = await service.listHistory(1, { page: 1, limit: 10 }, T0);

    expect(total).toBe(2);
    expect(items.map((i) => i.id)).toEqual([live.id, old.id]);
    expect(items[1]).toMatchObject({ expired: true, tokens_remaining: 0, amount: 25_000 });
    expect((await service.listHistory(1, { page: 2, limit: 1 }, T0)).items[0].id).toBe(old.id);
  });
});

describe('AiTopupService — the invoice of each top-up (QUI-1502)', () => {
  it('notes one invoice with the credit, and none for the same news again', async () => {
    const { service, invoices, wompiProcessor, client, rows } = setup();
    invoices.vatOfSale.mockResolvedValue('excluded');
    wompiProcessor.processPayment.mockResolvedValue({ success: true, status: 'pending' });
    await service.purchase(1, buy('key-invoice-1'), T0);
    client.getTransactionsByReference.mockResolvedValue({
      data: [
        {
          id: 'txn-1',
          status: 'APPROVED',
          amount_in_cents: MEDIUM.price * 100,
          created_at: T0.toISOString(),
        },
      ],
    } as any);

    await Promise.all([service.confirm(1, rows[0].id), service.confirm(1, rows[0].id)]);

    expect(rows[0].state).toBe('paid');
    expect(invoices.owe).toHaveBeenCalledTimes(1);
    expect(invoices.owe).toHaveBeenCalledWith(expect.anything(), rows[0].id, 'excluded', expect.any(Date));
    expect(invoices.announce).toHaveBeenCalledTimes(1);
  });

  it('owes nothing with the switch off, nor for a rejected payment', async () => {
    const off = setup();
    off.wompiProcessor.processPayment.mockResolvedValue(approved());
    await off.service.purchase(1, buy('key-invoice-2'), T0);
    expect(off.rows[0].state).toBe('paid');
    expect(off.invoices.owe).not.toHaveBeenCalled();

    const rejected = setup();
    rejected.invoices.vatOfSale.mockResolvedValue('excluded');
    rejected.wompiProcessor.processPayment.mockResolvedValue({
      success: false,
      status: 'failed',
      transactionId: 'txn-2',
    });
    await rejected.service.purchase(1, buy('key-invoice-3'), T0);
    expect(rejected.rows[0].state).toBe('failed');
    expect(rejected.invoices.owe).not.toHaveBeenCalled();
  });

  it('tells the invoice once when the payment is returned', async () => {
    const { service, invoices, rows } = setup();
    invoices.returned.mockResolvedValue(true);
    const paid = addPaid(rows, 1, T0);
    const input = { reason: 'refunded', source: 'superadmin' } as const;
    await service.reverse(paid.id, input, T0);
    await service.reverse(paid.id, input, T0);
    expect(invoices.returned).toHaveBeenCalledTimes(1);
    expect(invoices.announce).toHaveBeenCalledTimes(1);
  });
});
