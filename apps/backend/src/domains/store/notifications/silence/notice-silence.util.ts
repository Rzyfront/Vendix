import { localCivil, zonedWallClockToUtc } from '../../../../common/utils/store-timezone.util';
import { quietUntil } from '../vendix-whatsapp/quiet-hours.util';

/**
 * QUI-1395 · Horario sin molestar y pausa de avisos, en la cuenta de la
 * persona (`user_settings.config.notice_silence`). Sin la llave no hay
 * silencio. Solo frena lo que sale: la campana siempre guarda el aviso.
 */
export const NOTICE_SILENCE_CONFIG_KEY = 'notice_silence';

/** Marca (`error`) de una entrega que espera el fin del silencio. */
export const HELD_BY_SILENCE = 'Horario sin mensajes';

/** Correo ya armado por un emisor con envío propio (Flujos, recordatorios). */
export interface ReadyEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Lo que la persona aún debe atender para que el correo que esperó tenga
 * sentido. `notified_at` (ISO) es el vencimiento avisado: con otra hora, el
 * recordatorio avisa de nuevo.
 */
export type NoticeSubject =
  | { kind: 'reminder'; id: number; notified_at: string }
  | { kind: 'workflow_tasks'; ids: number[] };

/**
 * Avisos que nunca se silencian: la cuenta o la tienda puede quedar sin
 * acceso. Los códigos y los correos de seguridad (ingreso, contraseña, cuenta
 * bloqueada, celular conectado) no están aquí porque no pasan por los avisos:
 * salen directo por `EmailService` o como respuesta del chat, y ningún
 * silencio los toca.
 */
export const ALWAYS_DELIVERED_NOTICE_TYPES: ReadonlySet<string> = new Set([
  'subscription_payment_reminder_soft',
  'subscription_payment_reminder_hard',
  'auto_renew_disabled_no_credential',
  'auto_renew_charge_failed',
  'subscription_reactivated',
  'subscription_suspended',
  'subscription_blocked',
]);

export const EVERY_DAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];
export const QUIET_CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** `whatsapp`: el horario que la persona ya tenía solo para ese canal. */
export type QuietScope = 'all' | 'whatsapp';
export type SilenceChannel = 'device' | 'email' | 'whatsapp';

export interface QuietSchedule {
  enabled: boolean;
  /** Días en que empieza (0 = domingo). */
  days: number[];
  /** `HH:MM`, en la hora de la tienda de cada aviso. */
  start: string;
  end: string;
  applies_to: QuietScope;
}

export interface NoticeSilence {
  quiet: QuietSchedule | null;
  paused_until: string | null;
}

export const FACTORY_QUIET: Readonly<QuietSchedule> = {
  enabled: false,
  days: [...EVERY_DAY],
  start: '21:00',
  end: '07:00',
  applies_to: 'all',
};

/** Horario que la persona guardó en su WhatsApp antes de este ajuste. */
export function quietFromWhatsapp(link: {
  quiet_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
}): QuietSchedule | null {
  if (!link.quiet_enabled) return null;
  return {
    enabled: true,
    days: [...EVERY_DAY],
    start: link.quiet_start,
    end: link.quiet_end,
    applies_to: 'whatsapp',
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readQuiet(value: unknown): QuietSchedule | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.days)) return null;
  const { start, end } = raw;
  const isClock = (clock: unknown): clock is string =>
    typeof clock === 'string' && QUIET_CLOCK_PATTERN.test(clock);
  if (!isClock(start) || !isClock(end)) return null;
  return {
    enabled: raw.enabled === true,
    days: EVERY_DAY.filter((day) => (raw.days as unknown[]).includes(day)),
    start,
    end,
    applies_to: raw.applies_to === 'whatsapp' ? 'whatsapp' : 'all',
  };
}

/** Lo guardado, validado: un valor dañado cuenta como «sin silencio». */
export function readNoticeSilence(value: unknown): NoticeSilence {
  const raw = asRecord(value);
  const paused = raw && typeof raw.paused_until === 'string' ? raw.paused_until : null;
  return {
    quiet: readQuiet(raw?.quiet),
    paused_until: paused && Number.isFinite(Date.parse(paused)) ? paused : null,
  };
}

/** Cuándo vuelve a sonar ese canal, o `null` si no está en silencio. */
export function silentUntil(
  silence: NoticeSilence,
  channel: SilenceChannel,
  timezone: string,
  now: Date,
): Date | null {
  const { quiet } = silence;
  const paused = silence.paused_until ? new Date(silence.paused_until) : null;
  const applies = quiet && (quiet.applies_to === 'all' || channel === 'whatsapp') ? quiet : null;
  let until: Date | null = null;
  // La pausa puede terminar dentro del horario, o al revés: se encadenan.
  for (let step = 0; step < 3; step++) {
    const at: Date = until ?? now;
    const next: Date | null =
      paused && paused > at
        ? paused
        : applies &&
          quietUntil(
            {
              quiet_enabled: applies.enabled,
              quiet_start: applies.start,
              quiet_end: applies.end,
              quiet_days: applies.days,
            },
            timezone,
            at,
          );
    if (!next || next <= at) break;
    until = next;
  }
  return until;
}

export type PauseLength = 'hour' | 'tomorrow';

/** Hora a la que termina una pausa «hasta mañana». */
const MORNING_HOUR = 7;
/** Antes de esta hora sigue siendo la noche anterior: «mañana» es al amanecer. */
const NIGHT_ENDS_HOUR = 4;

export function pauseEnd(length: PauseLength, timezone: string, now: Date): Date {
  if (length === 'hour') return new Date(now.getTime() + 3_600_000);
  const today = localCivil(now, timezone);
  const next = new Date(
    Date.UTC(today.year, today.month - 1, today.day + (today.hour < NIGHT_ENDS_HOUR ? 0 : 1)),
  );
  return zonedWallClockToUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    MORNING_HOUR,
    0,
    0,
    0,
    timezone,
  );
}
