import { freezeDate } from '../../../../../testing/freeze-date';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { sendCost } from './campaign-cost';
import { campaignMessageFailureText } from './campaign-failure-text';
import { isRetryableFailure } from './campaign-retry';
import { CRM_CAMPAIGN_RETRY_EVENT, CrmCampaignHistoryService } from './crm-campaign-history.service';

const STORE = 1;
const failure = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'failed',
  error_code: 'RATE_LIMITED',
  error_message: null,
  status_reason_code: null,
  conversation: { customer_id: id, contact_address: `+5730012345${String(id).padStart(2, '0')}` },
  ...overrides,
});
const send = (overrides: Record<string, unknown> = {}) => ({
  id: 30,
  name: 'Octubre',
  channel: 'sms',
  status: 'sent',
  is_prepared: false,
  body: 'Hola',
  segment_id: 4,
  segment_ids: [4],
  created_by_user_id: 9,
  started_at: new Date('2026-12-01T10:00:00Z'),
  scheduled_at: null,
  created_at: new Date('2026-12-01T09:00:00Z'),
  recipients_total: 3,
  recipients_sent: 3,
  recipients_pending: 0,
  recipients_maybe_charged: 0,
  estimated_cost: 0.02,
  charged_cost: null,
  ...overrides,
});

// Tuesday, 10 a. m. in Colombia: inside the legal hours of advertising.
beforeEach(() => freezeDate('2026-12-15T15:00:00Z'));
afterEach(() => jest.useRealTimers());

function setup(failed = [failure(1), failure(2, { error_code: 'TIMEOUT' }), failure(3)], campaign = send()) {
  const prisma = {
    crm_campaigns: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_messages: {
      findMany: jest.fn().mockResolvedValue(failed),
      count: jest.fn().mockResolvedValue(3),
      updateMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) => ({ count: where.id.in.length })),
    },
    store_users: {
      findMany: jest.fn(async ({ where }: { where: { user_id: { in: number[] } } }) =>
        where.user_id.in.map((user_id) => ({
          user_id,
          whatsapp_consent: 'opted_in',
          // Customer 3 unsubscribed after the first try.
          sms_consent: user_id === 3 ? 'opted_out' : 'opted_in',
          email_consent: 'opted_in',
          user: { first_name: `C${user_id}`, last_name: 'L', email: null, phone: `30012345${String(user_id).padStart(2, '0')}` },
        })),
      ),
    },
    audit_logs: { findMany: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({
      stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) },
      users: { findMany: jest.fn().mockResolvedValue([{ id: 9, first_name: 'Laura', last_name: 'Mesa' }]) },
    }),
    $transaction: jest.fn((work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(prisma)),
  };
  const refuse = () => new VendixHttpException({ code: 'CRM_CAMPAIGN_003', httpStatus: 409, devMessage: 'x' });
  const campaigns = {
    findOrFail: jest.fn().mockResolvedValue(campaign),
    get: jest.fn().mockResolvedValue({ ...campaign, segments: [], metrics: {} }),
    assertTemplateSendable: jest.fn().mockResolvedValue(undefined),
    assertChannelConnected: jest.fn().mockResolvedValue(undefined),
    assertConfirmed: jest.fn((estimate: { estimated_cost: number }, cost: number) => {
      if (estimate.estimated_cost !== cost) throw refuse();
    }),
    costOf: jest.fn(async (_s: number, _c: unknown, audience: { eligible: unknown[] }) => ({
      estimated_cost: audience.eligible.length * 0.01,
      currency: 'USD',
      spend_remaining: null,
      exceeds_spend_limit: false,
    })),
    maxRecipients: jest.fn().mockReturnValue(5000),
    withSegments: jest.fn(async (rows: unknown[]) => rows),
    withResults: jest.fn(async (rows: unknown[]) => rows),
    emailTemplatesOf: jest.fn().mockResolvedValue(() => ({})),
    failureReasons: jest.fn().mockResolvedValue(new Map()),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const events = { emit: jest.fn() };
  const service = new CrmCampaignHistoryService(
    prisma as never, campaigns as never, { get: () => undefined } as never, audit as never, events as never,
  );
  return { service, prisma, campaigns, audit, events };
}

const inStore = <T>(work: () => Promise<T>, context: Record<string, unknown> = {}) =>
  RequestContextService.runIsolated(
    { store_id: STORE, user_id: 9, is_super_admin: false, is_owner: true, permissions: [], ...context } as never,
    work,
  );

