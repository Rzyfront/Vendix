/**
 * QUI-1452 — qué pasa con lo que falta de un traslado recibido incompleto.
 * Lógica pura, común a tienda y organización: tipos, quién puede hacer qué y
 * armado de los cuerpos que se envían. Sin Angular, para probarla sola.
 *
 * Por línea siempre se cumple: enviado = recibido + devuelto + perdido + pendiente.
 */

export type ShortageAction = 'resend' | 'in_transit' | 'returned' | 'lost';
export type LossBearer = 'sender' | 'receiver';

/** Conteos de la línea que agrega este flujo. */
export interface TransferShortageCounts {
  /** Volvió al inventario de origen porque nunca salió. */
  quantity_returned?: number | null;
  /** Pedido de nuevo y todavía sin reenviar. */
  quantity_resend_requested?: number | null;
  /** Reenviado en envíos de ajuste. */
  quantity_resent?: number | null;
  /** Perdido que el origen ya repuso: no deja el traslado incompleto. */
  quantity_replaced?: number | null;
  /** Perdido que llegó después (ya cuenta como recibido). */
  quantity_recovered?: number | null;
  /** Producto con serial: los que pueden señalarse como faltantes. */
  serial_options?: string[] | null;
}

export type TransferEventType =
  | 'received'
  | 'resend_requested'
  | 'resent'
  | 'returned'
  | 'lost'
  | 'recovered';

export interface TransferEvent {
  id: number;
  stock_transfer_item_id: number | null;
  event_type: TransferEventType;
  quantity: number;
  loss_bearer?: LossBearer | null;
  reason?: string | null;
  serial_numbers?: string[] | null;
  quantity_recovered?: number | null;
  /** En una llegada: la pérdida que corrige. */
  recovers_event_id?: number | null;
  created_at: string;
  created_by?: { first_name: string; last_name: string } | null;
  dispatch_note?: { id: number; dispatch_number: string } | null;
}

export interface TransferSideRef {
  name?: string | null;
  store_id?: number | null;
}

/** Lo que este flujo lee de un traslado de tienda o de organización. */
export interface TransferShortageView {
  status: string;
  is_external_destination?: boolean | null;
  movement_mode?: string | null;
  dispatched_at?: string | null;
  from_location?: TransferSideRef | null;
  to_location?: TransferSideRef | null;
  dispatcher?: { first_name: string; last_name: string } | null;
  stock_transfer_events?: TransferEvent[] | null;
  stock_transfer_items: ShortageItem[];
}

export interface ShortageItem extends TransferShortageCounts {
  id: number;
  quantity: number;
  quantity_received?: number | null;
  quantity_dispatched?: number | null;
  quantity_lost?: number | null;
  inventory_batches?: { batch_number: string } | null;
  products?: { name: string } | null;
  product_variants?: { name?: string | null } | null;
}

/** Unidades de una línea sobre las que se decide. */
export interface ShortageRow {
  id: number;
  name: string;
  /** Variante y lote, para saber exactamente cuál falta. */
  detail: string;
  missing: number;
  /** Pendiente y reenviado que se le mostró a la persona; el servidor los compara. */
  expected_pending: number;
  expected_resent: number;
  serial_options: string[];
}

export interface ShortageChoice {
  action: ShortageAction | null;
  quantity: number;
  reason: string;
  loss_bearer: LossBearer | null;
  serial_numbers: string[];
}

export interface ShortageDecision {
  id: number;
  action: ShortageAction;
  quantity: number;
  expected_pending: number;
  expected_resent: number;
  reason?: string;
  loss_bearer?: LossBearer;
  serial_numbers?: string[];
}

