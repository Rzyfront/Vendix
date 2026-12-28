import { InsightItem, PaymentInsights, REASON_LABELS } from '../interfaces/payment-insights.interface';
import { formatPanelDateTime, toLocalDateString, toStoreWallClock } from '../../../../../shared/utils/date.util';
import { addDays } from '../../../../../shared/utils/date-range-presets.util';

/** «6 s», «3 min», «2 h», «4 días». */
export function durationLabel(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} días`;
}

/** «Hoy, 1:42 p. m.», «Ayer, 8:31 p. m.» o la fecha. */
export function whenLabel(iso: string, tz: string, now: Date = new Date()): string {
  const day = toStoreWallClock(iso, tz).slice(0, 10);
  const today = toStoreWallClock(now.toISOString(), tz).slice(0, 10) || toLocalDateString(now);
  const time = formatPanelDateTime(iso, tz, { hour: 'numeric', minute: '2-digit' });
  if (day === today) return `Hoy, ${time}`;
  if (day === addDays(today, -1)) return `Ayer, ${time}`;
  return formatPanelDateTime(iso, tz);
}

/** «Centro · Caja 2», «Tienda en línea» o la sede y la persona. */
export function placeLabel(item: InsightItem): string {
  if (item.online && !item.register) return 'Tienda en línea';
  return [item.store_name, item.register ?? item.cashier].filter(Boolean).join(' · ');
}

export function reasonPill(item: InsightItem, money: (value: number) => string): { text: string; classes: string } {
  switch (item.reason) {
    case 'already_used':
      return {
        text: item.used_in ? `Ya usado en ${item.used_in.label}` : 'Ya usado',
        classes: 'bg-amber-100 text-amber-800',
      };
    case 'no_bank_notice':
      return { text: 'Nunca llegó', classes: 'bg-blue-100 text-blue-800' };
    case 'amount_mismatch':
      return {
        text: item.notice_amount != null ? `El banco dice ${money(item.notice_amount)}` : 'Valor distinto',
        classes: 'bg-red-100 text-red-800',
      };
    case 'edit_signals':
      return { text: 'Señales de edición', classes: 'bg-gray-100 text-gray-700' };
    default:
      return { text: item.reason ? REASON_LABELS[item.reason] : 'Frenado', classes: 'bg-gray-100 text-gray-700' };
  }
}

const COMPARED: Record<PaymentInsights['confirmed']['compared_to'], string> = {
  previous_day: 'el día anterior',
  previous_month: 'el mes anterior',
  previous_period: 'el periodo anterior',
};

/** «18 % más que el mes anterior»; vacío si no hay con qué comparar. */
export function growthLabel(confirmed: PaymentInsights['confirmed']): string {
  if (confirmed.growth_pct === null) return '';
  const value = Math.round(Math.abs(confirmed.growth_pct));
  if (value === 0) return `Igual que ${COMPARED[confirmed.compared_to]}`;
  return `${value.toLocaleString('es-CO')} % ${confirmed.growth_pct > 0 ? 'más' : 'menos'} que ${COMPARED[confirmed.compared_to]}`;
}

/** «1 p. m.» para una hora de 0 a 23. */
export function hourLabel(hour: number): string {
  return `${hour % 12 === 0 ? 12 : hour % 12} ${hour < 12 ? 'a. m.' : 'p. m.'}`;
}

export function countLabel(count: number, one: string, many: string): string {
  return `${count.toLocaleString('es-CO')} ${count === 1 ? one : many}`;
}
