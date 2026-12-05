import { VendixHttpException } from '../../../common/errors';
import { ApiV1WebhooksService } from './api-v1-webhooks.service';
import { fakeEncryption, fakeWebhookPrisma } from './api-v1-webhook.testing';

const STORE_A = { store_id: 10, organization_id: 1, environment: 'live' as const, api_key_id: 5 };
const STORE_B = { store_id: 20, organization_id: 2, environment: 'live' as const, api_key_id: 6 };
const TEST_A = { ...STORE_A, environment: 'test' as const, api_key_id: 7 };

function setup() {
  const prisma = fakeWebhookPrisma();
  const service = new ApiV1WebhooksService(prisma as any, fakeEncryption as any);
  service.resolver = async () => [{ address: '93.184.216.34', family: 4 }];
  return { prisma, service };
}

const body = { url: 'https://aliado-ejemplo.co/hook', events: ['document.accepted'] };

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected an error');
}

describe('ApiV1WebhooksService', () => {
  it('creates with the secret once; reads never show it', async () => {
    const t = setup();
    const created = await t.service.create(STORE_A, body);
    expect(created.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(created).toMatchObject({ environment: 'live', test: false, events: ['document.accepted'], is_active: true });
    expect(created.secret_hint).toBe(`whsec_…${created.secret.slice(-4)}`);
    // Stored encrypted, never in clear.
    expect(t.prisma.api_webhook_subscriptions.rows[0].secret_enc).toBe(`enc:${created.secret}`);

    const listed = await t.service.list(STORE_A);
    const got = await t.service.get(STORE_A, created.id);
    for (const view of [listed[0], got]) {
      expect(view).not.toHaveProperty('secret');
      expect(view).not.toHaveProperty('secret_enc');
      expect(JSON.stringify(view)).not.toContain(created.secret);
    }
  });

  it('only accepts https URLs (422 on url)', async () => {
    const t = setup();
    for (const url of ['http://aliado-ejemplo.co/hook', 'https://localhost/hook', 'https://10.0.0.1/hook', 'ftp://x.co']) {
      const e = await errorOf(t.service.create(STORE_A, { ...body, url }));
      expect(e.getStatus()).toBe(422);
      expect((e.getResponse() as any).details.fields.url[0]).toContain('https');
    }
    expect(t.prisma.api_webhook_subscriptions.rows).toHaveLength(0);
  });

  it('rejects a host that resolves to a private address', async () => {
    const t = setup();
    t.service.resolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const e = await errorOf(t.service.create(STORE_A, body));
    expect(e.getStatus()).toBe(422);
  });

  it('rejects a URL whose percent-encoded normalized form exceeds 500 characters (422)', async () => {
    const t = setup();
    // 250 non-ASCII characters fit raw <= 500, but encode to > 750 chars in url.toString()
    const expanded = `https://aliado-ejemplo.co/${'é'.repeat(200)}`;
    expect(expanded.length).toBeLessThanOrEqual(500);
    const e = await errorOf(t.service.create(STORE_A, { ...body, url: expanded }));
    expect(e.getStatus()).toBe(422);
    expect((e.getResponse() as any).details.fields.url[0]).toContain('500');
  });

  it('isolation: another store or environment gets 404 and sees nothing', async () => {
    const t = setup();
    const created = await t.service.create(STORE_A, body);
    expect(await t.service.list(STORE_B)).toEqual([]);
    expect(await t.service.list(TEST_A)).toEqual([]);
    for (const p of [STORE_B, TEST_A]) {
      expect((await errorOf(t.service.get(p, created.id))).getStatus()).toBe(404);
      expect((await errorOf(t.service.update(p, created.id, { is_active: false }))).getStatus()).toBe(404);
      expect((await errorOf(t.service.remove(p, created.id))).getStatus()).toBe(404);
      expect((await errorOf(t.service.deliveries(p, created.id))).getStatus()).toBe(404);
    }
    expect(t.prisma.api_webhook_subscriptions.rows[0]).toMatchObject({ is_active: true, deleted_at: null });
  });

  it('a test key creates a test subscription', async () => {
    const t = setup();
    const created = await t.service.create(TEST_A, body);
    expect(created).toMatchObject({ environment: 'test', test: true });
  });

  it('updates fields and enforces the active limit (10 per store and environment)', async () => {
    const t = setup();
    const ids: number[] = [];
    for (let i = 0; i < 10; i++) ids.push((await t.service.create(STORE_A, body)).id);
    expect((await errorOf(t.service.create(STORE_A, body))).getStatus()).toBe(409);
    // Another store is not affected.
    await expect(t.service.create(STORE_B, body)).resolves.toBeDefined();

    const paused = await t.service.update(STORE_A, ids[0], { is_active: false, events: ['document.rejected'] });
    expect(paused).toMatchObject({ is_active: false, events: ['document.rejected'] });
    await t.service.create(STORE_A, body);
    expect((await errorOf(t.service.update(STORE_A, ids[0], { is_active: true }))).getStatus()).toBe(409);
  });

  it('remove stops the subscription and cancels its pending deliveries only', async () => {
    const t = setup();
    const created = await t.service.create(STORE_A, body);
    t.prisma.api_webhook_deliveries.rows.push(
      { id: BigInt(1), store_id: 10, subscription_id: created.id, event_id: 'e1', status: 'pending' },
      { id: BigInt(2), store_id: 10, subscription_id: created.id, event_id: 'e2', status: 'delivered' },
      { id: BigInt(3), store_id: 20, subscription_id: 99, event_id: 'e3', status: 'pending' },
    );
    await expect(t.service.remove(STORE_A, created.id)).resolves.toEqual({ id: created.id, deleted: true });
    expect(t.prisma.api_webhook_deliveries.rows.map((d) => d.status)).toEqual(['dead', 'delivered', 'pending']);
    expect((await errorOf(t.service.get(STORE_A, created.id))).getStatus()).toBe(404);
    expect(await t.service.list(STORE_A)).toEqual([]);
  });
});
