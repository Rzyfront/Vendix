import { crm_message_status_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  resolveLocalDateRange,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import {
  DELIVERY_REASON_TEXT,
  DeliveryReasonCode,
} from '../../../../../email/outbound-log/delivery-reason';

/**
 * QUI-1198 · Filters shared by the sent-emails list (plan S10) and the
 * conversation list of the inbox (plan S1.6).
 */

export const CRM_EMAIL_ORIGINS = [
  'notification',
  'direct',
  'campaign',
  'flow',
  'resend',
] as const;
export type CrmEmailOrigin = (typeof CRM_EMAIL_ORIGINS)[number];

/** Delivery states the store filters by; `failed_or_bounced` groups both failures. */
export const CRM_EMAIL_STATUS_FILTERS = [
  'queued',
  'sent',
  'delivered',
  'read',
  'bounced',
  'failed',
  'failed_or_bounced',
] as const;
export type CrmEmailStatusFilter = (typeof CRM_EMAIL_STATUS_FILTERS)[number];

/**
 * `queued` covers the worker claim (`sending`): both read «En cola».
 * `sent` and `delivered` are cumulative, like the stats cards (r5 H3): an
 * opened email was also delivered and sent, so the card «Entregados (40)»
 * lists the same 40 rows.
 */
const STATUSES_BY_FILTER: Record<
  CrmEmailStatusFilter,
  crm_message_status_enum[]
> = {
  queued: ['queued', 'sending'],
  sent: ['sent', 'delivered', 'read'],
  delivered: ['delivered', 'read'],
  read: ['read'],
  bounced: ['bounced'],
  failed: ['failed'],
  failed_or_bounced: ['failed', 'bounced'],
};

export function emailStatusWhere(filter: CrmEmailStatusFilter): {
  in: crm_message_status_enum[];
} {
  return { in: STATUSES_BY_FILTER[filter] };
}

export interface CreatedRange {
  gte?: Date;
  lte?: Date;
}

/**
 * `date_from`/`date_to` are calendar days (`YYYY-MM-DD`) of the store's
 * business day: the bounds are the store-local midnight and 23:59:59.999 as
 * UTC instants (`vendix-date-timezone`). The timezone is only read when a
 * bound is given. A reversed range answers `CRM_EMAIL_INVALID_DATE_RANGE`.
 */
export async function resolveCreatedRange(
  prisma: StorePrismaService,
  storeId: number,
  query: { date_from?: string; date_to?: string },
): Promise<CreatedRange | null> {
  const { date_from, date_to } = query;
  if (!date_from && !date_to) return null;
  const invalidDay = [date_from, date_to].some(
    (day) => day !== undefined && !isCalendarDay(day),
  );
  if (invalidDay || (date_from && date_to && date_from > date_to)) {
    throw new VendixHttpException(ErrorCodes.CRM_EMAIL_INVALID_DATE_RANGE);
  }
  const tz = await resolveStoreTimezone(prisma, storeId);
  const range: CreatedRange = {};
  if (date_from) {
    range.gte = resolveLocalDateRange(
      { date_from, date_to: date_from },
      tz,
    ).startDate;
  }
  if (date_to) {
    range.lte = resolveLocalDateRange(
      { date_from: date_to, date_to },
      tz,
    ).endDate;
  }
  return range;
}

/**
 * Date filter on the moment every view shows: `sent_at`, or `created_at`
 * while the email has not left yet (r5 H11).
 */
export function emailDateWhere(range: CreatedRange): {
  OR: Array<{ sent_at: CreatedRange } | { sent_at: null; created_at: CreatedRange }>;
} {
  return {
    OR: [{ sent_at: range }, { sent_at: null, created_at: range }],
  };
}

/** `YYYY-MM-DD` naming a day that exists (`2026-02-30` does not). */
export function isCalendarDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  // tz-audit:ignore — calendar arithmetic only, no instant is built from it.
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Plain-language reason of a failed or bounced email (plan S6.3). */
export function statusReasonText(row: {
  status: string;
  status_reason_code: string | null;
  error_message: string | null;
}): string | null {
  const code = row.status_reason_code;
  if (code && code in DELIVERY_REASON_TEXT) {
    return DELIVERY_REASON_TEXT[code as DeliveryReasonCode];
  }
  return row.status === 'failed' || row.status === 'bounced'
    ? row.error_message
    : null;
}
