import { localCivil, zonedWallClockToUtc } from '@common/utils/store-timezone.util';
import {
  evaluateContactFrequency,
  evaluateContactWindow,
  type PriorContact,
  startOfLocalWeek,
} from '../../accounts-receivable/utils/ley-2300-contact-policy.util';

/** QUI-1492 §11 — cuándo y por dónde suena un aviso de la tarjeta. Sin base de datos. */

/** En orden: si chocan, sale primero el de arriba. `reward_ready` es el único de servicio. */
export const NOTICE_KINDS = ['reward_ready', 'reward_expiring', 'one_left', 'benefit', 'away'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
export type NoticeClass = 'service' | 'commercial';
export const noticeClass = (kind: NoticeKind): NoticeClass =>
  kind === 'reward_ready' ? 'service' : 'commercial';

export type NoticeWallet = 'google' | 'apple';
export type NoticeChannel = NoticeWallet | 'whatsapp' | 'email';

/**
 * Qué suena en cada billetera. En iPhone, solo lo que tiene urgencia: la guía de Apple
 * no acepta promociones. Está fijo aquí; ninguna tienda lo puede cambiar.
 */
const SOUNDS: Record<NoticeWallet, readonly NoticeKind[]> = {
  google: NOTICE_KINDS,
  apple: ['reward_ready', 'reward_expiring'],
};
export const soundsOn = (wallet: NoticeWallet, kind: NoticeKind): boolean => SOUNDS[wallet].includes(kind);

/** Lo comercial, cuando no hay billetera, sale por el medio que eligió la tienda. */
export const MESSAGE_CHANNELS = ['whatsapp', 'email'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

export const MAX_PER_WEEK = 2;
export const MAX_ATTEMPTS = 3;
/** Google corta en 3 cada 24 horas: el tercero se guarda para «Premio listo». */
const GOOGLE_LIMIT = 3;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Pasado este rato ya no responde a la compra que se acaba de hacer: espera el horario. */
export const PROMPT_MS = 2 * HOUR;
/** Un envío nunca empieza a un minuto de cerrar el horario. */
const SEND_MARGIN_MS = 60_000;
/** Un aviso que no pudo salir en este plazo ya no dice nada útil. */
const STALE_MS: Record<NoticeClass, number> = { service: 5 * DAY, commercial: 10 * DAY };

export interface NoticeMoment {
  kind: NoticeKind;
  /** Cuándo se programó o, si se dejó para una fecha futura, esa fecha. */
  created_at: Date;
  /** Fin del premio o del beneficio del que habla. */
  ends_at: Date | null;
  timezone: string;
  now: Date;
}

export type Turn = { go: true } | { go: false; wait_until: Date } | { go: false; skip: string };
const wait = (wait_until: Date): Turn => ({ go: false, wait_until });
const skip = (reason: string): Turn => ({ go: false, skip: reason });

/** Horario y vigencia; todavía no mira por dónde sale. */
export function momentTurn({ kind, created_at, ends_at, timezone, now }: NoticeMoment): Turn {
  const age = now.getTime() - created_at.getTime();
  if (ends_at && ends_at <= now) return skip('ended');
  if (age > STALE_MS[noticeClass(kind)]) return skip('too_late');
  if (noticeClass(kind) === 'service' && age <= PROMPT_MS) return { go: true };
  return unlessEnded(windowTurn(now, timezone), ends_at);
}

export interface CommercialMoment extends NoticeMoment {
  /** El de la tarjeta, o el de una campaña a quienes la tienen (también SMS). */
  channel: string;
  /** Avisos comerciales que ya le sonaron a la persona, en cualquier sede. */
  prior: PriorContact[];
  per_week: number;
}

/** Uno al día y dos por semana, por un solo canal en la semana. */
export function frequencyTurn({ prior, per_week, channel, timezone, now, ends_at }: CommercialMoment): Turn {
  if (per_week <= 0) return skip('store_limit');
  const { reason } = evaluateContactFrequency(prior, now, timezone, channel);
  const week = startOfLocalWeek(now, timezone);
  const this_week = prior.filter(({ contacted_at }) => contacted_at >= week && contacted_at <= now).length;
  const full = this_week >= Math.min(per_week, MAX_PER_WEEK) || prior.some((c) => c.contacted_at >= week && c.channel !== channel);
  if (!reason && !full) return { go: true };
  const next = full ? startOfLocalWeek(new Date(week.getTime() + 8 * DAY), timezone) : startOfDay(now, timezone, 1);
  return unlessEnded(wait(evaluateContactWindow(next, timezone).next_allowed_at), ends_at);
}

/** `sent`: lo que le sonó a esa tarjeta en Google durante las últimas 24 horas. */
export function googleTurn(kind: NoticeKind, sent: Date[], ends_at: Date | null, now: Date): Turn {
  const day = sent.filter((at) => at.getTime() > now.getTime() - DAY).sort((a, b) => a.getTime() - b.getTime());
  const limit = kind === 'reward_ready' ? GOOGLE_LIMIT : GOOGLE_LIMIT - 1;
  if (day.length < limit) return { go: true };
  // Cuando salga de la cuenta el que hoy ocupa el último puesto.
  return unlessEnded(wait(new Date(day[day.length - limit].getTime() + DAY + 1_000)), ends_at);
}

/** Medianoche local de hoy más `days`. */
export function startOfDay(now: Date, timezone: string, days: number): Date {
  const { year, month, day } = localCivil(now, timezone);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return zonedWallClockToUtc(
    date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, 0, 0, 0, timezone,
  );
}

function windowTurn(now: Date, timezone: string): Turn {
  for (const at of [now, new Date(now.getTime() + SEND_MARGIN_MS)]) {
    const window = evaluateContactWindow(at, timezone);
    if (!window.allowed) return wait(window.next_allowed_at);
  }
  return { go: true };
}

/** Si el próximo turno llega cuando ya terminó, no se manda tarde: se omite. */
const unlessEnded = (turn: Turn, ends_at: Date | null): Turn =>
  'wait_until' in turn && ends_at && turn.wait_until >= ends_at ? skip('ended') : turn;

// ── Lo que se programa una sola vez ──────────────────────────────────────────

export const noticeKey = {
  reward_ready: (reward_id: number) => `reward_ready:${reward_id}`,
  /** Un premio que vuelve con otra fecha se puede avisar otra vez. En UTC: no cambia con la sede. */
  reward_expiring: (reward_id: number, expires_at: Date) =>
    `reward_expiring:${reward_id}:${expires_at.toISOString().slice(0, 10)}`,
  one_left: (account_id: number, cycle_no: number) => `one_left:${account_id}:${cycle_no}`,
  benefit: (benefit_id: number, account_id: number) => `benefit:${benefit_id}:${account_id}`,
  away: (account_id: number, last_purchase: Date) =>
    `away:${account_id}:${Math.floor(last_purchase.getTime() / 1000)}`,
};

// ── Textos ───────────────────────────────────────────────────────────────────

export interface NoticeText {
  title: string;
  body: string;
}

export function noticeText(input: {
  kind: NoticeKind;
  store: string;
  /** El premio ganado, o el que falta por ganar. */
  reward: string;
  /** Saldo a favor: ya lo tiene, no hay nada que reclamar en la caja. */
  credited: boolean;
  /** Último día del premio, ya escrito: «28 de enero». */
  until: string | null;
  stamps: number;
  required: number;
  message: string | null;
}): NoticeText {
  const { kind, store, reward, until, stamps, required } = input;
  switch (kind) {
    case 'reward_ready':
      return {
        title: 'Tu premio está listo',
        body: input.credited
          ? `Ya tienes ${reward} en ${store}.`
          : `${reward} en ${store}. Muestra tu tarjeta en la caja${until ? ` hasta el ${until}` : ''}.`,
      };
    case 'reward_expiring':
      return { title: `Tu premio vence el ${until}`, body: `${reward}. Úsalo en ${store}.` };
    case 'one_left':
      return { title: 'Te falta 1 sello', body: `Uno más en ${store} y ganas: ${reward}.` };
    case 'away':
      return {
        title: `Te esperamos en ${store}`,
        body: `Llevas ${stamps} de ${required} sellos para ganar: ${reward}.`,
      };
    case 'benefit':
      return { title: `Tienes un beneficio en ${store}`, body: input.message ?? '' };
  }
}