/** Petición lista para enviar: `path` es el final de la ruta del traslado. */
export type TransferShortageRequest =
  | { path: 'shortages'; body: { shortages: ShortageDecision[] } }
  | {
      path: 'resend';
      body: {
        items: Array<{
          id: number;
          quantity: number;
          missing_were: 'at_origin' | 'lost';
          expected_requested: number;
          reason?: string;
          serial_numbers?: string[];
        }>;
      };
    }
  | {
      path: 'recover-loss';
      body: {
        items: Array<{
          event_id: number;
          quantity: number;
          expected_outstanding: number;
          serial_numbers?: string[];
        }>;
      };
    };

export const SHORTAGE_SUCCESS: Record<TransferShortageRequest['path'], string> =
  {
    shortages: 'Listo: quedó registrado qué pasó con lo que faltaba.',
    resend: 'Envío de ajuste registrado. Se confirma al recibirlo.',
    'recover-loss': 'Llegada registrada: el inventario ya quedó corregido.',
  };

/** Cómo quedó el traslado al recibirlo: puede terminar sin que llegara nada. */
export function receiveSuccessMessage(status: string | undefined): string {
  switch (status) {
    case 'partially_received':
    case 'in_transit':
      return 'Recepción registrada. Quedan productos por llegar.';
    case 'cancelled':
      return 'Listo: no llegó nada y la transferencia quedó cancelada.';
    case 'closed_with_loss':
      return 'Listo: la transferencia quedó cerrada con pérdida.';
    default:
      return 'Transferencia recibida';
  }
}

const num = (value: number | null | undefined): number => Number(value ?? 0);

/** Lo que salió del origen. NULL = fila histórica: salió lo pedido. */
export function itemDispatched(
  item: Pick<ShortageItem, 'quantity' | 'quantity_dispatched'>,
): number {
  return item.quantity_dispatched ?? item.quantity;
}

/** Saldo por recibir: lo que salió menos lo recibido, lo devuelto y lo perdido. */
export function itemPending(
  item: Pick<
    ShortageItem,
    | 'quantity'
    | 'quantity_dispatched'
    | 'quantity_received'
    | 'quantity_lost'
    | 'quantity_returned'
  >,
): number {
  return Math.max(
    0,
    itemDispatched(item) -
      num(item.quantity_received) -
      num(item.quantity_returned) -
      num(item.quantity_lost),
  );
}

/** Lo perdido que nadie repuso. */
export function itemNetLost(
  item: Pick<ShortageItem, 'quantity_lost' | 'quantity_replaced'>,
): number {
  return Math.max(0, num(item.quantity_lost) - num(item.quantity_replaced));
}

export function shortageRow(item: ShortageItem, missing: number): ShortageRow {
  return {
    id: item.id,
    name: item.products?.name || 'Producto',
    detail: [
      item.product_variants?.name,
      item.inventory_batches?.batch_number
        ? `Lote ${item.inventory_batches.batch_number}`
        : null,
    ]
      .filter(Boolean)
      .join(' · '),
    missing,
    expected_pending: itemPending(item),
    expected_resent: num(item.quantity_resent),
    serial_options: item.serial_options ?? [],
  };
}

/** Lo que falta si ahora llega `received` de cada línea. */
export function rowsMissing(
  items: ShortageItem[],
  received: (id: number) => number = () => 0,
): ShortageRow[] {
  return items
    .map((item) => shortageRow(item, itemPending(item) - received(item.id)))
    .filter((row) => row.missing > 0);
}

/** Una bodega central no es de ninguna tienda, así que su pérdida tampoco. */
export const CENTRAL_LOSS_NOTE =
  'Una bodega central no es de ninguna tienda: el gasto queda a nombre de la empresa, o sin registrar si cada tienda lleva su propia contabilidad.';

/** La asume la tienda, pero la mercancía salió de una bodega central. */
export const FROM_CENTRAL_LOSS_NOTE =
  'Sale de una bodega central: si cada tienda lleva su propia contabilidad, este gasto queda sin registrar, porque esa mercancía no entró a los libros de la tienda.';

