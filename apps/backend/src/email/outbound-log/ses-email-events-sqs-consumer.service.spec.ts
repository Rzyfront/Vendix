jest.mock(
  '@aws-sdk/client-sqs',
  () => {
    class Command {
      constructor(public readonly input: Record<string, unknown>) {}
    }
    return {
      SQSClient: jest.fn().mockImplementation(() => ({ send: jest.fn(), destroy: jest.fn() })),
      ReceiveMessageCommand: class ReceiveMessageCommand extends Command {},
      DeleteMessageCommand: class DeleteMessageCommand extends Command {},
    };
  },
  { virtual: true },
);

import { SQSClient } from '@aws-sdk/client-sqs';
import {
  EARLY_EVENT_RETRY_WINDOW_MS,
  EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS,
  EarlyEmailEventError,
  earlyEventRetryWindowMs,
  SesEmailEventsSqsConsumer,
  parseSesEmailEvent,
} from './ses-email-events-sqs-consumer.service';

describe('SesEmailEventsSqsConsumer (QUI-1198 S6.2)', () => {
  const QUEUE = 'https://sqs.us-east-1.amazonaws.com/123456789012/vendix-email-events';
  const TOPIC = 'arn:aws:sns:us-east-1:123456789012:vendix-outbound-events';

  function sesEvent(eventType: string, extra: Record<string, unknown> = {}) {
    return {
      eventType,
      mail: {
        timestamp: '2026-12-08T14:59:00.000Z',
        messageId: 'ses-1',
        destination: ['Cliente@X.co'],
        commonHeaders: { messageId: '<rfc-1@vendix.online>' },
      },
      ...extra,
    };
  }

  function sns(payload: unknown, overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      Type: 'Notification',
      MessageId: 'sns-1',
      TopicArn: TOPIC,
      Message: JSON.stringify(payload),
      ...overrides,
    });
  }

  const BOUNCE = sesEvent('Bounce', {
    bounce: {
      bounceType: 'Permanent',
      bounceSubType: 'NoEmail',
      timestamp: '2026-12-08T15:00:00.000Z',
      bouncedRecipients: [
        { emailAddress: 'Cliente@X.co', diagnosticCode: 'smtp; 550 5.1.1 user unknown' },
      ],
    },
  });

  function config(values: Record<string, string> = {}) {
    return {
      get: jest.fn((key: string, fallback?: string) => values[key] ?? fallback),
    };
  }

  function build(values: Record<string, string> = {}) {
    const status = { apply: jest.fn().mockResolvedValue(['applied']) };
    const consumer = new SesEmailEventsSqsConsumer(config(values) as any, status as any);
    return { consumer, status };
  }

  const ENABLED = {
    EMAIL_EVENTS_ENABLED: 'true',
    EMAIL_EVENTS_SQS_QUEUE_URL: QUEUE,
    VENDIX_PROCESS_ROLE: 'worker',
  };

  beforeEach(() => jest.clearAllMocks());

  describe('parseSesEmailEvent', () => {
    it('normalizes a bounce wrapped in SNS', () => {
      expect(parseSesEmailEvent(sns(BOUNCE), TOPIC)).toEqual({
        kind: 'event',
        event: {
          provider: 'ses_email',
          event_id: 'sns-1',
          type: 'bounced',
          provider_message_id: 'ses-1',
          rfc_message_id: '<rfc-1@vendix.online>',
          recipients: ['cliente@x.co'],
          reason_code: 'bounce_no_email',
          occurred_at: new Date('2026-12-08T15:00:00.000Z'),
          mail_sent_at: new Date('2026-12-08T14:59:00.000Z'),
          raw: {
            bounce_type: 'Permanent',
            bounce_sub_type: 'NoEmail',
            diagnostic: 'smtp; 550 5.1.1 user unknown',
          },
        },
      });
    });

    it('normalizes delivery, complaint, reject and rendering failure', () => {
      const delivery = parseSesEmailEvent(
        sns(sesEvent('Delivery', { delivery: { timestamp: '2026-12-08T15:01:00.000Z', recipients: ['cliente@x.co'] } })),
        null,
      );
      expect(delivery).toMatchObject({
        kind: 'event',
        event: { type: 'delivered', reason_code: null, recipients: ['cliente@x.co'], raw: null },
      });

      const complaint = parseSesEmailEvent(
        sns(sesEvent('Complaint', { complaint: { complainedRecipients: [{ emailAddress: 'cliente@x.co' }], complaintFeedbackType: 'abuse' } })),
        null,
      );
      expect(complaint).toMatchObject({
        kind: 'event',
        event: { type: 'complained', reason_code: 'complaint', raw: { feedback_type: 'abuse' } },
      });

      expect(parseSesEmailEvent(sns(sesEvent('Reject', { reject: { reason: 'Bad content' } })), null)).toMatchObject({
        kind: 'event',
        event: { type: 'failed', reason_code: 'rejected', recipients: ['cliente@x.co'] },
      });
      expect(parseSesEmailEvent(sns(sesEvent('Rendering Failure')), null)).toMatchObject({
        kind: 'event',
        event: { type: 'failed', reason_code: 'rendering_failure' },
      });
    });

    it('r6 H1 · normalizes an open of a one-recipient email; ignores it with several recipients', () => {
      expect(
        parseSesEmailEvent(sns(sesEvent('Open', { open: { timestamp: '2026-12-08T16:00:00.000Z' } })), null),
      ).toMatchObject({
        kind: 'event',
        event: {
          type: 'opened',
          recipients: ['cliente@x.co'],
          reason_code: null,
          occurred_at: new Date('2026-12-08T16:00:00.000Z'),
          raw: null,
        },
      });
      const several = sesEvent('Open', { open: { timestamp: '2026-12-08T16:00:00.000Z' } });
      (several.mail as { destination: string[] }).destination = ['a@x.co', 'b@x.co'];
      expect(parseSesEmailEvent(sns(several), null)).toEqual({
        kind: 'ignored',
        reason: 'SES Open of a multi-recipient email',
      });
    });

    it('accepts raw delivery (no SNS envelope) with a deterministic event id', () => {
      const first = parseSesEmailEvent(JSON.stringify(BOUNCE), null);
      const second = parseSesEmailEvent(JSON.stringify(BOUNCE), null);
      expect(first.kind).toBe('event');
      expect(first).toEqual(second);
      expect(first.kind === 'event' && first.event.event_id).toMatch(/^[a-f0-9]{64}$/);
    });

    it.each(['Send', 'DeliveryDelay', 'Click'])('ignores %s events', (type) => {
      expect(parseSesEmailEvent(sns(sesEvent(type)), null)).toEqual({ kind: 'ignored', reason: `SES ${type}` });
    });

    it('r5 H19 · with a topic configured a raw (non-SNS) body is invalid: it cannot prove its origin', () => {
      expect(parseSesEmailEvent(JSON.stringify(BOUNCE), TOPIC)).toEqual({
        kind: 'invalid',
        reason: 'raw message while an SNS topic is required',
      });
    });

    it('ignores SNS subscription messages', () => {
      expect(parseSesEmailEvent(JSON.stringify({ Type: 'SubscriptionConfirmation' }), null).kind).toBe('ignored');
    });

    it.each([
      ['not JSON', 'not json'],
      ['other topic', sns(BOUNCE, { TopicArn: 'arn:aws:sns:us-east-1:123456789012:other' })],
      ['SNS without message id', sns(BOUNCE, { MessageId: undefined })],
      ['without mail', sns({ eventType: 'Bounce' })],
      ['without ids', sns({ ...BOUNCE, mail: { destination: ['cliente@x.co'] } })],
      ['bounce without recipients', sns(sesEvent('Bounce', { bounce: { bounceType: 'Permanent' } }))],
      ['oversized', 'x'.repeat(256 * 1024 + 1)],
    ])('rejects %s as invalid', (_label, body) => {
      expect(parseSesEmailEvent(body, TOPIC).kind).toBe('invalid');
    });
  });

  describe('lifecycle', () => {
    it('is off by default: never polls nor creates an AWS client', () => {
      const { consumer } = build({ EMAIL_EVENTS_SQS_QUEUE_URL: QUEUE });
      const receive = jest.spyOn(consumer, 'receiveOnce');

      consumer.onModuleInit();

      expect(receive).not.toHaveBeenCalled();
      expect(SQSClient).not.toHaveBeenCalled();
    });

    it('does not poll from the API process nor with an invalid queue URL', () => {
      for (const values of [
        { ...ENABLED, VENDIX_PROCESS_ROLE: 'api' },
        { ...ENABLED, EMAIL_EVENTS_SQS_QUEUE_URL: 'https://example.com/queue' },
        { ...ENABLED, EMAIL_EVENTS_AWS_REGION: 'eu-west-1' },
      ]) {
        const { consumer } = build(values);
        const receive = jest.spyOn(consumer, 'receiveOnce');
        consumer.onModuleInit();
        expect(receive).not.toHaveBeenCalled();
      }
      expect(SQSClient).not.toHaveBeenCalled();
    });
  });

  describe('receiveOnce', () => {
    function withQueue(messages: Array<{ Body?: string; ReceiptHandle?: string }>) {
      const built = build(ENABLED);
      const send = jest
        .fn()
        .mockResolvedValueOnce({ Messages: messages })
        .mockResolvedValue({});
      (SQSClient as unknown as jest.Mock).mockImplementation(() => ({ send, destroy: jest.fn() }));
      return { ...built, send };
    }

    function deletedHandles(send: jest.Mock): string[] {
      return send.mock.calls
        .map(([command]) => command)
        .filter((command) => command.constructor.name === 'DeleteMessageCommand')
        .map((command) => command.input.ReceiptHandle);
    }

    it('applies the event and deletes the message', async () => {
      const { consumer, status, send } = withQueue([{ Body: sns(BOUNCE), ReceiptHandle: 'h1' }]);

      await consumer.receiveOnce();

      expect(send.mock.calls[0][0].input).toEqual({
        QueueUrl: QUEUE,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 60,
      });
      expect(status.apply).toHaveBeenCalledWith(expect.objectContaining({ type: 'bounced', event_id: 'sns-1' }));
      expect(deletedHandles(send)).toEqual(['h1']);
    });

    it('deletes invalid and ignored notifications without applying them', async () => {
      const { consumer, status, send } = withQueue([
        { Body: 'garbage', ReceiptHandle: 'h1' },
        { Body: sns(sesEvent('Send')), ReceiptHandle: 'h2' },
      ]);

      await consumer.receiveOnce();

      expect(status.apply).not.toHaveBeenCalled();
      expect(deletedHandles(send)).toEqual(['h1', 'h2']);
    });

    it('an event that arrives before its inbox row is kept in the queue for a retry; an old one is deleted', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-08T15:01:00.000Z') });
      try {
        const { consumer, status, send } = withQueue([{ Body: sns(BOUNCE), ReceiptHandle: 'recent' }]);
        status.apply.mockResolvedValue(['missing']);
        // Recent: the bounce happened 1 min ago; the capture may still be writing.
        await consumer.receiveOnce();
        expect(deletedHandles(send)).toEqual([]);

        // The window runs from the send (mail.timestamp 14:59), not the bounce.
        jest.setSystemTime(new Date(Date.parse('2026-12-08T14:59:00.000Z') + EARLY_EVENT_RETRY_WINDOW_MS + 1));
        send.mockClear();
        send.mockResolvedValueOnce({ Messages: [{ Body: sns(BOUNCE, { MessageId: 'sns-2' }), ReceiptHandle: 'old' }] });
        await consumer.receiveOnce();
        expect(deletedHandles(send)).toEqual(['old']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('r5 H6 · the window is 6 min from the send: an event whose row is still in a burst queue 5 min later is retried', async () => {
      expect(EARLY_EVENT_RETRY_WINDOW_MS).toBe(6 * 60_000);
      const { consumer, status } = build(ENABLED);
      status.apply.mockResolvedValue(['missing']);
      await expect(
        consumer.handleMessage(sns(BOUNCE), new Date('2026-12-08T15:04:00.000Z')),
      ).rejects.toBeInstanceOf(EarlyEmailEventError);
      await expect(
        consumer.handleMessage(sns(BOUNCE), new Date('2026-12-08T15:05:01.000Z')),
      ).resolves.toBe('processed');
    });

    it('r7 H13 · a delivery or an open of an unrecorded email (staff, platform) waits 2 min, not 6', async () => {
      expect(EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS).toBe(2 * 60_000);
      expect(earlyEventRetryWindowMs('delivered')).toBe(EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS);
      expect(earlyEventRetryWindowMs('opened')).toBe(EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS);
      for (const type of ['bounced', 'failed', 'complained'] as const) {
        expect(earlyEventRetryWindowMs(type)).toBe(EARLY_EVENT_RETRY_WINDOW_MS);
      }
      const { consumer, status } = build(ENABLED);
      status.apply.mockResolvedValue(['missing']);
      const delivery = sns(
        sesEvent('Delivery', { delivery: { timestamp: '2026-12-08T14:59:02.000Z', recipients: ['cliente@x.co'] } }),
      );
      // Sent 14:59:00: retried during the recorder's usual delay...
      await expect(
        consumer.handleMessage(delivery, new Date('2026-12-08T15:00:50.000Z')),
      ).rejects.toBeInstanceOf(EarlyEmailEventError);
      // ...and dropped after 2 min, while a bounce of the same age is still retried.
      await expect(
        consumer.handleMessage(delivery, new Date('2026-12-08T15:01:01.000Z')),
      ).resolves.toBe('processed');
      await expect(
        consumer.handleMessage(sns(BOUNCE), new Date('2026-12-08T15:01:01.000Z')),
      ).rejects.toBeInstanceOf(EarlyEmailEventError);
    });

    it('handleMessage: a recent unmatched event rejects with EarlyEmailEventError; a matched one resolves', async () => {
      const { consumer, status } = build(ENABLED);
      const now = new Date('2026-12-08T15:00:30.000Z');
      status.apply.mockResolvedValueOnce(['missing']);
      await expect(consumer.handleMessage(sns(BOUNCE), now)).rejects.toBeInstanceOf(EarlyEmailEventError);
      status.apply.mockResolvedValueOnce(['applied']);
      await expect(consumer.handleMessage(sns(BOUNCE), now)).resolves.toBe('processed');
      status.apply.mockResolvedValueOnce(['duplicate']);
      await expect(consumer.handleMessage(sns(BOUNCE), now)).resolves.toBe('processed');
    });

    it('keeps the message in the queue when the database fails, and goes on', async () => {
      const { consumer, status, send } = withQueue([
        { Body: sns(BOUNCE), ReceiptHandle: 'h1' },
        { Body: sns(BOUNCE, { MessageId: 'sns-2' }), ReceiptHandle: 'h2' },
      ]);
      status.apply.mockRejectedValueOnce(new Error('db down'));

      await consumer.receiveOnce();

      expect(status.apply).toHaveBeenCalledTimes(2);
      expect(deletedHandles(send)).toEqual(['h2']);
    });
  });
});
