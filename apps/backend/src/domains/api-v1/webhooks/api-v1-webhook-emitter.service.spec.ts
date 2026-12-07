import { ApiV1WebhookEmitter } from './api-v1-webhook-emitter.service';
import { ApiV1WebhookEventsListener } from './api-v1-webhook-events.listener';
import { webhookEventId } from './api-v1-webhook.constants';
import { fakeWebhookPrisma } from './api-v1-webhook.testing';

const sub = (id: number, store_id: number, extra: Record<string, any> = {}) => ({
  id,
  store_id,
  environment: 'live',
  is_active: true,
  deleted_at: null,
  event_types: ['document.issued', 'document.accepted', 'document.rejected', 'document.radian_event'],
  ...extra,
});

const invoice = (id: number, store_id: number, invoice_type = 'sales_invoice') => ({
  id,
  store_id,
  invoice_type,
  invoice_number: `FE-${id}`,
  status: 'accepted',
  dian_status: 'accepted',
});

function setup() {
  const prisma = fakeWebhookPrisma({
    subscriptions: [
      sub(1, 10),
      sub(2, 20), // another store
      sub(3, 10, { environment: 'test' }), // same store, test environment
      sub(4, 10, { event_types: ['document.rejected'] }), // not subscribed to accepted
      sub(5, 10, { is_active: false }),
      sub(6, 10, { deleted_at: new Date() }),
    ],
    invoices: [invoice(100, 10), invoice(200, 20), invoice(300, 10, 'support_document')],
  });
  const emitter = new ApiV1WebhookEmitter(prisma as any);
  const listener = new ApiV1WebhookEventsListener(prisma as any, emitter);
  const deliveries = () => prisma.api_webhook_deliveries.rows;
  return { prisma, emitter, listener, deliveries };
}

