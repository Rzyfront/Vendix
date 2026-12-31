import type { Prisma } from '@prisma/client';
import { isCounterSale, saleLane, type SaleLaneOrder } from '../orders/shared/sale-lane.util';
import { VendixHttpException } from '../../../common/errors';
import {
  type KitchenAutoFireSource,
  type KitchenAutoFireSettings,
} from '../settings/interfaces/store-settings.interface';
import { normalizeKitchenMode, resolveHybridPrintPolicyFrom } from './kitchen-mode.util';
import { kitchenRoundDocumentId } from './kitchen-station-document.util';
import { kitchenCorrectionDocumentId } from './kitchen-correction-document.util';
import { isHybridPaper, type KitchenPaper } from './kitchen-paper.util';

/**
 * QUI-1484 — «Enviar a cocina al pedir» (`restaurant.kitchen_auto_fire`). Regla
 * ÚNICA de qué orígenes envían solos y de cuándo la comanda la imprime el
 * servidor donde está la impresora, y no la pantalla que hizo el pedido.
 * Ausente = apagado: nada cambia.
 *
 * Mesas y QR no viven aquí: siguen en `tables_auto_fire_on_add` y `qr_auto_fire`.
 */
export const KITCHEN_AUTO_FIRE_SOURCES = [
  'counter',
  'online',
  'delivery_chat',
  'scheduled',
  'vex',
] as const satisfies readonly KitchenAutoFireSource[];

/** Un pedido guardado que debe ir solo a cocina. Interno, después de guardar. */
export const KITCHEN_AUTO_FIRE_EVENT = 'kitchen.auto_fire_requested';
/** Hay comandas en la cola por sacar. Interno, después de guardar. */
export const KITCHEN_PRINT_EVENT = 'kitchen.print_requested';

export interface KitchenAutoFireRequest {
  store_id: number;
  order_id: number;
  source: KitchenAutoFireSource;
}

export interface KitchenPrintRequest {
  store_id: number;
  order_id: number;
  /** Se canceló algo de este ticket: puede tocar una hoja «Cancelado». */
  cancelled_ticket_id?: number;
  /** QUI-1507 — se canceló una línea sin fila de cocina: pudo salir en una hoja. */
  cancelled_on_paper?: boolean;
}

/** Lo que un envío automático dejó en cocina. */
export interface KitchenAutoFireSent {
  kitchen_ticket_id: number;
  kitchen_ticket_ids?: number[];
  fired_item_ids: number[];
}

/**
 * Cómo terminó un envío automático. `nothing`: no había nada por enviar.
 * `failed`: la tienda ya recibió el aviso.
 */
export type KitchenAutoFireOutcome =
  | { status: 'sent'; result: KitchenAutoFireSent }
  | { status: 'nothing' }
  | { status: 'failed' };

interface Emitter {
  emit?: (event: string, payload: unknown) => unknown;
  emitAsync?: (event: string, payload: unknown) => Promise<unknown[]>;
}

/** Avisa después de guardar. Nunca lanza: el pedido no depende de esto. */
export function requestKitchenAutoFire(
  emitter: Emitter | null | undefined,
  request: KitchenAutoFireRequest,
): void {
  try {
    emitter?.emit?.(KITCHEN_AUTO_FIRE_EVENT, request);
  } catch {
    // El pedido queda guardado; se envía a mano como siempre.
  }
}

/**
 * Igual, pero espera el resultado para decírselo a quien guardó el pedido.
 * `null` = el servidor no se encarga (opción u origen apagados, o el pedido espera
 * su momento): se envía como siempre. Nunca lanza.
 */
