import { evaluateContactWindow } from '../domains/store/accounts-receivable/utils/ley-2300-contact-policy.util';
import { localCivil, zonedWallClockToUtc } from '../common/utils/store-timezone.util';

/**
 * QUI-1495 · Legal hours of advertising messages (Ley 2300 de 2023, arts. 3
 * and 5): Monday to Friday 7 a. m. to 7 p. m., Saturday 8 a. m. to 3 p. m.,
 * never on Sundays or Colombian holidays. Same rule and calendar as the
 * collection contacts, always in Colombian time (the customer's), whatever
 * time zone the store has.
 *
 * It is checked by whoever hands the message to the provider, right before
 * sending; the screens and Vex only use it to say when it will go out.
 */
export const ADVERTISING_TIMEZONE = 'America/Bogota';
export const ADVERTISING_HOURS_TEXT =
  'La publicidad solo sale de lunes a viernes de 7 a. m. a 7 p. m. y los sábados de 8 a. m. a 3 p. m., hora de Colombia; domingos y festivos, no.';

/** `crm_messages.origin_key` of an «Enviar prueba», which goes to the person asking. */
const TEST_ORIGIN_KEY = 'notification_flow_test';
/**
 * Start of the `crm_messages.origin_key` of an automatic notice about an
 * order, a booking or a turn (`service_notice:<flow>`). It is service even
 * when the store assigned a MARKETING template to it.
 */
export const SERVICE_NOTICE_ORIGIN_PREFIX = 'service_notice:';

const clock = () => new Date(Date.now());

/** The first legal moment at or after `at`: `at` itself inside the hours. */
export function nextAdvertisingTime(at: Date = clock()): Date {
  return evaluateContactWindow(at, ADVERTISING_TIMEZONE).next_allowed_at;
}

/** Until when advertising waits; `null` while it may go out. */
export function advertisingWaitsUntil(now: Date = clock()): Date | null {
  const window = evaluateContactWindow(now, ADVERTISING_TIMEZONE);
  return window.allowed ? null : window.next_allowed_at;
}

/** When the hours in course opened; `null` outside them. */
export function advertisingOpenedAt(now: Date): Date | null {
  if (advertisingWaitsUntil(now)) return null;
  const { year, month, day } = localCivil(now, ADVERTISING_TIMEZONE);
  return nextAdvertisingTime(
    zonedWallClockToUtc(year, month, day, 0, 0, 0, 0, ADVERTISING_TIMEZONE),
  );
}

/** An advertising message created before the hours in course opened: it waited for them. */
export function waitedForAdvertisingHours(createdAt?: Date | null, now: Date = clock()): boolean {
  const openedAt = advertisingOpenedAt(now);
  return !!createdAt && !!openedAt && new Date(createdAt) < openedAt;
}

export interface AdvertisingSendWindow {
  /** It goes out at the moment asked for. */
  allowed: boolean;
  reason: 'sunday' | 'holiday' | 'before_hours' | 'after_hours' | null;
  /** When it goes out. */
  send_at: Date;
}

/** What the screen tells before confirming a send at `at` (now without a date). */
export function advertisingSendWindow(at?: Date | null): AdvertisingSendWindow {
  const window = evaluateContactWindow(at ?? clock(), ADVERTISING_TIMEZONE);
  return { allowed: window.allowed, reason: window.reason, send_at: window.next_allowed_at };
}

/** «lunes, 4 de enero, 7:00 a. m.», in Colombian time. */
export function advertisingDateText(date: Date): string {
  return date.toLocaleString('es-CO', {
    timeZone: ADVERTISING_TIMEZONE,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

interface TemplateLookup {
  crm_message_templates: {
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
}

/** Meta approved this WhatsApp template of the store as MARKETING. */
export async function isAdvertisingTemplate(
  prisma: unknown,
  template: { store_id: number; name: string; language: string | null },
): Promise<boolean> {
  const rows = await (prisma as TemplateLookup).crm_message_templates.count({
    where: {
      store_id: template.store_id,
      name: template.name,
      language: template.language || 'es',
      category: 'MARKETING',
      status: 'APPROVED',
    },
  });
  return rows > 0;
}

/**
 * A campaign message, or a WhatsApp with a MARKETING template whoever sends
 * it (a flow, a notice, a person from the inbox), except the notices about an
 * order, a booking or a turn. Everything else is service.
 */
export async function isAdvertisingMessage(
  prisma: unknown,
  message: {
    store_id: number;
    channel: string;
    campaign_id?: number | null;
    template_name?: string | null;
    template_language?: string | null;
    origin_key?: string | null;
  },
): Promise<boolean> {
  if (message.campaign_id) return true;
  if (message.channel !== 'whatsapp' || !message.template_name) return false;
  if (message.origin_key === TEST_ORIGIN_KEY) return false;
  if (message.origin_key?.startsWith(SERVICE_NOTICE_ORIGIN_PREFIX)) return false;
  return isAdvertisingTemplate(prisma, {
    store_id: message.store_id,
    name: message.template_name,
    language: message.template_language ?? null,
  });
}
