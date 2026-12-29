/**
 * Restaurant Suite — Phase F (KDS).
 * Source of truth for the Kitchen Display System domain in the frontend.
 *
 * Mirrors the Prisma models `kitchen_tickets` and `kitchen_ticket_items`
 * and the SSE envelope produced by
 * `apps/backend/src/domains/store/kitchen-fire/kitchen-fire.service.ts`.
 */

import type { KdsDeliverableTypes } from '../utils/kds-deliverable-types';

export type KitchenTicketStatus =
  | 'pending'
  | 'in_preparation'
  | 'ready'
  | 'delivered'
  | 'cancelled'
  /** QUI-761 — terminal: the business day closed without delivery (no actions). */
  | 'expired';

export type KitchenTicketItemStatus = KitchenTicketStatus;

export type KitchenOrderDeliveryType =
  | 'pickup'
  | 'home_delivery'
  | 'direct_delivery'
  | 'other'
  | 'dine_in';

export interface KitchenTicketProductRef {
  id: number;
  name: string;
  sku?: string | null;
  /** Descripción del catálogo: la ficha del plato la muestra al cocinero. */
  description?: string | null;
  stock_unit?: string | null;
  /**
   * Foto principal del plato (una sola, `is_main` primero). El KDS la usa en
   * la card y en la ficha para reconocer el plato sin leer el nombre.
   */
  product_images?: Array<{
    id?: number;
    image_url: string;
    is_main?: boolean | null;
    alt_text?: string | null;
  }> | null;
  /**
   * Restaurant Suite — Fase K Gap 5: preparation time in minutes
   * (sourced from `products.preparation_time_minutes` via the
   * kitchen-fire service include). Used to drive the urgency
   * tier on the KDS card. Missing/0 ⇒ treated as the default
   * (10 min).
   */
  preparation_time_minutes?: number | null;
  /**
   * Restaurant Suite — KDS recipe-readiness: las recetas del producto,
   * anidadas por el include del kitchen-fire service. Recetas-por-variante
   * (paso 5): `products.recipes` es TO-MANY — `recipes.product_id` ya NO es
   * `@unique`, así que llega la receta BASE (`product_variant_id === null`)
   * más una receta por variante. La card y el modal derivan la presencia de
   * receta ACTIVA resolviendo por par `(product_id, product_variant_id)` con
   * caída a la base, en memoria y sin un fetch extra por línea — ver
   * `itemHasActiveRecipe`.
   */
  recipes?: Array<{
    id: number;
    is_active: boolean;
    product_variant_id: number | null;
  }> | null;
}

/**
 * QUI-1000 — an add-on of the dish as the KDS ticket shows it. The backend
 * (`KitchenFireService.signTicketPayload`) derives it from `order_item_options`:
 * `quantity` is already multiplied by the line quantity for `per_unit` add-ons,
 * `image_url` is signed (or null) and `recipe_id` is the active recipe of a
 * preparation add-on (null for ingredients and products).
 */
export interface KitchenTicketAddon {
  id: number;
  group_name: string;
  name: string;
  quantity: number;
  uom: string | null;
  note: string | null;
  component_type: 'ingredient' | 'recipe' | 'product';
  component_product_id: number;
  component_variant_id: number | null;
  image_url: string | null;
  recipe_id: number | null;
  /**
   * QUI-1000 R2 — `quantity` expresada en la unidad del rendimiento de la
   * receta (`recipe_id`), convertida por el backend: 250 g sobre una receta
   * que rinde en kg → `{ quantity: 0.25, unit: 'kg' }`. `null` si las unidades
   * no se pueden convertir (g vs und); ausente en payloads previos. El KDS no
   * lee `GET /store/uom` (exige `inventory:read`, que kitchen no tiene).
   */
  served_in_yield_unit?: { quantity: number; unit: string } | null;
}

