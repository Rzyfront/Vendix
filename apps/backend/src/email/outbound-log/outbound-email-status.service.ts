import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, crm_message_status_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { CrmInboxEventsService } from '../../messaging/events/crm-inbox-events.service';
import {
  DeliveryReasonCode,
  PERMANENT_BOUNCE_REASON_CODES,
  TRANSIENT_BOUNCE_REASON_CODES,
  deliveryReasonText,
} from './delivery-reason';
import { maskEmail } from './outbound-email-address';

/** Provider-neutral delivery event (QUI-1198 S6), built by each consumer. */
export interface EmailDeliveryEvent {
  /** `crm_messages.provider` of the sent message (`ses_email`). */
  provider: string;
  /** Stable id of the notification (SNS MessageId): idempotency key. */
  event_id: string;
  type: EmailDeliveryEventType;
  /** Provider message id (SES `mail.messageId`). */
  provider_message_id: string | null;
  /** RFC `Message-ID` header of the sent email. */
  rfc_message_id: string | null;
  /** Affected recipients, normalized (lowercase, no spaces). */
  recipients: string[];
  reason_code: DeliveryReasonCode | null;
  occurred_at: Date;
  /**
   * When the provider accepted the email (SES `mail.timestamp`); the consumer
   * measures the early-event retry window from it (r5 H6). Not stored.
   */
  mail_sent_at?: Date | null;
  /** Bounded extract stored with the event (type, subtype, diagnostic). */
  raw: Record<string, string> | null;
}

export type EmailDeliveryEventType =
  | 'delivered'
  | 'bounced'
  | 'failed'
  | 'complained'
  | 'opened';

export type EmailDeliveryOutcome =
  | 'applied'
  | 'unchanged'
  | 'duplicate'
  | 'missing';

type StatusTarget = 'delivered' | 'bounced' | 'failed' | 'read';

/**
 * Forward-only lifecycle, like WhatsApp (`meta-whatsapp-inbound.service.ts`):
 * `queued < sending < sent < delivered < read`; `bounced` and `failed` are
 * terminal and only reachable before delivery, so a late Delivery never
 * overwrites a permanent bounce. The one exception: a transient (soft)
 * bounce ({@link TRANSIENT_BOUNCE_REASON_CODES}) followed by a Delivery
 * means the server accepted it on a later attempt, so it becomes delivered.
 * A complaint only adds an event. An open (r6 H1, SES open tracking of the
 * configuration set) moves a sent or delivered email to `read`, the same
 * state the campaign pixel sets; it never touches a bounced or failed one.
 * A Delivery that arrives after the open keeps `read` and only fills the
 * missing `delivered_at` (r7 H11). A permanent bounce reported after the
 * Delivery (asynchronous bounce) moves `delivered` to `bounced` (r9 H3);
 * a transient one does not, and neither touches a `read` email.
 */
export const EMAIL_STATUS_PREDECESSORS: Record<StatusTarget, crm_message_status_enum[]> = {
  delivered: ['queued', 'sending', 'sent'],
  bounced: ['queued', 'sending', 'sent'],
  failed: ['queued', 'sending', 'sent'],
  read: ['sent', 'delivered'],
};

const STATUS_TIMESTAMP: Record<
  StatusTarget,
  'delivered_at' | 'bounced_at' | 'failed_at' | 'read_at'
> = {
  delivered: 'delivered_at',
  bounced: 'bounced_at',
  failed: 'failed_at',
  read: 'read_at',
};

/** Upper bound of rows one notification may touch (SES: 50 recipients). */
const MAX_CANDIDATES = 100;
const PROVIDER_EVENT_ID_MAX_LENGTH = 160;

interface CandidateMessage {
  id: number;
  store_id: number;
  conversation_id: number;
  conversation: { contact_address: string; assigned_user_id: number | null };
}

/**
 * QUI-1198: applies provider delivery events to the inbox messages they
 * belong to. Each (notification, message) pair is stored once in
 * `crm_message_events`; the status moves only forward. Rows are matched by
 * the provider message id and, as a fallback, by the RFC `Message-ID`, and
 * always by recipient address, so one notification never touches a message
 * of another recipient (nor of another store).
 */
@Injectable()
export class OutboundEmailStatusService {
  private readonly logger = new Logger(OutboundEmailStatusService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    @Optional() private readonly events?: CrmInboxEventsService,
  ) {}

  /**
   * Applies one event. Database errors propagate so the queue keeps the
   * notification and retries it; a duplicate or unmatched event resolves.
   */
  async apply(event: EmailDeliveryEvent): Promise<EmailDeliveryOutcome[]> {
    const messages = await this.findMessages(event);
    if (!messages.length) {
      this.logger.log(
        `Delivery event ${event.type} without a recorded message (${event.provider}); ignored`,
      );
      return ['missing'];
    }
    const outcomes: EmailDeliveryOutcome[] = [];
    for (const message of messages) {
      outcomes.push(await this.applyToMessage(event, message));
    }
    return outcomes;
  }

