import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createHash } from 'node:crypto';
import { sesBounceReason } from './delivery-reason';
import { parseRecipientAddresses } from './outbound-email-address';
import {
  EmailDeliveryEvent,
  OutboundEmailStatusService,
} from './outbound-email-status.service';

/** `crm_messages.provider` of emails sent through SES (SMTP). */
const SES_PROVIDER = 'ses_email';
const QUEUE_URL_PATTERN =
  /^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\/\d{12}\/[A-Za-z0-9_-]{1,80}$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RECIPIENTS = 50;
const DIAGNOSTIC_MAX_LENGTH = 500;
const RAW_VALUE_MAX_LENGTH = 120;
const SES_MESSAGE_ID_MAX_LENGTH = 160;
const RFC_MESSAGE_ID_MAX_LENGTH = 255;
const BACKOFF_MS = 5_000;
/**
 * The inbox row is written after the send without blocking it, so a fast
 * event (an immediate bounce) may arrive first. An unmatched event whose
 * email left less than this ago (SES `mail.timestamp`) stays in the queue and
 * SQS redelivers it after the visibility timeout; an older one is discarded
 * (emails that are not recorded, such as staff emails, also produce events).
 * 6 minutes covers the recorder's worst case: 200 captures waiting, 8 at a
 * time, 10 s each (about 4 min) (r5 H6). With the 60 s visibility timeout the
 * queue's DLQ needs maxReceiveCount >= 8 (deploy checklist, plan S6.2).
 */
export const EARLY_EVENT_RETRY_WINDOW_MS = 6 * 60_000;
/**
 * r7 H13: the bulk of the events of unrecorded emails (staff, platform) are
 * deliveries. A delivery or an open only tells how far the email got, so it
 * is retried for the recorder's usual delay only (2 min); a bounce, a
 * rejection, a rendering failure or a complaint (it blocks resending, D93)
 * keeps the full window (6 min). Past this one, an early delivery under a
 * recorder backlog leaves the email «Enviado» instead of «Entregado» (D122).
 *
 * r8 H9 (plan D90): no SES configuration-set header or message tag is added
 * only to recorded sends, because that would alter the outbound message and
 * the provider contract, breaking the golden rule (S1.11).
 */
export const EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS = 2 * 60_000;

/** How long an unmatched event of this type may wait for its inbox row. */
export function earlyEventRetryWindowMs(type: EmailDeliveryEvent['type']): number {
  return type === 'delivered' || type === 'opened'
    ? EARLY_PROGRESS_EVENT_RETRY_WINDOW_MS
    : EARLY_EVENT_RETRY_WINDOW_MS;
}

/** An event that may belong to a row still being recorded: retried by SQS. */
export class EarlyEmailEventError extends Error {
  constructor(type: string) {
    super(`${type} event arrived before its inbox row; retried by the queue`);
    this.name = 'EarlyEmailEventError';
  }
}

type JsonRecord = Record<string, unknown>;

export type SesEmailEventParse =
  | { kind: 'event'; event: EmailDeliveryEvent }
  | { kind: 'ignored'; reason: string }
  | { kind: 'invalid'; reason: string };

export type SesEmailEventHandling = 'processed' | 'ignored' | 'invalid';

interface QueueBinding {
  queueUrl: string;
  region: string;
  topicArn: string | null;
}

/**
 * QUI-1198 S6.2: delivery events of the emails sent through SES.
 *
 * SES publishes Delivery, Bounce, Complaint, Reject and Rendering Failure
 * events of the configuration set to SNS, and SNS to an SQS queue. This
 * consumer long-polls that queue (same pattern as the document email
 * reception) only in `worker`/`all` processes and only with
 * `EMAIL_EVENTS_ENABLED=true` and a valid `EMAIL_EVENTS_SQS_QUEUE_URL`.
 * Without that configuration nothing runs and emails stay as «Enviado».
 *
 * Sending is never involved: this only reads notifications after the fact.
 * A notification is deleted once applied, duplicated, unmatched or invalid;
 * a database error keeps it in the queue for a retry (then its DLQ).
 */
