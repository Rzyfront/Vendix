import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RecipesService, BomExplosionLine } from '../recipes/recipes.service';
import {
  BatchClaimPool,
  ResolvedBomLine,
  hasBatchLines,
  probeConsumableStock,
  resolveBatchLines,
} from '../recipes/batch-bom-resolver';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  StockValidatorService,
  StockDemandLine,
  type InsufficientStockItem,
} from '../inventory/shared/services/stock-validator.service';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  type StoreSettingsUpdatedEvent,
} from '../../../common/constants/store-settings-events';
import { RequestContextService } from '../../../common/context/request-context.service';
import { S3Service } from '../../../common/services/s3.service';
import { signProductImageUrls } from '../../../common/helpers/sign-product-images.helper';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { FireOrderItemsDto, KitchenTicketQueryDto, ResendOrderItemsDto } from './dto';
import { storeIsRestaurant } from '../../../common/helpers/industry-capabilities.helper';
import { KdsSessionsService } from '../kds/sessions/kds-sessions.service';
import { roundMoney2 } from '../taxes/utils/final-price.util';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
} from './partial-disposition.util';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { AuditResource } from '../../../common/audit/audit.service';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { bookingMarkersOf, stripBookingMarker } from '@common/utils/booking-note-marker.util';
import {
  confirmsKdsStatusChange,
  kdsDeliverableTypes,
  kitchenPanelSettings,
  type KitchenPanelSettings,
  normalizeKitchenMode,
  type HybridPrintPolicy,
  resolveHybridPrintPolicy,
  resolveKitchenMode,
  shouldAutoPrintTicket,
} from './kitchen-mode.util';
import { kdsDelivers, kdsDeliveryType, type KdsDeliverableTypes } from './kds-deliverable-types';
import type { ItemDeliveryOrigin } from '../orders/order-history/order-history.types';
import {
  loadPendingKdsDeliveryLines,
  normalizeKdsDeliveryMode,
  DELIVERY_REOPENED_ACTION,
} from './kds-delivery.util';
import {
  isHybridPaper,
  loadKitchenPaper,
  pendingPaperOf,
  placeHybridPaper,
  stationPrintsPaper,
  type KitchenPaper,
  type KitchenPaperRecord,
} from './kitchen-paper.util';
import { loadAutoDeliveryStore, requestAutoDelivery } from './auto-delivery.util';
import {
  loadRestaurantSettings,
  queueComandasInTx,
  requestKitchenPrint,
} from './kitchen-auto-fire.util';
import { resolveKitchenBusinessDate } from './kitchen-business-date.util';
import {
  kitchenTicketRevertTimes,
  kitchenTicketStatusTimes,
} from './kitchen-ticket-times.util';
import { closeSupersededKitchenRows } from './kitchen-superseded-rows.util';
import {
  LATEST_TABLE_SESSION_NOTE_SELECT,
  projectTicketTableNotes,
} from './kitchen-table-note.util';
import { stripTicketItemBookingMarkers } from './kitchen-ticket-item-notes.util';
import type { UomRef } from '../../../common/money-kernel/uom-conversion';
import { costLayerUnits } from '../inventory/shared/helpers/cost-layer-units.helper';
import { ACTIVE_SERVICE_SESSION_STATUSES } from '../service-sessions/utils/session-status.util';
import {
  ConsumptionLine,
  addonServedInYieldUnit,
  addonServedQuantity,
  createBatchAwareExploders,
  expandProduction,
  sameUomCode,
} from './addon-consumption';

/**
 * QUI-1000 — una adición vendida tal como la muestran los modales de envío y
 * de verificación. `quantity` es lo que de verdad se sirve en la línea
 * (`per_unit` ya multiplicado por la cantidad), en `uom` cuando la hay.
 */
export interface KitchenPreviewAddon {
  group_name: string;
  option_name: string;
  quantity: number;
  uom: string | null;
  note: string | null;
}

/**
 * Puerto mínimo de OrderFlowService que necesita cocina para mantener
 * sincronizada la cancelación entre KDS y orden. Se define local (y se resuelve
 * perezosamente con ModuleRef) porque OrderFlowModule ya importa
 * KitchenFireModule: inyectar OrderFlowService directo crearía un ciclo.
 */
export interface KitchenOrderSyncPort {
  isOrderPaidForKitchenCancel(orderId: number, client?: any): Promise<boolean>;
  /** QUI-1210 — throws when the order is a credit sale with an abono. */
  assertNoCreditAbono(client: any, orderId: number, storeId: number): Promise<void>;
  /** QUI-1278 — la entrega de un ítem desde la orden/mesa (inventario incluido). */
  deliverOrderItem(
    orderId: number,
    orderItemId: number,
    opts?: { returnOrder?: boolean; from?: ItemDeliveryOrigin; stationName?: string | null },
  ): Promise<unknown>;
  cancelItemsFromKitchenInTx(
    tx: any,
    params: {
      orderId: number;
      orderItemIds: number[];
      disposition: 'reuse' | 'waste';
      reason: string;
      ticketId: number;
      wasPending: boolean;
      readyOrderItemIds?: number[];
    },
    /** Lo que se ejecuta después del commit, si hay algo. */
  ): Promise<(() => void) | void>;
}

/** Historical delivered_* values are read-only aliases of the canonical decisions. */
const POST_CANCEL_REMAKE_TYPES = new Set([
  'after_fire_reused', 'after_fire_waste',
  'delivered_restock', 'delivered_waste',
]);
const TERMINAL_FIRE_ORDER_STATES = new Set([
  'cancelled',
  'refunded',
  'shipped',
  'delivered',
  'finished',
]);

export function isPostCancelRemake(
  state: string | null | undefined,
  reason: string,
  items: ReadonlyArray<{ cancellation_type: string | null }>,
): boolean {
  return state === 'cancelled' && reason === 'remake_dish' &&
    items.length > 0 && items.every((it) => POST_CANCEL_REMAKE_TYPES.has(it.cancellation_type ?? ''));
}

export function isWasteRemakeType(type: string | null): boolean {
  return type === 'after_fire_waste' || type === 'delivered_waste';
}

/**
 * QUI-1000 — add-on columns the fire needs (consumption) and the KDS ticket
 * shows (name, quantity, note). Add-ons are immutable once sold, so they are
 * read together with the order items instead of inside the transaction.
 */
const ADDON_OPTION_SELECT = {
  id: true,
  group_name: true,
  option_name: true,
  scope: true,
  component_type: true,
  component_product_id: true,
  component_variant_id: true,
  quantity: true,
  uom: true,
  note: true,
} satisfies Prisma.order_item_optionsSelect;

export type FireAddonOption = {
  scope: 'per_unit' | 'per_line';
  component_type: 'ingredient' | 'recipe' | 'product';
  component_product_id: number;
  component_variant_id: number | null;
  quantity: any;
  uom?: string | null;
  /** Snapshot name, so a unit error names the add-on (QUI-1000 R5). */
  option_name?: string | null;
};

/**
 * Single source of truth for the kitchen-ticket payload shape returned to
 * the KDS / POS. Exposes the parent order code (`order.order_number`) plus
 * the per-item product summary. Used by all four ticket read paths so the
 * contract stays consistent (`daily_number` lives on the ticket row).
 */
const KITCHEN_TICKET_INCLUDE = {
  order: {
    select: {
      order_number: true,
      delivery_type: true,
      customer_alias: true,
      // QUI-887 — nota global de la orden para el KDS (alergias, entrega,
      // preparación). Viaja en el snapshot y en todos los SSE porque cada
      // lectura de ticket usa este include.
      notes: true,
      // Nota informal de la mesa (QUI-898): llega a cocina como las demás
      // notas. `signTicketPayload` la aplana a `order.table_note`.
      table_sessions: LATEST_TABLE_SESSION_NOTE_SELECT,
      // QUI-1192: a station attention fires its account like a table; the KDS
      // labels the ticket with the station name ("Estación Billar 2").
      service_session: {
        select: { id: true, status: true, station: { select: { id: true, name: true } } },
      },
      // QUI-1505: se aplana a `order.is_scheduled` (`projectTicketTableNotes`).
      fulfillment_schedule: { select: { status: true } },
      users: { select: { first_name: true, last_name: true } },
      // HOTFIX 18-dic: mesero que abrió la orden (se muestra en el ticket KDS).
      users_orders_created_by: { select: { first_name: true, last_name: true } },
    },
  },
  // QUI-756 — anidar `table.name` (rótulo humano, ej. "Mesa 2") para que el KDS
  // muestre el nombre y no el FK. `kitchen_tickets.table_id` es PK autoincrement
  // de `tables.id` (sin columna `number` separada); sólo con el include el frontend
  // puede renderizar "Mesa 2" en lugar de "Mesa 18". El `select` limita al par
  // {id, name} para no inflar la columna SSE.
  table: { select: { id: true, name: true } },
  items: {
    orderBy: { id: 'asc' },
    include: {
      // QUI-655 — las exclusiones viajan CON el ticket para que el KDS pueda
      // mostrar tachado lo que el mesero quito al pedir, sin una segunda llamada.
      exclusions: {
        select: { component_product_id: true, path_recipe_ids: true },
      },
      // QUI-653 — "para llevar" viaja con el ticket porque QUIEN EMPACA es la
      // cocina, no el mesero. El flag vivia en `order_items` y se mostraba en la
      // fila de la mesa, pero el KDS nunca lo veia: el plato se servia en loza y
      // el dato solo existia del lado que no lo ejecuta.
      order_item: {
        select: {
          is_takeaway: true,
          // QUI-1000 — the add-ons of the dish travel with the ticket.
          // `signTicketPayload` turns them into `addons` (image, recipe).
          order_item_options: { select: ADDON_OPTION_SELECT, orderBy: { id: 'asc' } },
        },
      },
      product: {
        select: {
          id: true,
          name: true,
          sku: true,
          description: true,
          stock_unit: true,
          preparation_time_minutes: true,
          // Ficha del plato en el KDS: la cocina reconoce el plato por su foto
          // mas rapido que por el nombre. `take: 1` con `is_main` primero
          // mantiene el payload SSE acotado (una sola URL por linea).
          product_images: {
            select: { id: true, image_url: true, is_main: true, alt_text: true },
            orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
            take: 1,
          },
          // Restaurant Suite — KDS recipe-readiness: nest the recipes so every
          // ticket read path (snapshot + all `ticket.*` SSE events use this
          // single include) carries whether the dish has an ACTIVE recipe.
          // Recetas-por-variante (paso 5): `products.recipes` es TO-MANY (una
          // base + una por variante). Los lectores de solo-lectura resuelven
          // por par `(product_id, product_variant_id)` con caída a la base;
          // el include lleva `product_variant_id` para que esa resolución sea
          // en memoria, sin re-consultar `recipes` por línea. `startPreparation`
          // NO usa este snapshot: re-lee la tabla fresca (plan recetas-kds
          // paso 2) para liberar tickets creados antes de reactivar/crear.
          recipes: {
            select: { id: true, is_active: true, product_variant_id: true },
          },
        },
      },
    },
  },
} satisfies Prisma.kitchen_ticketsInclude;

/** QUI-1329 — ticket cerrado del día, solo con lo que el tablero necesita para contarlo. */
export interface KdsClosedTicketRef {
  id: number;
  kds_id: number;
  status: 'delivered' | 'cancelled';
  business_date: Date | null;
  updated_at: Date | null;
  /** Tiene platos que se cocinan / líneas «Por entregar» (filtros del tablero). */
  has_dishes: boolean;
  has_deliveries: boolean;
}

/** Ids que pasan de los `limit` más recientes de su estación y estado. */
export function olderClosedTicketIds(
  refs: readonly KdsClosedTicketRef[],
  limit: number,
): number[] {
  const seen = new Map<string, number>();
  return refs
    .filter((ref) => {
      const key = `${ref.kds_id}:${ref.status}`;
      const position = seen.get(key) ?? 0;
      seen.set(key, position + 1);
      return position >= limit;
    })
    .map((ref) => ref.id);
}

/**
 * Result of {@link KitchenFireService.fireOrderItems}. Returned to the
 * controller and (eventually) the POS UI to confirm the fire was
 * accepted and which items were actually consumed.
 */
export interface FireOrderItemsResult {
  /** Ticket primario (estacion de menor id). Lo consumen 6 llamadores externos. */
  kitchen_ticket_id: number;
  /** QUI-651 — un id por estacion involucrada en el envio. */
  kitchen_ticket_ids: number[];
  order_id: number;
  fired_item_ids: number[];
  skipped_item_ids: number[];
  cogs_total: number;
  consumed_line_count: number;
  /** QUI-1507 — solo salió papel; ningún estado cambió. */
  paper_only?: true;
  /**
   * docs/plans/no-overselling-stock-guard-plan.md step 9 — present ONLY when
   * the store's "Permitir sobre-uso de insumos" switch was ON and at least
   * one tracked ingredient was short. Additive: absent (never an empty
   * array) on the strict/default path.
   */
  stock_warnings?: InsufficientStockItem[];
}

/** QUI-1278 — lo que dejó un envío de líneas «Por entregar». */
export interface KdsDeliverySendResult {
  /** Tickets nuevos (estaciones sin ticket en este envío): avisar por SSE tras el commit. */
  createdTicketIds: number[];
  /** Tickets del fire a los que se unieron líneas de la misma estación. */
  joinedTicketIds: number[];
  /** Líneas enviadas. */
  orderItemIds: number[];
  /** Ajustes de la tienda leídos aquí, para que quien llama no los lea otra vez. */
  settings?: unknown;
  /**
   * QUI-1507 — líneas que salen en la hoja sin prepararse. No dejan la orden
   * esperando ni cambian su entrega. En híbrida una línea puede estar también en
   * `orderItemIds`: va a la pantalla y al papel, cada una por su ajuste (QUI-1518).
   */
  paperItemIds?: number[];
}

/**
 * QUI-1000 — extra work that must commit or roll back together with the fire
 * (the agenda's "Enviar a cocina" moves the schedule to `in_production`).
 * Callbacks pushed to `afterCommit` run once the transaction has committed.
 */
export interface FireOrderItemsOptions {
  withinTx?: (tx: Prisma.TransactionClient, afterCommit: Array<() => void>) => Promise<void>;
  /** QUI-1484 — lo envía el servidor (envío automático, Vex): ninguna pantalla imprime. */
  fromServer?: boolean;
}

/**
 * Plan KDS fire-flows (B2): the pre-exploded context the caller has already
 * resolved OUTSIDE the transaction (recipes, BOM, default locations,
 * business date, partition into prepared/recipe-less). The fire-in-tx
 * core receives this as input so the same atomic body can be reused from
 * the auto-fire paths (POS payment / table close / split) without
 * re-running the pre-explosion. The caller is responsible for
 * scoping the catalog reads to the right tenant.
 */
export interface PreExplodedFireContext {
  order: {
    id: number;
    order_number: string;
    /** Public manual fire only; internal POS/table/resend callers omit it. */
    enforceManualEligibility?: boolean;
    /**
     * C.3 QUI-733 — id de la mesa de la sesión ABIERTA del pedido, si la hay.
     * Se resuelve ANTES de la transacción y se estampa en
     * `kitchen_tickets.table_id` al crear el ticket. Null para pedidos sin
     * mesa (mostrador / delivery) — el ticket no se rompe, solo pierde el dato.
     */
    table_id?: number | null;
  };
  firedItemIds: number[];
  skippedItemIds: number[];
  /**
   * Resend only (waste re-cook, post-cancel remake): the fired lines are
   * cancelled by design, so the claim must not filter on `cancelled_at`.
   */
  includeCancelled?: boolean;
  /**
   * Resend only: lines whose add-on marker the resend has just reset. Their
   * add-ons are consumed even when the scheduled production already ran
   * (`schedule.produced_at`), which otherwise short-circuits the plan.
   */
  reconsumeAddonItemIds?: number[];
  preparedItems: Array<{
    orderItem: {
      id: number;
      product_id: number | null;
      product_name: string;
      quantity: any;
      // QUI-651 — el contexto ya arrastra el producto; se declara solo lo que
      // el ruteo necesita. `kds_id` null significa "KDS por defecto".
      products?: { kds_id: number | null } | null;
      // CP-POLLO-ARABE-727 A.6 — la variante vendida viaja al ticket de cocina.
      // `product_variant_id` viene de `order_items`; `variant_attributes` /
      // `variant_sku` / `product_variants.name` alimentan el snapshot
      // `variant_label`.
      product_variant_id?: number | null;
      variant_attributes?: string | null;
      variant_sku?: string | null;
      product_variants?: { product_id: number; name: string | null } | null;
      /** QUI-1000 — add-ons consumed together with the dish. */
      order_item_options?: FireAddonOption[];
    };
    recipeId: number;
    bomLines: BomExplosionLine[];
  }>;
  recipeLessItems: Array<{
    id: number;
    product_id: number | null;
    product_name: string;
    quantity: any;
    // CP-POLLO-ARABE-727 A.6 — mismo arrastre de variante que `preparedItems`.
    products?: { kds_id: number | null; _count?: { product_variants?: number } } | null;
    product_variant_id?: number | null;
    variant_attributes?: string | null;
    variant_sku?: string | null;
    product_variants?: { product_id: number; name: string | null } | null;
    /** QUI-1000 — add-ons consumed together with the dish. */
    order_item_options?: FireAddonOption[];
  }>;
  locationByProduct: Map<number, number>;
  businessDate: string;
  user_id?: number;
  /**
   * QUI-655 — componentes excluidos por `order_item_id`, tal como los confirmo
   * el modal de cocina. Ausente o vacio equivale a "todos los componentes
   * marcados", que es el comportamiento previo al ticket.
   */
  exclusionsByOrderItem?: Map<number, number[]>;
  /**
   * Notas de preparación actualizadas por `order_item_id` al confirmar el envío.
   */
  itemNotesByOrderItem?: Map<number, string>;
  /**
   * No-overselling guard (plan step 6) — `true` when the caller (the public
   * `fireOrderItems`) already ran `assertIngredientsAvailable` against this
   * EXACT demand moments earlier, outside the transaction, so
   * `fireOrderItemsInTx` skips the redundant re-query. Callers that invoke
   * `fireOrderItemsInTx` directly (POS auto-fire, table close-out, split)
   * never set this — they get the in-tx check.
   */
  skipIngredientCheck?: boolean;
  /**
   * docs/plans/no-overselling-stock-guard-plan.md step 9 — the store's
   * resolved "Permitir sobre-uso de insumos" policy, when the caller already
   * resolved it OUTSIDE the transaction (the public `fireOrderItems`, paired
   * with `skipIngredientCheck: true`). When omitted, `fireOrderItemsInTx`
   * resolves it itself via `StockValidatorService.resolveInventoryPolicy`
   * inside the passed-in `tx` — so direct callers (POS auto-fire, table
   * close-out, split) get correct behavior without having to know about
   * this flag.
   */
  allowIngredientOveruse?: boolean;
  /**
   * docs/plans/no-overselling-stock-guard-plan.md step 9 — shortage items
   * already collected by the caller's OWN pre-tx `assertIngredientsAvailable`
   * call (paired with `skipIngredientCheck: true`), so `fireOrderItemsInTx`
   * can surface them on its return without re-running the query.
   */
  preCheckedStockWarnings?: InsufficientStockItem[];
  /**
   * Historial de orden — extras del evento `kitchen_fired` que
   * `fireOrderItemsInTx` registra en `order_events`. Solo el resend (camino
   * waste/remake) lo fija, con `resend: true`; el fire normal y los auto-fire
   * lo omiten.
   */
  historyExtras?: { resend: true; reason?: string };
  /** QUI-1484 — ver `FireOrderItemsOptions.fromServer`. */
  fromServer?: boolean;
}

/**
 * Shape of the events we push to the KDS stream (`kitchen:{store_id}`).
 * Kept loose (`string`) so the same envelope carries snapshot, lifecycle,
 * and ping messages without TS narrowing headaches.
 */
export interface KdsSseEvent {
  type:
    | 'snapshot'
    | 'ticket.created'
    | 'ticket.started'
    | 'ticket.ready'
    | 'ticket.updated'
    | 'ticket.delivered'
    | 'ticket.cancelled'
    | 'ticket.reverted'
    | 'settings.updated'
    | 'ping';
  /** QUI-1457 — solo en `settings.updated`. */
  confirm_status_change?: boolean;
  /** QUI-1505 — solo en `settings.updated`: qué pedidos entrega la cocina. */
  deliverable_types?: KdsDeliverableTypes;
  /** QUI-1484 — solo en `settings.updated`: lo aplica cada panel abierto. */
  kitchen?: KitchenPanelSettings | null;
  ticket?: any;
  tickets?: any[];
  ts?: number;
  meta?: Record<string, any>;
}

/**
 * KitchenFireService
 *
 * Fase D of the Restaurant Suite — the seam that moves inventory consume
 * and COGS recognition from "at payment" to "at fire" (the moment the
 * kitchen receives the order). The retail flow stays untouched: only
 * items flagged as `prepared` with an active recipe are exploded.
 *
 * For each fire-able order_item we:
 *  1. Resolve the active recipe for the product and call
 *     `RecipesService.explodeBom(recipeId)` to flatten the BOM (resolves
 *     sub-recipes recursively, applying merma + yield at every level).
 *  2. For each leaf line, call `StockLevelManager.updateStock` with
 *     `movement_type='consumption'` and a negative `quantity_change` so
 *     the existing FIFO machinery in `calculateAndConsumeMovementCost`
 *     consumes the appropriate cost layers and returns a per-line
 *     `cost_snapshot.total_cost`.
 *  3. Sum those per-line costs to derive the total COGS for the fire.
 *  4. Mark `order_items.inventory_consumed_at_fire=true` on the fired
 *     items (idempotency flag).
 *  5. Create one `kitchen_tickets` row + one `kitchen_ticket_items` row
 *     per fired order_item (prepares the KDS stream for Fase F).
 *  6. Emit `kitchen.fired` with the snapshot — `AccountingEventsListener`
 *     delegates to `AutoEntryService.onKitchenFired` for the balanced
 *     DR 6135 / CR 1435 entry.
 *
 * Atomicity: all of the above runs inside a single Prisma `$transaction`.
 * If any step fails the whole fire rolls back. The `kitchen.fired` event
 * is emitted AFTER the transaction commits so accounting failures never
 * re-trigger stock changes.
 *
 * Skipped items (non-prepared, no recipe, already-consumed) are returned
 * in `skipped_item_ids` for caller visibility. If EVERY item is skipped
 * the call is rejected with `KITCHEN_FIRE_ALL_ALREADY_CONSUMED`.
 */
@Injectable()
export class KitchenFireService {
  private readonly logger = new Logger(KitchenFireService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly recipesService: RecipesService,
    private readonly stockLevelManager: StockLevelManager,
    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
    // step 6) — tracked ingredients are validated BEFORE being consumed.
    private readonly stockValidatorService: StockValidatorService,
    private readonly eventEmitter: EventEmitter2,
    private readonly sseService: NotificationsSseService,
    private readonly kdsSessionsService: KdsSessionsService,
    // Historial de orden (`order_events`): opcional como en los demás
    // escritores (OrderFlowService) — sin él el fire funciona igual y los
    // specs que construyen el servicio a mano no necesitan cablearlo.
    @Optional() private readonly orderHistoryService?: OrderHistoryService,
    @Optional() private readonly autoEntryService?: AutoEntryService,
    // Resolución perezosa de OrderFlowService (ver `KitchenOrderSyncPort`).
    @Optional() private readonly moduleRef?: ModuleRef,
    // Firma `product_images.image_url` (key de S3) de cada ticket que sale por
    // REST o SSE. Opcional solo para que los specs posicionales no cambien; en
    // runtime lo provee S3Module (importado en KitchenFireModule).
    @Optional() private readonly s3Service?: S3Service,
  ) {}

