import type { Prisma } from '@prisma/client';
import { activeStopWhere } from '../../dispatch-routes/utils/active-stop';
import { looksLikeAnnexedReplacement } from './return-replacement.util';

/**
 * Regla única de «línea despachable pendiente»: con producto, no cancelada y con
 * unidades sin remisión. La usan la creación (`createFromOrder` sin líneas explícitas) y las
 * vistas previas que la anticipan, así que lo previsto es lo que se crea.
 */
export interface DispatchableOrderLine {
  id: number;
  /** `null` = ítem libre: no cabe en una remisión. Quien use la regla debe leerlo. */
  product_id: number | null;
  quantity: unknown;
  /** Lo reembolsado ya no se le debe al cliente. Quien use la regla debe leerlo. */
  refunded_qty: unknown;
  /** Una línea cancelada conserva su cantidad: lo cancelado no se entrega. */
  cancelled_at?: Date | string | null;
}

/** Unidades de la línea que el cliente conserva: sin lo reembolsado. */
export const keptUnits = (
  line: Pick<DispatchableOrderLine, 'quantity' | 'refunded_qty'>,
): number => Number(line.quantity ?? 0) - Number(line.refunded_qty ?? 0);

/** Lo que una línea de remisión sigue llevando: sin lo que ya volvió. */
const carriedUnits = (item: {
  dispatched_quantity: unknown;
  returned_quantity?: number;
}): number => Number(item.dispatched_quantity ?? 0) - (item.returned_quantity ?? 0);

/**
 * Unidades de cada línea de la orden que ya llevan sus remisiones vigentes. Para saber
 * lo pendiente, las remisiones pasan antes por `withReturnedUnits`.
 */
export function dispatchedUnitsByLine(
  notes: ReadonlyArray<{
    dispatch_note_items?: ReadonlyArray<{
      sales_order_item_id: number | null;
      dispatched_quantity: unknown;
      returned_quantity?: number;
    }> | null;
  }>,
): Map<number, number> {
  const units = new Map<number, number>();
  for (const note of notes) {
    for (const item of note.dispatch_note_items ?? []) {
      if (item.sales_order_item_id == null) continue;
      units.set(
        item.sales_order_item_id,
        (units.get(item.sales_order_item_id) ?? 0) + carriedUnits(item),
      );
    }
  }
  return units;
}

export function pendingOrderLines<T extends DispatchableOrderLine>(
  lines: ReadonlyArray<T>,
  dispatched: ReadonlyMap<number, number>,
): Array<T & { pending: number }> {
  return lines
    .filter((line) => !line.cancelled_at && line.product_id !== null)
    .map((line) => ({
      ...line,
      pending: keptUnits(line) - (dispatched.get(line.id) ?? 0),
    }))
    .filter((line) => line.pending > 0);
}

/** Lo que `linesLeftToDispatch` lee de cada línea de la orden. */
export const LEFT_TO_DISPATCH_LINE_SELECT = {
  id: true,
  product_id: true,
  product_variant_id: true,
  quantity: true,
  refunded_qty: true,
  cancelled_at: true,
  delivered_at: true,
} satisfies Prisma.order_itemsSelect;

/** Lo que `linesLeftToDispatch` lee de cada remisión vigente. */
export const LEFT_TO_DISPATCH_NOTE_SELECT = {
  id: true,
  status: true,
  direction: true,
  dispatch_note_items: {
    select: {
      sales_order_item_id: true,
      product_id: true,
      product_variant_id: true,
      dispatched_quantity: true,
    },
  },
} satisfies Prisma.dispatch_notesSelect;

/**
 * Líneas de la orden que todavía no salen: con unidades vigentes que ninguna
 * remisión confirmada lleva (un borrador no ha sacado nada). Mientras quede
 * alguna, la orden no está enviada ni entregada y admite otra remisión.
 *
 * Una unidad remitida sin vínculo se atribuye por producto y variante. No
 * cuentan las líneas sin producto, que no caben en una remisión, ni lo que se
 * entregó a mano fuera de un domicilio: a domicilio, «entregado» en cocina es
 * al mensajero, no al cliente.
 */
export function linesLeftToDispatch<T extends LeftToDispatchLine>(
  lines: ReadonlyArray<T> | null | undefined,
  notes: ReadonlyArray<LeftToDispatchNote>,
  delivery_type: string | null | undefined,
): T[] {
  return unitsWithoutNote(
    lines,
    notes.filter((note) => note.status !== 'draft'),
    delivery_type,
  ).map(({ line }) => line);
}

interface LeftToDispatchLine {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  quantity: unknown;
  refunded_qty: unknown;
  cancelled_at?: Date | string | null;
  delivered_at?: Date | string | null;
}