export interface KitchenTicketItem {
  /** QUI-1000 — add-ons of the dish; absent on tickets from older payloads. */
  addons?: KitchenTicketAddon[];
  /**
   * QUI-655 — insumos que NO se van a usar en este plato, tal como los quito
   * quien tomo el pedido. El KDS los muestra TACHADOS en el modal de confirmacion
   * para que el cocinero vea "sin papas" sin tener que leer una nota.
   */
  exclusions?: Array<{
    component_product_id: number;
    path_recipe_ids: number[];
  }>;
  /**
   * QUI-653 — el plato va empacado para llevar. Lo decide quien toma el pedido
   * pero lo EJECUTA la cocina, asi que el flag viaja con el ticket: sin esto el
   * cocinero emplata en loza algo que debia salir en caja.
   */
  order_item?: { is_takeaway: boolean } | null;
  id: number;
  kitchen_ticket_id: number;
  order_item_id: number;
  product_id: number;
  /**
   * CP-POLLO-ARABE-727 C.4 (QUI-736) — la variante vendida viaja a cocina para
   * que "Pollo" y "Pollo Picante" no sean indistinguibles en el tablero.
   * `product_variant_id` es el FK a `product_variants`; `variant_label` es el
   * snapshot inmutable al fire (denormalizado por A.6, A.3). El include del
   * backend usa `include` sin `select`, así que ambas columnas llegan por SSE
   * automáticamente — el tipo y el template deben leerlas explícitamente.
   */
  product_variant_id?: number | null;
  variant_label?: string | null;
  quantity: number;
  /**
   * QUI-1333 — unidades canceladas desde la orden mientras la comanda sigue
   * viva: `quantity` ya es lo que queda; el tablero muestra «−N canceladas».
   */
  cancelled_quantity?: number;
  /**
   * QUI-1278 — producto que no se prepara: nace `ready` («Por entregar») y se
   * cierra con «Entregar» (`delivered`). Sin receta ni preparación.
   */
  is_delivery_only?: boolean;
  status: KitchenTicketItemStatus;
  notes?: string | null;
  product?: KitchenTicketProductRef;
}

/**
 * Restaurant Suite — KDS recipe-readiness helper. Derivación en memoria de
 * "¿este plato tiene receta activa?" sobre `product.recipes[]`, que viaja con
 * el ticket (snapshot + todo evento SSE `ticket.*`), sin un fetch por línea.
 *
 * Recetas-por-variante (paso 5): la relación es TO-MANY (una receta BASE más
 * una por variante), así que la resolución replica exactamente el guard del
 * backend `KitchenFireService.startPreparation` /
 * `resolveRecipeForVariant`:
 *   1. se consideran SÓLO las recetas con `is_active === true` (una receta
 *      inactiva de la variante no bloquea la caída a la base);
 *   2. si la línea trae `product_variant_id`, gana la receta activa con ESE
 *      `product_variant_id`;
 *   3. si esa variante no tiene la suya, cae a la receta BASE activa
 *      (`product_variant_id === null`);
 *   4. si no hay ninguna, la línea es «sin receta».
 *
 * Una línea sin receta activa bloquea la transición a `in_preparation`
 * (guard backend `KITCHEN_TICKET_NO_RECIPE`), así que el KDS lo anticipa en
 * la card en vez de esperar al clic fallido.
 */
export function itemHasActiveRecipe(item: KitchenTicketItem): boolean {
  const recipes = item.product?.recipes;
  if (!recipes?.length) return false;

  const variantId = item.product_variant_id ?? null;
  let base: { id: number; is_active: boolean } | null = null;

  for (const recipe of recipes) {
    if (recipe.is_active !== true) continue;
    if (recipe.product_variant_id == null) {
      base = recipe;
    } else if (variantId != null && recipe.product_variant_id === variantId) {
      // Receta exacta de la variante: gana sobre la base, corta la búsqueda.
      return true;
    }
  }

  return base != null;
}