  /**
   * Resuelve OrderFlowService en tiempo de llamada. El `require` es perezoso a
   * propósito: order-flow.service importa este archivo, y un import estático
   * dejaría `KitchenFireService` en `undefined` al emitir el metadata de DI.
   * Devuelve null si no se puede resolver (el llamador decide fail-closed).
   */
  private resolveOrderSync(): KitchenOrderSyncPort | null {
    if (!this.moduleRef) return null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { OrderFlowService } = require('../orders/order-flow/order-flow.service');
      return (this.moduleRef.get(OrderFlowService, { strict: false }) as KitchenOrderSyncPort) ?? null;
    } catch (err) {
      this.logger.error('No se pudo resolver OrderFlowService desde cocina', err as Error);
      return null;
    }
  }

  /**
   * Registra `kitchen_fired` en `order_events` DENTRO del `tx` que creó los
   * tickets: si el fire hace rollback, el evento nunca existió. No-op sin
   * tickets o sin `OrderHistoryService` cableado.
   */
  private async recordKitchenFiredEvent(
    tx: Prisma.TransactionClient,
    evt: {
      orderId: number;
      storeId: number;
      ticketIds: number[];
      orderItemIds: number[];
      kdsIds: number[];
      extras?: Record<string, Prisma.InputJsonValue>;
    },
  ): Promise<void> {
    if (!this.orderHistoryService || evt.ticketIds.length === 0) return;
    await this.orderHistoryService.record(tx, {
      orderId: evt.orderId,
      storeId: evt.storeId,
      organizationId: RequestContextService.getContext()?.organization_id ?? null,
      type: 'kitchen_fired',
      payload: {
        ticket_ids: evt.ticketIds,
        order_item_ids: evt.orderItemIds,
        kds_ids: evt.kdsIds,
        ...(evt.extras ?? {}),
      },
    });
  }

  /** Fecha de negocio 'YYYY-MM-DD' en tz de la tienda, desplazada por la hora de corte (default 3 AM → un ticket a la 1 AM cuenta para el día anterior). Configurable vía store_settings.settings.operations.ticket_closing_hour (con fallback legado a restaurant_ops.business_day_cutoff_hour). */
  private async getBusinessDate(store_id: number): Promise<string> {
    return resolveKitchenBusinessDate(await this.readStoreSettings(store_id), new Date());
  }

  private async readStoreSettings(store_id: number): Promise<unknown> {
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id }, select: { settings: true },
    });
    return row?.settings;
  }

  /**
   * QUI-1457 — los tableros abiertos aplican el ajuste sin recargar. Sin alcance de
   * tienda a propósito: también guardan los ajustes la organización y Vendix, y
   * `store_id` viene del propio guardado. Un guardado masivo (`lazy`) no se avisa:
   * cada tablero lo toma en su próxima foto.
   */
  @OnEvent(STORE_SETTINGS_UPDATED_EVENT)
  async onStoreSettingsUpdated(event: StoreSettingsUpdatedEvent): Promise<void> {
    if (!event?.store_id || event.lazy) return;
    try {
      const row = await this.prisma.withoutScope().store_settings.findUnique({
        where: { store_id: event.store_id },
        select: { settings: true },
      });
      this.pushKitchenEvent(event.store_id, {
        type: 'settings.updated',
        confirm_status_change: confirmsKdsStatusChange(row?.settings),
        deliverable_types: kdsDeliverableTypes(row?.settings),
        kitchen: kitchenPanelSettings(row?.settings),
        ts: Date.now(),
      });
    } catch (err) {
      this.logger.warn(
        `KDS settings of store ${event.store_id} not announced: ${(err as Error).message}`,
      );
    }
  }

  /**
   * QUI-990 — an exclusion confirmed in the modal may name an ingredient that
   * lives INSIDE a batch-produced preparation (the modal shows the full
   * explosion). The batch-aware BOM holds that preparation as a single leaf, so
   * the exclusion would not belong to it. For such an item the batch stock
   * cannot be used as-is ("sin harina" cannot come from a ready Bizcocho): it
   * falls back to the full explosion, exactly as before QUI-990, so the
   * exclusion is honored and the fire is not rejected. Items are updated in
   * place; items without such exclusions keep the batch-aware BOM.
   */
  private async applyBatchExclusionFallback(
    items: Array<{ orderItem: { id: number }; recipeId: number; bomLines: BomExplosionLine[] }>,
    exclusionsByOrderItem: Map<number, number[]>,
    tx: Prisma.TransactionClient | undefined,
  ): Promise<void> {
    for (const item of items) {
      if (!item.bomLines.some((l) => l.batch_recipe_id != null)) continue;
      const excluded = exclusionsByOrderItem.get(item.orderItem.id) ?? [];
      const leafIds = new Set(item.bomLines.map((l) => l.component_product_id));
      if (!excluded.some((id) => !leafIds.has(id))) continue;
      item.bomLines = await this.recipesService.explodeBom(
        item.recipeId,
        { [item.recipeId]: 1 },
        tx,
      );
    }
  }

  /**
   * QUI-990 — resolves batch-produced leaves for the items about to be consumed
   * or checked. Items whose effective BOM has no batch leaf are left out of the
   * result, so they keep the exact pre-QUI-990 path. Items are resolved one
   * after another against the shared `pool`, so two lines of the same fire
   * cannot both take the same batch stock. Stock is read through the guard's own
   * source, capped at the location the line consumes from (`probeConsumableStock`).
   */
  private async resolveBatchForItems(
    items: Array<{
      orderItem: { id: number; quantity: any };
      bomLines: BomExplosionLine[];
    }>,
    exclusionsByOrderItem: Map<number, number[]>,
    tx: Prisma.TransactionClient | undefined,
    pool: BatchClaimPool,
  ): Promise<Map<number, ResolvedBomLine[]>> {
    const resolvedByItem = new Map<number, ResolvedBomLine[]>();
    const deps = {
      getAvailable: (productId: number) =>
        probeConsumableStock(this.stockValidatorService, this.stockLevelManager, productId, tx),
      explode: (recipeId: number, units: number) =>
        this.recipesService.explodeBom(recipeId, { [recipeId]: units }, tx, {
          stopAtBatchProduced: true,
        }),
    };
    for (const { orderItem, bomLines } of items) {
      const orderQty = Number(orderItem.quantity || 0);
      if (!Number.isFinite(orderQty) || orderQty <= 0) continue;
      const excluded = exclusionsByOrderItem.get(orderItem.id);
      const excludedSet = excluded && excluded.length > 0 ? new Set(excluded) : null;
      const effective = excludedSet
        ? bomLines.filter((l) => !excludedSet.has(l.component_product_id))
        : bomLines;
      if (!hasBatchLines(effective)) continue;
      resolvedByItem.set(
        orderItem.id,
        await resolveBatchLines(effective, orderQty, pool, deps),
      );
    }
    return resolvedByItem;
  }

  /**
   * S7 (release #1134) — sum-then-round within one fire, per dish
   * (product + variant) and leaf, the same grouping production uses (one
   * production order per product + variant, rounding the component of the
   * summed quantity). Each line gets `round(cumulative) - alreadyAllocated`,
   * so the total moved equals `round(sum)` instead of the sum of per-line
   * roundings (0.5 + 0.5 of a dish used to give 1 + 1 = 2 instead of 1).
   */
  private allocateRoundedQty(
    acc: Map<string, { raw: number; allocated: number }>,
    orderItem: { product_id?: number | null; product_variant_id?: number | null },
    componentProductId: number,
    quantity: number,
  ): number {
    if (!Number.isFinite(quantity) || quantity <= 0) return 0;
    const key = `${orderItem.product_id ?? ''}:${orderItem.product_variant_id ?? ''}:${componentProductId}`;
    const entry = acc.get(key) ?? { raw: 0, allocated: 0 };
    entry.raw += quantity;
    const delta = Math.round(entry.raw) - entry.allocated;
    entry.allocated += delta;
    acc.set(key, entry);
    return delta;
  }

  /**
   * No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
   * step 6) — flattens the ALREADY-EXPLODED BOM of every prepared item being
   * fired into ingredient demand lines, net of confirmed exclusions
   * (QUI-655). Pure/no DB access: reused verbatim by the pre-tx check in
   * `fireOrderItems` and the in-tx check in `fireOrderItemsInTx` so both can
   * never diverge on what is actually about to be consumed.
   *
   * `used_by` carries the dish name so a shared ingredient's error names
   * every dish demanding it (`StockValidatorService.assertIngredientsAvailable`
   * sums the demand per ingredient across all dishes before deciding).
   */
  private buildIngredientDemandLines(
    items: Array<{
      orderItem: {
        id: number;
        quantity: any;
        product_name: string;
        product_id?: number | null;
        product_variant_id?: number | null;
      };
      bomLines: BomExplosionLine[];
    }>,
    exclusionsByOrderItem: Map<number, number[]>,
    /** QUI-990 — lines already resolved against batch stock (absolute quantities). */
    resolvedByItem?: Map<number, ResolvedBomLine[]>,
  ): StockDemandLine[] {
    const demands: StockDemandLine[] = [];
    const rounding = new Map<string, { raw: number; allocated: number }>();
    for (const { orderItem, bomLines } of items) {
      const orderQty = Number(orderItem.quantity || 0);
      if (!Number.isFinite(orderQty) || orderQty <= 0) continue;
      const resolved = resolvedByItem?.get(orderItem.id);
      if (resolved) {
        for (const line of resolved) {
          const consumedQty = Math.round(line.quantity);
          if (!Number.isFinite(consumedQty) || consumedQty <= 0) continue;
          demands.push({
            product_id: line.component_product_id,
            quantity: consumedQty,
            used_by: orderItem.product_name,
          });
        }
        continue;
      }
      const excluded = exclusionsByOrderItem.get(orderItem.id);
      const excludedSet = excluded && excluded.length > 0 ? new Set(excluded) : null;
      const effectiveBomLines = excludedSet
        ? bomLines.filter((l) => !excludedSet.has(l.component_product_id))
        : bomLines;
      for (const line of effectiveBomLines) {
        const consumedQty = this.allocateRoundedQty(
          rounding,
          orderItem,
          line.component_product_id,
          line.quantity * orderQty,
        );
        if (!Number.isFinite(consumedQty) || consumedQty <= 0) continue;
        demands.push({
          product_id: line.component_product_id,
          quantity: consumedQty,
          used_by: orderItem.product_name,
        });
      }
    }
    return demands;
  }

  // ---------------------------------------------------------------- fire
  async fireOrderItems(
    dto: FireOrderItemsDto,
    opts?: FireOrderItemsOptions,
  ): Promise<FireOrderItemsResult> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const organization_id = context?.organization_id;
    const user_id = context?.user_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // ------------------------------------------------------------- QUI-655
    // PARTICION DE LINEA POR PREPARACION, antes de cualquier explosion de BOM.
    //
    // Se hace ACA y no mas abajo a proposito: `prepareFireContext` explota la
    // receta multiplicando por la cantidad de la linea, asi que si la particion
    // ocurriera despues habria que rehacer la explosion. Partiendo primero, todo
    // el pipeline aguas abajo (explosion, consumo, COGS, tickets, impresion)
    // sigue viendo lineas HOMOGENEAS y no cambia una sola linea de codigo.
    //
    // Eso es exactamente el argumento por el que se eligio partir sobre
    // `unit_index`: la invariante "una linea = una especificacion de preparacion"
    // se preserva en vez de romperse en cuatro lugares.
    const { orderItemIds: effectiveItemIds, exclusions: remappedExclusions } =
      await this.splitLinesForExclusions(dto);

    // Plan KDS fire-flows (B8): gate the manual fire endpoint to
    // `restaurant` stores. Non-restaurant stores don't have a kitchen;
    // allowing fire would create kitchen_tickets rows for them and
    // (downstream) surprise the kitchen module. The auto-fire path in
    // PaymentsService is gated the same way.
    const storeIndustries = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { industries: true },
    });
    if (!storeIsRestaurant(storeIndustries?.industries)) {
      throw new VendixHttpException(ErrorCodes.RESTAURANT_NOT_ENABLED);
    }

    // 1. Load the order header + the requested items, scope-safe.
    const order = await this.prisma.orders.findFirst({
      where: { id: dto.order_id, store_id },
      select: {
        id: true,
        store_id: true,
        state: true,
        order_number: true,
        // C.3 QUI-733 — la sesión de mesa ABIERTA (closed_at IS NULL) del pedido,
        // para estampar `kitchen_tickets.table_id` al fire. `orders` no tiene
        // `table_session_id`: la relación vive al revés (table_sessions.order_id).
        // La más reciente; el índice one_open_per_table (A.3) garantiza una sola.
        table_sessions: {
          orderBy: { opened_at: 'desc' },
          take: 1,
          select: { id: true, table_id: true },
        },
        order_items: {
          // Una linea cancelada (`cancelled_at`) nunca se dispara: ni consume
          // insumos ni llega a cocina (orden #8513, item 26421 cancelado
          // before_fire y disparado igual). Si todas estan canceladas, queda
          // vacio y aplica KITCHEN_FIRE_ITEM_NOT_FOUND.
          where: { id: { in: effectiveItemIds }, cancelled_at: null },
          include: {
            products: {
              select: {
                id: true,
                name: true,
                product_type: true,
                track_inventory: true,
                store_id: true,
                // QUI-651 — estacion destino del plato. NULL => KDS por defecto.
                kds_id: true,
                // CP-POLLO-ARABE-727 A.6 — para detectar "producto con variantes
                // y fire sin variante" (`logger.warn`, única señal del riesgo de
                // inventario descuadrado).
                _count: { select: { product_variants: true } },
              },
            },
            // CP-POLLO-ARABE-727 A.6 — la variante vendida se estampa en el ticket
            // de cocina. Se incluye para derivar `variant_label` (snapshot inmutable
            // del nombre) y validar en fire-time que la variante pertenece al
            // producto (ERR-15, PRODUCT_VARIANT_MISMATCH). A.7 nota que cualquier
            // consulta extra debe ir por `client`; esta va DENTRO del include (un
            // JOIN, no un round-trip adicional), así que no agrega N+1.
            product_variants: {
              select: { id: true, name: true, product_id: true },
            },
            // QUI-1000 — add-ons are consumed together with the dish.
            order_item_options: { select: ADDON_OPTION_SELECT },
          },
        },
      },
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ORDER_NOT_FOUND);
    }
    if (!order.order_items || order.order_items.length === 0) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ITEM_NOT_FOUND);
    }

    // This public method is the manual fire endpoint. Internal callers such as
    // POS auto-fire and explicit resend use fireOrderItemsInTx directly and
    // retain their own eligibility rules.
    if (TERMINAL_FIRE_ORDER_STATES.has(order.state)) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_FIRE_NOT_ELIGIBLE_001,
        `No se puede enviar a cocina una orden ${order.state}`,
      );
    }

    // 2. Partition items into fireable vs skipped.
    const firedItemIds: number[] = [];
    const skippedItemIds: number[] = [];
    for (const item of order.order_items) {
      // QUI-999: a line the matrix sends to stock or to production is not a
      // kitchen line at all; like any non-prepared line it is omitted silently
      // so a mixed table (dish + soda) still fires the dish. Legacy lines
      // (destination NULL) keep rejecting an explicit `skip_kds`.
      const destination = (item as { fulfillment_destination?: string | null })
        .fulfillment_destination;
      if (destination === 'stock' || destination === 'production') {
        skippedItemIds.push(item.id);
        continue;
      }
      if (item.skip_kds) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_FIRE_NOT_ELIGIBLE_001,
          `El item #${item.id} está marcado para omitir cocina`,
        );
      }
      if (item.inventory_consumed_at_fire) {
        skippedItemIds.push(item.id);
        continue;
      }
      if (
        !item.product_id ||
        !item.products ||
        item.products.product_type !== 'prepared'
      ) {
        // Not a `prepared` — no recipe to explode. Skip silently; the
        // payment path will still consume it for the retail flow.
        skippedItemIds.push(item.id);
        continue;
      }
      // CP-POLLO-ARABE-727 A.6 — ERR-15 en fire-time: la variante que se va a
      // estampar en `kitchen_ticket_items` tiene que pertenecer al producto. Si
      // declara una variante ajena, el ticket mostraría una especificación de
      // otro plato y el inventario quedaría descuadrado — se falla fuerte antes
      // de crear el ticket. (C.4 cubre los write-sites upstream; esta capa el fire.)
      this.assertVariantBelongsToProduct(item);
      // CP-POLLO-ARABE-727 A.6 — única señal del riesgo contable más grave del
      // plan: un plato con variantes llegando al fire SIN variante vendida.
      this.warnMissingVariantIdForProduct(item);
      firedItemIds.push(item.id);
    }

    if (firedItemIds.length === 0) {
      // QUI-1278 — sin platos en la selección, pero puede haber productos con
      // entrega por KDS (una mesa que solo pidió bebidas, un pedido en línea
      // o programado sin platos): se envían como «Por entregar».
      const delivery = await this.sendPendingDeliveryLines(order.id, {
        orderItemIds: effectiveItemIds,
        allowScheduled: true,
        withinTx: opts?.withinTx,
        fromServer: opts?.fromServer,
      });
      if (delivery) {
        const sentIds = new Set(delivery.fired_item_ids);
        return {
          ...delivery,
          skipped_item_ids: skippedItemIds.filter((id) => !sentIds.has(id)),
        };
      }
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_FIRE_ALL_ALREADY_CONSUMED,
      );
    }

    // 3. Pre-load all recipes needed for the fired items (to avoid
    //    repeated lookups inside the transaction).
    //
    // Restaurant Suite — Fase K Gap 3: a `prepared` product with NO
    // active recipe is still fireable — the kitchen can cook it by
    // hand without deducting ingredient stock. The hard guard moves
    // to `startPreparation` (it refuses to advance a ticket that
    // contains a recipe-less item). At fire time we partition into:
    //   - `preparedItems`: items with an active recipe (BOM explodes,
    //     stock is consumed, COGS recognized).
    //   - `recipeLessItems`: items with NO active recipe (no BOM, no
    //     stock movement, cogsTotal stays at 0 for these rows).
    // Both groups still create a `kitchen_ticket_item` and flip
    // `inventory_consumed_at_fire=true` (so the payment path skips
    // them).
    type PreparedItemContext = {
      orderItem: (typeof order.order_items)[number];
      recipeId: number;
      bomLines: BomExplosionLine[];
    };
    const preparedItems: PreparedItemContext[] = [];
    const recipeLessItems: Array<(typeof order.order_items)[number]> = [];
    // CP-POS-SVC-PERF-001 / A.2 — cache explodeBom per recipeId locally so
    // multiple cart lines sharing the same recipe cost 1 explosion (not N).
    const bomCache = new Map<number, BomExplosionLine[]>();
    // CP-POLLO-ARABE-727 A.7 — un único `findMany` en vez de un `findFirst` por
    // línea (N+1). Los items que comparten receta cuestan 1 explosión (bomCache).
    // Recetas-por-variante (paso 5): se traen TODAS las recetas activas de los
    // productos involucrados (base + por variante) y cada línea resuelve la
    // suya por par `(product_id, product_variant_id)` con caída a la base —
    // misma regla que `RecipesService.findByProduct(productId, variantId)`, en
    // memoria para no reintroducir el N+1 (ese método hace 1-2 queries por
    // línea y lanza RECIPE_NOT_FOUND en vez de devolver «sin receta»).
    const firedItems = firedItemIds.map((itemId) => {
      const item = order.order_items.find((oi) => oi.id === itemId)!;
      return item;
    });
    const firedProductIds = [
      ...new Set(firedItems.map((item) => item.product_id!)),
    ];
    const activeRecipes =
      firedProductIds.length > 0
        ? await this.prisma.recipes.findMany({
            where: {
              product_id: { in: firedProductIds },
              is_active: true,
            },
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              is_active: true,
            },
          })
        : [];
    type ActiveRecipeRow = {
      id: number;
      product_id: number;
      product_variant_id: number | null;
      is_active: boolean;
    };
    const exactRecipeByPair = new Map<string, ActiveRecipeRow>();
    const baseRecipeByProduct = new Map<number, ActiveRecipeRow>();
    for (const r of activeRecipes as ActiveRecipeRow[]) {
      if (r.product_variant_id != null) {
        exactRecipeByPair.set(
          this.recipeKey(r.product_id, r.product_variant_id),
          r,
        );
      } else {
        baseRecipeByProduct.set(r.product_id, r);
      }
    }
    for (const itemId of firedItemIds) {
      const item = order.order_items.find((oi) => oi.id === itemId)!;
      const recipe = this.resolveRecipeForVariant(
        exactRecipeByPair,
        baseRecipeByProduct,
        item.product_id!,
        item.product_variant_id ?? null,
      );
      if (!recipe || !recipe.is_active) {
        // No active recipe → cooked by hand, no inventory consume.
        recipeLessItems.push(item);
        continue;
      }
      let bomLines = bomCache.get(recipe.id);
      if (!bomLines) {
        bomLines = await this.recipesService.explodeBom(
          recipe.id,
          { [recipe.id]: 1 },
          undefined,
          { stopAtBatchProduced: true },
        );
        bomCache.set(recipe.id, bomLines);
      }
      preparedItems.push({ orderItem: item, recipeId: recipe.id, bomLines });
    }

    // 3a. No-overselling guard (plan step 6) — validate tracked ingredients
    // BEFORE opening the transaction. Built from the exclusions confirmed in
    // THIS request (available now — `splitLinesForExclusions` already ran),
    // so the check honors the same "sin salsa" exclusions the tx will
    // actually consume. If insufficient, nothing is consumed and no
    // kitchen_ticket is created (no tx was even opened yet).
    const exclusionsByOrderItem = new Map<number, number[]>(
      remappedExclusions.map((e) => [
        e.order_item_id,
        e.component_product_ids ?? [],
      ]),
    );
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — resolve the
    // store's overuse policy ONCE, outside the tx, and reuse it below both
    // for this pre-check and for the in-tx consumption (via `preComputed`).
    const inventoryPolicy =
      await this.stockValidatorService.resolveInventoryPolicy(store_id);
    let preCheckedStockWarnings: InsufficientStockItem[] = [];
    await this.applyBatchExclusionFallback(
      preparedItems,
      exclusionsByOrderItem,
      undefined,
    );
    if (preparedItems.length > 0) {
      const resolvedForCheck = await this.resolveBatchForItems(
        preparedItems,
        exclusionsByOrderItem,
        undefined,
        new Map(),
      );
      const ingredientDemands = this.buildIngredientDemandLines(
        preparedItems,
        exclusionsByOrderItem,
        resolvedForCheck,
      );
      preCheckedStockWarnings =
        await this.stockValidatorService.assertIngredientsAvailable(
          ingredientDemands,
          { allowIngredientOveruse: inventoryPolicy.allowIngredientOveruse },
        );
    }

    // 3b. Pre-resolve a default location_id per leaf product. Resolved
    //     OUTSIDE the transaction because getDefaultLocationForProduct
      //     uses the outer scoped client; the resulting id is just a
      //     number that updateStock will use inside the tx.
    const locationByProduct = new Map<number, number>();
    const allLeafProductIds = new Set<number>();
    for (const ctx of preparedItems) {
      for (const line of ctx.bomLines) {
        allLeafProductIds.add(line.component_product_id);
      }
    }
    // CP-POS-SVC-PERF-001 / A.1 — batch the N+1 location lookups into a
    // single Promise.all pass. Stock-location resolution is independent
    // per product, so parallelising is safe and reduces 30+ sequential
    // RTT to 1 round-trip burst.
    const distinctLeafIds = Array.from(allLeafProductIds);
    const locationResults = await Promise.all(
      distinctLeafIds.map((pid) =>
        this.stockLevelManager
          .getDefaultLocationForProduct(pid)
          .then((loc) => [pid, loc] as const)
          .catch(() => [pid, null] as const),
      ),
    );
    for (const [pid, loc] of locationResults) {
      if (loc !== null) locationByProduct.set(pid, loc);
    }

    // 3c. Resolve the store business date (tz + cutoff-aware) BEFORE the
    //     transaction; the advisory lock + daily counter run inside.
    const businessDate = await this.getBusinessDate(store_id);

    // 4. ATOMIC TRANSACTION — for each item: per-leaf stock consumption +
    //    flag flip. Then create the kitchen_ticket + items.
    //
    // Plan KDS fire-flows (B2): the tx body lives in `fireOrderItemsInTx` so
    // the auto-fire paths (POS payment, table close, split) can run the SAME
    // atomic body inside THEIR OWN $transaction (which also writes the order /
    // payment / sub-orders). The caller provides a pre-exploded context
    // (recipes, BOM, default locations, business date) so this method
    // executes only the tx-bound work; it never opens a new $transaction.
    const preComputed: PreExplodedFireContext = {
      order: {
        id: order.id,
        order_number: order.order_number,
        enforceManualEligibility: true,
        table_id: order.table_sessions?.[0]?.table_id ?? null,
      },
      firedItemIds,
      skippedItemIds,
      preparedItems,
      recipeLessItems,
      locationByProduct,
      businessDate,
      user_id,
      // QUI-655 — exclusiones confirmadas en el modal, indexadas por item.
      // Reutiliza el mapa armado arriba para el chequeo 3a (misma fuente de
      // verdad, una sola construccion).
      exclusionsByOrderItem,
      // No-overselling guard (plan step 6) — 3a ya validó este MISMO demand
      // (mismos preparedItems + exclusionsByOrderItem) momentos antes, fuera
      // de la tx. Re-ejecutar el mismo query adentro es correcto pero
      // redundante; el flag evita pagarlo dos veces.
      skipIngredientCheck: true,
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — carry the
      // policy + any already-collected warnings so `fireOrderItemsInTx`
      // doesn't re-resolve/re-query for the same demand.
      allowIngredientOveruse: inventoryPolicy.allowIngredientOveruse,
      preCheckedStockWarnings,
      fromServer: opts?.fromServer,
      itemNotesByOrderItem: (() => {
        const notesMap = new Map<number, string>();
        if (dto.item_notes && Array.isArray(dto.item_notes)) {
          for (const n of dto.item_notes) {
            if (typeof n.order_item_id === 'number') {
              notesMap.set(n.order_item_id, (n.notes ?? '').trim());
            }
          }
        }
        if (dto.exclusions && Array.isArray(dto.exclusions)) {
          for (const e of dto.exclusions) {
            if (typeof e.order_item_id === 'number' && e.notes !== undefined) {
              notesMap.set(e.order_item_id, (e.notes ?? '').trim());
            }
          }
        }
        return notesMap;
      })(),
    };
    const afterCommit: Array<() => void> = [];
    const result = opts?.withinTx
      ? await this.prisma.$transaction(
          async (tx) => {
            const fired = await this.fireOrderItemsInTx(tx, store_id, preComputed);
            // QUI-1000 — same transaction: a failure here rolls the fire back.
            await opts.withinTx!(tx, afterCommit);
            return fired;
          },
          { timeout: 30000 },
        )
      : await this.prisma.$transaction(
          async (tx) => this.fireOrderItemsInTx(tx, store_id, preComputed),
          // Same convention as the POS payment transaction: a large order with
          // add-ons must not hit Prisma's 5 s default (`Transaction already closed`).
          { timeout: 20_000, maxWait: 5_000 },
        );
    for (const run of afterCommit) {
      try {
        run();
      } catch (err) {
        this.logger.error(`Post-commit callback after fire failed: ${(err as Error).message}`);
      }
    }

    // 5. Emit `kitchen.fired` AFTER the transaction commits. A failure
    //    here MUST NOT roll back the fire.
    try {
      this.eventEmitter.emit('kitchen.fired', {
        kitchen_ticket_id: result.ticketId,
        // QUI-651 — el asiento DR 6135 / CR 1435 es UNO por fire y cubre el COGS
        // de todas las estaciones (`total_cost` ya viene sumado), asi que el
        // listener contable no cambia. Se expone la lista para que quien audite
        // el asiento pueda rastrear a que tickets corresponde.
        kitchen_ticket_ids: result.ticketIds,
        order_id: order.id,
        organization_id,
        store_id,
        total_cost: result.cogsTotal,
        consumed_line_count: result.consumedLineCount,
        user_id,
      });
    } catch (err) {
      this.logger.error(
        `Failed to emit kitchen.fired for ticket #${result.ticketId}: ${
          (err as Error).message
        }`,
        (err as Error).stack,
      );
    }

    // 5b. Push the new ticket onto the KDS SSE stream. Best-effort — a
    //     broken connection must NOT roll back the fire (we just logged
    //     the failure inside pushKitchenEvent).
    try {
      const fullTicket = await this.prisma.kitchen_tickets.findFirst({
        where: { id: result.ticketId, store_id },
        include: KITCHEN_TICKET_INCLUDE,
      });
      if (fullTicket) {
        await this.signTicketPayload(fullTicket);
        this.pushKitchenEvent(store_id, {
          type: 'ticket.created',
          ticket: fullTicket,
          ts: Date.now(),
        });
        this.requestComandaPrint(store_id, [fullTicket]);
      }

      // QUI-651 — un fire de dos estaciones produce DOS tickets, y cada tablero
      // solo escucha el suyo. Empujar unicamente el primario dejaba a la segunda
      // estacion sin enterarse hasta el siguiente refresco: el pedido existia en
      // su cola y su pantalla no lo mostraba.
      const secondaryTicketIds = result.ticketIds.filter(
        (id) => id !== result.ticketId,
      );
      if (secondaryTicketIds.length > 0) {
        const others = await this.prisma.kitchen_tickets.findMany({
          where: { id: { in: secondaryTicketIds }, store_id },
          include: KITCHEN_TICKET_INCLUDE,
        });
        await this.signTicketPayload(others);
        for (const other of others) {
          // QUI-1507 — una hoja sin platos no es un ticket para ningún tablero.
          if (other.items?.length === 0) continue;
          this.pushKitchenEvent(store_id, {
            type: 'ticket.created',
            ticket: other,
            ts: Date.now(),
          });
        }
        this.requestComandaPrint(store_id, others);
      }
    } catch (err) {
      this.logger.warn(
        `Failed to build SSE payload for tickets ${result.ticketIds.join(', ')}: ${
          (err as Error).message
        }`,
      );
    }

    return {
      kitchen_ticket_id: result.ticketId,
      // QUI-651 — todos los tickets del envio, uno por estacion involucrada. Se
      // agrega en vez de reemplazar `kitchen_ticket_id` porque 6 consumidores
      // externos leen ese campo; quien necesite las estaciones usa este.
      kitchen_ticket_ids: result.ticketIds,
      order_id: order.id,
      fired_item_ids: result.firedItemSnapshots.map((s) => s.orderItemId),
      skipped_item_ids: skippedItemIds,
      cogs_total: Number(result.cogsTotal.toFixed(4)),
      consumed_line_count: result.consumedLineCount,
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive,
      // present only when overuse was actually accepted.
      ...(result.stockWarnings && result.stockWarnings.length > 0
        ? { stock_warnings: result.stockWarnings }
        : {}),
    };
  }

  /**
   * QUI-1000 — consumption of the add-ons of the items being fired, one entry
   * per order item (so every movement carries its `order_item_id`). Reuses the
   * single expansion of the scheduled-order production (`expandProduction`):
   * an add-on always takes its component's own stock (QUI-1000 R4, never the
   * component's recipe), converted to the component's stock unit. Items
   * without add-ons add no query at all, so a dish without add-ons fires
   * exactly as before.
   *
   * Returns nothing when the order's schedule already started production: that
   * hook consumed every add-on of the order.
   */
  private async planAddonConsumption(
    tx: Prisma.TransactionClient,
    order_id: number,
    items: Array<{
      id: number;
      product_id: number | null;
      product_name: string;
      quantity: any;
      order_item_options?: FireAddonOption[];
    }>,
    pool: BatchClaimPool,
    reconsumeItemIds: ReadonlySet<number> = new Set(),
  ): Promise<
    Array<{
      order_item_id: number;
      product_id: number;
      product_name: string;
      lines: ConsumptionLine[];
    }>
  > {
    const withAddons = items.filter((i) => i.order_item_options && i.order_item_options.length > 0);
    if (withAddons.length === 0) return [];

    const schedule = await tx.order_fulfillment_schedules.findFirst({
      where: { order_id },
      select: { produced_at: true },
    });
    // The production start consumed every add-on of a scheduled order, so the
    // fire skips them — except for lines a resend just reset on purpose.
    const planned = schedule?.produced_at
      ? withAddons.filter((i) => reconsumeItemIds.has(i.id))
      : withAddons;
    if (planned.length === 0) return [];

    // `addons_consumed_at` is the one marker shared with the production start:
    // each line claims its add-ons before they are planned, so a line that
    // already gave them up (or loses a race) never deducts them twice.
    const claimed: typeof withAddons = [];
    for (const item of planned) {
      const { count } = await tx.order_items.updateMany({
        where: { id: item.id, addons_consumed_at: null },
        data: { addons_consumed_at: new Date() },
      });
      if (count > 0) claimed.push(item);
    }
    if (claimed.length === 0) return [];

    // Same claim pool as the dishes of this fire: a batch preparation used by
    // a dish and by an add-on cannot take the same shelf stock twice.
    const resolvers = createBatchAwareExploders({
      recipes: this.recipesService,
      stockValidator: this.stockValidatorService,
      stockLevelManager: this.stockLevelManager,
      client: tx,
      pool,
    });
    const plan: Array<{
      order_item_id: number;
      product_id: number;
      product_name: string;
      lines: ConsumptionLine[];
    }> = [];
    for (const item of claimed) {
      const { consumption } = await expandProduction(
        [
          {
            id: item.id,
            product_id: null,
            product_variant_id: null,
            quantity: Number(item.quantity) || 0,
            product_type: null,
            inventory_consumed: true,
            options: item.order_item_options!.map((o) => ({ ...o, quantity: Number(o.quantity) })),
          },
        ],
        resolvers.findRecipe,
        resolvers.explode,
        resolvers.addonToStock,
      );
      if (consumption.length > 0) {
        plan.push({
          order_item_id: item.id,
          product_id: item.product_id!,
          product_name: item.product_name,
          lines: consumption,
        });
      }
    }
    return plan;
  }

  /**
   * Signs the product images of a ticket payload (snapshot, REST, SSE) and
   * turns each item's raw add-ons into the `addons` the KDS shows (QUI-1000):
   * quantity, signed image (or null), note and the active recipe id of
   * preparation add-ons, so the ticket can open their recipe like Production.
   * Existing ticket fields (incl. the raw `order_item_options`) are left untouched; `addons` is additive.
 * The informal table note is flattened to `order.table_note` (QUI-898).
   */
  private async signTicketPayload<T>(root: T): Promise<T> {
    projectTicketTableNotes(root);
    // QUI-1152 — comandas enviadas antes del arreglo: sin el JSON de la reserva.
    stripTicketItemBookingMarkers(root);
    // QUI-1396 — juntas: una consulta las adiciones, la otra firma fotos, y
    // ninguna lee lo que escribe la otra.
    await Promise.all([
      this.decorateTicketAddons(root),
      signProductImageUrls(this.s3Service, root),
    ]);
    return root;
  }

  private async decorateTicketAddons(root: unknown): Promise<void> {
    const tickets = (Array.isArray(root) ? root : [root]).filter(Boolean) as Array<any>;
    const items = tickets.flatMap((t) => (Array.isArray(t.items) ? t.items : []));
    const withOptions = items.filter((it: any) => Array.isArray(it?.order_item?.order_item_options));
    if (withOptions.length === 0) return;

    const productIds = [
      ...new Set(
        withOptions.flatMap((it: any) =>
          it.order_item.order_item_options.map((o: any) => o.component_product_id as number),
        ),
      ),
    ];
    const [products, recipes] =
      productIds.length > 0
        ? await Promise.all([
            this.prisma.products.findMany({
              where: { id: { in: productIds } },
              select: {
                id: true,
                product_images: {
                  select: { image_url: true },
                  orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                  take: 1,
                },
              },
            }),
            this.prisma.recipes.findMany({
              where: { product_id: { in: productIds }, is_active: true },
              select: { id: true, product_id: true, product_variant_id: true, yield_unit: true },
            }),
          ])
        : [[], []];
    const keyByProduct = new Map<number, string | null>(
      products.map((p: any) => [p.id, p.product_images?.[0]?.image_url ?? null]),
    );
    const signed = new Map<number, string | null>();
    await Promise.all(
      [...keyByProduct.entries()].map(async ([id, key]) => {
        signed.set(id, key && this.s3Service ? ((await this.s3Service.signUrl(key)) ?? null) : null);
      }),
    );
    const recipeFor = (product_id: number, variant_id: number | null): any | null => {
      const rows = recipes.filter((r: any) => r.product_id === product_id);
      const exact = variant_id != null ? rows.find((r: any) => r.product_variant_id === variant_id) : undefined;
      return exact ?? rows.find((r: any) => r.product_variant_id == null) ?? null;
    };
    const addonRecipe = (o: any) =>
      o.component_type === 'recipe' ? recipeFor(o.component_product_id, o.component_variant_id ?? null) : null;

    // QUI-1000 R2 — la cantidad servida de cada adición-preparación, ya en la
    // unidad del rendimiento de su receta (`served_in_yield_unit`). El KDS la
    // usa para escalar la receta sin leer `GET /store/uom` (exige
    // `inventory:read`, que el rol kitchen no tiene: 403 y falso «unidades
    // distintas»). El catálogo se lee solo si alguna adición difiere de unidad.
    const needsUnits = withOptions.some((it: any) =>
      it.order_item.order_item_options.some((o: any) => {
        const from = String(o.uom ?? '').trim();
        const to = String(addonRecipe(o)?.yield_unit ?? '').trim();
        // `'unit'` ≡ `'unidad'` (QUI-1000 R4): aliases never need the catalog.
        return !!from && !!to && !sameUomCode(from, to);
      }),
    );
    const units: UomRef[] = needsUnits
      ? await this.prisma.units_of_measure.findMany({
          where: { is_active: true },
          select: { code: true, name: true, dimension: true, factor_to_base: true },
        })
      : [];

    for (const item of withOptions) {
      const lineQty = Number(item.quantity) || 0;
      item.addons = item.order_item.order_item_options.map((o: any) => {
        const quantity = addonServedQuantity(o.quantity, o.scope, lineQty);
        const recipe = addonRecipe(o);
        return {
          id: o.id,
          group_name: o.group_name,
          name: o.option_name,
          quantity,
          uom: o.uom ?? null,
          note: o.note ?? null,
          component_type: o.component_type,
          component_product_id: o.component_product_id,
          component_variant_id: o.component_variant_id ?? null,
          image_url: signed.get(o.component_product_id) ?? null,
          recipe_id: recipe?.id ?? null,
          served_in_yield_unit: recipe ? addonServedInYieldUnit(quantity, o.uom, recipe.yield_unit, units) : null,
        };
      });
      // S15: `order_item_options` crudas se conservan (contrato previo del
      // ticket); `addons` es la vista nueva y se suma, no las reemplaza.
    }
  }

  // ------------------------------------------------------- fire-in-tx core
  /**
   * Plan KDS fire-flows (B2): the transaction-bound core of the fire flow.
   * Receives an EXTERNAL `tx` (the caller's open $transaction) and a
   * pre-exploded context (recipes, BOM, default locations, business date).
   *
   * Why a separate method:
   *  - The public `fireOrderItems` runs its own $transaction because the
   *    manual fire is a standalone operation.
   *  - The auto-fire paths (POS payment, table close, split) already run a
   *    larger $transaction that writes the order / payment / sub-orders.
   *    Re-running the fire inside its own $transaction would either:
   *      (a) create a savepoint boundary and lose atomicity, or
   *      (b) require duplicating the entire payment / split flow.
   *    Passing the caller's `tx` in keeps the WHOLE flow atomic: if any
   *    step in the larger transaction fails, the fire rolls back too.
   *
   * Atomicity contract — must be respected by callers:
   *  - All `tx.*` writes (stock consume, flag flip, ticket create) run on
   *    the passed-in `tx`. No nested $transaction.
   *  - The `pg_advisory_xact_lock` + daily counter run inside this same
   *    `tx` so concurrent fires serialize on the same daily_number.
   *  - Event emission (`kitchen.fired`) and SSE push happen AFTER the
   *    caller's $transaction commits, never from inside this method.
   *
   * Pre-condition (caller responsibility): the preComputed must already be
   * partitioned into `preparedItems` and `recipeLessItems` against the
   * SAME order whose items carry `skip_kds=false` (or that the caller
   * already filtered those out). Items with `skip_kds=true` must NOT be
   * included in either list.
   *
   * Returns the same shape `fireOrderItems` always returned (ticketId +
   * firedItemSnapshots + cogsTotal + consumedLineCount) so the wrapper
   * can build the public response without branching.
   */
  async fireOrderItemsInTx(
    tx: Prisma.TransactionClient,
    store_id: number,
    preComputed: PreExplodedFireContext,
  ): Promise<{
    /** Ticket primario (estacion de menor id). Ver nota en el return. */
    ticketId: number;
    /** Un id por estacion involucrada en el fire (QUI-651). */
    ticketIds: number[];
    firedItemSnapshots: Array<{
      orderItemId: number;
      productId: number;
      productName: string;
      quantity: number;
      // CP-POLLO-ARABE-727 A.6 — la variante vendida viaja al ticket de cocina.
      // `productVariantId` = `order_items.product_variant_id` (nullable);
      // `variantLabel` snapshot inmutable del nombre de la variante.
      productVariantId: number | null;
      variantLabel: string | null;
    }>;
    cogsTotal: number;
    consumedLineCount: number;
    stockWarnings?: InsufficientStockItem[];
  }> {
    const { order, preparedItems, recipeLessItems, locationByProduct, businessDate, user_id } =
      preComputed;
    const exclusionsByOrderItem =
      preComputed.exclusionsByOrderItem ?? new Map<number, number[]>();

    // docs/plans/no-overselling-stock-guard-plan.md step 9 — reuse the
    // caller's already-resolved policy (public `fireOrderItems`) or resolve
    // it fresh, inside THIS tx, for direct callers (POS auto-fire, table
    // close-out, split, resend) that never set it.
    const allowIngredientOveruse =
      preComputed.allowIngredientOveruse ??
      (await this.stockValidatorService.resolveInventoryPolicy(store_id, tx))
        .allowIngredientOveruse;

    const firedItemSnapshots: Array<{
      orderItemId: number;
      productId: number;
      productName: string;
      quantity: number;
      productVariantId: number | null;
      variantLabel: string | null;
    }> = [];

    let cogsTotal = 0;
    let consumedLineCount = 0;

    if (order.enforceManualEligibility) {
      // Serialize with cancellation before checking state or claiming items.
      await lockOrderLifecycle(tx, order.id, store_id);
      const currentOrder = await tx.orders.findFirst({
        where: { id: order.id, store_id },
        select: { id: true, state: true },
      });
      if (
        !currentOrder ||
        TERMINAL_FIRE_ORDER_STATES.has(currentOrder.state)
      ) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_FIRE_NOT_ELIGIBLE_001,
          'La orden ya no es elegible para enviar a cocina',
        );
      }
    }

    // Claim all requested fireable rows before any inventory/COGS/ticket
    // writes. PostgreSQL rechecks this predicate after waiting for a concurrent
    // UPDATE at READ COMMITTED, so exactly one transaction can claim each row.
    // A partial claim is also rejected: throwing rolls back every row claimed
    // by this transaction, including the rows that were still free.
    const claimItemIds = [
      ...preparedItems.map(({ orderItem }) => orderItem.id),
      ...recipeLessItems.map((item) => item.id),
    ];
    const claim = await tx.order_items.updateMany({
      where: {
        id: { in: claimItemIds },
        order_id: order.id,
        inventory_consumed_at_fire: false,
        // A resend re-cooks lines that are cancelled by design.
        ...(preComputed.includeCancelled ? {} : { cancelled_at: null }),
      },
      data: { inventory_consumed_at_fire: true },
    });
    if (claim.count !== claimItemIds.length) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_FIRE_ALL_ALREADY_CONSUMED,
        claimItemIds.length > 1
          ? 'Uno o más platos ya se enviaron a cocina. Actualiza la cuenta.'
          : undefined,
      );
    }

    // ---------------------------------------------------------------- QUI-651
    // La estación destino se resuelve ANTES de consumir, no al crear el ticket,
    // porque el movimiento de inventario tiene que nacer firmado con la sesión
    // de la estación que lo consumió. Resolverlo después obligaría a un UPDATE
    // posterior sobre `inventory_transactions`.
    //
    // Cascada: `products.kds_id` presente -> esa estación; sin él -> el KDS por
    // defecto de la tienda. Los `skip_kds = true` ya quedaron fuera aguas arriba.
    const defaultKds = await tx.kds.findFirst({
      where: { store_id, is_default: true, is_active: true },
      select: { id: true },
    });
    if (!defaultKds) {
      // Precondición real, no defensiva: la migración backfilleó un default por
      // tienda restaurante y el bootstrap lo autocrea. Si falta, rutear a ciegas
      // mandaría el ticket a un tablero que nadie mira.
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_FIRE_NO_DEFAULT_KDS,
        `La tienda ${store_id} no tiene un KDS por defecto activo`,
      );
    }

    // Modo cocina fisico: no existen estaciones, una ronda = un ticket. Todo va
    // al KDS por defecto e ignora `products.kds_id` (solo se ignora, no se toca).
    const restaurant = await loadRestaurantSettings(tx, store_id);
    const kitchenMode = normalizeKitchenMode(
      (restaurant as { kitchen_mode?: unknown } | null | undefined)?.kitchen_mode,
    );
    const isPhysicalKitchen = kitchenMode === 'physical';

    const kdsByProduct = new Map<number, number>();
    for (const ctxItem of preparedItems) {
      kdsByProduct.set(
        ctxItem.orderItem.product_id!,
        isPhysicalKitchen
          ? defaultKds.id
          : (ctxItem.orderItem.products?.kds_id ?? defaultKds.id),
      );
    }
    for (const item of recipeLessItems) {
      kdsByProduct.set(
        item.product_id!,
        isPhysicalKitchen
          ? defaultKds.id
          : (item.products?.kds_id ?? defaultKds.id),
      );
    }

    // Sesión abierta por estación involucrada. Se resuelve UNA vez por estación
    // y no por línea de BOM: un plato con 15 ingredientes haría 15 consultas
    // idénticas. NULL es un resultado válido y esperado — el fire no se bloquea
    // porque la estación no haya abierto turno.
    const openSessionByKds = new Map<number, number | null>();
    for (const kdsId of new Set(kdsByProduct.values())) {
      const session = await tx.kds_sessions.findFirst({
        where: { kds_id: kdsId, status: 'open' },
        select: { id: true },
      });
      openSessionByKds.set(kdsId, session?.id ?? null);
    }

    // No-overselling guard (plan step 6) — validate tracked ingredients
    // BEFORE consuming anything, inside THIS tx. Covers the direct callers
    // (POS auto-fire, table close-out, split) that invoke `fireOrderItemsInTx`
    // without going through the public `fireOrderItems` pre-check. When the
    // public method already validated the identical demand moments earlier
    // (`preComputed.skipIngredientCheck`), this re-query is skipped.
    // QUI-990 — batch-produced preparations: consume their own stock first,
    // explode only the shortfall. One claim pool for every line of this fire.
    await this.applyBatchExclusionFallback(preparedItems, exclusionsByOrderItem, tx);
    const batchPool: BatchClaimPool = new Map();
    const resolvedByItem = await this.resolveBatchForItems(
      preparedItems,
      exclusionsByOrderItem,
      tx,
      batchPool,
    );
    // Ingredients that only appear after resolving a shortfall have no
    // pre-resolved location yet.
    // Leaves of an exclusion fallback (full explosion) are not in the
    // pre-resolved map either, so they are looked up here as well.
    const consumptionLocations = new Map(locationByProduct);
    const extraLeafSources: Array<Array<{ component_product_id: number }>> = [
      ...resolvedByItem.values(),
      ...preparedItems.map((p) => p.bomLines),
    ];
    for (const lines of extraLeafSources) {
      for (const l of lines) {
        if (consumptionLocations.has(l.component_product_id)) continue;
        try {
          consumptionLocations.set(
            l.component_product_id,
            await this.stockLevelManager.getDefaultLocationForProduct(
              l.component_product_id,
              undefined,
              tx,
            ),
          );
        } catch {
          // Same as the pre-resolution: no location, no movement for this leaf.
        }
      }
    }

    let stockWarnings: InsufficientStockItem[] =
      preComputed.preCheckedStockWarnings ?? [];
    if (!preComputed.skipIngredientCheck && preparedItems.length > 0) {
      const ingredientDemands = this.buildIngredientDemandLines(
        preparedItems,
        exclusionsByOrderItem,
        resolvedByItem,
      );
      stockWarnings = await this.stockValidatorService.assertIngredientsAvailable(
        ingredientDemands,
        { tx, allowIngredientOveruse },
      );
    }

    // QUI-1000 — add-ons of the fired dishes are consumed together with the
    // dish, exactly once: each line claims `addons_consumed_at`, the same
    // marker the production-start hook checks.
    const addonPlan = await this.planAddonConsumption(
      tx,
      order.id,
      [...preparedItems.map((p) => p.orderItem), ...recipeLessItems],
      batchPool,
      new Set(preComputed.reconsumeAddonItemIds ?? []),
    );
    // QUI-1000 R4 — an add-on is consumed as a PRODUCT (its component's own
    // stock, never the component's recipe), so it follows the store's
    // oversell policy and the product guard: oversell ON → negative stock
    // with a warning; OFF → «Sin stock suficiente» blocks the fire.
    let allowAddonOversell = false;
    if (addonPlan.length > 0) {
      allowAddonOversell = (
        await this.stockValidatorService.resolveInventoryPolicy(store_id, tx)
      ).allowOversell;
      const addonDemands = addonPlan.flatMap((entry) =>
        entry.lines.map((line) => ({
          product_id: line.product_id,
          product_variant_id: line.variant_id,
          quantity: line.quantity,
          used_by: entry.product_name,
        })),
      );
      // A dish ingredient can be the same stock row as an add-on component:
      // the guard sums both demands for that row before deciding.
      const addonKeys = new Set(
        addonDemands.map((d) => `${d.product_id}:${d.product_variant_id ?? 'base'}`),
      );
      const sharedDishDemands = this.buildIngredientDemandLines(
        preparedItems,
        exclusionsByOrderItem,
        resolvedByItem,
      ).filter((d) => addonKeys.has(`${d.product_id}:${d.product_variant_id ?? 'base'}`));
      const addonWarnings = await this.stockValidatorService.assertLinesAvailable(
        [...sharedDishDemands, ...addonDemands],
        { tx, allowOversell: allowAddonOversell },
      );
      if (addonWarnings.length > 0) stockWarnings = [...stockWarnings, ...addonWarnings];
    }

    const fireRounding = new Map<string, { raw: number; allocated: number }>();
    for (const ctxItem of preparedItems) {
      const { orderItem, bomLines } = ctxItem;
      const orderQty = Number(orderItem.quantity || 0);
      if (!Number.isFinite(orderQty) || orderQty <= 0) {
        // Defensive — should never happen at this point.
        continue;
      }

      // ------------------------------------------------------------- QUI-655
      // Filtrado de exclusiones ANTES de consumir. Antes se recorrian todas las
      // hojas del BOM sin excepcion, asi que un plato "sin papas" descontaba las
      // papas igual y las cargaba al costo.
      //
      // Se valida server-side que cada componente excluido pertenezca realmente
      // al BOM de ESTE item: el cliente no puede excluir un producto arbitrario,
      // o el consumo dejaria de reflejar la receta.
      //
      // La exclusion de un NODO de sub-receta se expresa excluyendo sus hojas,
      // que es lo que el modal manda tras expandir `path_recipe_ids`; por eso el
      // filtro es por `component_product_id` y no necesita conocer el arbol.
      const excludedIds = new Set(
        (exclusionsByOrderItem.get(orderItem.id) ?? []).filter((componentId) => {
          const belongs = bomLines.some(
            (l) => l.component_product_id === componentId,
          );
          if (!belongs) {
            throw new VendixHttpException(
              ErrorCodes.KITCHEN_FIRE_EXCLUSION_NOT_IN_BOM,
              `El componente #${componentId} no pertenece a la receta del item #${orderItem.id}`,
            );
          }
          return true;
        }),
      );

      const effectiveBomLines = excludedIds.size
        ? bomLines.filter((l) => !excludedIds.has(l.component_product_id))
        : bomLines;

      // Per-leaf consumption: stock × orderQty × bomMultiplier.
      // QUI-988 — per-leaf updateStock calls run SEQUENTIALLY. A recipe can
      // repeat an ingredient (e.g. sugar in a sub-recipe and in the parent):
      // two lines then hit the same stock_levels row, and in parallel both
      // read the same quantity so one write overwrote the other (lost
      // update) while both movements were inserted. One movement per leaf is
      // kept for traceability/costing. kds_session_id is per item, not per leaf.
      const itemKdsSessionId =
        openSessionByKds.get(
          kdsByProduct.get(orderItem.product_id!) ?? defaultKds.id,
        ) ?? null;
      const validLines: Array<{
        line: { component_product_id: number; quantity: number };
        consumedQty: number;
        locationId: number;
      }> = [];
      // QUI-990 — a resolved item carries ABSOLUTE quantities (stock + shortfall).
      const resolvedLines = resolvedByItem.get(orderItem.id);
      const consumableLines: Array<{ component_product_id: number; quantity: number }> =
        resolvedLines ??
        effectiveBomLines.map((l) => ({
          component_product_id: l.component_product_id,
          quantity: l.quantity * orderQty,
        }));
      for (const line of consumableLines) {
        const consumedQty = resolvedLines
          ? Math.round(line.quantity)
          : this.allocateRoundedQty(
              fireRounding,
              orderItem,
              line.component_product_id,
              line.quantity,
            );
        if (!Number.isFinite(consumedQty) || consumedQty <= 0) {
          this.logger.warn(
            `Skipping zero/invalid BOM line in recipe for order item ${orderItem.id}: component=${line.component_product_id} qty=${line.quantity}`,
          );
          continue;
        }
        const locationId = consumptionLocations.get(line.component_product_id);
        if (!locationId) continue;
        validLines.push({ line, consumedQty, locationId });
      }
      const results: Array<Awaited<ReturnType<StockLevelManager['updateStock']>>> = [];
      for (const { line, consumedQty, locationId } of validLines) {
        results.push(
          await this.stockLevelManager.updateStock(
            {
              product_id: line.component_product_id,
              location_id: locationId,
              quantity_change: -Math.abs(consumedQty),
              movement_type: 'consumption',
              reason: `Fire-to-kitchen (order #${order.id} – item #${orderItem.id})`,
              source_module: 'kitchen_fire',
              user_id,
              order_item_id: orderItem.id,
              create_movement: true,
              // No-overselling guard (plan step 6/9) — the pre-consumption
              // check above already blocked an insufficient tracked
              // ingredient WHEN overuse is OFF; `validate_availability` is
              // the defense-in-depth net against a concurrent fire taking
              // the same stock in between. No-op for untracked ingredients
              // (`updateStock` skips them entirely). When the store's
              // "Permitir sobre-uso de insumos" switch is ON, the guard
              // above only WARNS, so this atomic floor must be OFF too (it
              // would otherwise throw ConflictException on the exact
              // shortage the switch just accepted) and the write is told to
              // go negative instead of clamping to 0.
              validate_availability: !allowIngredientOveruse,
              allow_negative: allowIngredientOveruse,
              kds_session_id: itemKdsSessionId,
            },
            tx,
          ),
        );
      }
      for (const result of results) {
        if (result?.cost_snapshot) {
          cogsTotal += Number(result.cost_snapshot.total_cost || 0);
          consumedLineCount += 1;
        }
      }

      firedItemSnapshots.push({
        orderItemId: orderItem.id,
        productId: orderItem.product_id!,
        productName: orderItem.product_name,
        quantity: orderQty,
        productVariantId: orderItem.product_variant_id ?? null,
        variantLabel: this.variantLabelFor(orderItem),
      });
    }

    for (const entry of addonPlan) {
      const itemKdsSessionId =
        openSessionByKds.get(kdsByProduct.get(entry.product_id) ?? defaultKds.id) ?? null;
      for (const line of entry.lines) {
        const locationId = await this.stockLevelManager.getDefaultLocationForProduct(
          line.product_id,
          line.variant_id ?? undefined,
          tx,
        );
        const result = await this.stockLevelManager.updateStock(
          {
            product_id: line.product_id,
            ...(line.variant_id ? { variant_id: line.variant_id } : {}),
            location_id: locationId,
            quantity_change: -Math.abs(line.quantity),
            movement_type: 'consumption',
            reason: `Fire-to-kitchen add-on (order #${order.id} – item #${entry.order_item_id})`,
            source_module: 'kitchen_fire',
            user_id,
            order_item_id: entry.order_item_id,
            create_movement: true,
            validate_availability: !allowAddonOversell,
            allow_negative: allowAddonOversell,
            kds_session_id: itemKdsSessionId,
          },
          tx,
        );
        if (result?.cost_snapshot) {
          cogsTotal += Number(result.cost_snapshot.total_cost || 0);
          consumedLineCount += 1;
        }
      }
    }

    // Recipe-less items: same ticket, no stock movement, no COGS.
    // We still flip `inventory_consumed_at_fire=true` so the payment
    // path skips them and the anti-double-discount invariant holds
    // (the kitchen will track the cook manually, the POS won't
    // double-deduct the product's own stock).
    for (const item of recipeLessItems) {
      const orderQty = Number(item.quantity || 0);
      if (!Number.isFinite(orderQty) || orderQty <= 0) continue;
      firedItemSnapshots.push({
        orderItemId: item.id,
        productId: item.product_id!,
        productName: item.product_name,
        quantity: orderQty,
        productVariantId: item.product_variant_id ?? null,
        variantLabel: this.variantLabelFor(item),
      });
    }

    // ---------------------------------------------------------------- QUI-651
    // RUTEO POR ESTACION. Antes esto creaba UN ticket por fire y todos los items
    // caian en el mismo tablero. Ahora se agrupan por su KDS destino — ya
    // resuelto arriba, porque el consumo de inventario necesitaba la estacion
    // antes de escribirse — y se crea un ticket POR ESTACION involucrada.
    // QUI-655 — nota de texto libre capturada al TOMAR el pedido. Es el camino
    // menos estructurado de los tres y el mas parecido a como funciona un
    // restaurante real con prisa ("poca sal", "bien cocido"): el cocinero la lee
    // en la estacion y desmarca en consecuencia. Se lee de la fuente de verdad
    // (`order_items.notes`) y no del DTO, porque la nota se escribio al pedir y
    // no al confirmar el envio.
    // Persistir notas actualizadas de ítems enviadas en la confirmación de cocina
    const itemNotesByOrderItem = preComputed.itemNotesByOrderItem;
    if (itemNotesByOrderItem && itemNotesByOrderItem.size > 0) {
      // QUI-1152: el modal recibe la nota sin la reserva y la devuelve asi. Se
      // conserva el `[BOOKING:{...}]` guardado y se descarta uno del body.
      const stored = await tx.order_items.findMany({
        where: { id: { in: [...itemNotesByOrderItem.keys()] } },
        select: { id: true, notes: true },
      });
      const storedNotesById = new Map<number, string | null>(
        stored.map((r) => [r.id, r.notes ?? null]),
      );
      for (const [orderItemId, noteText] of itemNotesByOrderItem) {
        const notes =
          [stripBookingMarker(noteText), ...bookingMarkersOf(storedNotesById.get(orderItemId))]
            .filter(Boolean)
            .join(' ') || null;
        await tx.order_items.updateMany({
          where: { id: orderItemId },
          data: { notes, updated_at: new Date() },
        });
      }
    }

    const firedOrderItemIds = firedItemSnapshots.map((s) => s.orderItemId);
    const notesByOrderItem = new Map<number, string>();
    if (firedOrderItemIds.length > 0) {
      const noted = await tx.order_items.findMany({
        where: { id: { in: firedOrderItemIds }, notes: { not: null } },
        select: { id: true, notes: true },
      });
      // QUI-1152: la comanda lleva el texto de la persona, nunca el
      // `[BOOKING:{...}]` de un servicio agendado.
      for (const row of noted) {
        const note = stripBookingMarker(row.notes);
        if (note) notesByOrderItem.set(row.id, note);
      }
    }
    // Sobrescribir con las notas recién enviadas en el confirm para sincronía inmediata
    if (itemNotesByOrderItem) {
      for (const [itemId, noteText] of itemNotesByOrderItem) {
        const note = stripBookingMarker(noteText);
        if (note) {
          notesByOrderItem.set(itemId, note);
        } else {
          notesByOrderItem.delete(itemId);
        }
      }
    }

    const snapshotsByKds = new Map<number, typeof firedItemSnapshots>();
    for (const snap of firedItemSnapshots) {
      const kdsId = kdsByProduct.get(snap.productId) ?? defaultKds.id;
      const bucket = snapshotsByKds.get(kdsId);
      if (bucket) bucket.push(snap);
      else snapshotsByKds.set(kdsId, [snap]);
    }

    const businessDateAsDate = new Date(`${businessDate}T00:00:00.000Z`);
    const ticketIds: number[] = [];
    const comandas: Array<{ id: number; kds_id: number }> = [];

    // Orden estable por kds_id: hace el resultado determinista entre corridas
    // y deja el ticket "primario" (el primero) siempre en la misma estacion.
    // Modo cocina fisico: sin tablero, el ticket nace en preparacion.
    const bornStatus = kitchenMode === 'physical' ? 'in_preparation' : 'pending';
    for (const kdsId of [...snapshotsByKds.keys()].sort((a, b) => a - b)) {
      const snaps = snapshotsByKds.get(kdsId)!;

      // El correlativo diario es POR ESTACION: cada tablero cuenta desde 1, asi
      // cocina canta #1 y barra canta #1 el mismo dia. El advisory lock foldea
      // la estacion en su segunda clave para que dos fires concurrentes de la
      // MISMA estacion serialicen, y dos de estaciones distintas no se estorben.
      // Se libera solo al commit/rollback.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${store_id}::int, hashtext(${businessDate} || ':' || ${kdsId}::text)::int)`;
      const sameDayCount = await tx.kitchen_tickets.count({
        where: {
          store_id,
          kds_id: kdsId,
          business_date: businessDateAsDate,
        },
      });

      const ticket = await tx.kitchen_tickets.create({
        data: {
          store_id,
          order_id: order.id,
          // C.3 QUI-733 — estampar la mesa del pedido (vía su sesión ABIERTA,
          // resuelta aguas arriba en el preComputed). NULL para pedidos sin mesa
          // (mostrador / delivery); el ticket no se rompe, solo pierde el dato.
          table_id: order.table_id ?? null,
          kds_id: kdsId,
          status: bornStatus,
          daily_number: sameDayCount + 1,
          business_date: businessDateAsDate,
          fired_at: new Date(),
          items: {
            create: snaps.map((snap) => ({
              order_item_id: snap.orderItemId,
              product_id: snap.productId,
              quantity: snap.quantity,
              status: bornStatus,
              // CP-POLLO-ARABE-727 A.6 — la variante vendida viaja al ticket de
              // cocina. NULL para producto sin variantes (ticket idéntico al de
              // hoy). `variant_label` es un snapshot inmutable: no se re-etiqueta
              // si `product_variants.name` cambia después.
              product_variant_id: snap.productVariantId,
              variant_label: snap.variantLabel,
            })),
          },
        },
        include: { items: true },
      });
      ticketIds.push(ticket.id);
      comandas.push({ id: ticket.id, kds_id: kdsId });

      // ----------------------------------------------------------- QUI-655
      // Persistir LO CONSUMIDO y propagar la nota, ya con los
      // `kitchen_ticket_items` creados y con id.
      //
      // Estos dos registros son lo que el cocinero LEE en la estacion. Sin
      // ellos el plato sale mal: el ticket diria "pollo" sin decir "sin salsa",
      // y el margen de ese plato no se podria explicar despues.
      for (const ktItem of ticket.items) {
        const excluded = exclusionsByOrderItem.get(ktItem.order_item_id) ?? [];
        const note = notesByOrderItem.get(ktItem.order_item_id);

        if (note) {
          // `kitchen_ticket_items.notes` existia en el schema documentando
          // exactamente este caso ("no onions", "allergy: gluten") y el codigo
          // nunca la escribia: columna disenada y desconectada hasta aqui.
          await tx.kitchen_ticket_items.update({
            where: { id: ktItem.id },
            data: { notes: note, updated_at: new Date() },
          });
        }

        if (excluded.length > 0) {
          await tx.kitchen_ticket_item_exclusions.createMany({
            data: excluded.map((componentId) => ({
              kitchen_ticket_item_id: ktItem.id,
              component_product_id: componentId,
              excluded_by_user_id: user_id ?? null,
            })),
            // El unique (kitchen_ticket_item_id, component_product_id) hace que
            // un reintento no duplique la exclusion.
            skipDuplicates: true,
          });
        }
      }
    }

    // QUI-1507 — en papel, lo elegido que no se prepara va al final de esta hoja.
    // Un reenvío repite platos: no lleva lo que nadie ha pedido enviar.
    const paper =
      kitchenMode !== 'virtual' && !preComputed.historyExtras?.resend
        ? await this.lockKitchenPaper(tx, store_id, order.id, { restaurant })
        : null;
    let paperItems = pendingPaperOf(paper, { allowScheduled: true });
    // QUI-1518 — híbrida: si ninguna estación de este envío imprime, sale aparte.
    let looseItems: KitchenPaperRecord[] = [];
    if (paper && paperItems.length > 0 && isHybridPaper(paper)) {
      const placed = placeHybridPaper(paper, paperItems, comandas, defaultKds.id);
      if (!placed) looseItems = paperItems;
      paperItems = placed ?? [];
    }

    // Historial de orden: un `kitchen_fired` por fire (cubre las N estaciones),
    // en el MISMO tx que creó los tickets. Cubre el fire manual y los
    // auto-fire (POS, cierre de mesa, split) que delegan aquí.
    await this.recordKitchenFiredEvent(tx, {
      orderId: order.id,
      storeId: store_id,
      ticketIds,
      orderItemIds: firedOrderItemIds,
      kdsIds: [...snapshotsByKds.keys()].sort((a, b) => a - b),
      extras: {
        ...preComputed.historyExtras,
        ...(paperItems.length > 0 && { paper_items: paperItems as unknown as Prisma.InputJsonValue }),
      },
    });

    // QUI-1278 — productos que no se preparan con entrega por KDS: viajan con
    // este fire y, si son de la misma estación que un plato, en su mismo
    // ticket. Los tickets nuevos se suman a `ticketIds` para que todos los
    // llamadores los avisen por SSE. Con el modo en «No» no escribe nada.
    const delivery = await this.sendDeliveryLinesInTx(tx, store_id, order.id, {
      joinTicketIds: ticketIds,
      allowScheduled: true,
      fromServer: preComputed.fromServer,
    });
    ticketIds.push(...delivery.createdTicketIds);
    if (paper && looseItems.length > 0) {
      const sheet = await this.createPaperSheetInTx(tx, store_id, order.id, paper, looseItems, {
        fromServer: preComputed.fromServer,
      });
      if (sheet) ticketIds.push(sheet);
    }

    // QUI-1484 — la comanda sale sola: queda en la cola con este mismo envío.
    await queueComandasInTx(tx, {
      store_id,
      order_id: order.id,
      restaurant,
      tickets: comandas,
      requested_by: user_id,
      from_server: preComputed.fromServer,
    });

    return {
      // `ticketId` es el ticket PRIMARIO del fire (la estacion de menor id).
      // Se conserva porque el evento `kitchen.fired` y el payload SSE siguen
      // siendo de un ticket, y migrar ese contrato a N tickets es el incremento
      // siguiente de QUI-651. Los consumidores que solo necesitan "un id para
      // notificar" no cambian; quien necesite todas las estaciones usa
      // `ticketIds`.
      ticketId: ticketIds[0],
      ticketIds,
      firedItemSnapshots,
      cogsTotal,
      consumedLineCount,
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive,
      // undefined/empty on the strict/default path.
      stockWarnings,
    };
  }

  // ----------------------------------------------------- prepareFireContext
  /**
   * Plan KDS fire-flows (B2): build the pre-exploded context the auto-fire
   * paths need to call `fireOrderItemsInTx` from inside THEIR $transaction.
   *
   * The auto-fire callers (POS payment, table close, split) have already
   * persisted the `order_items` and have a candidate list of
   * `order_item_ids` they want to fire (typically the `prepared` lines with
   * `skip_kds=false`). This method:
   *   1. Loads the order header + the requested items (scope-safe).
   *   2. Partitions into `firedItemIds` / `skippedItemIds` (same rules as
   *      the public `fireOrderItems`: skip already-consumed, non-prepared,
   *      and recipe-less-as-no-recipe — but the caller can opt to include
   *      recipe-less items by leaving them in the candidate list).
   *   3. Resolves recipes + explodes BOM for each prepared item.
   *   4. Pre-loads default `location_id` per leaf product (outside the
   *      final $transaction because the resolver uses the scoped client).
   *   5. Resolves the store business date (tz + cutoff-aware).
   *
   * Returns `null` when there is nothing to fire (empty partition) so the
   * caller can short-circuit without extra branches.
   *
   * Caller contract:
   *   - The resulting `preComputed` must be passed VERBATIM into
   *     `fireOrderItemsInTx` from within the caller's $transaction.
   *   - The caller's $transaction must commit BEFORE the caller emits
   *     `kitchen.fired` (the helper does not emit; see
   *     `emitKitchenFiredAfterCommit`).
   *   - If the caller is in a non-restaurant industry, the helper still
   *     works (returns null if no recipes) but the caller should
   *     short-circuit with `storeIsRestaurant` for clarity.
   */
  /**
   * Previsualización del envío a cocina — QUI-655.
   *
   * Devuelve, por item elegible, el árbol de su receta con la procedencia de cada
   * línea (`path_recipe_ids`), para que el modal de confirmación pueda mostrar los
   * nodos de sub-receta como agrupadores colapsables y desmarcar un nodo entero
   * ("sin salsa criolla") en vez de obligar al cocinero a desmarcar sus tres hojas
   * y a saber de memoria cuáles venían de la salsa.
   *
   * NO consume nada ni crea tickets: es una lectura. Reutiliza
   * `prepareFireContext`, que ya resuelve receta activa + explosión del BOM +
   * partición prepared/sin-receta, así que la previsualización y el envío real
   * NUNCA pueden discrepar sobre qué se va a consumir.
   *
   * Los `prepared` SIN receta activa se devuelven en la lista con
   * `components: []`: el ticket pide que aparezcan en el modal aunque no haya nada
   * que desglosar, para que el cocinero los vea y los envíe igual.
   */
  // ---------------------------------------------------------------- resend
  /**
   * QUI-762 — reenviar un plato a cocina SIN volver a consumir insumos.
   *
   * Caso de uso: un ticket caduca o se pierde (red, cocinero cerró la ventana,
   * etc.) y la orden sigue vigente. El camino obvio —volver a disparar el fire—
   * no funciona: `fireOrderItems` empuja los items con `inventory_consumed_at_fire`
   * a `skippedItemIds` (líneas 323-327 y 1344-1348 del archivo), así que
   * re-disparar produce un ticket vacío. Y resetear la bandera para re-disparar
   * sería peor: el fire volvería a explotar el BOM y a descontar los insumos por
   * segunda vez.
   *
   * Este método es un gemelo de `fireOrderItemsInTx` que SOLO crea el ticket y sus
   * items. No toca stock, no llama `RecipesService.explodeBom`, no llama
   * `StockLevelManager.updateStock`, no crea `inventory_transactions`, no crea
   * `inventory_movements`, no emite `kitchen.fired` (ese evento es de consumo;
   * el resend no consume). Sí emite `ticket.created` después del commit para que
   * el KDS reciba el SSE.
   *
   * Interacción con QUI-760 (imputador de consumo por sesión de turno):
   * las `inventory_transactions` del consumo original ya tienen (o no) un
   * `kds_session_id`. La guarda `kds_session_id IS NULL` del helper de QUI-760
   * protege el caso "ya imputado": el resend NO las mueve porque no crea
   * transactions nuevas. Si estaban huérfanas, el turno que cocine el nuevo
   * ticket las imputa al hacer `start/ready/delivered`. El resend es transparente
   * al imputador — un ticket nuevo, no duplica consumo.
   *
   * Decisión reuse/waste (plan remake post-cancelación): el resend particiona
   * por `order_items.cancellation_type`. `after_fire_waste` re-consume (flipea
   * la bandera a false en-tx y delega a `fireOrderItemsInTx`: BOM + COGS
   * nuevos con su `kitchen.fired`); `after_fire_reused` y el resto conservan
   * el camino sin consumo. Una orden `cancelled` solo admite resend como
   * remake (`reason='remake_dish'` con decisión en TODOS los items).
   */
  async resendOrderItems(
    dto: ResendOrderItemsDto,
    opts?: Pick<FireOrderItemsOptions, 'fromServer'>,
  ): Promise<{
    /** Ticket primario (estacion de menor id). */
    ticketId: number;
    /** Un id por estacion involucrada (mismo shape que el fire normal). */
    ticketIds: number[];
    /** Items reenviados. */
    firedItemIds: number[];
    /** Tickets viejos cancelados por este resend (solo `lost_command`). */
    cancelledTicketIds: number[];
    /** Items `after_fire_waste` que re-consumieron insumos (remake con costo nuevo). */
    wasteRefiredItemIds: number[];
  }> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const organization_id = context?.organization_id;
    const user_id = context?.user_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Gate al igual que el fire normal: un resend en tienda no-restaurante no
    // tiene sentido (no hay KDS adonde rutear).
    const storeIndustries = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { industries: true },
    });
    if (!storeIsRestaurant(storeIndustries?.industries)) {
      throw new VendixHttpException(ErrorCodes.RESTAURANT_NOT_ENABLED);
    }

    if (!dto.order_item_ids || dto.order_item_ids.length === 0) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_NO_ITEMS);
    }

    // 1. Cargar la orden y los items solicitados, scope-safe.
    const order = await this.prisma.orders.findFirst({
      where: { id: dto.order_id, store_id },
      select: {
        id: true,
        store_id: true,
        // C.3 QUI-733 — la mesa se estampa al ticket via la sesión
        // ABIERTA del pedido (`table_sessions.order_id`). `orders` no
        // tiene `table_id` directo; la relación vive en table_sessions.
        // El fire normal usa el mismo patrón (líneas 278-283).
        table_sessions: {
          orderBy: { opened_at: 'desc' },
          take: 1,
          select: { id: true, table_id: true },
        },
        order_items: {
          where: { id: { in: dto.order_item_ids } },
          select: {
            id: true,
            product_id: true,
            product_name: true,
            product_variant_id: true,
            quantity: true,
            notes: true,
            // La bandera es la primera guarda del resend: si el item NUNCA
            // fue consumido al disparar, no es reenviable — es un fire
            // inicial. Lo mandamos al fire normal en lugar de inventar
            // un ticket con consumo cero.
            inventory_consumed_at_fire: true,
            // Decisión reuse/waste del flujo de cancelación
            // (`after_fire_reused | after_fire_waste`). Define si el remake
            // re-consume insumos o solo reimprime el ticket.
            cancellation_type: true,
            // F-008: `orders` NO tiene `cancelled_at` (solo `order_items`).
            // El guard anti-replay del remake lo deriva de aquí (máximo).
            cancelled_at: true,
            // QUI-761 r4 P1-1 — hecho de servicio: con la opción B una línea
            // entregada por el mesero deja su fila KDS `expired`, así que el
            // veto del paso 4 no puede mirar solo `kitchen_ticket_items`.
            delivered_at: true,
            products: {
              select: {
                id: true,
                kds_id: true,
              },
            },
            product_variants: {
              select: { id: true, name: true, product_id: true },
            },
          },
        },
      },
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ORDER_NOT_FOUND);
    }
    if (!order.order_items || order.order_items.length === 0) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ITEM_NOT_FOUND);
    }

    // 2. Validar estado de la orden. `refunded` nunca recibe resend.
    //    `cancelled` SOLO admite el remake post-cancelación: TODOS los
    //    `order_item_ids` con decisión reuse/waste (`cancellation_type` en
    //    `after_fire_reused | after_fire_waste`) y `reason='remake_dish'`.
    //    Un `lost_command` sobre orden cancelada sigue bloqueado (no hay
    //    comanda perdida que recuperar: la orden murió). Cualquier otro
    //    estado (created, processing, delivered, finished) es legítimo porque
    //    un ticket se puede perder en cualquier momento de la cadena mientras
    //    la orden siga activa.
    const orderState = await this.prisma.orders.findUnique({
      where: { id: order.id },
      select: { state: true },
    });
    const postCancelRemake = isPostCancelRemake(
      orderState?.state, dto.reason, order.order_items,
    );
    if (
      orderState?.state === 'refunded' ||
      (orderState?.state === 'cancelled' && !postCancelRemake)
    ) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE);
    }

    // 3. Validar que CADA item está consumido y pertenece a la orden. Si
    //    alguno no cumple, rechaza — el cliente puede entonces decidir si
    //    dispara un fire normal o elimina ese id del payload.
    for (const item of order.order_items) {
      if (!item.inventory_consumed_at_fire) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
          `El item #${item.id} nunca fue consumido al disparar a cocina. ` +
            `Use el fire normal en lugar del resend para items sin consumir.`,
        );
      }
    }

    // 4. Validar que ninguno de los items ya fue entregado al cliente. Un
    //    ticket de un item entregado no se reenvía: la cocina ya cocinó el
    //    plato y el cliente ya lo tiene. Si la operación humana insiste, el
    //    operador edita el pedido o crea uno nuevo.
    //
    //    Se levanta SOLO en el remake post-cancelación: la orden cancelada ya
    //    entregó (o desechó) esos platos y el remake los cocina de nuevo por
    //    decisión explícita del operador.
    //
    //    QUI-761 r4 P1-1 — el veto mira también `order_items.delivered_at`:
    //    una línea vencida (`expired`) que el mesero entregó conserva su fila
    //    KDS `expired` (opción B), y sin esto se recocinaría y reconsumiría.
    if (!postCancelRemake) {
      const servedIds = order.order_items
        .filter((it) => it.delivered_at != null)
        .map((it) => it.id);
      if (servedIds.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
          `Los items #${servedIds.join(', ')} ya fueron entregados y no se reenvían. ` +
            `Cree un nuevo pedido si el cliente quiere repetir el plato.`,
        );
      }
      const deliveredRows = await this.prisma.kitchen_ticket_items.findMany({
        where: {
          order_item_id: { in: order.order_items.map((it) => it.id) },
          status: 'delivered',
        },
        select: { order_item_id: true },
      });
      if (deliveredRows.length > 0) {
        const ids = Array.from(
          new Set(deliveredRows.map((r) => r.order_item_id)),
        ).join(', ');
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
          `Los items #${ids} ya fueron entregados y no se reenvían. ` +
            `Cree un nuevo pedido si el cliente quiere repetir el plato.`,
        );
      }
    }

    // 5. Resolver KDS por item — mismo patrón que `fireOrderItemsInTx`. Si los
    //    items enrutan a estaciones distintas, son tickets distintos. El
    //    `UNIQUE (store_id, kds_id, business_date, daily_number)` exige
    //    poblar `kds_id` y `business_date` (los NULL no colisionan en
    //    Postgres), y un resend en NULL podría insertar duplicados sin
    //    que el P2002 nos avisara. Por eso los populamos explícitamente.
    const defaultKds = await this.prisma.kds.findFirst({
      where: { store_id, is_default: true, is_active: true },
      select: { id: true },
    });
    if (!defaultKds) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_NO_DEFAULT_KDS);
    }

    // Modo cocina fisico: sin estaciones, todo al KDS por defecto (un ticket).
    const restaurant = await loadRestaurantSettings(this.prisma, store_id);
    const kitchenMode = normalizeKitchenMode(
      (restaurant as { kitchen_mode?: unknown } | null | undefined)?.kitchen_mode,
    );
    const isPhysicalKitchen = kitchenMode === 'physical';

    const kdsByProduct = new Map<number, number>();
    for (const item of order.order_items) {
      if (item.product_id) {
        kdsByProduct.set(
          item.product_id,
          isPhysicalKitchen
            ? defaultKds.id
            : (item.products?.kds_id ?? defaultKds.id),
        );
      }
    }

    const businessDate = await this.getBusinessDate(store_id);
    const businessDateAsDate = new Date(`${businessDate}T00:00:00.000Z`);

    // 6. Partición por decisión de cancelación (plan remake post-cancelación).
    //
    //    - `lost_command`: `after_fire_waste` cocina DE NUEVO (paso 6b); el
    //      resto reimprime SIN consumo (paso 6c). Comportamiento histórico.
    //    - `remake_dish` post-cancelación (D.3): TODOS los items van por UN
    //      SOLO fire canónico (paso 6b con todos los ids). El reuso D.2
    //      devolvió los insumos al stock, así que recocinar SIN consumir
    //      sería plato gratis + stock inflado; la merma también necesita
    //      insumos frescos. Reimprimir sin consumo quedó prohibido aquí.
    const wasteItems = order.order_items.filter(
      (it) => isWasteRemakeType(it.cancellation_type),
    );
    // D.3: en remake, el conjunto a disparar es TODO lo pedido (reuso y
    // merma en una sola pasada); en lost_command, solo el waste histórico.
    const remakeIds = postCancelRemake
      ? order.order_items.map((it) => it.id)
      : null;

    // 6a. Tickets viejos candidatos a cancelacion (solo en `lost_command`).
    //
    // Buscamos TODOS los tickets previos que tengan AL MENOS UN item de los
    // reenviados, sin importar el estado del item, PERO limitamos la
    // cancelacion a los que NO estan en estado terminal (`delivered`): un
    // ticket cuyo item ya fue entregado no se cancela retroactivamente — ya
    // cuenta como coccion real para el reporte historico.
    //
    // Si reason='remake_dish', esta lista queda vacia y el comportamiento es
    // el viejo (dos tickets vivos apuntando al mismo item, ambos reales).
    const oldTicketIdsToCancel: number[] =
      dto.reason === 'lost_command'
        ? Array.from(
            new Set(
              (
                await this.prisma.kitchen_ticket_items.findMany({
                  where: {
                    order_item_id: { in: order.order_items.map((it) => it.id) },
                    status: { in: ['pending', 'in_preparation'] },
                    // Acotar al mismo `business_date` del reenvío: un
                    // pendiente de hace semanas es problema de QUI-761
                    // (caducidad por dia), no del resend. Cancelar
                    // tickets historicos como efecto colateral de una
                    // accion sobre datos de hoy es una escritura sobre
                    // datos que nadie pidio cambiar.
                    kitchen_ticket: {
                      business_date: businessDateAsDate,
                    },
                  },
                  select: { kitchen_ticket_id: true },
                })
              ).map((row) => row.kitchen_ticket_id),
            ),
          )
        : [];

    // 6b. Camino CON consumo (waste): los items `after_fire_waste` perdieron
    //     sus insumos (merma) y el remake cocina DE NUEVO con insumos nuevos.
    //     Se flipea la bandera a false EN-TX y se delega a
    //     `fireOrderItemsInTx` (explota el BOM otra vez, descuenta stock,
    //     reconoce COGS y re-flipea la bandera a true). NO se reimplementa
    //     la explosión: `prepareFireContext` corre DENTRO del mismo tx (su
    //     firma lo soporta) para que vea la bandera ya flipeada.
    //
    //     Si el prepare no encuentra nada disparable (ej. item no-prepared),
    //     se restaura la bandera y esos ids caen al camino sin consumo (6c).
    //     El tx siempre commitea un estado consistente: nunca deja la
    //     bandera en false sin su consumo.
    let wasteTicketIds: number[] = [];
    let wasteCogsTotal = 0;
    let wasteConsumedLineCount = 0;
    let wasteRefiredItemIds: number[] = [];
    const fallbackReuseIds: number[] = [];
    // D.3: en remake el fire cubre reuso+merma en una pasada; en lost, waste.
    const fireIds = remakeIds ?? wasteItems.map((it) => it.id);
    if (fireIds.length > 0) {
      // F-008: la orden se considera cancelada cuando cae su ÚLTIMA línea;
      // un remake posterior a ese momento es el replay a rechazar.
      let orderCancelledAt: number | null = null;
      const orderItemsForGuard = (
        order as {
          order_items?: Array<{ cancelled_at?: Date | string | null }>;
        }
      ).order_items ?? [];
      for (const it of orderItemsForGuard) {
        if (!it.cancelled_at) continue;
        const t = new Date(it.cancelled_at).getTime();
        if (orderCancelledAt == null || t > orderCancelledAt) {
          orderCancelledAt = t;
        }
      }
      const wasteResult = await this.prisma.$transaction(async (tx) => {
        // D.3 guard anti-replay (solo remake): si YA existe un ticket
        // nacido DESPUÉS de la cancelación para estos items, este resend
        // es un replay — rechazar sin segunda salida de stock. Por estado
        // no sirve (un `ready`/`in_preparation` original sobrevive a la
        // cancelación); por tiempo sí: el remake nace tras cancelar.
        // Sin `cancelled_at` (legado), fallar cerrado: cualquier fila
        // previa para estos items bloquea (nunca 500, nunca duplicado).
        if (remakeIds) {
          const alreadyRemade = await tx.kitchen_ticket_items.findFirst({
            where: {
              order_item_id: { in: remakeIds },
              ...(orderCancelledAt != null
                ? {
                    kitchen_ticket: {
                      created_at: { gt: new Date(orderCancelledAt) },
                    },
                  }
                : {}),
            },
          });
          if (alreadyRemade) {
            throw new VendixHttpException(
              ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
              `Los items #${remakeIds.join(', ')} ya tienen un remake posterior a la cancelación. ` +
                `Cree un nuevo pedido si el cliente quiere repetir el plato.`,
            );
          }
        }
        await tx.order_items.updateMany({
          where: { id: { in: fireIds } },
          data: { inventory_consumed_at_fire: false },
        });
        const ctx = await this.prepareFireContext(dto.order_id, fireIds, tx, {
          includeCancelled: true,
        });
        if (!ctx) {
          await tx.order_items.updateMany({
            where: { id: { in: fireIds } },
            data: { inventory_consumed_at_fire: true },
          });
          // D.3: en remake, nada re-disparable es un rechazo ruidoso, no
          // una reimpresión silenciosa sin consumo (ese era el hueco).
          if (remakeIds) {
            throw new VendixHttpException(
              ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
              `Ninguno de los items #${fireIds.join(', ')} es re-disparable. ` +
                `Ajuste los ids o dispare un fire normal.`,
            );
          }
          return null;
        }
        if (ctx.skippedItemIds.length > 0) {
          await tx.order_items.updateMany({
            where: { id: { in: ctx.skippedItemIds } },
            data: { inventory_consumed_at_fire: true },
          });
          // D.3: en remake, un parcial silencioso (unos recocinan, otros
          // reimprimen gratis) reabre el hueco: todo o nada ruidoso.
          if (remakeIds) {
            throw new VendixHttpException(
              ErrorCodes.KITCHEN_FIRE_NOT_RESENDABLE,
              `Los items #${ctx.skippedItemIds.join(', ')} no son re-disparables. ` +
                `Sáquelos del payload o dispare un fire normal.`,
            );
          }
          fallbackReuseIds.push(...ctx.skippedItemIds);
        }
        // QUI-1000: a wasted dish lost its add-ons too, so the remake claims
        // and deducts them again (`planAddonConsumption`, inside the fire,
        // claims by this marker). A post-cancel remake resets every fired
        // line: the reuse disposal also gave its add-ons back to stock. Only
        // items that really fire are reset: a resend that aborts or skips an
        // item keeps its marker, so a later fire never deducts those add-ons
        // twice.
        const wasteIdSet = new Set(wasteItems.map((it) => it.id));
        const addonResetIds = remakeIds
          ? ctx.firedItemIds
          : ctx.firedItemIds.filter((id) => wasteIdSet.has(id));
        if (addonResetIds.length > 0) {
          await tx.order_items.updateMany({
            where: { id: { in: addonResetIds } },
            data: { addons_consumed_at: null },
          });
        }
        return this.fireOrderItemsInTx(tx, store_id, {
          ...ctx,
          includeCancelled: true,
          reconsumeAddonItemIds: addonResetIds,
          historyExtras: { resend: true, reason: dto.reason },
          fromServer: opts?.fromServer,
        });
      }, { timeout: 20_000, maxWait: 5_000 });
      if (wasteResult) {
        wasteTicketIds = wasteResult.ticketIds;
        wasteCogsTotal = wasteResult.cogsTotal;
        wasteConsumedLineCount = wasteResult.consumedLineCount;
        wasteRefiredItemIds = wasteResult.firedItemSnapshots.map(
          (s) => s.orderItemId,
        );
      } else {
        fallbackReuseIds.push(...fireIds);
      }
    }

    // 6c. Camino SIN consumo (reused + resto + caídos del waste): el gemelo
    //     original del fire que SOLO crea tickets. Corre DESPUÉS del waste
    //     para absorber sus `fallbackReuseIds`. La cancelación de tickets
    //     viejos vive en este tx (como antes); el waste nunca cancela.
    //     Mismo advisory lock + count + daily_number que el fire normal,
    //     agrupando por kds_id cuando los items enrutan a estaciones
    //     distintas.
    const plainItems = order.order_items.filter(
      (it) =>
        (!isWasteRemakeType(it.cancellation_type) ||
          fallbackReuseIds.includes(it.id)) &&
        // D.3: lo que el fire canónico ya recocinó no se reimprime.
        // En lost_command es no-op (el waste disparado ya estaba excluido
        // por tipo); en remake expulsa al reuso del camino sin consumo.
        !wasteRefiredItemIds.includes(it.id),
    );
    const snapshotsByKds = new Map<
      number,
      Array<{
        orderItemId: number;
        productId: number;
        productName: string;
        quantity: number;
        productVariantId: number | null;
        variantLabel: string | null;
        notes: string | null;
      }>
    >();
    for (const item of plainItems) {
      if (!item.product_id) continue;
      const kdsId = kdsByProduct.get(item.product_id) ?? defaultKds.id;
      const snap = {
        orderItemId: item.id,
        productId: item.product_id,
        productName: item.product_name,
        quantity: Number(item.quantity || 0),
        productVariantId: item.product_variant_id ?? null,
        variantLabel: this.variantLabelFor(item),
        // QUI-1152: sin el `[BOOKING:{...}]` de un servicio agendado.
        notes: stripBookingMarker(item.notes) ?? null,
      };
      const bucket = snapshotsByKds.get(kdsId);
      if (bucket) bucket.push(snap);
      else snapshotsByKds.set(kdsId, [snap]);
    }

    const plainTicketIds: number[] = await this.prisma.$transaction(
      async (tx) => {
        const ids: number[] = [];
        const comandas: Array<{ id: number; kds_id: number }> = [];

        // 6c.i Cancelar los tickets viejos en la MISMA transaccion. Solo
        // se invoca si la razon es `lost_command` — si el operador eligio
        // `remake_dish`, oldTicketIdsToCancel viene vacio y este bloque es
        // no-op. El helper `cancelTicketInTx` flipea el ticket a 'cancelled'
        // y a sus items pendientes/preparacion a 'cancelled' tambien
        // (ignora `delivered` y `ready`, que ya cuentan como coccion real).
        //
        // Contexto de inventario: la cancelacion aqui es de TICKET, no de
        // INVENTARIO. La merma ya se firmo al disparar el primer fire y
        // `payments.updateInventoryFromOrder:2554` ya protege contra doble
        // descuento via `if (item.inventory_consumed_at_fire === true)
        // continue;`. Cancelar la reimpresion no devuelve nada al stock
        // (la fila `kitchen_ticket_items` vieja pasa a cancelled; el row
        // de `inventory_transactions` del consumo original sigue intacto y
        // estampado al turno de QUI-760 si corresponde).
        for (const oldTicketId of oldTicketIdsToCancel) {
          await this.cancelTicketInTx(tx, oldTicketId);
        }

        // Modo cocina fisico: el ticket reenviado nace en preparacion.
        const bornStatus =
          kitchenMode === 'physical' ? 'in_preparation' : 'pending';

        // Orden estable por kds_id: mismo shape que el fire normal.
        for (const kdsId of [...snapshotsByKds.keys()].sort((a, b) => a - b)) {
          const snaps = snapshotsByKds.get(kdsId)!;

          // El lock y el count son POR ESTACION y POR DIA — un restaurante
          // con dos tickets #1 simultáneos en dos cocinas distintas es lo
          // que este lock evita. Mismo patrón que `fireOrderItemsInTx:875`.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${store_id}::int, hashtext(${businessDate} || ':' || ${kdsId}::text)::int)`;
          const sameDayCount = await tx.kitchen_tickets.count({
            where: {
              store_id,
              kds_id: kdsId,
              business_date: businessDateAsDate,
            },
          });

          const ticket = await tx.kitchen_tickets.create({
            data: {
              store_id,
              order_id: order.id,
              // Misma mesa que el fire normal (vía el snapshot del order):
              // NULL para mostrador / delivery. El resend hereda la mesa
              // del pedido original, no del ticket anterior.
              table_id: order.table_sessions?.[0]?.table_id ?? null,
              kds_id: kdsId,
              status: bornStatus,
              daily_number: sameDayCount + 1,
              business_date: businessDateAsDate,
              fired_at: new Date(),
              items: {
                create: snaps.map((snap) => ({
                  order_item_id: snap.orderItemId,
                  product_id: snap.productId,
                  quantity: snap.quantity,
                  status: bornStatus,
                  // El snapshot del variant_label viaja igual que en el
                  // fire normal — inmutable a cambios posteriores del
                  // nombre de la variante.
                  product_variant_id: snap.productVariantId,
                  variant_label: snap.variantLabel,
                  notes: snap.notes,
                })),
              },
            },
            include: { items: true },
          });
          ids.push(ticket.id);
          comandas.push({ id: ticket.id, kds_id: kdsId });
        }
        await queueComandasInTx(tx, {
          store_id,
          order_id: order.id,
          restaurant,
          tickets: comandas,
          requested_by: user_id,
          from_server: opts?.fromServer,
        });

        // Historial de orden: reimpresión sin consumo = `kitchen_fired` con
        // `resend: true`, en el mismo tx que creó los tickets nuevos.
        await this.recordKitchenFiredEvent(tx, {
          orderId: order.id,
          storeId: store_id,
          ticketIds: ids,
          orderItemIds: plainItems
            .filter((it) => it.product_id)
            .map((it) => it.id),
          kdsIds: [...snapshotsByKds.keys()].sort((a, b) => a - b),
          extras: {
            resend: true,
            ...(dto.reason ? { reason: dto.reason } : {}),
            ...(oldTicketIdsToCancel.length > 0
              ? { cancelled_ticket_ids: oldTicketIdsToCancel }
              : {}),
          },
        });
        return ids;
      },
      { timeout: 20_000, maxWait: 5_000 },
    );

    const ticketIds = [...plainTicketIds, ...wasteTicketIds];

    // 7a. `kitchen.fired` SOLO cuando el remake consumió insumos NUEVOS
    //     (camino waste con líneas de BOM). Es un consumo real y su COGS
    //     (DR 6135 / CR 1435) debe asentarse como en cualquier fire. Los
    //     remakes sin consumo no lo emiten (como hoy).
    const wastePrimaryTicketId = wasteTicketIds[0];
    if (
      wastePrimaryTicketId !== undefined &&
      wasteConsumedLineCount > 0
    ) {
      try {
        this.eventEmitter.emit('kitchen.fired', {
          kitchen_ticket_id: wastePrimaryTicketId,
          kitchen_ticket_ids: wasteTicketIds,
          order_id: order.id,
          organization_id,
          store_id,
          total_cost: wasteCogsTotal,
          consumed_line_count: wasteConsumedLineCount,
          user_id,
        });
      } catch (err) {
        this.logger.error(
          `Failed to emit kitchen.fired for waste remake tickets ${wasteTicketIds.join(', ')}: ${
            (err as Error).message
          }`,
          (err as Error).stack,
        );
      }
    }

    // 7. Emitir `ticket.created` por cada uno (igual que el fire normal:
    //    después del commit, best-effort). El tipo es `ticket.created`
    //    según el union declarado en el frontend
    //    (`kitchen-ticket.interface.ts:136`). NO `kitchen.ticket.created`.
    try {
      const tickets = await this.prisma.kitchen_tickets.findMany({
        where: { id: { in: ticketIds }, store_id },
        include: KITCHEN_TICKET_INCLUDE,
      });
      await this.signTicketPayload(tickets);
      for (const ticket of tickets) {
        this.pushKitchenEvent(store_id, {
          type: 'ticket.created',
          ticket,
          ts: Date.now(),
        });
      }
      this.requestComandaPrint(store_id, tickets);
    } catch (err) {
      this.logger.warn(
        `Failed to push SSE for resend tickets ${ticketIds.join(', ')}: ${
          (err as Error).message
        }`,
      );
    }

    // 8. Emitir `ticket.cancelled` por cada viejo cancelado (solo si
    //    `lost_command`). Usamos `emitTicketCancelledEvent` que ya invoca
    //    el imputador de QUI-760
    //    (`KdsSessionsService.attributeOpenSessionToTicketConsumption`) en
    //    post-commit — la guarda `kds_session_id IS NULL` deja quietas
    //    las inventory_transactions del consumo original que ya estan
    //    estampadas. Si hay filas sin estampar, se imputan al turno
    //    actual. El resend no las altera.
    for (const oldTicketId of oldTicketIdsToCancel) {
      await this.emitTicketCancelledEvent(oldTicketId);
    }

    // El primario es el de menor kds_id (mismo criterio que el fire
    // normal): tanto el camino sin consumo como el waste insertan por
    // kds_id ascendente, así que el primero del merge es el primario.
    return {
      ticketId: ticketIds[0],
      ticketIds,
      firedItemIds: order.order_items.map((it) => it.id),
      cancelledTicketIds: oldTicketIdsToCancel,
      wasteRefiredItemIds,
    };
  }

  /**
   * QUI-650 (L5) — vista previa de insumos SIN escribir y sin órdenes
   * persistidas: para platos que aún no existen como `order_items` (líneas
   * "agregar" del editor por diferencias). Resuelve receta activa por
   * (producto, variante), explota el BOM y valida los insumos rastreados con
   * la misma agregación del fire (`buildIngredientDemandLines` +
   * `findInsufficientLines kind:'ingredient'`). Devuelve la política vigente
   * (`allowIngredientOveruse`) para que el llamador decida bloquear o avisar.
   */
  async previewIngredientShortfall(
    dishes: Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      product_name: string;
    }>,
    opts: { tx?: Prisma.TransactionClient } = {},
  ): Promise<{
    allowIngredientOveruse: boolean;
    shortages: InsufficientStockItem[];
  }> {
    const storeId = RequestContextService.getContext()?.store_id;
    const policy = await this.stockValidatorService.resolveInventoryPolicy(
      storeId as number,
      opts.tx,
    );
    if (dishes.length === 0) {
      return {
        allowIngredientOveruse: policy.allowIngredientOveruse,
        shortages: [],
      };
    }
    const db: any = opts.tx ?? this.prisma;
    const recipes: Array<{
      id: number;
      product_id: number;
      product_variant_id: number | null;
    }> = await db.recipes.findMany({
      where: {
        product_id: { in: [...new Set(dishes.map((d) => d.product_id))] },
        is_active: true,
      },
      select: { id: true, product_id: true, product_variant_id: true },
    });
    const exactByPair = new Map<string, (typeof recipes)[number]>();
    const baseByProduct = new Map<number, (typeof recipes)[number]>();
    for (const r of recipes) {
      if (r.product_variant_id != null) {
        exactByPair.set(this.recipeKey(r.product_id, r.product_variant_id), r);
      } else {
        baseByProduct.set(r.product_id, r);
      }
    }
    const bomCache = new Map<number, BomExplosionLine[]>();
    const items: Array<{
      orderItem: { id: number; quantity: number; product_name: string };
      bomLines: BomExplosionLine[];
    }> = [];
    for (const [index, d] of dishes.entries()) {
      const recipe = this.resolveRecipeForVariant(
        exactByPair,
        baseByProduct,
        d.product_id,
        d.product_variant_id ?? null,
      );
      if (!recipe) continue; // sin receta activa: no consume insumos al disparar
      let bom = bomCache.get(recipe.id);
      if (!bom) {
        bom = await this.recipesService.explodeBom(
          recipe.id,
          { [recipe.id]: 1 },
          undefined,
          { stopAtBatchProduced: true },
        );
        bomCache.set(recipe.id, bom);
      }
      items.push({
        orderItem: {
          id: index,
          quantity: d.quantity,
          product_name: d.product_name,
        },
        bomLines: bom,
      });
    }
    const resolvedByItem = await this.resolveBatchForItems(
      items,
      new Map(),
      opts.tx,
      new Map(),
    );
    const demands = this.buildIngredientDemandLines(
      items,
      new Map(),
      resolvedByItem,
    );
    const shortages = await this.stockValidatorService.findInsufficientLines(
      demands,
      { tx: opts.tx, kind: 'ingredient' },
    );
    return {
      allowIngredientOveruse: policy.allowIngredientOveruse,
      shortages,
    };
  }

  /**
   * QUI-1000 — adiciones vendidas por línea (`order_item_options`), para los
   * modales de envío y de verificación. Una sola lectura para N líneas; sin
   * filas devuelve un Map vacío y el payload queda con `addons: []`.
   *
   * La cantidad sale de `addonServedQuantity`, la MISMA regla del ticket
   * (`decorateTicketAddons`) y del descuento (`expandProduction`): una adición
   * `per_unit` en una línea de 2 se muestra ×2. Sin eso el modal decía «×250»
   * donde el ticket y el inventario usan 500 g.
   */
  private async loadAddonsByItem(
    lines: Array<{ id: number; quantity: unknown }>,
  ): Promise<Map<number, KitchenPreviewAddon[]>> {
    const result = new Map<number, KitchenPreviewAddon[]>();
    if (lines.length === 0) return result;
    const lineQtyById = new Map<number, number>(
      lines.map((l) => [l.id, Number(l.quantity) || 0]),
    );
    const rows = await this.prisma.order_item_options.findMany({
      where: { order_item_id: { in: [...lineQtyById.keys()] } },
      select: {
        order_item_id: true,
        group_name: true,
        option_name: true,
        scope: true,
        quantity: true,
        uom: true,
        note: true,
      },
      orderBy: { id: 'asc' },
    });
    for (const row of rows) {
      const served = addonServedQuantity(
        row.quantity ?? 0,
        row.scope,
        lineQtyById.get(row.order_item_id) ?? 0,
      );
      const entry: KitchenPreviewAddon = {
        group_name: row.group_name,
        option_name: row.option_name,
        // 4 decimales (la escala de la columna): 0.1 × 3 no debe leerse
        // 0.30000000000000004 en el modal.
        quantity: Number.isFinite(served) ? Math.round(served * 10000) / 10000 : 0,
        uom: row.uom ?? null,
        note: row.note ?? null,
      };
      const bucket = result.get(row.order_item_id);
      if (bucket) bucket.push(entry);
      else result.set(row.order_item_id, [entry]);
    }
    return result;
  }

  async previewFire(
    orderId: number,
    candidateOrderItemIds: number[],
  ): Promise<{
    order_id: number;
    items: Array<{
      order_item_id: number;
      product_id: number | null;
      product_name: string;
      quantity: number;
      notes: string | null;
      /**
       * QUI-1000 — adiciones vendidas de la línea (grupo, nombre, cantidad y
       * nota). El modal "Verificar ticket para cocinar" las ignoraba y el
       * cocinero preparaba el plato sin saber qué adiciones llevaba.
       */
      addons: KitchenPreviewAddon[];
      has_active_recipe: boolean;
      components: Array<{
        component_product_id: number;
        name: string;
        sku: string | null;
        stock_unit: string | null;
        /** Cantidad total para ESTA línea (ya multiplicada por su cantidad). */
        quantity: number;
        depth: number;
        path_recipe_ids: number[];
      }>;
    }>;
    skipped_item_ids: number[];
  }> {
    const ctx = await this.prepareFireContext(orderId, candidateOrderItemIds);
    // `prepareFireContext` devuelve null cuando NINGUN item es elegible (todos ya
    // consumidos, o ninguno es prepared). Para una previsualizacion eso no es un
    // error: es "no hay nada que confirmar", y el modal debe poder decirlo en vez
    // de reventar.
    if (!ctx) {
      return { order_id: orderId, items: [], skipped_item_ids: candidateOrderItemIds };
    }

    // Un solo lookup de catálogo para todos los componentes de todos los items:
    // resolver el nombre por línea haría N consultas donde una alcanza, y un
    // envío de 10 platos son decenas de hojas.
    const componentIds = new Set<number>();
    for (const it of ctx.preparedItems) {
      for (const line of it.bomLines) componentIds.add(line.component_product_id);
    }
    const components =
      componentIds.size > 0
        ? await this.prisma.products.findMany({
            where: { id: { in: [...componentIds] } },
            select: { id: true, name: true, sku: true, stock_unit: true },
          })
        : [];
    // Tipo explicito por la misma razon que arriba: el Map inferido desde un
    // `map` sobre tuplas ensancha el valor a `{}` y los accesos fallan.
    type ComponentMeta = {
      id: number;
      name: string;
      sku: string | null;
      stock_unit: string | null;
    };
    const byId = new Map<number, ComponentMeta>(
      components.map((c) => [c.id, c as ComponentMeta]),
    );

    // La nota se lee de `order_items.notes`: es el camino de captura que el
    // cocinero traduce a exclusiones cuando la petición no calza con un
    // ingrediente exacto ("poca sal", "bien cocido").
    const allItemIds = [
      ...ctx.preparedItems.map((i) => i.orderItem.id),
      ...ctx.recipeLessItems.map((i) => i.id),
    ];
    const notesRows =
      allItemIds.length > 0
        ? await this.prisma.order_items.findMany({
            where: { id: { in: allItemIds } },
            select: { id: true, notes: true },
          })
        : [];
    // Tipo explicito: con el `?? null`, TS ensancha el valor del Map a `{}`.
    // QUI-1152: el modal muestra el texto de la persona, nunca la reserva.
    const notesById = new Map<number, string | null>(
      notesRows.map((r) => [r.id, stripBookingMarker(r.notes) ?? null]),
    );

    // QUI-1000 — adiciones vendidas de cada línea, para el modal de envío.
    // Con la cantidad de la línea: las `per_unit` se multiplican por ella.
    const addonsByItem = await this.loadAddonsByItem([
      ...ctx.preparedItems.map((i) => ({
        id: i.orderItem.id,
        quantity: i.orderItem.quantity,
      })),
      ...ctx.recipeLessItems.map((i) => ({ id: i.id, quantity: i.quantity })),
    ]);

    return {
      order_id: orderId,
      items: [
        ...ctx.preparedItems.map((it) => ({
          order_item_id: it.orderItem.id,
          product_id: it.orderItem.product_id,
          product_variant_id: it.orderItem.product_variant_id ?? null,
          variant_attributes: it.orderItem.variant_attributes ?? null,
          product_name: it.orderItem.product_name,
          quantity: Number(it.orderItem.quantity || 0),
          notes: notesById.get(it.orderItem.id) ?? null,
          addons: addonsByItem.get(it.orderItem.id) ?? [],
          has_active_recipe: true,
          components: it.bomLines.map((line) => {
            const meta = byId.get(line.component_product_id);
            return {
              component_product_id: line.component_product_id,
              name: meta?.name ?? `#${line.component_product_id}`,
              sku: meta?.sku ?? null,
              stock_unit: meta?.stock_unit ?? null,
              // `explodeBom` ya aplicó merma y yield en cada nivel; se multiplica
              // por la cantidad de la línea para que el modal muestre lo que
              // realmente se va a descontar y no la receta unitaria.
              quantity: line.quantity * Number(it.orderItem.quantity || 0),
              depth: line.depth,
              path_recipe_ids: line.path_recipe_ids,
            };
          }),
        })),
        ...ctx.recipeLessItems.map((it) => ({
          order_item_id: it.id,
          product_id: it.product_id,
          product_variant_id: it.product_variant_id ?? null,
          variant_attributes: it.variant_attributes ?? null,
          product_name: it.product_name,
          quantity: Number(it.quantity || 0),
          notes: notesById.get(it.id) ?? null,
          addons: addonsByItem.get(it.id) ?? [],
          has_active_recipe: false,
          components: [],
        })),
      ],
      skipped_item_ids: ctx.skippedItemIds,
    };
  }

  /**
   * VERIFICACION DE TICKET — QUI-655.
   *
   * Devuelve, por cada platillo del ticket, su receta con los insumos que va a
   * consumir y cuales vienen EXCLUIDOS. Es lo que alimenta el modal obligatorio
   * para pasar de pendiente a en preparacion.
   *
   * Por que NO reusa `/preview`: el preview parte de `prepareFireContext`, que
   * descarta los items con `inventory_consumed_at_fire = true` — una condicion del
   * ENVIO. Al verificar, el item ya paso por el fire, asi que el preview lo excluia
   * y el modal llegaba vacio. Esta lectura parte del TICKET, no de la elegibilidad
   * para enviar.
   *
   * Contrato identico al del preview a proposito, para que el modal se reutilice
   * sin bifurcar su codigo.
   */
  async getTicketVerification(ticketId: number): Promise<{
    order_id: number;
    items: Array<{
      order_item_id: number;
      product_id: number | null;
      product_name: string;
      quantity: number;
      notes: string | null;
      /** QUI-1000 — adiciones de la línea (grupo, nombre, cantidad, nota). */
      addons: KitchenPreviewAddon[];
      has_active_recipe: boolean;
      excluded_component_ids: number[];
      /** QUI-1457 — lo quitado, con nombre: puede ser una preparación por lotes. */
      excluded_components: Array<{ component_product_id: number; name: string }>;
      components: Array<{
        component_product_id: number;
        name: string;
        sku: string | null;
        stock_unit: string | null;
        quantity: number;
        depth: number;
        path_recipe_ids: number[];
        /** QUI-1457 — quitado por sí mismo o por venir de una preparación quitada. */
        removed: boolean;
      }>;
    }>;
    skipped_item_ids: number[];
  }> {
    const { ticket } = await this.getTicketForStore(ticketId);
    const rawItems: any[] = (ticket as any).items ?? [];

    const items: any[] = [];
    const componentIds = new Set<number>();
    const perItem: Array<{ item: any; bom: BomExplosionLine[] }> = [];
    // CP-POLLO-ARABE-727 A.7 — cache explodeBom per recipeId so N lines sharing
    // the same recipe cost 1 explosion, not N. Mirrors prepareFireContext.
    const bomCache = new Map<number, BomExplosionLine[]>();

    // Recetas-por-variante (paso 5): índice por par (producto, variante) sobre
    // TODAS las recetas que ya viajan en el include — cada línea resuelve la
    // suya con la misma regla del fire (exacta → base → sin receta). `[0]` era
    // correcto con ≤1 receta por producto; con N elegiría la variante vecina.
    // `KITCHEN_TICKET_INCLUDE` ya carga `product.recipes[]`, así que no hay que
    // re-consultar `recipes.findFirst` por línea — ese era el N+1 del modal de
    // verificación de QUI-655 (10 platos = 10 round-trips).
    const exactRecipeByPair = new Map<string, { id: number }>();
    const baseRecipeByProduct = new Map<number, { id: number }>();
    for (const it of rawItems) {
      if (it.product_id == null) continue;
      for (const r of (it.product?.recipes ?? []) as Array<{
        id: number;
        is_active: boolean;
        product_variant_id: number | null;
      }>) {
        if (r.is_active !== true) continue;
        if (r.product_variant_id != null) {
          exactRecipeByPair.set(
            this.recipeKey(it.product_id, r.product_variant_id),
            r,
          );
        } else {
          baseRecipeByProduct.set(it.product_id, r);
        }
      }
    }

    for (const it of rawItems) {
      const recipe =
        it.product_id != null
          ? this.resolveRecipeForVariant(
              exactRecipeByPair,
              baseRecipeByProduct,
              it.product_id,
              it.product_variant_id ?? null,
            )
          : null;
      // Sin receta activa se devuelve igual, con `components: []`: el cocinero debe
      // verlo en el modal y poder confirmarlo, no que desaparezca. El índice ya
      // solo contiene recetas activas, así que `null` equivale a «sin receta».
      let bom: BomExplosionLine[];
      if (!recipe) {
        bom = [];
      } else {
        const cached = bomCache.get(recipe.id);
        if (cached) {
          bom = cached;
        } else {
          bom = await this.recipesService.explodeBom(recipe.id);
          bomCache.set(recipe.id, bom);
        }
      }
      for (const l of bom) componentIds.add(l.component_product_id);
      perItem.push({ item: it, bom });
    }

    // QUI-1457 — al enviar, una preparación por lotes («Salsa BBQ») se quita
    // entera, con su propio id, pero esta receta llega hasta sus insumos. Con la
    // receta base de cada quitado que no es insumo se ubica lo que sale de él.
    const preparationIds = new Set<number>();
    for (const { item, bom } of perItem) {
      const leafIds = new Set(bom.map((l) => l.component_product_id));
      for (const e of item.exclusions ?? []) {
        componentIds.add(e.component_product_id);
        if (!leafIds.has(e.component_product_id)) preparationIds.add(e.component_product_id);
      }
    }
    const recipeByPreparation = new Map<number, number>();
    if (preparationIds.size > 0) {
      const preparations = await this.prisma.recipes.findMany({
        where: {
          product_id: { in: [...preparationIds] },
          product_variant_id: null,
          is_active: true,
        },
        select: { id: true, product_id: true },
      });
      for (const r of preparations) recipeByPreparation.set(r.product_id, r.id);
    }

    const meta =
      componentIds.size > 0
        ? await this.prisma.products.findMany({
            where: { id: { in: [...componentIds] } },
            select: { id: true, name: true, sku: true, stock_unit: true },
          })
        : [];
    type Meta = { id: number; name: string; sku: string | null; stock_unit: string | null };
    const byId = new Map<number, Meta>(meta.map((m) => [m.id, m as Meta]));

    const orderItemIds = rawItems
      .map((i) => i.order_item_id)
      .filter((v): v is number => typeof v === 'number');
    const orderItems =
      orderItemIds.length > 0
        ? await this.prisma.order_items.findMany({
            where: { id: { in: orderItemIds } },
            select: { id: true, notes: true },
          })
        : [];
    const notesById = new Map<number, string | null>(
      orderItems.map((r) => [r.id, r.notes ?? null]),
    );

    // QUI-1000 — adiciones de cada línea para el modal de verificación, con la
    // cantidad del renglón del ticket (la misma que usa `decorateTicketAddons`).
    const addonsByItem = await this.loadAddonsByItem(
      rawItems
        .filter((i) => typeof i.order_item_id === 'number')
        .map((i) => ({ id: i.order_item_id as number, quantity: i.quantity })),
    );

    for (const { item, bom } of perItem) {
      const qty = Number(item.quantity || 0);
      const excludedIds: number[] = (item.exclusions ?? []).map(
        (e: any) => e.component_product_id,
      );
      const excludedSet = new Set(excludedIds);
      const excludedRecipeIds = new Set(
        excludedIds.map((id) => recipeByPreparation.get(id)),
      );
      items.push({
        order_item_id: item.order_item_id,
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        variant_attributes: item.variant_label ?? null,
        product_name: item.product?.name ?? `#${item.product_id}`,
        quantity: qty,
        // QUI-1152: sin el `[BOOKING:{...}]` de un servicio agendado.
        notes: stripBookingMarker(notesById.get(item.order_item_id) ?? item.notes) ?? null,
        addons: addonsByItem.get(item.order_item_id) ?? [],
        has_active_recipe: bom.length > 0,
        // Lo que ya venia excluido: el modal los arranca desmarcados y por lo tanto
        // TACHADOS, para que el cocinero vea "sin papas" sin leer una nota.
        excluded_component_ids: excludedIds,
        // Sin nombre no viaja: la ventana avisa que falta uno.
        excluded_components: excludedIds.flatMap((id) => {
          const name = byId.get(id)?.name;
          return name ? [{ component_product_id: id, name }] : [];
        }),
        components: bom.map((line) => {
          const m = byId.get(line.component_product_id);
          return {
            component_product_id: line.component_product_id,
            name: m?.name ?? `#${line.component_product_id}`,
            sku: m?.sku ?? null,
            stock_unit: m?.stock_unit ?? null,
            // Multiplicado por la cantidad de la linea: la receta cruda es unitaria
            // y mostrarla asi haria que el cocinero vea menos de lo que se gasta.
            quantity: line.quantity * qty,
            depth: line.depth,
            path_recipe_ids: line.path_recipe_ids,
            removed:
              excludedSet.has(line.component_product_id) ||
              line.path_recipe_ids.some((id) => excludedRecipeIds.has(id)),
          };
        }),
      });
    }

    return { order_id: ticket.order_id, items, skipped_item_ids: [] };
  }

  async prepareFireContext(
    orderId: number,
    candidateOrderItemIds: number[],
    /**
     * Optional Prisma transaction client. When provided, the catalog
     * reads (recipes, BOM, default locations) run inside the caller's
     * $transaction. This is REQUIRED when the caller has just
     * persisted the `order_items` in the same transaction (e.g. the
     * auto-fire path in PaymentsService.processPosPayment) — otherwise
     the read would happen on a separate connection that cannot see
     the just-inserted rows. When omitted, the scoped client is used
     (the public fireOrderItems path).
     */
    tx?: Prisma.TransactionClient,
    /**
     * `includeCancelled` is for `resendOrderItems` only: a waste re-cook and a
     * post-cancel remake fire lines that are cancelled by design. The normal
     * fire path keeps skipping cancelled lines.
     */
    options: { includeCancelled?: boolean } = {},
  ): Promise<PreExplodedFireContext | null> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const user_id = context?.user_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const client = (tx ?? this.prisma) as any;
    const order = await client.orders.findFirst({
      where: { id: orderId, store_id },
      select: {
        id: true,
        store_id: true,
        order_number: true,
        // C.3 QUI-733 — la sesión de mesa ABIERTA (closed_at IS NULL) del pedido,
        // para estampar `kitchen_tickets.table_id` al fire. `orders` no tiene
        // `table_session_id`: la relación vive al revés (table_sessions.order_id).
        // La más reciente; el índice one_open_per_table (A.3) garantiza una sola.
        table_sessions: {
          orderBy: { opened_at: 'desc' },
          take: 1,
          select: { id: true, table_id: true },
        },
        order_items: {
          // Ver nota en `fireOrderItems`: las lineas canceladas no se disparan
          // ni se previsualizan.
          where: {
            id: { in: candidateOrderItemIds },
            ...(options.includeCancelled ? {} : { cancelled_at: null }),
          },
          include: {
            products: {
              select: {
                id: true,
                name: true,
                product_type: true,
                track_inventory: true,
                store_id: true,
                // QUI-651 — estacion destino del plato. NULL => KDS por defecto.
                kds_id: true,
                // CP-POLLO-ARABE-727 A.6 — conteo de variantes para el warn de
                // "producto con variantes y fire sin variante".
                _count: { select: { product_variants: true } },
              },
            },
            // CP-POLLO-ARABE-727 A.6 — arrastre de la variante vendida (ver nota
            // en el include de `fireOrderItems`).
            product_variants: {
              select: { id: true, name: true, product_id: true },
            },
            // QUI-1000 — add-ons are consumed together with the dish.
            order_item_options: { select: ADDON_OPTION_SELECT },
          },
        },
      },
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ORDER_NOT_FOUND);
    }
    if (!order.order_items || order.order_items.length === 0) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ITEM_NOT_FOUND);
    }

    // Partition
    const firedItemIds: number[] = [];
    const skippedItemIds: number[] = [];
    for (const item of order.order_items) {
      if (item.inventory_consumed_at_fire) {
        skippedItemIds.push(item.id);
        continue;
      }
      if (
        !item.product_id ||
        !item.products ||
        item.products.product_type !== 'prepared'
      ) {
        // Not a `prepared` — no recipe to explode. The payment path will
        // still consume it (retail / non-prepared flow). The auto-fire
        // path ignores it.
        skippedItemIds.push(item.id);
        continue;
      }
      // CP-POLLO-ARABE-727 A.6 — mismo guard que `fireOrderItems`: ERR-15
      // (variante que no pertenece al producto) + warn de variante ausente.
      this.assertVariantBelongsToProduct(item);
      this.warnMissingVariantIdForProduct(item);
      firedItemIds.push(item.id);
    }
    if (firedItemIds.length === 0) {
      return null;
    }

    // Resolve recipes + BOM for fired items
    type PreparedItemContext = {
      orderItem: (typeof order.order_items)[number];
      recipeId: number;
      bomLines: BomExplosionLine[];
    };
    const preparedItems: PreparedItemContext[] = [];
    const recipeLessItems: Array<(typeof order.order_items)[number]> = [];
    // CP-POS-SVC-PERF-001 / A.2 — cache explodeBom per recipeId locally so
    // multiple cart lines sharing the same recipe cost 1 explosion (not N).
    const bomCache = new Map<number, BomExplosionLine[]>();
    // CP-POLLO-ARABE-727 A.7 — un único `findMany` en vez de `findFirst` por
    // línea, y por `client` (el tx de la transacción abierta del llamador), no
    // por `this.prisma`: esto era la fuga de pool documentada (1 conexión
    // retenida por la tx + N secuenciales del mismo pool).
    // Recetas-por-variante (paso 5): misma resolución por par que
    // `fireOrderItems` (exacta → base → sin receta; ver nota ahí sobre por qué
    // no se reutiliza `RecipesService.findByProduct` en el camino batch).
    const firedItems = firedItemIds.map((itemId) => {
      const item = order.order_items.find((oi) => oi.id === itemId)!;
      return item;
    });
    const firedProductIds = [
      ...new Set(firedItems.map((item) => item.product_id!)),
    ];
    const activeRecipes =
      firedProductIds.length > 0
        ? await client.recipes.findMany({
            where: {
              product_id: { in: firedProductIds },
              is_active: true,
            },
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              is_active: true,
            },
          })
        : [];
    type ActiveRecipeRow = {
      id: number;
      product_id: number;
      product_variant_id: number | null;
      is_active: boolean;
    };
    const exactRecipeByPair = new Map<string, ActiveRecipeRow>();
    const baseRecipeByProduct = new Map<number, ActiveRecipeRow>();
    for (const r of activeRecipes as ActiveRecipeRow[]) {
      if (r.product_variant_id != null) {
        exactRecipeByPair.set(
          this.recipeKey(r.product_id, r.product_variant_id),
          r,
        );
      } else {
        baseRecipeByProduct.set(r.product_id, r);
      }
    }
    for (const itemId of firedItemIds) {
      const item = order.order_items.find((oi) => oi.id === itemId)!;
      const recipe = this.resolveRecipeForVariant(
        exactRecipeByPair,
        baseRecipeByProduct,
        item.product_id!,
        item.product_variant_id ?? null,
      );
      if (!recipe || !recipe.is_active) {
        recipeLessItems.push(item);
        continue;
      }
      let bomLines = bomCache.get(recipe.id);
      if (!bomLines) {
        bomLines = await this.recipesService.explodeBom(
          recipe.id,
          { [recipe.id]: 1 },
          client,
          { stopAtBatchProduced: true },
        );
        bomCache.set(recipe.id, bomLines);
      }
      preparedItems.push({ orderItem: item, recipeId: recipe.id, bomLines });
    }

    // Pre-resolve default location per leaf product
    const locationByProduct = new Map<number, number>();
    const allLeafProductIds = new Set<number>();
    for (const ctx of preparedItems) {
      for (const line of ctx.bomLines) {
        allLeafProductIds.add(line.component_product_id);
      }
    }
    // CP-POS-SVC-PERF-001 / A.1 — batch the N+1 location lookups into a
    // single Promise.all pass. Stock-location resolution is independent
    // per product, so parallelising is safe and reduces 30+ sequential
    // RTT to 1 round-trip burst.
    const distinctLeafIds = Array.from(allLeafProductIds);
    const locationResults = await Promise.all(
      distinctLeafIds.map((pid) =>
        this.stockLevelManager
          .getDefaultLocationForProduct(pid, undefined, client)
          .then((loc) => [pid, loc] as const)
          .catch(() => [pid, null] as const),
      ),
    );
    for (const [pid, loc] of locationResults) {
      if (loc !== null) locationByProduct.set(pid, loc);
    }

    const businessDate = await this.getBusinessDate(store_id);

    return {
      order: {
        id: order.id,
        order_number: order.order_number,
        table_id: order.table_sessions?.[0]?.table_id ?? null,
      },
      firedItemIds,
      skippedItemIds,
      ...(options.includeCancelled ? { includeCancelled: true } : {}),
      preparedItems,
      recipeLessItems,
      locationByProduct,
      businessDate,
      user_id,
    };
  }

  // ------------------------------------------------ emitKitchenFiredAfterCommit
  /**
   * Plan KDS fire-flows (B2 / B9): emit `kitchen.fired` AND push the KDS SSE
   * snapshot AFTER the caller's $transaction has committed. The caller
   * (POS payment, table close, split) MUST call this from outside the
   * transaction; if the transaction later rolls back, the event was
   * already on the wire (best-effort, matches the public `fireOrderItems`
   * behavior).
   *
   * Returns the same `FireOrderItemsResult` shape the public endpoint
   * returns so the auto-fire callers can attach it to their response.
   */
  async emitKitchenFiredAfterCommit(
    store_id: number,
    organization_id: number | undefined,
    result: {
      ticketId: number;
      /** QUI-651 — un id por estacion involucrada; el SSE los empuja todos. */
      ticketIds: number[];
      firedItemSnapshots: Array<{
        orderItemId: number;
        productId: number;
        productName: string;
        quantity: number;
        // CP-POLLO-ARABE-727 A.6 — mismo shape que `fireOrderItemsInTx`; el
        // auto-fire también conserva la variante en el snapshot.
        productVariantId: number | null;
        variantLabel: string | null;
      }>;
      cogsTotal: number;
      consumedLineCount: number;
    },
    orderId: number,
  ): Promise<FireOrderItemsResult> {
    const fired_item_ids = result.firedItemSnapshots.map(
      (s) => s.orderItemId,
    );
    // Plan KDS fire-flows — COGS integrity fix: the auto-fire callers (POS
    // payment B5/B6, split B7) build this event AFTER their own commit and
    // pass organization_id=undefined. Without a valid org the accounting
    // listener cannot resolve the org-scoped COGS mapping/accounting entity,
    // so the `kitchen.fired` journal entry (DR 6135 / CR 1435) is silently
    // dropped — inventory leaves the books but COGS is never recognized.
    // Derive the org from the request context (the same source the manual
    // fire path uses inline) so auto-fired sales post their COGS too.
    const effective_organization_id =
      organization_id ?? RequestContextService.getContext()?.organization_id;
    try {
      this.eventEmitter.emit('kitchen.fired', {
        kitchen_ticket_id: result.ticketId,
        // Todas las estaciones del envío, como el disparo manual (QUI-1458).
        kitchen_ticket_ids: result.ticketIds,
        order_id: orderId,
        organization_id: effective_organization_id,
        store_id,
        total_cost: result.cogsTotal,
        consumed_line_count: result.consumedLineCount,
        user_id: RequestContextService.getContext()?.user_id,
      });
    } catch (err) {
      this.logger.error(
        `Failed to emit kitchen.fired for ticket #${result.ticketId}: ${
          (err as Error).message
        }`,
        (err as Error).stack,
      );
    }
    try {
      // QUI-651 — este es el segundo camino de fire (auto-fire desde pago / cierre
      // de mesa / split) y tenia el MISMO defecto que el manual: empujaba solo el
      // ticket primario, asi que en un envio de dos estaciones la segunda no se
      // enteraba hasta el siguiente refresco.
      const allTickets = await this.prisma.kitchen_tickets.findMany({
        where: { id: { in: result.ticketIds }, store_id },
        include: KITCHEN_TICKET_INCLUDE,
      });
      await this.signTicketPayload(allTickets);
      for (const ticket of allTickets) {
        // QUI-1507 — una hoja sin platos no es un ticket para ningún tablero.
        if (ticket.items?.length === 0) continue;
        this.pushKitchenEvent(store_id, {
          type: 'ticket.created',
          ticket,
          ts: Date.now(),
        });
      }
      this.requestComandaPrint(store_id, allTickets);
    } catch (err) {
      this.logger.warn(
        `Failed to build SSE payload for tickets ${result.ticketIds.join(', ')}: ${
          (err as Error).message
        }`,
      );
    }
    return {
      kitchen_ticket_id: result.ticketId,
      kitchen_ticket_ids: result.ticketIds,
      order_id: orderId,
      fired_item_ids,
      skipped_item_ids: [],
      cogs_total: Number(result.cogsTotal.toFixed(4)),
      consumed_line_count: result.consumedLineCount,
    };
  }

  // ------------------------------------------------- QUI-1278 entrega por KDS
  /**
   * QUI-1278 — EMISOR ÚNICO de las líneas «Por entregar»: productos que no se
   * preparan (agua, gaseosa, cerveza) que la regla de
   * `kds-delivery.util.ts` manda al KDS de su estación.
   *
   * Lo usan todos los canales: el fire (`fireOrderItemsInTx`, que lo llama al
   * final y une las líneas al ticket de la MISMA estación), el cobro del POS y
   * el cierre de mesa cuando no hubo platos, el alta de ítems en mesa/QR, los
   * cambios de ítems y el envío manual o desde la agenda.
   *
   * NO toca inventario ni `inventory_consumed_at_fire`: la línea se descuenta
   * una sola vez y en el mismo momento que hoy en cada canal. Solo crea la
   * fila de KDS (`is_delivery_only`). QUI-1366: nace `pending`, igual que un
   * plato, y solo se puede entregar cuando su estación la marca lista (las
   * filas anteriores al cambio nacieron `ready` y siguen su camino desde ahí).
   * Idempotente: una línea
   * que ya tiene fila de cocina no se vuelve a enviar (lock por orden).
   *
   * Con el modo de la tienda en «No» (por defecto) sale tras leer la
   * configuración, sin escribir nada.
   */
  async sendDeliveryLinesInTx(
    tx: Prisma.TransactionClient,
    store_id: number,
    orderId: number,
    opts: {
      /** Tickets recién creados por el fire: una estación igual se une a su ticket. */
      joinTicketIds?: number[];
      /** Limita a estas líneas (envío manual de una selección). */
      orderItemIds?: number[];
      /** Un pedido programado solo se envía desde la agenda o el fire (QUI-989). */
      allowScheduled?: boolean;
      /** Solo calcula qué líneas se enviarían (`orderItemIds`), sin escribir. */
      dryRun?: boolean;
      /** Solo pedidos programados (lo que espera la agenda). */
      onlyScheduled?: boolean;
      /** QUI-1484 — ver `FireOrderItemsOptions.fromServer`. */
      fromServer?: boolean;
      /**
       * QUI-1507 — física e híbrida: saca en papel lo que falte. Solo lo piden los
       * envíos de verdad; al agregar a una mesa espera a «Enviar a cocina». Con
       * `orderItemIds`, solo esas líneas.
       */
      paper?: true | { orderItemIds: number[] };
    } = {},
  ): Promise<KdsDeliverySendResult> {
    // QUI-1518 — dos ajustes sin relación: primero la pantalla, después el papel.
    const sent = await this.sendKdsLinesInTx(tx, store_id, orderId, opts);
    if (!opts.paper) return sent;
    const only = opts.paper === true ? {} : opts.paper;
    return this.sendPaperInTx(tx, store_id, orderId, { ...opts, ...only }, sent);
  }

  /** La parte de la pantalla: filas «Por entregar» en el tablero de su estación. */
  private async sendKdsLinesInTx(
    tx: Prisma.TransactionClient,
    store_id: number,
    orderId: number,
    opts: {
      joinTicketIds?: number[];
      orderItemIds?: number[];
      allowScheduled?: boolean;
      dryRun?: boolean;
      onlyScheduled?: boolean;
    },
  ): Promise<KdsDeliverySendResult> {
    const empty: KdsDeliverySendResult = {
      createdTicketIds: [],
      joinedTicketIds: [],
      orderItemIds: [],
    };
    const client = tx as any;
    const pending = await loadPendingKdsDeliveryLines(client, store_id, orderId, {
      onSettings: (settings) => {
        empty.settings = settings;
      },
      orderItemIds: opts.orderItemIds,
      allowScheduled: opts.allowScheduled,
      onlyScheduled: opts.onlyScheduled,
      // Dos envíos concurrentes de la misma orden se serializan aquí, y el
      // segundo ve las filas del primero (`kitchen_ticket_items: none`).
      beforeLinesRead: opts.dryRun
        ? undefined
        : async () => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${store_id}::int, hashtext(${`kds-delivery:${orderId}`})::int)`;
          },
    });
    if (!pending) return empty;
    const { settings, tableId, lines } = pending;

    const defaultKds = await client.kds.findFirst({
      where: { store_id, is_default: true, is_active: true },
      select: { id: true },
    });
    // The dry run answers what the real send would send: without a default
    // station nothing goes, so the order must not wait for those lines.
    if (opts.dryRun) return defaultKds ? { ...empty, orderItemIds: lines.map((l) => l.id) } : empty;
    if (!defaultKds) {
      // La venta no se bloquea por esto: sin estación por defecto no hay
      // tablero que mire la línea, así que se entrega como antes.
      this.logger.warn(
        `QUI-1278: la tienda ${store_id} no tiene KDS por defecto activo; la orden #${orderId} no envía líneas de entrega`,
      );
      return empty;
    }

    const joinable: Array<{ id: number; kds_id: number }> =
      opts.joinTicketIds && opts.joinTicketIds.length > 0
        ? await client.kitchen_tickets.findMany({
            where: { id: { in: opts.joinTicketIds }, store_id, order_id: orderId },
            select: { id: true, kds_id: true },
          })
        : [];
    const joinByKds = new Map<number, number>(
      joinable.map((t) => [t.kds_id, t.id]),
    );

    const linesByKds = new Map<number, typeof lines>();
    for (const line of lines) {
      const kdsId = line.products?.kds_id ?? defaultKds.id;
      const bucket = linesByKds.get(kdsId);
      if (bucket) bucket.push(line);
      else linesByKds.set(kdsId, [line]);
    }

    const now = new Date();
    const businessDate = resolveKitchenBusinessDate(settings, now);
    const businessDateAsDate = new Date(`${businessDate}T00:00:00.000Z`);
    const result: KdsDeliverySendResult = {
      createdTicketIds: [],
      joinedTicketIds: [],
      orderItemIds: lines.map((l) => l.id),
      settings,
    };
    const createdKdsIds: number[] = [];
    const createdItemIds: number[] = [];

    for (const kdsId of [...linesByKds.keys()].sort((a, b) => a - b)) {
      const bucket = linesByKds.get(kdsId)!;
      const itemsData = bucket.map((line) => ({
        order_item_id: line.id,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id ?? null,
        variant_label: this.variantLabelFor(line),
        quantity: line.quantity,
        status: 'pending' as const,
        is_delivery_only: true,
        notes: stripBookingMarker(line.notes) || null,
      }));
      const joinTicketId = joinByKds.get(kdsId);
      if (joinTicketId != null) {
        await client.kitchen_ticket_items.createMany({
          data: itemsData.map((d) => ({ ...d, kitchen_ticket_id: joinTicketId })),
        });
        result.joinedTicketIds.push(joinTicketId);
        continue;
      }
      // Mismo consecutivo diario por estación que el fire (QUI-651).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${store_id}::int, hashtext(${businessDate} || ':' || ${kdsId}::text)::int)`;
      const sameDayCount = await client.kitchen_tickets.count({
        where: { store_id, kds_id: kdsId, business_date: businessDateAsDate },
      });
      const ticket = await client.kitchen_tickets.create({
        data: {
          store_id,
          order_id: orderId,
          table_id: tableId,
          kds_id: kdsId,
          // QUI-1366: espera en «Pendientes» hasta que la estación lo marca listo.
          status: 'pending',
          daily_number: sameDayCount + 1,
          business_date: businessDateAsDate,
          fired_at: now,
          items: { create: itemsData },
        },
        select: { id: true },
      });
      result.createdTicketIds.push(ticket.id);
      createdKdsIds.push(kdsId);
      createdItemIds.push(...bucket.map((l) => l.id));
    }

    // Historial de la orden: un `kitchen_fired` por los tickets nuevos (los
    // unidos al ticket de un fire ya quedan en el evento de ese fire).
    if (result.createdTicketIds.length > 0) {
      await this.recordKitchenFiredEvent(tx, {
        orderId,
        storeId: store_id,
        ticketIds: result.createdTicketIds,
        orderItemIds: createdItemIds,
        kdsIds: createdKdsIds,
        extras: { kds_delivery: true },
      });
    }
    return result;
  }

  /** QUI-1507 — lo que va en papel, con el mismo candado del envío «Por entregar». */
  private lockKitchenPaper(
    tx: Prisma.TransactionClient,
    store_id: number,
    orderId: number,
    settings?: unknown,
  ): Promise<KitchenPaper | null> {
    return loadKitchenPaper(tx, store_id, orderId, {
      settings,
      beforeLinesRead: async () => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${store_id}::int, hashtext(${`kds-delivery:${orderId}`})::int)`;
      },
    });
  }

  /**
   * QUI-1507 — envío sin ningún plato: lo elegido para el papel sale en su propia
   * hoja. `sent` es lo que ya fue a la pantalla en este mismo envío.
   */
  private async sendPaperInTx(
    tx: Prisma.TransactionClient,
    store_id: number,
    orderId: number,
    opts: {
      orderItemIds?: number[];
      allowScheduled?: boolean;
      dryRun?: boolean;
      fromServer?: boolean;
    },
    sent: KdsDeliverySendResult,
  ): Promise<KdsDeliverySendResult> {
    const paper = opts.dryRun
      ? await loadKitchenPaper(tx, store_id, orderId, { settings: sent.settings })
      : await this.lockKitchenPaper(tx, store_id, orderId, sent.settings);
    const paperItems = pendingPaperOf(paper, opts);
    if (!paper || paperItems.length === 0) return sent;
    const result = { ...sent, paperItemIds: paperItems.map((item) => item.order_item_id) };
    if (opts.dryRun) return result;
    const sheet = await this.createPaperSheetInTx(tx, store_id, orderId, paper, paperItems, opts);
    if (!sheet) return sent;
    return { ...result, createdTicketIds: [...sent.createdTicketIds, sheet] };
  }

  private defaultStation(
    tx: Prisma.TransactionClient,
    store_id: number,
  ): Promise<{ id: number } | null> {
    return tx.kds.findFirst({
      where: { store_id, is_default: true, is_active: true },
      select: { id: true },
    });
  }

  /**
   * QUI-1518 — híbrida: la hoja sale en una estación que imprima. Primero la de
   * los productos, luego la de por defecto y luego cualquier otra.
   */
  private async paperStation(
    tx: Prisma.TransactionClient,
    store_id: number,
    paper: KitchenPaper,
    paperItems: readonly KitchenPaperRecord[],
  ): Promise<{ id: number } | null> {
    const byDefault = await this.defaultStation(tx, store_id);
    if (!isHybridPaper(paper)) return byDefault;
    const active: Array<{ id: number }> = await tx.kds.findMany({
      where: { store_id, is_active: true },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    const printing = active.filter((kds) => stationPrintsPaper(paper, kds.id));
    const ids = new Set(paperItems.map((item) => item.order_item_id));
    const own = new Set(
      paper.lines
        .filter((line) => ids.has(line.id))
        .map((line) => line.products?.kds_id ?? byDefault?.id),
    );
    return (
      printing.find((kds) => own.has(kds.id)) ??
      printing.find((kds) => kds.id === byDefault?.id) ??
      printing[0] ??
      byDefault
    );
  }

  /**
   * El ticket es el soporte del papel: sin platos, ya cerrado y sin consecutivo ni
   * día, así ningún tablero, conteo, vencimiento ni cierre lo toma por trabajo de
   * cocina. `null` = la tienda no tiene estación.
   */
  private async createPaperSheetInTx(
    tx: Prisma.TransactionClient,
    store_id: number,
    orderId: number,
    paper: KitchenPaper,
    paperItems: KitchenPaperRecord[],
    opts: { fromServer?: boolean },
  ): Promise<number | null> {
    const station = await this.paperStation(tx, store_id, paper, paperItems);
    if (!station) return null;
    const ticket = await tx.kitchen_tickets.create({
      data: {
        store_id,
        order_id: orderId,
        table_id: paper.tableId,
        kds_id: station.id,
        status: 'delivered',
        fired_at: new Date(),
      },
      select: { id: true },
    });
    await this.recordKitchenFiredEvent(tx, {
      orderId,
      storeId: store_id,
      ticketIds: [ticket.id],
      orderItemIds: [],
      kdsIds: [station.id],
      extras: {
        kds_delivery: true,
        paper_items: paperItems as unknown as Prisma.InputJsonValue,
      },
    });
    await queueComandasInTx(tx, {
      store_id,
      order_id: orderId,
      restaurant: (paper.settings as { restaurant?: unknown } | null)?.restaurant,
      tickets: [{ id: ticket.id, kds_id: station.id }],
      requested_by: RequestContextService.getUserId(),
      from_server: opts.fromServer,
    });
    return ticket.id;
  }

  /** QUI-1278 — SSE `ticket.created` de los tickets «Por entregar», tras el commit. */
  async emitDeliveryTicketsAfterCommit(
    store_id: number,
    ticketIds: number[],
  ): Promise<void> {
    if (!ticketIds || ticketIds.length === 0) return;
    try {
      const tickets = await this.prisma.kitchen_tickets.findMany({
        where: { id: { in: ticketIds }, store_id },
        include: KITCHEN_TICKET_INCLUDE,
      });
      await this.signTicketPayload(tickets);
      for (const ticket of tickets) {
        // QUI-1507 — una hoja sin platos no es un ticket para ningún tablero.
        if (ticket.items?.length === 0) continue;
        this.pushKitchenEvent(store_id, {
          type: 'ticket.created',
          ticket,
          ts: Date.now(),
        });
      }
      this.requestComandaPrint(store_id, tickets);
    } catch (err) {
      this.logger.warn(
        `QUI-1278: no se pudo avisar al KDS de los tickets ${ticketIds.join(', ')}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * QUI-1278 — envío fuera de un fire: la orden no tiene platos que disparar
   * pero sí líneas de entrega (envío manual de una selección, pedido programado
   * solo con bebidas). Abre su transacción y avisa al KDS tras el commit.
   * `withinTx` corre en la misma transacción solo si algo se envió. Devuelve
   * `null` si no había nada que enviar.
   */
  async sendPendingDeliveryLines(
    orderId: number,
    opts: {
      orderItemIds?: number[];
      allowScheduled?: boolean;
      withinTx?: (tx: Prisma.TransactionClient, afterCommit: Array<() => void>) => Promise<void>;
      fromServer?: boolean;
    } = {},
  ): Promise<FireOrderItemsResult | null> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    // Con los dos ajustes en «No» ni siquiera se abre la transacción.
    const settingsRow = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const modes = (
      settingsRow?.settings as {
        restaurant?: { kds_delivery_mode?: unknown; paper_delivery_mode?: unknown };
      } | null
    )?.restaurant;
    if (
      normalizeKdsDeliveryMode(modes?.kds_delivery_mode) === 'off' &&
      normalizeKdsDeliveryMode(modes?.paper_delivery_mode) === 'off'
    ) {
      return null;
    }
    const afterCommit: Array<() => void> = [];
    const sent = await this.prisma.$transaction(
      async (tx) => {
        const r = await this.sendDeliveryLinesInTx(tx, store_id, orderId, {
          orderItemIds: opts.orderItemIds,
          allowScheduled: opts.allowScheduled,
          fromServer: opts.fromServer,
          paper: true,
        });
        // En papel no cambia ningún estado: quien envía decide el resto (QUI-1507).
        if (r.orderItemIds.length > 0 && opts.withinTx) {
          await opts.withinTx(tx, afterCommit);
        }
        return r;
      },
      { timeout: 20_000, maxWait: 5_000 },
    );
    if (sent.createdTicketIds.length === 0) return null;
    for (const run of afterCommit) {
      try {
        run();
      } catch (err) {
        this.logger.error(`Post-commit callback after KDS delivery failed: ${(err as Error).message}`);
      }
    }
    await this.emitDeliveryTicketsAfterCommit(store_id, sent.createdTicketIds);
    const result: FireOrderItemsResult = {
      kitchen_ticket_id: sent.createdTicketIds[0],
      kitchen_ticket_ids: sent.createdTicketIds,
      order_id: orderId,
      fired_item_ids: [...new Set([...sent.orderItemIds, ...(sent.paperItemIds ?? [])])],
      skipped_item_ids: [],
      cogs_total: 0,
      consumed_line_count: 0,
    };
    if (sent.orderItemIds.length === 0) return { ...result, paper_only: true };
    // QUI-1458: el pedido se envió sin platos (no hay `kitchen.fired` que avise).
    requestAutoDelivery(this.eventEmitter, {
      store_id,
      order_id: orderId,
      order_item_ids: sent.orderItemIds,
      trigger: 'sent',
    });
    return result;
  }

  /**
   * QUI-1278 — «Entregar» de UNA línea de entrega desde el KDS (un toque, sin
   * receta). Valida la fila (tienda, estación, estado) y delega en la entrega
   * de ítem de la orden: quién y cuándo quedan en la línea de la orden
   * (`delivered_at` / `delivered_by_user_id`) y la estación es la del ticket.
   * Los platos se siguen entregando con el ticket completo.
   *
   * QUI-1366 — con la mesa o la atención abierta, una entrega de algo aún
   * pendiente (las pantallas no la ofrecen) cuenta como la entrega al mesero:
   * queda «Listo». Sin mesa, si no estaba listo este toque hace las dos cosas.
   * QUI-1505 — lo ya listo de una mesa también se entrega desde aquí, por el
   * mismo camino del mesero (`deliverOrderItem`). Si la pantalla lo ofrece o no
   * lo decide la tienda («Qué se entrega desde cocina»), no el servidor.
   */
  async deliverTicketItem(ticketItemId: number) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const row = await this.prisma.kitchen_ticket_items.findFirst({
      where: { id: ticketItemId, kitchen_ticket: { store_id } },
      select: {
        id: true,
        status: true,
        is_delivery_only: true,
        order_item_id: true,
        order_item: { select: { is_takeaway: true } },
        kitchen_ticket_id: true,
        kitchen_ticket: { select: { id: true, kds_id: true, order_id: true } },
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);

    await this.kdsSessionsService.assertCanMutateStationTicket(row.kitchen_ticket.kds_id);
    this.assertTicketNotExpired(row.status, 'delivered');
    if (!row.is_delivery_only) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
        'Los platos de cocina se entregan con el ticket completo.',
      );
    }
    const ticketId = row.kitchen_ticket_id;
    if (row.status === 'delivered') {
      // Idempotente: la primera entrega es la que ocurrió.
      return (await this.getTicketForStore(ticketId)).ticket;
    }
    if (row.status === 'cancelled') {
      throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED, undefined, {
        from: row.status,
        to: 'delivered',
        hint: 'Este producto se canceló y ya no se entrega.',
      });
    }

    if (
      row.status !== 'ready' &&
      row.order_item?.is_takeaway !== true &&
      (await this.isServedInPlace(row.kitchen_ticket.order_id))
    ) {
      return this.setTicketItemReady(ticketItemId, true);
    }

    await this.prisma.$transaction((tx) => this.readyDeliveryRowsInTx(tx, ticketId, [row.id]));
    await this.deliverDeliveryLineThroughOrder(
      row.kitchen_ticket.order_id,
      row.order_item_id,
      ticketId,
      await this.stationName(row.kitchen_ticket.kds_id),
    );
    return (await this.getTicketForStore(ticketId)).ticket;
  }

  /**
   * QUI-1366 — deja listas las líneas «Por entregar» que esperaban en su estación
   * y guarda en el historial de la orden quién las despachó y cuándo (`item_ready`).
   * El segundo paso, la entrega al cliente, lo registra `item_delivered`. El
   * reclamo por fila evita dos registros si dos pantallas tocan a la vez.
   */
  private async readyDeliveryRowsInTx(
    tx: Prisma.TransactionClient,
    ticketId: number,
    rowIds?: number[],
  ): Promise<void> {
    // QUI-1396 — un solo UPDATE reclama las que esperan y dice cuáles ganó este
    // llamado. Sin ninguna (una comanda de solo platos) no hay nada más que leer.
    // El filtro automático de tienda no cubre `updateManyAndReturn`: va explícito.
    const context = RequestContextService.getContext();
    const claimed = await tx.kitchen_ticket_items.updateManyAndReturn({
      where: {
        kitchen_ticket_id: ticketId,
        kitchen_ticket: { store_id: context?.store_id },
        is_delivery_only: true,
        status: { in: ['pending', 'in_preparation'] },
        ...(rowIds ? { id: { in: rowIds } } : {}),
      },
      data: { status: 'ready', updated_at: new Date() },
      select: { id: true },
    });
    if (claimed.length === 0) return;
    const rows = await tx.kitchen_ticket_items.findMany({
      where: { id: { in: claimed.map((row) => row.id) } },
      select: {
        order_item_id: true,
        order_item: { select: { product_name: true } },
        kitchen_ticket: {
          select: { order_id: true, store_id: true, kds_id: true, kds: { select: { name: true } } },
        },
      },
      orderBy: { id: 'asc' },
    });
    const organizationId = context?.organization_id ?? null;
    await this.orderHistoryService?.recordMany(
      tx,
      rows.map((row) => ({
        orderId: row.kitchen_ticket.order_id,
        storeId: row.kitchen_ticket.store_id,
        organizationId,
        type: 'item_ready' as const,
        orderItemId: row.order_item_id,
        payload: {
          ticket_id: ticketId,
          kds_id: row.kitchen_ticket.kds_id,
          station_name: row.kitchen_ticket.kds?.name ?? null,
          product_name: row.order_item?.product_name ?? null,
        },
      })),
    );
  }

  /** Nombre de la pantalla para el historial; sin él, la entrega se registra igual. */
  private async stationName(kdsId: number): Promise<string | null> {
    try {
      const kds = await this.prisma.kds.findFirst({
        where: { id: kdsId },
        select: { name: true },
      });
      return kds?.name ?? null;
    } catch (err) {
      this.logger.warn(`Could not read the name of KDS ${kdsId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * QUI-1505 — ¿esta tienda deja su entrega en otra pantalla? `null` = la cocina
   * lo puede entregar; si no, quién lo entrega. Solo para lo que habla o muestra
   * por la cocina (Vexi): `markDelivered` no lo consulta a propósito, porque los
   * interruptores no quitan permisos.
   */
  async whoDeliversInstead(ticket: {
    store_id: number;
    order?: { delivery_type?: string | null; served_in_place?: boolean; is_scheduled?: boolean } | null;
    items?: ReadonlyArray<{ status: string; order_item?: { is_takeaway?: boolean | null } | null }> | null;
  }): Promise<'mesero' | 'caja' | null> {
    const types = kdsDeliverableTypes(await this.readStoreSettings(ticket.store_id));
    const delivers = (ticket.items ?? [])
      .filter((it) => it.status !== 'cancelled')
      .every((it) =>
        kdsDelivers(
          types,
          ticket.order,
          kdsDeliveryType(ticket.order, it.order_item?.is_takeaway === true),
        ),
      );
    if (delivers) return null;
    return ticket.order?.served_in_place === true ? 'mesero' : 'caja';
  }

  /** La orden se atiende en una mesa o estación abierta. */
  private async isServedInPlace(orderId: number): Promise<boolean> {
    const openTableSession = await this.prisma.table_sessions.findFirst({
      where: { order_id: orderId, closed_at: null },
      select: { id: true },
    });
    if (openTableSession) return true;
    // QUI-1192: an active station attention is served by its staff exactly
    // like a table: its dishes are delivered from the attention, not from
    // the kitchen board.
    const openStationSession = await this.prisma.service_sessions.findFirst({
      where: { order_id: orderId, status: { in: ACTIVE_SERVICE_SESSION_STATUSES } },
      select: { id: true },
    });
    return openStationSession != null;
  }

  /** QUI-1327 — marca UN plato como listo dentro de su ticket. */
  async markTicketItemReady(ticketItemId: number) {
    return this.setTicketItemReady(ticketItemId, true);
  }

  /** QUI-1327 — deshace la marca: el plato vuelve a estar en preparación. */
  async unmarkTicketItemReady(ticketItemId: number) {
    return this.setTicketItemReady(ticketItemId, false);
  }

  /**
   * QUI-1327 — avance plato por plato. El ticket conserva una sola regla para
   * cada transición: si estaba pendiente se inicia con `startPreparation`
   * (receta incluida) y, cuando ya no queda ningún plato vivo por cocinar, pasa
   * a listo en la misma transacción, con los avisos de «Listo» (`announceTicketReady`).
   *
   * QUI-1366 — una línea «Por entregar» también se marca lista aquí, sin iniciar
   * el ticket (no se prepara), y el ticket no está listo mientras falte alguna.
   * Deshacer la marca la devuelve a pendiente.
   */
  private async setTicketItemReady(ticketItemId: number, ready: boolean) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const row = await this.prisma.kitchen_ticket_items.findFirst({
      where: { id: ticketItemId, kitchen_ticket: { store_id } },
      select: {
        status: true,
        is_delivery_only: true,
        kitchen_ticket_id: true,
        order_item_id: true,
        kitchen_ticket: { select: { kds_id: true, status: true, order_id: true } },
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);

    const ticketId = row.kitchen_ticket_id;
    const deliveryOnly = row.is_delivery_only === true;
    const to = ready ? 'ready' : deliveryOnly ? 'pending' : 'in_preparation';
    await this.kdsSessionsService.assertCanMutateStationTicket(row.kitchen_ticket.kds_id);
    if (!ready && row.status === 'delivered' && row.kitchen_ticket.order_id != null) {
      this.assertTicketNotExpired(row.kitchen_ticket.status, to);
      const reopened = await this.reopenAutoDeliveredItem({
        store_id,
        ticketId,
        ticketItemId,
        ticketOrderId: row.kitchen_ticket.order_id,
        orderItemId: row.order_item_id,
        to: deliveryOnly ? 'pending' : 'in_preparation',
      });
      if (reopened) return reopened;
    }
    this.assertTicketItemCanToggle(row.kitchen_ticket.status, row.status, to);

    // QUI-1301 — si este plato inicia el ticket, la impresión al pasar a
    // preparación viaja en la respuesta final, sea cual sea su camino.
    let printComanda = false;
    if (row.kitchen_ticket.status === 'pending' && !deliveryOnly) {
      // Nada que deshacer en un ticket sin iniciar.
      if (!ready) return (await this.getTicketForStore(ticketId)).ticket;
      const started = await this.startPreparation(ticketId, { claimAutoPrint: true });
      printComanda = 'print_comanda' in started && started.print_comanda === true;
    }
    const withPrint = <T extends object>(t: T) =>
      printComanda ? { ...t, print_comanda: true as const } : t;

    const result = await this.prisma.$transaction(async (tx) => {
      // Dos pantallas marcando a la vez: el lock serializa los platos del
      // ticket, así la última en entrar ve a todos listos, y `updated_at`
      // (que ordena los eventos en el tablero) nunca retrocede.
      await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${ticketId} AND store_id = ${store_id} FOR UPDATE`;
      const fresh = await tx.kitchen_tickets.findFirst({
        where: { id: ticketId, store_id },
        select: {
          status: true,
          items: { select: { id: true, status: true, is_delivery_only: true } },
        },
      });
      const item = fresh?.items.find((it) => it.id === ticketItemId);
      if (!fresh || !item) {
        throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);
      }
      this.assertTicketItemCanToggle(fresh.status, item.status, to);
      if (fresh.status === 'pending' && !deliveryOnly) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
          'El ticket volvió a pendiente. Inténtalo de nuevo.',
        );
      }

      const changed = (item.status === 'ready') !== ready;
      // Último plato: el ticket pasa a listo aquí mismo, bajo el lock.
      const completed =
        ready &&
        fresh.status !== 'ready' &&
        !fresh.items.some(
          (it) =>
            it.id !== ticketItemId &&
            (it.status === 'pending' || it.status === 'in_preparation'),
        );
      const reopened = !ready && fresh.status === 'ready';
      const reopenedTo = fresh.items.every((it) => it.is_delivery_only === true)
        ? ('pending' as const)
        : ('in_preparation' as const);
      if (changed && ready && deliveryOnly) {
        await this.readyDeliveryRowsInTx(tx, ticketId, [ticketItemId]);
      } else if (changed) {
        // Guarda de estado: la mesa o la orden pueden cancelar o entregar el
        // plato sin tomar el lock del ticket; aquí no se revive.
        const claim = await tx.kitchen_ticket_items.updateMany({
          where: { id: ticketItemId, kitchen_ticket_id: ticketId, status: item.status },
          data: { status: to, updated_at: new Date() },
        });
        if (claim.count !== 1) {
          throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_ITEM_CHANGED);
        }
      }
      if (changed || completed) {
        await tx.kitchen_tickets.update({
          where: { id: ticketId },
          data: {
            ...(completed && { status: 'ready', ...kitchenTicketStatusTimes('ready') }),
            ...(changed && reopened && { status: reopenedTo, ...kitchenTicketRevertTimes(reopenedTo) }),
            updated_at: new Date(),
          },
        });
      }
      return { changed, reopened: changed && reopened ? reopenedTo : null, completed };
      // Presupuesto explícito: puede esperar a que termine una cancelación
      // desde la orden, que retiene el lock del ticket (`cancelTicketItemInTx`).
    }, { timeout: 20_000, maxWait: 5_000 });

    // Último plato: los mismos avisos que el botón «Listo» (evento, mesero y turno).
    if (result.completed) {
      return withPrint(await this.announceTicketReady(ticketId, store_id, row.kitchen_ticket.kds_id));
    }

    const { ticket } = await this.getTicketForStore(ticketId);
    if (result.changed) {
      this.pushKitchenEvent(store_id, {
        type: result.reopened ? 'ticket.reverted' : 'ticket.updated',
        ticket,
        ts: Date.now(),
        ...(result.reopened && { meta: { from: 'ready', to: result.reopened } }),
      });
      // QUI-1458: plato por plato, cada uno se entrega con su propio «Listo».
      if (ready && ticket.order_id != null) {
        requestAutoDelivery(this.eventEmitter, {
          store_id,
          order_id: ticket.order_id,
          order_item_ids: [row.order_item_id],
          trigger: 'ready',
        });
      }
    }
    return withPrint(ticket);
  }

  /** ¿«Entregas automáticas» encendida? Si no se puede leer, todo sigue a mano. */
  private async autoDeliveryIsOn(store_id: number): Promise<boolean> {
    try {
      return (await loadAutoDeliveryStore(this.prisma, store_id)) != null;
    } catch (err) {
      this.logger.warn(`Could not read auto delivery of store ${store_id}: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * QUI-1458 — deshacer el «Listo» de un plato que se entregó solo: vuelve a
   * preparación y su línea deja de estar entregada. Las existencias ya
   * descontadas no se tocan: el próximo «Listo» no descuenta otra vez
   * (`inventory_committed`). `null` = lo entregó una persona; rige la regla de
   * siempre.
   */
  private async reopenAutoDeliveredItem(params: {
    store_id: number;
    ticketId: number;
    ticketItemId: number;
    /** Orden del ticket: su entrega pudo quedar anotada ahí antes de pasar a otra. */
    ticketOrderId: number;
    orderItemId: number;
    to: 'pending' | 'in_preparation';
  }) {
    const { store_id, ticketId, ticketItemId, ticketOrderId, orderItemId, to } = params;
    // La línea pudo pasar a la cuenta de una habitación; el ticket no cambia. Se
    // lee solo al deshacer: marcar «Listo» no paga esta consulta.
    const line = await this.prisma.order_items.findFirst({
      where: { id: orderItemId },
      select: { order_id: true },
    });
    const orderId = line?.order_id ?? ticketOrderId;
    const lastDelivery = await this.prisma.order_events.findFirst({
      where: { order_id: { in: [orderId, ticketOrderId] }, order_item_id: orderItemId, event_type: 'item_delivered' },
      orderBy: { id: 'desc' },
      select: { payload: true },
    });
    if ((lastDelivery?.payload as { automatic?: boolean } | null)?.automatic !== true) return null;

    const from = await this.prisma.$transaction(async (tx) => {
      // Mismo orden de candados que cancelar y entregar: orden → ticket.
      const order = await lockOrderLifecycle(tx, orderId, store_id);
      if (['finished', 'refunded', 'cancelled'].includes(order.state)) {
        throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_REVERT_ORDER_FINISHED, undefined, {
          orderState: order.state,
        });
      }
      await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${ticketId} AND store_id = ${store_id} FOR UPDATE`;
      const ticket = await tx.kitchen_tickets.findFirst({
        where: { id: ticketId, store_id },
        select: { status: true, items: { select: { is_delivery_only: true } } },
      });
      if (!ticket) throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);
      const claim = await tx.kitchen_ticket_items.updateMany({
        where: { id: ticketItemId, kitchen_ticket_id: ticketId, status: 'delivered' },
        data: { status: to, updated_at: new Date() },
      });
      if (claim.count !== 1) throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_ITEM_CHANGED);
      const ticketTo = this.isDeliveryOnlyTicket(ticket) ? 'pending' : 'in_preparation';
      const closed = ticket.status === 'ready' || ticket.status === 'delivered';
      await tx.kitchen_tickets.update({
        where: { id: ticketId },
        data: {
          ...(closed && { status: ticketTo, ...kitchenTicketRevertTimes(ticketTo) }),
          updated_at: new Date(),
        },
      });
      await tx.order_items.updateMany({
        where: { id: orderItemId, order_id: orderId },
        data: { delivered_at: null, delivered_by_user_id: null, updated_at: new Date() },
      });
      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: store_id,
        organizationId: RequestContextService.getContext()?.organization_id ?? null,
        type: 'item_delivery_reverted',
        orderItemId,
        payload: { automatic: true, ticket_id: ticketId },
      });
      // QUI-1440 — la misma constancia que deja `revertTicket`: deshacer un plato
      // no lo vuelve algo que cualquiera pueda cancelar.
      await tx.audit_logs?.create({
        data: {
          user_id: RequestContextService.getUserId() ?? null,
          organization_id: RequestContextService.getOrganizationId() ?? null,
          store_id,
          action: DELIVERY_REOPENED_ACTION,
          resource: AuditResource.ORDERS,
          resource_id: orderId,
          metadata: { ticket_id: ticketId, order_item_ids: [orderItemId] } as Prisma.InputJsonValue,
        },
      });
      return ticket.status;
    }, { timeout: 20_000, maxWait: 5_000 });

    const { ticket } = await this.getTicketForStore(ticketId);
    this.pushKitchenEvent(store_id, {
      type: 'ticket.reverted',
      ticket,
      ts: Date.now(),
      meta: { from, to: ticket.status },
    });
    this.eventEmitter.emit('kitchen.order_delivery_reverted', { orderId, storeId: store_id });
    return ticket;
  }

  /** QUI-1327 — un plato cerrado (o de un ticket cerrado) ya no cambia en cocina. */
  private assertTicketItemCanToggle(
    ticketStatus: string,
    itemStatus: string,
    to: string,
  ): void {
    for (const status of [ticketStatus, itemStatus]) {
      this.assertTicketNotExpired(status, to);
      if (status === 'cancelled') {
        throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED, undefined, {
          from: status,
          to,
          hint: 'Este plato se canceló y ya no cambia en cocina.',
        });
      }
      if (status === 'delivered') {
        throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_ALREADY_DELIVERED, undefined, {
          from: status,
          to,
          hint: 'Este plato ya se entregó y no cambia en cocina.',
        });
      }
    }
  }

  /**
   * QUI-1278 — la entrega de una línea «Por entregar» es la MISMA entrega de
   * ítem que hace la mesa o la orden (`OrderFlowService.deliverOrderItem`):
   * descuenta su inventario donde hoy se descuenta al entregar (y no lo
   * repite si ya se descontó al cobrar), estampa quién y cuándo, mueve la
   * fila del KDS a `delivered`, cierra el ticket si era la última y avanza
   * la orden. Así el KDS no tiene una segunda verdad de entrega.
   *
   * QUI-1366 — si la entrega falla (p. ej. sin existencias), el «Listo» que se
   * guardó justo antes sigue en pie: se avisa al tablero antes de lanzar.
   */
  private async deliverDeliveryLineThroughOrder(
    orderId: number,
    orderItemId: number,
    ticketId: number,
    stationName: string | null,
  ): Promise<void> {
    const orderSync = this.resolveOrderSync();
    if (!orderSync) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
        'No se pudo registrar la entrega. Intenta de nuevo.',
      );
    }
    try {
      await orderSync.deliverOrderItem(orderId, orderItemId, {
        returnOrder: false,
        from: 'kitchen',
        stationName,
      });
    } catch (error) {
      await this.emitTicketUpdatedEvent(ticketId);
      throw error;
    }
  }

  // ---------------------------------------------------------------- helpers
  /** QUI-1278 — ticket de puras líneas «Por entregar». */
  private isDeliveryOnlyTicket(ticket: {
    items?: ReadonlyArray<{ is_delivery_only: boolean | null }> | null;
  }): boolean {
    const items = ticket.items ?? [];
    return items.length > 0 && items.every((it) => it.is_delivery_only === true);
  }

  /** Línea «Por entregar» que la estación aún no ha cerrado (lista o no, QUI-1366). */
  private isLiveDeliveryRow(it: { is_delivery_only: boolean | null; status: string }): boolean {
    return (
      it.is_delivery_only === true &&
      (it.status === 'pending' || it.status === 'in_preparation' || it.status === 'ready')
    );
  }

  /** QUI-1484 — avisa que hay comandas en la cola. Solo si alguna quedó ahí. */
  private requestComandaPrint(
    store_id: number,
    tickets: Array<{ order_id: number; auto_printed_at?: Date | null }>,
  ): void {
    const queued = tickets.find((ticket) => ticket.auto_printed_at != null);
    if (queued) requestKitchenPrint(this.eventEmitter, { store_id, order_id: queued.order_id });
  }

  /** QUI-1484 — lo cancelado de una comanda que salió sola también sale en papel. */
  private requestCancelledPrint(
    store_id: number,
    ticket: {
      id: number;
      order_id: number;
      auto_printed_at?: Date | null;
      items?: Array<{ status: string }>;
    },
  ): void {
    if (ticket.auto_printed_at == null) return;
    if (!ticket.items?.some((item) => item.status === 'cancelled')) return;
    requestKitchenPrint(this.eventEmitter, {
      store_id,
      order_id: ticket.order_id,
      cancelled_ticket_id: ticket.id,
    });
  }

  /**
   * Push a KDS event to the per-store SSE subject.
   * Failures are logged but never bubble up — SSE is best-effort and a
   * broken connection must not break the fire / mutation flow.
   */
  private pushKitchenEvent(
    store_id: number,
    event: KdsSseEvent,
  ): void {
    try {
      this.sseService.push(store_id, event as any);
    } catch (err) {
      this.logger.warn(
        `Failed to push KDS event to store ${store_id}: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * QUI-761 — `expired` es terminal PARA EL KDS: el barrido de fin de día de
   * negocio (`KitchenTicketExpiryJob`) lo asigna a tickets que nadie entregó y
   * ninguna transición manual del KDS (start/ready/delivered/cancel/revert) lo
   * reabre. Del lado orden el mesero SÍ puede marcar la línea entregada
   * (`canDeliverItem`, QUI-761 P2-1 opción B): se estampa `delivered_at` en la
   * línea y la fila KDS queda `expired`. Reenviarlo a cocina (ticket nuevo)
   * también sigue disponible.
   *
   * Excepciones del lado orden (deliberadas, fijadas en
   * `order-flow.kitchen-sync.spec.ts`):
   *  1. Cancelar la línea u orden pasa la fila `expired` a `cancelled`
   *     (`OrderFlowService.cancelLatestKitchenItemInTx`). Si con eso todas las
   *     filas del ticket quedan `cancelled`/`delivered` y alguna está
   *     `delivered`, la CABECERA pasa de `expired` a `delivered`.
   *  2. Entrega por despacho (`fromDispatch`): la remisión entregada es el
   *     hecho físico, así que `syncKitchenOnOrderItemDelivered` reescribe la
   *     fila `expired` a `delivered` sin exigir `ready`.
   */
  private assertTicketNotExpired(status: string, to: string): void {
    if (status !== 'expired') return;
    throw new VendixHttpException(
      ErrorCodes.KITCHEN_TICKET_EXPIRED,
      undefined,
      {
        from: status,
        to,
        hint: 'Este plato venció al cerrar el día de negocio sin entregarse y ya no admite cambios en cocina.',
      },
    );
  }

  /**
   * Resolve a ticket by id, scoped to the current store. Used by every
   * mutation below. Throws KITCHEN_TICKET_NOT_FOUND if the id doesn't
   * belong to the current store (also serves as a tenant guard).
   */
  private async getTicketForStore(ticketId: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const ticket = await this.prisma.kitchen_tickets.findFirst({
      where: { id: ticketId, store_id },
      include: KITCHEN_TICKET_INCLUDE,
    });
    if (!ticket) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);
    }
    await this.signTicketPayload(ticket);
    return { ticket, store_id };
  }

  /**
   * QUI-1396 — lo justo para decidir una transición, con el mismo guard de
   * tienda que `getTicketForStore`. El ticket completo se lee una sola vez,
   * después del cambio, que es el que se responde y se difunde.
   */
  private async getTicketHeadForStore(ticketId: number, opts: { items?: boolean } = {}) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const ticket = await this.prisma.kitchen_tickets.findFirst({
      where: { id: ticketId, store_id },
      select: {
        id: true,
        kds_id: true,
        status: true,
        items: opts.items
          ? {
              select: { id: true, product_id: true, product_variant_id: true, is_delivery_only: true },
              orderBy: { id: 'asc' },
            }
          : false,
      },
    });
    if (!ticket) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_NOT_FOUND);
    }
    return { ticket, store_id };
  }

  /**
   * QUI-1396 — cambia el ticket solo si sigue en `from` y ejecuta `write` en la
   * misma transacción. El UPDATE con el estado en el WHERE es el candado: si dos
   * pantallas tocan a la vez, una gana y la otra recibe `false` sin haber
   * escrito nada (ni pisa una cancelación que entró en medio).
   */
  private async claimTicketTransition(
    ticketId: number,
    store_id: number,
    from: Array<'pending' | 'in_preparation'>,
    data: Prisma.kitchen_ticketsUpdateManyMutationInput,
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claim = await tx.kitchen_tickets.updateMany({
        where: { id: ticketId, store_id, status: { in: from } },
        data: { ...data, updated_at: new Date() },
      });
      if (claim.count !== 1) return false;
      await write(tx);
      return true;
    });
  }

  /**
   * QUI-760 — imputa el consumo del ticket al turno abierto de su estación. Es un
   * efecto contable: si falla se registra y nunca frena el cambio de estado ni su
   * difusión. Se espera antes de responder, así no se pierde en un reinicio.
   */
  private async attributeConsumptionSafely(ticketId: number, kds_id: number): Promise<void> {
    try {
      await this.kdsSessionsService.attributeOpenSessionToTicketConsumption(ticketId, kds_id);
    } catch (err) {
      this.logger.error(
        `QUI-760: failed to attribute ticket ${ticketId} consumption to KDS session`,
        err as Error,
      );
    }
  }

  /**
   * Lectura pública de un ticket por id, con scope de tienda. La usan las
   * agent tools K-4 (detalle) y K-5 (re-verificación del estado visto antes
   * de transicionar). Es el mismo `getTicketForStore` privado que usan las
   * mutaciones, expuesto sin cambiar su guarda de tenant.
   */
  async findTicketById(ticketId: number) {
    const { ticket } = await this.getTicketForStore(ticketId);
    return ticket;
  }

  /**
   * Ids de `kitchen_ticket_items` del ticket cuyo par (producto, variante)
   * NO tiene receta activa en la tabla FRESCA `recipes` (misma regla
   * exacta→base→null que `fireOrderItems` / `prepareFireContext`). Única
   * fuente del guard `KITCHEN_TICKET_NO_RECIPE`; lo usa `startPreparation`.
   */
  private async findRecipeLessTicketItemIds(ticket: {
    items?: Array<{
      id: number;
      product_id: number | null;
      product_variant_id?: number | null;
    }> | null;
  }): Promise<number[]> {
    const recipeLessItemIds: number[] = [];
    // Recetas-por-variante (paso 5): el guard es por par (producto, variante),
    // no por producto — `.some(is_active)` dejaba pasar una línea cuya variante
    // no tiene receta mientras OTRA variante sí la tuviera (y no distingue la
    // base heredada de la exacta). Un único `findMany` sobre la tabla fresca
    // (sin N+1 por línea) y resolución en memoria con la misma regla del fire.
    const ticketProductIds = [
      ...new Set(
        (ticket.items ?? [])
          .map((i) => i.product_id)
          .filter((v): v is number => v != null),
      ),
    ];
    type FreshRecipeRow = {
      id: number;
      product_id: number;
      product_variant_id: number | null;
      is_active: boolean;
    };
    const freshRecipes =
      ticketProductIds.length > 0
        ? ((await this.prisma.recipes.findMany({
            where: { product_id: { in: ticketProductIds }, is_active: true },
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              is_active: true,
            },
          })) as FreshRecipeRow[])
        : [];
    const exactRecipeByPair = new Map<string, FreshRecipeRow>();
    const baseRecipeByProduct = new Map<number, FreshRecipeRow>();
    for (const r of freshRecipes) {
      if (r.is_active !== true) continue;
      if (r.product_variant_id != null) {
        exactRecipeByPair.set(
          this.recipeKey(r.product_id, r.product_variant_id),
          r,
        );
      } else {
        baseRecipeByProduct.set(r.product_id, r);
      }
    }
    for (const item of ticket.items ?? []) {
      if (!item.product_id) continue;
      const hasActiveRecipe =
        this.resolveRecipeForVariant(
          exactRecipeByPair,
          baseRecipeByProduct,
          item.product_id,
          item.product_variant_id ?? null,
        ) != null;
      if (!hasActiveRecipe) {
        recipeLessItemIds.push(item.id);
      }
    }
    return recipeLessItemIds;
  }

  // ---------------------------------------------------------------- mutations
  /**
   * pending → in_preparation. Cascades item status, used by the KDS
   * "Start" button. Idempotent if already in_preparation.
   *
   * Restaurant Suite — Fase K audit jun-2026: distinguishes the
   * `already_in_preparation` (409 idempotent-ish) and the terminal
   * `cancelled`/`delivered` cases with explicit error codes so the KDS
   * board / table-session panel can show specific Spanish messages
   * instead of the generic "Transición de estado no permitida".
   */
  /**
   * @param opts.claimAutoPrint QUI-1301 — solo el KDS (botón «Iniciar» o primer
   *   plato) reclama la impresión al pasar a preparación, porque es quien la
   *   imprime. Otros llamadores (p. ej. herramientas de IA) no la consumen.
   */
  async startPreparation(ticketId: number, opts: { claimAutoPrint?: boolean } = {}) {
    const { ticket, store_id } = await this.getTicketHeadForStore(ticketId, {
      items: true,
    });

    // QUI-1396 — las recetas se leen a la vez que el turno; si el turno no deja
    // actuar, ese es el error que se muestra.
    const recipeLess =
      ticket.status === 'pending'
        ? this.findRecipeLessTicketItemIds({
            // QUI-1278 — una línea «Por entregar» no se prepara ni pide receta.
            items: (ticket.items ?? []).filter((it) => it.is_delivery_only !== true),
          })
        : null;
    recipeLess?.catch(() => undefined);
    // QUI-XXX — station-lock guard. Si el turno abierto de la KDS del ticket
    // lo posée otro operador y todavía está fresco (<5min sin `last_seen_at`),
    // el helper lanza KDS_STATION_LOCKED antes de cualquier mutación de
    // estado. Lazy inactividad: si el turno está vencido lo cierra en
    // silencio y deja pasar. Owner/admin pueden actuar aunque el turno sea
    // ajeno, pero el "Tomar control" explícito vive en el botón del status
    // bar — esta mutación NO estampa `force_taken_by_user_id` por sí sola.
    await this.kdsSessionsService.assertCanMutateStationTicket(ticket.kds_id);
    this.assertTicketNotExpired(ticket.status, 'in_preparation');

    if (ticket.status === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED,
        undefined,
        {
          from: ticket.status,
          to: 'in_preparation',
          hint: 'Este plato fue cancelado en cocina y no puede iniciar preparación.',
        },
      );
    }
    if (ticket.status === 'delivered') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_DELIVERED,
        undefined,
        {
          from: ticket.status,
          to: 'in_preparation',
          hint: 'Este plato ya fue entregado y no puede iniciar preparación.',
        },
      );
    }
    if (ticket.status === 'in_preparation') {
      // Idempotent — already in this state.
      return (await this.getTicketForStore(ticketId)).ticket;
    }
    if (ticket.status === 'ready') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_READY,
        undefined,
        {
          from: ticket.status,
          to: 'in_preparation',
          hint: 'Este plato ya está listo; márcalo como entregado en lugar de iniciarlo.',
        },
      );
    }

    // Restaurant Suite — Fase K Gap 3: the ticket may contain
    // `prepared` items with no active recipe (allowed to fire, see
    // `fireOrderItems`). The operator can still mark them as
    // delivered/cancelled directly, but moving the ticket into
    // `in_preparation` is blocked because the kitchen would have
    // nothing to deduct stock from. We check every product on the
    // ticket against the recipes table. ONLY this transition is gated:
    // `markReady`, `markDelivered` and `cancelTicket` never check recipes,
    // so a stuck ticket can always be delivered/cancelled without re-fire.
    //
    // Plan recetas-kds paso 2 ("una sola verdad"): resolve against the FRESH
    // `recipes` table (`is_active=true`, exact→base→null per
    // `(product_id, product_variant_id)` via `recipeKey` /
    // `resolveRecipeForVariant` — the same rule as `fireOrderItems` /
    // `prepareFireContext`), NOT the `product.recipes[]` snapshot carried by
    // `KITCHEN_TICKET_INCLUDE`. A ticket fired while its recipe was inactive
    // (or missing) is released by retrying `start` as soon as the recipe is
    // reactivated/created — no re-fire needed and no refresh endpoint: the
    // board just retries `POST /tickets/:id/start`, which re-reads here.
    const recipeLessItemIds = (await recipeLess) ?? [];
    if (recipeLessItemIds.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_NO_RECIPE,
        undefined,
        {
          ticket_id: ticketId,
          recipe_less_item_ids: recipeLessItemIds,
          hint: 'Adjunta una receta activa al plato antes de iniciar la preparación, o cocínalo manualmente y márcalo como entregado.',
        },
      );
    }

    const started = await this.claimTicketTransition(
      ticketId,
      store_id,
      ['pending'],
      { status: 'in_preparation' },
      (tx) =>
        tx.kitchen_ticket_items.updateMany({
          where: {
            kitchen_ticket_id: ticketId,
            status: 'pending',
            // QUI-1366 — una línea «Por entregar» no se prepara: espera su «Listo».
            is_delivery_only: false,
          },
          data: { status: 'in_preparation', updated_at: new Date() },
        }),
    );
    // Otra pantalla lo cambió a la vez: se responde según el estado vigente, sin
    // repetir evento ni impresión.
    if (!started) return this.startPreparation(ticketId, opts);

    // Ninguno de los dos cambia el ticket que se responde: van a la vez.
    const attribution = this.attributeConsumptionSafely(ticketId, ticket.kds_id);
    const printPolicy = opts.claimAutoPrint
      ? resolveHybridPrintPolicy(this.prisma, store_id).catch((err: Error) => err)
      : null;
    const full = await this.getTicketForStore(ticketId);
    this.pushKitchenEvent(store_id, {
      type: 'ticket.started',
      ticket: full.ticket,
      ts: Date.now(),
    });
    // QUI-1301 — cocina híbrida con «Imprimir al pasar a preparación»: solo la
    // transición real pending → in_preparation reclama la impresión (una vez por
    // ticket, atómica). Quien hizo el cambio recibe `print_comanda` e imprime;
    // las demás pantallas solo ven el SSE. Nunca bloquea el cambio de estado.
    const [claimed] = await Promise.all([
      printPolicy
        ? this.claimAutoPrint(
            store_id,
            [{ id: ticketId, kds_id: ticket.kds_id }],
            'on_preparation',
            printPolicy,
          )
        : [],
      attribution,
    ]);
    return claimed.length > 0
      ? { ...full.ticket, print_comanda: true as const }
      : full.ticket;
  }

  /**
   * QUI-1301 — reclama la impresión AUTOMÁTICA de la comanda tras un envío a
   * cocina (disparador `on_fire` de la cocina híbrida). Devuelve los tickets que
   * este llamado debe imprimir: los de estaciones que imprimen y que nadie
   * reclamó antes. Doble clic, reintentos o dos pantallas → solo uno los recibe.
   * En física decide el servidor, no la copia de ajustes de la pantalla
   * (QUI-1484): con «Enviar a cocina al pedir» comparte el candado con la cola; sin
   * ella los devuelve todos y no escribe nada. En virtual devuelve siempre [].
   */
  async claimFirePrint(ticketIds: number[]): Promise<number[]> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const ids = [...new Set(ticketIds)].filter((id) => Number.isInteger(id));
    if (ids.length === 0) return [];
    const tickets = await this.prisma.kitchen_tickets.findMany({
      where: { id: { in: ids }, store_id, status: { notIn: ['cancelled', 'expired'] } },
      select: { id: true, kds_id: true },
      orderBy: { id: 'asc' },
    });
    // Sin ajustes no se sabe quién imprime: falla, y la pantalla que envió imprime o avisa.
    const policy = await resolveHybridPrintPolicy(this.prisma, store_id);
    if (policy.physicalOnScreen) return tickets.map((t) => t.id);
    return this.claimAutoPrint(store_id, tickets, 'on_fire', Promise.resolve(policy));
  }

  /**
   * QUI-1333 — «Imprimir comanda» (impresión manual): deja la marca
   * `manual_printed_at` (la primera vez) para que una cancelación parcial en
   * cocina híbrida sepa que la comanda está en papel y mande la hoja de
   * corrección. Columna aparte: no toca el candado `auto_printed_at` de la
   * impresión automática. Devuelve los ids marcados ahora.
   */
  async markManualPrint(ticketIds: number[]): Promise<number[]> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const ids = [...new Set(ticketIds)].filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length === 0) return [];
    const marked: number[] = [];
    for (const id of ids) {
      const res = await this.prisma.kitchen_tickets.updateMany({
        where: { id, store_id, manual_printed_at: null },
        data: { manual_printed_at: new Date() },
      });
      if (res.count === 1) marked.push(id);
    }
    return marked;
  }

  /**
   * QUI-1301 — marca persistente `auto_printed_at`: el `UPDATE … WHERE
   * auto_printed_at IS NULL` es el candado, así una comanda se imprime sola a lo
   * sumo una vez aunque el ticket vuelva a espera y se inicie otra vez. La
   * reimpresión manual no pasa por aquí. Un fallo se registra y devuelve [] —
   * la impresión nunca puede tumbar el envío ni el cambio de estado.
   */
  private async claimAutoPrint(
    store_id: number,
    tickets: Array<{ id: number; kds_id: number }>,
    event: 'on_fire' | 'on_preparation',
    /** Política ya pedida por el llamador; un `Error` es que no se pudo leer. */
    pendingPolicy?: Promise<HybridPrintPolicy | Error>,
  ): Promise<number[]> {
    try {
      const policy = await (pendingPolicy ?? resolveHybridPrintPolicy(this.prisma, store_id));
      if (policy instanceof Error) throw policy;
      const claimed: number[] = [];
      for (const t of tickets) {
        if (!shouldAutoPrintTicket(policy, event, t.kds_id)) continue;
        const res = await this.prisma.kitchen_tickets.updateMany({
          where: {
            id: t.id,
            store_id,
            auto_printed_at: null,
            // QUI-1518 — híbrida: lo que solo está «Por entregar» en la pantalla no
            // es una comanda. Sin renglones es la hoja de lo elegido para el papel.
            ...(policy.enabled && {
              OR: [{ items: { none: {} } }, { items: { some: { is_delivery_only: false } } }],
            }),
          },
          data: { auto_printed_at: new Date() },
        });
        if (res.count === 1) claimed.push(t.id);
      }
      return claimed;
    } catch (err) {
      this.logger.error(
        `QUI-1301: failed to claim kitchen ticket auto-print (${event})`,
        err as Error,
      );
      return [];
    }
  }

  /**
   * in_preparation | pending → ready. Sets ready_at timestamp.
   * Idempotent if already ready.
   *
   * Restaurant Suite — Fase K audit jun-2026: distinguishes the
   * `already_ready` (409 idempotent-ish) and the terminal
   * `cancelled`/`delivered` cases with explicit error codes.
   */
  async markReady(ticketId: number) {
    const { ticket, store_id } = await this.getTicketHeadForStore(ticketId);

    // Ver `startPreparation` — station-lock guard uniforme en todas las
    // mutaciones de cocina.
    await this.kdsSessionsService.assertCanMutateStationTicket(ticket.kds_id);
    this.assertTicketNotExpired(ticket.status, 'ready');

    if (ticket.status === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED,
        undefined,
        {
          from: ticket.status,
          to: 'ready',
          hint: 'Este plato fue cancelado en cocina y no puede marcarse como listo.',
        },
      );
    }
    if (ticket.status === 'delivered') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_DELIVERED,
        undefined,
        {
          from: ticket.status,
          to: 'ready',
          hint: 'Este plato ya fue entregado y no puede marcarse como listo.',
        },
      );
    }
    if (ticket.status === 'ready') {
      return (await this.getTicketForStore(ticketId)).ticket;
    }

    // Guard de receta (`findRecipeLessTicketItemIds`) deliberadamente NO
    // aplicado aquí: `markDelivered` rechaza `pending` (KITCHEN_TICKET_NOT_READY)
    // y `OrderFlowService.deliverOrderItem` exige `ready` para un `prepared`,
    // así que `pending → ready` es hoy la ÚNICA salida de un plato sin receta
    // hacia la entrega. Cerrarla dejaría el plato atascado (solo cancelable)
    // hasta que exista una entrega directa desde `pending` para esos tickets.
    return (
      (await this.completeTicketReady(ticketId, store_id, ticket.kds_id)) ??
      // Otra pantalla lo cambió a la vez: se responde según el estado vigente,
      // sin repetir el evento ni el aviso al mesero.
      this.markReady(ticketId)
    );
  }

  /**
   * Paso a `ready` de un ticket ya validado: escritura y avisos. Lo comparten
   * «Listo» (`markReady`) y la cancelación desde la orden del último plato sin
   * terminar (QUI-1327). `null` si otra pantalla lo cambió antes.
   */
  private async completeTicketReady(ticketId: number, store_id: number, kds_id: number) {
    const claimed = await this.claimTicketTransition(
      ticketId,
      store_id,
      ['pending', 'in_preparation'],
      { status: 'ready', ...kitchenTicketStatusTimes('ready') },
      async (tx) => {
        await this.readyDeliveryRowsInTx(tx, ticketId);
        await tx.kitchen_ticket_items.updateMany({
          where: {
            kitchen_ticket_id: ticketId,
            status: { in: ['pending', 'in_preparation'] },
          },
          data: { status: 'ready', updated_at: new Date() },
        });
      },
    );
    return claimed ? this.announceTicketReady(ticketId, store_id, kds_id) : null;
  }

  /** Tras el commit de un ticket listo: evento `ticket.ready`, aviso de tienda y turno. */
  private async announceTicketReady(ticketId: number, store_id: number, kds_id: number) {
    const attribution = this.attributeConsumptionSafely(ticketId, kds_id);
    const full = await this.getTicketForStore(ticketId);
    this.pushKitchenEvent(store_id, {
      type: 'ticket.ready',
      ticket: full.ticket,
      ts: Date.now(),
    });
    // T9 — paso 2: listo de cocina produce notificación de tienda. Va
    // DESPUÉS del push operativo y envuelto en try/catch porque la difusión
    // del sonido no puede depender de un efecto secundario (mismo patrón que
    // la imputación contable QUI-760 de abajo). `@OnEvent` tiene
    // `suppressErrors` en true por defecto en este repo, así que un fallo
    // dentro del listener se traga solo: registramos explícito para que el
    // guardia del sonido no se vuelva silencio inexplicable.
    try {
      this.eventEmitter.emit('kitchen.ticket_ready', {
        store_id,
        ticket_id: ticketId,
        order_id: full.ticket.order_id,
        order_number: (full.ticket as any).order?.order_number ?? null,
      });
    } catch (err) {
      this.logger.error(
        `[kitchen.ticket_ready] failed to emit for ticket #${ticketId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
    await attribution;
    return full.ticket;
  }

  /**
   * ready | in_preparation → delivered. Marks the order-side flow that the
   * kitchen handoff is complete. Items are NOT marked
   * `inventory_consumed_at_fire` here (that flag is flipped in
   * fireOrderItems).
   * KDS delivery is ticket-wide: every order item linked to this ticket is
   * stamped. QUI-1505: with an open table or station, each line goes through
   * `OrderFlowService.deliverOrderItem`, the same path as the waiter.
   *
   * Restaurant Suite — Fase K audit jun-2026: emits SPECIFIC error codes
   * for the common UX bug "Marcar entregado cuando el plato está
   * pendiente". The previous code threw the generic
   * KITCHEN_TICKET_INVALID_STATE, which surfaced as the dev-message
   * "Transición de estado del ticket no permitida" — too generic for the
   * table-session operator. Now:
   *   - pending → delivered       → KITCHEN_TICKET_NOT_READY (specific)
   *   - cancelled → delivered     → KITCHEN_TICKET_ALREADY_CANCELLED
   *   - delivered → delivered     → KITCHEN_TICKET_ALREADY_DELIVERED
   *   - in_preparation → delivered OK (auto-bumps ready via markReady)
   *   - ready → delivered         OK
   *
   * The `in_preparation → delivered` shortcut is intentionally preserved:
   * it atomically marks the ticket ready (with ready_at) THEN delivered,
   * so the operator doesn't need two clicks when the kitchen says
   * "listo y entregado" at the same instant.
   */
  async markDelivered(ticketId: number) {
    const { ticket, store_id } = await this.getTicketForStore(ticketId);

    // Ver `startPreparation` — station-lock guard uniforme.
    await this.kdsSessionsService.assertCanMutateStationTicket(ticket.kds_id);
    this.assertTicketNotExpired(ticket.status, 'delivered');

    if (ticket.status === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED,
        undefined,
        {
          from: ticket.status,
          to: 'delivered',
          hint: 'Este plato fue cancelado en cocina y no puede entregarse.',
        },
      );
    }
    if (ticket.status === 'delivered') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_DELIVERED,
        undefined,
        {
          from: ticket.status,
          to: 'delivered',
          hint: 'Este plato ya fue marcado como entregado.',
        },
      );
    }
    // Modo cocina fisico: no hay tablero que marque `ready`; se entrega a mano
    // desde pending/in_preparation. Virtual: identico a siempre.
    const kitchenMode = await resolveKitchenMode(this.prisma, store_id);
    // QUI-1366 — un ticket de puras entregas lo despacha la estación de un toque.
    const deliveryOnlyTicket = this.isDeliveryOnlyTicket(ticket);
    if (ticket.status === 'pending' && kitchenMode !== 'physical' && !deliveryOnlyTicket) {
      // The operator-visible "Marcar entregado" button should NEVER be
      // enabled for pending items. If it fires (race, stale UI, devtools)
      // we surface a specific message that points at the KDS board.
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_NOT_READY,
        undefined,
        {
          from: ticket.status,
          to: 'delivered',
          hint:
            'No se puede marcar como entregado: el plato aún está pendiente en cocina. ' +
            'Espera a que el KDS lo marque como listo.',
        },
      );
    }
    // QUI-1505 — con la mesa o la atención abierta, cada línea se entrega por el
    // mismo camino del mesero (`deliverOrderItem`): mesa, cuenta e inventario
    // quedan igual. Un ticket todo para llevar sigue el camino de siempre.
    // Quién lo entrega es decisión de la pantalla («Qué se entrega desde
    // cocina»): el servidor no rechaza a quien ya tiene permiso.
    const rows = ticket.items ?? [];
    const atTable =
      rows.some(
        (it) =>
          it.status !== 'cancelled' &&
          kdsDeliveryType(null, it.order_item?.is_takeaway === true, true) === 'table',
      ) && (await this.isServedInPlace(ticket.order_id));
    const readyTicket = async () => {
      if (
        ticket.status !== 'in_preparation' &&
        !(ticket.status === 'pending' && kitchenMode === 'physical')
      ) {
        return;
      }
      await this.prisma.kitchen_tickets.update({
        where: { id: ticketId },
        data: { status: 'ready', ...kitchenTicketStatusTimes('ready'), updated_at: new Date() },
      });
      await this.prisma.kitchen_ticket_items.updateMany({
        where: {
          kitchen_ticket_id: ticketId,
          status: { in: ['pending', 'in_preparation'] },
        },
        data: { status: 'ready', updated_at: new Date() },
      });
    };
    // QUI-1278 — las líneas «Por entregar» también van por la entrega de ítem de
    // la orden (inventario incluido, una sola vez). Si con eso el ticket ya quedó
    // cerrado, no hay nada más que hacer aquí.
    const throughOrder = rows.filter((it) =>
      atTable
        ? ['pending', 'in_preparation', 'ready'].includes(it.status)
        : this.isLiveDeliveryRow(it),
    );
    const stationName = await this.stationName(ticket.kds_id);
    if (throughOrder.length > 0 && ticket.order_id != null) {
      await this.prisma.$transaction((tx) => this.readyDeliveryRowsInTx(tx, ticketId));
      if (atTable) await readyTicket();
      const movedTo = atTable
        ? await this.currentOrderOf(throughOrder.map((it) => it.order_item_id))
        : new Map<number, number>();
      for (const it of throughOrder) {
        await this.deliverDeliveryLineThroughOrder(
          movedTo.get(it.order_item_id) ?? ticket.order_id,
          it.order_item_id,
          ticketId,
          stationName,
        );
      }
      const after = await this.getTicketForStore(ticketId);
      if (after.ticket.status === 'delivered') {
        this.pushKitchenEvent(store_id, {
          type: 'ticket.delivered',
          ticket: after.ticket,
          ts: Date.now(),
        });
        // QUI-760 — los platos de este ticket consumieron insumos al enviarse.
        if (atTable) await this.attributeConsumptionSafely(ticketId, ticket.kds_id);
        return after.ticket;
      }
    }
    // ticket.status is `ready` or `in_preparation` — both valid.
    // If still in_preparation, bump to ready first (sets ready_at).
    if (!atTable) await readyTicket();

    const updated = await this.prisma.kitchen_tickets.update({
      where: { id: ticketId },
      data: { status: 'delivered', ...kitchenTicketStatusTimes('delivered'), updated_at: new Date() },
    });
    // H1 — `cancelTicketItemInTx` can leave a single line `cancelled` while
    // the ticket stays alive (e.g. mid-preparation). That cancelled line must
    // NEVER flip to `delivered` when the rest of the ticket closes out.
    await this.prisma.kitchen_ticket_items.updateMany({
      where: { kitchen_ticket_id: ticketId, status: { notIn: ['delivered', 'cancelled'] } },
      data: { status: 'delivered', updated_at: new Date() },
    });

    // QUI-652 — el ticket de cocina alimenta el HECHO DE SERVICIO en
    // `order_items`, que es donde vive la entrega desde que se desacoplo de
    // cocina. Sin esto habria dos verdades: el plato preparado quedaria
    // 'delivered' en el ticket y sin marca de entrega en su linea de pedido,
    // mientras una cerveza (que nunca pasa por cocina) solo tendria la marca.
    //
    // Se estampa solo donde esta NULL: la primera entrega es la que ocurrio, y
    // un re-delivery no debe mover la fecha hacia adelante.
    // H1 — excluye la línea cancelada: su `order_item_id` no debe recibir
    // `delivered_at` (esa unidad nunca se entregó, se canceló en cocina).
    const deliveredItems = await this.prisma.kitchen_ticket_items.findMany({
      where: { kitchen_ticket_id: ticketId, status: { not: 'cancelled' } },
      select: { order_item_id: true },
    });
    const deliveredAt = new Date();
    if (deliveredItems.length > 0) {
      await this.prisma.order_items.updateMany({
        where: {
          id: { in: deliveredItems.map((it) => it.order_item_id) },
          delivered_at: null,
        },
        data: {
          delivered_at: deliveredAt,
          delivered_by_user_id:
            RequestContextService.getContext()?.user_id ?? null,
          updated_at: new Date(),
        },
      });
      await this.recordKitchenDelivery({
        ticketId,
        orderId: ticket.order_id,
        storeId: store_id,
        orderItemIds: deliveredItems.map((it) => it.order_item_id),
        deliveredAt,
        stationName,
      });
    }

    // QUI-892: cerrar (solo estado) las filas viejas de reenvíos previos de
    // las líneas entregadas, para que sus tickets no bloqueen la orden.
    try {
      const closedTickets = await closeSupersededKitchenRows(
        this.prisma,
        Array.from(
          new Set<number>(deliveredItems.map((it: any) => it.order_item_id)),
        ),
      );
      for (const closedId of closedTickets) {
        if (closedId !== ticketId) await this.emitTicketUpdatedEvent(closedId);
      }
    } catch (err) {
      this.logger.warn(
        `QUI-892: no se pudieron cerrar filas superadas del ticket ${ticketId}: ${(err as Error).message}`,
      );
    }

    const full = await this.getTicketForStore(ticketId);
    // QUI-760 — ver nota en `startPreparation`. Mismo helper, mismo
    // invariante de idempotencia: si el ticket ya fue firmado por `start`
    // o `ready`, este llamado no estampa nada. Mismo orden push-primero-
    // try-catch-después: la difusión operativa no puede depender de un
    // efecto contable.
    this.pushKitchenEvent(store_id, {
      type: 'ticket.delivered',
      ticket: full.ticket,
      ts: Date.now(),
    });
    try {
      await this.kdsSessionsService.attributeOpenSessionToTicketConsumption(ticketId);
    } catch (err) {
      this.logger.error(
        `QUI-760: failed to attribute ticket ${ticketId} consumption to KDS session`,
        err as Error,
      );
    }

    // Paso 1: puente cocina→orden extraído a `maybeEmitOrderAllDelivered`
    // para reutilizarlo desde `cancelTicket`.
    const orderId = (full.ticket as any)?.order_id ?? ticket.order_id;
    if (orderId != null) {
      await this.maybeEmitOrderAllDelivered(orderId, store_id, ticketId);
    }

    return full.ticket;
  }

  /**
   * Orden en la que está hoy cada línea: un cargo a habitación la pasa a la
   * cuenta del huésped y su ticket conserva la orden de origen.
   */
  private async currentOrderOf(orderItemIds: number[]): Promise<Map<number, number>> {
    const lines = await this.prisma.order_items.findMany({
      where: { id: { in: orderItemIds } },
      select: { id: true, order_id: true },
    });
    return new Map(lines.map((line) => [line.id, line.order_id]));
  }

  /**
   * QUI-1505 — quién entregó desde cocina, a qué hora y en qué pantalla. Solo las
   * líneas que marcó ESTE toque. Mejor esfuerzo: la entrega ya quedó guardada.
   */
  private async recordKitchenDelivery(p: {
    ticketId: number;
    orderId: number | null;
    storeId: number;
    orderItemIds: number[];
    deliveredAt: Date;
    stationName: string | null;
  }): Promise<void> {
    if (!this.orderHistoryService || p.orderId == null) return;
    try {
      const stamped = await this.prisma.order_items.findMany({
        where: { id: { in: p.orderItemIds }, delivered_at: p.deliveredAt },
        select: { id: true },
      });
      if (stamped.length === 0) return;
      await this.orderHistoryService.record(this.prisma, {
        orderId: p.orderId,
        storeId: p.storeId,
        organizationId: RequestContextService.getContext()?.organization_id ?? null,
        type: 'kitchen_delivered',
        payload: {
          ticket_id: p.ticketId,
          order_item_ids: stamped.map((line) => line.id),
          station_name: p.stationName,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Could not record the kitchen delivery of ticket ${p.ticketId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Paso 1 — puente cocina→orden: una vez que TODOS los tickets de la orden
   * están en estado terminal (delivered/cancelled) y al menos uno fue
   * entregado, el handoff de cocina está completo y se emite el evento
   * (las mutaciones del ticket ya commitearon) para que el dominio de
   * órdenes mueva la orden `processing -> delivered`. Patrón de eventos
   * en lugar de inyectar OrderFlowService para evitar un ciclo de
   * dependencias entre módulos; el listener restablece el contexto de
   * tienda vía StoreContextRunner. Best-effort: nunca bloquea la mutación
   * del ticket que lo invoca (`markDelivered` o `cancelTicket`).
   */
  private async maybeEmitOrderAllDelivered(
    orderId: number,
    storeId: number,
    ticketId?: number,
  ): Promise<void> {
    try {
      const orderTickets = await this.prisma.kitchen_tickets.findMany({
        // QUI-1507 — una hoja sin platos no es trabajo de cocina.
        where: { order_id: orderId, store_id: storeId, items: { some: {} } },
        select: { status: true },
      });
      // QUI-761 — `expired` is deliberately NOT terminal here: nobody
      // delivered it, so an expired ticket never moves the order to delivered.
      const allTerminal = orderTickets.every(
        (t) => t.status === 'delivered' || t.status === 'cancelled',
      );
      const anyDelivered = orderTickets.some(
        (t) => t.status === 'delivered',
      );
      if (orderTickets.length > 0 && allTerminal && anyDelivered) {
        this.eventEmitter.emit('kitchen.order_all_delivered', {
          orderId,
          storeId,
        });
      }
    } catch (e) {
      this.logger.warn(
        `Failed to evaluate order-all-delivered bridge for ticket #${ticketId ?? orderId}: ${
          (e as Error).message
        }`,
      );
    }
  }

  /**
   * H2 (release-855 follow-up) — scope `inventory_transactions` consumption
   * lookups to ONE ticket's fire event. A resend/remake reconsumes the SAME
   * `order_item_id` under a NEW ticket (`fireOrderItemsInTx` never mints a
   * fresh order item on remake), so a naive `findMany({ order_item_id,
   * quantity_change: { lt: 0 } })` returns EVERY fire's consumption, not
   * just this ticket's — cancelling/wasting one ticket would then return (or
   * double-count) a sibling ticket's ingredients too.
   *
   * There is no schema link from `inventory_transactions` to
   * `kitchen_tickets` (none is added here — no migrations, per the anti-
   * destructive rules). The window is temporal instead: inside
   * `fireOrderItemsInTx`, every leaf's consumption row is written (real
   * wall-clock `created_at`) BEFORE the owning ticket's `fired_at` is
   * stamped, in the SAME transaction — so a ticket's own consumption always
   * lands at `created_at <= ticket.fired_at`. Because a later re-fire can
   * only start once the earlier fire's transaction has committed, that same
   * consumption always lands AFTER the immediately preceding ticket's
   * `fired_at` for the same `order_item_id` (if any). The half-open window
   * `(prevFiredAt, thisTicket.fired_at]` therefore isolates exactly one
   * fire's consumption. Shared by `cancelTicket` here and by
   * `OrderFlowService.disposeConsumedPreparedLeaves`.
   *
   * It reports facts and ignores the dish state on purpose (the order side
   * also reverses delivered dishes): the caller decides which lines to dispose.
   */
  async findTicketConsumedLeaves(
    tx: Prisma.TransactionClient,
    ticketId: number,
    orderItemId: number,
  ): Promise<Array<{
    organization_id: number;
    product_id: number;
    product_variant_id: number | null;
    quantity_change: number;
    unit_cost: Prisma.Decimal | null;
    total_cost: Prisma.Decimal | null;
  }>> {
    const ticket = await tx.kitchen_tickets.findFirst({
      where: { id: ticketId },
      select: { fired_at: true },
    });
    if (!ticket) return [];
    const otherTicketItems = await tx.kitchen_ticket_items.findMany({
      where: { order_item_id: orderItemId, kitchen_ticket_id: { not: ticketId } },
      select: { kitchen_ticket: { select: { fired_at: true } } },
    });
    const priorFiredAtMs = otherTicketItems
      .map((row) => row.kitchen_ticket?.fired_at?.getTime())
      .filter((ms): ms is number => ms != null && ms < ticket.fired_at.getTime());
    const lowerBoundExclusive =
      priorFiredAtMs.length > 0 ? new Date(Math.max(...priorFiredAtMs)) : null;

    const rows = await tx.inventory_transactions.findMany({
      where: {
        order_item_id: orderItemId,
        quantity_change: { lt: 0 },
        created_at: {
          lte: ticket.fired_at,
          ...(lowerBoundExclusive ? { gt: lowerBoundExclusive } : {}),
        },
      },
      select: {
        organization_id: true,
        product_id: true,
        product_variant_id: true,
        quantity_change: true,
        unit_cost: true,
        total_cost: true,
      },
    });
    // QUI-1333 — lo que una cancelación parcial ya reutilizó o mermó de este
    // ticket no vuelve a disponerse: se descuenta de lo consumido.
    // r3 MAJOR-2 — acotado por `resource` + `resource_id` (la orden): usa el
    // índice `[resource, resource_id, created_at]` y no recorre `audit_logs`
    // de todas las tiendas dentro de la tx con locks. El audit se escribe así
    // en `disposePartialConsumedPreparedLeavesInTx`.
    const orderId =
      rows.length > 0 && typeof tx.audit_logs?.findMany === 'function'
        ? (
            await tx.order_items.findFirst({
              where: { id: orderItemId },
              select: { order_id: true },
            })
          )?.order_id
        : undefined;
    const partialAudits = orderId != null
      ? await tx.audit_logs.findMany({
          where: {
            resource: AuditResource.ORDERS,
            resource_id: orderId,
            action: PARTIAL_DISPOSITION_ACTION,
            AND: [
              { metadata: { path: ['order_item_id'], equals: orderItemId } },
              { metadata: { path: ['ticket_id'], equals: ticketId } },
            ],
          },
          select: { metadata: true },
        })
      : [];
    return netConsumedOfPartialDispositions(rows, disposedLeavesFromAudits(partialAudits ?? []));
  }

  /**
   * pending | in_preparation | ready → cancelled. Irreversible from the
   * KDS (the order-side flow would have to re-fire to bring it back).
   *
   * Restaurant Suite — Fase K audit jun-2026: emits SPECIFIC error
   * codes for the terminal cases (`already_cancelled` /
   * `already_delivered`) so the KDS toasts are actionable instead of
   * the generic dev-message.
   */
  async cancelTicket(
    ticketId: number,
    requestedDisposition?: 'reuse' | 'waste',
    reason?: string,
  ) {
    const { ticket, store_id } = await this.getTicketForStore(ticketId);

    // Ver `startPreparation` — station-lock guard uniforme.
    await this.kdsSessionsService.assertCanMutateStationTicket(ticket.kds_id);
    this.assertTicketNotExpired(ticket.status, 'cancelled');

    if (ticket.status === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_CANCELLED,
        undefined,
        {
          from: ticket.status,
          to: 'cancelled',
          hint: 'Este plato ya fue cancelado en cocina.',
        },
      );
    }
    if (ticket.status === 'delivered') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_ALREADY_DELIVERED,
        undefined,
        {
          from: ticket.status,
          to: 'cancelled',
          hint:
            'Este plato ya fue entregado y no puede cancelarse en cocina. ' +
            'Gestiona la cancelación desde la orden.',
        },
      );
    }

    // Entregado y cancelado deben estar SIEMPRE sincronizados entre orden y
    // cocina: cancelar el ticket cancela también sus líneas de la orden, y eso
    // no es posible (sin reembolso) cuando la orden ya está pagada. Fail-closed
    // si OrderFlowService no se puede resolver: jamás cancelar el ticket sin
    // cancelar la línea (bug orden #7922).
    const orderSync = ticket.order_id != null ? this.resolveOrderSync() : null;
    if (ticket.order_id != null) {
      if (!orderSync) {
        throw new VendixHttpException(
          ErrorCodes.SYS_INTERNAL_001,
          'No se pudo sincronizar la cancelación con la orden; intenta de nuevo.',
        );
      }
      await orderSync.assertNoCreditAbono(this.prisma, ticket.order_id, store_id);
      if (await orderSync.isOrderPaidForKitchenCancel(ticket.order_id)) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
          'La orden ya está pagada: gestiona la cancelación desde la orden (reembolso).',
        );
      }
    }

    // QUI-1278 — una línea «Por entregar» viva se cancela desde la orden o la
    // mesa: esa cancelación devuelve su inventario (o libera su reserva), que
    // el KDS no conoce. Cancelarla aquí la dejaría cancelada sin devolverlo.
    if (
      (ticket.items ?? []).some((it) => this.isLiveDeliveryRow(it))
    ) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
        'Este ticket tiene productos por entregar: cancélalos desde la orden o la mesa para devolver su inventario.',
      );
    }

    if (ticket.status !== 'pending' && requestedDisposition !== 'reuse' && requestedDisposition !== 'waste') {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
        'El ticket ya entró en preparación: elige reutilizar los insumos o desecharlos antes de cancelar.',
      );
    }
    // A pending ticket has not used its ingredients. Ignore even an explicit
    // "waste" payload here: this inventory return is automatic by state.
    const disposition = ticket.status === 'pending' ? 'reuse' : requestedDisposition!;
    const posted: Array<{
      orderItemId: number; organizationId: number; totalCost: number;
    }> = [];
    const afterCommit: Array<() => void> = [];

    await this.prisma.$transaction(async (tx) => {
      if (ticket.order_id != null) {
        await lockOrderLifecycle(tx, ticket.order_id, store_id);
        // Re-chequeo bajo el lock: un pago o un abono pudo commitear entre la
        // lectura previa y la adquisición del lock del ciclo de vida de la orden.
        await orderSync!.assertNoCreditAbono(tx, ticket.order_id, store_id);
        if (await orderSync!.isOrderPaidForKitchenCancel(ticket.order_id, tx)) {
          throw new VendixHttpException(
            ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
            'La orden ya está pagada: gestiona la cancelación desde la orden (reembolso).',
          );
        }
      }
      const claim = await tx.kitchen_tickets.updateMany({
        where: { id: ticketId, store_id, status: ticket.status },
        data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
      });
      if (claim.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
          'El ticket cambió de estado. Actualiza cocina y vuelve a elegir qué hacer con los insumos.',
        );
      }
      // QUI-1327 — un plato ya entregado sigue cobrable: sus insumos no se
      // devuelven ni se reclasifican. Se relee aquí porque el mesero pudo
      // entregarlo después de la lectura inicial del ticket.
      const deliveredRows = await tx.kitchen_ticket_items.findMany({
        where: { kitchen_ticket_id: ticketId, status: 'delivered' },
        select: { id: true },
      });
      const deliveredRowIds = new Set(deliveredRows.map((row) => row.id));
      const liveItems = ticket.items.filter(
        (item) => item.status !== 'delivered' && !deliveredRowIds.has(item.id),
      );
      for (const orderItemId of new Set<number>(
        liveItems
          // QUI-1278 — una línea «Por entregar» no consumió nada en cocina: su
          // inventario lo devuelve la cancelación de la línea en la orden.
          .filter((item) => item.is_delivery_only !== true)
          .map((item) => Number(item.order_item_id))
          .filter((id) => Number.isInteger(id) && id > 0),
      )) {
        if (ticket.order_id == null) continue;
        // A prior disposition is the idempotency marker across KDS and order
        // cancellation. The ticket claim serializes repeat clicks; the audit
        // check prevents a later order cancellation from returning twice.
        // H2 — keyed by (order_item_id, ticket_id), NOT order_item_id alone:
        // a resend reconsumes the SAME order_item_id under a NEW ticket, and
        // that second ticket's own disposition must not be swallowed by the
        // first ticket's already-recorded audit row.
        const existing = await tx.audit_logs.findFirst({
          where: {
            // Índice `[resource, resource_id, created_at]`.
            resource: AuditResource.ORDERS,
            resource_id: ticket.order_id,
            action: 'order_item.prepared_disposition',
            AND: [
              { metadata: { path: ['order_item_id'], equals: orderItemId } },
              { metadata: { path: ['ticket_id'], equals: ticketId } },
            ],
          },
          select: { id: true },
        });
        if (existing) continue;
        const consumed = await this.findTicketConsumedLeaves(tx, ticketId, orderItemId);
        if (consumed.length === 0) continue;
        let totalCost = 0;
        for (const ct of consumed) {
          const quantity = Math.abs(ct.quantity_change);
          const cost = Number(ct.total_cost ?? 0);
          const unitCost = Number(ct.unit_cost ?? (quantity > 0 ? cost / quantity : 0));
          totalCost += cost;
          if (disposition === 'reuse') {
            const locationId = await this.stockLevelManager.getDefaultLocationForProduct(
              ct.product_id, ct.product_variant_id ?? undefined, tx,
            );
            const returned = await this.stockLevelManager.updateStock({
              product_id: ct.product_id,
              variant_id: ct.product_variant_id ?? undefined,
              location_id: locationId,
              quantity_change: quantity,
              movement_type: 'return',
              movement_unit_cost: unitCost > 0 ? unitCost : undefined,
              reason: `REUSO-INSUMO: ticket KDS #${ticketId}, ítem #${orderItemId}`,
              source_module: 'kitchen_ticket_cancellation',
              create_movement: true,
              validate_availability: false,
              // A prior ingredient overuse can leave this location negative.
              // Returning only this ticket's consumption must reduce that debt
              // by exactly `quantity`, not floor the whole location to zero.
              allow_negative: true,
              afterCommit,
            }, tx);
            await tx.inventory_cost_layers.create({
              data: {
                organization_id: ct.organization_id,
                product_id: ct.product_id,
                product_variant_id: ct.product_variant_id,
                location_id: locationId,
                quantity_remaining: costLayerUnits(returned?.stock_level?.quantity_on_hand, quantity),
                unit_cost: new Prisma.Decimal(unitCost),
                received_at: new Date(),
              },
            });
          }
        }
        await tx.audit_logs.create({
          data: {
            user_id: RequestContextService.getUserId() ?? null,
            organization_id: consumed[0].organization_id,
            store_id,
            action: 'order_item.prepared_disposition',
            resource: AuditResource.ORDERS,
            resource_id: ticket.order_id,
            metadata: {
              order_id: ticket.order_id, order_item_id: orderItemId,
              ticket_id: ticketId, reason: 'Cancelación de ticket KDS',
              destination: disposition, consumed_cost: totalCost,
            } as Prisma.InputJsonValue,
          },
        });
        posted.push({ orderItemId, organizationId: consumed[0].organization_id, totalCost });
      }
      // QUI-1349 — platos ya listos de un ticket a medias: al cancelarlos se
      // pierde su estado, así que la orden lo guarda en su historial.
      const readyRows = await tx.kitchen_ticket_items.findMany({
        where: { kitchen_ticket_id: ticketId, status: 'ready' },
        select: { order_item_id: true },
      });
      const readyIds = new Set(readyRows.map((row) => Number(row.order_item_id)));
      await tx.kitchen_ticket_items.updateMany({
        where: { kitchen_ticket_id: ticketId, status: { not: 'delivered' } },
        data: { status: 'cancelled', updated_at: new Date() },
      });
      // Lado orden: cancela las líneas de este ticket que sigan vivas. Se
      // omiten las ya canceladas en la orden (cancelled_at != null) y las de
      // platos ya entregados: arriba quedan `delivered` en cocina, así que
      // cancelar su línea desincronizaría orden y cocina. El inventario ya se
      // resolvió arriba; esto NO lo toca.
      if (ticket.order_id != null) {
        const ticketOrderItemIds = Array.from(new Set<number>(
          liveItems
            .map((item) => Number(item.order_item_id))
            .filter((id) => Number.isInteger(id) && id > 0),
        ));
        const liveLines = ticketOrderItemIds.length > 0
          ? await tx.order_items.findMany({
              where: { id: { in: ticketOrderItemIds }, order_id: ticket.order_id, cancelled_at: null },
              select: { id: true },
            })
          : [];
        if (liveLines.length > 0) {
          const readyOrderItemIds = liveLines
            .map((l: { id: number }) => l.id)
            .filter((id: number) => readyIds.has(id));
          const afterCancel = await orderSync!.cancelItemsFromKitchenInTx(tx, {
            orderId: ticket.order_id,
            orderItemIds: liveLines.map((l: { id: number }) => l.id),
            disposition,
            reason: reason?.trim() || 'Cancelado en cocina',
            ticketId,
            wasPending: ticket.status === 'pending',
            ...(readyOrderItemIds.length > 0 && { readyOrderItemIds }),
          });
          if (afterCancel) afterCommit.push(afterCancel);
        }
      }
    }, { timeout: 20_000, maxWait: 5_000 });

    for (const publish of afterCommit) publish();
    for (const entry of posted) {
      if (entry.totalCost <= 0) continue;
      if (!this.autoEntryService) {
        this.logger.error(`AutoEntryService no disponible: disposición del ticket #${ticketId} requiere conciliación`);
        continue;
      }
      try {
        await this.autoEntryService.onPreparedDishDisposition({
          order_id: ticket.order_id!, order_item_id: entry.orderItemId,
          organization_id: entry.organizationId, store_id,
          disposition, total_cost: entry.totalCost,
          user_id: RequestContextService.getUserId() ?? undefined,
        });
      } catch (error) {
        this.logger.error(`Reclasificación pendiente para ticket #${ticketId}`, error as Error);
      }
    }

    const full = await this.getTicketForStore(ticketId);
    // QUI-760 — atribución histórica del consumo a la sesión KDS; la
    // disposición de inventario/COGS ya se decidió y persistió arriba.
    this.pushKitchenEvent(store_id, {
      type: 'ticket.cancelled',
      ticket: full.ticket,
      ts: Date.now(),
    });
    this.requestCancelledPrint(store_id, full.ticket);
    try {
      await this.kdsSessionsService.attributeOpenSessionToTicketConsumption(ticketId);
    } catch (err) {
      this.logger.error(
        `QUI-760: failed to attribute ticket ${ticketId} consumption to KDS session`,
        err as Error,
      );
    }
    // Paso 1: un cancel como última acción también puede completar el
    // handoff (todos terminal + ≥1 delivered) — mismo puente que
    // `markDelivered`.
    const orderId = (full.ticket as any)?.order_id ?? ticket.order_id;
    if (orderId != null) {
      await this.maybeEmitOrderAllDelivered(orderId, store_id, ticketId);
    }
    return full.ticket;
  }

  /**
   * Transaction-local cancel of a kitchen ticket WITHOUT the SSE push.
   *
   * Mirrors the write body of `cancelTicket` (status flip on the ticket +
   * its non-delivered items) but takes the caller's `tx` so the mutation is
   * atomic with a larger operation (e.g. removing a fired item from a table
   * session), and does NOT open its own `$transaction` (which would nest)
   * nor emit any SSE (which must happen AFTER the outer commit). The caller
   * is responsible for calling `emitTicketCancelledEvent(ticketId)` once the
   * enclosing transaction commits.
   *
   * The caller MUST have already validated tenancy + the `pending` precondition
   * (this helper performs the raw writes only).
   *
   * QUI-760 — esta vía NO imputa consumo al cerrar la tx. La imputación
   * (`attributeOpenSessionToTicketConsumption`) hace su propio
   * `updateMany` con scope por tienda y no se puede meter adentro de una
   * tx ajena sin correr dos riesgos: contaminar la semántica de la tx
   * del llamador (un fallo de imputación podría hacer rollback de
   * cancelación que ya estaba decidida) y bloquear el commit de ese
   * flujo por un efecto contable. La imputación viaja con el SSE: el
   * `emitTicketCancelledEvent` post-commit ya invoca el helper además
   * del push. Si el caller invoca `cancelTicketInTx` y olvida el
   * `emitTicketCancelledEvent`, el ticket queda cancelado pero su
   * consumo NO se imputa — mismo hueco que ya existía para el SSE, la
   * imputación lo hereda. Documentado para que no parezca un olvido.
   */

  async cancelTicketInTx(
    tx: Prisma.TransactionClient,
    ticketId: number,
  ): Promise<void> {
    await tx.kitchen_tickets.update({
      where: { id: ticketId },
      data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
    });
    await tx.kitchen_ticket_items.updateMany({
      where: { kitchen_ticket_id: ticketId, status: { not: 'delivered' } },
      data: { status: 'cancelled', updated_at: new Date() },
    });
  }

  /** Cancel only one pending line in a shared ticket. The internal resend
   * helper above intentionally remains whole-ticket; using it for an order
   * item would cancel innocent sibling dishes. */
  async cancelTicketItemInTx(
    tx: Prisma.TransactionClient,
    ticketId: number,
    orderItemId: number,
    expectedStatus: 'pending' | 'in_preparation' | 'ready' = 'pending',
  ): Promise<'cancelled' | 'updated'> {
    // QUI-1327 — mismo orden de locks que marcar un plato (ticket → ítem): sin
    // esto, cancelar el último plato vivo mientras cocina lo marca se bloquea.
    await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${ticketId} FOR UPDATE`;
    const changed = await tx.kitchen_ticket_items.updateMany({
      where: { kitchen_ticket_id: ticketId, order_item_id: orderItemId, status: expectedStatus },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    if (changed.count === 0) {
      throw new VendixHttpException(ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
        'El plato avanzó en cocina. Actualiza el ticket y elige qué hacer con los insumos.');
    }
    const remaining = await tx.kitchen_ticket_items.count({
      where: { kitchen_ticket_id: ticketId, status: { notIn: ['cancelled', 'delivered'] } },
    });
    if (remaining > 0) return 'updated';
    await tx.kitchen_tickets.update({
      where: { id: ticketId },
      data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
    });
    return 'cancelled';
  }

  /**
   * Post-commit SSE emitter for a ticket that was cancelled inside another
   * service's transaction via `cancelTicketInTx`. Re-reads the (now cancelled)
   * ticket in the current store context and pushes the canonical
   * `ticket.cancelled` KDS event. Best-effort: a failure is logged and never
   * bubbles up (the DB state is already committed).
   */
  async emitTicketCancelledEvent(ticketId: number): Promise<void> {
    try {
      const { ticket, store_id } = await this.getTicketForStore(ticketId);
      this.pushKitchenEvent(store_id, {
        type: 'ticket.cancelled',
        ticket,
        ts: Date.now(),
      });
      this.requestCancelledPrint(store_id, ticket);
    } catch (err) {
      this.logger.warn(
        `Failed to emit ticket.cancelled for ticket ${ticketId}: ${
          (err as Error).message
        }`,
      );
    }
    // QUI-760 — imputación post-commit, después de empujar el SSE (o de
    // intentar empujarlo). Mismo patrón que `cancelTicket` directo: el
    // insumo ya se gastó al cocinar y la merma queda cargada al turno.
    // Se intenta imputar incluso si el push falló arriba — la imputación
    // es independiente del SSE. Best-effort: si el helper tira, se
    // loguea y se continúa (el caller ya invocó este helper asumiendo
    // post-commit, no propagamos error).
    try {
      await this.kdsSessionsService.attributeOpenSessionToTicketConsumption(ticketId);
    } catch (err) {
      this.logger.warn(
        `QUI-760: failed to attribute cancelled ticket ${ticketId} consumption: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 6 — item-level KDS cancel for refunded dish
   * lines, inside the caller's transaction (no nested $transaction, no SSE).
   *
   * Unlike `cancelTicketInTx` (whole ticket), this cancels ONLY the ticket
   * items of the given `order_item_ids`: a ticket groups every dish of a
   * station, so cancelling the whole ticket for one refunded line would nuke
   * sibling lines that are still being cooked/served. `delivered` rows are
   * never touched (fact already consumed); `cancelled` rows are idempotent
   * no-ops. The ticket flips to `cancelled` only when EVERY item on it ends
   * up `cancelled` — a partially delivered ticket keeps its status.
   *
   * Tenancy: items are pinned to `orderId` through the ticket relation, so a
   * wrong id can never cancel another order's ticket. skipKds lines carry no
   * ticket items by construction (POS/auto-fire filter them out); the caller
   * (refund-flow) filters them before calling and this method simply no-ops
   * for ids without ticket rows.
   *
   * No station-lock guard (mirrors `cancelTicketInTx`): this is an order-side
   * operation like `OrderFlowService.cancelOrderItem`, not a cook action. No
   * `maybeEmitOrderAllDelivered` either: a refund must never move order state
   * (order state belongs to the refund claim, steps 1–2/5).
   *
   * The caller MUST push SSE post-commit: `emitTicketCancelledEvent` for
   * `cancelledTicketIds`, `emitTicketUpdatedEvent` for `updatedTicketIds`.
   */
  async cancelTicketItemsForRefund(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemIds: number[],
  ): Promise<{ cancelledTicketIds: number[]; updatedTicketIds: number[] }> {
    const empty = { cancelledTicketIds: [], updatedTicketIds: [] };
    const ids = [...new Set(orderItemIds.filter((id) => Number.isInteger(id)))];
    if (ids.length === 0) {
      return empty;
    }
    const affected = await tx.kitchen_ticket_items.findMany({
      where: {
        order_item_id: { in: ids },
        kitchen_ticket: { order_id: orderId },
      },
      select: { kitchen_ticket_id: true },
    });
    const ticketIds = [...new Set(affected.map((row) => row.kitchen_ticket_id))];
    if (ticketIds.length === 0) {
      return empty;
    }
    await tx.kitchen_ticket_items.updateMany({
      where: {
        order_item_id: { in: ids },
        kitchen_ticket: { order_id: orderId },
        // QUI-761 — expired rows are terminal too: a refund never rewrites them.
        status: { notIn: ['delivered', 'cancelled', 'expired'] as any },
      },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    const cancelledTicketIds: number[] = [];
    const updatedTicketIds: number[] = [];
    for (const ticketId of ticketIds) {
      const remaining = await tx.kitchen_ticket_items.count({
        where: {
          kitchen_ticket_id: ticketId,
          status: { not: 'cancelled' } as any,
        },
      });
      if (remaining === 0) {
        await tx.kitchen_tickets.update({
          where: { id: ticketId },
          data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
        });
        cancelledTicketIds.push(ticketId);
      } else {
        updatedTicketIds.push(ticketId);
      }
    }
    return { cancelledTicketIds, updatedTicketIds };
  }

  /**
   * Order-side item delivery changes the latest KDS row without necessarily
   * delivering the whole ticket. Push the full ticket after commit so an open
   * board updates immediately; `ticket.delivered` would be a false event name
   * while another dish of the same ticket is still ready/pending.
   *
   * QUI-1327 — if the order side just cancelled the last unfinished dish, the
   * ticket is complete: it goes to `ready` through the same path as «Listo»
   * (which emits its own event). No station-lock guard: it is an order-side
   * consequence, not a cook action.
   */
  async emitTicketUpdatedEvent(
    ticketId: number,
    /** QUI-1458: `auto_delivered` pinta «Entregado automáticamente» en el tablero. */
    meta?: { auto_delivered: true },
  ): Promise<void> {
    try {
      const { ticket, store_id } = await this.getTicketForStore(ticketId);
      // QUI-1518 — una hoja que solo va en papel no es un ticket para ningún tablero.
      if (ticket.items?.length === 0) return;
      this.requestCancelledPrint(store_id, ticket);
      const lines = ticket.items ?? [];
      const dishes = lines.filter((it) => it.is_delivery_only !== true);
      const pendingLines = lines.some(
        (it) => it.status === 'pending' || it.status === 'in_preparation',
      );
      // QUI-1366 — también cuando lo que queda son solo líneas «Por entregar» ya
      // listas (se canceló el plato que faltaba): el ticket no se queda atrás.
      const onlyDeliveriesLeft =
        dishes.length < lines.length &&
        dishes.every((it) => it.status === 'cancelled') &&
        lines.some((it) => it.status === 'ready');
      if (
        !pendingLines &&
        ((ticket.status === 'in_preparation' && dishes.some((it) => it.status === 'ready')) ||
          ((ticket.status === 'pending' || ticket.status === 'in_preparation') && onlyDeliveriesLeft))
      ) {
        if (await this.completeTicketReady(ticketId, store_id, ticket.kds_id)) return;
        // Otra pantalla lo cambió a la vez: se difunde el estado vigente.
        this.pushKitchenEvent(store_id, {
          type: 'ticket.updated',
          ticket: (await this.getTicketForStore(ticketId)).ticket,
          ts: Date.now(),
        });
        return;
      }
      this.pushKitchenEvent(store_id, {
        type: 'ticket.updated',
        ticket,
        ts: Date.now(),
        ...(meta && { meta }),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to emit ticket.updated for ticket ${ticketId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * QUI-1512 — tickets de la orden que siguen en pantalla. La nota general va en
   * todos: al cambiarla se reenvía cada uno con `emitTicketUpdatedEvent`. Llamar
   * tras el commit; nunca lanza.
   */
  async activeTicketIdsOfOrder(orderId: number): Promise<number[]> {
    try {
      const tickets = await this.prisma.kitchen_tickets.findMany({
        where: { order_id: orderId, status: { in: ['pending', 'in_preparation', 'ready'] } },
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      return tickets.map((ticket) => ticket.id);
    } catch (err) {
      this.logger.warn(
        `No se pudieron leer los tickets en pantalla de la orden ${orderId}: ${(err as Error).message}`,
      );
      return [];
    }
  }

  /**
   * QUI-1366 — al cerrar la mesa o la atención ya no hay mesero que entregue: la
   * estación recupera «Entregar» en lo que dejó listo. Ese dato
   * (`served_in_place`) viaja en el ticket, así que se reenvían los que aún
   * tienen algo por entregar. Llamar tras el commit; nunca lanza.
   */
  async emitOpenDeliveryTicketsOfOrder(orderId: number): Promise<void> {
    try {
      const tickets = await this.prisma.kitchen_tickets.findMany({
        where: {
          order_id: orderId,
          status: { in: ['pending', 'in_preparation', 'ready'] },
          items: {
            some: {
              is_delivery_only: true,
              status: { in: ['pending', 'in_preparation', 'ready'] },
            },
          },
        },
        select: { id: true },
      });
      for (const ticket of tickets) await this.emitTicketUpdatedEvent(ticket.id);
    } catch (err) {
      this.logger.warn(
        `No se pudieron reenviar los tickets por entregar de la orden ${orderId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Reversa "un paso atrás" del estado de un ticket (botón del modal de
   * detalle del KDS). El mapa de retroceso es:
   *   pending        → (sin estado previo) → error KITCHEN_TICKET_CANNOT_REVERT
   *   in_preparation → pending
   *   ready          → in_preparation
   *   delivered      → ready (con «Entregas automáticas», directo a
   *                      in_preparation: en «Listo» no quedaría nadie que lo
   *                      entregue; QUI-1458)
   *   cancelled      → ready only for legacy tickets without a persisted
   *                      inventory/COGS disposition
   *
   * Inventario: NO se toca. Tickets cancelled with a disposition may have
   * returned ingredients or reclassified COGS and therefore cannot simply
   * revert; the operator must create a new kitchen fire. Al revertir
   * delivered → ready también se limpian las
   * marcas de entrega de las líneas de ESTE ticket, en la misma transacción.
   *
   * Bloqueo SÍNCRONO antes de mutar: cuando el ticket es terminal
   * (delivered/cancelled) y tiene orden asociada, revertirlo implica reabrir
   * la orden (delivered -> processing) vía el evento
   * `kitchen.order_delivery_reverted`. Pero ese puente es async/best-effort y
   * NO puede revertir una orden ya `finished`/`refunded`. Por eso validamos
   * el estado de la orden ANTES de mutar el ticket: si la orden no es
   * revertible, lanzamos y no dejamos el ticket en un estado inconsistente
   * (revertido mientras la orden quedó finalizada).
   */
  async revertTicket(ticketId: number) {
    const { ticket, store_id } = await this.getTicketForStore(ticketId);

    // Ver `startPreparation` — station-lock guard uniforme.
    await this.kdsSessionsService.assertCanMutateStationTicket(ticket.kds_id);
    this.assertTicketNotExpired(ticket.status, 'revert');

    // Mapa de retroceso un-paso. `pending` no tiene estado previo.
    const REVERT_MAP: Record<string, string | null> = {
      pending: null,
      in_preparation: 'pending',
      ready: 'in_preparation',
      delivered: 'ready',
      cancelled: 'ready',
    };
    // QUI-1366 — un ticket solo de líneas «Por entregar» no tiene preparación:
    // su paso anterior a «Listo» es «Pendiente».
    const deliveryOnlyTicket = this.isDeliveryOnlyTicket(ticket);
    const undoesReady =
      ticket.status === 'ready' ||
      (ticket.status === 'delivered' && (await this.autoDeliveryIsOn(store_id)));
    const target = undoesReady
      ? deliveryOnlyTicket ? 'pending' : 'in_preparation'
      : REVERT_MAP[ticket.status];

    if (target == null) {
      throw new VendixHttpException(
        ErrorCodes.KITCHEN_TICKET_CANNOT_REVERT,
        undefined,
        { from: ticket.status },
      );
    }

    if (ticket.status === 'cancelled' && ticket.order_id != null) {
      // H4 — `order_item.prepared_disposition` audit rows written from the
      // order-flow side (`OrderFlowService.auditPreparedDispositionInTx`)
      // now carry `ticket_id`, so an exact match is the primary signal.
      // Rows written BEFORE that fix (or by any path that still can't
      // resolve a ticket id) never had the field: for those, fall back to
      // matching by `order_item_id` membership in THIS ticket — being
      // conservative (block the revert) beats risking a resurrected line
      // whose ingredients were already returned/wasted.
      const ticketOrderItemIds: number[] = Array.from(
        new Set<number>(
          (ticket.items ?? [])
            .map((item) => Number(item.order_item_id))
            .filter((id) => Number.isInteger(id) && id > 0),
        ),
      );
      const candidates = ticketOrderItemIds.length > 0
        ? await this.prisma.audit_logs.findMany({
            where: {
              // Índice `[resource, resource_id, created_at]`.
              resource: AuditResource.ORDERS,
              resource_id: ticket.order_id,
              action: 'order_item.prepared_disposition',
              OR: ticketOrderItemIds.map(
                (orderItemId): Prisma.audit_logsWhereInput => ({
                  metadata: { path: ['order_item_id'], equals: orderItemId },
                }),
              ),
            },
            select: { metadata: true },
          })
        : [];
      const disposed = candidates.some((row) => {
        const meta = row.metadata as unknown as { ticket_id?: number | null } | null;
        const rowTicketId = meta?.ticket_id;
        return rowTicketId === ticketId || rowTicketId == null;
      });
      if (disposed) {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_TICKET_CANNOT_REVERT,
          'El ticket cancelado ya devolvió o reclasificó insumos; envía un nuevo ticket a cocina en vez de revertirlo.',
        );
      }
    }

    // Cancelado y entregado deben estar sincronizados con la orden: si alguna
    // línea de este ticket ya está cancelada en la orden, revivir el ticket lo
    // dejaría vivo en cocina y cancelado en la orden. Tickets legados (ninguna
    // línea cancelada en la orden) conservan el comportamiento anterior.
    if (ticket.status === 'cancelled' && ticket.order_id != null) {
      const lineIds = Array.from(new Set<number>(
        (ticket.items ?? [])
          .map((item) => Number(item.order_item_id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ));
      if (lineIds.length > 0) {
        const cancelledOnOrder = await this.prisma.order_items.count({
          where: { id: { in: lineIds }, order_id: ticket.order_id, cancelled_at: { not: null } },
        });
        if (cancelledOnOrder > 0) {
          throw new VendixHttpException(
            ErrorCodes.KITCHEN_TICKET_INVALID_STATE,
            'El plato ya se canceló en la orden: vuelve a pedirlo desde la orden.',
          );
        }
      }
    }

    const wasTerminal =
      ticket.status === 'delivered' || ticket.status === 'cancelled';
    const orderId = ticket.order_id;

    // Bloqueo síncrono: si revertir el ticket reabre la orden, valida PRIMERO
    // que la orden admita la reversa. No mutamos nada si no la admite.
    if (wasTerminal && orderId != null) {
      const order = await this.prisma.orders.findFirst({
        where: { id: orderId },
        select: { state: true },
      });
      const orderState = order?.state;
      if (orderState === 'finished' || orderState === 'refunded') {
        throw new VendixHttpException(
          ErrorCodes.KITCHEN_TICKET_REVERT_ORDER_FINISHED,
          undefined,
          { orderState },
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.kitchen_tickets.update({
        where: { id: ticketId },
        data: {
          status: target as any,
          ...kitchenTicketRevertTimes(target as 'pending' | 'in_preparation' | 'ready'),
          updated_at: new Date(),
        },
      });
      // H1 — reverting a ticket that was cancelled AS A WHOLE (every item
      // went `cancelled` together) must bring every item back with it. But
      // reverting a ticket that is alive with ONE line cancelled via
      // `cancelTicketItemInTx` (ticket.status here is ready/in_preparation/
      // delivered, not 'cancelled') must NOT resurrect that single cancelled
      // line — only the ticket's own state moves back a step.
      await tx.kitchen_ticket_items.updateMany({
        where: {
          kitchen_ticket_id: ticketId,
          // QUI-1327 — el mesero puede haber entregado algún plato de un ticket
          // aún abierto: ese no revive (cancelar después devolvería sus insumos).
          ...(ticket.status === 'cancelled'
            ? {}
            : ticket.status === 'delivered'
              ? { status: { not: 'cancelled' } }
              : { status: { notIn: ['cancelled', 'delivered'] } }),
          // QUI-1278 — en un ticket con platos, lo que la estación ya marcó listo
          // para entregar no se deshace al devolver los platos a preparación.
          ...(target === 'ready' || deliveryOnlyTicket ? {} : { is_delivery_only: false }),
        },
        data: { status: target as any, updated_at: new Date() },
      });
      if (ticket.status === 'delivered') {
        await tx.order_items.updateMany({
          where: {
            kitchen_ticket_items: {
              some: {
                kitchen_ticket_id: ticketId,
                // Las bebidas de un ticket con platos siguen entregadas, como su fila.
                ...(target === 'ready' || deliveryOnlyTicket ? {} : { is_delivery_only: false }),
              },
            },
            delivered_at: { not: null },
          },
          data: {
            delivered_at: null,
            delivered_by_user_id: null,
            updated_at: new Date(),
          },
        });
        // QUI-1440 — devolver el ticket no convierte lo entregado en algo que
        // cualquiera pueda cancelar: `assertMayCancelReopenedDelivery` lo lee.
        if (orderId != null) {
          await tx.audit_logs?.create({
            data: {
              user_id: RequestContextService.getUserId() ?? null,
              organization_id: RequestContextService.getOrganizationId() ?? null,
              store_id,
              action: DELIVERY_REOPENED_ACTION,
              resource: AuditResource.ORDERS,
              resource_id: orderId,
              metadata: {
                ticket_id: ticketId,
                order_item_ids: (ticket.items ?? [])
                  .filter((item) => item.status !== 'cancelled')
                  .map((item) => Number(item.order_item_id)),
              } as Prisma.InputJsonValue,
            },
          });
        }
      }
    }, { timeout: 20_000, maxWait: 5_000 });

    const full = await this.getTicketForStore(ticketId);
    this.pushKitchenEvent(store_id, {
      type: 'ticket.reverted',
      ticket: full.ticket,
      ts: Date.now(),
      meta: { from: ticket.status, to: target },
    });

    // Si el ticket era terminal y tiene orden, emite el puente de reversa de
    // entrega (delivered -> processing) DESPUÉS del commit. El listener es
    // idempotente: no-op si la orden no está en `delivered`.
    if (wasTerminal && orderId != null) {
      this.eventEmitter.emit('kitchen.order_delivery_reverted', {
        orderId,
        storeId: store_id,
      });
    }

    return full.ticket;
  }

  // ---------------------------------------------------------------- snapshot
  /**
   * Snapshot of all tickets relevant to the KDS board. Returns the CURRENT
   * business day's tickets — the board "resets" at the store's
   * ticket_closing_hour (see getBusinessDate). Every ticket fired during the
   * active business day is shown regardless of state; nothing from a previous
   * business day leaks in once the cutoff hour passes.
   *
   * Used by both the explicit REST endpoint and the SSE warm-up.
   */
  async getActiveTicketsSnapshot(
    // Retained for SSE contract compat (the controller still passes it
    // positionally), but the board now resets by business day, not by window.
    _windowMinutes: number = 120,
    // QUI-1329 — sin este valor (app móvil, tableros abiertos con la versión
    // anterior) la foto trae el día completo, como siempre.
    closedLimit?: number,
  ): Promise<{
    data: any[];
    total: number;
    server_ts: number;
    /** QUI-1457 — la ventana de confirmación de la tienda. */
    confirm_status_change: boolean;
    /** QUI-1505 — qué pedidos entrega la cocina. */
    deliverable_types: KdsDeliverableTypes;
    closed?: KdsClosedTicketRef[];
  }> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const now = new Date();
    const settings = await this.readStoreSettings(store_id);
    const businessDate = resolveKitchenBusinessDate(settings, now);

    const day = {
      store_id,
      business_date: new Date(`${businessDate}T00:00:00.000Z`),
    };
    const closed =
      closedLimit === undefined ? undefined : await this.findClosedTicketRefs(day);
    // Se EXCLUYEN los cerrados viejos, en vez de pedir «activos + recientes»:
    // un ticket que cambia de estado entre las dos lecturas llega igual, nunca
    // se pierde uno pendiente, en preparación o listo.
    const omitted = closed ? olderClosedTicketIds(closed, closedLimit ?? 0) : [];

    const data = await this.prisma.kitchen_tickets.findMany({
      where: {
        ...day,
        ...(omitted.length > 0 && { id: { notIn: omitted } }),
      },
      orderBy: { fired_at: 'asc' },
      include: KITCHEN_TICKET_INCLUDE,
    });
    await this.signTicketPayload(data);

    return {
      data,
      total: data.length,
      server_ts: now.getTime(),
      confirm_status_change: confirmsKdsStatusChange(settings),
      deliverable_types: kdsDeliverableTypes(settings),
      ...(closed && { closed }),
    };
  }

  /**
   * QUI-1329 — índice liviano de los tickets cerrados del día (sin platos,
   * cliente ni fotos): con él el tablero muestra el total real de Entregados y
   * Cancelados y sabe qué pedir con «Ver más». Del más reciente al más viejo.
   */
  private async findClosedTicketRefs(
    day: Pick<Prisma.kitchen_ticketsWhereInput, 'store_id' | 'business_date'>,
  ): Promise<KdsClosedTicketRef[]> {
    const rows = await this.prisma.kitchen_tickets.findMany({
      where: { ...day, status: { in: ['delivered', 'cancelled'] } },
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        kds_id: true,
        status: true,
        business_date: true,
        updated_at: true,
        items: { select: { is_delivery_only: true } },
      },
    });
    return rows.map(({ items, ...row }) => ({
      ...row,
      status: row.status as KdsClosedTicketRef['status'],
      has_dishes: items.some((it) => !it.is_delivery_only),
      has_deliveries: items.some((it) => it.is_delivery_only),
    }));
  }

  /** QUI-1329 — tickets completos por id: «Ver más» y el enlace a un ticket ya cerrado. */
  async findTicketsByIds(ids: number[]) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const tickets = await this.prisma.kitchen_tickets.findMany({
      where: { store_id, id: { in: ids } },
      include: KITCHEN_TICKET_INCLUDE,
    });
    await this.signTicketPayload(tickets);
    return tickets;
  }

  // ---------------------------------------------------------------- list tickets
  async findTickets(query: KitchenTicketQueryDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);

    const where: Prisma.kitchen_ticketsWhereInput = {
      store_id,
      ...(query.status && { status: query.status }),
      ...(query.order_id && { order_id: query.order_id }),
    };

    const [data, total] = await Promise.all([
      this.prisma.kitchen_tickets.findMany({
        where,
        take: limit,
        orderBy: { fired_at: 'desc' },
        include: KITCHEN_TICKET_INCLUDE,
      }),
      this.prisma.kitchen_tickets.count({ where }),
    ]);
    await this.signTicketPayload(data);

    return { data, total };
  }
  /**
   * Parte las lineas cuya exclusion aplica a MENOS unidades que su cantidad.
   * QUI-655.
   *
   * `quantity: 3` con la excepcion en 1 pasa a `quantity: 2` (receta completa) +
   * `quantity: 1` (con la exclusion). Devuelve los ids efectivos a firear y las
   * exclusiones REMAPEADAS a la linea nueva — la que lleva la excepcion es la
   * nueva, no la original, porque la original se queda con el resto homogeneo.
   *
   * Corre en su propia transaccion: la particion tiene que ser atomica (o se
   * parten las dos lineas o ninguna), pero NO debe compartir transaccion con el
   * consumo. Si el fire falla despues, la particion ya persistida sigue siendo
   * correcta: refleja lo que el cliente pidio, y reintentar el envio consume sobre
   * lineas ya homogeneas.
   *
   * Idempotencia: una linea ya partida llega con `quantity` igual a
   * `applies_to_units`, asi que la condicion no se cumple y no se vuelve a partir.
   */
  private async splitLinesForExclusions(dto: FireOrderItemsDto): Promise<{
    orderItemIds: number[];
    exclusions: Array<{ order_item_id: number; component_product_ids: number[] }>;
  }> {
    const exclusions = (dto.exclusions ?? []).map((e) => ({
      order_item_id: e.order_item_id,
      component_product_ids: e.component_product_ids ?? [],
      applies_to_units: e.applies_to_units,
    }));

    const partial = exclusions.filter(
      (e) => e.applies_to_units != null && e.component_product_ids.length > 0,
    );
    if (partial.length === 0) {
      return {
        orderItemIds: dto.order_item_ids,
        exclusions: exclusions.map((e) => ({
          order_item_id: e.order_item_id,
          component_product_ids: e.component_product_ids,
        })),
      };
    }

    const originals = await this.prisma.order_items.findMany({
      // Una linea cancelada no se parte: no se dispara (ver `fireOrderItems`).
      where: {
        id: { in: partial.map((e) => e.order_item_id) },
        cancelled_at: null,
      },
      // F-048 — el desglose (`order_item_taxes`, ADR-08) tiene que viajar a
      // la línea nueva; sin incluirlo acá no hay nada que proporcionar.
      include: {
        order_item_taxes: true,
        order_item_options: { orderBy: { id: 'asc' } },
      },
    });
    // Tipo explicito: el Map inferido desde tuplas ensancha el valor a `{}` y todo
    // acceso a propiedades falla. Cuarta vez que aparece este patron en el repo.
    type OriginalItem = (typeof originals)[number];
    const byId = new Map<number, OriginalItem>(
      originals.map((o) => [o.id, o] as [number, OriginalItem]),
    );

    const resultIds = [...dto.order_item_ids];
    const remapped = new Map<number, number[]>();
    for (const e of exclusions) {
      remapped.set(e.order_item_id, e.component_product_ids);
    }

    await (this.prisma as any).$transaction(async (tx: Prisma.TransactionClient) => {
      for (const e of partial) {
        const original = byId.get(e.order_item_id);
        if (!original) continue;
        const units = Number(e.applies_to_units);
        const qty = Number(original.quantity);
        // Aplica a todas (o mas): no hay nada que partir, la linea ya es homogenea.
        if (!Number.isFinite(units) || units <= 0 || units >= qty) continue;

        const unitPrice = Number(original.unit_price);
        const remaining = qty - units;

        // La linea ORIGINAL se queda con el resto SIN exclusion, y la nueva lleva
        // la excepcion. Al reves obligaria a mover la exclusion capturada al pedir
        // y a reescribir la fila que el cliente ya vio en su cuenta.
        //
        // F-048 (ADR-08 commit 5) — `tax_amount_item IS NULL` no es un
        // marcador permanente: antes de este fix, la línea nueva nacía SIN
        // `tax_rate`/`tax_amount_item` (quedaban NULL) y sin sus propias filas
        // `order_item_taxes`, así que un normalizador que clasificara "línea
        // pre-fix" por esa ausencia la habría re-invertido, y en paralelo la
        // original conservaba el desglose fiscal ENTERO sobre un `total_price`
        // ya encogido (`TAX_SUBTOTAL_MISMATCH`). Los dos importes por-unidad
        // (`tax_rate`, `tax_amount_item`) son invariantes bajo un cambio de
        // `quantity` — se copian tal cual; `order_item_taxes` es por-LÍNEA
        // (DB-08) y se reparte proporcional a las unidades de cada mitad.
        const originalTaxRows = original.order_item_taxes ?? [];
        const perUnitOptions = (original.order_item_options ?? []).filter(
          (o) => o.scope === 'per_unit',
        );
        const proportion = qty > 0 ? remaining / qty : 0;
        // El reparto se cierra por diferencia, no redondeando las dos mitades
        // por separado: `roundMoney2(x*p) + roundMoney2(x*(1-p))` puede
        // perder o ganar un centavo respecto de `x`, y ese centavo sale
        // directo del invariante `Σ order_item_taxes = impuesto de la línea`.
        const keptTaxById = new Map<number, number>();
        for (const row of originalTaxRows) {
          keptTaxById.set(row.id, roundMoney2(Number(row.tax_amount) * proportion));
        }

        await tx.order_items.update({
          where: { id: original.id },
          data: {
            quantity: remaining,
            total_price: new Prisma.Decimal(unitPrice * remaining),
            updated_at: new Date(),
          },
        });
        for (const row of originalTaxRows) {
          await tx.order_item_taxes.update({
            where: { id: row.id },
            data: {
              tax_amount: new Prisma.Decimal(keptTaxById.get(row.id) ?? 0),
            },
          });
        }

        const created = await tx.order_items.create({
          data: {
            order_id: original.order_id,
            product_id: original.product_id,
            product_variant_id: original.product_variant_id,
            product_name: original.product_name,
            quantity: units,
            unit_price: original.unit_price,
            total_price: new Prisma.Decimal(unitPrice * units),
            tax_rate: original.tax_rate,
            tax_amount_item: original.tax_amount_item,
            final_unit_price: original.final_unit_price,
            price_unit_quantity: original.price_unit_quantity,
            item_type: original.item_type,
            cost_price: original.cost_price,
            is_price_overridden: original.is_price_overridden,
            // QUI-1357: la parte separada conserva por qué, quién y desde qué precio.
            price_override_reason: original.price_override_reason,
            price_overridden_by_user_id: original.price_overridden_by_user_id,
            catalog_unit_price: original.catalog_unit_price,
            catalog_final_price: original.catalog_final_price,
            // La parte nueva NO hereda el consumo: es justamente la que todavia
            // no se cocino.
            inventory_consumed_at_fire: false,
            inventory_committed: false,
            is_takeaway: original.is_takeaway,
            notes: original.notes,
            skip_kds: original.skip_kds,
            // QUI-999: the split part keeps the destination of its original line.
            fulfillment_destination: original.fulfillment_destination ?? null,
            // Puntero de agrupacion visual: la UI reagrupa las partes para que el
            // cliente siga viendo "3 pollos" y no dos filas sueltas.
            split_from_order_item_id:
              original.split_from_order_item_id ?? original.id,
            updated_at: new Date(),
            // Las adiciones POR UNIDAD van en las dos partes: cada plato lleva
            // las suyas. Las de POR LÍNEA son una sola para todo el renglón y se
            // quedan en el original; copiarlas descontaría el insumo dos veces.
            ...(perUnitOptions.length > 0
              ? {
                  order_item_options: {
                    create: perUnitOptions.map((o) => ({
                      option_id: o.option_id,
                      group_name: o.group_name,
                      option_name: o.option_name,
                      scope: o.scope,
                      price_delta: o.price_delta,
                      component_type: o.component_type,
                      component_product_id: o.component_product_id,
                      component_variant_id: o.component_variant_id,
                      quantity: o.quantity,
                      uom: o.uom,
                      note: o.note,
                    })),
                  },
                }
              : {}),
            ...(originalTaxRows.length > 0
              ? {
                  order_item_taxes: {
                    create: originalTaxRows.map((row) => ({
                      tax_rate_id: row.tax_rate_id,
                      tax_name: row.tax_name,
                      tax_rate: row.tax_rate,
                      tax_amount: new Prisma.Decimal(
                        roundMoney2(
                          Number(row.tax_amount) - (keptTaxById.get(row.id) ?? 0),
                        ),
                      ),
                      tax_type: row.tax_type,
                      is_compound: row.is_compound,
                      is_inclusive: row.is_inclusive,
                    })),
                  },
                }
              : {}),
          },
        });

        // La exclusion viaja a la linea NUEVA; la original queda completa.
        remapped.delete(original.id);
        remapped.set(created.id, e.component_product_ids);
        resultIds.push(created.id);
      }
    });

    return {
      orderItemIds: [...new Set(resultIds)],
      exclusions: [...remapped.entries()].map(([order_item_id, ids]) => ({
        order_item_id,
        component_product_ids: ids,
      })),
    };
  }

  // ------------------------------------------------------ A.6 variant helpers
  /**
   * CP-POLLO-ARABE-727 A.6 — ERR-15 en fire-time. La variante vendida se estampa
   * en `kitchen_ticket_items`, así que el fire DEBE garantizar que la variante
   * que declara `order_item.product_variant_id` pertenece realmente a
   * `order_item.product_id`. Si no, el ticket mostraría una especificación de
   * otro plato (ej. "Pollo" con la variante de una línea ajena) y el inventario
   * quedaría descuadrado — se falla fuerte antes de estampar una variante que no
   * corresponde. Las dos capas de ERR-15 no son redundantes: A.6 cubre el fire;
   * C.4 cubre los write-sites upstream (retail incluido).
   *
   * Invariante del dominio (ver `recipes.service.ts`): el yield puede tener
   * variantes, los componentes del BOM NO.
   */
  private assertVariantBelongsToProduct(
    item: {
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
      product_variants?: { product_id: number } | null;
    },
  ): void {
    if (item.product_variant_id == null) return;
    const belongs = item.product_variants?.product_id === item.product_id;
    if (!belongs) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCT_VARIANT_MISMATCH,
        undefined,
        {
          order_item_id: item.id,
          product_id: item.product_id,
          product_variant_id: item.product_variant_id,
        },
      );
    }
  }

  /**
   * CP-POLLO-ARABE-727 A.6 — única señal del riesgo contable más grave del plan
   * ("inventario descuadrado"): un plato con variantes que llega al fire SIN
   * `product_variant_id`. El operador vendió la línea base (que
   * `enforceStockLevelsMode` borra), así que el consumo descontaría una fila que
   * ningún agregado lee. Se avisa con `logger.warn` (no se bloquea): la venta
   * puede ser legítima —por ejemplo una variante sin stock forzada a la base—
   * pero el operador debe poder rastrear que ocurrió.
   */
  private warnMissingVariantIdForProduct(
    item: {
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
      products?: { _count?: { product_variants?: number } } | null;
    },
  ): void {
    if (item.product_variant_id != null) return;
    const variantCount = item.products?._count?.product_variants ?? 0;
    if (variantCount > 0) {
      this.logger.warn('variant_id missing for product with variants', {
        order_item_id: item.id,
        product_id: item.product_id,
      });
    }
  }

  /**
   * Recetas-por-variante (paso 5) — clave compuesta del índice de recetas:
   * `${product_id}:${product_variant_id ?? 'base'}`. Una receta base y una por
   * variante del mismo producto nunca colisionan; dos variantes distintas del
   * mismo plato tampoco.
   */
  private recipeKey(productId: number, variantId: number | null): string {
    return `${productId}:${variantId ?? 'base'}`;
  }

  /**
   * Recetas-por-variante (paso 5) — resolución por par con caída a la base:
   * receta exacta de la variante primero; si la variante no tiene la suya, la
   * receta base del producto (compatibilidad con recetas creadas antes del
   * cambio — la UI ya no permite crear bases sobre productos variantizados);
   * si no hay ninguna, `null` y la línea sigue siendo «sin receta» (Fase K).
   * Misma regla que `RecipesService.findByProduct(productId, variantId)`.
   *
   * La caché de `explodeBom` se indexa por `recipe_id` — único por variante —
   * así que sigue siendo correcta sin cambios.
   */
  private resolveRecipeForVariant<T>(
    exactByPair: Map<string, T>,
    baseByProduct: Map<number, T>,
    productId: number,
    variantId: number | null,
  ): T | null {
    if (variantId != null) {
      return (
        exactByPair.get(this.recipeKey(productId, variantId)) ??
        baseByProduct.get(productId) ??
        null
      );
    }
    return baseByProduct.get(productId) ?? null;
  }

  /**
   * CP-POLLO-ARABE-727 A.6 — etiqueta snapshot de la variante que viaja al
   * ticket de cocina. Se toma del nombre de la variante (via el include de
   * `order_items → product_variants`); si no lo tiene, cae al snapshot persistido
   * `variant_attributes` y luego a `variant_sku`. Es INMUTABLE: se congela al
   * fire y no se re-etiqueta si `product_variants.name` cambia después (igual
   * que `order_items.product_name`). Devuelve `null` para producto sin variante.
   */
  private variantLabelFor(
    item: {
      product_variants?: { name: string | null } | null;
      variant_attributes?: string | null;
      variant_sku?: string | null;
    },
  ): string | null {
    return (
      item.product_variants?.name ??
      item.variant_attributes ??
      item.variant_sku ??
      null
    );
  }

}
