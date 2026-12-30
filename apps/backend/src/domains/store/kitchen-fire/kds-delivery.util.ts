import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import type { KdsDeliveryMode } from '../settings/interfaces/store-settings.interface';
import { normalizeKitchenMode, usesKdsBoard } from './kitchen-mode.util';

/**
 * QUI-1440 — auditoría de un ticket entregado que volvió a la cocina: sus
 * productos (`metadata.order_item_ids`) ya los había recibido el cliente.
 */
export const DELIVERY_REOPENED_ACTION = 'kitchen_ticket.delivery_reopened';

/**
 * QUI-1278 — regla ÚNICA de «Entrega por KDS»: un producto que no se prepara
 * (agua, gaseosa, cerveza) llega a la pantalla de su estación como «Por
 * entregar». QUI-1366: entra en «Pendientes», la estación lo marca «Listo» y
 * solo entonces la mesa o la orden lo pueden entregar.
 *
 * Todos los canales (caja, mesa, QR de mesa, tienda en línea, pedidos
 * programados, cambios de ítems) la usan a través de
 * `KitchenFireService.sendDeliveryLinesInTx`; nadie decide esto por su cuenta.
 *
 * La línea NO cambia de destino: sigue siendo de inventario propio (`stock`
 * en la matriz de QUI-999, o la línea de siempre en una tienda sin destino),
 * así que el inventario se descuenta una sola vez y en el mismo momento que
 * hoy en cada canal. Lo único nuevo es su fila en el KDS.
 *
 * | Tienda (`restaurant.kds_delivery_mode`) | Producto (`kds_delivery`) | ¿Va al KDS? |
 * | off (por defecto)                       | cualquiera                | No          |
 * | selected «Solo los que yo elija»        | true                      | Sí          |
 * | selected                                | null / false              | No          |
 * | all «Todos los productos físicos»       | null / true               | Sí          |
 * | all                                     | false                     | No          |
 *
 * Además: solo tiendas de restaurante con tablero KDS — virtual o híbrida (con cocina física no
 * aplica), nunca servicios, líneas personalizadas, líneas que van a producción
 * ni platos que ya van a cocina para prepararse.
 */

export const KDS_DELIVERY_MODES: readonly KdsDeliveryMode[] = ['off', 'selected', 'all'];

/** Ausente, null o basura → 'off'. Nunca se activa por defecto. */
export function normalizeKdsDeliveryMode(raw: unknown): KdsDeliveryMode {
  return raw === 'selected' || raw === 'all' ? raw : 'off';
}

export interface KdsDeliveryStoreFacts {
  industries: unknown;
  /** `store_settings.settings` crudo de la tienda. */
  settings: unknown;
}

/** Lo que la regla necesita de la tienda, ya resuelto. */
export interface KdsDeliveryStorePolicy {
  /** false = la regla no aplica a ninguna línea (modo «No», sin restaurante o cocina física). */
  enabled: boolean;
  mode: KdsDeliveryMode;
}

export function resolveKdsDeliveryStorePolicy(
  facts: KdsDeliveryStoreFacts,
): KdsDeliveryStorePolicy {
  const restaurant = (facts.settings as { restaurant?: Record<string, unknown> } | null)
    ?.restaurant;
  const mode = normalizeKdsDeliveryMode(restaurant?.kds_delivery_mode);
  const enabled =
    mode !== 'off' &&
    storeIsRestaurant(facts.industries as string[] | null | undefined) &&
    usesKdsBoard(normalizeKitchenMode(restaurant?.kitchen_mode));
  return { enabled, mode };
}

/**
 * QUI-1518 — qué se lista en la comanda de papel (`kitchen-paper.util.ts`): ajuste
 * propio (`paper_delivery_mode` + `products.paper_delivery`), sin relación con el
 * del KDS. Aplica donde hay papel: cocina física e híbrida.
 */
export function resolveKitchenPaperPolicy(facts: KdsDeliveryStoreFacts): KdsDeliveryStorePolicy {
  const restaurant = (facts.settings as { restaurant?: Record<string, unknown> } | null)
    ?.restaurant;
  const mode = normalizeKdsDeliveryMode(restaurant?.paper_delivery_mode);
  const enabled =
    mode !== 'off' &&
    storeIsRestaurant(facts.industries as string[] | null | undefined) &&
    normalizeKitchenMode(restaurant?.kitchen_mode) !== 'virtual';
  return { enabled, mode };
}

export interface KdsDeliveryLineFacts {
  /** null = línea personalizada (sin producto de catálogo). */
  product: { product_type: string | null; kds_delivery: boolean | null } | null;
  /** QUI-999: destino persistido de la línea (null = línea legada / sin matriz). */
  fulfillment_destination?: string | null;
  skip_kds?: boolean | null;
}

/** ¿Esta línea se envía al KDS para entrega controlada? */
export function isKdsDeliveryLine(
  policy: KdsDeliveryStorePolicy,
  line: KdsDeliveryLineFacts,
): boolean {
  if (!policy.enabled || !line.product) return false;
  const { product } = line;
  if (product.product_type === 'service') return false;
  // Producción mueve el inventario por su cuenta (QUI-999): sigue su flujo.
  if (line.fulfillment_destination === 'production') return false;
  // Un plato que va a cocina a prepararse ya llega al KDS por el fire. Un
  // preparado vendido de su inventario (destino `stock` o `skip_kds`) sí puede
  // usar esta entrega (QUI-1278 punto 15).
  if (product.product_type === 'prepared') {
    const fromStock =
      line.fulfillment_destination === 'stock' ||
      (line.fulfillment_destination == null && line.skip_kds === true);
    if (!fromStock) return false;
  }
  if (product.kds_delivery === false) return false;
  if (product.kds_delivery === true) return true;
  return policy.mode === 'all';
}