/**
 * Restaurant Suite — paso 4 recetas-kds: id de la receta INACTIVA que
 * bloquea el plato, o `null` si no hay ninguna que reactivar.
 *
 * Replica la MISMA regla exacta→base→null de `itemHasActiveRecipe`, pero
 * sobre `is_active === false`: si la línea trae variante, gana la inactiva
 * con ESE `product_variant_id`; si no, cae a la BASE inactiva. El board usa
 * este id para ofrecer "Ver receta / Reactivarla" (deep-link a
 * `recipes/:id/edit`) además del "Crear receta" — sin bifurcar el predicado
 * de presencia, que sigue siendo `itemHasActiveRecipe`.
 */
export function itemInactiveRecipeId(item: KitchenTicketItem): number | null {
  const recipes = item.product?.recipes;
  if (!recipes?.length) return null;

  const variantId = item.product_variant_id ?? null;
  let baseId: number | null = null;

  for (const recipe of recipes) {
    if (recipe.is_active !== false) continue;
    if (recipe.product_variant_id == null) {
      baseId = recipe.id;
    } else if (variantId != null && recipe.product_variant_id === variantId) {
      return recipe.id;
    }
  }

  return baseId;
}

export interface KitchenTicket {
  id: number;
  store_id: number;
  order_id: number;
  /**
   * QUI-651 — el consecutivo diario es POR ESTACION: cada tablero cuenta desde 1,
   * asi cocina canta #1 y barra canta #1 el mismo dia.
   */
  daily_number?: number | null;
  /** QUI-651 — estacion que prepara este ticket. NOT NULL en la DB. */
  kds_id?: number;
  order?: {
    order_number: string;
    delivery_type: KitchenOrderDeliveryType;
    customer_alias?: string | null;
    /**
     * QUI-887 — nota global de la orden (`orders.notes`), anidada por
     * `KITCHEN_TICKET_INCLUDE`. Distinta de las notas por plato
     * (`items[].notes`): alergias generales, entrega, preparación.
     */
    notes?: string | null;
    /**
     * Nota informal de la mesa (`table_sessions.informal_notes`, QUI-898),
     * aplanada por el backend desde la última sesión de la orden.
     */
    table_note?: string | null;
    /** QUI-1366 — mesa o atención abierta: al cliente le entrega el mesero, no el KDS. */
    served_in_place?: boolean;
    /** QUI-1505 — pedido programado: cocina lo entrega solo si la tienda lo permite. */
    is_scheduled?: boolean;
    users?: { first_name: string; last_name: string } | null;
    /** HOTFIX 18-dic: mesero que abrió la orden (usuario creador). */
    users_orders_created_by?: { first_name: string | null; last_name: string | null } | null;
    /**
     * QUI-1192 — station attention that owns the order (its account fires
     * like a table). The KDS labels the ticket "Estación <nombre>".
     */
    service_session?: { id: number; station?: { id: number; name: string } | null } | null;
  } | null;
  /**
   * QUI-756 — rótulo humano de la mesa, anidado por `KITCHEN_TICKET_INCLUDE`
   * en el backend. `table_id` (el FK crudo) sigue presente para queries
   * internas, pero el card renderiza `table?.name` y cae a `#table_id`
   * como fallback defensivo si el include no viaja (snapshot legacy).
   */
  table?: { id: number; name: string } | null;
  table_id?: number | null;
  status: KitchenTicketStatus;
  fired_at: string | Date;
  /**
   * Business date (tz + ticket_closing_hour aware) assigned at fire time.
   * Drives the KDS board reset: the board shows only the current business
   * day's tickets. Serialized as an ISO string over SSE/REST (UTC midnight
   * of the local business date). Null on legacy pre-migration tickets.
   */
  business_date?: string | Date | null;
  ready_at?: string | Date | null;
  /** QUI-1329 — hora de entrega y de cancelación; null en tickets anteriores. */
  delivered_at?: string | Date | null;
  cancelled_at?: string | Date | null;
  /** QUI-1301 — cuándo se imprimió SOLA la comanda (cocina híbrida). */
  auto_printed_at?: string | Date | null;
  /**
   * QUI-1301 — solo en la respuesta de la acción que inició el ticket (cocina
   * híbrida «Al pasar a preparación»): este equipo debe imprimir la comanda.
   * El backend lo entrega una sola vez por ticket; nunca llega por SSE.
   */
  print_comanda?: boolean;
  created_at?: string | Date | null;
  updated_at?: string | Date | null;
  items: KitchenTicketItem[];
}

