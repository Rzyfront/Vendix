// The real EmailService pulls in the provider SDKs (nodemailer); only its
// class token matters here (the code under test gets a double).
jest.mock('../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('@aws-sdk/client-sns', () => ({}), { virtual: true });

import { Logger } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import { freezeDate } from '../../testing/freeze-date';
import { CrmOutboundProcessor } from './crm-outbound.processor';
import { CrmOutboundJob } from './crm-outbound.constants';
import { MessagingService } from '../messaging.service';
import { RequestContextService } from '../../common/context/request-context.service';

// Wednesday, 10 a. m. in Colombia: inside the legal hours of advertising.
beforeEach(() => freezeDate('2026-10-28T15:00:00Z'));
afterEach(() => jest.useRealTimers());

const LAST_INBOUND = new Date('2026-10-31T10:00:00Z');

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 77,
    store_id: 10,
    conversation_id: 3,
    direction: 'outbound',
    channel: 'whatsapp',
    status: 'queued',
    body: 'Hola',
    template_name: null,
    template_language: null,
    template_variables: null,
    media: null,
    provider: 'meta_cloud',
    conversation: {
      id: 3,
      contact_address: '+573001234567',
      last_inbound_at: LAST_INBOUND,
      assigned_user_id: 5,
    },
    ...overrides,
  };
}

function job(attemptsMade = 0, attempts = 5): Job<CrmOutboundJob> {
  return {
    id: 'crm-outbound-77',
    data: { message_id: 77 },
    attemptsMade,
    opts: { attempts },
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
  } as unknown as Job<CrmOutboundJob>;
}

