/**
 * QUI-1188 · Pure RADIAN rules of the platform rail (Vendix as ISSUER).
 *
 * Res. 000085/2022: the reception events 030 (acuse), 031 (reclamo),
 * 032 (recibo del bien o servicio) and 033 (aceptación expresa) are acts of
 * the BUYER (the merchant). The issuer can only learn them from DIAN and, once
 * the legal term lapses without a claim, register 034 (aceptación tácita):
 * art. 773 C.Co. and art. 2.2.2.53.4 DUR 1074/2015 (Decreto 1154 de 2020) give
 * the buyer 3 business days after receiving the goods or service (032).
 *
 * No I/O here, so the screen state and the server-side guard share one source.
 */
import { DIAN_EVENT_CODES } from '../../../store/invoicing/providers/dian-direct/constants/dian-endpoints';
import { colombianHolidays } from '../../../fiscal-operations/constants/fiscal-tax-calendar-projection';

/** Business days the buyer has to claim after receiving the goods (032). */
export const TACIT_ACCEPTANCE_BUSINESS_DAYS = 3;

export type PlatformRadianStatus =
  | 'none'
  | 'acknowledged'
  | 'goods_received'
  | 'claimed'
  | 'accepted'
  | 'tacitly_accepted';

/** The slice of a `platform_dian_events` row these rules read. */
export interface RadianEventFact {
  event_code: string;
  status: string;
  /** `YYYY-MM-DD` (or a Date) of the event as DIAN reported it. */
  event_date: Date | string | null;
}

export interface TacitAcceptanceEligibility {
  allowed: boolean;
  /** Why it is not allowed, in plain Spanish for the screen. */
  reason: string | null;
  /** First date (`YYYY-MM-DD`, Colombia) on which 034 can be registered. */
  available_from: string | null;
}

const isoDate = (value: Date | string): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);

function registered(events: readonly RadianEventFact[], code: string): RadianEventFact | undefined {
  return events.find((e) => e.event_code === code && e.status === 'accepted');
}

/** Acceptance state shown on the card; the strongest registered act wins. */
export function deriveRadianStatus(events: readonly RadianEventFact[]): PlatformRadianStatus {
  if (registered(events, DIAN_EVENT_CODES.EXPRESS_ACCEPTANCE)) return 'accepted';
  if (registered(events, DIAN_EVENT_CODES.TACIT_ACCEPTANCE)) return 'tacitly_accepted';
  if (registered(events, DIAN_EVENT_CODES.CLAIM)) return 'claimed';
  if (registered(events, DIAN_EVENT_CODES.GOODS_RECEIVED)) return 'goods_received';
  if (registered(events, DIAN_EVENT_CODES.ACKNOWLEDGEMENT)) return 'acknowledged';
  return 'none';
}

/**
 * The day after the N-th Colombian business day following `from`
 * (`YYYY-MM-DD`). Weekends and national holidays do not count.
 */
export function dayAfterBusinessDays(from: string, business_days: number): string {
  const date = new Date(`${from}T00:00:00.000Z`);
  let counted = 0;
  while (counted < business_days) {
    date.setUTCDate(date.getUTCDate() + 1);
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    if (colombianHolidays(date.getUTCFullYear()).has(date.toISOString().slice(0, 10))) continue;
    counted += 1;
  }
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Whether Vendix may register 034 today (`today` = `YYYY-MM-DD` in Colombia).
 */
export function tacitAcceptanceEligibility(
  events: readonly RadianEventFact[],
  today: string,
): TacitAcceptanceEligibility {
  const deny = (reason: string, available_from: string | null = null) => ({
    allowed: false,
    reason,
    available_from,
  });

  if (registered(events, DIAN_EVENT_CODES.TACIT_ACCEPTANCE)) {
    return deny('La aceptación tácita ya está registrada en la DIAN.');
  }
  if (registered(events, DIAN_EVENT_CODES.EXPRESS_ACCEPTANCE)) {
    return deny('El comercio ya aceptó la factura expresamente.');
  }
  if (registered(events, DIAN_EVENT_CODES.CLAIM)) {
    return deny('El comercio reclamó la factura; no procede la aceptación tácita.');
  }
  const receipt = registered(events, DIAN_EVENT_CODES.GOODS_RECEIVED);
  if (!receipt?.event_date) {
    return deny(
      'El comercio aún no registra el recibo del bien o servicio (032). Actualice desde la DIAN.',
    );
  }

  const receipt_date = isoDate(receipt.event_date);
  const available_from = dayAfterBusinessDays(receipt_date, TACIT_ACCEPTANCE_BUSINESS_DAYS);
  if (today < available_from) {
    return deny(
      `Disponible desde el ${available_from}: el comercio tiene ${TACIT_ACCEPTANCE_BUSINESS_DAYS} días hábiles desde el recibo (${receipt_date}) para reclamar.`,
      available_from,
    );
  }
  return { allowed: true, reason: null, available_from };
}
