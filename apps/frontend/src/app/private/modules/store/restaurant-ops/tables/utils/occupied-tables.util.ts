import { searchTokens, normalizeText } from '../../../../../../shared/utils/highlight-parts';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { formatClockDuration } from '../../../reservations/components/service-stations/station-clock.util';
import { Table, TableAccountMoney, TableSessionSummary } from '../interfaces';

/**
 * QUI-1326 — mesas con cuenta abierta. Fuente única del estado, los colores, los
 * textos y el tiempo para «Ocupadas» y para la mesa del plano (QUI-1388).
 */

export type OccupiedStatus =
  | 'ordering'
  | 'in_kitchen'
  | 'to_deliver'
  | 'to_charge'
  | 'partial'
  | 'paid'
  | 'credit';

export interface OccupiedStatusMeta {
  label: string;
  variant: BadgeVariant;
  /** Punto de color del filtro y del chip. */
  dot: string;
  /** Borde de la tarjeta, como los estados de las estaciones. */
  border: string;
  /** Color e ícono de la mesa del plano; los colores están en su hoja de estilos. */
  tone: FloorTone;
  icon: IconName;
  /** Texto para la mesa del plano, si el completo no cabe. */
  shortLabel?: string;
}

/** Familias de color de la mesa del plano. */
export type FloorTone =
  | 'available'
  | 'occupied'
  | 'reserved'
  | 'cleaning'
  | 'deliver'
  | 'charge'
  | 'paid'
  | 'credit';

export const OCCUPIED_STATUS_META: Record<OccupiedStatus, OccupiedStatusMeta> = {
  ordering: { label: 'Pidiendo', variant: 'primary', dot: 'bg-primary', border: 'border-primary/25 hover:border-primary', tone: 'occupied', icon: 'pen-line' },
  in_kitchen: { label: 'En cocina', variant: 'warning', dot: 'bg-warning', border: 'border-warning/25 hover:border-warning', tone: 'occupied', icon: 'chef-hat' },
  to_deliver: { label: 'Por entregar', variant: 'service', dot: 'bg-purple-500', border: 'border-purple-500/25 hover:border-purple-500', tone: 'deliver', icon: 'bell' },
  to_charge: { label: 'Lista para cobrar', variant: 'success', dot: 'bg-success', border: 'border-success/25 hover:border-success', tone: 'charge', icon: 'credit-card', shortLabel: 'Para cobrar' },
  partial: { label: 'Pago parcial', variant: 'warning', dot: 'bg-warning', border: 'border-warning/25 hover:border-warning', tone: 'charge', icon: 'clock' },
  paid: { label: 'Pagada', variant: 'neutral', dot: 'bg-text-secondary', border: 'border-border hover:border-primary', tone: 'paid', icon: 'check' },
  credit: { label: 'A crédito', variant: 'neutral', dot: 'bg-text-secondary', border: 'border-border hover:border-primary', tone: 'credit', icon: 'file-text' },
};

const STATUS_ORDER = Object.keys(OCCUPIED_STATUS_META) as OccupiedStatus[];

export interface OccupiedTableCard {
  table: Table;
  sessionId: number;
  name: string;
  zone: string | null;
  waiter: string | null;
  customer: string | null;
  guestCount: number | null;
  /** Apertura de la cuenta (ms); `null` si la fecha no es válida. */
  openedAt: number | null;
  /** `null` cuando el servidor no envía el resumen de la cuenta. */
  itemCount: number | null;
  /** Platos pedidos que aún no se envían a cocina. */
  toFire: number;
  inKitchen: number;
  toDeliver: number;
  /** `null` = el usuario no puede ver montos (cocina). */
  money: TableAccountMoney | null;
  status: OccupiedStatus;
  /** Texto buscable, sin tildes ni mayúsculas. */
  haystack: string;
}

/** Sección de la cuadrícula: una zona con sus mesas visibles. */
export interface OccupiedZoneGroup {
  zone: string | null;
  label: string;
  cards: OccupiedTableCard[];
  /** Cuántas mesas hay en cada estado presente en la zona. */
  statuses: Array<{ id: OccupiedStatus; count: number }>;
}

export interface OccupiedStatusFilter {
  id: OccupiedStatus | 'all';
  label: string;
  /** «Todas» no lleva punto. */
  dot: string | null;
  count: number;
}

/**
 * QUI-1362 — `paid_at` puede ser de un cobro ya anulado: si la cuenta debe algo
 * y no tiene pagos vigentes, no está pagada. Una cuenta de $0 nunca tiene fila
 * de pago y cocina no recibe montos: ahí manda la marca.
 */
function isPaidByMark(session: TableSessionSummary): boolean {
  const money = session.account?.money;
  return !!session.paid_at && !(money && Number(money.grand_total) > 0);
}

/**
 * El dinero recibido manda sobre la cocina; después, lo que falta para servir.
 * Sin productos, o con platos sin enviar, la mesa sigue «Pidiendo».
 * `paidLive`: llegó el aviso de cuenta pagada y el plano aún no se relee.
 */
