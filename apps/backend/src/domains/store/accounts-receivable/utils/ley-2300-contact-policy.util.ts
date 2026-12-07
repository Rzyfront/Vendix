import { colombianHolidays } from '../../../fiscal-operations/constants/fiscal-tax-calendar-projection';
import { localCivil, zonedWallClockToUtc } from '../../../../common/utils/store-timezone.util';

/**
 * QUI-1113 (FQ8) — Ley 2300 de 2023, art. 3, para la cobranza de cartera.
 *
 * - Horario: lunes a viernes de 7:00 a. m. a 7:00 p. m. y sábados de
 *   8:00 a. m. a 3:00 p. m. Nunca domingos ni festivos.
 * - Frecuencia: no más de un contacto el mismo día, ni contactos por varios
 *   canales dentro de la misma semana.
 *
 * Todo se evalúa en la hora local de la tienda. Funciones puras: el servicio de
 * gestiones y el job de recordatorios automáticos comparten esta única regla.
 */

export type ContactWindowBlockReason = 'sunday' | 'holiday' | 'before_hours' | 'after_hours';

export type ContactFrequencyBlockReason = 'already_contacted_today' | 'other_channel_this_week';

export interface ContactWindowEvaluation {
  allowed: boolean;
  reason: ContactWindowBlockReason | null;
  /** Inicio del siguiente horario permitido (el actual si `allowed`). */
  next_allowed_at: Date;
}

export interface ContactFrequencyEvaluation {
  allowed: boolean;
  reason: ContactFrequencyBlockReason | null;
}

export interface PriorContact {
  contacted_at: Date;
  channel: string;
}

/** Horas de inicio y fin (exclusivo) por día de la semana (0 = domingo). */
const WINDOWS: Record<number, { start: number; end: number } | null> = {
  0: null,
  1: { start: 7, end: 19 },
  2: { start: 7, end: 19 },
  3: { start: 7, end: 19 },
  4: { start: 7, end: 19 },
  5: { start: 7, end: 19 },
  6: { start: 8, end: 15 },
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function civilKey(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

function weekday(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function addCivilDays(year: number, month: number, day: number, days: number) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function isHoliday(year: number, month: number, day: number): boolean {
  return colombianHolidays(year).has(civilKey(year, month, day));
}

/** Día en que la ley permite contactar (lunes a sábado, no festivo). */
export function isLegalContactDay(year: number, month: number, day: number): boolean {
  return WINDOWS[weekday(year, month, day)] !== null && !isHoliday(year, month, day);
}

/** ¿Se puede contactar al deudor en este instante? Y si no, ¿desde cuándo? */
export function evaluateContactWindow(now: Date, timezone: string): ContactWindowEvaluation {
  const local = localCivil(now, timezone);
  const minutes = local.hour * 60 + local.minute;
  const window = WINDOWS[weekday(local.year, local.month, local.day)];

  let reason: ContactWindowBlockReason | null = null;
  if (!window) reason = 'sunday';
  else if (isHoliday(local.year, local.month, local.day)) reason = 'holiday';
  else if (minutes < window.start * 60) reason = 'before_hours';
  else if (minutes >= window.end * 60) reason = 'after_hours';

  if (!reason) return { allowed: true, reason: null, next_allowed_at: now };

  // Antes de abrir: hoy mismo. En cualquier otro caso: el siguiente día legal.
  let target = { year: local.year, month: local.month, day: local.day };
  if (reason !== 'before_hours') {
    do {
      target = addCivilDays(target.year, target.month, target.day, 1);
    } while (!isLegalContactDay(target.year, target.month, target.day));
  }
  const start = WINDOWS[weekday(target.year, target.month, target.day)]!.start;
  return {
    allowed: false,
    reason,
    next_allowed_at: zonedWallClockToUtc(target.year, target.month, target.day, start, 0, 0, 0, timezone),
  };
}

/** Lunes 00:00 local de la semana de `now`, como instante UTC. */
export function startOfLocalWeek(now: Date, timezone: string): Date {
  const local = localCivil(now, timezone);
  const offset = (weekday(local.year, local.month, local.day) + 6) % 7; // lunes = 0
  const monday = addCivilDays(local.year, local.month, local.day, -offset);
  return zonedWallClockToUtc(monday.year, monday.month, monday.day, 0, 0, 0, 0, timezone);
}

/**
 * ¿Un nuevo contacto saliente por `channel` respeta la frecuencia legal, dados
 * los contactos salientes previos al mismo deudor? Solo cuentan los de la
 * semana local en curso.
 */
export function evaluateContactFrequency(
  prior: PriorContact[],
  now: Date,
  timezone: string,
  channel: string,
): ContactFrequencyEvaluation {
  const weekStart = startOfLocalWeek(now, timezone).getTime();
  const today = localCivil(now, timezone);
  const todayKey = civilKey(today.year, today.month, today.day);

  const thisWeek = prior.filter(
    (c) => c.contacted_at.getTime() >= weekStart && c.contacted_at.getTime() <= now.getTime(),
  );
  const contactedToday = thisWeek.some((c) => {
    const l = localCivil(c.contacted_at, timezone);
    return civilKey(l.year, l.month, l.day) === todayKey;
  });
  if (contactedToday) return { allowed: false, reason: 'already_contacted_today' };
  if (thisWeek.some((c) => c.channel !== channel)) {
    return { allowed: false, reason: 'other_channel_this_week' };
  }
  return { allowed: true, reason: null };
}
