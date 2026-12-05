import { verifySignatureHeader } from '../../store/workflows/webhooks/webhook-signature';
import type { WebhookRequest } from '../../store/workflows/webhooks/webhook-transport';
import { ApiV1WebhookDispatcher, backoffMinutes } from './api-v1-webhook-dispatcher.service';
import { fakeEncryption, fakeWebhookPrisma } from './api-v1-webhook.testing';

const NOW = new Date('2026-12-04T15:00:00Z');
const SECRET = 'whsec_test-secret';

function setup(over: { sub?: Record<string, any>; delivery?: Record<string, any> } = {}) {
  const prisma = fakeWebhookPrisma({
    subscriptions: [
      {
        id: 1,
        store_id: 10,
        environment: 'live',
        url: 'https://aliado-ejemplo.co/hook',
        secret_enc: `enc:${SECRET}`,
        is_active: true,
        deleted_at: null,
        ...over.sub,
      },
    ],
    deliveries: [
      {
        id: BigInt(7),
        store_id: 10,
        subscription_id: 1,
        event_id: 'evt_abc',
        event_type: 'document.accepted',
        payload: { id: 'evt_abc', type: 'document.accepted', test: false, data: { document: { id: 5 } } },
        status: 'processing',
        attempts: 0,
        attempt_log: [],
        ...over.delivery,
      },
    ],
  });
  const dispatcher = new ApiV1WebhookDispatcher(prisma as any, fakeEncryption as any);
  const sent: WebhookRequest[] = [];
  let reply = { status: 200, body: 'ok' };
  dispatcher.transport = async (req) => {
    sent.push(req);
    return reply;
  };
  return {
    prisma,
    dispatcher,
    sent,
    row: () => prisma.api_webhook_deliveries.rows[0],
    reply: (status: number, body = '') => (reply = { status, body }),
  };
}

describe('ApiV1WebhookDispatcher', () => {
  it('signs the exact body with the subscription secret and sends the event id', async () => {
    const t = setup();
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('delivered');

    expect(t.sent).toHaveLength(1);
    const req = t.sent[0];
    expect(req.body).toBe(JSON.stringify(t.row().payload));
    expect(
      verifySignatureHeader(SECRET, req.headers['X-Vendix-Signature'], req.body, {
        now: NOW.getTime() / 1000,
      }),
    ).toBe(true);
    // Another secret or a tampered body never verifies.
    expect(verifySignatureHeader('whsec_other', req.headers['X-Vendix-Signature'], req.body, { now: NOW.getTime() / 1000 })).toBe(false);
    expect(verifySignatureHeader(SECRET, req.headers['X-Vendix-Signature'], `${req.body} `, { now: NOW.getTime() / 1000 })).toBe(false);
    expect(req.headers['X-Vendix-Event-Id']).toBe('evt_abc');
    expect(req.headers['X-Vendix-Event']).toBe('document.accepted');
    expect(req.headers['X-Vendix-Test']).toBeUndefined();
    expect(t.row()).toMatchObject({ status: 'delivered', attempts: 1, status_code: 200, delivered_at: NOW, next_attempt_at: null });
    expect(t.row().attempt_log).toEqual([
      { attempt: 1, at: NOW.toISOString(), status_code: 200, error: null, duration_ms: expect.any(Number) },
    ]);
  });

  it('marks test subscriptions with X-Vendix-Test', async () => {
    const t = setup({ sub: { environment: 'test' } });
    await t.dispatcher.deliver(BigInt(7), NOW);
    expect(t.sent[0].headers['X-Vendix-Test']).toBe('true');
  });

  it('retries a failure with backoff, logging every attempt, and gives up after the sixth', async () => {
    const t = setup();
    t.reply(503, 'Service   Unavailable');
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('failed');
    expect(t.row()).toMatchObject({
      status: 'failed',
      attempts: 1,
      status_code: 503,
      last_error: 'HTTP 503: Service Unavailable',
      next_attempt_at: new Date(NOW.getTime() + 60_000),
    });

    // Attempts 2..5 keep failing with growing delays (5m, 30m, 2h, 12h).
    for (const [attempt, minutes] of [[2, 5], [3, 30], [4, 120], [5, 720]]) {
      t.row().status = 'processing';
      await t.dispatcher.deliver(BigInt(7), NOW);
      expect(t.row()).toMatchObject({ status: 'failed', attempts: attempt });
      expect(t.row().next_attempt_at).toEqual(new Date(NOW.getTime() + minutes * 60_000));
    }
    t.row().status = 'processing';
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('dead');
    expect(t.row()).toMatchObject({ status: 'dead', attempts: 6, next_attempt_at: null });
    expect(t.sent).toHaveLength(6);
    // Same event id and body on every retry.
    expect(new Set(t.sent.map((r) => r.headers['X-Vendix-Event-Id']))).toEqual(new Set(['evt_abc']));
    expect(new Set(t.sent.map((r) => r.body)).size).toBe(1);
    expect(t.row().attempt_log.map((e: any) => e.attempt)).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it('keeps only the last 10 attempts in the log', async () => {
    const old = Array.from({ length: 10 }, (_, i) => ({ attempt: 10 - i }));
    const t = setup({ delivery: { attempts: 1, attempt_log: old } });
    t.reply(500);
    await t.dispatcher.deliver(BigInt(7), NOW);
    expect(t.row().attempt_log).toHaveLength(10);
    expect(t.row().attempt_log[0].attempt).toBe(2);
  });

  it('counts network errors as failures', async () => {
    const t = setup();
    t.dispatcher.transport = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('failed');
    expect(t.row()).toMatchObject({ status_code: null, last_error: 'connect ECONNREFUSED' });
  });

  it('never delivers to a disabled, deleted or other-store subscription', async () => {
    for (const sub of [{ is_active: false }, { deleted_at: NOW }, { store_id: 99 }]) {
      const t = setup({ sub });
      await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('dead');
      expect(t.sent).toHaveLength(0);
    }
  });

  it('does not send twice a delivery already delivered', async () => {
    const t = setup({ delivery: { status: 'delivered' } });
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('skipped');
    expect(t.sent).toHaveLength(0);
  });

  it('is dead at once when the stored URL is not https', async () => {
    const t = setup({ sub: { url: 'http://aliado-ejemplo.co/hook' } });
    await expect(t.dispatcher.deliver(BigInt(7), NOW)).resolves.toBe('dead');
    expect(t.sent).toHaveLength(0);
  });

  it('backoff follows 1m, 5m, 30m, 2h, 12h', () => {
    expect([1, 2, 3, 4, 5, 6].map(backoffMinutes)).toEqual([1, 5, 30, 120, 720, 720]);
  });
});