/**
 * QUI-1329 — un ticket entregado o cancelado del día, sin su contenido. El
 * tablero guarda todos estos índices (pesan casi nada) y solo unos pocos
 * tickets completos: de aquí salen los totales y qué falta traer.
 */
export interface KdsClosedTicketRef {
  id: number;
  kds_id?: number;
  status: 'delivered' | 'cancelled';
  business_date?: string | Date | null;
  updated_at?: string | Date | null;
  has_dishes: boolean;
  has_deliveries: boolean;
}

/**
 * SSE envelope — a tagged union over the KDS event types. The server
 * emits one of these for every state change; the KDS page reconciles
 * the current `tickets` array using the embedded `ticket` payload.
 */
export type KdsEvent =
  | {
      type: 'snapshot';
      tickets: KitchenTicket[];
      total: number;
      server_ts: number;
      window_minutes: number;
      closed?: KdsClosedTicketRef[];
      confirm_status_change?: boolean;
      deliverable_types?: KdsDeliverableTypes;
      error?: string;
    }
  | {
      /** QUI-1457 — la tienda cambió un ajuste: aplica sin recargar. */
      type: 'settings.updated';
      confirm_status_change: boolean;
      /** QUI-1505 — ausente con un servidor anterior. */
      deliverable_types?: KdsDeliverableTypes;
      ts: number;
    }
  | {
      type: 'ticket.created';
      ticket: KitchenTicket;
      ts: number;
    }
  | {
      type: 'ticket.started';
      ticket: KitchenTicket;
      ts: number;
    }
  | {
      type: 'ticket.ready';
      ticket: KitchenTicket;
      ts: number;
    }
  | {
      type: 'ticket.updated';
      ticket: KitchenTicket;
      ts: number;
      /** QUI-1458 — el plato se entregó solo al darle «Listo». */
      meta?: { auto_delivered?: boolean };
    }
  | {
      type: 'ticket.delivered';
      ticket: KitchenTicket;
      ts: number;
    }
  | {
      type: 'ticket.cancelled';
      ticket: KitchenTicket;
      ts: number;
    }
  | {
      type: 'ticket.reverted';
      ticket: KitchenTicket;
      ts: number;
    };

export interface KdsSnapshotResponse {
  tickets: KitchenTicket[];
  total: number;
  server_ts: number;
  window_minutes: number;
  /** Índice de los cerrados del día; solo si se pidió `closedLimit`. */
  closed?: KdsClosedTicketRef[];
  /** QUI-1457 — ¿la tienda pide confirmar «Iniciar» y «Listo»? */
  confirm_status_change?: boolean;
  /** QUI-1505 — qué pedidos entrega la cocina de la tienda. */
  deliverable_types?: KdsDeliverableTypes;
}

/**
 * Column definition for the KDS board. Mirrors the `pending → ready`
 * workflow. `delivered` and `cancelled` are soft columns that hold the
 * most recent closed tickets so the kitchen can see what just left —
 * kept visually distinct (green vs red) instead of mixed together.
 */
export type KdsColumn =
  | 'pending'
  | 'in_preparation'
  | 'ready'
  | 'delivered'
  | 'cancelled';

export const KDS_COLUMNS: readonly KdsColumn[] = [
  'pending',
  'in_preparation',
  'ready',
  'delivered',
  'cancelled',
] as const;