interface LeftToDispatchNote {
  status: string;
  direction?: string | null;
  dispatch_note_items?: ReadonlyArray<{
    sales_order_item_id: number | null;
    product_id: number;
    product_variant_id: number | null;
    dispatched_quantity: unknown;
  }> | null;
}

/** La misma cuenta con las unidades, y con los borradores como ya remitidos. */
export function unitsWithoutNote<T extends LeftToDispatchLine>(
  lines: ReadonlyArray<T> | null | undefined,
  notes: ReadonlyArray<LeftToDispatchNote>,
  delivery_type: string | null | undefined,
): Array<{ line: T; units: number }> {
  const sentNotes = notes.filter(
    (note) => note.status !== 'voided' && note.direction !== 'inbound',
  );
  const linked = dispatchedUnitsByLine(sentNotes);
  const productKey = (row: {
    product_id: number | null;
    product_variant_id: number | null;
  }) => `${row.product_id}:${row.product_variant_id ?? ''}`;
  const unlinked = new Map<string, number>();
  for (const item of sentNotes.flatMap((n) => n.dispatch_note_items ?? [])) {
    if (item.sales_order_item_id != null) continue;
    const key = productKey(item);
    unlinked.set(
      key,
      (unlinked.get(key) ?? 0) + Number(item.dispatched_quantity ?? 0),
    );
  }

  return (lines ?? []).flatMap((line) => {
    if (line.cancelled_at || line.product_id == null) return [];
    let sent = linked.get(line.id) ?? 0;
    const need = keptUnits(line);
    const key = productKey(line);
    const taken = Math.min(
      Math.max(0, need - sent),
      unlinked.get(key) ?? 0,
    );
    if (taken > 0) {
      sent += taken;
      unlinked.set(key, unlinked.get(key)! - taken);
    }
    if (sent === 0 && line.delivered_at && delivery_type !== 'home_delivery') {
      return [];
    }
    // Sumar decimales deja residuos (0,3 − 0,1 − 0,2): eso no es una unidad pendiente.
    return need - sent > 1e-6 ? [{ line, units: need - sent }] : [];
  });
}

export function pendingUnits(
  lines: ReadonlyArray<{ pending: number }>,
): number {
  return lines.reduce((sum, line) => sum + line.pending, 0);
}

/** La orden tiene líneas y todas están canceladas. */
export function isEveryLineCancelled(
  lines: ReadonlyArray<Pick<DispatchableOrderLine, 'cancelled_at'>>,
): boolean {
  return lines.length > 0 && lines.every((line) => !!line.cancelled_at);
}

export const EVERY_LINE_CANCELLED_MESSAGE =
  'Todos sus productos están cancelados: no hay nada que despachar';

// ─── Lo que sobra ─────────────────────────────────────────────────────

/** Parada que todavía ocupa la remisión, en una ruta que sigue abierta. */
export const openRouteStopWhere = () =>
  ({
    ...activeStopWhere(),
    route: { status: { notIn: ['closed', 'voided'] } },
  }) satisfies Prisma.dispatch_route_stopsWhereInput;

/** Lo que `compareNotesWithOrder` lee de cada remisión, además de sus paradas. */
export const NOTE_LOAD_SELECT = {
  id: true,
  dispatch_number: true,
  status: true,
  direction: true,
  subtype: true,
  reason: true,
  related_dispatch_id: true,
  dispatch_note_items: {
    select: {
      sales_order_item_id: true,
      product_id: true,
      product_variant_id: true,
      dispatched_quantity: true,
      product: { select: { name: true } },
    },
  },
} satisfies Prisma.dispatch_notesSelect;

export interface ComparableOrderLine extends DispatchableOrderLine {
  product_id: number | null;
  product_variant_id: number | null;
}

export interface OrderNoteLoad {
  id: number;
  dispatch_number: string;
  status: string;
  direction?: string | null;
  subtype?: string | null;
  reason?: string | null;
  related_dispatch_id?: number | null;
  dispatch_note_items: ReadonlyArray<{
    sales_order_item_id: number | null;
    product_id: number;
    product_variant_id: number | null;
    dispatched_quantity: unknown;
    /** Lo que ya volvió (`withReturnedUnits`). */
    returned_quantity?: number;
    product?: { name: string } | null;
  }>;
  /** Solo las de `openRouteStopWhere`: vacío = remisión suelta. */
  dispatch_route_stops: ReadonlyArray<unknown>;
}

export interface OrderNotesComparison<T> {
  /** Lo que falta: líneas vivas con unidades sin remisión. */
  pending: Array<T & { pending: number }>;
  /** Lo que sobra en remisiones sin ruta, y qué hacer. Frena la orden. */
  looseExcess: string | null;
  /** Lo que sobra en remisiones que ya van en una ruta. Solo se avisa. */
  routedExcess: string | null;
}