function setup(
  message: ReturnType<typeof row> | null = row(),
  renderer?: { render: jest.Mock },
  s3?: { getPresignedUrl: jest.Mock },
) {
  const prisma = {
    crm_messages: {
      findUnique: jest.fn().mockResolvedValue(message),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    crm_message_templates: { count: jest.fn().mockResolvedValue(0) },
  };
  const messaging = {
    send: jest.fn().mockResolvedValue({
      status: 'sent',
      provider: 'meta_cloud',
      provider_message_id: 'wamid.1',
      retryable: false,
    }),
  } as unknown as MessagingService;
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const processor = new CrmOutboundProcessor(
    prisma as never,
    messaging,
    events as never,
    { get: () => renderer ?? null } as never,
    s3 as never,
  );
  return { processor, prisma, messaging, events };
}

describe('CrmOutboundProcessor', () => {
  it('publishes the sent status to the inbox stream with the assignee', async () => {
    const { processor, events } = setup();

    await processor.process(job());

    expect(events.publish).toHaveBeenCalledWith({
      type: 'crm.message',
      store_id: 10,
      conversation_id: 3,
      assigned_user_id: 5,
      message_id: 77,
      status: 'sent',
      direction: 'outbound',
    });
  });

  describe('QUI-1524 · files sent from the inbox', () => {
    const media = [
      { type: 'document', mime: 'application/pdf', filename: 'c.pdf', s3_key: 'org/c.pdf', size_bytes: 9 },
    ];

    it('signs the stored key right before sending, with the text as caption', async () => {
      const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://signed/c.pdf') };
      const { processor, messaging } = setup(row({ media }), undefined, s3);
      await processor.process(job());
      expect((messaging.send as jest.Mock).mock.calls[0][0]).toMatchObject({
        body: 'Hola',
        media: [{ type: 'document', url: 'https://signed/c.pdf', filename: 'c.pdf' }],
      });
    });

    it('a voice note reaches the provider marked as one', async () => {
      const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://signed/n.ogg') };
      const note = { type: 'audio', mime: 'audio/ogg; codecs=opus', s3_key: 'org/n.ogg', voice: true };
      const { processor, messaging } = setup(row({ body: null, media: [note] }), undefined, s3);
      await processor.process(job());
      const sent = (messaging.send as jest.Mock).mock.calls[0][0];
      expect(sent.media).toEqual([{ type: 'audio', url: 'https://signed/n.ogg', voice: true }]);
      expect(sent.body).toBeUndefined();
    });

    it('never sends the caption alone when the link cannot be signed: the job retries', async () => {
      const s3 = { getPresignedUrl: jest.fn().mockRejectedValue(new Error('no credentials')) };
      const { processor, prisma, messaging } = setup(row({ media }), undefined, s3);
      await expect(processor.process(job())).rejects.toThrow('no credentials');
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
      expect(messaging.send).not.toHaveBeenCalled();
    });

    it('the last attempt without a link marks it failed and tells the inbox', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const s3 = { getPresignedUrl: jest.fn().mockRejectedValue(new Error('no credentials')) };
      const { processor, prisma, messaging, events } = setup(row({ media }), undefined, s3);
      await processor.process(job(4));
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 77, status: 'queued' },
        data: expect.objectContaining({ status: 'failed', error_code: 'MEDIA_UNAVAILABLE' }),
      });
      expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
      expect(messaging.send).not.toHaveBeenCalled();
    });
  });

  it('publishes nothing when the guarded update changed no row', async () => {
    const { processor, prisma, events } = setup();
    prisma.crm_messages.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await processor.process(job());

    expect(events.publish).not.toHaveBeenCalled();
  });

  it('r9 H4: an early delivery event keeps its status; the row still gains the provider id and send date', async () => {
    const { processor, prisma, events } = setup();
    prisma.crm_messages.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await processor.process(job());

    const backfill = prisma.crm_messages.updateMany.mock.calls[2][0];
    expect(backfill.where).toEqual({
      id: 77,
      status: { in: ['delivered', 'bounced', 'read'] },
      sent_at: null,
    });
    expect(backfill.data).toEqual({
      provider: 'meta_cloud',
      provider_message_id: 'wamid.1',
      sent_at: expect.any(Date),
    });
    expect(backfill.data).not.toHaveProperty('status');
    expect(events.publish).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('sends a queued message inside the store context and marks it sent', async () => {
    const { processor, prisma, messaging } = setup();
    const runSpy = jest.spyOn(RequestContextService, 'runIsolated');

    await processor.process(job());

    expect(runSpy.mock.calls[0][0]).toMatchObject({ store_id: 10 });
    expect(messaging.send).toHaveBeenCalledWith({
      store_id: 10,
      channel: 'whatsapp',
      to: '+573001234567',
      body: 'Hola',
      last_inbound_at: LAST_INBOUND,
      idempotency_key: '77',
      crm_message_id: 77,
    });
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: expect.objectContaining({
        status: 'sent',
        provider: 'meta_cloud',
        provider_message_id: 'wamid.1',
        sent_at: expect.any(Date),
        error_code: null,
        error_message: null,
        status_reason_code: null,
      }),
    });
  });

  it('SMS: passes the customer for the consent check and stores the cost', async () => {
    const { processor, prisma, messaging } = setup(
      row({
        channel: 'sms',
        provider: 'sns_sms',
        conversation: {
          id: 3,
          contact_address: '+573001234567',
          last_inbound_at: null,
          assigned_user_id: 5,
          customer_id: 33,
        },
      }),
    );
    (messaging.send as jest.Mock).mockResolvedValue({
      status: 'sent',
      provider: 'sns_sms',
      provider_message_id: 'sns-msg-1',
      retryable: false,
      cost_amount: 0.0075,
    });

    await processor.process(job());

    expect(messaging.send).toHaveBeenCalledWith({
      store_id: 10,
      channel: 'sms',
      to: '+573001234567',
      body: 'Hola',
      customer_id: 33,
      idempotency_key: '77',
      crm_message_id: 77,
    });
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: expect.objectContaining({
        status: 'sent',
        provider: 'sns_sms',
        provider_message_id: 'sns-msg-1',
        cost_amount: 0.0075,
      }),
    });
  });

  it('SMS over the spend cap ends failed with SPEND_LIMIT, without retries', async () => {
    const { processor, prisma, messaging } = setup(row({ channel: 'sms', provider: 'sns_sms' }));
    (messaging.send as jest.Mock).mockResolvedValue({
      status: 'failed',
      provider: 'sns_sms',
      error_code: 'SPEND_LIMIT',
      error_message: 'Monthly SMS spend limit reached',
      retryable: false,
    });

    await expect(processor.process(job())).resolves.toBeUndefined();

    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: expect.objectContaining({
        status: 'failed',
        error_code: 'SPEND_LIMIT',
        error_message: 'Monthly SMS spend limit reached',
      }),
    });
  });

  it('maps a stored template row to the template contract', async () => {
    const { processor, messaging } = setup(
      row({
        body: null,
        template_name: 'order_ready',
        template_language: 'es_CO',
        template_variables: ['Ana', '#1042'],
      }),
    );

    await processor.process(job());

    expect((messaging.send as jest.Mock).mock.calls[0][0].template).toEqual({
      name: 'order_ready',
      language: 'es_CO',
      variables: ['Ana', '#1042'],
    });
  });

  it('QUI-1132 · P2-3 · lleva al proveedor el carrusel y el vencimiento de la oferta guardados', async () => {
    const card = {
      card_index: 1,
      header_media: { type: 'video', url: 'https://s3/c.mp4' },
      body: ['Ana'],
      buttons: [
        { index: 0, sub_type: 'quick_reply', value: 'Lo quiero' },
        { index: 1, sub_type: 'otro', value: 'x' },
      ],
    };
    const { processor, messaging } = setup(
      row({
        body: null,
        template_name: 'catalogo',
        template_language: 'es',
        template_variables: {
          variables: ['Ana'],
          carousel: [card],
          limited_time_offer: { expiration_time_ms: 1_800_000_000_000 },
        },
      }),
    );

    await processor.process(job());

    expect((messaging.send as jest.Mock).mock.calls[0][0].template).toEqual({
      name: 'catalogo',
      language: 'es',
      variables: ['Ana'],
      carousel: [
        {
          card_index: 1,
          header_media: { type: 'video', url: 'https://s3/c.mp4' },
          body: ['Ana'],
          buttons: [{ index: 0, sub_type: 'quick_reply', value: 'Lo quiero' }],
        },
      ],
      limited_time_offer: { expiration_time_ms: 1_800_000_000_000 },
    });
  });

  it.each([
    ['already sent', row({ status: 'sent' })],
    ['inbound', row({ direction: 'inbound' })],
    ['internal note', row({ channel: 'internal_note' })],
    ['missing', null],
  ])(
    'skips a message that is %s (idempotent re-delivery)',
    async (_label, message) => {
      const { processor, prisma, messaging } = setup(message);

      await processor.process(job());

      expect(messaging.send).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    },
  );

  it('marks a non-retryable failure as failed with its code', async () => {
    const { processor, prisma, messaging } = setup();
    (messaging.send as jest.Mock).mockResolvedValue({
      status: 'failed',
      provider: 'meta_cloud',
      error_code: 'WINDOW_CLOSED',
      provider_error_code: '131047',
      error_message: 'Re-engagement message',
      retryable: false,
    });

    await processor.process(job());

    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: expect.objectContaining({
        status: 'failed',
        error_code: 'WINDOW_CLOSED',
        error_message: '[131047] Re-engagement message',
        failed_at: expect.any(Date),
      }),
    });
  });

  it('throws on a retryable failure so BullMQ backs off, putting the row back to queued', async () => {
    const { processor, prisma, messaging } = setup();
    (messaging.send as jest.Mock).mockResolvedValue({
      status: 'failed',
      provider: 'meta_cloud',
      error_code: 'RATE_LIMITED',
      provider_error_code: '130429',
      error_message: 'Rate limit hit',
      retryable: true,
    });

    await expect(processor.process(job(1, 5))).rejects.toThrow('RATE_LIMITED');

    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: {
        status: 'queued',
        error_code: 'RATE_LIMITED',
        error_message: '[130429] Rate limit hit',
      },
    });
  });

  it('marks a retryable failure as failed on the last attempt', async () => {
    const { processor, prisma, messaging } = setup();
    (messaging.send as jest.Mock).mockResolvedValue({
      status: 'failed',
      provider: 'meta_cloud',
      error_code: 'RATE_LIMITED',
      error_message: 'Rate limit hit',
      retryable: true,
    });

    await processor.process(job(4, 5));

    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'sending' },
      data: expect.objectContaining({
        status: 'failed',
        error_code: 'RATE_LIMITED',
      }),
    });
  });

  it('sends campaign messages as marketing, with their email subject', async () => {
    const { processor, messaging } = setup(
      row({
        channel: 'email',
        body: 'Promo de octubre',
        subject: 'Hola Ana',
        campaign_id: 12,
        campaign: { status: 'running', name: 'Promo octubre' },
        provider: 'ses_email',
        conversation: {
          id: 3,
          contact_address: 'ana@shop.co',
          last_inbound_at: null,
          assigned_user_id: null,
          customer_id: 41,
        },
      }),
    );

    await processor.process(job());

    expect(messaging.send).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'email',
        to: 'ana@shop.co',
        subject: 'Hola Ana',
        customer_id: 41,
        marketing: true,
        // QUI-1198: the capture links this inbox row and names the campaign.
        crm_message_id: 77,
        campaign_name: 'Promo octubre',
      }),
    );
  });

  it('keeps inbox replies conversational (not marketing)', async () => {
    const { processor, messaging } = setup();
    await processor.process(job());
    expect((messaging.send as jest.Mock).mock.calls[0][0].marketing).toBeUndefined();
  });

  it('never sends a message of a cancelled campaign', async () => {
    const { processor, prisma, messaging } = setup(
      row({ campaign_id: 12, campaign: { status: 'cancelled' } }),
    );
    await processor.process(job());
    expect(messaging.send).not.toHaveBeenCalled();
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'queued' },
      data: expect.objectContaining({ status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }),
    });
  });

  describe('claim before sending (no double send or charge)', () => {
    /** Prisma fake that keeps the row status, so a retry sees what the last attempt left. */
    function statefulSetup(initial: ReturnType<typeof row>) {
      const ctx = setup(initial);
      const state = { ...initial };
      ctx.prisma.crm_messages.findUnique.mockImplementation(async () => ({ ...state }));
      ctx.prisma.crm_messages.updateMany.mockImplementation(
        async ({ where, data }: { where: { status: string }; data: Record<string, unknown> }) => {
          if (state.status !== where.status) return { count: 0 };
          Object.assign(state, data);
          return { count: 1 };
        },
      );
      return { ...ctx, state };
    }

    it('claims the row (queued → sending) before calling the provider', async () => {
      const { processor, prisma, messaging } = setup();

      await processor.process(job());

      expect(prisma.crm_messages.updateMany.mock.calls[0][0]).toEqual({
        where: { id: 77, status: 'queued' },
        data: { status: 'sending' },
      });
      expect(prisma.crm_messages.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        (messaging.send as jest.Mock).mock.invocationCallOrder[0],
      );
    });

    it('does not send when another attempt already claimed the row', async () => {
      const { processor, prisma, messaging, events } = setup();
      prisma.crm_messages.updateMany.mockResolvedValueOnce({ count: 0 });

      await processor.process(job());

      expect(messaging.send).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledTimes(1);
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('worker dies between the SMS publish and the update: the retry marks it failed/UNKNOWN without resending', async () => {
      const { processor, prisma, messaging, events, state } = statefulSetup(
        row({ channel: 'sms', provider: 'sns_sms' }),
      );
      (messaging.send as jest.Mock).mockResolvedValue({
        status: 'sent',
        provider: 'sns_sms',
        provider_message_id: 'sns-msg-1',
        retryable: false,
        cost_amount: 0.0075,
      });
      const realUpdate = prisma.crm_messages.updateMany.getMockImplementation()!;
      // The DB connection drops right after SNS accepted (and charged) the SMS.
      prisma.crm_messages.updateMany
        .mockImplementationOnce(realUpdate)
        .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

      await expect(processor.process(job(0))).rejects.toThrow('Connection terminated');
      expect(state.status).toBe('sending');

      // BullMQ retries (or recovers the stalled job).
      await processor.process(job(1));

      expect(messaging.send).toHaveBeenCalledTimes(1);
      expect(state).toMatchObject({ status: 'failed', error_code: 'UNKNOWN' });
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ message_id: 77, status: 'failed' }),
      );
    });

    it('a retryable failure leaves the row queued so the next attempt can claim it again', async () => {
      const { processor, messaging, state } = statefulSetup(row());
      (messaging.send as jest.Mock)
        .mockResolvedValueOnce({
          status: 'failed',
          provider: 'meta_cloud',
          error_code: 'RATE_LIMITED',
          error_message: 'Rate limit hit',
          retryable: true,
        })
        .mockResolvedValueOnce({
          status: 'sent',
          provider: 'meta_cloud',
          provider_message_id: 'wamid.2',
          retryable: false,
        });

      await expect(processor.process(job(0))).rejects.toThrow('RATE_LIMITED');
      expect(state.status).toBe('queued');

      await processor.process(job(1));

      expect(messaging.send).toHaveBeenCalledTimes(2);
      expect(state).toMatchObject({ status: 'sent', provider_message_id: 'wamid.2' });
    });
  });
  describe('campaign email with a library template (QUI-1131)', () => {
    const campaignEmail = (overrides: Record<string, unknown> = {}) =>
      row({
        channel: 'email',
        provider: 'ses_email',
        campaign_id: 5,
        subject: 'Hola',
        body: 'Plantilla Octubre',
        conversation: {
          id: 3,
          contact_address: 'ana@shop.co',
          last_inbound_at: null,
          assigned_user_id: null,
          customer_id: 42,
        },
        campaign: { status: 'sending' },
        ...overrides,
      });

    it('sends the HTML rendered for the recipient and keeps the text alternative', async () => {
      const renderer = {
        render: jest.fn().mockResolvedValue({
          ok: true,
          subject: 'Hola Ana',
          html: '<p>Hola Ana</p>',
          text: 'Hola Ana',
        }),
      };
      const { processor, messaging } = setup(campaignEmail() as never, renderer);

      await processor.process(job());

      expect(renderer.render).toHaveBeenCalledWith({
        message_id: 77,
        campaign_id: 5,
        store_id: 10,
        customer_id: 42,
        to: 'ana@shop.co',
        subject: 'Hola',
      });
      expect(messaging.send).toHaveBeenCalledWith(
        expect.objectContaining({
          html: '<p>Hola Ana</p>',
          body: 'Hola Ana',
          subject: 'Hola Ana',
          marketing: true,
        }),
      );
    });

    it('fails the message as template_unavailable without sending when it cannot render', async () => {
      const renderer = {
        render: jest.fn().mockResolvedValue({ ok: false, reason: 'template_inactive' }),
      };
      const { processor, messaging, prisma } = setup(campaignEmail() as never, renderer);

      await processor.process(job());

      expect(messaging.send).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 77, status: 'queued' },
          data: expect.objectContaining({
            status: 'failed',
            error_code: 'template_unavailable',
          }),
        }),
      );
    });

    it('keeps the plain-text path when the campaign has no template', async () => {
      const renderer = { render: jest.fn().mockResolvedValue(null) };
      const { processor, messaging } = setup(campaignEmail() as never, renderer);

      await processor.process(job());

      const sent = (messaging.send as jest.Mock).mock.calls[0][0];
      expect(sent.html).toBeUndefined();
      expect(sent.body).toBe('Plantilla Octubre');
      expect(sent.subject).toBe('Hola');
    });
  });

  describe('QUI-1495 · legal hours of advertising', () => {
    const SUNDAY = '2026-10-25T15:00:00Z';
    const MONDAY_OPENING = Date.parse('2026-10-26T12:00:00Z');
    const campaignRow = (overrides: Record<string, unknown> = {}) =>
      row({ campaign_id: 5, campaign: { status: 'sending', name: 'Promo' }, ...overrides });
    const promo = { template_name: 'promo', template_language: 'es', template_variables: ['Ana'] };

    it.each([
      ['Sunday', SUNDAY, MONDAY_OPENING],
      ['a holiday', '2026-11-02T15:00:00Z', Date.parse('2026-11-03T12:00:00Z')],
      ['Friday at 7 p. m.', '2026-10-31T00:00:00Z', Date.parse('2026-10-31T13:00:00Z')],
    ])('on %s a campaign message goes back to the queue, without a claim or a send', async (_name, now, opens) => {
      freezeDate(now);
      const { processor, prisma, messaging } = setup(campaignRow() as never);
      const waiting = job(4, 5);
      await expect(processor.process(waiting, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(waiting.moveToDelayed).toHaveBeenCalledWith(opens, 'tok');
      expect(messaging.send).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('what waits keeps its order and pace, and goes out once at the opening', async () => {
      freezeDate(SUNDAY);
      const { processor, prisma, messaging } = setup(campaignRow() as never);
      prisma.crm_messages.count.mockResolvedValue(25);
      const waiting = job();
      await expect(processor.process(waiting, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(waiting.moveToDelayed).toHaveBeenCalledWith(MONDAY_OPENING + 2000, 'tok');

      freezeDate(new Date(MONDAY_OPENING + 2000).toISOString());
      await processor.process(waiting, 'tok');
      expect(messaging.send).toHaveBeenCalledTimes(1);
    });

    it('a WhatsApp with a MARKETING template waits, whoever sends it', async () => {
      freezeDate(SUNDAY);
      const { processor, prisma, messaging } = setup(row(promo) as never);
      prisma.crm_message_templates.count.mockResolvedValue(1);
      await expect(processor.process(job(), 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(messaging.send).not.toHaveBeenCalled();
    });

    it('service messages go out at any time', async () => {
      freezeDate(SUNDAY);
      for (const message of [row(), row(promo), row({ channel: 'email', body: 'Tu pedido' })]) {
        const { processor, messaging } = setup(message as never);
        await processor.process(job(), 'tok');
        expect(messaging.send).toHaveBeenCalledTimes(1);
      }
    });

    describe('what waited reads the opt-out again', () => {
      const SATURDAY = new Date('2026-10-24T21:00:00Z');
      const waited = (
        data: {
          customer_id?: number | null;
          stored?: number;
          consent?: string;
          inbound?: string;
          overrides?: Record<string, unknown>;
        } = {},
      ) => {
        freezeDate(new Date(MONDAY_OPENING).toISOString());
        const base = row();
        const kit = setup(
          row({
            ...promo,
            template_variables: { variables: ['Ana'], ...(data.stored ? { customer_id: data.stored } : {}) },
            created_at: SATURDAY,
            conversation: { ...base.conversation, customer_id: data.customer_id ?? null },
            ...data.overrides,
          }) as never,
        );
        kit.prisma.crm_message_templates.count.mockResolvedValue(1);
        const store_users = {
          findFirst: jest.fn().mockResolvedValue(
            data.consent ? { id: 1, whatsapp_consent: data.consent, consent_updated_at: null } : null,
          ),
        };
        const findMany = jest.fn().mockResolvedValue(
          data.inbound ? [{ body: data.inbound, origin_key: null, sent_at: null, created_at: SATURDAY }] : [],
        );
        Object.assign(kit.prisma.crm_messages, { findMany });
        Object.assign(kit.prisma, { store_users, $queryRaw: jest.fn().mockResolvedValue([]) });
        return { ...kit, store_users, findMany };
      };
      const expectStopped = (kit: ReturnType<typeof waited>) => {
        expect(kit.messaging.send).not.toHaveBeenCalled();
        expect(kit.prisma.crm_messages.updateMany).toHaveBeenCalledTimes(1);
        expect(kit.prisma.crm_messages.updateMany.mock.calls[0][0]).toMatchObject({
          where: { id: 77, status: 'queued' },
          data: { status: 'failed', error_code: 'OPTED_OUT' },
        });
        expect(kit.events.publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
      };

      it('who opted out during the wait does not get it', async () => {
        const kit = waited({ customer_id: 7, consent: 'opted_out' });
        await kit.processor.process(job(), 'tok');
        expectStopped(kit);
      });

      it('nor when the chat is not linked: by the customer it was for, or by a «BAJA» in the chat', async () => {
        const byCustomer = waited({ stored: 7, consent: 'opted_out' });
        await byCustomer.processor.process(job(), 'tok');
        expect(byCustomer.store_users.findFirst.mock.calls[0][0].where).toEqual({ store_id: 10, user_id: 7 });
        expectStopped(byCustomer);

        const byChat = waited({ inbound: 'BAJA' });
        await byChat.processor.process(job(), 'tok');
        expect(byChat.findMany.mock.calls[0][0].where).toMatchObject({
          store_id: 10,
          conversation_id: 3,
          direction: 'inbound',
          created_at: { gte: SATURDAY },
        });
        expectStopped(byChat);
      });

      it('everybody else gets it once, linked or not', async () => {
        for (const kit of [
          waited({ customer_id: 7, consent: 'opted_in' }),
          waited({ customer_id: 7, consent: 'unknown' }),
          waited(),
          waited({ inbound: 'Gracias' }),
        ]) {
          await kit.processor.process(job(), 'tok');
          expect(kit.messaging.send).toHaveBeenCalledTimes(1);
        }
      });

      it('a message that did not wait, or of the service, goes out as before', async () => {
        for (const overrides of [
          { created_at: new Date(MONDAY_OPENING) },
          { origin_key: 'service_notice:order_shipped' },
          { template_name: null, template_language: null },
        ]) {
          const kit = waited({ customer_id: 7, consent: 'opted_out', overrides });
          await kit.processor.process(job(), 'tok');
          expect(kit.store_users.findFirst).not.toHaveBeenCalled();
          expect(kit.messaging.send).toHaveBeenCalledTimes(1);
        }
      });
    });

    it('«Es tu turno» goes out on a Sunday even with a MARKETING template', async () => {
      freezeDate(SUNDAY);
      const { processor, prisma, messaging } = setup(
        row({ ...promo, origin_key: 'service_notice:queue_your_turn' }) as never,
      );
      prisma.crm_message_templates.count.mockResolvedValue(1);
      await processor.process(job(), 'tok');
      expect(messaging.send).toHaveBeenCalledTimes(1);
    });

    it('the countdown of an offer runs from the send, not from the wait', async () => {
      const HOUR = 3_600_000;
      const sentOffer = async (created: string, now: number) => {
        freezeDate(new Date(now).toISOString());
        const created_at = new Date(created);
        const { processor, messaging } = setup(
          campaignRow({
            ...promo,
            template_variables: {
              variables: [],
              limited_time_offer: { expiration_time_ms: created_at.getTime() + 24 * HOUR },
            },
            created_at,
          }) as never,
        );
        await processor.process(job(), 'tok');
        return (messaging.send as jest.Mock).mock.calls[0][0].template.limited_time_offer.expiration_time_ms;
      };
      expect(await sentOffer('2026-10-24T20:00:00Z', MONDAY_OPENING)).toBe(MONDAY_OPENING + 24 * HOUR);
      // Without a wait it keeps the date it had.
      expect(await sentOffer('2026-10-26T13:00:00Z', MONDAY_OPENING + 2 * HOUR)).toBe(MONDAY_OPENING + 25 * HOUR);
    });

    it('signs again the file links of a message that waited', async () => {
      const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://b.s3.amazonaws.com/p.png?new') };
      const url = 'https://b.s3.us-east-1.amazonaws.com/stores/x/p.png?X-Amz-Signature=old';
      const message = (created_at: string) =>
        campaignRow({
          template_name: 'promo',
          template_language: 'es',
          template_variables: { variables: [], header_media: { type: 'image', url } },
          created_at: new Date(created_at),
        });
      const waited = setup(message('2026-10-24T18:00:00Z') as never, undefined, s3);
      await waited.processor.process(job(), 'tok');
      expect(s3.getPresignedUrl).toHaveBeenCalledTimes(1);
      expect((waited.messaging.send as jest.Mock).mock.calls[0][0].template.header_media.url).toContain('?new');

      const recent = setup(message('2026-10-28T14:55:00Z') as never, undefined, s3);
      await recent.processor.process(job(), 'tok');
      expect(s3.getPresignedUrl).toHaveBeenCalledTimes(1);
    });
  });

  describe('QUI-1492 · tarjeta de fidelidad', () => {
    const card = (overrides: Record<string, unknown> = {}) =>
      row({
        channel: 'loyalty_card',
        provider: 'loyalty_card',
        campaign_id: 30,
        campaign: { name: 'Doble sello', status: 'sending' },
        conversation: { id: 3, contact_address: 'loyalty:7', last_inbound_at: null, assigned_user_id: null },
        ...overrides,
      });

    it('un domingo se entrega sin esperar el horario legal, y la Bandeja no se entera', async () => {
      freezeDate('2026-11-01T15:00:00Z');
      const { processor, messaging, events } = setup(card());
      const task = job();
      await processor.process(task, 'tok');
      expect(task.moveToDelayed).not.toHaveBeenCalled();
      expect((messaging.send as jest.Mock).mock.calls[0][0]).toMatchObject({
        channel: 'loyalty_card', to: 'loyalty:7', campaign_id: 30,
      });
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('un intento que se cortó se termina; en los demás canales sigue sin repetirse', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const onCard = setup(card({ status: 'sending' }));
      await onCard.processor.process(job());
      expect(onCard.messaging.send).toHaveBeenCalledTimes(1);
      const chat = setup(row({ status: 'sending' }));
      await chat.processor.process(job());
      expect(chat.messaging.send).not.toHaveBeenCalled();
    });
  });
});
