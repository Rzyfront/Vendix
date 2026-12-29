import { shortDate } from '../../../../../../shared/components/ai-usage/ai-usage.util';
import type {
  AiUsageDay,
  AiUsageItem,
  AiUsageKind,
  AiUsageRate,
} from '../../services/ai-usage-detail.service';

export interface AiUsageRow {
  kind: AiUsageKind;
  label: string;
  quantity: string;
  hint: string;
  percent: number;
  percentLabel: string;
}

const ORDER: AiUsageKind[] = ['chat', 'storefront', 'image', 'voice', 'document', 'other'];

const LABELS: Record<AiUsageKind, string> = {
  chat: 'Chat de Vex',
  storefront: 'Clientes en la tienda',
  image: 'Imágenes',
  voice: 'Voz',
  document: 'Leer documentos',
  other: 'Búsquedas y clasificación',
};

const count = (value: number, one: string, many: string): string =>
  `${value.toLocaleString('es-CO', { maximumFractionDigits: 1 })} ${value === 1 ? one : many}`;

function quantityLabel(item: AiUsageItem): string {
  switch (item.kind) {
    case 'image':
      return count(item.quantity, 'creada', 'creadas');
    case 'voice':
      return item.quantity > 0 && item.quantity < 1
        ? 'menos de 1 minuto'
        : count(Math.round(item.quantity), 'minuto', 'minutos');
    case 'document':
      return count(item.quantity, 'archivo', 'archivos');
    case 'other':
      return 'incluidas';
    default:
      return count(item.quantity, 'mensaje', 'mensajes');
  }
}

/** «1 mensaje y medio», «unos 2 mensajes»: the price of one unit, in messages. */
export function messagesWorth(approx: number): string {
  const halves = Math.round(approx * 2);
  if (halves <= 0) return 'mucho menos que un mensaje';
  if (halves === 1) return 'medio mensaje';
  if (halves === 2) return '1 mensaje';
  if (halves === 3) return '1 mensaje y medio';
  return halves % 2 === 0
    ? `unos ${halves / 2} mensajes`
    : `unos ${(halves - 1) / 2} mensajes y medio`;
}

function hintLabel(kind: AiUsageKind, rates: AiUsageRate[]): string {
  const rate = rates.find((r) => r.kind === kind);
  switch (kind) {
    case 'chat':
      return 'según lo que lea y haga';
    case 'storefront':
      return 'lo que te preguntan en línea';
    case 'image':
      return rate ? `cada una, ${messagesWorth(rate.approx_messages)}` : '';
    case 'voice':
      return rate ? `cada minuto, ${messagesWorth(rate.approx_messages)}` : '';
    case 'document':
      return 'según las páginas';
    case 'other':
      return 'casi no gastan';
  }
}

/** Only for something that was used: the server rounds, so 0 means «a little». */
export function percentLabel(percent: number): string {
  return percent < 1 ? 'menos de 1 %' : `${Math.round(percent)} %`;
}

/** What the month went on, in a fixed order and without what was not used. */
export function usageRows(items: AiUsageItem[], rates: AiUsageRate[]): AiUsageRow[] {
  return ORDER.flatMap((kind) => {
    const item = items.find((i) => i.kind === kind);
    if (!item || (item.quantity <= 0 && item.tokens <= 0)) return [];
    return [
      {
        kind,
        label: LABELS[kind],
        quantity: quantityLabel(item),
        hint: hintLabel(kind, rates),
        percent: item.percent,
        percentLabel: percentLabel(item.percent),
      },
    ];
  });
}

export interface AiUsageBar {
  date: string;
  day: string;
  height: number;
  /** «26 dic. · 17 mensajes» */
  text: string;
  showDay: boolean;
}

/** One bar per day; with many days only some carry their number. */
export function dayBars(days: AiUsageDay[]): AiUsageBar[] {
  const max = Math.max(...days.map((d) => d.tokens), 0);
  const step = Math.ceil(days.length / 12);
  return days.map((d, index) => {
    // The date is already the store's: parsing it as UTC would move it a day.
    const [year, month, day] = d.date.slice(0, 10).split('-').map(Number);
    return {
      date: d.date,
      day: String(day),
      height: max > 0 && d.tokens > 0 ? Math.max(4, (d.tokens / max) * 100) : 0,
      text: `${shortDate(new Date(year, month - 1, day))} · ${count(d.messages, 'mensaje', 'mensajes')}`,
      showDay: (days.length - 1 - index) % step === 0,
    };
  });
}

/** The cheapest top-up on sale; one size or several, whatever the server sells. */
export function lowestTopupPrice(summary: unknown): number | null {
  const { offers, offer } = (summary ?? {}) as { offers?: { price: number }[]; offer?: { price: number } };
  const prices = (offers ?? (offer ? [offer] : []))
    .map((o) => Number(o.price))
    .filter((price) => price > 0);
  return prices.length ? Math.min(...prices) : null;
}