  private async findMessages(event: EmailDeliveryEvent): Promise<CandidateMessage[]> {
    const rfcIds = rfcVariants(event.rfc_message_id);
    const ids = [
      ...(event.provider_message_id ? [event.provider_message_id] : []),
      ...rfcIds,
    ];
    if (!ids.length || !event.recipients.length) return [];
    const rows: CandidateMessage[] = await this.prisma.crm_messages.findMany({
      where: {
        provider: event.provider,
        channel: 'email',
        direction: 'outbound',
        OR: [
          { provider_message_id: { in: ids } },
          // Recipients 2..n of one send keep the SES id here (r5 H4): the
          // unique (provider, provider_message_id) holds it on one row only.
          { provider_message_id_alt: { in: ids } },
        ],
      },
      select: {
        id: true,
        store_id: true,
        conversation_id: true,
        conversation: { select: { contact_address: true, assigned_user_id: true } },
      },
      orderBy: { id: 'asc' },
      take: MAX_CANDIDATES,
    });
    const recipients = new Set(event.recipients);
    return rows.filter((row) => recipients.has(row.conversation.contact_address));
  }

  private async applyToMessage(
    event: EmailDeliveryEvent,
    message: CandidateMessage,
  ): Promise<EmailDeliveryOutcome> {
    const target = statusTarget(event.type);
    const reasonText = event.reason_code ? deliveryReasonText(event.reason_code) : null;
    let applied: boolean;
    try {
      applied = await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient): Promise<boolean> => {
          await tx.crm_message_events.create({
            data: {
              store_id: message.store_id,
              message_id: message.id,
              event_type: event.type,
              provider: event.provider,
              provider_event_id: `${event.event_id}:${message.id}`.slice(
                0,
                PROVIDER_EVENT_ID_MAX_LENGTH,
              ),
              reason_code: event.reason_code,
              reason_text: reasonText,
              raw: event.raw ?? Prisma.JsonNull,
              occurred_at: event.occurred_at,
            },
          });
          if (!target) return false;
          const result = await tx.crm_messages.updateMany({
            where:
              target === 'delivered'
                ? {
                    id: message.id,
                    OR: [
                      { status: { in: EMAIL_STATUS_PREDECESSORS.delivered } },
                      {
                        status: 'bounced',
                        status_reason_code: { in: [...TRANSIENT_BOUNCE_REASON_CODES] },
                      },
                    ],
                  }
                : target === 'bounced' && isPermanentBounce(event.reason_code)
                  ? {
                      id: message.id,
                      OR: [
                        { status: { in: EMAIL_STATUS_PREDECESSORS.bounced } },
                        // r5 H5: a soft bounce followed by a hard one takes
                        // the hard reason, which blocks resending.
                        {
                          status: 'bounced',
                          status_reason_code: { in: [...TRANSIENT_BOUNCE_REASON_CODES] },
                        },
                        // r9 H3: SES may report a hard bounce after the
                        // Delivery (asynchronous bounce from the receiving
                        // server). It is a failure the advisor must see. A
                        // read email stays read: the customer opened it.
                        { status: 'delivered' },
                      ],
                    }
                  : {
                      id: message.id,
                      status: { in: EMAIL_STATUS_PREDECESSORS[target] },
                    },
            data: {
              status: target,
              [STATUS_TIMESTAMP[target]]: event.occurred_at,
              ...(target === 'read'
                ? {}
                : target === 'delivered'
                ? // Clears the reason of a soft bounce it overcame (null otherwise).
                  { status_reason_code: null, error_code: null, error_message: null }
                : {
                    status_reason_code: event.reason_code,
                    error_code: event.reason_code,
                    error_message: reasonText,
                  }),
            },
          });
          if (result.count === 0 && target === 'delivered') {
            // r7 H11: SES may report the open before the delivery. The email
            // stays read; it only gains the delivery date it was missing.
            await tx.crm_messages.updateMany({
              where: { id: message.id, status: 'read', delivered_at: null },
              data: { delivered_at: event.occurred_at },
            });
          }
          return result.count > 0;
        },
      );
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate';
      throw error;
    }
    if (!applied || !target) return 'unchanged';
    this.logger.log(
      `Message ${message.id} (store ${message.store_id}) is ${target} for ${maskEmail(
        message.conversation.contact_address,
      )}`,
    );
    await this.publish(message, target);
    return 'applied';
  }

  /** Best effort: the inbox stays correct on reload if Redis fails. */
  private async publish(message: CandidateMessage, status: StatusTarget): Promise<void> {
    if (!this.events) return;
    try {
      await this.events.publish({
        type: 'crm.message',
        store_id: message.store_id,
        conversation_id: message.conversation_id,
        assigned_user_id: message.conversation.assigned_user_id,
        message_id: message.id,
        status,
        direction: 'outbound',
      });
    } catch (error) {
      this.logger.warn(
        `Could not publish status ${status} of message ${message.id}: ${(error as Error)?.message}`,
      );
    }
  }
}

function statusTarget(type: EmailDeliveryEventType): StatusTarget | null {
  if (type === 'complained') return null;
  return type === 'opened' ? 'read' : type;
}

/** `<id@host>` and `id@host`: the SMTP result and SES differ on the brackets. */
function isPermanentBounce(code: DeliveryReasonCode | null): boolean {
  return code != null && PERMANENT_BOUNCE_REASON_CODES.includes(code);
}

function rfcVariants(rfcMessageId: string | null): string[] {
  const trimmed = rfcMessageId?.trim();
  if (!trimmed) return [];
  const bare = trimmed.replace(/^<|>$/g, '');
  return bare ? [...new Set([`<${bare}>`, bare])] : [];
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown })?.code === 'P2002';
}