describe('ApiV1 webhook events (isolation and duplicates)', () => {
  it('an accepted document of a store only reaches that store’s live subscriptions to the event', async () => {
    const t = setup();
    await t.listener.onAccepted({ invoice_id: 100, store_id: 10 });

    expect(t.deliveries().map((d) => [d.subscription_id, d.event_type])).toEqual([
      [1, 'document.issued'],
      [1, 'document.accepted'],
    ]);
    expect(t.deliveries().every((d) => d.store_id === 10)).toBe(true);
    const body = t.deliveries()[1].payload;
    expect(body).toMatchObject({
      id: webhookEventId({ environment: 'live', store_id: 10, type: 'document.accepted', document_id: 100 }),
      type: 'document.accepted',
      api_version: 'v1',
      environment: 'live',
      test: false,
      data: { document: { id: 100, kind: 'invoice', number: 'FE-100', environment: 'live', test: false } },
    });
  });

  it('platform SaaS invoices (fiscal transmission ids) publish nothing', async () => {
    const t = setup();
    await t.listener.onAccepted({ invoice_id: 100, store_id: 10, platform_transmission: true });
    expect(t.deliveries()).toHaveLength(0);
  });

  it('a signal naming a document of another store publishes nothing', async () => {
    const t = setup();
    await t.listener.onAccepted({ invoice_id: 200, store_id: 10 });
    expect(t.deliveries()).toHaveLength(0);
  });

  it('un documento soporte emitido por /v1 sí publica a las suscripciones live del comercio vía support_document.accepted', async () => {
    const t = setup();
    // Verify the NestJS @OnEvent metadata actually subscribes to support_document.accepted
    // (InvoiceFlowService emits support_document.accepted for support_document and support_adjustment_note).
    const acceptedMeta = Reflect.getMetadata(
      'EVENT_LISTENER_METADATA',
      ApiV1WebhookEventsListener.prototype.onAccepted,
    );
    const supportMeta = Reflect.getMetadata(
      'EVENT_LISTENER_METADATA',
      ApiV1WebhookEventsListener.prototype.onSupportDocumentAccepted,
    );
    expect(acceptedMeta).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'invoice.accepted' })]),
    );
    expect(supportMeta).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'support_document.accepted' })]),
    );

    await t.listener.onSupportDocumentAccepted({ invoice_id: 300, store_id: 10 });
    // #1648: el documento soporte ya se emite por la API, así que publica
    // issued + accepted solo a la suscripción live de la tienda 10.
    const deliveries = t.deliveries();
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d: { subscription_id?: number }) => d.subscription_id === 1)).toBe(true);
  });

  it('rejection publishes issued + rejected to subscribers of each', async () => {
    const t = setup();
    await t.listener.onRejected({ invoice_id: 100, store_id: 10 });
    const pairs = t.deliveries().map((d) => [d.subscription_id, d.event_type]);
    expect(pairs.sort()).toEqual([
      [1, 'document.issued'],
      [1, 'document.rejected'],
      [4, 'document.rejected'],
    ]);
  });

  it('a duplicate event is enqueued once per subscription (same event id)', async () => {
    const t = setup();
    await t.listener.onAccepted({ invoice_id: 100, store_id: 10 });
    await t.listener.onAccepted({ invoice_id: 100, store_id: 10 });
    expect(t.deliveries().map((d) => d.event_type)).toEqual([
      'document.issued',
      'document.accepted',
    ]);
  });

  it('RADIAN: only accepted events, one per event row', async () => {
    const t = setup();
    const base = { invoice_id: 100, store_id: 10, event_code: '030', cude: 'CUDE1', issued_at: null };
    await t.listener.onRadianEvent({ ...base, event_row_id: 1, status: 'rejected' });
    await t.listener.onRadianEvent({ ...base, event_row_id: 1, status: 'accepted' });
    await t.listener.onRadianEvent({ ...base, event_row_id: 1, status: 'accepted' });
    await t.listener.onRadianEvent({ ...base, event_row_id: 2, status: 'accepted' });
    expect(t.deliveries()).toHaveLength(2);
    expect(t.deliveries()[0].payload.data.radian_event).toEqual({
      id: 1,
      event_code: '030',
      cude: 'CUDE1',
      status: 'accepted',
      issued_at: null,
    });
  });

  it('simulations publish test events (issued + accepted) only to test subscriptions, once', async () => {
    const t = setup();
    const doc = { id: 'test_abc', kind: 'invoice', environment: 'test', test: true, emission: { success: true } } as any;
    await t.emitter.publishSimulation(10, doc);
    await t.emitter.publishSimulation(10, doc); // same Idempotency-Key + body
    expect(t.deliveries().map((d) => [d.subscription_id, d.event_type])).toEqual([
      [3, 'document.issued'],
      [3, 'document.accepted'],
    ]);
    const body = t.deliveries()[0].payload;
    expect(body).toMatchObject({ environment: 'test', test: true, data: { document: { id: 'test_abc', test: true } } });
    expect(body.data.document.emission).toBeUndefined();
  });

  it('a store without live subscriptions to the event never reads the invoice', async () => {
    const t = setup();
    const invoiceReads = jest.spyOn(t.prisma.invoices, 'findFirst');
    // Store 30 has no subscriptions; store 20 only has live ones to other stores' events.
    await t.listener.onAccepted({ invoice_id: 100, store_id: 30 });
    t.prisma.api_webhook_subscriptions.rows.push(
      sub(7, 30, { event_types: ['document.radian_event'] }),
      sub(8, 30, { environment: 'test' }),
    );
    await t.listener.onAccepted({ invoice_id: 100, store_id: 30 });

    expect(invoiceReads).not.toHaveBeenCalled();
    expect(t.deliveries()).toEqual([]);
  });

  it('a store with a live subscription to any of the events reads the invoice once', async () => {
    const t = setup();
    const invoiceReads = jest.spyOn(t.prisma.invoices, 'findFirst');
    await t.listener.onRejected({ invoice_id: 100, store_id: 10 });

    expect(invoiceReads).toHaveBeenCalledTimes(1);
    expect(t.deliveries().map((d) => [d.subscription_id, d.event_type]).sort()).toEqual([
      [1, 'document.issued'],
      [1, 'document.rejected'],
      [4, 'document.rejected'],
    ]);
  });

  it('never throws: a database failure is swallowed', async () => {
    const t = setup();
    t.prisma.api_webhook_subscriptions.findMany = async () => {
      throw new Error('db down');
    };
    await expect(t.listener.onAccepted({ invoice_id: 100, store_id: 10 })).resolves.toBeUndefined();
  });

  it('event ids are deterministic and differ by environment, store, type and document', () => {
    const a = { environment: 'live' as const, store_id: 10, type: 'document.accepted' as const, document_id: 1 };
    expect(webhookEventId(a)).toBe(webhookEventId({ ...a }));
    expect(webhookEventId(a)).toMatch(/^evt_[0-9a-f]{40}$/);
    for (const other of [
      { ...a, environment: 'test' as const },
      { ...a, store_id: 11 },
      { ...a, type: 'document.issued' as const },
      { ...a, document_id: 2 },
    ]) {
      expect(webhookEventId(other)).not.toBe(webhookEventId(a));
    }
  });
});