@Injectable()
export class SesEmailEventsSqsConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SesEmailEventsSqsConsumer.name);
  private readonly stop = new AbortController();
  private loopTask: Promise<void> | null = null;
  private client: SQSClient | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly status: OutboundEmailStatusService,
  ) {}

  onModuleInit(): void {
    if (!this.enabled()) return;
    const role = this.config
      .get<string>('VENDIX_PROCESS_ROLE', 'all')
      .trim()
      .toLowerCase();
    if (!['worker', 'all'].includes(role)) return;
    if (!this.binding()) {
      this.logger.warn(
        'EMAIL_EVENTS_SQS_QUEUE_URL is missing or invalid; email delivery events disabled.',
      );
      return;
    }
    this.loopTask = this.poll();
  }

  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    if (this.loopTask) {
      await Promise.race([
        this.loopTask,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          timer.unref();
        }),
      ]);
    }
    this.client?.destroy();
  }

  /** Receives one batch and deletes every notification it resolved. */
  async receiveOnce(): Promise<void> {
    const binding = this.binding();
    if (!binding) return;
    const response = await this.sqs(binding).send(
      new ReceiveMessageCommand({
        QueueUrl: binding.queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 60,
      }),
      { abortSignal: this.stop.signal },
    );
    for (const message of response.Messages ?? []) {
      if (this.stop.signal.aborted) return;
      if (!message.ReceiptHandle) continue;
      try {
        await this.handleMessage(message.Body ?? '');
      } catch (error) {
        // Kept in the queue: SQS redelivers it after the visibility timeout.
        const text = `Email delivery event deferred: ${(error as Error)?.message ?? error}`;
        if (error instanceof EarlyEmailEventError) this.logger.debug(text);
        else this.logger.warn(text);
        continue;
      }
      await this.sqs(binding).send(
        new DeleteMessageCommand({
          QueueUrl: binding.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
        }),
        { abortSignal: this.stop.signal },
      );
    }
  }

  /**
   * Applies one SQS message body. Resolves for applied, duplicated, ignored,
   * invalid and old unmatched notifications (all deletable); rejects when the
   * database failed or when a recent event matched no row yet
   * ({@link earlyEventRetryWindowMs}), so the queue retries it.
   */
  async handleMessage(body: string, now: Date = new Date()): Promise<SesEmailEventHandling> {
    const parsed = parseSesEmailEvent(body, this.binding()?.topicArn ?? null);
    if (parsed.kind === 'invalid') {
      this.logger.warn(`Invalid email delivery notification discarded: ${parsed.reason}`);
      return 'invalid';
    }
    if (parsed.kind === 'ignored') return 'ignored';
    const outcomes = await this.status.apply(parsed.event);
    if (
      outcomes.every((outcome) => outcome === 'missing') &&
      Math.abs(
        now.getTime() - (parsed.event.mail_sent_at ?? parsed.event.occurred_at).getTime(),
      ) < earlyEventRetryWindowMs(parsed.event.type)
    ) {
      throw new EarlyEmailEventError(parsed.event.type);
    }
    return 'processed';
  }

  private async poll(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        await this.receiveOnce();
      } catch (error) {
        if (this.stop.signal.aborted) return;
        this.logger.warn(
          `Email delivery events polling deferred: ${(error as Error)?.message ?? error}`,
        );
        await this.backoff();
      }
    }
  }

  private enabled(): boolean {
    return this.config.get<string>('EMAIL_EVENTS_ENABLED', 'false') === 'true';
  }

  private binding(): QueueBinding | null {
    const queueUrl = this.config.get<string>('EMAIL_EVENTS_SQS_QUEUE_URL', '').trim();
    const match = QUEUE_URL_PATTERN.exec(queueUrl);
    if (!match) return null;
    const region =
      this.config.get<string>('EMAIL_EVENTS_AWS_REGION', '').trim() || match[1];
    if (region !== match[1]) return null;
    const topicArn =
      this.config.get<string>('EMAIL_EVENTS_SNS_TOPIC_ARN', '').trim() || null;
    return { queueUrl, region, topicArn };
  }

  private sqs(binding: QueueBinding): SQSClient {
    this.client ??= new SQSClient({
      region: binding.region,
      requestHandler: { requestTimeout: 45_000, connectionTimeout: 5_000 },
    });
    return this.client;
  }

  private async backoff(): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.stop.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, BACKOFF_MS);
      this.stop.signal.addEventListener('abort', done, { once: true });
    });
  }
}