/** QUI-1518 — ¿esta línea va en la comanda de papel? Misma regla, con la elección del papel. */
export function isKitchenPaperLine(
  policy: KdsDeliveryStorePolicy,
  line: Omit<KdsDeliveryLineFacts, 'product'> & {
    product: { product_type: string | null; paper_delivery: boolean | null } | null;
  },
): boolean {
  return isKdsDeliveryLine(policy, {
    ...line,
    product: line.product && {
      product_type: line.product.product_type,
      kds_delivery: line.product.paper_delivery,
    },
  });
}

/** Estados en los que una orden ya no recibe líneas nuevas en el KDS (mismos del fire). */
export const TERMINAL_ORDER_STATES = new Set([
  'cancelled',
  'refunded',
  'shipped',
  'delivered',
  'finished',
]);

/** Línea pendiente de enviar al KDS para entrega, con lo que el emisor necesita. */
export interface PendingKdsDeliveryLine {
  id: number;
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  notes: string | null;
  fulfillment_destination: string | null;
  skip_kds: boolean | null;
  variant_attributes: string | null;
  variant_sku: string | null;
  product_variants: { name: string | null } | null;
  products: {
    product_type: string | null;
    kds_delivery: boolean | null;
    kds_id: number | null;
  } | null;
}

/**
 * Lectura ÚNICA de las líneas de una orden que la regla manda al KDS y aún
 * no tienen fila de cocina. La usan el emisor (`sendDeliveryLinesInTx`) y las
 * lecturas que solo necesitan saber si hay algo pendiente (detalle de la
 * orden, agenda). Con el modo de la tienda en «No» sale tras leer la
 * configuración. `client` es un tx o un cliente con scope; todo se filtra
 * por `store_id` explícito.
 */
export async function loadPendingKdsDeliveryLines(
  client: any,
  storeId: number,
  orderId: number,
  opts: {
    orderItemIds?: number[];
    allowScheduled?: boolean;
    onlyScheduled?: boolean;
    /** `store_settings.settings` ya leído por quien llama: ahorra esa consulta. */
    settings?: unknown;
    /** Recibe los ajustes leídos, también cuando la regla no aplica. */
    onSettings?: (settings: unknown) => void;
    /** Corre justo antes de leer las líneas (el emisor toma su lock aquí). */
    beforeLinesRead?: () => Promise<void>;
  } = {},
): Promise<{
  settings: unknown;
  tableId: number | null;
  lines: PendingKdsDeliveryLine[];
} | null> {
  const settings: unknown =
    opts.settings !== undefined
      ? opts.settings
      : ((
          await client.store_settings.findFirst({
            where: { store_id: storeId },
            select: { settings: true },
          })
        )?.settings ?? null);
  opts.onSettings?.(settings);
  const rawMode = (settings as { restaurant?: { kds_delivery_mode?: unknown } } | null)
    ?.restaurant?.kds_delivery_mode;
  if (normalizeKdsDeliveryMode(rawMode) === 'off') return null;
  const store = await client.stores.findFirst({
    where: { id: storeId },
    select: { industries: true },
  });
  const policy = resolveKdsDeliveryStorePolicy({
    industries: store?.industries,
    settings,
  });
  if (!policy.enabled) return null;

  if (opts.beforeLinesRead) await opts.beforeLinesRead();

  const order = await client.orders.findFirst({
    where: { id: orderId, store_id: storeId },
    select: {
      id: true,
      state: true,
      fulfillment_schedule: { select: { id: true } },
      table_sessions: {
        orderBy: { opened_at: 'desc' },
        take: 1,
        select: { table_id: true },
      },
    },
  });
  if (!order || TERMINAL_ORDER_STATES.has(order.state)) return null;
  if (order.fulfillment_schedule && !opts.allowScheduled) return null;
  if (!order.fulfillment_schedule && opts.onlyScheduled) return null;

  const candidates: PendingKdsDeliveryLine[] = await client.order_items.findMany({
    where: {
      order_id: orderId,
      cancelled_at: null,
      delivered_at: null,
      inventory_consumed_at_fire: false,
      product_id: { not: null },
      service_line_kind: null,
      kitchen_ticket_items: { none: {} },
      ...(opts.orderItemIds ? { id: { in: opts.orderItemIds } } : {}),
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      product_id: true,
      product_variant_id: true,
      quantity: true,
      notes: true,
      fulfillment_destination: true,
      skip_kds: true,
      variant_attributes: true,
      variant_sku: true,
      product_variants: { select: { name: true } },
      products: {
        select: { product_type: true, kds_delivery: true, kds_id: true },
      },
    },
  });
  const lines = candidates.filter((line) =>
    isKdsDeliveryLine(policy, {
      product: line.products
        ? {
            product_type: line.products.product_type,
            kds_delivery: line.products.kds_delivery,
          }
        : null,
      fulfillment_destination: line.fulfillment_destination,
      skip_kds: line.skip_kds,
    }),
  );
  return {
    settings,
    tableId: order.table_sessions?.[0]?.table_id ?? null,
    lines,
  };
}
