import { lockOrderLifecycle } from '../../../orders/order-flow/order-lifecycle-lock.util';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { AuditResource } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import {
  StockLevelManager,
  type ReservationRefType,
} from './stock-level-manager.service';
import {
  SellableStockAllocator,
  StockAllocationSlice,
} from './sellable-stock-allocator.service';
import { SerialNumberEnforcementService } from '../../serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../serial-numbers/inventory-serial-numbers.service';
import { resolveLineStockUnits } from '../../../products/services/packaging.util';
import { findProductionOrderForLine } from '../../../production/production-order-pairing.util';
import { lineConsumesOwnStock } from '../../../orders/utils/resolve-line-destination.util';
import { RecipesService } from '../../../recipes/recipes.service';
import {
  type AddonToStock,
  createAddonStockConverter,
  createBatchAwareExploders,
  expandProduction,
} from '../../../kitchen-fire/addon-consumption';
import { lineAddonsNote, stockLineAddonConsumption } from '../../../kitchen-fire/addon-return';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
} from '../../../kitchen-fire/partial-disposition.util';
import { StockValidatorService } from './stock-validator.service';
import { DELIVERED_STOCK_COST_EVENTS, deliveredStockCostOf } from '../helpers/delivered-stock-cost.helper';
import { loadComboLeaves, type ComboLeaf } from '../helpers/combo-availability.helper';
import {
  partiallyDispatchedLines,
  withReturnedUnits,
  unitsToCommitAfterVoid,
  type PartlyOut,
} from '../helpers/partially-dispatched-lines.helper';
import {
  LEFT_TO_DISPATCH_LINE_SELECT,
  LEFT_TO_DISPATCH_NOTE_SELECT,
  linesLeftToDispatch,
} from '../../../dispatch-notes/utils/pending-order-lines.util';
import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../../dispatch-notes/utils/return-replacement.util';
import { claimDeliveryRows, retryWhileStockBusy } from '../helpers/stock-lock.helper';
import { runStockBatch, stockBatchOf } from '../helpers/stock-batch.helper';

/**
 * Options that drive a single delivery-commit run. The same contract is shared
 * by every caller (order-flow finished, POS payment, credit close-out, dispatch
 * note delivered) so stock deduction is uniform across all delivery paths.
 */
export interface CommitOpts {
  /** Events owned by the outer transaction, when one is supplied. */
  afterCommit?: Array<() => void>;
  /**
   * Inventory movement recorded on `updateStock`:
   * - `'sale'`   → order-flow / POS / credit close (a retail/ecommerce sale).
   * - `'stock_out'` → dispatch-note delivery (physical goods already left).
   */
  movementType: 'sale' | 'stock_out';
  /**
   * When `true`, an insufficient-stock line throws `INV_STOCK_002` and aborts
   * the whole commit (order-flow / POS / credit). When `false`, the line is
   * deducted with a floor of 0 and only logged as an alert (dispatch delivery:
   * the merchandise already physically left, blocking would be pointless).
   */
  blockOnInsufficient: boolean;
  /**
   * When `true`, serial numbers of serialized lines are consumed as part of the
   * commit (order-flow / POS). Dispatch delivery passes `false` — the remisión
   * flow handles its own serial lifecycle (`markDispatchSerialsSold`).
   */
  consumeSerials: boolean;
  /** Human-readable reason persisted on the inventory transaction/movement. */
  reason: string;
  /** Acting user id; falls back to the request context user when omitted. */
  userId?: number;
  /**
   * Optional POS serial correlation payload (the raw `posItems` DTO array).
   * When present it is matched per order line (by product/variant, claim-once)
   * to resolve manual serial selection. Only meaningful with `consumeSerials`.
   */
  posSelection?: any;
  /** Caller-owned reconciliation alert for an accepted non-blocking shortfall. */
  onShortfall?: (item: {
    product_id: number;
    product_variant_id: number | null;
    product_name: string;
    requested: number;
    available: number;
  }) => void;
  /**
   * "Permitir sobreventa" (docs/plans/no-overselling-stock-guard-plan.md, step
   * 9). Default `false` (undefined). ONLY the delivery/commit caller that
   * already resolved `StockValidatorService.resolveInventoryPolicy(...).allowOversell
   * === true` may set this `true`, and only paired with
   * `blockOnInsufficient: false` — the two describe the SAME accepted-shortfall
   * intent, they are not independent toggles.
   *
   * When `true`, the per-slice `updateStock` call in `processLine` is told
   * `allow_negative: true`, so the existing non-blocking floor-0 absorb path
   * (`absorbShortfall`, used today by dispatch delivery) writes the full
   * deducted quantity and lets `quantity_on_hand` / `quantity_available` go
   * NEGATIVE instead of clamping to 0. Dispatch delivery (and any other
   * caller) that never sets this keeps writing the floor-0 clamp exactly as
   * before — this flag changes nothing for them.
   */
  allowNegativeOnShortfall?: boolean;
  /** QUI-1402 — seriales que salieron en cada línea. */
  onSerialsSold?: (serials: SoldSerial[]) => void;
}

export interface SoldSerial {
  id: number;
  serial_number: string;
}

/** Línea vendida de la que sale una reposición. */
export interface ReplacedLine {
  id: number;
  order_id: number;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string | null;
  quantity: number;
  stock_units_consumed: number | null;
  cost_price: Prisma.Decimal | null;
  fulfillment_destination: string | null;
  inventory_committed: boolean | null;
  inventory_consumed_at_fire: boolean | null;
  products: {
    track_inventory: boolean | null;
    product_type: string | null;
    is_combo: boolean | null;
  } | null;
  product_variants: { track_inventory_override: boolean | null } | null;
}

/** Lo que `units` le costaron a la venta: la regla de `lineCogsSql`. */
export const soldCostOf = (
  line: Pick<ReplacedLine, 'quantity' | 'stock_units_consumed' | 'cost_price'>,
  units: number,
): number =>
  (Number(line.cost_price ?? 0) * (line.stock_units_consumed ?? line.quantity) * units) /
  line.quantity;

/**
 * Unidades de inventario entre lo que ya salió de una línea y `until`, las dos en
 * unidades de la orden. Se restan los acumulados para que las partes de un empaque
 * sumen siempre lo mismo que la línea.
 */
const stockUnitsAfter = (
  line: { quantity: number; stock_units_consumed?: number | null },
  already_out: number,
  until: number,
): number =>
  Math.max(
    0,
    resolveLineStockUnits(until, line.quantity, line.stock_units_consumed) -
      resolveLineStockUnits(already_out, line.quantity, line.stock_units_consumed),
  );

export interface CommitResult {
  totalCost: number;
  committedItemCount: number;
  /**
   * Cost of the `production` lines this run committed, per production order
   * (already included in `totalCost`). The delivery posts it as
   * `production.sale_cogs`, keyed by the production order: a direct POS sale
   * already posted the till's `order.completed` (keyed by the order), so a
   * second `order.completed` would be dropped as a duplicate (S22).
   */
  productionCogs?: Array<{ production_order_id: number; total_cost: number }>;
}

interface PosSelection {
  serial_ids?: number[];
  serial_numbers?: string[];
}

/**
 * One normalized delivery line. Every caller maps its own source rows
 * (order_items or dispatch_note_items) into this shape before the per-line
 * engine runs, so the skip/reservation/validation/deduction logic is identical.
 */
interface CommitLine {
  product_id: number;
  product_variant_id?: number | null;
  /** Real stock units to deduct (already resolved: stock_units_consumed ?? quantity). */
  quantity: number;
  track_inventory: boolean;
  product_type: string | null;
  /** Display name for insufficient-stock messages (variant name ?? product name). */
  product_name?: string | null;
  /** When set, the matching order_items row is flagged `inventory_committed`. */
  order_item_id?: number | null;
  inventory_committed?: boolean | null;
  inventory_consumed_at_fire?: boolean | null;
  /** Soft-cancel marker (`order_items.cancelled_at`) — a cancelled line never deducts. */
  cancelled_at?: Date | null;
  skip_kds?: boolean | null;
  /** QUI-999: `production` lines never touch their own stock here. */
  fulfillment_destination?: string | null;
  /**
   * QUI-995: a completed production order exists for this `production` line's
   * product. Delivery then consumes the reservation that completion made and
   * decrements once, exactly like a stocked line.
   */
  production_completed?: boolean;
  /** Location to deduct from when no active reservation is found (dispatch line). */
  location_id_override?: number | null;
  /** Resolved manual serial selection for this line (POS). */
  posSelection?: PosSelection;
  /**
   * QUI-432: a combo component line. Its combo line was already claimed
   * (`inventory_committed`), so the per-line claim is skipped while the
   * movement still points at the combo's `order_item_id`.
   */
  skip_claim?: boolean;
  /**
   * La línea ya está marcada, pero solo salió la parte que llevó otra remisión:
   * `quantity` trae lo que falta y se descuenta sin volver a marcarla.
   */
  is_remainder?: boolean;
}