/** Un traslado no guarda qué seriales viajaron. */
export const SERIAL_OPTIONS_NOTE =
  'Pueden aparecer también los que siguen en la bodega de origen o ya llegaron. Compara el número antes de marcarlo.';

export interface TransferSides {
  /** Bodegas de la misma tienda: no hay a quién más cobrarle la pérdida. */
  sameStore: boolean;
  isSender: boolean;
  isReceiver: boolean;
}

/**
 * Qué lado del traslado es quien mira. Una bodega central no tiene tienda y la
 * atiende la otra; la organización hace de los dos lados.
 */
export function transferSides(
  t: Pick<TransferShortageView, 'from_location' | 'to_location'>,
  surface: 'store' | 'organization',
  currentStoreId: number | null,
): TransferSides {
  const from = t.from_location?.store_id ?? null;
  const to = t.to_location?.store_id ?? null;
  if (surface === 'organization') {
    return { sameStore: from === to, isSender: true, isReceiver: true };
  }
  const sender = from ?? to;
  const receiver = to ?? from;
  return {
    sameStore: from === to,
    isSender: sender == null || sender === currentStoreId,
    isReceiver: receiver == null || receiver === currentStoreId,
  };
}

/** En camino, con algo pendiente y ya despachado (si tiene despacho). */
export function canDecideShortage(
  t: TransferShortageView | null | undefined,
): boolean {
  if (!t || t.is_external_destination) return false;
  if (t.status !== 'in_transit' && t.status !== 'partially_received') {
    return false;
  }
  const neverDispatched =
    !t.dispatched_at &&
    t.stock_transfer_items.every((item) => item.quantity_dispatched == null);
  if (
    neverDispatched &&
    (t.movement_mode ||
      !t.stock_transfer_items.some((item) => num(item.quantity_received) > 0))
  ) {
    return false;
  }
  return t.stock_transfer_items.some((item) => itemPending(item) > 0);
}

export const emptyShortageChoice = (row: ShortageRow): ShortageChoice => ({
  action: null,
  quantity: row.missing,
  reason: '',
  loss_bearer: null,
  serial_numbers: [],
});

/** Qué seriales faltan solo importa si dejan de venir en camino. */
export const asksSerials = (
  row: ShortageRow,
  choice: ShortageChoice,
): boolean =>
  choice.action != null &&
  choice.action !== 'in_transit' &&
  row.serial_options.length >= choice.quantity;

/**
 * Al reponer lo perdido hay que saber cuáles se perdieron. Si se reponen todas
 * las que señaló el destino, ya se sabe; si es una parte, se elige entre ellas.
 */
export function resendSerialOptions(
  row: ShortageRow,
  quantity: number,
  events: TransferEvent[],
): string[] {
  const request = events
    .filter(
      (event) =>
        event.event_type === 'resend_requested' &&
        event.stock_transfer_item_id === row.id,
    )
    .at(-1);
  const asked = (request?.serial_numbers ?? []).filter((serial) =>
    row.serial_options.includes(serial),
  );
  if (quantity < 1 || asked.length === quantity) return [];
  const options = asked.length > quantity ? asked : row.serial_options;
  return options.length >= quantity ? options : [];
}

/**
 * Las líneas sin elegir no se envían: siguen pendientes. Devuelve el primer
 * problema en palabras de la persona.
 */