export function occupiedStatusOf(
  session: TableSessionSummary,
  paidLive = false,
): OccupiedStatus {
  const account = session.account;
  const payment = account?.money?.payment_state;
  // Va antes del aviso: si a una cuenta pagada le agregan productos, hay saldo.
  if (payment && payment !== 'unpaid') return payment;
  if (paidLive || isPaidByMark(session)) return 'paid';
  if (!account || account.item_count === 0) return 'ordering';
  if (account.in_kitchen_count > 0) return 'in_kitchen';
  if (account.to_fire_count > 0) return 'ordering';
  if (account.to_deliver_count > 0) return 'to_deliver';
  return 'to_charge';
}

const NO_PAID_SESSIONS: ReadonlySet<number> = new Set();

/** La cuenta abierta de una mesa; `null` si no tiene. */
export function occupiedCardOf(
  table: Table,
  paidSessionIds: ReadonlySet<number> = NO_PAID_SESSIONS,
): OccupiedTableCard | null {
  const session = table.active_session;
  if (!session || session.closed_at) return null;
  const waiter =
    [session.waiter?.first_name, session.waiter?.last_name]
      .filter(Boolean)
      .join(' ')
      .trim() || null;
  const customer = session.customer_label?.trim() || null;
  const openedAt = new Date(session.opened_at).getTime();
  const status = occupiedStatusOf(session, paidSessionIds.has(session.id));
  const money = session.account?.money ?? null;
  return {
    table,
    sessionId: session.id,
    name: table.name,
    zone: table.zone?.trim() || null,
    waiter,
    customer,
    guestCount: session.guest_count,
    openedAt: Number.isNaN(openedAt) ? null : openedAt,
    itemCount: session.account?.item_count ?? null,
    toFire: session.account?.to_fire_count ?? 0,
    inKitchen: session.account?.in_kitchen_count ?? 0,
    toDeliver: session.account?.to_deliver_count ?? 0,
    // Recién cobrada: el saldo ya es cero aunque el plano no se haya releído.
    money: money && status === 'paid' ? { ...money, balance_due: 0 } : money,
    status,
    haystack: normalizeText([table.name, table.zone, waiter, customer].filter(Boolean).join(' ')),
  };
}

/** Solo mesas con cuenta abierta, en el orden del plano (zona y nombre). */
export function buildOccupiedCards(
  tables: readonly Table[],
  paidSessionIds?: ReadonlySet<number>,
): OccupiedTableCard[] {
  return tables
    .map((table) => occupiedCardOf(table, paidSessionIds))
    .filter((card): card is OccupiedTableCard => card !== null);
}

/** Cuánto lleva abierta la cuenta, como «01:23:45». */
export function occupiedElapsed(openedAt: number, now: number): string {
  return formatClockDuration(now - openedAt);
}

/** El mismo tiempo en corto para la mesa del plano: «12 min», «1 h 05». */
export function occupiedElapsedShort(openedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - openedAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * Cómo va la mesa y lo que falta atender, para el plano: «Pidiendo · 2 sin
 * enviar», «3 listos por entregar». En dos partes, para poder usar dos líneas.
 */
export function occupiedHeadlineOf(card: OccupiedTableCard): { lead: string; sep: string; rest: string } {
  const { label, shortLabel } = OCCUPIED_STATUS_META[card.status];
  const ready = card.toDeliver === 1 ? '1 listo' : `${card.toDeliver} listos`;
  if (card.status === 'to_deliver') return { lead: ready, sep: ' ', rest: 'por entregar' };
  const rest = card.toDeliver > 0 ? ready : card.toFire > 0 ? `${card.toFire} sin enviar` : '';
  return { lead: shortLabel ?? label, sep: rest && ' · ', rest };
}

/** Todas las palabras deben aparecer en mesa, zona, mesero, cliente o alias. */
export function searchOccupiedCards<T extends Pick<OccupiedTableCard, 'haystack'>>(
  cards: readonly T[],
  term: string,
): T[] {
  const tokens = searchTokens(term);
  return cards.filter((card) => tokens.every((token) => card.haystack.includes(token)));
}

/** Una sección por zona, en el orden del plano; «Sin zona» va al final. */
export function groupOccupiedCardsByZone(
  cards: readonly OccupiedTableCard[],
): OccupiedZoneGroup[] {
  const groups = new Map<string | null, OccupiedTableCard[]>();
  for (const card of cards) {
    const group = groups.get(card.zone);
    if (group) group.push(card);
    else groups.set(card.zone, [card]);
  }
  return [...groups]
    .map(([zone, zoneCards]) => ({
      zone,
      label: zone ?? 'Sin zona',
      cards: zoneCards,
      statuses: STATUS_ORDER.map((id) => ({
        id,
        count: zoneCards.filter((card) => card.status === id).length,
      })).filter((status) => status.count > 0),
    }))
    .sort((a, b) => Number(a.zone === null) - Number(b.zone === null));
}

/** «Todas (N)» y un filtro por cada estado presente (o el que esté elegido). */
export function occupiedStatusFilters(
  cards: readonly OccupiedTableCard[],
  selected: OccupiedStatus | 'all',
): OccupiedStatusFilter[] {
  return [
    { id: 'all', label: 'Todas', dot: null, count: cards.length },
    ...STATUS_ORDER.map((id) => ({
      id,
      label: OCCUPIED_STATUS_META[id].label,
      dot: OCCUPIED_STATUS_META[id].dot,
      count: cards.filter((card) => card.status === id).length,
    })).filter((option) => option.count > 0 || option.id === selected),
  ];
}