/**
 * Canonical, per-line stock deduction for ANY order delivery / close-out path.
 *
 * This is the single source of truth for "deliver an order → deduct stock".
 * It orchestrates the existing `StockLevelManager` primitives (never
 * re-implements them) so all callers share one behavior:
 *
 *   1. skip lines that don't track inventory / are services
 *   2. skip idempotently (inventory_consumed_at_fire || inventory_committed)
 *   3. skip restaurant prepared items pending kitchen fire
 *   4. consume EVERY active reservation of the line (reserved-=q, available+=q)
 *   5. allocate the quantity across the store's SELLABLE locations
 *      (`SellableStockAllocator`), preferring the reserved ones
 *      - blockOnInsufficient → INV_STOCK_002 only when the TOTAL sellable
 *        availability falls short; never because the total is split
 *      - otherwise the uncovered remainder is deducted with floor 0
 *   6. optionally consume serials (per allocation slice on auto-FIFO)
 *   7. updateStock per slice (movement_type per opts) → the net deduction
 *   8. mark order_items.inventory_committed
 *
 * Then a defensive `releaseReservationsByReference(refType, refId, 'consumed',
 * {decrementOnHand:false})` sweep clears any residual `active` reservations so
 * they cannot re-block product editing later.
 *
 * La referencia de reserva es un PAR `(refType, refId)`, no un id suelto:
 * `refId` es un id de otra tabla y sin el tipo no identifica nada. Una remisión
 * standalone llavea por `dispatch_notes.id` con tipo `dispatch_note`; una orden
 * o un sales_order llavean por su propio id con tipo `order`. Pasar el id de una
 * remisión con tipo `order` hace que este servicio consuma y barra las reservas
 * de la ORDEN del mismo número. Ver `ReservationRefType`.
 */
@Injectable()
export class OrderStockCommitService {
  private readonly logger = new Logger(OrderStockCommitService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly allocator: SellableStockAllocator,
    private readonly serialEnforcement: SerialNumberEnforcementService,
    private readonly serialNumbers: InventorySerialNumbersService,
    // QUI-999: add-ons of a `stock` line are consumed with the line's own
    // commit. Optional in the signature so call sites that never sell add-ons
    // (dispatch specs) keep constructing the service without them.
    private readonly recipes?: RecipesService,
    private readonly stockValidator?: StockValidatorService,
  ) {}

  /**
   * Commit stock for an order being delivered/finished. Loads the order's
   * items + products + store industries on its own. Reservations are keyed by
   * `reserved_for_id = orderId` (reserved_for_type 'order').
   */
  async commitOrderDelivery(
    orderId: number,
    opts: CommitOpts,
    tx?: Prisma.TransactionClient,
  ): Promise<CommitResult> {
    if (!tx) {
      const afterCommit: Array<() => void> = [];
      const result = await this.prisma.$transaction(
        (client) => this.commitOrderDelivery(orderId, { ...opts, afterCommit }, client),
        { timeout: 20000 },
      );
      for (const publish of afterCommit) {
        try { publish(); } catch (error) {
          this.logger.warn(`Stock committed; notification failed: ${(error as Error).message}`);
        }
      }
      return result;
    }
    return this.runOrderCommit(orderId, opts, tx, null);
  }

  /**
   * No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md) —
   * commits stock for a SUBSET of an order's lines instead of the whole
   * order. Reuses every rule `commitOrderDelivery` enforces (skip/idempotency/
   * restaurant-fire/allocation/serials) via the shared {@link runOrderCommit},
   * filtered to `orderItemIds` at the DB query level so unrelated lines are
   * never even loaded.
   *
   * Idempotent the same way as `commitOrderDelivery`: the atomic
   * `inventory_committed` claim inside `processLine` makes a repeat call for
   * the same item id a no-op.
   *
   * Deviation from the literal contract shape (documented, justified): the
   * contract's `opts` only lists `blockOnInsufficient` / `tx` / `userId`, but
   * `processLine` also needs a movement type, a reason and a serial-consumption
   * flag (the same fields every other `CommitOpts` caller supplies). Rather
   * than hardcode them invisibly, they are accepted as optional fields here
   * and default to the same values `commitOrderDelivery` uses for a normal
   * sale (`movementType: 'sale'`, `consumeSerials: true`), so a caller that
   * only passes the three contractual fields observes identical behavior to a
   * full-order commit of that same line.
   */
  async commitOrderLines(
    orderId: number,
    orderItemIds: number[],
    opts: {
      blockOnInsufficient: boolean;
      tx?: Prisma.TransactionClient;
      userId?: number;
      movementType?: 'sale' | 'stock_out';
      consumeSerials?: boolean;
      reason?: string;
      posSelection?: any;
      afterCommit?: Array<() => void>;
      allowNegativeOnShortfall?: boolean;
      onShortfall?: CommitOpts['onShortfall'];
    },
  ): Promise<CommitResult> {
    const fullOpts: CommitOpts = {
      movementType: opts.movementType ?? 'sale',
      blockOnInsufficient: opts.blockOnInsufficient,
      consumeSerials: opts.consumeSerials ?? true,
      reason: opts.reason ?? 'Entrega parcial de línea de orden',
      userId: opts.userId,
      posSelection: opts.posSelection,
      afterCommit: opts.afterCommit,
      allowNegativeOnShortfall: opts.allowNegativeOnShortfall,
      onShortfall: opts.onShortfall,
    };

    if (!opts.tx) {
      const afterCommit: Array<() => void> = [];
      const result = await this.prisma.$transaction(
        (client) =>
          this.runOrderCommit(
            orderId,
            { ...fullOpts, afterCommit },
            client,
            new Set(orderItemIds),
          ),
        { timeout: 20000 },
      );
      for (const publish of afterCommit) {
        try { publish(); } catch (error) {
          this.logger.warn(`Stock committed; notification failed: ${(error as Error).message}`);
        }
      }
      return result;
    }

    return this.runOrderCommit(
      orderId,
      fullOpts,
      opts.tx,
      new Set(orderItemIds),
    );
  }

  /**
   * Shared engine behind `commitOrderDelivery` (full order,
   * `itemIdFilter === null`) and `commitOrderLines` (subset, non-null
   * `Set<number>` of `order_items.id`). Extracted so both public methods stay
   * in lockstep instead of duplicating the direct_delivery serial guard, the
   * per-line loop and the end-of-commit reservation sweep.
   */
  private runOrderCommit(
    orderId: number,
    opts: CommitOpts,
    tx: Prisma.TransactionClient,
    itemIdFilter: Set<number> | null,
  ): Promise<CommitResult> {
    return runStockBatch(tx, () =>
      this.runOrderCommitInBatch(orderId, opts, tx, itemIdFilter),
    );
  }