export function buildShortageDecisions(
  rows: ShortageRow[],
  choices: Record<number, ShortageChoice>,
  sameStore: boolean,
): { decisions: ShortageDecision[]; error: string | null } {
  const decisions: ShortageDecision[] = [];
  const fail = (error: string) => ({ decisions: [], error });
  for (const row of rows) {
    const choice = choices[row.id];
    if (!choice?.action) continue;
    const { action, quantity } = choice;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > row.missing) {
      return fail(
        `Revisa la cantidad de ${row.name}: debe estar entre 1 y ${row.missing}.`,
      );
    }
    const decision: ShortageDecision = {
      id: row.id,
      action,
      quantity,
      expected_pending: row.expected_pending,
      expected_resent: row.expected_resent,
    };
    if (action === 'lost') {
      const reason = choice.reason.trim();
      if (reason.length < 3) {
        return fail(`Escribe por qué se perdió o se dañó ${row.name}.`);
      }
      decision.reason = reason;
      if (!sameStore) {
        if (!choice.loss_bearer) {
          return fail(`Elige quién asume la pérdida de ${row.name}.`);
        }
        decision.loss_bearer = choice.loss_bearer;
      }
    }
    if (asksSerials(row, choice)) {
      if (choice.serial_numbers.length !== quantity) {
        return fail(
          `Elige ${quantity} serial(es) de ${row.name}: son los que faltan.`,
        );
      }
      decision.serial_numbers = choice.serial_numbers;
    }
    decisions.push(decision);
  }
  return { decisions, error: null };
}

export interface TransferTotals {
  sent: number;
  received: number;
  resent: number;
  returned: number;
  lost: number;
  pending: number;
}

export function transferTotals(items: ShortageItem[]): TransferTotals {
  const sum = (pick: (item: ShortageItem) => number) =>
    items.reduce((total, item) => total + pick(item), 0);
  return {
    sent: sum(itemDispatched),
    received: sum((i) => num(i.quantity_received)),
    resent: sum((i) => num(i.quantity_resent)),
    returned: sum((i) => num(i.quantity_returned)),
    lost: sum((i) => num(i.quantity_lost)),
    pending: sum(itemPending),
  };
}

export const EVENT_LABELS: Record<TransferEventType, string> = {
  received: 'Recibido',
  resend_requested: 'Se pidió de nuevo',
  resent: 'Reenviado',
  returned: 'Nunca salió: volvió al origen',
  lost: 'Perdido o dañado',
  recovered: 'Llegó después',
};

export const personName = (
  person: { first_name: string; last_name: string } | null | undefined,
): string =>
  person ? `${person.first_name} ${person.last_name}`.trim() : '';

/** Seriales de una pérdida que todavía no han llegado. */
export const recoverableSerials = (
  event: TransferEvent,
  events: TransferEvent[],
): string[] => {
  const back = events
    .filter((other) => other.recovers_event_id === event.id)
    .flatMap((other) => other.serial_numbers ?? []);
  return (event.serial_numbers ?? []).filter((serial) => !back.includes(serial));
};

/** De esa pérdida, lo que todavía podría llegar. */
export const recoverable = (event: TransferEvent): number =>
  event.event_type === 'lost' && event.stock_transfer_item_id != null
    ? event.quantity - num(event.quantity_recovered)
    : 0;

/** Lo que cambia en un traslado cuando otra persona registra algo. */
const transferProgress = (transfer: {
  status: string;
  stock_transfer_items?: ReadonlyArray<object> | null;
}): string =>
  JSON.stringify([
    transfer.status,
    (transfer.stock_transfer_items ?? []).map((item) => {
      const line = item as Record<string, unknown>;
      return [
        line['id'],
        ...[
          'quantity_dispatched',
          'quantity_received',
          'quantity_lost',
          'quantity_returned',
          'quantity_resend_requested',
          'quantity_resent',
          'quantity_recovered',
        ].map((field) => Number(line[field] ?? 0)),
      ];
    }),
  ]);

/** El servidor rechazó por un cruce con otra persona, y no por los datos enviados. */
export const isTransferConflict = (error: unknown): boolean =>
  (error as { status?: number } | null)?.status === 409;

/** Hay datos nuevos: sin ellos se conserva lo que la persona estaba escribiendo. */
export const transferMoved = (
  shown: Parameters<typeof transferProgress>[0],
  current: Parameters<typeof transferProgress>[0],
): boolean => transferProgress(shown) !== transferProgress(current);
