import { AiTopupService } from './ai-topup.service';
import { AI_TOPUP_OFFER } from '../config/ai-topup.config';

/**
 * Cuotas de IA T7 — money invariants of the paid AI top-up.
 * In-memory fake of the only table the service writes (`store_ai_topups`),
 * enforcing the same unique indexes and CHECK as the migration.
 */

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
      if ('gt' in c && !(value && value > c.gt)) return false;
      if ('lte' in c && !(value && value <= c.lte)) return false;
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
  let nextId = 1;
  const uniqueViolation = () => Object.assign(new Error('unique'), { code: 'P2002' });

  const table = {
    findMany: jest.fn(async ({ where, orderBy, take }: any = {}) =>
      sortRows(rows.filter((r) => matches(r, where)), orderBy)
        .slice(0, take ?? undefined)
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
  return { prisma, rows, table, queryRaw };
}

function addPaid(
  rows: Row[],
  storeId: number,
  purchasedAt: Date,
  used = 0,
  tokens = AI_TOPUP_OFFER.tokens,
): Row {
  const row: Row = {
    id: rows.length + 100,
    store_id: storeId,
    store_subscription_id: storeId * 10,
    tokens_purchased: tokens,
    tokens_used: used,
    amount: AI_TOPUP_OFFER.price,
    currency: 'COP',
    state: 'paid',
    idempotency_key: `seed-${rows.length}`,
    reference: `seed_ref_${rows.length}`,
    gateway_transaction_id: `txn-seed-${rows.length}`,
    payment_method_id: 77,
    failure_reason: null,
    purchased_at: purchasedAt,
    expires_at: new Date(purchasedAt.getTime() + 30 * DAY_MS),
    created_at: purchasedAt,
    updated_at: purchasedAt,
  };
  rows.push(row);
  return row;
}

function approved(id = 'txn-1', cents = AI_TOPUP_OFFER.price * 100) {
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
  const service = new AiTopupService(
    db.prisma,
    platformGw as any,
    wompiProcessor as any,
    factory as any,
  );
  return { ...db, service, wompiProcessor, client, platformGw, factory };
}

describe('AiTopupService — offer (R10, R18)', () => {
  it('is 100.000.000 tokens for $25.000 COP valid 30 days', () => {
    const { service } = setup();
    expect(service.getOffer()).toEqual({
      tokens: 100_000_000,
      price: 25_000,
      currency: 'COP',
      validity_days: 30,
    });
  });
});

describe('AiTopupService.purchase — charge and credit', () => {
  it('charges the subscription saved card (COF) for the offer price and credits on APPROVED', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());

    const view = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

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

    const a = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    const b = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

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

    const a = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    const b = await service.purchase(1, { idempotencyKey: 'key-00000002' }, T0);

    expect(wompiProcessor.processPayment).toHaveBeenCalledTimes(1);
    expect(b.id).toBe(a.id);
    expect(rows).toHaveLength(1);
  });

  it('two concurrent purchases with different keys open only one charge', async () => {
    const { service, wompiProcessor, rows } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved());

    const [a, b] = await Promise.all([
      service.purchase(1, { idempotencyKey: 'key-00000001' }, T0),
      service.purchase(1, { idempotencyKey: 'key-00000002' }, T0),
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

    const view = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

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
    const declined = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    expect(declined.state).toBe('failed');
    expect(declined.failure_reason).toBe('DECLINED');

    wompiProcessor.processPayment.mockRejectedValueOnce(new Error('timeout'));
    const unknown = await service.purchase(1, { idempotencyKey: 'key-00000002' }, T0);
    expect(unknown.state).toBe('pending');
  });

  it('does not credit an APPROVED charge for a different amount', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue(approved('txn-x', 100));

    const view = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

    expect(view.state).toBe('failed');
    expect(view.failure_reason).toBe('amount_mismatch');
    expect((await service.getActiveBalance(1, T0)).tokens).toBe(0);
  });

  it('refuses to charge without a saved card on the subscription', async () => {
    const { service, wompiProcessor, prisma } = setup();
    prisma.subscription_payment_methods.findMany.mockResolvedValue([]);

    await expect(
      service.purchase(1, { idempotencyKey: 'key-00000001' }, T0),
    ).rejects.toMatchObject({ errorCode: 'AI_TOPUP_001' });
    expect(wompiProcessor.processPayment).not.toHaveBeenCalled();
  });

  it('refuses a store without subscription', async () => {
    const { service, wompiProcessor } = setup();
    await expect(
      service.purchase(9, { idempotencyKey: 'key-00000001' }, T0),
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
    const pending = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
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
    const a = await service.confirm(1, pending.id, later);
    const b = await service.confirm(1, pending.id, later);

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
    const pending = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

    client.getTransactionsByReference.mockRejectedValueOnce(new Error('down'));
    expect((await service.confirm(1, pending.id, new Date(T0.getTime() + 2 * 3600_000))).state).toBe('pending');

    client.getTransactionsByReference.mockResolvedValueOnce({ data: [] });
    expect((await service.confirm(1, pending.id, new Date(T0.getTime() + 60_000))).state).toBe('pending');

    client.getTransactionsByReference.mockResolvedValueOnce({ data: [] });
    expect((await service.confirm(1, pending.id, new Date(T0.getTime() + 3600_000))).state).toBe('failed');
  });

  it('rejects confirming a top-up of another store', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockResolvedValue({ success: true, status: 'pending', transactionId: 'p' });
    const mine = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

    await expect(service.confirm(2, mine.id, T0)).rejects.toMatchObject({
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

    expect(res.offer.tokens).toBe(100_000_000);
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

    const first = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    expect(first.state).toBe('failed');
    expect(first.failure_reason).toBe('payment_source_revoked');
    expect(first.tokens_remaining).toBe(0);

    // A minute later, with the card updated, a new purchase charges again
    // instead of returning a «Pago en confirmación» for one hour.
    wompiProcessor.processPayment.mockResolvedValueOnce(approved('txn-2'));
    const second = await service.purchase(
      1,
      { idempotencyKey: 'key-00000002' },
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
    const view = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    expect(view.state).toBe('failed');
    expect(view.failure_reason).toBe('charge_not_attempted');
  });

  it('a timeout (charge may exist) still stays pending — never closed blind', async () => {
    const { service, wompiProcessor } = setup();
    wompiProcessor.processPayment.mockRejectedValue(new Error('socket hang up'));
    const view = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
    expect(view.state).toBe('pending');
  });
});

describe('AiTopupService — subscription state (P3-3)', () => {
  it('refuses to sell a top-up to a cancelled subscription, before charging', async () => {
    const { service, wompiProcessor, rows } = setup();
    await expect(
      service.purchase(3, { idempotencyKey: 'key-00000001' }, T0),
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
      { idempotencyKey: 'key-00000001' },
      T0,
    );
    expect(view.purchased_at).toEqual(T0);
    expect(view.expires_at).toEqual(new Date(T0.getTime() + 30 * DAY_MS));
  });

  it('the cron credits an approved pending charge with the payment time, even days later', async () => {
    const { service, wompiProcessor, client } = setup();
    wompiProcessor.processPayment.mockResolvedValue(pendingResult());
    await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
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
    await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);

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
    await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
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
    const pending = await service.purchase(1, { idempotencyKey: 'key-00000001' }, T0);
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