  private async runOrderCommitInBatch(
    orderId: number,
    opts: CommitOpts,
    tx: Prisma.TransactionClient,
    itemIdFilter: Set<number> | null,
  ): Promise<CommitResult> {
    const db: any = tx;
    const scopedOrder = await db.orders.findFirst({
      where: { id: orderId }, select: { id: true, store_id: true },
    });
    if (!scopedOrder) return { totalCost: 0, committedItemCount: 0 };
    const locked = await lockOrderLifecycle(tx, orderId, scopedOrder.store_id);
    if (['cancelled', 'refunded'].includes(locked.state)) {
      throw new VendixHttpException(ErrorCodes.ORD_STOCK_COMMIT_STATE_001);
    }

    const order = await db.orders.findUnique({
      where: { id: orderId },
      include: {
        stores: { select: { organization_id: true, industries: true } },
        order_items: {
          where: itemIdFilter
            ? { id: { in: Array.from(itemIdFilter) } }
            : undefined,
          include: {
            products: {
              select: {
                id: true,
                track_inventory: true,
                product_type: true,
                requires_serial_numbers: true,
                name: true,
                is_combo: true,
              },
            },
            product_variants: {
              select: { id: true, track_inventory_override: true, name: true },
            },
            order_item_options: {
              select: {
                scope: true,
                component_type: true,
                component_product_id: true,
                component_variant_id: true,
                quantity: true,
                uom: true,
                option_name: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      return { totalCost: 0, committedItemCount: 0 };
    }

    stockBatchOf(tx)?.hint(order.order_items ?? []);
    const isRestaurant = storeIsRestaurant((order as any).stores?.industries);
    const posMatcher = this.buildPosMatcher(opts.posSelection);
    const serialSelectionByLine = new Map<number, PosSelection>();

    // E.1: flow/pay and other callers can reach this canonical commit without
    // the POS DTO. For immediate direct delivery, never fall back to FIFO just
    // because the frontend lost requires_serial_numbers during hydration.
    // The persisted product flag is authoritative and the guard runs before
    // ANY line claims stock; a throw rolls the caller's transaction back.
    if (order.delivery_type === 'direct_delivery') {
      const selectedIds = new Set<number>();
      const selectedTexts = new Set<string>();
      for (const item of order.order_items ?? []) {
        if (!item.products?.requires_serial_numbers || item.inventory_committed ||
            item.inventory_consumed_at_fire) continue;
        const selection = posMatcher(item);
        const ids = selection?.serial_ids ?? [];
        const texts = (selection?.serial_numbers ?? []).map((value: string) => value.trim());
        const count = Number(item.stock_units_consumed ?? item.quantity);
        if (!opts.consumeSerials || !item.products.track_inventory ||
            item.products.product_type !== 'physical' ||
            !Number.isInteger(count) || count < 1 || ids.length + texts.length !== count ||
            ids.some((id: number) => !Number.isInteger(id) || id < 1 || selectedIds.has(id)) ||
            texts.some((text: string) => !text || selectedTexts.has(text)) ||
            new Set(ids).size !== ids.length || new Set(texts).size !== texts.length) {
          throw new VendixHttpException(
            ErrorCodes.SERIAL_REQUIRED_001,
            `Selecciona exactamente ${count} seriales distintos antes de entregar el producto ${item.product_name ?? item.product_id}.`,
          );
        }
        ids.forEach((id: number) => selectedIds.add(id));
        texts.forEach((value: string) => selectedTexts.add(value));
        serialSelectionByLine.set(item.id, selection!);
      }
    }

    let totalCost = 0;
    let committedItemCount = 0;

    // QUI-995: the sale's production orders; a line is released once ITS order
    // (exact variant, or the legacy NULL-variant order of the product) completed.
    let productionOrders: Array<{
      id: number;
      product_id: number;
      product_variant_id: number | null;
      status: string;
    }> = [];
    if (
      (order.order_items ?? []).some(
        (i: any) => i.fulfillment_destination === 'production',
      )
    ) {
      productionOrders =
        (await db.production_orders.findMany({
          where: { order_id: orderId, status: { not: 'cancelled' } },
          select: { id: true, product_id: true, product_variant_id: true, status: true },
        })) ?? [];
    }

    // Lo que falta de una línea que una remisión sacó en parte sale con este cierre.
    const partly_out = await this.lockPartiallyDispatchedLines(
      tx,
      orderId,
      order.order_items ?? [],
    );

    // Con una remisión anulada, lo reembolsado que nunca salió no se descuenta. Sin
    // reembolsos solo se mira la que figura entregada: pudo tener unidades canceladas.
    const after_void = await unitsToCommitAfterVoid(tx, {
      order_id: orderId,
      lines: (order.order_items ?? []).filter(
        (line: any) =>
          !line.inventory_committed &&
          !line.inventory_consumed_at_fire &&
          !line.cancelled_at &&
          (Number(line.refunded_qty ?? 0) > 0 || line.delivered_at != null),
      ),
    });

    // One pool per commit run: two lines cannot take the same batch stock.
    const addonPool = new Map();
    // One unit converter per commit run: its catalog / stock-unit cache is
    // shared by every line instead of being reloaded per line (QUI-1000 R5).
    const addonToStock = createAddonStockConverter(tx);
    const productionCogs = new Map<number, number>();

    for (const item of order.order_items || []) {
      if (!item.product_id) continue;
      const partly = partly_out.get(item.id);
      const kept = Number(item.quantity) - Number(item.refunded_qty ?? 0);
      // Si las remisiones entregadas ya llevan todo, cada una descuenta lo suyo.
      const remainder = partly
        ? stockUnitsAfter(item, partly.sent >= kept ? kept : partly.out, kept)
        : null;
      const units_due = after_void.get(item.id);
      const due =
        units_due !== undefined
          ? // Puede pasar de la línea: lo que volvió dos veces sale además.
            stockUnitsAfter(item, 0, Math.min(units_due, Number(item.quantity))) +
            Math.round(
              (Math.max(0, units_due - Number(item.quantity)) *
                resolveLineStockUnits(item.quantity, item.quantity, item.stock_units_consumed)) /
                Number(item.quantity),
            )
          : Number(item.stock_units_consumed ?? item.quantity);

      // QUI-999: a `stock` line consumes its add-ons where the line is
      // consumed (here); `kds` lines at the kitchen fire, `production` lines
      // at production completion, legacy (NULL) lines at the scheduled start.
      totalCost += await this.consumeStockLineAddons(
        item,
        (order as any).store_id,
        addonPool,
        tx,
        opts,
        addonToStock,
      );

      // QUI-432: outside restaurants a combo (`is_combo` + active recipe)
      // deducts the stock of each included product, never its own.
      // Restaurants keep their kitchen flow untouched.
      if (!isRestaurant && item.products?.is_combo === true) {
        const combo = await this.commitComboComponents(
          item,
          opts,
          orderId,
          (order as any).store_id,
          addonPool,
          addonToStock,
          tx,
          remainder,
          due,
        );
        if (combo.handled) {
          totalCost += combo.cost;
          if (combo.committed) committedItemCount++;
          continue;
        }
      }

      const effectiveTracking =
        item.product_variants?.track_inventory_override ??
        item.products?.track_inventory ??
        false;

      const line: CommitLine = {
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? undefined,
        // D4 multi-tarifa: deduct the real stock units when a price tier
        // resolved a pack size > 1, else the logical line quantity.
        quantity: remainder ?? due,
        is_remainder: remainder != null,
        track_inventory: !!effectiveTracking,
        product_type: item.products?.product_type ?? null,
        product_name: item.product_variants?.name ?? item.products?.name ?? null,
        order_item_id: item.id,
        inventory_committed: item.inventory_committed,
        inventory_consumed_at_fire: item.inventory_consumed_at_fire,
        cancelled_at: (item as any).cancelled_at ?? null,
        skip_kds: item.skip_kds,
        fulfillment_destination: (item as { fulfillment_destination?: string | null }).fulfillment_destination ?? null,
        production_completed:
          findProductionOrderForLine(productionOrders, item)?.status === 'completed',
        posSelection: opts.consumeSerials
          ? (serialSelectionByLine.get(item.id) ?? posMatcher(item))
          : undefined,
      };

      const res = await this.processLine(
        line,
        opts,
        'order',
        orderId,
        isRestaurant,
        (order as any).store_id,
        tx,
      );
      totalCost += res.cost;
      if (res.committed) committedItemCount++;
      if (res.committed && res.cost > 0 && line.fulfillment_destination === 'production') {
        const productionOrder = findProductionOrderForLine(productionOrders, item);
        if (productionOrder) {
          productionCogs.set(
            productionOrder.id,
            (productionCogs.get(productionOrder.id) ?? 0) + res.cost,
          );
        }
      }
    }

    // Defensive sweep: consume any residual active reservations for this order
    // WITHOUT touching on_hand (the per-line updateStock already deducted it).
    // ONLY for a true full-order commit (itemIdFilter === null): running this
    // during a filtered `commitOrderLines` would consume/clear the reservations
    // of sibling lines that were deliberately excluded from this call (still
    // pending delivery) — reintroducing the exact double-release bug this
    // plan fixes.
    if (itemIdFilter === null) {
      totalCost += await this.costOfLinesDeliveredBefore(tx, orderId, order.order_items ?? []);
      await this.stockLevelManager.releaseReservationsByReference(
        'order',
        orderId,
        'consumed',
        tx,
        { decrementOnHand: false },
      );
    }

    return {
      totalCost,
      committedItemCount,
      ...(productionCogs.size > 0
        ? {
            productionCogs: [...productionCogs].map(([production_order_id, total_cost]) => ({
              production_order_id,
              total_cost,
            })),
          }
        : {}),
    };
  }

  /**
   * QUI-1458 — cost of the lines handed out one by one before this commit. Their
   * stock already left, so `processLine` answers 0 for them, and the delivery
   * posts no entry: without this the sale would never recognize that cost.
   * Written by `OrderFlowService.deliverOrderItem` in the line's history. A line
   * whose delivery was undone still counts: its stock is out and delivering it
   * again costs 0. The entry is keyed by order, so a second full commit never posts it twice.
   * A product without inventory control never commits, but its add-ons do leave the stock
   * (`addons_consumed_at`): the history then holds only the cost of the add-ons.
   * QUI-1419 — what already came back with its cost was never posted (`saleExit`): it is
   * taken out here, so the sale posts only what stayed with the customer.
   */
  private async costOfLinesDeliveredBefore(
    tx: Prisma.TransactionClient,
    orderId: number,
    lines: Array<{
      id: number;
      cancelled_at?: Date | null;
      inventory_committed?: boolean | null;
      addons_consumed_at?: Date | null;
      inventory_consumed_at_fire?: boolean | null;
      fulfillment_destination?: string | null;
    }>,
  ): Promise<number> {
    const ids = lines
      .filter(
        (line) =>
          (line.inventory_committed || line.addons_consumed_at) &&
          !line.cancelled_at &&
          !line.inventory_consumed_at_fire &&
          line.fulfillment_destination !== 'production',
      )
      .map((line) => line.id);
    if (ids.length === 0) return 0;
    const events = await tx.order_events.findMany({
      where: { order_id: orderId, event_type: { in: [...DELIVERED_STOCK_COST_EVENTS] }, order_item_id: { in: ids } },
      select: { order_item_id: true, payload: true },
    });
    const pending = lines.filter(
      (line) =>
        ids.includes(line.id) &&
        deliveredStockCostOf(events.filter((event) => event.order_item_id === line.id)) > 0,
    );
    if (pending.length === 0) return 0;
    const pending_ids = pending.map((line) => line.id);
    const cost = deliveredStockCostOf(
      events.filter((event) => event.order_item_id != null && pending_ids.includes(event.order_item_id)),
    );
    return Math.max(0, cost - (await this.costReturnedBefore(tx, pending)));
  }

  /** Cost of what refunds and return decisions already put back in stock from these lines. */
  private async costReturnedBefore(
    tx: Prisma.TransactionClient,
    lines: ReadonlyArray<{ id: number; addons_consumed_at?: Date | null }>,
  ): Promise<number> {
    const ids = lines.map((line) => line.id);
    const [refunded, decided] = await Promise.all([
      tx.inventory_transactions.findMany({
        where: {
          quantity_change: { gt: 0 },
          OR: [
            { order_item_id: { in: ids } },
            // Their add-ons carry no line: the note names it.
            ...lines.flatMap((line) =>
              line.addons_consumed_at
                ? [{
                    organization_id: RequestContextService.getOrganizationId(),
                    created_at: { gte: line.addons_consumed_at },
                    notes: { startsWith: lineAddonsNote(line.id, 'reembolso #').slice(0, -1) },
                  }]
                : [],
            ),
          ],
        },
        select: { total_cost: true },
      }),
      tx.order_return_decisions.findMany({
        where: { order_item_id: { in: ids }, inventory_action: 'restock' },
        select: { returned_cost: true },
      }),
    ]);
    return (
      refunded.reduce((sum, row) => sum + Math.abs(Number(row.total_cost ?? 0)), 0) +
      decided.reduce((sum, row) => sum + Number(row.returned_cost), 0)
    );
  }

  /**
   * QUI-432 — a combo sold outside a restaurant deducts the products it
   * includes (its active recipe, exploded with the same batch-aware BOM the
   * kitchen and the add-ons use), never its own stock. Each component goes
   * through {@link processLine}, so allocation across sellable locations, the
   * oversell policy (`INV_STOCK_002` naming the missing component), serials and
   * costing are exactly those of a normal line. The combo line is claimed once
   * (`inventory_committed`) before any component moves, so a repeat commit is a
   * no-op. Returns `handled: false` when the combo has no active recipe (or
   * goes to production): the caller then keeps today's own-stock behavior.
   */
  private async commitComboComponents(
    item: any,
    opts: CommitOpts,
    orderId: number,
    storeId: number,
    pool: Map<any, any>,
    addonToStock: AddonToStock,
    tx: Prisma.TransactionClient,
    /** Unidades que faltan de un combo que una remisión sacó en parte. */
    remainder: number | null = null,
    /** Unidades que descuenta la línea si todavía no ha salido nada de ella. */
    due = Number(item.stock_units_consumed ?? item.quantity),
  ): Promise<{ handled: boolean; cost: number; committed: boolean }> {
    const notHandled = { handled: false, cost: 0, committed: false };
    if (
      !this.recipes ||
      !this.stockValidator ||
      item.fulfillment_destination === 'production'
    ) {
      return notHandled;
    }
    const resolvers = createBatchAwareExploders({
      recipes: this.recipes,
      stockValidator: this.stockValidator,
      stockLevelManager: this.stockLevelManager,
      client: tx,
      pool,
      addonToStock,
    });
    const recipeId = await resolvers.findRecipe(
      item.product_id,
      item.product_variant_id ?? null,
    );
    if (!recipeId) return notHandled;

    const done = { handled: true, cost: 0, committed: false };
    if (
      item.cancelled_at != null ||
      (item.inventory_committed === true && remainder == null) ||
      item.inventory_consumed_at_fire === true
    ) {
      return done;
    }
    const units = remainder ?? due;
    if (!Number.isFinite(units) || units <= 0) return done;

    // Explode BEFORE claiming: an active recipe without components (e.g. a
    // form save that failed half way) must not swallow the line with cost 0.
    // It keeps today's own-stock behavior instead.
    const totals = new Map<number, number>();
    for (const leaf of await resolvers.explode(recipeId, units)) {
      const qty = Number(leaf.quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      totals.set(
        leaf.component_product_id,
        (totals.get(leaf.component_product_id) ?? 0) + qty,
      );
    }
    if (totals.size === 0) return notHandled;

    const db: any = tx;
    if (remainder == null) {
      const claimed = await db.order_items.updateMany({
        where: { id: item.id, inventory_committed: false },
        data: { inventory_committed: true, inventory_committed_at: new Date() },
      });
      if (claimed.count === 0) return done;
    }

    // A combo line may hold a reservation of its own (tracked combo reserved
    // at checkout): consume it without touching on_hand — the combo itself
    // never leaves the shelf, its components do.
    await this.stockLevelManager.releaseReservationQuantity(
      'order',
      orderId,
      item.product_id,
      item.product_variant_id ?? null,
      units,
      'consumed',
      tx,
      { decrementOnHand: false },
    );

    const components: Array<{
      id: number;
      name: string | null;
      track_inventory: boolean | null;
      product_type: string | null;
    }> = await db.products.findMany({
      where: { id: { in: [...totals.keys()] } },
      select: { id: true, name: true, track_inventory: true, product_type: true },
    });
    const byId = new Map(components.map((c) => [c.id, c]));

    let cost = 0;
    for (const [componentId, quantity] of totals) {
      const component = byId.get(componentId);
      const res = await this.processLine(
        {
          product_id: componentId,
          product_variant_id: null,
          quantity,
          track_inventory: component?.track_inventory === true,
          product_type: component?.product_type ?? null,
          product_name: component?.name ?? null,
          // The movement points at the combo line; the claim already happened.
          order_item_id: item.id,
          skip_claim: true,
        },
        { ...opts, reason: `${opts.reason} · combo ${item.products?.name ?? item.product_id}` },
        'order',
        orderId,
        false,
        storeId,
        tx,
      );
      cost += res.cost;
    }
    return { handled: true, cost, committed: true };
  }

  /**
   * Consumes the add-ons of ONE `stock` line, once. Claims
   * `order_items.addons_consumed_at` first (`updateMany where addons_consumed_at
   * null`, the same claim the fire, the scheduled start and the production
   * completion use), so a repeat commit or a concurrent path never deducts them
   * twice. Returns the cost to add to the commit total.
   */
  private async consumeStockLineAddons(
    item: any,
    storeId: number,
    pool: Map<any, any>,
    tx: Prisma.TransactionClient,
    opts: CommitOpts,
    addonToStock?: AddonToStock,
  ): Promise<number> {
    const options: any[] = item.order_item_options ?? [];
    if (
      item.fulfillment_destination !== 'stock' ||
      item.cancelled_at != null ||
      item.addons_consumed_at != null ||
      options.length === 0 ||
      !this.recipes ||
      !this.stockValidator
    ) {
      return 0;
    }
    const db: any = tx;
    const claimed = await db.order_items.updateMany({
      where: { id: item.id, addons_consumed_at: null },
      data: { addons_consumed_at: new Date() },
    });
    if (claimed.count === 0) return 0;

    const resolvers = createBatchAwareExploders({
      recipes: this.recipes,
      stockValidator: this.stockValidator,
      stockLevelManager: this.stockLevelManager,
      client: tx,
      pool,
      addonToStock,
    });
    // Add-ons only: the dish itself is not expanded here (`product_type: null`).
    const { consumption } = await expandProduction(
      [
        {
          id: item.id,
          product_id: item.product_id,
          product_variant_id: item.product_variant_id ?? null,
          quantity: Number(item.quantity),
          product_type: null,
          inventory_consumed: true,
          addons_consumed: false,
          options: options.map((o) => ({ ...o, quantity: Number(o.quantity) })),
        },
      ],
      resolvers.findRecipe,
      resolvers.explode,
      resolvers.addonToStock,
    );
    if (!consumption.length) return 0;

    // QUI-1000 R4 — an add-on is sold as a PRODUCT (its component's own
    // stock), so it follows the store's oversell policy and the product
    // guard: oversell ON → negative stock; OFF → «Sin stock suficiente»,
    // naming each component (otherwise `updateStock` throws the generic
    // "Insufficient stock available" with no product).
    const policy = await this.stockValidator.resolveInventoryPolicy(storeId, tx);
    const allowOversell = policy.allowOversell;
    if (!allowOversell) {
      await this.stockValidator.assertLinesAvailable(
        consumption.map((line) => ({
          product_id: line.product_id,
          product_variant_id: line.variant_id ?? null,
          quantity: line.quantity,
          used_by: item.products?.name,
        })),
        { tx, allowOversell: false },
      );
    }
    const userId = opts.userId ?? RequestContextService.getContext()?.user_id;
    let cost = 0;
    for (const line of consumption) {
      const location_id = await this.stockLevelManager.getDefaultLocationForProduct(
        line.product_id,
        line.variant_id ?? undefined,
        tx,
      );
      const result = await this.stockLevelManager.updateStock(
        {
          product_id: line.product_id,
          ...(line.variant_id ? { variant_id: line.variant_id } : {}),
          location_id,
          quantity_change: -line.quantity,
          movement_type: 'consumption',
          reason: lineAddonsNote(item.id, opts.reason),
          source_module: 'order_stock_commit_addons',
          user_id: userId ?? undefined,
          create_movement: true,
          validate_availability: !allowOversell,
          allow_negative: allowOversell,
        },
        tx,
      );
      cost += Number(result?.cost_snapshot?.total_cost ?? 0);
    }
    return cost;
  }

  /**
   * QUI-1402 — sale una reposición sin cobro de una línea ya vendida. Sale lo mismo que
   * salió con la venta (empaque, componentes del combo, insumos de la receta, adiciones),
   * en proporción a `units`. No marca la línea vendida: sus movimientos siguen siendo
   * solo los de la venta, que son la base de un reembolso posterior.
   * Sin existencias lanza `INV_STOCK_002`, salvo que la tienda permita sobreventa.
   * `untracked_cost` es lo que costó sin pasar por el inventario (producto sin control,
   * servicio): completa el costo que llevaba la venta y no se asienta.
   */
  async commitReplacement(
    line: ReplacedLine,
    units: number,
    opts: {
      store_id: number;
      reason: string;
      user_id?: number;
      serial_ids?: number[];
      afterCommit: Array<() => void>;
    },
    tx: Prisma.TransactionClient,
  ): Promise<{ total_cost: number; untracked_cost: number; serials: SoldSerial[] }> {
    const serials: SoldSerial[] = [];
    const policy = await this.stockValidator!.resolveInventoryPolicy(opts.store_id, tx);
    const own = (row: { product_id: number }) => row.product_id === line.product_id;
    const leaves = await this.replacementLeaves(line, units, opts.store_id, tx);
    const sold_leaves = leaves.length;
    const addons = await stockLineAddonConsumption(tx, line.id);
    for (const addon of addons ? await addons.of(units) : []) {
      leaves.push({
        product_id: addon.product_id,
        product_variant_id: addon.variant_id ?? null,
        quantity: addon.quantity,
      });
    }

    const products: Array<{
      id: number;
      name: string | null;
      track_inventory: boolean | null;
      product_type: string | null;
    }> = leaves.length
      ? await tx.products.findMany({
          where: { id: { in: [...new Set(leaves.map((leaf) => leaf.product_id))] } },
          select: { id: true, name: true, track_inventory: true, product_type: true },
        })
      : [];
    const variant_ids = leaves.flatMap((leaf) => leaf.product_variant_id ?? []);
    const variants = variant_ids.length
      ? await tx.product_variants.findMany({
          where: { id: { in: variant_ids } },
          select: { id: true, track_inventory_override: true },
        })
      : [];
    const serial_location = opts.serial_ids?.length
      ? (
          await tx.inventory_serial_numbers.findFirst({
            where: { id: { in: opts.serial_ids } },
            select: { location_id: true },
          })
        )?.location_id
      : null;

    let total_cost = 0;
    let sold_cost = 0;
    let is_untracked = sold_leaves === 0;
    for (const [index, leaf] of leaves.entries()) {
      const product = products.find((row) => row.id === leaf.product_id);
      const variant = variants.find((row) => row.id === leaf.product_variant_id);
      const track_inventory = !!(variant?.track_inventory_override ?? product?.track_inventory);
      // Un insumo sigue la regla de cocina de la tienda, igual que al venderlo.
      const allow_negative =
        policy.allowOversell ||
        (policy.allowIngredientOveruse && line.products?.product_type === 'prepared' && !own(leaf));
      const res = await this.processLine(
        {
          product_id: leaf.product_id,
          product_variant_id: leaf.product_variant_id,
          quantity: leaf.quantity,
          track_inventory,
          product_type: product?.product_type ?? null,
          product_name: own(leaf) ? line.product_name : (product?.name ?? null),
          order_item_id: null,
          skip_claim: true,
          location_id_override: own(leaf) ? serial_location : null,
          posSelection: own(leaf) ? { serial_ids: opts.serial_ids } : undefined,
        },
        {
          movementType: 'stock_out',
          blockOnInsufficient: !allow_negative,
          allowNegativeOnShortfall: allow_negative,
          consumeSerials: true,
          reason: opts.reason,
          userId: opts.user_id,
          afterCommit: opts.afterCommit,
          onSerialsSold: (sold_serials) => serials.push(...sold_serials),
        },
        // Una reposición no tiene reserva: ninguna remisión lleva el id 0.
        'dispatch_note',
        0,
        false,
        opts.store_id,
        tx,
      );
      total_cost += res.cost;
      // Las adiciones no hacen parte del costo de la venta.
      if (index < sold_leaves) {
        sold_cost += res.cost;
        if (!track_inventory || product?.product_type === 'service') is_untracked = true;
      }
    }
    return {
      total_cost,
      untracked_cost: is_untracked ? Math.max(0, soldCostOf(line, units) - sold_cost) : 0,
      serials,
    };
  }

  /**
   * Qué sale para reponer `units`. Los movimientos de la venta no sirven para un producto o
   * un combo: una remisión anulada y entregada otra vez los repite, y una parcial los deja
   * cortos. Solo un plato sale de ellos, porque la cocina lo descuenta una sola vez.
   */
  private async replacementLeaves(
    line: ReplacedLine,
    units: number,
    store_id: number,
    tx: Prisma.TransactionClient,
  ): Promise<Array<{ product_id: number; product_variant_id: number | null; quantity: number }>> {
    const { product_id } = line;
    if (product_id == null) return [];
    const sold = Number(line.quantity);
    const stock_units = resolveLineStockUnits(units, sold, line.stock_units_consumed);
    if (line.products?.is_combo === true) {
      const combo = (await loadComboLeaves(tx, store_id, [product_id])).get(product_id);
      if (combo?.length) {
        return combo.map((leaf) => ({
          product_id: leaf.product_id,
          product_variant_id: null,
          quantity: Number((leaf.quantity * stock_units).toFixed(6)),
        }));
      }
    }
    const itself = [
      { product_id, product_variant_id: line.product_variant_id, quantity: stock_units },
    ];
    // Lo producido sale del inventario como cualquier producto cuando se entrega.
    if (!lineConsumesOwnStock(line) && line.inventory_committed === true) return itself;
    const consumed = await this.consumedByLine(line, tx);
    if (
      line.inventory_consumed_at_fire === true ||
      consumed.some((row) => row.product_id !== product_id)
    ) {
      return consumed.map((row) => ({
        ...row,
        quantity: Math.round((row.quantity * units) / sold),
      }));
    }
    const is_plain = line.products?.product_type !== 'prepared' && lineConsumesOwnStock(line);
    return consumed.length > 0 || is_plain ? itself : [];
  }

  /** Lo que sacó del inventario una línea vendida, sin lo que ya se canceló de ella. */
  async consumedByLine(
    line: { id: number; order_id: number },
    tx: Prisma.TransactionClient,
  ): Promise<
    Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      unit_cost?: number;
    }>
  > {
    const rows = await tx.inventory_transactions.findMany({
      where: { order_item_id: line.id, quantity_change: { lt: 0 } },
      select: {
        product_id: true, product_variant_id: true, quantity_change: true,
        unit_cost: true, total_cost: true,
      },
    });
    if (rows.length === 0) return [];
    const audits = await tx.audit_logs.findMany({
      where: {
        resource: AuditResource.ORDERS,
        resource_id: line.order_id,
        action: PARTIAL_DISPOSITION_ACTION,
        metadata: { path: ['order_item_id'], equals: line.id },
      },
      select: { metadata: true },
    });
    const leaves = new Map<
      string,
      { product_id: number; product_variant_id: number | null; quantity: number; cost: number }
    >();
    for (const row of netConsumedOfPartialDispositions(rows, disposedLeavesFromAudits(audits))) {
      const key = `${row.product_id}:${row.product_variant_id}`;
      const leaf = leaves.get(key) ?? {
        product_id: row.product_id, product_variant_id: row.product_variant_id,
        quantity: 0, cost: 0,
      };
      leaf.quantity += Math.abs(row.quantity_change);
      leaf.cost += Math.abs(Number(row.total_cost ?? 0));
      leaves.set(key, leaf);
    }
    return [...leaves.values()].map(({ cost, ...leaf }) => ({
      ...leaf,
      unit_cost: leaf.quantity > 0 ? cost / leaf.quantity : 0,
    }));
  }

  /**
   * Commit stock for a dispatch note being delivered. Maps
   * `dispatch_note_items` → lines. Reservations are keyed by the PAR
   * `(refType, refId)`: `('order', sales_order_id ?? order_id)` cuando la
   * remisión cuelga de un documento de venta, y `('dispatch_note', note.id)`
   * cuando es standalone — porque en ese caso el id que llevamos es de
   * `dispatch_notes` y bajo el tipo `order` apuntaba a la orden del mismo
   * número. When the remisión links to an order (`order_id`), the matching
   * `order_items` are flagged `inventory_committed` (same product/variant
   * claim-once matching as POS).
   *
   * QUI-1365 — without `tx` the whole note is delivered in ONE transaction that
   * first takes every row it will write ({@link claimDeliveryRows}): several
   * notes of the same product (a route sheet) no longer overwrite each other's
   * balance. Events are published after the commit.
   */
  async commitDispatchDelivery(
    dispatchNote: any,
    opts: CommitOpts,
    tx?: Prisma.TransactionClient,
  ): Promise<CommitResult> {
    if (tx) return this.runDispatchCommit(dispatchNote, opts, tx, false);

    let afterCommit: Array<() => void> = [];
    const result = await retryWhileStockBusy(() => {
      afterCommit = [];
      return this.prisma.$transaction(
        (client: Prisma.TransactionClient) =>
          this.runDispatchCommit(dispatchNote, { ...opts, afterCommit }, client, true),
        { timeout: 20_000, maxWait: 15_000 },
      ) as Promise<CommitResult>;
    });
    for (const publish of afterCommit) {
      try { publish(); } catch (error) {
        this.logger.warn(`Stock committed; notification failed: ${(error as Error).message}`);
      }
    }
    return result;
  }

  private async runDispatchCommit(
    dispatchNote: any,
    opts: CommitOpts,
    tx: Prisma.TransactionClient,
    claimRows: boolean,
  ): Promise<CommitResult> {
    const db: any = tx;

    let items = dispatchNote?.dispatch_note_items as any[] | undefined;
    if (!items) {
      const loaded = await db.dispatch_notes.findFirst({
        where: { id: dispatchNote.id },
        include: { dispatch_note_items: true },
      });
      items = loaded?.dispatch_note_items ?? [];
    }

    const salesDocumentRefId: number | null =
      dispatchNote.sales_order_id ?? dispatchNote.order_id ?? null;
    const reservationRefType: ReservationRefType =
      salesDocumentRefId != null ? 'order' : 'dispatch_note';
    const reservationRefId: number = salesDocumentRefId ?? dispatchNote.id;

    // Store industries (for the restaurant prepared-item skip).
    let isRestaurant = false;
    if (dispatchNote.store_id) {
      const store = await db.stores.findUnique({
        where: { id: dispatchNote.store_id },
        select: { industries: true },
      });
      isRestaurant = storeIsRestaurant(store?.industries);
    }

    // Batch-load product tracking/type for the skip logic.
    const productIds = Array.from(
      new Set(
        (items || [])
          .map((i) => i.product_id)
          .filter((id): id is number => id != null),
      ),
    );
    const products = productIds.length
      ? await db.products.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            track_inventory: true,
            product_type: true,
            name: true,
            is_combo: true,
          },
        })
      : [];
    const productMap = new Map<number, any>(products.map((p) => [p.id, p]));

    // QUI-432 — outside restaurants a combo delivered by remisión deducts the
    // products it includes, exactly like the order commit does.
    const comboLeavesById: Map<number, ComboLeaf[]> =
      !isRestaurant && dispatchNote.store_id
        ? await loadComboLeaves(
            db,
            dispatchNote.store_id,
            products.filter((p: any) => p.is_combo === true).map((p: any) => p.id),
          )
        : new Map();

    // Batch-load variant tracking override/name — a variant can flip
    // effective tracking independently of its product (`vendix-product-variants`).
    const variantIds = Array.from(
      new Set(
        (items || [])
          .map((i) => i.product_variant_id)
          .filter((id): id is number => id != null),
      ),
    );
    const variants = variantIds.length
      ? await db.product_variants.findMany({
          where: { id: { in: variantIds } },
          select: { id: true, track_inventory_override: true, name: true },
        })
      : [];
    const variantMap = new Map<number, any>(variants.map((v) => [v.id, v]));

    // Before reading any balance or `inventory_committed` flag.
    if (claimRows) {
      await claimDeliveryRows(tx, {
        orderId: dispatchNote.order_id ?? null,
        reservedForType: reservationRefType,
        reservedForId: reservationRefId,
        productIds: [
          ...new Set([
            ...productIds,
            ...[...comboLeavesById.values()].flat().map((leaf) => leaf.product_id),
          ]),
        ],
      });
    }

    // Only order-linked remisiones have order_items to flag as committed.
    // (sales_order-linked remisiones settle their own sales_order_items; there
    // are no order_items rows to mark.)
    let orderItemMatcher: ((line: any) => any | undefined) | null = null;
    let partly_out = new Map<number, PartlyOut>();
    if (dispatchNote.order_id) {
      const order = await db.orders.findUnique({
        where: { id: dispatchNote.order_id },
        include: {
          order_items: {
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              quantity: true,
              stock_units_consumed: true,
              inventory_committed: true,
              inventory_consumed_at_fire: true,
              cancelled_at: true,
              skip_kds: true,
              fulfillment_destination: true,
            },
          },
        },
      });
      orderItemMatcher = this.buildOrderItemMatcher(order?.order_items ?? []);
      partly_out = await this.lockPartiallyDispatchedLines(
        tx,
        dispatchNote.order_id,
        order?.order_items ?? [],
        dispatchNote.id,
      );
    }

    let totalCost = 0;
    let committedItemCount = 0;

    for (const item of items || []) {
      if (!item.product_id) continue;

      const product = productMap.get(item.product_id);
      const variantRow =
        item.product_variant_id != null
          ? variantMap.get(item.product_variant_id)
          : undefined;
      const matched = orderItemMatcher ? orderItemMatcher(item) : undefined;
      // Otra remisión ya sacó parte de esta línea: ahora sale lo de esta.
      const already_out = matched ? partly_out.get(matched.id)?.out : undefined;
      const remainder =
        already_out != null
          ? stockUnitsAfter(
              matched,
              already_out,
              Math.min(
                already_out + Number(item.dispatched_quantity),
                Number(matched.quantity),
              ),
            )
          : null;

      const comboLeaves = comboLeavesById.get(item.product_id);
      if (comboLeaves) {
        const combo = await this.commitDispatchComboLine(
          item,
          matched,
          comboLeaves,
          product?.name ?? null,
          dispatchNote,
          opts,
          reservationRefType,
          reservationRefId,
          tx,
          remainder,
        );
        totalCost += combo.cost;
        if (combo.committed) committedItemCount++;
        continue;
      }

      const effectiveTracking =
        variantRow?.track_inventory_override ??
        product?.track_inventory ??
        false;

      const line: CommitLine = {
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? undefined,
        // `dispatched_quantity` viaja en la unidad COMERCIAL del documento (los
        // mismos bultos que `order_items.quantity`), no en unidades de stock:
        // `dispatch_note_items` no tiene snapshot de empaque propio. Sin esta
        // conversión, despachar 1 bulto de 50 saca 50 unidades del andén y
        // descuenta 1 — y el claim de `inventory_committed` impide que
        // `commitOrderDelivery` lo corrija después. Se deriva de la línea de
        // orden emparejada, en proporción para despachos parciales, con la misma
        // función que usa la devolución.
        quantity:
          remainder ??
          resolveLineStockUnits(
            item.dispatched_quantity,
            matched?.quantity,
            matched?.stock_units_consumed,
          ),
        is_remainder: remainder != null,
        track_inventory: !!effectiveTracking,
        product_type: product?.product_type ?? null,
        product_name: variantRow?.name ?? product?.name ?? null,
        order_item_id: matched?.id ?? null,
        inventory_committed: matched?.inventory_committed,
        inventory_consumed_at_fire: matched?.inventory_consumed_at_fire,
        cancelled_at: matched?.cancelled_at ?? null,
        skip_kds: matched?.skip_kds,
        fulfillment_destination: matched?.fulfillment_destination ?? null,
        location_id_override:
          item.location_id ?? dispatchNote.dispatch_location_id ?? null,
      };

      const res = await this.processLine(
        line,
        opts,
        reservationRefType,
        reservationRefId,
        isRestaurant,
        dispatchNote.store_id,
        tx,
      );
      totalCost += res.cost;
      if (res.committed) committedItemCount++;
    }

    // Defensive sweep of any residual active reservations for the order/SO ref
    // — o para la propia remisión cuando es standalone. Con el tipo fijo en
    // 'order' este barrido consumía reservas de la orden del mismo número.
    // Con algo por remitir, su apartado sigue vivo: cada línea ya soltó lo suyo.
    if (await this.orderHasUnitsLeft(db, dispatchNote)) {
      return { totalCost, committedItemCount };
    }
    await this.stockLevelManager.releaseReservationsByReference(
      reservationRefType,
      reservationRefId,
      'consumed',
      tx,
      { decrementOnHand: false },
    );

    return { totalCost, committedItemCount };
  }

  /**
   * Unidades ya remitidas de las líneas que salieron solo en parte. Bloquea esas
   * filas antes de leer: otra entrega de la misma línea espera su turno.
   */
  private async lockPartiallyDispatchedLines(
    tx: Prisma.TransactionClient,
    order_id: number,
    lines: ReadonlyArray<{
      id: number;
      inventory_committed?: boolean | null;
      inventory_consumed_at_fire?: boolean | null;
      cancelled_at?: Date | null;
    }>,
    note_id?: number,
  ): Promise<Map<number, PartlyOut>> {
    const line_ids = lines
      .filter(
        (line) =>
          line.inventory_committed === true &&
          !line.inventory_consumed_at_fire &&
          !line.cancelled_at,
      )
      .map((line) => line.id);
    if (line_ids.length === 0) return new Map();
    await tx.$queryRaw`
      SELECT id FROM order_items WHERE id IN (${Prisma.join(line_ids)})
      ORDER BY id FOR NO KEY UPDATE
    `;
    return partiallyDispatchedLines(tx, { order_id, line_ids, note_id });
  }

  /** A la orden de esta remisión todavía le falta mercancía por salir. */
  private async orderHasUnitsLeft(
    db: any,
    note: { id: number; order_id?: number | null; sales_order_id?: number | null },
  ): Promise<boolean> {
    if (!note.order_id || note.sales_order_id) return false;
    const [order, notes] = await Promise.all([
      db.orders.findUnique({
        where: { id: note.order_id },
        select: {
          delivery_type: true,
          order_items: { select: LEFT_TO_DISPATCH_LINE_SELECT, orderBy: { id: 'asc' } },
        },
      }),
      db.dispatch_notes.findMany({
        where: {
          order_id: note.order_id,
          status: { in: ['delivered', 'invoiced'] },
          ...NOT_ANNEXED_REPLACEMENT_WHERE,
        },
        select: LEFT_TO_DISPATCH_NOTE_SELECT,
      }),
    ]);
    return (
      linesLeftToDispatch(
        order?.order_items,
        await withReturnedUnits(db, note.order_id, notes),
        order?.delivery_type,
      ).length > 0
    );
  }

  /**
   * QUI-432 — a combo line of a remisión (store that is not a restaurant):
   * the linked order line is claimed once (`inventory_committed`), then each
   * included product goes through {@link processLine} with the remisión's
   * location and reservation reference, so a reservation taken at the online
   * checkout is consumed and the oversell policy, allocation and costing are
   * those of a normal line. A standalone remisión (no order line) keeps the
   * listener-side idempotency, like any other line.
   */
  private async commitDispatchComboLine(
    item: any,
    matched: any,
    leaves: ComboLeaf[],
    comboName: string | null,
    dispatchNote: any,
    opts: CommitOpts,
    reservationRefType: ReservationRefType,
    reservationRefId: number,
    tx?: Prisma.TransactionClient,
    remainder: number | null = null,
  ): Promise<{ cost: number; committed: boolean }> {
    const skipped = { cost: 0, committed: false };
    if (
      matched &&
      (matched.cancelled_at != null ||
        (matched.inventory_committed === true && remainder == null) ||
        matched.inventory_consumed_at_fire === true)
    ) {
      return skipped;
    }
    const units =
      remainder ??
      resolveLineStockUnits(
        item.dispatched_quantity,
        matched?.quantity,
        matched?.stock_units_consumed,
      );
    if (!(Number(units) > 0)) return skipped;

    if (matched?.id != null && remainder == null) {
      const db: any = tx ?? this.prisma;
      const claimed = await db.order_items.updateMany({
        where: { id: matched.id, inventory_committed: false },
        data: { inventory_committed: true, inventory_committed_at: new Date() },
      });
      if (claimed.count === 0) return skipped;
    }

    let cost = 0;
    for (const leaf of leaves) {
      const res = await this.processLine(
        {
          product_id: leaf.product_id,
          product_variant_id: undefined,
          quantity: Number((leaf.quantity * Number(units)).toFixed(6)),
          track_inventory: leaf.track_inventory,
          product_type: leaf.product_type,
          product_name: leaf.name,
          order_item_id: matched?.id ?? null,
          skip_claim: true,
          location_id_override:
            item.location_id ?? dispatchNote.dispatch_location_id ?? null,
        },
        { ...opts, reason: `${opts.reason} · combo ${comboName ?? item.product_id}` },
        reservationRefType,
        reservationRefId,
        false,
        dispatchNote.store_id,
        tx,
      );
      cost += res.cost;
    }
    return { cost, committed: true };
  }

  // ─── PER-LINE ENGINE ────────────────────────────────────────

  private async processLine(
    line: CommitLine,
    opts: CommitOpts,
    reservationRefType: ReservationRefType,
    reservationRefId: number,
    isRestaurant: boolean,
    storeId: number,
    tx?: Prisma.TransactionClient,
  ): Promise<{ cost: number; committed: boolean }> {
    const db: any = tx ?? this.prisma;
    const variant = line.product_variant_id ?? undefined;

    // 0. Soft-cancelled line: money/tax/audit never counts it, so inventory
    //    must not either — a cancelled line NEVER deducts, regardless of
    //    tracking. `order_items.cancelled_at`.
    if (line.cancelled_at != null) {
      return { cost: 0, committed: false };
    }
    // 1. Skip untracked / service lines.
    if (!line.track_inventory || line.product_type === 'service') {
      return { cost: 0, committed: false };
    }
    // 2. Idempotency: already consumed (at fire) or already committed.
    if (
      line.inventory_consumed_at_fire === true ||
      (line.inventory_committed === true && !line.is_remainder)
    ) {
      return { cost: 0, committed: false };
    }
    // 3. Restaurant prepared items pending kitchen fire consume ingredients at
    //    fire, not the plate here.
    if (isRestaurant && line.product_type === 'prepared' && !line.skip_kds) {
      return { cost: 0, committed: false };
    }
    // 3b. QUI-999: a `production` line never deducts its own stock here; its
    //     production order (QUI-995) is what moves it.
    if (!lineConsumesOwnStock(line) && !line.production_completed) {
      return { cost: 0, committed: false };
    }

    const qty = line.quantity;
    if (!qty || qty <= 0) {
      return { cost: 0, committed: false };
    }

    // 4. Atomic idempotency CLAIM — the single mutation that serializes this
    //    line's deduction against a concurrent double-submit (double-click /
    //    network retry). The read-check above (step 2) is only a cheap
    //    fast-path: under READ COMMITTED two concurrent tx both read
    //    inventory_committed=false and would both deduct. This conditional
    //    UPDATE is the source of truth — the winner flips the flag (count=1),
    //    the loser blocks on the row-lock, re-evaluates the WHERE (now
    //    inventory_committed=true) and gets count=0 → skips WITHOUT releasing
    //    the reservation or deducting. When a tx is present (order-flow finish /
    //    POS), the claim lives inside the finish $transaction, so a later throw
    //    (INV_STOCK_002 / serials) rolls the claim back. When absent (dispatch,
    //    non-blocking, no serials) the conditional UPDATE serializes on its own
    //    and there is no post-claim throw to undo. Lines with no order_item_id
    //    (pure standalone remisión) keep their listener-side idempotency guard.
    if (line.order_item_id != null && !line.skip_claim && !line.is_remainder) {
      const claimed = await db.order_items.updateMany({
        where: { id: line.order_item_id, inventory_committed: false },
        data: {
          inventory_committed: true,
          inventory_committed_at: new Date(),
        },
      });
      if (claimed.count === 0) {
        return { cost: 0, committed: false };
      }
    }

    // Preview EVERY active reservation for this order/SO reference — same
    // (product, variant, ref) identity, which two sibling order lines for the
    // same product/variant SHARE (reservations are not keyed by order_item_id).
    // Read WITHOUT store scope (mirrors order-flow) so a cross-store
    // reservation is still found; tx (request context) already carries the
    // right scope.
    //
    // QUI-559: a line may hold more than one reservation when its quantity was
    // reserved across several locations. Reading only the first one made the
    // commit believe the line lived in a single location and refuse the sale.
    //
    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md):
    // this is a READ-ONLY preview of which locations THIS line's own
    // `qty` would touch, oldest-reservation-first — mirroring exactly the
    // ordering `StockLevelManager.releaseReservationQuantity` uses below — so
    // the allocator step below still prefers the right warehouses. The actual
    // release/consume of reservation rows is bounded to `qty` units (never
    // "every reservation for this identity"), so a sibling line reserving the
    // same product/variant keeps its own reservation active.
    const reservationReader: any = tx ?? this.prisma.withoutScope();
    const reservations = await reservationReader.stock_reservations.findMany({
      where: {
        product_id: line.product_id,
        product_variant_id: variant ?? null,
        reserved_for_type: reservationRefType,
        reserved_for_id: reservationRefId,
        status: 'active',
      },
      select: { location_id: true, quantity: true },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });

    const reservedLocationIds: number[] = [];
    {
      const seen = new Set<number>();
      let remainingPreview = qty;
      for (const r of reservations) {
        if (remainingPreview <= 0) break;
        const take = Math.min(r.quantity, remainingPreview);
        if (take <= 0) continue;
        if (!seen.has(r.location_id)) {
          seen.add(r.location_id);
          reservedLocationIds.push(r.location_id);
        }
        remainingPreview -= take;
      }
    }

    // Release/consume ONLY this line's own quantity of the reservation
    // (bounded, oldest-first) so a sibling line's reservation for the same
    // product/variant is left untouched. `decrementOnHand:false` — the
    // per-slice `updateStock` loop below is the single place that decrements
    // `quantity_on_hand` (costing/movements/valuation source of truth).
    await this.stockLevelManager.releaseReservationQuantity(
      reservationRefType,
      reservationRefId,
      line.product_id,
      variant ?? null,
      qty,
      'consumed',
      tx,
      { decrementOnHand: false },
    );

    // Locations the caller is already committed to, honoured before any other:
    // the released reservations, then the line's own dispatch location.
    const preferredLocationIds = [
      ...reservedLocationIds,
      ...(line.location_id_override != null
        ? [line.location_id_override]
        : []),
    ];

    // Spread the line across the store's sellable locations. Blocking is now
    // driven by the TOTAL sellable availability, never by how that total
    // happens to be distributed between warehouses.
    // "Bodega de la caja": an order sale (not a dispatch-note delivery, whose
    // physical origin is the dispatch location) inherits the order's sale
    // location restriction, so the commit never spills into another warehouse.
    const allocation = await this.allocator.allocateForLine(
      storeId,
      line.product_id,
      variant,
      qty,
      preferredLocationIds,
      tx,
      reservationRefType === 'order' && opts.movementType === 'sale'
        ? { orderId: reservationRefId }
        : {},
    );

    let slices: StockAllocationSlice[] = allocation.slices;

    if (allocation.shortfall > 0) {
      if (opts.blockOnInsufficient) {
        const displayName = line.product_name ?? `producto ${line.product_id}`;
        throw new VendixHttpException(
          ErrorCodes.INV_STOCK_002,
          `No se puede entregar: stock insuficiente para ${displayName} (disponible ${allocation.available}, requerido ${qty})`,
          {
            product_id: line.product_id,
            product_variant_id: variant ?? null,
            product_name: line.product_name ?? null,
            requested: qty,
            available: allocation.available,
            location_id: slices[0]?.location_id ?? null,
            order_reference: reservationRefId,
          },
        );
      }
      // Dispatch delivery: goods already left physically — deduct the
      // remainder from the intended location (floor 0, or below it when
      // the store allows overselling) and raise an alert
      // instead of blocking.
      const candidateLocationId =
        line.location_id_override ??
        reservedLocationIds[0] ??
        slices[0]?.location_id ??
        allocation.restricted_location_ids?.[0] ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          line.product_id,
          variant,
          tx,
        ));
      // "Bodega de la caja": an accepted oversell never lands outside the
      // register's warehouse, even when an older reservation sits elsewhere.
      const restricted = allocation.restricted_location_ids;
      const fallbackLocationId =
        restricted && !restricted.includes(candidateLocationId)
          ? restricted[0]
          : candidateLocationId;
      this.logger.warn(
        `[commit] Stock insuficiente al entregar (no bloqueante) — product ${line.product_id}` +
          `${variant ? ` variant ${variant}` : ''} disponible ${allocation.available} requerido ${qty} ` +
          `loc ${fallbackLocationId} ref ${reservationRefId}; ` +
          `${opts.allowNegativeOnShortfall ? 'sobreventa activa: el saldo queda en negativo' : 'se deduce con piso 0'}.`,
      );
      opts.onShortfall?.({
        product_id: line.product_id,
        product_variant_id: variant ?? null,
        product_name: line.product_name ?? `producto ${line.product_id}`,
        requested: qty,
        available: allocation.available,
      });
      slices = this.allocator.absorbShortfall(allocation, fallbackLocationId);
    }