export const NOTE_EXCESS_CODE = 'ORD_BULK_NOTE_EXCESS';

const EPSILON = 1e-6;
const OPEN_NOTE_STATUSES = ['draft', 'confirmed'];
const toUnits = (value: unknown): number => Number(value ?? 0);
const formatUnits = (value: number): string => String(+value.toFixed(3));

/** Producto que comparten varias remisiones, con lo que admite la orden. */
interface CarriedProduct {
  name: string;
  /** Unidades vivas de la orden que puede cubrir. */
  room: number;
  /** Por qué no admite ninguna, si la línea ya no está viva. */
  gone: string | null;
  byNote: Map<OrderNoteLoad, number>;
}

/** Remisiones de `notes` que no caben en `room`, y si sobran solo por sumarse. */
function overloaded(
  product: CarriedProduct,
  notes: ReadonlyArray<OrderNoteLoad>,
  room: number,
): { alone: OrderNoteLoad[]; together: OrderNoteLoad[] } {
  const carried = notes.filter((note) => product.byNote.has(note));
  const alone = carried.filter(
    (note) => product.byNote.get(note)! > room + EPSILON,
  );
  const rest = carried.filter((note) => !alone.includes(note));
  const sum = rest.reduce((total, note) => total + product.byNote.get(note)!, 0);
  return { alone, together: sum > room + EPSILON ? rest : [] };
}

const names = (notes: ReadonlyArray<OrderNoteLoad>): string =>
  notes
    .map((note) => note.dispatch_number)
    .join(', ')
    .replace(/, (?=[^,]*$)/, ' y ');

function describeExcess(
  product: CarriedProduct,
  room: number,
  { alone, together }: ReturnType<typeof overloaded>,
): string[] {
  const facts = alone.map((note) => {
    const lead = `Su remisión ${note.dispatch_number} lleva`;
    if (product.gone) return `${lead} «${product.name}», ${product.gone}`;
    return room <= EPSILON
      ? `${lead} «${product.name}», que ya va completo en otra remisión`
      : `${lead} ${formatUnits(product.byNote.get(note)!)} de «${product.name}» y la orden solo necesita ${formatUnits(room)}`;
  });
  if (together.length) {
    const sum = together.reduce(
      (total, note) => total + product.byNote.get(note)!,
      0,
    );
    facts.push(
      `Sus remisiones ${names(together)} suman ${formatUnits(sum)} de «${product.name}» y la orden solo necesita ${formatUnits(room)}`,
    );
  }
  return facts;
}

/**
 * Lo que llevan las remisiones, agrupado por la línea de la orden que cubren.
 *
 * Una línea de remisión sin vínculo (agregada a mano o de una remisión antigua)
 * se compara por producto y variante contra todas las líneas de ese producto.
 * Si la orden nunca lo tuvo, alguien la agregó a propósito y no se juzga.
 */
