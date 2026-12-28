import type {
  AiPoolStatusView,
  AiPoolWindowView,
} from '../../../core/services/subscription-access.service';
import { panelHour } from '../../utils/panel-reading.util';

/** «Uso de IA»: every access to the AI usage leads here. */
export const AI_USAGE_ROUTE = '/admin/ai-usage';

export const AI_WINDOW_SHORT_LABELS: Record<AiPoolWindowView['key'], string> = {
  window: '5 horas',
  week: 'Semana',
  month: 'Mes',
};

/** Without prices or top-ups: anyone on the staff can read them. */
export const AI_PAUSED_TEXT = 'La IA está en pausa hasta que se renueve.';
export const AI_STILL_ON_TEXT = 'Lo del plan se acabó, pero la IA sigue funcionando.';

const ORDER: AiPoolWindowView['key'][] = ['window', 'week', 'month'];
const LEVEL_RANK: Record<AiPoolWindowView['level'], number> = { ok: 0, warning: 1, paused: 2 };

// Fixed abbreviations: `Intl` writes them differently in each browser.
const DAYS = ['dom.', 'lun.', 'mar.', 'mié.', 'jue.', 'vie.', 'sáb.'];
const MONTHS = [
  'ene.', 'feb.', 'mar.', 'abr.', 'may.', 'jun.',
  'jul.', 'ago.', 'sept.', 'oct.', 'nov.', 'dic.',
];

/** 5 h, week, month. */
export function orderedAiWindows(windows: AiPoolWindowView[] | null | undefined): AiPoolWindowView[] {
  return ORDER.map((key) => windows?.find((w) => w.key === key)).filter(
    (w): w is AiPoolWindowView => !!w,
  );
}

/**
 * The one window worth a single bar: the 5 h one, unless the week or the month
 * is closer to stopping the AI. A green bar must never hide a pause.
 */
export function mainAiWindow(pool: AiPoolStatusView | null): AiPoolWindowView | null {
  const [first, ...rest] = orderedAiWindows(pool?.windows);
  return rest.reduce<AiPoolWindowView | null>(
    (main, w) => (main && LEVEL_RANK[w.level] > LEVEL_RANK[main.level] ? w : main),
    first ?? null,
  );
}

/** «16 ene.» */
export function shortDate(date: Date): string {
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

/**
 * When a window renews, as short as it can be said: the time if it is today or
 * within the 5 h, the weekday within the week, or the date. `''` = not started.
 */
export function renewsLabel(
  w: Pick<AiPoolWindowView, 'key' | 'resets_at'>,
  long = false,
  now = new Date(),
): string {
  if (!w.resets_at) return '';
  const date = new Date(w.resets_at);
  if (Number.isNaN(date.getTime())) return '';
  if (w.key === 'window' || date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('es-CO', panelHour({ hour: 'numeric', minute: '2-digit' }));
  }
  if (w.key === 'month') return shortDate(date);
  const weekday = DAYS[date.getDay()];
  return long ? `${weekday} ${shortDate(date)}` : weekday;
}
