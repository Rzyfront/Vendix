import { normalizeText } from '../../../../../shared/utils/highlight-parts';
import type { Table, TableStatus } from '../../restaurant-ops/tables/interfaces';
import { nextBookingOf } from '../../restaurant-ops/tables/utils/next-booking.util';
import { occupiedElapsedShort } from '../../restaurant-ops/tables/utils/occupied-tables.util';
import { type FloorSearchItem, searchFloorTables } from '../../restaurant-ops/tables/utils/table-search.util';
import { TablesService } from '../../restaurant-ops/tables/services/tables.service';

/** QUI-1434 — qué muestra «Elegir mesa» y en qué orden. Funciones puras. */

export interface PickerTable {
  table: Table;
  id: number;
  /** «Mesa 7», también si la mesa se llama solo «7». */
  title: string;
  status: TableStatus;
  /** «Ocupada ·» y «35 min», para poder usar dos líneas. */
  lead: string;
  detail: string | null;
  zone: string | null;
  seats: string | null;
  selectable: boolean;
  /** «Mesa 7 · Salón · 4 puestos» */
  summary: string;
  ariaLabel: string;
  search: FloorSearchItem;
}

export interface PickerGroups {
  available: PickerTable[];
  cleaning: PickerTable[];
  unavailable: PickerTable[];
}

export interface PickerZone {
  /** `null` = mesas sin zona. */
  zone: string | null;
  label: string;
  available: number;
}

/** El estado que manda: una cuenta abierta pone la mesa «ocupada». */
export function pickerStatusOf(table: Table): TableStatus {
  return table.effective_status || table.status;
}

/** Disponibles y en limpieza sí; ocupadas y reservadas no. */
export function isPickable(table: Table): boolean {
  const status = pickerStatusOf(table);
  return status !== 'occupied' && status !== 'reserved';
}

/** «35 min» que lleva ocupada, o la hora de la reserva; `null` si no se sabe. */
function reasonOf(table: Table, status: TableStatus, now: number, storeClock: string): string | null {
  if (status === 'occupied') {
    const openedAt = new Date(table.active_session?.opened_at ?? NaN).getTime();
    return Number.isNaN(openedAt) ? null : occupiedElapsedShort(openedAt, now);
  }
  if (status !== 'reserved') return null;
  const booking = nextBookingOf(table.pending_bookings, storeClock);
  return booking && [booking.day?.toLowerCase(), booking.time].filter(Boolean).join(' ');
}

/** `storeClock`: hora de la tienda (`YYYY-MM-DDTHH:mm`). Conserva el orden recibido. */
export function toPickerTables(tables: readonly Table[], now: number, storeClock: string): PickerTable[] {
  return tables.map((table) => {
    const status = pickerStatusOf(table);
    const name = table.name.trim();
    const title = /^\d+$/.test(name) ? `Mesa ${name}` : name;
    const zone = table.zone?.trim() || null;
    const seats = table.capacity ? `${table.capacity} ${table.capacity === 1 ? 'puesto' : 'puestos'}` : null;
    const detail = reasonOf(table, status, now, storeClock);
    const word = detail && status === 'reserved' ? 'Reserva' : TablesService.statusLabel(status);
    return {
      table,
      id: table.id,
      title,
      status,
      lead: detail && status === 'occupied' ? `${word} ·` : word,
      detail,
      zone,
      seats,
      selectable: isPickable(table),
      summary: [title, zone, seats].filter(Boolean).join(' · '),
      ariaLabel: [title, [word, detail].filter(Boolean).join(' '), zone, seats].filter(Boolean).join(', '),
      search: {
        id: table.id,
        name: title,
        tone: status,
        status: word,
        customer: null,
        waiter: null,
        due: null,
        haystack: normalizeText([title, zone].filter(Boolean).join(' ')),
      },
    };
  });
}

/** Zonas en el orden del plano, «Sin zona» al final, con sus disponibles. */
export function pickerZones(tables: readonly PickerTable[]): PickerZone[] {
  const zones = new Map<string | null, number>();
  for (const { zone, status } of tables) {
    zones.set(zone, (zones.get(zone) ?? 0) + (status === 'available' ? 1 : 0));
  }
  return [...zones]
    .map(([zone, available]) => ({ zone, label: zone ?? 'Sin zona', available }))
    .sort((a, b) => Number(a.zone === null) - Number(b.zone === null));
}

/** Con el buscador del plano: la mesa exacta queda de primera en su grupo. */
export function searchPickerTables(tables: readonly PickerTable[], term: string): PickerTable[] {
  if (!term.trim()) return [...tables];
  const byId = new Map(tables.map((item) => [item.id, item]));
  return searchFloorTables(tables.map((item) => item.search), term).hits.flatMap((hit) => byId.get(hit.id) ?? []);
}

/** Cada grupo conserva el orden recibido: el del plano, o el del buscador. */
export function groupPickerTables(tables: readonly PickerTable[]): PickerGroups {
  return {
    available: tables.filter((item) => item.status === 'available'),
    cleaning: tables.filter((item) => item.selectable && item.status !== 'available'),
    unavailable: tables.filter((item) => !item.selectable),
  };
}