export async function awaitKitchenAutoFire(
  emitter: Emitter | null | undefined,
  request: KitchenAutoFireRequest,
): Promise<KitchenAutoFireOutcome | null> {
  try {
    const outcomes = await emitter?.emitAsync?.(KITCHEN_AUTO_FIRE_EVENT, request);
    return (outcomes?.find(Boolean) as KitchenAutoFireOutcome | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * ¿Esta orden de caja va a cocina apenas se guarda, sin cobrar? Un domicilio
 * espera el cobro y una estación de servicio se envía a mano.
 */
export const goesToKitchenOnSave = (order: SaleLaneOrder & {
  delivery_type?: string | null;
  service_session_id?: number | null;
}): boolean =>
  isCounterSale(order) &&
  order.delivery_type !== 'home_delivery' &&
  order.service_session_id == null;

export function requestKitchenPrint(
  emitter: Emitter | null | undefined,
  request: KitchenPrintRequest,
): void {
  try {
    emitter?.emit?.(KITCHEN_PRINT_EVENT, request);
  } catch {
    // La fila ya está en la cola: el repaso del worker la saca.
  }
}

/** Origen que decide si un pedido ya guardado va solo a cocina, según quién lo atiende. */
export function autoFireSourceOf(order: SaleLaneOrder): KitchenAutoFireSource | null {
  const channel = saleLane(order);
  if (channel === 'pos') return 'counter';
  if (channel === 'whatsapp') return 'delivery_chat';
  return channel === 'ecommerce' || channel === 'marketplace' ? 'online' : null;
}

/** Platos que faltan por enviar a cocina. Lo entregado sin pasar por ella no se envía. */
export const unsentDishesWhere = (order_id: number) =>
  ({
    order_id,
    cancelled_at: null,
    skip_kds: false,
    product_id: { not: null },
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    products: { product_type: 'prepared' },
    OR: [{ fulfillment_destination: null }, { fulfillment_destination: 'kds' }],
  }) satisfies Prisma.order_itemsWhereInput;

/** Ya no había nada que enviar: otro lo envió primero. No es una falla. */
const NOTHING_TO_SEND = new Set([
  'KITCHEN_FIRE_ALL_ALREADY_CONSUMED',
  'KITCHEN_FIRE_ITEM_NOT_FOUND',
  'RESTAURANT_NOT_ENABLED',
  'SCHED_NOTHING_TO_SEND',
  'SCHED_KITCHEN_NOT_ALLOWED',
]);

export const isNothingToSend = (error: unknown): boolean =>
  error instanceof VendixHttpException && NOTHING_TO_SEND.has(String(error.errorCode));

/** Un envío simultáneo tomó o canceló alguno de los platos leídos. */
const DISHES_CHANGED = new Set(['KITCHEN_FIRE_ALL_ALREADY_CONSUMED', 'KITCHEN_FIRE_ITEM_NOT_FOUND']);
const SEND_ATTEMPTS = 3;

/**
 * Envía los platos sin enviar de un pedido. La reserva es de todos o ninguno: si
 * otro envío tomó uno en el intermedio, los demás siguen sin enviar, así que se
 * leen de nuevo y se envían los que queden. `null` = no queda ninguno. Si después
 * de varios intentos aún quedan, falla para que la tienda reciba el aviso.
 */
export async function sendUnsentDishes<T>(
  readUnsent: () => Promise<number[]>,
  send: (order_item_ids: number[]) => Promise<T>,
): Promise<T | null> {
  for (let attempt = 1; ; attempt++) {
    const ids = await readUnsent();
    if (ids.length === 0) return null;
    if (attempt > SEND_ATTEMPTS) {
      throw new Error(`Platos sin enviar tras ${SEND_ATTEMPTS} intentos: ${ids.join(', ')}`);
    }
    try {
      return await send(ids);
    } catch (error) {
      if (!(error instanceof VendixHttpException) || !DISHES_CHANGED.has(String(error.errorCode))) {
        throw error;
      }
    }
  }
}

/** Aviso «Un pedido no llegó a cocina»: el mismo venga de donde venga el pedido. */
export function kitchenSendFailedNotice(
  order: { id: number; order_number: string },
  error: unknown,
) {
  const body = error instanceof VendixHttpException ? error.getResponse() : null;
  const reason = typeof error === 'string' ? error : (body as { message?: unknown } | null)?.message;
  const why = typeof reason === 'string' ? `: ${reason.replace(/\.+$/, '')}` : '';
  return {
    type: 'kitchen_dispatch_failed',
    title: 'Un pedido no llegó a cocina',
    body: `El pedido #${order.order_number} no se envió solo${why}. Ábrelo y tócale «Enviar a cocina».`,
    data: { order_id: order.id, order_number: order.order_number, kind: 'send' },
  } as const;
}

const autoFireOf = (restaurant: unknown): KitchenAutoFireSettings | undefined =>
  (restaurant as { kitchen_auto_fire?: KitchenAutoFireSettings } | null | undefined)
    ?.kitchen_auto_fire;

export function isKitchenAutoFireOn(restaurant: unknown): boolean {
  return autoFireOf(restaurant)?.enabled === true;
}

/** Encendida, todos los orígenes van incluidos salvo el que la tienda apague. */
export function autoFiresSource(restaurant: unknown, source: KitchenAutoFireSource): boolean {
  const settings = autoFireOf(restaurant);
  return settings?.enabled === true && settings.sources?.[source] !== false;
}

/**
 * El QR envía solo si su ajuste está encendido. En cocina física además pide la
 * opción general: antes no había dónde sacar esa comanda sin una persona.
 */
export function qrAutoFires(restaurant: unknown): boolean {
  if ((restaurant as { qr_auto_fire?: unknown } | null | undefined)?.qr_auto_fire !== true) {
    return false;
  }
  const mode = (restaurant as { kitchen_mode?: unknown }).kitchen_mode;
  return normalizeKitchenMode(mode) !== 'physical' || isKitchenAutoFireOn(restaurant);
}

/**
 * ¿La comanda de esta estación la imprime el servidor? Física, o híbrida con
 * «Al enviar» en una estación que imprime. «Al preparar» y «Solo si la pides»
 * siguen igual, y virtual no imprime.
 */
export function printsComandaCentrally(restaurant: unknown, kdsId: number): boolean {
  if (!isKitchenAutoFireOn(restaurant)) return false;
  const mode = normalizeKitchenMode((restaurant as { kitchen_mode?: unknown }).kitchen_mode);
  if (mode === 'physical') return true;
  const policy = resolveHybridPrintPolicyFrom(restaurant);
  return policy.enabled && policy.trigger === 'on_fire' && !policy.screenOnlyKdsIds.has(kdsId);
}

/** ¿La tienda imprime así alguna comanda? Para avisar si no hay quién imprima. */
export function printsAnyComandaCentrally(restaurant: unknown): boolean {
  // Ninguna estación tiene id 0: solo pregunta por el modo y el momento.
  return printsComandaCentrally(restaurant, 0);
}

/** Bloque `settings.restaurant` crudo de la tienda. `client`: tx o prisma con scope. */
export async function loadRestaurantSettings(client: any, store_id: number): Promise<unknown> {
  const row = await client.store_settings.findFirst({
    where: { store_id },
    select: { settings: true },
  });
  return (row?.settings as { restaurant?: unknown } | null)?.restaurant;
}

/**
 * Pedido de caja con la caja apagada en «Ajustar por origen»: la comanda la
 * imprime el equipo que cobra, como antes. Solo consulta si la caja está apagada.
 * Los pedidos del chat, Vex y los flujos también son del carril de caja: por
 * eso lo que envía el servidor (`from_server`) no pasa por esta pregunta.
 */
async function printsAtCounter(
  tx: Prisma.TransactionClient,
  restaurant: unknown,
  store_id: number,
  order_id: number,
): Promise<boolean> {
  if (autoFiresSource(restaurant, 'counter')) return false;
  const order = await tx.orders.findFirst({
    where: { id: order_id, store_id },
    select: {
      channel: true,
      created_by_user_id: true,
      service_session_id: true,
      fulfillment_schedule: { select: { id: true } },
      table_sessions: { take: 1, select: { id: true } },
    },
  });
  return (
    order != null &&
    isCounterSale(order) &&
    order.service_session_id == null &&
    order.fulfillment_schedule == null &&
    order.table_sessions.length === 0
  );
}

/**
 * Deja en la cola las comandas recién creadas, en la MISMA transacción del envío.
 * `auto_printed_at` es el candado de siempre: quien lo pone imprime, así ninguna
 * pantalla la repite. Con la opción apagada sale sin consultar nada.
 */
export async function queueComandasInTx(
  tx: Prisma.TransactionClient,
  args: {
    store_id: number;
    order_id: number;
    restaurant: unknown;
    tickets: Array<{ id: number; kds_id: number }>;
    requested_by?: number | null;
    /** Lo envió el servidor: ninguna pantalla va a imprimir esta comanda. */
    from_server?: boolean;
  },
): Promise<void> {
  const tickets = args.tickets.filter((t) => printsComandaCentrally(args.restaurant, t.kds_id));
  if (tickets.length === 0) return;
  if (
    !args.from_server &&
    (await printsAtCounter(tx, args.restaurant, args.store_id, args.order_id))
  ) {
    return;
  }
  const now = new Date();
  await tx.kitchen_tickets.updateMany({
    where: { id: { in: tickets.map((t) => t.id) }, store_id: args.store_id },
    data: { auto_printed_at: now },
  });
  await tx.kitchen_print_tasks.createMany({
    data: tickets.map((t) => ({
      store_id: args.store_id,
      order_id: args.order_id,
      kitchen_ticket_id: t.id,
      kind: 'comanda',
      document_id: kitchenRoundDocumentId(t.id),
      requested_by: args.requested_by ?? null,
      queued_at: now,
    })),
    skipDuplicates: true,
  });
}

/** ¿Esa comanda ya pudo salir en papel? Si no, lo cancelado no necesita hoja. */
export const comandaMayBeOnPaper = (task: {
  status: string;
  error_code: string | null;
  claim_id: string | null;
}): boolean =>
  ['queued', 'printing', 'printed'].includes(task.status) ||
  // Se está mandando a la impresora en este momento.
  (task.status === 'pending' && task.claim_id !== null) ||
  (task.status === 'failed' && task.error_code === 'unconfirmed');

/**
 * Cancelación de solo parte de un plato: deja en la cola su hoja de corrección.
 * `true` = el servidor se encarga (la imprime, o no hace falta porque la comanda
 * no ha salido y saldrá ya corregida). `false` = la imprime la pantalla, como antes.
 */
export async function queueCorrectionInTx(
  tx: Prisma.TransactionClient,
  args: {
    store_id: number;
    order_id: number;
    ticket_id: number;
    document_id: string;
    requested_by?: number | null;
  },
): Promise<boolean> {
  const comanda = await tx.kitchen_print_tasks.findFirst({
    where: { store_id: args.store_id, kitchen_ticket_id: args.ticket_id, kind: 'comanda' },
    orderBy: { id: 'asc' },
    select: { status: true, error_code: true, claim_id: true },
  });
  if (!comanda) return false;
  if (comandaMayBeOnPaper(comanda)) {
    await tx.kitchen_print_tasks.createMany({
      data: [
        {
          store_id: args.store_id,
          order_id: args.order_id,
          kitchen_ticket_id: args.ticket_id,
          kind: 'correction',
          document_id: args.document_id,
          requested_by: args.requested_by ?? null,
        },
      ],
      skipDuplicates: true,
    });
  }
  return true;
}

/**
 * QUI-1507 — una línea que va en la hoja sin prepararse queda con menos
 * unidades (cancelar una parte o «Modificar productos»). `paper` se lee ANTES de
 * bajar la cantidad. Se corrige lo que ya pudo salir; una hoja en cola saldrá con
 * la cantidad nueva. `null` = ninguna hoja dice de más.
 */
export async function correctPaperLineInTx(
  tx: Prisma.TransactionClient,
  args: {
    store_id: number;
    order_id: number;
    paper: KitchenPaper | null;
    order_item_id: number;
    /** Unidades con las que queda la línea. */
    keep: number;
    requested_by?: number | null;
  },
): Promise<{ document_id: string; central: boolean } | null> {
  const sends = (args.paper?.sends ?? []).filter(
    (send) => send.line.id === args.order_item_id && send.quantity > 0,
  );
  if (sends.length === 0) return null;
  const tasks = await tx.kitchen_print_tasks.findMany({
    where: {
      store_id: args.store_id,
      kitchen_ticket_id: { in: sends.map((send) => send.ticket_id) },
      kind: 'comanda',
    },
    select: { kitchen_ticket_id: true, status: true, error_code: true, claim_id: true },
  });
  // QUI-1518 — en híbrida la comanda puede no haber salido («Al preparar», «Solo si la pides»).
  const printed = isHybridPaper(args.paper!)
    ? new Set(
        (
          await tx.kitchen_tickets.findMany({
            where: {
              store_id: args.store_id,
              id: { in: sends.map((send) => send.ticket_id) },
              OR: [{ auto_printed_at: { not: null } }, { manual_printed_at: { not: null } }],
            },
            select: { id: true },
          })
        ).map((ticket) => ticket.id),
      )
    : null;
  // Sin fila en la cola la imprimió una pantalla.
  const onPaper = sends.filter((send) => {
    const own = tasks.filter((task) => task.kitchen_ticket_id === send.ticket_id);
    if (own.length > 0) return own.some(comandaMayBeOnPaper);
    return !printed || printed.has(send.ticket_id);
  });
  if (onPaper.length === 0) return null;
  const before = onPaper.reduce((total, send) => total + send.quantity, 0);
  if (before <= args.keep) return null;
  const { ticket_id } = onPaper[onPaper.length - 1];
  const document_id = kitchenCorrectionDocumentId(
    ticket_id,
    -args.order_item_id,
    before - args.keep,
    before,
  );
  const central = await queueCorrectionInTx(tx, {
    store_id: args.store_id,
    order_id: args.order_id,
    ticket_id,
    document_id,
    requested_by: args.requested_by,
  });
  return { document_id, central };
}

// ------------------------------------------------- hoja «Cancelado» completa

/**
 * `document_id` de la hoja con los platos cancelados de una comanda:
 * `"<ticketId>:cancelled:<primera línea>"`. Las líneas están en la cola
 * (`kitchen_print_tasks.item_ids`): cancelar todo el pedido saca una hoja, no
 * una por plato. Negativa = línea que solo va en papel (`kitchen-paper.util.ts`).
 */
export const kitchenCancelledDocumentId = (ticketId: number, firstItemId: number): string =>
  `${ticketId}:cancelled:${firstItemId}`;

export function parseKitchenCancelledDocumentId(
  documentId: number | string,
): { ticketId: number; kitchenTicketItemId: number } | null {
  const match = /^([1-9]\d*):cancelled:(-?[1-9]\d*)$/.exec(String(documentId));
  return match ? { ticketId: Number(match[1]), kitchenTicketItemId: Number(match[2]) } : null;
}