function carriedProducts(
  lines: ReadonlyArray<ComparableOrderLine>,
  notes: ReadonlyArray<OrderNoteLoad>,
): CarriedProduct[] {
  type Product = Pick<ComparableOrderLine, 'product_id' | 'product_variant_id'>;
  const productKey = (row: Product) =>
    `${row.product_id}:${row.product_variant_id ?? ''}`;
  const byId = new Map(lines.map((line) => [line.id, line] as const));
  const byProduct = new Map<string, ComparableOrderLine[]>();
  for (const line of lines) {
    if (line.product_id == null) continue;
    const key = productKey(line);
    byProduct.set(key, [...(byProduct.get(key) ?? []), line]);
  }

  const carried = notes.flatMap((note) =>
    note.dispatch_note_items
      .map((item) => ({
        note,
        item,
        quantity: carriedUnits(item),
        line:
          item.sales_order_item_id == null
            ? undefined
            : byId.get(item.sales_order_item_id),
      }))
      .filter((row) => row.quantity > 0),
  );
  /** Productos con alguna unidad sin vínculo: se comparan completos. */
  const wholeProduct = new Set(
    carried.filter((row) => !row.line).map((row) => productKey(row.item)),
  );

  const groups = new Map<string, CarriedProduct>();
  for (const { note, item, quantity, line } of carried) {
    const product = productKey(line ?? item);
    const own = line && !wholeProduct.has(product) ? line : undefined;
    const covered = own ? [own] : (byProduct.get(product) ?? []);
    // Con vínculo a una línea que ya no existe sí sobra: era de la orden.
    if (!covered.length && item.sales_order_item_id == null) continue;

    const key = own ? `line:${own.id}` : `product:${product}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        name: item.product?.name || 'un producto',
        room: covered.reduce(
          (sum, row) => sum + (row.cancelled_at ? 0 : toUnits(row.quantity)),
          0,
        ),
        gone: !covered.length
          ? 'que ya no está en la orden'
          : covered.every((row) => row.cancelled_at)
            ? 'que se canceló en la orden'
            : null,
        byNote: new Map(),
      };
      groups.set(key, group);
    }
    group.byNote.set(note, (group.byNote.get(note) ?? 0) + quantity);
  }
  return [...groups.values()];
}

/**
 * Clasificador único de las remisiones de una orden frente a sus líneas vivas,
 * en las dos direcciones: lo que falta por remitir y lo que sobra en lo ya
 * remitido. Lo usan la vista previa y el guardado de la edición masiva.
 *
 * Suma TODAS las remisiones vigentes: dos correctas por separado pueden pasarse
 * juntas. No cuentan las anuladas, las devoluciones ni las reposiciones sin
 * cobro. Lo ya entregado y lo que va en ruta ocupa cupo primero: la que se
 * puede anular es la suelta. No modifica ninguna remisión.
 */
export function compareNotesWithOrder<T extends ComparableOrderLine>(
  lines: ReadonlyArray<T>,
  notes: ReadonlyArray<OrderNoteLoad>,
): OrderNotesComparison<T> {
  const valid = notes.filter((note) => note.status !== 'voided');
  const outgoing = valid.filter(
    (note) =>
      note.direction !== 'inbound' && !looksLikeAnnexedReplacement(note),
  );
  const isOpen = (note: OrderNoteLoad) =>
    OPEN_NOTE_STATUSES.includes(note.status);
  const closed = outgoing.filter((note) => !isOpen(note));
  const routed = outgoing.filter(
    (note) => isOpen(note) && note.dispatch_route_stops.length > 0,
  );
  const loose = outgoing.filter(
    (note) => isOpen(note) && note.dispatch_route_stops.length === 0,
  );

  const looseFacts: string[] = [];
  const routedFacts: string[] = [];
  /** Las que hay que anular sí o sí. */
  const toVoid = new Set<OrderNoteLoad>();
  /** Las que solo sobran sumadas: la persona elige cuál. */
  const toChoose = new Set<OrderNoteLoad>();
  for (const product of carriedProducts(lines, outgoing)) {
    const sumOf = (group: ReadonlyArray<OrderNoteLoad>) =>
      group.reduce((sum, note) => sum + (product.byNote.get(note) ?? 0), 0);
    const routedRoom = Math.max(0, product.room - sumOf(closed));
    const looseRoom = Math.max(0, routedRoom - sumOf(routed));
    routedFacts.push(
      ...describeExcess(
        product,
        routedRoom,
        overloaded(product, routed, routedRoom),
      ),
    );
    const excess = overloaded(product, loose, looseRoom);
    looseFacts.push(...describeExcess(product, looseRoom, excess));
    excess.alone.forEach((note) => toVoid.add(note));
    excess.together.forEach((note) => toChoose.add(note));
  }

  const withMore = ([first, ...rest]: string[]) =>
    rest.length
      ? `${first} (y ${rest.length} ${rest.length === 1 ? 'caso más' : 'casos más'})`
      : first;

  let looseExcess: string | null = null;
  if (looseFacts.length) {
    const voided = names([...toVoid]);
    const kept = valid.filter((note) => !toVoid.has(note));
    let action: string;
    if ([...toChoose].some((note) => !toVoid.has(note))) {
      action = voided
        ? `Anula ${voided} y la otra que sobre, y repite la acción`
        : 'Anula la que sobra y repite la acción';
    } else if (loose.some((note) => !toVoid.has(note))) {
      action = `Anula ${voided} y repite la acción`;
    } else if (!pendingOrderLines(lines, dispatchedUnitsByLine(kept)).length) {
      action = `Anula ${voided}: lo que sigue en la orden no necesita otra remisión`;
    } else if (routed.length) {
      action = `Anula ${voided} y repite la acción`;
    } else {
      action = `Anula ${voided} y repite la acción: la nueva sale solo con lo que sigue en la orden`;
    }
    looseExcess = `${withMore(looseFacts)}. ${action}`;
  }

  return {
    pending: pendingOrderLines(lines, dispatchedUnitsByLine(valid)),
    looseExcess,
    routedExcess: routedFacts.length
      ? `${withMore(routedFacts)}. Ya va en ruta: revísala antes de que se entregue`
      : null,
  };
}

/** La orden solo lleva ítems libres (sin contar lo cancelado): no hay qué remitir. */
export const FREE_ITEMS_ONLY_MESSAGE = 'Solo tiene ítems libres, que no van en una remisión';
export function hasOnlyFreeItems(
  lines: ReadonlyArray<{ product_id: number | null; cancelled_at?: Date | string | null }>,
): boolean {
  const live = lines.filter((line) => !line.cancelled_at);
  return live.length > 0 && live.every((line) => line.product_id === null);
}