/**
 * Normalizes an SQS body carrying an SES event, either wrapped in an SNS
 * notification or delivered raw. With `topicArn`, an SNS notification from
 * any other topic is invalid.
 */
export function parseSesEmailEvent(
  body: string,
  topicArn: string | null,
): SesEmailEventParse {
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    return { kind: 'invalid', reason: 'empty or oversized body' };
  }
  const envelope = parseObject(body);
  if (!envelope) return { kind: 'invalid', reason: 'body is not a JSON object' };

  let payload: JsonRecord | null = envelope;
  let notificationId: string | null = null;
  // With a topic configured only SNS notifications of that topic are taken:
  // a raw body cannot prove where it came from (r5 H19).
  if (topicArn && typeof envelope.Type !== 'string') {
    return { kind: 'invalid', reason: 'raw message while an SNS topic is required' };
  }
  if (typeof envelope.Type === 'string') {
    if (envelope.Type !== 'Notification') {
      return { kind: 'ignored', reason: `SNS ${envelope.Type}` };
    }
    if (topicArn && envelope.TopicArn !== topicArn) {
      return { kind: 'invalid', reason: 'unexpected SNS topic' };
    }
    if (
      typeof envelope.Message !== 'string' ||
      typeof envelope.MessageId !== 'string' ||
      !envelope.MessageId.trim() ||
      envelope.MessageId.length > 100
    ) {
      return { kind: 'invalid', reason: 'malformed SNS notification' };
    }
    notificationId = envelope.MessageId.trim();
    payload = parseObject(envelope.Message);
    if (!payload) return { kind: 'invalid', reason: 'SNS message is not a JSON object' };
  }

  const eventType = payload.eventType ?? payload.notificationType;
  const mail = asObject(payload.mail);
  if (typeof eventType !== 'string' || !mail) {
    return { kind: 'invalid', reason: 'missing SES event type or mail' };
  }
  const sesMessageId = boundedString(mail.messageId, SES_MESSAGE_ID_MAX_LENGTH);
  const rfcMessageId = boundedString(
    asObject(mail.commonHeaders)?.messageId,
    RFC_MESSAGE_ID_MAX_LENGTH,
  );
  if (!sesMessageId && !rfcMessageId) {
    return { kind: 'invalid', reason: 'missing message id' };
  }
  const destination = addresses(mail.destination);

  let built: Omit<EmailDeliveryEvent, 'event_id' | 'provider' | 'provider_message_id' | 'rfc_message_id'> | null;
  switch (eventType) {
    case 'Delivery': {
      const delivery = asObject(payload.delivery);
      const recipients = addresses(delivery?.recipients);
      built = {
        type: 'delivered',
        recipients: recipients.length ? recipients : destination,
        reason_code: null,
        occurred_at: eventDate(delivery?.timestamp, mail.timestamp),
        raw: null,
      };
      break;
    }
    case 'Bounce': {
      const bounce = asObject(payload.bounce);
      const bounced = objects(bounce?.bouncedRecipients);
      const diagnostic = bounced
        .map((recipient) => boundedString(recipient?.diagnosticCode, DIAGNOSTIC_MAX_LENGTH))
        .find(Boolean);
      built = {
        type: 'bounced',
        recipients: addresses(bounced.map((recipient) => recipient?.emailAddress)),
        reason_code: sesBounceReason(bounce?.bounceType, bounce?.bounceSubType),
        occurred_at: eventDate(bounce?.timestamp, mail.timestamp),
        raw: compact({
          bounce_type: bounce?.bounceType,
          bounce_sub_type: bounce?.bounceSubType,
          diagnostic,
        }),
      };
      break;
    }
    case 'Complaint': {
      const complaint = asObject(payload.complaint);
      const complained = objects(complaint?.complainedRecipients);
      built = {
        type: 'complained',
        recipients: addresses(complained.map((recipient) => recipient?.emailAddress)),
        reason_code: 'complaint',
        occurred_at: eventDate(complaint?.timestamp, mail.timestamp),
        raw: compact({ feedback_type: complaint?.complaintFeedbackType }),
      };
      break;
    }
    case 'Reject':
      built = {
        type: 'failed',
        recipients: destination,
        reason_code: 'rejected',
        occurred_at: eventDate(null, mail.timestamp),
        raw: compact({ reject_reason: asObject(payload.reject)?.reason }),
      };
      break;
    case 'Rendering Failure':
    case 'RenderingFailure':
      built = {
        type: 'failed',
        recipients: destination,
        reason_code: 'rendering_failure',
        occurred_at: eventDate(null, mail.timestamp),
        raw: compact({
          template: asObject(payload.failure)?.templateName,
        }),
      };
      break;
    case 'Open': {
      // r6 H1: needs open tracking enabled on the SES configuration set (plan
      // S6.2). SES reports the open per email, not per recipient, so an open
      // of a send with several recipients cannot name the reader: ignored.
      if (destination.length !== 1) {
        return { kind: 'ignored', reason: 'SES Open of a multi-recipient email' };
      }
      built = {
        type: 'opened',
        recipients: destination,
        reason_code: null,
        occurred_at: eventDate(asObject(payload.open)?.timestamp, mail.timestamp),
        raw: null,
      };
      break;
    }
    default:
      // Send, DeliveryDelay, Click, Subscription: no status change.
      return { kind: 'ignored', reason: `SES ${eventType}` };
  }
  if (!built.recipients.length) {
    return { kind: 'invalid', reason: `${eventType} without recipients` };
  }

  const eventId =
    notificationId ??
    createHash('sha256')
      .update(
        [eventType, sesMessageId, rfcMessageId, built.occurred_at.toISOString(), ...built.recipients].join('|'),
      )
      .digest('hex')
      .slice(0, 64);
  return {
    kind: 'event',
    event: {
      ...built,
      provider: SES_PROVIDER,
      event_id: eventId,
      provider_message_id: sesMessageId,
      rfc_message_id: rfcMessageId,
      mail_sent_at: optionalDate(mail.timestamp),
    },
  };
}

function parseObject(value: string): JsonRecord | null {
  try {
    return asObject(JSON.parse(value));
  } catch {
    return null;
  }
}

function asObject(value: unknown): JsonRecord | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function objects(value: unknown): Array<JsonRecord | null> {
  return Array.isArray(value) ? value.slice(0, MAX_RECIPIENTS).map(asObject) : [];
}

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** Normalized recipients (same rules as the recorder), capped. */
function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result = new Set<string>();
  for (const item of value.slice(0, MAX_RECIPIENTS)) {
    if (typeof item !== 'string') continue;
    for (const address of parseRecipientAddresses(item)) result.add(address);
  }
  return [...result];
}

function optionalDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function eventDate(primary: unknown, fallback: unknown): Date {
  for (const candidate of [primary, fallback]) {
    if (typeof candidate !== 'string') continue;
    const date = new Date(candidate);
    if (Number.isFinite(date.getTime())) return date;
  }
  return new Date();
}

function compact(values: Record<string, unknown>): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    const text = boundedString(value, key === 'diagnostic' ? DIAGNOSTIC_MAX_LENGTH : RAW_VALUE_MAX_LENGTH);
    if (text) result[key] = text;
  }
  return Object.keys(result).length ? result : null;
}