    if (opts.consumeSerials) {
      await this.consumeSerialsForLine(
        line.product_id,
        variant,
        qty,
        line.order_item_id ?? null,
        slices,
        line.posSelection,
        tx,
        opts.onSerialsSold,
      );
    }

    // One `updateStock` per slice: the primitive (and therefore costing,
    // movement rows and denormalized sync) is untouched — only the number of
    // calls changes with the number of locations the line draws from.
    let cost = 0;
    for (const slice of slices) {
      const stockUpdate = await this.stockLevelManager.updateStock(
        {
          product_id: line.product_id,
          variant_id: variant,
          location_id: slice.location_id,
          quantity_change: -slice.quantity,
          movement_type: opts.movementType,
          validate_availability: opts.blockOnInsufficient,
          reason: opts.reason,
          user_id: opts.userId ?? RequestContextService.getUserId() ?? undefined,
          order_item_id: line.order_item_id ?? undefined,
          create_movement: true,
          afterCommit: opts.afterCommit,
          allow_negative: opts.allowNegativeOnShortfall,
        },
        tx,
      );
      cost += Number(stockUpdate.cost_snapshot?.total_cost || 0);
    }

    // inventory_committed was already set by the atomic claim above; no final
    // write needed here.
    return {
      cost,
      committed: true,
    };
  }

  // ─── SERIALS ────────────────────────────────────────────────

  /**
   * Consume the serials for ONE delivery line of a serialized product,
   * replicating the (superset) POS logic: manual POS selection (serial_ids +
   * free-text serial_numbers) takes precedence, otherwise FIFO auto-selection
   * from the sellable pool at the location. No-op for non-serialized products.
   *
   * Runs BEFORE the stock deduction so an insufficient-serials condition throws
   * `SERIAL_REQUIRED_001` before any stock moves.
   */
  private async consumeSerialsForLine(
    product_id: number,
    variant_id: number | undefined,
    quantity: number,
    order_item_id: number | null,
    slices: StockAllocationSlice[],
    posSelection: PosSelection | undefined,
    tx?: Prisma.TransactionClient,
    onSold?: CommitOpts['onSerialsSold'],
  ): Promise<void> {
    if (!(await this.serialEnforcement.isSerialized(product_id, tx))) {
      return;
    }

    const primaryLocationId = slices[0]?.location_id;
    let serialIds: number[] = [];
    const hasManual =
      (posSelection?.serial_ids?.length ?? 0) > 0 ||
      (posSelection?.serial_numbers?.length ?? 0) > 0;

    if (hasManual) {
      // Manual selection identifies the exact serials for the WHOLE line, so
      // it is resolved once — the operator's choice already carries its own
      // location. Free-text creation lands on the primary slice.
      const fromFreeText =
        await this.serialEnforcement.resolveOrCreateFromFreeText(
          product_id,
          primaryLocationId,
          posSelection?.serial_numbers ?? [],
          tx,
          variant_id,
        );
      serialIds = Array.from(
        new Set([...(posSelection?.serial_ids ?? []), ...fromFreeText]),
      );
      await this.serialEnforcement.requireConfirmedSerials(
        product_id,
        quantity,
        serialIds,
        tx,
      );
    } else {
      // Auto FIFO: draw from each slice's own pool, so a serialized line whose
      // stock is split across locations consumes the serials that actually sit
      // in each of them (QUI-559) instead of demanding all of them from one.
      const picked: number[] = [];
      let availableTotal = 0;
      for (const slice of slices) {
        const available = await this.serialNumbers.listAvailable(
          product_id,
          slice.location_id,
          variant_id,
          tx,
        );
        availableTotal += available.length;
        picked.push(
          ...available.slice(0, slice.quantity).map((s: any) => s.id),
        );
      }
      if (picked.length < quantity) {
        throw new VendixHttpException(
          ErrorCodes.SERIAL_REQUIRED_001,
          `No hay suficientes seriales disponibles (${availableTotal}/${quantity}) para el producto serializado`,
          {
            product_id,
            product_variant_id: variant_id ?? null,
            location_id: primaryLocationId ?? null,
            requested_qty: quantity,
            available_serials: availableTotal,
          },
        );
      }
      serialIds = picked.slice(0, quantity);
    }

    const soldSerialNumbers: string[] = [];
    for (const serial_id of serialIds) {
      const sold = await this.serialNumbers.transition(serial_id, 'sold', tx);
      if (order_item_id != null) {
        await this.serialNumbers.linkToDocument(
          serial_id,
          'order_item',
          order_item_id,
          tx,
        );
      }
      if (sold?.serial_number) soldSerialNumbers.push(sold.serial_number);
    }

    onSold?.(serialIds.map((id, index) => ({ id, serial_number: soldSerialNumbers[index] ?? '' })));

    // Immutable snapshot (CSV of serial_number strings) on the line.
    if (order_item_id != null) {
      const writeDb: any = tx ?? this.prisma;
      await writeDb.order_items.updateMany({
        where: { id: order_item_id },
        data: { serial_numbers_snapshot: soldSerialNumbers.join(', ') },
      });
    }
  }

  // ─── MATCHERS (claim-once by product/variant) ───────────────

  /**
   * Build a claim-once matcher over the raw POS DTO lines. Each posItem is
   * consumed at most once so duplicate product lines map deterministically
   * (identical semantics to PaymentsService.findPosSelectionForItem).
   */
  private buildPosMatcher(
    posSelection: any,
  ): (orderItem: any) => PosSelection | undefined {
    const posItems: any[] = Array.isArray(posSelection) ? posSelection : [];
    const claimed = new Set<number>();
    return (orderItem: any): PosSelection | undefined => {
      if (!posItems.length) return undefined;
      for (let i = 0; i < posItems.length; i++) {
        if (claimed.has(i)) continue;
        const dto = posItems[i];
        const sameProduct = dto.product_id === orderItem.product_id;
        const sameVariant =
          (dto.product_variant_id ?? null) ===
          (orderItem.product_variant_id ?? null);
        if (sameProduct && sameVariant) {
          claimed.add(i);
          return {
            serial_ids: dto.serial_ids,
            serial_numbers: dto.serial_numbers,
          };
        }
      }
      return undefined;
    };
  }

  /**
   * Build a claim-once matcher over an order's order_items, keyed by
   * product/variant, so each dispatch line maps to at most one order line.
   * The line's own link wins: with the same product on two order lines, matching
   * by product flags the other one, which then never leaves inventory.
   */
  private buildOrderItemMatcher(
    orderItems: any[],
  ): (dispatchItem: any) => any | undefined {
    const claimed = new Set<number>();
    return (dispatchItem: any): any | undefined => {
      const linked =
        dispatchItem.sales_order_item_id == null
          ? -1
          : orderItems.findIndex((oi) => oi.id === dispatchItem.sales_order_item_id);
      if (linked >= 0) {
        // Same line split in several lots: only the first one claims it.
        if (claimed.has(linked)) return undefined;
        claimed.add(linked);
        return orderItems[linked];
      }
      for (let i = 0; i < orderItems.length; i++) {
        if (claimed.has(i)) continue;
        const oi = orderItems[i];
        const sameProduct = oi.product_id === dispatchItem.product_id;
        const sameVariant =
          (oi.product_variant_id ?? null) ===
          (dispatchItem.product_variant_id ?? null);
        if (sameProduct && sameVariant) {
          claimed.add(i);
          return oi;
        }
      }
      return undefined;
    };
  }
}