describe('CrmCampaignHistoryService (QUI-1482)', () => {
  describe('reintentar fallidos', () => {
    it('cuenta solo a quienes se les puede enviar otra vez y dice por qué los demás no', async () => {
      const { service } = setup();
      const estimate = await inStore(() => service.estimateRetry(30));
      // 1 goes; 2 may have arrived (no answer from the provider); 3 unsubscribed since then.
      expect(estimate).toMatchObject({
        segment_total: 3, recipients: 1, excluded_not_retryable: 1, excluded_opted_out: 1, estimated_cost: 0.01,
      });
    });

    it('dice cuántos de los que la reciben no tienen permiso registrado', async () => {
      const { service, prisma } = setup();
      const people = prisma.store_users.findMany.getMockImplementation()!;
      prisma.store_users.findMany.mockImplementation(async (args) =>
        (await people(args)).map((row) => (row.user_id === 1 ? { ...row, sms_consent: 'unknown' } : row)),
      );
      await expect(inStore(() => service.estimateRetry(30))).resolves.toMatchObject({
        recipients: 1, recipients_unknown_consent: 1,
      });
    });

    it('vuelve a poner en cola solo esos mensajes, en el mismo envío, y deja constancia', async () => {
      const { service, prisma, audit, events } = setup();
      await inStore(() => service.retry(30, 0.01));
      expect(prisma.crm_messages.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: { in: [1] }, store_id: STORE, campaign_id: 30, status: 'failed' },
        data: { status: 'queued', provider_message_id: null },
      });
      expect(events.emit).toHaveBeenCalledWith(
        CRM_CAMPAIGN_RETRY_EVENT,
        expect.objectContaining({ campaign_id: 30, message_ids: [1] }),
      );
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_retry', recipients: 1 }) }),
      );
    });

    it('con otro costo, o si alguien ya lo reintentó, no sale nada', async () => {
      const first = setup();
      await expect(inStore(() => first.service.retry(30, 0.5))).rejects.toBeInstanceOf(VendixHttpException);
      expect(first.prisma.$transaction).not.toHaveBeenCalled();
      const second = setup();
      second.prisma.crm_campaigns.updateMany.mockResolvedValue({ count: 0 });
      await expect(inStore(() => second.service.retry(30, 0.01))).rejects.toBeInstanceOf(VendixHttpException);
      expect(second.events.emit).not.toHaveBeenCalled();
    });

    it('no repite lo que pudo haber llegado ni lo que Meta o el correo rechazan siempre', () => {
      const row = { status: 'failed', error_code: 'PROVIDER_ERROR', error_message: null, status_reason_code: null };
      expect(isRetryableFailure(row)).toBe(true);
      expect(isRetryableFailure({ ...row, error_code: 'UNKNOWN' })).toBe(false);
      expect(isRetryableFailure({ ...row, error_message: '[131026] x' })).toBe(false);
      expect(isRetryableFailure({ ...row, status_reason_code: 'invalid_address' })).toBe(false);
      expect(isRetryableFailure({ ...row, status: 'bounced' })).toBe(false);
    });

    it.each([
      ['Network error ECONNRESET: fetch failed', false],
      ['Network error UND_ERR_SOCKET: fetch failed', false],
      ['Network error: fetch failed', false],
      ['Unexpected error while sending', false],
      ['read ECONNRESET', false],
      ['Network error ECONNREFUSED: fetch failed', true],
      ['Network error ENOTFOUND: fetch failed', true],
      ['[131000] Something went wrong: request timed out', true],
      ['Meta answered HTTP 500', true],
    ])('un corte sin confirmar no se repite: «%s» → %s', (error_message, retryable) => {
      const row = { status: 'failed', error_code: 'PROVIDER_ERROR', error_message, status_reason_code: null };
      expect(isRetryableFailure(row)).toBe(retryable);
      const reason = campaignMessageFailureText('whatsapp', row);
      if (retryable) expect(reason).not.toContain('no confirmó');
      else expect(reason).toContain('no confirmó');
    });
  });

  it('el historial ordena por la fecha del envío y dice quién lo hizo y cuánto costó', async () => {
    const { service, prisma } = setup();
    const rows = [
      send({ id: 1 }),
      send({ id: 2, status: 'scheduled', started_at: null, scheduled_at: new Date('2026-12-30T10:00:00Z') }),
      send({ id: 3, started_at: new Date('2026-12-05T10:00:00Z'), charged_cost: 0.03 }),
    ];
    prisma.crm_campaigns.findMany.mockResolvedValue(rows);
    const { data, total } = await inStore(() => service.list({ limit: 2 }));
    expect(total).toBe(3);
    expect(data.map((row) => row.id)).toEqual([2, 3]);
    expect(data[0]).toMatchObject({ cost: 0.02, cost_is_estimated: true, sent_by: { name: 'Laura Mesa', via: null } });
    // The price kept for each SMS is a quote of Vendix, not a charge of the provider.
    expect(data[1]).toMatchObject({ cost: 0.03, cost_is_estimated: true });
  });

  it('el costo es solo el de lo que salió', () => {
    const row = {
      status: 'cancelled', estimated_cost: 5, charged_cost: null,
      recipients_total: 500, recipients_sent: 10, recipients_pending: 0, recipients_maybe_charged: 0,
    };
    expect(sendCost(row)).toBe(0.1);
    expect(sendCost({ ...row, status: 'failed', recipients_sent: 0 })).toBe(0);
    expect(sendCost({ ...row, status: 'sent', recipients_sent: 500 })).toBe(5);
    // Never confirmed by the provider, but it may charge them.
    expect(sendCost({ ...row, recipients_maybe_charged: 2 })).toBe(0.12);
    expect(sendCost({ ...row, charged_cost: 0.09, recipients_maybe_charged: 2 })).toBe(0.11);
    expect(sendCost({ ...row, recipients_total: 0, recipients_sent: 0 })).toBe(0);
    // Closed as «sent» with nobody left to send to, before QUI-1482.
    expect(sendCost({ ...row, status: 'sent', recipients_total: 0, recipients_sent: 0 })).toBe(0);
    // Still going out, or scheduled: the confirmed one.
    expect(sendCost({ ...row, status: 'sending', recipients_pending: 490 })).toBe(5);
    expect(sendCost({ ...row, status: 'scheduled', recipients_total: 0, recipients_sent: 0 })).toBe(5);
  });

  it('si el segmento cambió antes de salir, lo enviado vale lo que costó al salir', async () => {
    const { service, prisma } = setup();
    // Confirmed for 1.000 customers at US$12.50; 100, 1.090 and 98 were left in the segment that day.
    const left = (id: number, sent: number) =>
      send({ id, channel: 'whatsapp', estimated_cost: 12.5, recipients_total: sent, recipients_sent: sent });
    prisma.crm_campaigns.findMany.mockResolvedValue([left(1, 100), left(2, 1090), left(3, 98), left(4, 1000)]);
    prisma.audit_logs.findMany.mockResolvedValue([
      { resource_id: 1, user_id: 9, metadata: { reason: 'crm_campaign_retry', recipients: 1, estimated_cost: 0.0125 } },
      // Before this fix only `recipients` was kept.
      { resource_id: 1, user_id: 9, metadata: { reason: 'crm_campaign_dispatched', recipients: 100, estimated_cost: 1.25 } },
      { resource_id: 2, user_id: 9, metadata: { reason: 'crm_campaign_dispatched', recipients: 1090, estimated_recipients: 1090, estimated_cost: 13.625 } },
      // Two asked for the «BAJA» after it was priced.
      { resource_id: 3, user_id: 9, metadata: { reason: 'crm_campaign_dispatched', recipients: 98, estimated_recipients: 100, estimated_cost: 1.25 } },
    ]);
    const { data } = await inStore(() => service.list({}));
    const costs = Object.fromEntries(data.map((row) => [row.id, row.cost]));
    expect(costs).toEqual({ 1: 1.25, 2: 13.625, 3: 1.225, 4: 12.5 });
    expect(data.every((row) => row.estimated_cost === 12.5)).toBe(true);
  });

  it('el filtro «Fallido» trae los viejos que se cerraron sin nadie, y «Enviado» no', async () => {
    const { service, prisma } = setup();
    const nobodyLeft = { recipients_total: 0, messages: { none: {} } };
    const asked = () => JSON.stringify(prisma.crm_campaigns.findMany.mock.calls.at(-1)?.[0].where);
    await inStore(() => service.list({ status: 'failed' }));
    expect(asked()).toContain(JSON.stringify(nobodyLeft));
    await inStore(() => service.list({ status: 'sent' }));
    expect(asked()).toMatch(/"NOT":\{"status":"sent","OR":\[.*"recipients_total":0/);
  });

  it('en la ficha del cliente, sin permiso de chats no va la conversación', async () => {
    const { service, prisma } = setup();
    prisma.crm_messages.findMany.mockResolvedValue([
      { id: 1, status: 'read', channel: 'sms', error_code: null, error_message: null, status_reason_code: null,
        conversation: { id: 7, assigned_user_id: 9 }, campaign: { id: 30, name: 'Octubre' } },
    ] as never);
    const owner = await inStore(() => service.forCustomer(4, {}));
    expect(owner.data[0].conversation_id).toBe(7);
    const other = await inStore(() => service.forCustomer(4, {}), {
      is_owner: false, permissions: ['store:crm_campaigns:send'],
    });
    expect(other.data[0].conversation_id).toBeNull();
  });
});
