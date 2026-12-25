import type { Table } from '../interfaces';
import { FLOOR_MAP_PARTIAL_MAX } from '../services/tables.service';

/** Lo que tocaron los avisos en vivo desde la última lectura del plano. */
interface TouchedFloor {
  all: boolean;
  tables: Set<number>;
  sessions: Set<number>;
  orders: Set<number>;
}

const TABLE_KEYS = ['table_id', 'source_table_id', 'target_table_id'] as const;
const SESSION_KEYS = [
  'session_id',
  'table_session_id',
  'source_session_id',
  'target_session_id',
] as const;
const ORDER_KEYS = ['order_id', 'source_order_id', 'target_order_id'] as const;

const empty = (): TouchedFloor => ({
  all: false,
  tables: new Set(),
  sessions: new Set(),
  orders: new Set(),
});

/**
 * QUI-1396 — junta los avisos en vivo y dice qué mesas releer, para no pedir el
 * plano completo por el cambio de una sola. Ante la duda, todo el plano.
 */
export class FloorChanges {
  private touched = empty();

  /** Anota un aviso. Sin nada que lo ubique, puede ser cualquier mesa. */
  add(data: unknown): void {
    const source = (data ?? {}) as Record<string, unknown>;
    const found =
      this.collect(source, TABLE_KEYS, this.touched.tables) +
      this.collect(source, SESSION_KEYS, this.touched.sessions) +
      this.collect(source, ORDER_KEYS, this.touched.orders);
    if (found === 0) this.addAll();
  }

  addAll(): void {
    this.touched.all = true;
  }

  /** Entrega lo pendiente y empieza de cero. */
  take(): TouchedFloor {
    const taken = this.touched;
    this.touched = empty();
    return taken;
  }

  /** La lectura falló o se canceló: lo que cubría sigue pendiente. */
  restore(taken: TouchedFloor): void {
    this.touched.all ||= taken.all;
    for (const key of ['tables', 'sessions', 'orders'] as const) {
      for (const id of taken[key]) this.touched[key].add(id);
    }
  }

  private collect(
    source: Record<string, unknown>,
    keys: readonly string[],
    into: Set<number>,
  ): number {
    let found = 0;
    for (const key of keys) {
      const value = source[key];
      const id = value == null || value === '' ? NaN : Number(value);
      if (!Number.isInteger(id)) continue;
      into.add(id);
      found += 1;
    }
    return found;
  }
}

/**
 * Mesas que hay que releer: `'all'` es el plano completo y `[]`, ninguna.
 *
 * Una orden que no está en el plano es una venta sin mesa (mostrador,
 * domicilio): no cambia nada. Con otra lectura en curso (`reading`) la mesa
 * podría estar llegando, así que ahí se lee todo.
 */
export function touchedTableIds(
  touched: TouchedFloor,
  tables: readonly Table[],
  reading = false,
): number[] | 'all' {
  const nothing =
    touched.tables.size + touched.sessions.size + touched.orders.size === 0;
  if (touched.all || nothing) return 'all';
  const known = new Set(tables.map((t) => t.id));
  const bySession = new Map<number, number>();
  const byOrder = new Map<number, number>();
  for (const t of tables) {
    if (!t.active_session) continue;
    bySession.set(t.active_session.id, t.id);
    byOrder.set(t.active_session.order_id, t.id);
  }
  const ids = new Set<number>();
  for (const id of touched.tables) {
    if (!known.has(id)) return 'all';
    ids.add(id);
  }
  for (const id of touched.sessions) {
    const table = bySession.get(id);
    // Cuenta que el plano aún no tiene: basta la mesa, si el aviso la nombró.
    if (table != null) ids.add(table);
    else if (touched.tables.size === 0) return 'all';
  }
  for (const id of touched.orders) {
    const table = byOrder.get(id);
    if (table != null) ids.add(table);
    else if (reading && touched.tables.size === 0) return 'all';
  }
  return ids.size > FLOOR_MAP_PARTIAL_MAX ? 'all' : [...ids];
}
