import { searchTokens, normalizeText } from '../../../../../../shared/utils/highlight-parts';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { Table, TableAccountMoney, TableSessionSummary } from '../interfaces';

/** QUI-1326 — «Ocupadas»: tarjetas de las mesas con cuenta abierta. */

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
}

export const OCCUPIED_STATUS_META: Record<OccupiedStatus, OccupiedStatusMeta> = {
  ordering: { label: 'Pidiendo', variant: 'primary', dot: 'bg-primary', border: 'border-primary/25 hover:border-primary' },
  in_kitchen: { label: 'En cocina', variant: 'warning', dot: 'bg-warning', border: 'border-warning/25 hover:border-warning' },
  to_deliver: { label: 'Por entregar', variant: 'service', dot: 'bg-purple-500', border: 'border-purple-500/25 hover:border-purple-500' },
  to_charge: { label: 'Lista para cobrar', variant: 'success', dot: 'bg-success', border: 'border-success/25 hover:border-success' },
  partial: { label: 'Pago parcial', variant: 'warning', dot: 'bg-warning', border: 'border-warning/25 hover:border-warning' },
  paid: { label: 'Pagada', variant: 'neutral', dot: 'bg-text-secondary', border: 'border-border hover:border-primary' },
  credit: { label: 'A crédito', variant: 'neutral', dot: 'bg-text-secondary', border: 'border-border hover:border-primary' },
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
 * El dinero recibido manda sobre la cocina; después, lo que falta para servir.
 * Sin productos, o con platos sin enviar, la mesa sigue «Pidiendo».
 */
export function occupiedStatusOf(session: TableSessionSummary): OccupiedStatus {
  const account = session.account;
  const payment = account?.money?.payment_state;
  if (payment && payment !== 'unpaid') return payment;
  if (!account?.money && session.paid_at) return 'paid';
  if (!account || account.item_count === 0) return 'ordering';
  if (account.in_kitchen_count > 0) return 'in_kitchen';
  if (account.to_fire_count > 0) return 'ordering';
  if (account.to_deliver_count > 0) return 'to_deliver';
  return 'to_charge';
}

/** Solo mesas con cuenta abierta, en el orden del plano (zona y nombre). */
export function buildOccupiedCards(tables: readonly Table[]): OccupiedTableCard[] {
  const cards: OccupiedTableCard[] = [];
  for (const table of tables) {
    const session = table.active_session;
    if (!session || session.closed_at) continue;
    const waiter =
      [session.waiter?.first_name, session.waiter?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim() || null;
    const customer = session.customer_label?.trim() || null;
    const openedAt = new Date(session.opened_at).getTime();
    cards.push({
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
      money: session.account?.money ?? null,
      status: occupiedStatusOf(session),
      haystack: normalizeText([table.name, table.zone, waiter, customer].filter(Boolean).join(' ')),
    });
  }
  return cards;
}

/** Todas las palabras deben aparecer en mesa, zona, mesero, cliente o alias. */
export function searchOccupiedCards(
  cards: readonly OccupiedTableCard[],
  term: string,
): OccupiedTableCard[] {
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
