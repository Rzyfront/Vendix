import { isCounterSale } from '../shared/sale-lane.util';
import { RETURNED_DISCOUNT_EDIT_MESSAGE } from '../shared/refund-cancelled-lines.util';
import { assertSaleNatureProducts } from '../../products/services/product-usage-nature.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { requestProductionSaleSync } from '../../production/production-sale-sync';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes, findErrorCodeEntry } from '@common/errors';
import { AuditService, AuditResource } from '@common/audit/audit.service';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import {
  OrderFlowService,
  OrderItemCancelEffects,
} from '../order-flow/order-flow.service';
import { OrdersService, PlannedOrderLine } from '../orders.service';
import { OrderSseService } from '../services/order-sse.service';
import { OrderHistoryService } from '../order-history/order-history.service';
import { assertNoActiveFinancialSplit } from '../shared/financial-split-policy';
import { assertVariantRequiredForPrepared } from '../utils/variant-required.validator';
import {
  FullTaxRow,
  resolveCatalogLine,
  resolveCatalogUnitPrice,
  resolveFullTaxRowsByProductId,
} from '../utils/catalog-line-pricing.util';
import { createHash } from 'crypto';
import {
  roundMoney2,
  resolveLineUnits,
  resolveOrderLineTaxTotal,
} from '../../taxes/utils/final-price.util';
import {
  impliedRateOfRowlessLine,
  persistedLineTax,
  rateOfTaxRow,
  repriceLineForQuantity,
  retaxedTaxAmountItem,
} from '../utils/line-quantity-reprice.util';
import { requestAutoDelivery } from '../../kitchen-fire/auto-delivery.util';
import { correctPaperLineInTx, requestKitchenPrint } from '../../kitchen-fire/kitchen-auto-fire.util';
import { loadKitchenPaper } from '../../kitchen-fire/kitchen-paper.util';
import {
  KitchenDetailChanges,
  KitchenLineDetailChange,
  queueDetailCorrectionsInTx,
  visibleNote,
  writeItemNoteInTx,
} from '../../kitchen-fire/kitchen-detail-correction.util';
import { KitchenFireService } from '../../kitchen-fire/kitchen-fire.service';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
} from '../../kitchen-fire/partial-disposition.util';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import {
  StockValidatorService,
  StockDemandLine,
  InsufficientStockItem,
} from '../../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';
import { PromotionEngineService } from '../../promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../../coupons/coupons.service';
import {
  PriceResolverService,
  servicePricingFieldsOf,
} from '../../products/services/price-resolver.service';
import { linePackStockUnits } from '../../products/services/packaging.util';
import { resolveTierSnapshotsForItems } from '../../products/services/tier-snapshot.util';
import { TaxFiscalType } from '../../taxes/dto';
import { OrderItemChangesDto } from './dto/order-item-changes.dto';
import {
  OrderActionSnapshot,
  canReopenEmptiedOrder,
  isCreditSaleWithAbono,
  isEmptiedReopen,
} from '../order-flow/order-action-policy.util';
import {
  OrderLink,
  continuationDeliveryType,
  continuesInNewOrder,
  findOrderLinks,
} from '../shared/emptied-order.util';
import { findReopenInvoiceBlock } from '../utils/invoice-lock.util';
import { hasUndeliveredDispatchNote } from '../utils/undelivered-dispatch-note.util';
import { hasOpenServiceSession } from '../utils/open-service-session.util';
import { resolveLineDestinations } from '../utils/line-destination.loader';
import { ResolvedLineDestination } from '../utils/resolve-line-destination.util';
import { couponDiscountByLine } from '../../coupons/coupon-line-discount.util';
import { claimLoyaltyRewardInTx } from '../../loyalty/rewards/loyalty-reward-claim.util';
import { promotionDiscountByLine } from '../../promotions/promotion-line-discount.util';
import { isAwaitedTablePayment } from '../../payment-validation/awaited-transfer.util';
import { resolveGrossPromotionByLine } from '../../taxes/utils/order-discount-tax.util';

type Client = Prisma.TransactionClient | StorePrismaService;

export type ItemChangeKitchenStatus =
  | 'none'
  | 'pending'
  | 'in_preparation'
  | 'ready'
  | 'delivered'
  // QUI-761: the kitchen row expired at the business-day close (terminal,
  // off the board, never delivered). Not "never fired" and not live.
  | 'expired';
export type ItemChangeKitchenEffect = 'none' | 'fire' | 'cancel_ticket_item';
export type ItemChangeStockEffect =
  | 'none'
  | 'reserve'
  | 'release'
  | 'ingredients_reused'
  | 'ingredients_wasted'
  | 'ingredients_consumed';

export interface ItemChangesTotals {
  subtotal: number;
  discount: number;
  tax: number;
  tip: number;
  shipping: number;
  grand_total: number;
}

export interface ItemChangesPreviewLine {
  key: string;
  order_item_id: number | null;
  product_name: string;
  variant_label: string | null;
  action: 'add' | 'increase' | 'decrease' | 'remove' | 'reprice';
  quantity_before: number | null;
  quantity_after: number;
  kitchen_status: ItemChangeKitchenStatus;
  kitchen_ticket_number: number | null;
  kitchen_effect: ItemChangeKitchenEffect;
  stock_effect: ItemChangeStockEffect;
  requires_cancellation_type: boolean;
  blocked: boolean;
  blocked_reason: string | null;
  messages: string[];
}

/**
 * Resultado de cocina de `apply`. `stock_warnings` comparte shape con la
 * respuesta de POST /store/kitchen-fire (`InsufficientStockItem[]`).
 */
export interface ItemChangesKitchenResult {
  kitchen_ticket_ids: number[];
  /** QUI-1507 — hojas de corrección que imprime la pantalla que guardó. */
  correction_document_ids?: string[];
  stock_warnings: InsufficientStockItem[];
}

export interface ItemChangesPreview {
  order_id: number;
  version: string;
  can_apply: boolean;
  lines: ItemChangesPreviewLine[];
  totals: { before: ItemChangesTotals; after: ItemChangesTotals };
  warnings: string[];
}

/** Operaciones resueltas que `apply` ejecuta (derivadas del mismo plan). */
interface PlannedRemove {
  order_item_id: number;
  cancellation_type?: 'after_fire_waste' | 'after_fire_reused';
}
interface PlannedUpdate {
  line: any;
  new_quantity: number;
  new_total_price: number;
  new_discount: number | null;
  new_stock_units: number | null;
  new_tax_rows: Array<{ id: number; tax_amount: number }>;
  /** `tax_amount_item` re-tasado (null = la línea no lo usa; no se escribe). */
  new_tax_amount_item: number | null;
  /** Impuesto TOTAL resultante de la línea (filas, o `tax_amount_item` × unidades). */
  new_tax_total: number;
  reserve_delta_units: number; // >0 reservar, <0 liberar, 0 nada
  /** Combo que baja de cantidad: unidades antes y después (en stock real). */
  release_combo_units?: { before: number; after: number };
  /** Cambio de tarifa (misma cantidad): precio y snapshot de tarifa nuevos. */
  retier?: PlannedRetier;
}
interface PlannedRetier {
  /** La línea con el precio y la tarifa nuevos, para cotizar y redistribuir. */
  line: any;
  unit_price: number;
  final_unit_price: number;
  catalog_unit_price: number;
  tier_id: number | null;
  tier_name: string | null;
}
/** Línea NO tocada por el usuario cuyo descuento/impuesto cambia al re-cotizar. */
interface PlannedReprice {
  line: any;
  new_discount: number;
  new_tax_rows: Array<{ id: number; tax_amount: number }>;
  new_tax_amount_item: number | null;
}
interface PlannedAdd {
  index: number;
  product: any;
  variant: any | null;
  quantity: number;
  notes: string | null;
  is_takeaway: boolean;
  resolution: ReturnType<typeof resolveCatalogLine>;
  rows: FullTaxRow[];
  fire: boolean;
  reserve: boolean;
  /** QUI-999: matrix decision for the new line (null = none, legacy behavior). */
  destination: ResolvedLineDestination | null;
  /** Descuento de BASE que recibe la línea nueva (solo al redistribuir). */
  discount: number;
  /** Plan fiscal (impuesto ya sobre base descontada) con el que se persiste. */
  planned: PlannedOrderLine;
}

type EmptiedMode = 'same_order' | 'new_order';

interface ItemChangesPlan {
  preview: ItemChangesPreview;
  order: any;
  /** QUI-1311 — orden sin ítems activos: `same_order` la vuelve a abrir (nunca
   * tuvo dinero); `new_order` sigue en una orden nueva y no toca esta. */
  emptied: EmptiedMode | null;
  removes: PlannedRemove[];
  updates: PlannedUpdate[];
  reprices: PlannedReprice[];
  adds: PlannedAdd[];
  /** QUI-1512 — notas y «Para llevar» que cambian de verdad. */
  details: KitchenDetailChanges;
  /** Solo cambian esos datos: precios, totales y promociones quedan intactos. */
  detailsOnly: boolean;
  /** Nota guardada de cada línea, con la reserva que pueda llevar. */
  storedNotes: Map<number, string | null>;
  /** Ticket de cocina vivo de cada línea. */
  ticketsByLine: Map<number, number[]>;
  discountOverride?: number;
  /**
   * Snapshot re-cotizado de `order_promotions` (solo si hubo redistribución o
   * pérdida de cupón): `apply` reconcilia las filas con él.
   */
  promotionSync: Array<{ promotion_id: number; discount_amount: number }> | null;
  /** `coupon_uses.discount_applied` de ESTA orden cuando el descuento del cupón cambió. */
  couponUseSync: { id: number; discount_applied: number } | null;
  /** QUI-1492 — lo que descuenta ahora el premio de fidelidad de ESTA orden. */
  rewardClaim: { coupon_id: number; discount_gross: number } | null;
  /** Bloqueo a nivel plan (p.ej. falló la re-cotización de promociones). */
  planBlock: VendixHttpException | null;
  blockedCodes: Map<string, string>; // line key -> error code
  allowOversell: boolean;
}

const EDITABLE_ORDER_STATES = ['draft', 'created'];

@Injectable()
export class OrderItemChangesService {
  private readonly logger = new Logger(OrderItemChangesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlowService: OrderFlowService,
    private readonly ordersService: OrdersService,
    private readonly kitchenFireService: KitchenFireService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly stockValidator: StockValidatorService,
    private readonly sellableStockAllocator: SellableStockAllocator,
    private readonly orderSse: OrderSseService,
    private readonly auditService: AuditService,
    private readonly promotionEngine: PromotionEngineService,
    private readonly couponsService: CouponsService,
    private readonly priceResolver: PriceResolverService,
    private readonly eventEmitter?: EventEmitter2,
    // Historial de auditoría inmutable. `@Optional()` para no romper las
    // specs que construyen el servicio con la lista corta de argumentos.
    @Optional() private readonly orderHistoryService?: OrderHistoryService,
  ) {}

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Calcula las consecuencias del change-set sin escribir nada. */
  async preview(
    orderId: number,
    dto: OrderItemChangesDto,
  ): Promise<ItemChangesPreview> {
    const plan = await this.buildPlan(this.prisma, orderId, dto);
    return plan.preview;
  }

  /** Aplica el change-set en UNA transacción; efectos externos post-commit. */
  async apply(requestedOrderId: number, dto: OrderItemChangesDto) {
    this.validateChangeSet(dto);
    const { storeId, userId } = this.requireContext();
    const removes = dto.remove ?? [];
    if (!dto.expected_version) {
      throw this.invalid('expected_version es obligatorio para aplicar los cambios');
    }
    const reason = (dto.reason ?? '').trim();
    if (removes.length > 0 && reason.length < 3) {
      throw this.invalid(
        'Debes indicar un motivo (mínimo 3 caracteres) para quitar productos',
      );
    }

    const txResult = await this.prisma.$transaction(
      async (tx) => {
        // Bloquea la orden (y aplica unsplit/estado/pagos) ANTES de releer.
        try {
          await this.orderFlowService.assertOrderItemsCancellableInTx(
            tx,
            requestedOrderId,
            storeId,
          );
        } catch (err) {
          if (
            !(err instanceof VendixHttpException) ||
            err.errorCode !== ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE.code
          ) {
            throw err;
          }
          // QUI-1311 — la orden ya quedó bloqueada: si no tiene ítems activos,
          // `buildPlan` decide con sus reglas propias.
          if (!(await this.isEmptiedInTx(tx, requestedOrderId, storeId))) {
            const d = (err.getResponse() as any)?.details ?? {};
            throw new VendixHttpException(
              ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
              this.editBlockMessage(d.reason, d.state ?? ''),
            );
          }
        }
        // QUI-1311 — doble clic o reintento: la orden anterior está bloqueada, así
        // que el segundo guardado ve la orden que creó el primero y no crea otra.
        const continued = (await findOrderLinks(tx, requestedOrderId)).continues_in;
        if (continued) return { continued };

        let orderId = requestedOrderId;
        let plan = await this.buildPlan(tx, orderId, dto, {
          tx,
          expectedVersion: dto.expected_version,
        });
        if (!plan.preview.can_apply) {
          throw this.firstBlock(plan);
        }
        let newOrder: OrderLink | null = null;
        if (plan.emptied === 'new_order') {
          newOrder = await this.orderFlowService.createContinuationOrderInTx(tx, orderId);
          orderId = newOrder.id;
          plan = await this.buildPlan(tx, orderId, dto, { tx });
          if (!plan.preview.can_apply) {
            throw this.firstBlock(plan);
          }
        }
        // Historial de auditoría: foto tomada con la orden ya bloqueada.
        const auditBefore = await this.orderHistoryService?.snapshot(tx, orderId);
        const order = { ...plan.order, id: orderId };
        if (plan.emptied === 'same_order') {
          await this.orderFlowService.reopenEmptiedOrderInTx(tx, orderId);
        }

        // QUI-1492 — si el cambio descuenta un premio, queda apartado para esta orden
        // antes de tocar el inventario; si ya lo estaba, solo cambia su valor.
        if (plan.rewardClaim) {
          await claimLoyaltyRewardInTx(tx, {
            ...plan.rewardClaim,
            order_id: orderId,
            user_id: userId,
            settled: false,
          });
        }

        const reserveWarnings: InsufficientStockItem[] = [];
        // --- Quitar: soft-cancel reutilizando el núcleo de OrderFlow -------
        const cancelEffects: OrderItemCancelEffects[] = [];
        if (plan.removes.length > 0) {
          await this.orderFlowService.assertMayCancelReopenedDelivery?.(
            tx,
            requestedOrderId,
            plan.removes.map((r) => r.order_item_id),
          );
        }
        for (const r of plan.removes) {
          cancelEffects.push(
            await this.orderFlowService.cancelOrderItemInTx(tx, {
              order,
              orderItemId: r.order_item_id,
              reason,
              cancellationType: r.cancellation_type,
              skipTotalsRecalc: true,
            }),
          );
        }

        // QUI-1507 — bajar algo que ya salió en la comanda física: lo que dice el
        // papel se lee antes de cambiar la cantidad.
        const lowered = plan.updates.filter((u) => u.new_quantity < u.line.quantity);
        const paper =
          lowered.length > 0 && storeIsRestaurant(plan.order.stores?.industries)
            ? await loadKitchenPaper(tx, storeId, orderId)
            : null;

        // --- Cambiar cantidad: update in place (mismo id) -------------------
        for (const u of plan.updates) {
          // QUI-1365 — un combo aparta los productos que incluye: bajar su
          // cantidad los devuelve con la misma regla que cancelar unidades.
          if (u.release_combo_units) {
            await this.orderFlowService.releaseComboLineReservationsInTx(tx, {
              storeId,
              orderId,
              orderItemId: u.line.id,
              comboProductId: u.line.product_id,
              unitsBefore: u.release_combo_units.before,
              unitsAfter: u.release_combo_units.after,
            });
          }
          await tx.order_items.update({
            where: { id: u.line.id },
            data: {
              quantity: u.new_quantity,
              total_price: new Prisma.Decimal(u.new_total_price),
              ...(u.new_discount != null
                ? { discount_amount: new Prisma.Decimal(u.new_discount) }
                : {}),
              ...(u.new_tax_amount_item != null
                ? { tax_amount_item: new Prisma.Decimal(u.new_tax_amount_item) }
                : {}),
              ...(u.new_stock_units != null
                ? { stock_units_consumed: u.new_stock_units }
                : {}),
              ...(u.retier
                ? {
                    unit_price: new Prisma.Decimal(u.retier.unit_price),
                    final_unit_price: new Prisma.Decimal(u.retier.final_unit_price),
                    catalog_unit_price: new Prisma.Decimal(u.retier.catalog_unit_price),
                    catalog_final_price: new Prisma.Decimal(u.retier.final_unit_price),
                    applied_price_tier_id: u.retier.tier_id,
                    applied_price_tier_name_snapshot: u.retier.tier_name,
                  }
                : {}),
              updated_at: new Date(),
            },
          });
          for (const t of u.new_tax_rows) {
            await tx.order_item_taxes.update({
              where: { id: t.id },
              data: { tax_amount: new Prisma.Decimal(t.tax_amount) },
            });
          }
          if (u.reserve_delta_units < 0) {
            await this.stockLevelManager.releaseReservationQuantity(
              'order',
              orderId,
              u.line.product_id,
              u.line.product_variant_id ?? undefined,
              Math.abs(u.reserve_delta_units),
              'cancelled',
              tx,
            );
          }
        }

        const paperCorrections: Array<{ document_id: string; central: boolean }> = [];
        for (const u of lowered) {
          const correction = await correctPaperLineInTx(tx, {
            store_id: storeId,
            order_id: orderId,
            paper,
            order_item_id: u.line.id,
            keep: u.new_quantity,
            requested_by: userId,
          });
          if (correction) paperCorrections.push(correction);
        }

        // --- Nota y «Para llevar»: solo lo que dicen la orden y la comanda ---
        // Antes de enviar platos nuevos: su comanda nace con la nota al día.
        const { lines: detailLines, order_note: orderNote } = plan.details;
        for (const d of detailLines) {
          if (d.note) {
            await writeItemNoteInTx(tx, {
              order_id: orderId,
              order_item_id: d.order_item_id,
              current: plan.storedNotes.get(d.order_item_id) ?? null,
              note: d.note.after,
            });
          }
          if (d.takeaway) {
            await tx.order_items.updateMany({
              where: { id: d.order_item_id, order_id: orderId },
              data: { is_takeaway: d.takeaway.after, updated_at: new Date() },
            });
          }
        }
        if (orderNote || plan.detailsOnly) {
          await tx.orders.update({
            where: { id: orderId },
            data: { ...(orderNote && { notes: orderNote.after }), updated_at: new Date() },
          });
        }
        paperCorrections.push(
          ...(await queueDetailCorrectionsInTx(tx, {
            store_id: storeId,
            order_id: orderId,
            organization_id: RequestContextService.getContext()?.organization_id,
            changes: plan.details,
            history: this.orderHistoryService,
            requested_by: userId,
          })),
        );

        // --- Re-cotización: líneas NO tocadas cuyo descuento cambia ----------
        // Update en sitio (mismo id): SOLO discount_amount y el monto de sus
        // order_item_taxes. Nada más de la línea se escribe.
        for (const r of plan.reprices) {
          await tx.order_items.update({
            where: { id: r.line.id },
            data: {
              discount_amount: new Prisma.Decimal(r.new_discount),
              updated_at: new Date(),
              ...(r.new_tax_amount_item != null
                ? { tax_amount_item: new Prisma.Decimal(r.new_tax_amount_item) }
                : {}),
            },
          });
          for (const t of r.new_tax_rows) {
            await tx.order_item_taxes.update({
              where: { id: t.id },
              data: { tax_amount: new Prisma.Decimal(t.tax_amount) },
            });
          }
        }
        // `coupon_uses.discount_applied` de ESTA orden sigue al nuevo descuento
        // del cupón. NO se ajusta `promotions.usage_count` (el editor tampoco):
        // la promoción sigue contada una vez por esta orden.
        if (plan.couponUseSync) {
          await tx.coupon_uses.update({
            where: { id: plan.couponUseSync.id },
            data: { discount_applied: new Prisma.Decimal(plan.couponUseSync.discount_applied) },
          });
        }
        // order_promotions: se reconcilia con la re-cotización EN SITIO por
        // promotion_id. Una promoción que deja de aplicar NO se borra: su fila
        // queda en 0 para seguir en el alcance (`order_scope`) y poder volver a
        // aplicar en una edición posterior (p.ej. si se re-agrega el producto).
        if (plan.promotionSync) {
          const existing: Array<{ id: number; promotion_id: number }> =
            plan.order.order_promotions ?? [];
          const wanted = new Map(
            plan.promotionSync.map((p) => [p.promotion_id, p.discount_amount]),
          );
          const kept = new Set<number>();
          for (const e of existing) {
            kept.add(e.promotion_id);
            await tx.order_promotions.updateMany({
              where: { order_id: orderId, promotion_id: e.promotion_id },
              data: {
                discount_amount: new Prisma.Decimal(wanted.get(e.promotion_id) ?? 0),
              },
            });
          }
          const created = plan.promotionSync.filter((p) => !kept.has(p.promotion_id));
          if (created.length > 0) {
            await tx.order_promotions.createMany({
              data: created.map((p) => ({
                order_id: orderId,
                promotion_id: p.promotion_id,
                customer_id: plan.order.customer_id ?? null,
                discount_amount: new Prisma.Decimal(p.discount_amount),
              })),
            });
          }
        }

        // --- Stock: validar + reservar aumentos y líneas nuevas -------------
        const demands: StockDemandLine[] = [
          ...plan.updates
            .filter((u) => u.reserve_delta_units > 0)
            .map((u) => ({
              product_id: u.line.product_id,
              product_variant_id: u.line.product_variant_id,
              quantity: u.reserve_delta_units,
              product_name: u.line.product_name,
            })),
          ...plan.adds
            .filter((a) => a.reserve)
            .map((a) => ({
              product_id: a.product.id,
              product_variant_id: a.variant?.id ?? undefined,
              quantity: a.quantity,
              product_name: a.product.name,
            })),
        ];
        await this.stockValidator.assertLinesAvailable(demands, {
          tx,
          allowOversell: plan.allowOversell,
        });
        for (const u of plan.updates) {
          if (u.reserve_delta_units > 0) {
            await this.reserveUnits(
              {
                product_id: u.line.product_id,
                product_variant_id: u.line.product_variant_id ?? null,
                product_name: u.line.product_name,
              },
              u.reserve_delta_units,
              orderId,
              storeId,
              userId,
              tx,
              plan.allowOversell,
              reserveWarnings,
            );
          }
        }

        // --- Agregar: líneas nuevas con precio/tax de catálogo -------------
        const newItemIds: number[] = [];
        const fireIds: number[] = [];
        for (const a of plan.adds) {
          const { resolution: res } = a;
          const created = await tx.order_items.create({
            data: {
              order_id: orderId,
              product_id: a.product.id,
              product_variant_id: a.variant?.id ?? null,
              product_name: a.product.name,
              variant_sku: a.variant?.sku ?? null,
              variant_attributes: a.variant?.attributes
                ? JSON.stringify(a.variant.attributes)
                : null,
              quantity: a.quantity,
              unit_price: new Prisma.Decimal(res.unitBase),
              total_price: new Prisma.Decimal(res.totalPrice),
              tax_rate: new Prisma.Decimal(res.taxRate),
              tax_amount_item: new Prisma.Decimal(
                a.planned?.tax_amount_item ?? res.taxAmountItem,
              ),
              final_unit_price: new Prisma.Decimal(res.finalUnitPrice),
              catalog_unit_price: new Prisma.Decimal(res.catalogUnitPrice),
              catalog_final_price: new Prisma.Decimal(res.finalUnitPrice),
              price_unit_quantity:
                res.priceUnitQuantity > 1 ? res.priceUnitQuantity : null,
              item_type: a.product.product_type ?? 'physical',
              cost_price: null,
              is_price_overridden: false,
              inventory_consumed_at_fire: false,
              skip_kds: a.destination ? a.destination.skip_kds : false,
              ...(a.destination?.destination
                ? { fulfillment_destination: a.destination.destination }
                : {}),
              notes: a.notes,
              ...(a.is_takeaway && { is_takeaway: true }),
              updated_at: new Date(),
              ...(a.discount > 0
                ? { discount_amount: new Prisma.Decimal(a.discount) }
                : {}),
              ...(a.planned.taxes.length > 0
                ? {
                    order_item_taxes: this.ordersService.toOrderItemTaxesCreate(
                      a.planned,
                    ),
                  }
                : {}),
            },
            select: { id: true },
          });
          newItemIds.push(created.id);
          if (a.fire) fireIds.push(created.id);
          if (a.reserve) {
            await this.reserveUnits(
              {
                product_id: a.product.id,
                product_variant_id: a.variant?.id ?? null,
                product_name: a.product.name,
              },
              a.quantity,
              orderId,
              storeId,
              userId,
              tx,
              plan.allowOversell,
              reserveWarnings,
            );
          }
        }

        // --- Cocina: fire en la MISMA tx (patrón payments.service) ----------
        let fireResult: Awaited<
          ReturnType<KitchenFireService['fireOrderItemsInTx']>
        > | null = null;
        if (fireIds.length > 0) {
          const ctx = await this.kitchenFireService.prepareFireContext(
            orderId,
            fireIds,
            tx,
          );
          if (ctx && ctx.firedItemIds.length > 0) {
            fireResult = await this.kitchenFireService.fireOrderItemsInTx(
              tx,
              storeId,
              ctx,
            );
          }
        }
        // QUI-1278 — un producto agregado con entrega por KDS va a su estación
        // como «Por entregar», igual que un plato agregado va a cocina. Con
        // fire, ya viajó en él; sin fire se envía aquí. Sin inventario.
        let kdsDeliveryTicketIds: number[] = [];
        // QUI-1507 — en papel también cuentan las unidades de más de una línea.
        const raisedIds = plan.updates
          .filter((u) => u.new_quantity > u.line.quantity)
          .map((u) => u.line.id as number);
        if (!fireResult && newItemIds.length + raisedIds.length > 0) {
          kdsDeliveryTicketIds = (
            await this.kitchenFireService.sendDeliveryLinesInTx(tx, storeId, orderId, {
              orderItemIds: newItemIds,
              paper: { orderItemIds: [...newItemIds, ...raisedIds] },
            })
          ).createdTicketIds;
        }

        // --- Totales: UN recálculo desde las líneas activas -----------------
        if (!plan.detailsOnly) {
          const freshOrder = await this.orderFlowService.getOrder(orderId, tx);
          await this.orderFlowService.recalcOrderTotalsFromActiveLinesInTx(
            tx,
            freshOrder,
            orderId,
            plan.discountOverride != null
              ? { discountOverride: plan.discountOverride }
              : undefined,
          );
          // QUI-1488 — si la cuenta baja, lo que la mesa espera del banco debe seguir cabiendo.
          const { before, after } = plan.preview.totals;
          if (
            after.grand_total < before.grand_total &&
            (freshOrder?.payments ?? []).some(isAwaitedTablePayment)
          ) {
            await this.orderFlowService.assertAwaitedTransfersStillFitInTx(
              tx,
              orderId,
            );
          }
        }

        await this.orderHistoryService?.recordChanges(tx, {
          orderId,
          storeId,
          organizationId:
            RequestContextService.getContext()?.organization_id ?? null,
          before: auditBefore ?? null,
          origin: 'order_item_changes',
          actorUserId: userId,
          reason: reason || null,
        });

        const created =
          newOrder && plan.order.state === 'created'
            ? {
                store_id: storeId,
                order_id: orderId,
                order_number: newOrder.order_number,
                grand_total: plan.preview.totals.after.grand_total,
                currency: plan.order.currency,
                channel: plan.order.channel,
              }
            : null;
        // Como toda orden nueva; la cuenta de una mesa no lo anuncia al abrirse.
        if (created) await recordTriggerEvent(tx, 'order.created', created);

        return {
          orderId,
          newOrder,
          created,
          plan,
          cancelEffects,
          fireResult,
          newItemIds,
          reserveWarnings,
          kdsDeliveryTicketIds,
          paperCorrections,
        };
      },
      { timeout: 20_000, maxWait: 5_000 },
    );

    if (txResult.continued) {
      return {
        order: await this.ordersService.findOne(txResult.continued.id),
        already_continued: true as const,
      };
    }

    const {
      orderId,
      newOrder,
      created,
      plan,
      cancelEffects,
      fireResult,
      newItemIds,
      reserveWarnings,
      kdsDeliveryTicketIds,
      paperCorrections,
    } = txResult;

    // --- Post-commit: nada de esto revierte el cambio ya persistido ---------
    if (created) this.eventEmitter?.emit('order.created', created);
    if (newOrder) {
      // Los detalles abiertos de la anterior muestran el enlace, y el mapa de
      // mesas pasa a la orden nueva.
      this.orderSse.pushOrderEvent(storeId, requestedOrderId, 'order.items.updated', {
        order_number: newOrder.order_number,
      });
      await this.orderFlowService.announceTableOrder(orderId);
    }
    for (const effects of cancelEffects) {
      try {
        await this.orderFlowService.runOrderItemCancelEffectsAfterCommit(
          orderId,
          effects.orderItemId,
          storeId,
          effects,
        );
      } catch (err) {
        this.logger.error(
          `Post-commit cancel effects failed order=${orderId} item=${effects.orderItemId}: ${(err as Error).message}`,
        );
      }
    }
    if (paperCorrections.some((c) => c.central)) {
      requestKitchenPrint(this.eventEmitter, { store_id: storeId, order_id: orderId });
    }
    // Las pantallas de cocina abiertas muestran la nota y la marca nuevas. La nota de
    // la orden va en todos sus tickets; los recién enviados ya nacen con ella.
    const justSent = new Set<number>([...(fireResult?.ticketIds ?? []), ...kdsDeliveryTicketIds]);
    const withOrderNote = plan.details.order_note
      ? (await this.kitchenFireService.activeTicketIdsOfOrder(orderId)).filter(
          (id) => !justSent.has(id),
        )
      : [];
    for (const ticketId of new Set<number>([
      ...plan.details.lines.flatMap((d) => plan.ticketsByLine.get(d.order_item_id) ?? []),
      ...withOrderNote,
    ])) {
      await this.kitchenFireService.emitTicketUpdatedEvent(ticketId);
    }
    await this.kitchenFireService.emitDeliveryTicketsAfterCommit(
      storeId,
      kdsDeliveryTicketIds,
    );
    let kitchenTicketIds: number[] = [
      ...(fireResult?.ticketIds ?? []),
      ...kdsDeliveryTicketIds,
    ];
    if (fireResult) {
      try {
        const emitted = await this.kitchenFireService.emitKitchenFiredAfterCommit(
          storeId,
          undefined,
          fireResult,
          orderId,
        );
        if (emitted?.kitchen_ticket_ids?.length) {
          kitchenTicketIds = emitted.kitchen_ticket_ids;
        }
      } catch (err) {
        this.logger.error(
          `emitKitchenFiredAfterCommit failed order=${orderId}: ${(err as Error).message}`,
        );
      }
    }
    // QUI-1458 — en segundo plano, solo las líneas que se acaban de agregar.
    if (newItemIds.length > 0) {
      requestAutoDelivery(this.eventEmitter, {
        store_id: storeId,
        order_id: orderId,
        order_item_ids: newItemIds,
        trigger: 'added',
      });
    }
    const stockWarnings: InsufficientStockItem[] = [
      ...(fireResult?.stockWarnings ?? []),
      ...reserveWarnings,
    ];
    // QUI-995: added/removed production lines -> re-sync the linked production orders.
    await requestProductionSaleSync(this.eventEmitter as any, this.logger, {
      order_id: orderId,
    });
    // Regla única orden↔ítems: una línea nueva nace sin entregar, así que una
    // orden `delivered` nunca se queda "Entregada" con ella pendiente: vuelve a
    // `processing`. Hoy la edición solo se abre en draft/created (no-op), pero
    // la regla queda cableada si se amplían los estados editables. Best-effort.
    if (plan.adds.length > 0) {
      await this.orderFlowService.syncOrderDeliveryAfterItemChange(
        orderId,
        'reopen',
      );
    }
    this.orderSse.pushOrderEvent(storeId, orderId, 'order.items.updated', {
      order_number: plan.order.order_number,
      item_count:
        plan.removes.length +
        plan.updates.length +
        plan.adds.length +
        plan.details.lines.length,
      is_draft: plan.order.state === 'draft',
    });
    try {
      if (userId) {
        await this.auditService.logCustom(
          userId,
          'order.items.changed',
          AuditResource.ORDERS,
          {
            added_item_ids: newItemIds,
            updated_item_ids: plan.updates.map((u) => u.line.id),
            removed_item_ids: plan.removes.map((r) => r.order_item_id),
            detailed_item_ids: plan.details.lines.map((d) => d.order_item_id),
            reason: reason || undefined,
          },
          orderId,
        );
      }
    } catch (err) {
      this.logger.warn(`order.items.changed audit failed: ${(err as Error).message}`);
    }

    // Lo ya persistido no se revierte: si releer la orden falla, el frontend
    // recibe `order: null` + `reload_required` y la vuelve a pedir.
    let order: any = null;
    let reloadRequired = false;
    try {
      order = await this.ordersService.findOne(orderId);
    } catch (err) {
      reloadRequired = true;
      this.logger.error(
        `findOne post-commit failed order=${orderId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
    // `kitchen`: lo que el frontend necesita para imprimir la comanda
    // (`printAfterFire(kitchen_ticket_ids)`) y mostrar avisos de stock.
    // `stock_warnings` usa el MISMO shape que POST /store/kitchen-fire
    // (`InsufficientStockItem[]`): insumos del fire con sobre-uso permitido
    // MÁS la sobreventa absorbida al reservar unidades (kind:'product').
    const correctionIds = paperCorrections.filter((c) => !c.central).map((c) => c.document_id);
    const kitchen: ItemChangesKitchenResult = {
      kitchen_ticket_ids: kitchenTicketIds,
      ...(correctionIds.length > 0 && { correction_document_ids: correctionIds }),
      stock_warnings: stockWarnings,
    };
    return {
      order,
      summary: plan.preview,
      kitchen,
      ...(newOrder ? { new_order: newOrder } : {}),
      ...(reloadRequired ? { reload_required: true as const } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Plan (compartido por preview y apply)
  // ---------------------------------------------------------------------------

  async buildPlan(
    client: Client,
    orderId: number,
    dto: OrderItemChangesDto,
    opts: { tx?: Prisma.TransactionClient; expectedVersion?: string } = {},
  ): Promise<ItemChangesPlan> {
    this.validateChangeSet(dto);
    const { storeId } = this.requireContext();
    const db = client as any;

    let order = await db.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      include: {
        stores: {
          select: {
            id: true,
            name: true,
            store_code: true,
            organization_id: true,
            industries: true,
          },
        },
        payments: {
          include: {
            store_payment_method: {
              select: {
                system_payment_method: {
                  select: { type: true, processing_mode: true },
                },
              },
            },
          },
        },
        table_sessions: { select: { id: true }, take: 1 },
        order_promotions: { select: { id: true, promotion_id: true, discount_amount: true } },
        refunds: {
          where: { state: 'completed', order_discount_amount: { gt: 0 } },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);

    const updatedAtIso = order.updated_at
      ? new Date(order.updated_at).toISOString()
      : '';
    // La version completa es `${updated_at ISO}|${hash del resumen}`; acá solo
    // se compara la parte de `updated_at` (la orden cambió); el hash, al final.
    if (
      opts.expectedVersion !== undefined &&
      opts.expectedVersion.split('|')[0] !== updatedAtIso
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_STATE_001,
        'La orden cambió mientras editabas. Revisa los cambios.',
      );
    }
    // QUI-1311 — orden sin ítems activos: se planifica sobre la orden que
    // recibirá los productos, sin escribir nada todavía.
    const emptied = await this.resolveEmptiedMode(db, order);
    if (!emptied && !EDITABLE_ORDER_STATES.includes(order.state)) {
      throw new VendixHttpException(ErrorCodes.ORD_EDIT_NOT_ALLOWED_001);
    }
    assertNoActiveFinancialSplit(order);
    // QUI-1397 — al recalcular se volvería a cobrar lo que ya se perdonó.
    if (!emptied && order.refunds?.length) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_NOT_ALLOWED_001,
        RETURNED_DISCOUNT_EDIT_MESSAGE,
      );
    }
    if (emptied) await this.assertReopenable(db, order);
    if (emptied === 'new_order') {
      const openTable = await db.table_sessions.findFirst({
        where: { order_id: orderId, store_id: storeId, closed_at: null },
        select: { id: true },
      });
      order = this.asNewOrder(order, openTable);
    } else {
      await this.ordersService.assertTableOrderEditable(orderId, storeId);
      if (emptied) order = this.asReopened(order);
    }

    // Guarda de orden (crédito con abono / pagada / terminal). `apply` arma el
    // plan con la orden ya bloqueada, así que esta lectura ve todo abono previo.
    // QUI-1210: el saldo, las cuotas y la CxC de un crédito no siguen al total,
    // así que con un abono no se cambia ninguna línea (tampoco agregar o subir).
    const cancelBlock = this.orderFlowService.getOrderItemCancelBlock(order);
    const orderBlock = isCreditSaleWithAbono(order)
      ? {
          code: ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001,
          message:
            'No se pueden modificar los productos de una venta a crédito que ya tiene abonos: el saldo y las cuotas no se ajustarían',
        }
      : cancelBlock
        ? {
            code: cancelBlock.code,
            message: this.editBlockMessage(cancelBlock.reason, order.state),
          }
        : null;

    const lineRows: any[] = await db.order_items.findMany({
      where: { order_id: orderId },
      orderBy: { id: 'asc' },
      include: {
        products: {
          select: { id: true, name: true, product_type: true, track_inventory: true, is_combo: true },
        },
        product_variants: {
          select: { id: true, name: true, sku: true, track_inventory_override: true },
        },
        order_item_taxes: true,
        order_item_options: { select: { scope: true } },
        kitchen_ticket_items: {
          orderBy: { id: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            kitchen_ticket_id: true,
            kitchen_ticket: { select: { id: true, status: true, daily_number: true } },
          },
        },
      },
    });
    const activeLines = emptied ? [] : lineRows.filter((l) => l.cancelled_at == null);
    const lineById = new Map<number, any>(activeLines.map((l) => [l.id, l]));

    // "La orden reserva stock": estado created, mesa abierta, o al menos una
    // reserva activa referenciando esta orden (un draft sin mesa que ya
    // reservó debe liberar al bajar cantidad).
    let reservesStock =
      order.state === 'created' || (order.table_sessions?.length ?? 0) > 0;
    if (!reservesStock) {
      const activeReservations = await db.stock_reservations.count({
        where: {
          reserved_for_type: 'order',
          reserved_for_id: orderId,
          status: 'active',
        },
      });
      reservesStock = Number(activeReservations) > 0;
    }
    const restaurant = storeIsRestaurant(order.stores?.industries);

    const lines: ItemChangesPreviewLine[] = [];
    const blockedCodes = new Map<string, string>();
    const removes: PlannedRemove[] = [];
    const updates: PlannedUpdate[] = [];
    const adds: PlannedAdd[] = [];
    const awaitingChoice = new Set<string>();

    const markBlocked = (
      line: ItemChangesPreviewLine,
      reason: string,
      code: string = ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code,
    ) => {
      line.blocked = true;
      line.blocked_reason = reason;
      line.messages.push(reason);
      blockedCodes.set(line.key, code);
    };

    const liveKti = (l: any) => {
      const k = l.kitchen_ticket_items?.[0] ?? null;
      return k && k.status !== 'cancelled' ? k : null;
    };
    const kitchenStatusOf = (l: any): ItemChangeKitchenStatus => {
      const k = liveKti(l);
      if (
        k &&
        ['pending', 'in_preparation', 'ready', 'delivered', 'expired'].includes(k.status)
      ) {
        return k.status;
      }
      return l.delivered_at != null ? 'delivered' : 'none';
    };
    const isTracked = (l: any) =>
      l.product_id != null &&
      l.products &&
      l.products.product_type !== 'prepared' &&
      l.products.product_type !== 'service' &&
      this.stockValidator.resolveEffectiveTracking(
        l.products,
        l.product_variants ?? undefined,
      );
    // QUI-1365 — fuera de restaurantes un combo aparta los productos que incluye.
    const holdsComboStock = (l: any) =>
      !restaurant && l.product_id != null && l.products?.is_combo === true;
    const variantLabelOf = (l: any): string | null =>
      l.product_variants?.name ?? l.variant_sku ?? null;

    // ---- remove --------------------------------------------------------------
    for (const r of dto.remove ?? []) {
      const l = lineById.get(r.order_item_id);
      if (!l) {
        throw this.invalid(
          `La línea #${r.order_item_id} no existe en la orden o ya está cancelada`,
        );
      }
      const c = await this.orderFlowService.classifyOrderItemCancellation(
        client as any,
        { ...order, id: orderId },
        r.order_item_id,
        r.cancellation_type,
      );
      const kti = liveKti(l);
      const ticketNumber: number | null = kti?.kitchen_ticket?.daily_number ?? null;
      const line: ItemChangesPreviewLine = {
        key: `existing:${l.id}`,
        order_item_id: l.id,
        product_name: l.product_name,
        variant_label: variantLabelOf(l),
        action: 'remove',
        quantity_before: l.quantity,
        quantity_after: 0,
        kitchen_status: kitchenStatusOf(l),
        kitchen_ticket_number: ticketNumber,
        kitchen_effect: kti ? 'cancel_ticket_item' : 'none',
        stock_effect: 'none',
        requires_cancellation_type: c.requiresCancellationType,
        blocked: false,
        blocked_reason: null,
        messages: [],
      };
      if (kti) {
        line.messages.push(
          ticketNumber != null
            ? `Se cancelará la comanda #${ticketNumber} en cocina (queda en el histórico)`
            : 'Se cancelará la comanda en cocina (queda en el histórico)',
        );
      }
      if (c.blocked && c.blocked.phase === 'cancellation_type' && !r.cancellation_type) {
        awaitingChoice.add(line.key);
        line.messages.push(
          'Elige si los insumos se reutilizan o se registran como merma',
        );
      } else if (c.blocked) {
        markBlocked(line, c.blocked.message, c.blocked.code.code);
      } else {
        if (c.resolvedType === 'after_fire_reused') {
          line.stock_effect = 'ingredients_reused';
          line.messages.push('Los insumos se reutilizan');
        } else if (c.resolvedType === 'after_fire_waste' && c.preparedFired) {
          line.stock_effect = 'ingredients_wasted';
          line.messages.push('Los insumos se registran como merma');
        } else if (
          !c.wasFired &&
          reservesStock &&
          (isTracked(l) || holdsComboStock(l))
        ) {
          line.stock_effect = 'release';
          line.messages.push('Se liberará la reserva de stock');
        }
      }
      if (orderBlock && !line.blocked) {
        markBlocked(line, orderBlock.message, orderBlock.code.code);
      }
      removes.push({
        order_item_id: l.id,
        cancellation_type: r.cancellation_type,
      });
      lines.push(line);
    }

    // ---- update --------------------------------------------------------------
    for (const u of dto.update ?? []) {
      const l = lineById.get(u.order_item_id);
      if (!l) {
        throw this.invalid(
          `La línea #${u.order_item_id} no existe en la orden o ya está cancelada`,
        );
      }
      if (u.quantity === l.quantity) continue; // sin cambio real
      const increase = u.quantity > l.quantity;
      const kti = liveKti(l);
      const fired =
        l.inventory_consumed_at_fire === true ||
        (kti != null && kti.status !== 'delivered');
      const line: ItemChangesPreviewLine = {
        key: `existing:${l.id}`,
        order_item_id: l.id,
        product_name: l.product_name,
        variant_label: variantLabelOf(l),
        action: increase ? 'increase' : 'decrease',
        quantity_before: l.quantity,
        quantity_after: u.quantity,
        kitchen_status: kitchenStatusOf(l),
        kitchen_ticket_number: kti?.kitchen_ticket?.daily_number ?? null,
        kitchen_effect: 'none',
        stock_effect: 'none',
        requires_cancellation_type: false,
        blocked: false,
        blocked_reason: null,
        messages: [],
      };
      lines.push(line);
      const ratio = u.quantity / l.quantity;
      const tracked = isTracked(l) && reservesStock;
      const oldUnits = Number(l.stock_units_consumed ?? 0) || l.quantity;
      const newStockUnits =
        l.stock_units_consumed != null
          ? Math.max(1, Math.round(Number(l.stock_units_consumed) * ratio))
          : null;
      const newUnits = newStockUnits ?? u.quantity;
      const delta = tracked ? newUnits - oldUnits : 0;
      if (l.delivered_at != null) {
        markBlocked(line, 'Ya se entregó; no se puede cambiar la cantidad');
      } else if (l.weight != null && Number(l.weight) > 0) {
        markBlocked(
          line,
          'Es un producto por peso: quítalo y agrégalo de nuevo con el peso correcto',
        );
      } else if (l.order_item_options?.some((o: any) => o.scope === 'per_line')) {
        // Su valor está repartido entre las unidades de la línea: cambiar la
        // cantidad lo cobraría de más o de menos.
        markBlocked(
          line,
          'Tiene una adición cobrada por línea: quítalo y agrégalo de nuevo con la cantidad correcta',
        );
      } else if (fired && !increase) {
        markBlocked(
          line,
          'Ya está en cocina: no se puede reducir; quítalo completo y se cancelará su comanda',
        );
      } else if (fired && increase) {
        markBlocked(
          line,
          'Ya está en cocina: agrega las unidades extra como un plato nuevo',
        );
      } else if (orderBlock) {
        markBlocked(line, orderBlock.message, orderBlock.code.code);
      }
      const releasesCombo = !increase && reservesStock && holdsComboStock(l);
      if (delta !== 0 || releasesCombo) {
        line.stock_effect = delta > 0 ? 'reserve' : 'release';
        line.messages.push(
          delta > 0
            ? 'Se reservarán las unidades adicionales de stock'
            : 'Se liberará la reserva de stock sobrante',
        );
      }
      // Misma fórmula que la cancelación parcial de unidades (QUI-1333):
      // base = unit_price × unidades, descuento absoluto con clamp, impuesto
      // sobre la base neta y `tax_amount_item` re-tasado.
      const {
        newBase,
        newDiscount,
        newTaxRows,
        newTaxItem,
        newTaxTotal,
      } = repriceLineForQuantity(l, u.quantity, ratio);
      updates.push({
        line: l,
        new_quantity: u.quantity,
        new_total_price: newBase,
        new_discount: newDiscount,
        new_stock_units: newStockUnits,
        new_tax_rows: newTaxRows,
        // Misma convención del kernel del editor: impuesto de línea / líneas.
        new_tax_amount_item: newTaxItem,
        new_tax_total: newTaxTotal,
        reserve_delta_units: delta,
        ...(releasesCombo
          ? { release_combo_units: { before: oldUnits, after: newUnits } }
          : {}),
      });
    }

    // ---- retier: tarifa preferencial del cliente (misma cantidad) ------------
    // El precio lo resuelve el servidor con la misma regla del cobro POS; el
    // impuesto se re-tasa con las tarifas que la línea YA tiene (snapshot
    // fiscal de la orden), igual que un cambio de cantidad.
    const retierDtos = (dto.retier ?? []).filter((r) => {
      const l = lineById.get(r.order_item_id);
      if (!l) {
        throw this.invalid(
          `La línea #${r.order_item_id} no existe en la orden o ya está cancelada`,
        );
      }
      return (l.applied_price_tier_id ?? null) !== (r.price_tier_id ?? null);
    });
    if (retierDtos.length > 0) {
      const retierLines = retierDtos.map((r) => lineById.get(r.order_item_id));
      const snapshots = await resolveTierSnapshotsForItems(
        db,
        retierLines.map((l, i) => ({
          product_id: l.product_id,
          product_variant_id: l.product_variant_id ?? null,
          quantity: l.quantity,
          // Una línea personalizada no tiene tarifas: se bloquea abajo.
          applied_price_tier_id:
            l.product_id != null ? (retierDtos[i].price_tier_id ?? null) : null,
        })),
        RequestContextService.getContext(),
      );
      const productIds = [
        ...new Set(
          retierLines
            .map((l) => l.product_id)
            .filter((id): id is number => typeof id === 'number'),
        ),
      ];
      const variantIds = [
        ...new Set(
          retierLines
            .map((l) => l.product_variant_id)
            .filter((id): id is number => typeof id === 'number'),
        ),
      ];
      const retierProducts: any[] = productIds.length
        ? await db.products.findMany({
            where: { id: { in: productIds } },
            select: {
              id: true,
              base_price: true,
              is_on_sale: true,
              sale_price: true,
              has_multiple_price_tiers: true,
              // QUI-1090 (r3 P1-A): precio por hora × horas.
              product_type: true,
              service_pricing_type: true,
              service_duration_minutes: true,
            },
          })
        : [];
      const retierVariants: any[] = variantIds.length
        ? await db.product_variants.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              price_override: true,
              is_on_sale: true,
              sale_price: true,
              service_pricing_type: true,
              service_duration_minutes: true,
            },
          })
        : [];
      const productById = new Map<number, any>(retierProducts.map((p) => [p.id, p]));
      const variantById = new Map<number, any>(retierVariants.map((v) => [v.id, v]));
      const fmt = (n: number) => `$${roundMoney2(n)}`;

      retierDtos.forEach((r, i) => {
        const l = retierLines[i];
        const snap = snapshots[i];
        const tierId = r.price_tier_id ?? null;
        const kti = liveKti(l);
        const line: ItemChangesPreviewLine = {
          key: `existing:${l.id}`,
          order_item_id: l.id,
          product_name: l.product_name,
          variant_label: variantLabelOf(l),
          action: 'reprice',
          quantity_before: l.quantity,
          quantity_after: l.quantity,
          kitchen_status: kitchenStatusOf(l),
          kitchen_ticket_number: kti?.kitchen_ticket?.daily_number ?? null,
          kitchen_effect: 'none',
          stock_effect: 'none',
          requires_cancellation_type: false,
          blocked: false,
          blocked_reason: null,
          messages: [],
        };
        lines.push(line);
        const product = l.product_id != null ? productById.get(l.product_id) : null;
        const variant =
          l.product_variant_id != null ? (variantById.get(l.product_variant_id) ?? null) : null;
        const taxRows: any[] = l.order_item_taxes ?? [];
        const oldTotal = Number(l.total_price);
        const blockReason =
          !product
            ? 'Es un producto personalizado: no tiene tarifas'
            : l.order_item_options?.length
              ? // La tarifa recalcula el precio del producto solo y perdería el valor de las adiciones.
                'Tiene adiciones: quítalo y agrégalo de nuevo para aplicar la tarifa'
            : l.is_price_overridden === true
              ? 'Tiene un precio editado a mano; quítalo y agrégalo de nuevo para aplicar la tarifa'
              : l.weight != null && Number(l.weight) > 0
                ? 'Es un producto por peso: quítalo y agrégalo de nuevo con la tarifa'
                : snap && (snap.is_package_unit || snap.stock_units_consumed != null)
                  ? 'Esta tarifa es una presentación: cámbiala desde el POS'
                  : l.stock_units_consumed != null
                    ? 'La línea se vendió como presentación: cámbiala desde el POS'
                    : snap && product.has_multiple_price_tiers !== true
                      ? 'El producto no tiene multi-tarifa activa'
                      : taxRows.length === 0 && Number(l.tax_amount_item ?? 0) > 0
                        ? 'Su impuesto no tiene desglose: quítalo y agrégalo de nuevo'
                        : (orderBlock?.message ?? null);
        if (blockReason) {
          markBlocked(
            line,
            blockReason,
            blockReason === orderBlock?.message ? orderBlock.code.code : undefined,
          );
          return;
        }

        const catalogUnitPrice = snap
          ? roundMoney2(
              this.priceResolver.resolveWithTier({
                product: {
                  base_price: Number(product.base_price ?? 0),
                  is_on_sale: !!product.is_on_sale,
                  sale_price: product.sale_price != null ? Number(product.sale_price) : null,
                  track_inventory: true,
                  // Snapshot validado: la tarifa aplica (misma regla del cobro POS).
                  has_multiple_price_tiers: true,
                  ...servicePricingFieldsOf(product),
                },
                variant: variant
                  ? {
                      id: variant.id,
                      price_override:
                        variant.price_override != null ? Number(variant.price_override) : null,
                      is_on_sale: !!variant.is_on_sale,
                      sale_price: variant.sale_price != null ? Number(variant.sale_price) : null,
                      track_inventory_override: null,
                      service_pricing_type: variant.service_pricing_type ?? null,
                      service_duration_minutes:
                        variant.service_duration_minutes != null
                          ? Number(variant.service_duration_minutes)
                          : null,
                    }
                  : undefined,
                priceTier: {
                  id: snap.tier_id,
                  name: snap.tier_name,
                  discount_percentage: snap.discount_percentage,
                  adjustment_type: snap.adjustment_type as any,
                  adjustment_value: snap.adjustment_value,
                  amount_scope: snap.amount_scope as any,
                  is_package_unit: snap.is_package_unit,
                  units_per_package: snap.units_per_package,
                },
                tierOverrides: [
                  {
                    variant_id: l.product_variant_id ?? null,
                    override_price: snap.override_price,
                    override_units_per_package: snap.override_units_per_package,
                  },
                ],
                taxRate: 0,
              }).unitPrice,
            )
          : resolveCatalogUnitPrice(product, variant);
        // Tarifas fiscales de la línea (no las actuales del producto): cambiar
        // la tarifa de precio no re-clasifica el impuesto de la orden.
        const fullRows: FullTaxRow[] = taxRows.map((t) => ({
          tax_rate_id: t.tax_rate_id,
          name: t.tax_name ?? '',
          rate: this.rateOfTaxRow(t, oldTotal),
          tax_type: (t.tax_type ?? TaxFiscalType.IVA) as TaxFiscalType,
          is_inclusive: t.is_inclusive === true,
        }));
        const res = resolveCatalogLine({
          catalogUnitPrice,
          quantity: l.quantity,
          priceUnitQuantityRaw: l.price_unit_quantity,
          rows: fullRows,
        });
        const newBase = res.totalPrice;
        const newDiscount =
          l.discount_amount != null
            ? roundMoney2(Math.min(Number(l.discount_amount), newBase))
            : null;
        const netBase = newBase - (newDiscount ?? 0);
        const newTaxRows = taxRows.map((t, k) => ({
          id: t.id,
          tax_amount: roundMoney2(netBase * fullRows[k].rate),
        }));
        const rawTaxTotal = roundMoney2(
          newTaxRows.reduce((sum: number, t) => sum + t.tax_amount, 0),
        );
        const tierName = snap?.tier_name ?? null;
        const retieredLine = {
          ...l,
          unit_price: res.unitBase,
          final_unit_price: res.finalUnitPrice,
          catalog_unit_price: res.catalogUnitPrice,
          applied_price_tier_id: tierId,
          applied_price_tier_name_snapshot: tierName,
        };
        const newTaxItem = this.retaxedTaxAmountItem(retieredLine, newBase, rawTaxTotal);
        line.messages.push(
          `${tierName ? `Tarifa ${tierName}` : 'Precio regular'}: ${fmt(
            Number(l.final_unit_price ?? l.unit_price ?? 0),
          )} → ${fmt(res.finalUnitPrice)} c/u`,
        );
        updates.push({
          line: l,
          new_quantity: l.quantity,
          new_total_price: newBase,
          new_discount: newDiscount,
          new_stock_units: null,
          new_tax_rows: newTaxRows,
          new_tax_amount_item: newTaxItem,
          new_tax_total: this.persistedLineTax(
            retieredLine,
            l.quantity,
            newTaxItem,
            newTaxRows.length,
            rawTaxTotal,
          ),
          reserve_delta_units: 0,
          retier: {
            line: retieredLine,
            unit_price: res.unitBase,
            final_unit_price: res.finalUnitPrice,
            catalog_unit_price: res.catalogUnitPrice,
            tier_id: tierId,
            tier_name: tierName,
          },
        });
      });
    }

    // ---- add -----------------------------------------------------------------
    const addDtos = dto.add ?? [];
    if (addDtos.length > 0) {
      await assertVariantRequiredForPrepared(db, addDtos);
      const productIds = [...new Set(addDtos.map((a) => a.product_id))];
      const products: any[] = await db.products.findMany({
        where: { id: { in: productIds }, store_id: storeId },
        select: {
          id: true,
          name: true,
          base_price: true,
          is_on_sale: true,
          sale_price: true,
          is_sellable: true,
          usage_nature: true,
          state: true,
          product_type: true,
          // QUI-1090 (r3 P1-A): precio por hora × horas.
          service_pricing_type: true,
          service_duration_minutes: true,
          track_inventory: true,
          price_unit_quantity: true,
          product_variants: { select: { id: true }, take: 1 },
        },
      });
      const productById = new Map<number, any>(products.map((p) => [p.id, p]));
      const variantIds = [
        ...new Set(
          addDtos
            .map((a) => a.product_variant_id)
            .filter((v): v is number => typeof v === 'number'),
        ),
      ];
      const variants: any[] =
        variantIds.length > 0
          ? await db.product_variants.findMany({
              where: { id: { in: variantIds } },
              select: {
                id: true,
                product_id: true,
                sku: true,
                name: true,
                attributes: true,
                price_override: true,
                is_on_sale: true,
                sale_price: true,
                service_pricing_type: true,
                service_duration_minutes: true,
                track_inventory_override: true,
              },
            })
          : [];
      const variantById = new Map<number, any>(variants.map((v) => [v.id, v]));
      const taxRowsByProduct = await resolveFullTaxRowsByProductId(
        db,
        productIds,
      );

      // QUI-999: one batch resolution for every added line.
      const addDestinations = await resolveLineDestinations(
        db,
        storeId,
        addDtos.map((a) => ({
          product_id: a.product_id,
          product_variant_id: a.product_variant_id,
          quantity: a.quantity,
          requested: a.fulfillment_destination ?? null,
        })),
      );

      for (const [index, a] of addDtos.entries()) {
        const p = productById.get(a.product_id);
        if (!p) {
          throw this.invalid(
            `Producto #${a.product_id} no existe o no pertenece a la tienda`,
          );
        }
        assertSaleNatureProducts([p]);
        if (!p.is_sellable) {
          throw this.invalid(`Producto "${p.name}" no es vendible`);
        }
        if (p.state !== 'active') {
          throw this.invalid(`Producto "${p.name}" no está activo`);
        }
        if ((p.product_variants?.length ?? 0) > 0 && a.product_variant_id == null) {
          throw new VendixHttpException(
            ErrorCodes.PRODUCT_VARIANT_REQUIRED,
            `El producto "${p.name}" tiene variantes: selecciona una.`,
          );
        }
        let variant: any = null;
        if (a.product_variant_id != null) {
          variant = variantById.get(a.product_variant_id) ?? null;
          if (!variant || variant.product_id !== a.product_id) {
            throw new VendixHttpException(
              ErrorCodes.PRODUCT_VARIANT_MISMATCH,
              `La variante #${a.product_variant_id} no pertenece al producto #${a.product_id}`,
            );
          }
        }
        const rows = taxRowsByProduct.get(a.product_id) ?? [];
        const resolution = resolveCatalogLine({
          catalogUnitPrice: resolveCatalogUnitPrice(p, variant),
          quantity: a.quantity,
          priceUnitQuantityRaw: p.price_unit_quantity,
          rows,
        });
        const destination = addDestinations[index] ?? null;
        const fire = destination
          ? destination.destination === 'kds'
          : restaurant && p.product_type === 'prepared';
        // A `production` line never reserves its own stock; a `stock` line of a
        // prepared product is sold from stock like retail.
        const tracked =
          (p.product_type !== 'prepared' || destination?.destination === 'stock') &&
          p.product_type !== 'service' &&
          destination?.destination !== 'production' &&
          this.stockValidator.resolveEffectiveTracking(p, variant ?? undefined);
        const reserve = !fire && tracked && reservesStock;
        const line: ItemChangesPreviewLine = {
          key: `add:${index}`,
          order_item_id: null,
          product_name: p.name,
          variant_label: variant?.name ?? variant?.sku ?? null,
          action: 'add',
          quantity_before: null,
          quantity_after: a.quantity,
          kitchen_status: 'none',
          kitchen_ticket_number: null,
          kitchen_effect: fire ? 'fire' : 'none',
          stock_effect: fire ? 'ingredients_consumed' : reserve ? 'reserve' : 'none',
          requires_cancellation_type: false,
          blocked: false,
          blocked_reason: null,
          messages: [],
        };
        if (fire) {
          line.messages.push('Irá a cocina al guardar');
          line.messages.push('Se consumirán los insumos de la receta');
        } else if (reserve) {
          line.messages.push('Se reservará stock');
        }
        if (orderBlock) markBlocked(line, orderBlock.message, orderBlock.code.code);
        // Compuerta F4 de IVA (misma que `PUT :id/items`): un comercio no
        // responsable de IVA no puede vender productos con IVA.
        try {
          await this.ordersService.assertSaleVatAllowed([
            { product_id: p.id, tax_amount_item: resolution.taxAmountItem },
          ]);
        } catch (err) {
          if (!(err instanceof VendixHttpException)) throw err;
          markBlocked(line, err.message, err.errorCode);
        }
        lines.push(line);
        adds.push({
          index,
          product: p,
          variant,
          quantity: a.quantity,
          notes: a.notes?.trim() || null,
          is_takeaway: a.is_takeaway === true,
          resolution,
          rows,
          fire,
          reserve,
          destination,
          discount: 0,
          planned: this.plannedLineOfAdd(resolution),
        });
      }
    }

    // Updates sin cambio real se descartan: si no queda NADA, no hay cambios.
    // Un cambio de tarifa bloqueado no planifica escritura pero sí se muestra.
    const details = this.planDetails(dto, lineById, order.notes ?? null);
    const hasDetails = details.lines.length > 0 || details.order_note != null;
    const untouchedLines =
      removes.length + updates.length + adds.length === 0 && lines.length === 0;
    if (untouchedLines && !hasDetails) {
      throw this.invalid('No hay cambios para aplicar');
    }

    const warnings: string[] =
      emptied === 'new_order'
        ? ['Los productos se guardan en una orden nueva, enlazada con esta. Esta orden no cambia.']
        : [];

    // ---- insumos del BOM de platos nuevos que irán a cocina (sin escribir) ---
    const fireAdds = adds.filter((a) => a.fire);
    if (fireAdds.length > 0) {
      const { allowIngredientOveruse, shortages } =
        await this.kitchenFireService.previewIngredientShortfall(
          fireAdds.map((a) => ({
            product_id: a.product.id,
            product_variant_id: a.variant?.id ?? null,
            quantity: a.quantity,
            product_name: a.product.name,
          })),
          { tx: opts.tx },
        );
      // Insumos que devuelven los removes con `ingredients_reused`: se leen de
      // los consumos (`quantity_change < 0`) de cada línea quitada y se acreditan
      // a la disponibilidad (un intercambio quitar+agregar el mismo plato no se
      // bloquea de más).
      const reusedIds = removes
        .map((r) => r.order_item_id)
        .filter(
          (id) =>
            lines.find((x) => x.key === `existing:${id}`)?.stock_effect ===
            'ingredients_reused',
        );
      const returned = new Map<string, number>();
      if (reusedIds.length > 0) {
        const consumed: Array<{
          order_item_id: number | null;
          product_id: number;
          product_variant_id: number | null;
          quantity_change: number;
          unit_cost: Prisma.Decimal | null;
          total_cost: Prisma.Decimal | null;
        }> =
          (await db.inventory_transactions.findMany({
            where: { order_item_id: { in: reusedIds }, quantity_change: { lt: 0 } },
            select: {
              order_item_id: true,
              product_id: true,
              product_variant_id: true,
              quantity_change: true,
              unit_cost: true,
              total_cost: true,
            },
          })) ?? [];
        // QUI-1333 — lo que una cancelación parcial ya reutilizó o mermó no
        // vuelve otra vez: mismo neto que `findTicketConsumedLeaves` y el
        // reembolso (`netConsumedOfPartialDispositions`).
        const partialAudits: Array<{ metadata: unknown }> =
          consumed.length > 0 && db.audit_logs?.findMany
            ? ((await db.audit_logs.findMany({
                where: {
                  // r3 MAJOR-2 — índice `[resource, resource_id, created_at]`.
                  resource: AuditResource.ORDERS,
                  resource_id: orderId,
                  action: PARTIAL_DISPOSITION_ACTION,
                  OR: reusedIds.map((id) => ({
                    metadata: { path: ['order_item_id'], equals: id },
                  })),
                },
                select: { metadata: true },
              })) ?? [])
            : [];
        for (const id of reusedIds) {
          const ownAudits = partialAudits.filter(
            (a) => Number((a.metadata as { order_item_id?: unknown } | null)?.order_item_id) === id,
          );
          const net = netConsumedOfPartialDispositions(
            consumed.filter((c) => c.order_item_id === id),
            disposedLeavesFromAudits(ownAudits),
          );
          for (const c of net) {
            const k = `${c.product_id}-${c.product_variant_id ?? 'null'}`;
            returned.set(k, (returned.get(k) ?? 0) + Math.abs(c.quantity_change));
          }
        }
      }
      const effectiveShortages = (shortages ?? [])
        .map((sh) => ({
          ...sh,
          available:
            sh.available +
            (returned.get(`${sh.product_id}-${sh.product_variant_id ?? 'null'}`) ?? 0),
        }))
        .filter((sh) => sh.requested > sh.available);
      for (const sh of effectiveShortages) {
        const detail = `${sh.product_name} (se necesitan ${sh.requested}, hay ${sh.available})`;
        const dishNames = new Set(sh.used_by ?? []);
        const affected = fireAdds.filter(
          (a) => dishNames.size === 0 || dishNames.has(a.product.name),
        );
        for (const a of affected) {
          const line = lines.find((l) => l.key === `add:${a.index}`)!;
          const msg = `Faltan insumos para ${a.product.name}: ${detail}`;
          if (allowIngredientOveruse) {
            line.messages.push(`${msg}. La tienda permite sobre-uso de insumos`);
            warnings.push(msg);
          } else {
            markBlocked(
              line,
              msg,
              ErrorCodes.INV_STOCK_INSUFFICIENT_LINES.code,
            );
          }
        }
      }
    }

    // ---- stock disponible (no lanza; marca la línea) ---------------------------
    // Demanda NETA: las unidades que el mismo change-set libera (remove y
    // decrease del mismo producto/variante) se acreditan contra lo que
    // aumenta o se agrega. `apply` ya libera antes de validar, así que esto
    // lo hace coherente con él.
    const inventoryPolicy = await this.stockValidator.resolveInventoryPolicy(
      storeId,
      opts.tx,
    );
    const allowOversell = inventoryPolicy.allowOversell === true;
    const stockKey = (p: number, v: number | null | undefined) =>
      `${p}-${v ?? 'null'}`;
    const released = new Map<string, number>();
    const credit = (p: number, v: number | null | undefined, n: number) =>
      released.set(stockKey(p, v), (released.get(stockKey(p, v)) ?? 0) + n);
    if (reservesStock) {
      for (const r of removes) {
        const l = lineById.get(r.order_item_id);
        const rl = lines.find((x) => x.key === `existing:${r.order_item_id}`);
        if (l && rl?.stock_effect === 'release') {
          credit(
            l.product_id,
            l.product_variant_id,
            Number(l.stock_units_consumed ?? 0) || l.quantity,
          );
        }
      }
    }
    for (const u of updates) {
      if (u.reserve_delta_units < 0) {
        credit(
          u.line.product_id,
          u.line.product_variant_id,
          Math.abs(u.reserve_delta_units),
        );
      }
    }
    const demandBySku = new Map<
      string,
      { demand: StockDemandLine; keys: string[] }
    >();
    const addDemand = (
      lineKey: string,
      productId: number,
      variantId: number | null | undefined,
      quantity: number,
      name: string,
    ) => {
      const k = stockKey(productId, variantId);
      const cur = demandBySku.get(k);
      if (cur) {
        cur.demand.quantity += quantity;
        cur.keys.push(lineKey);
      } else {
        demandBySku.set(k, {
          demand: {
            product_id: productId,
            product_variant_id: variantId ?? undefined,
            quantity,
            product_name: name,
          },
          keys: [lineKey],
        });
      }
    };
    for (const u of updates) {
      if (u.reserve_delta_units > 0) {
        addDemand(
          `existing:${u.line.id}`,
          u.line.product_id,
          u.line.product_variant_id,
          u.reserve_delta_units,
          u.line.product_name,
        );
      }
    }
    for (const a of adds) {
      if (a.reserve) {
        addDemand(
          `add:${a.index}`,
          a.product.id,
          a.variant?.id,
          a.quantity,
          a.product.name,
        );
      }
    }
    const netDemands: Array<{ demand: StockDemandLine; keys: string[] }> = [];
    for (const [k, entry] of demandBySku) {
      entry.demand.quantity -= released.get(k) ?? 0;
      if (entry.demand.quantity > 0) netDemands.push(entry);
    }
    if (netDemands.length > 0) {
      const short = await this.stockValidator.findInsufficientLines(
        netDemands.map((d) => d.demand),
        { tx: opts.tx, kind: 'product' },
      );
      for (const s of short) {
        for (const dk of netDemands) {
          if (
            dk.demand.product_id === s.product_id &&
            (dk.demand.product_variant_id ?? null) === (s.product_variant_id ?? null)
          ) {
            for (const key of dk.keys) {
              const line = lines.find((l) => l.key === key)!;
              if (allowOversell) {
                line.messages.push(
                  'No hay existencias suficientes; la tienda permite sobreventa',
                );
                warnings.push(`Sobreventa: ${s.product_name ?? line.product_name}`);
              } else {
                markBlocked(
                  line,
                  `No hay existencias suficientes de ${s.product_name ?? line.product_name}`,
                  ErrorCodes.INV_STOCK_INSUFFICIENT_LINES.code,
                );
              }
            }
          }
        }
      }
    }

    // ---- descuentos: línea por línea + re-cotización de promo/cupón ----------
    const money = (n: number) => `$${roundMoney2(n)}`;
    const headerDiscount = Number(order.discount_amount ?? 0);
    const before: ItemChangesTotals = {
      subtotal: roundMoney2(Number(order.subtotal_amount ?? 0)),
      discount: roundMoney2(headerDiscount),
      tax: roundMoney2(Number(order.tax_amount ?? 0)),
      tip: roundMoney2(Number(order.tip_amount ?? 0)),
      shipping: roundMoney2(Number(order.shipping_cost ?? 0)),
      grand_total: roundMoney2(Number(order.grand_total ?? 0)),
    };
    const storedNotes = new Map<number, string | null>(
      activeLines.map((l) => [l.id, l.notes ?? null]),
    );
    const ticketsByLine = new Map<number, number[]>(
      activeLines.map((l) => {
        const kti = liveKti(l);
        return [l.id, kti ? [kti.kitchen_ticket_id] : []];
      }),
    );
    // QUI-1512 — solo notas o «Para llevar»: no se vuelve a cotizar nada.
    if (untouchedLines && !emptied) {
      return {
        preview: {
          order_id: orderId,
          version: this.resolveVersion(updatedAtIso, before, [], new Map(), opts.expectedVersion),
          can_apply: orderBlock == null,
          lines,
          totals: { before, after: before },
          warnings: orderBlock ? [orderBlock.message] : [],
        },
        order,
        emptied,
        removes,
        updates,
        reprices: [],
        adds,
        details,
        detailsOnly: true,
        storedNotes,
        ticketsByLine,
        promotionSync: null,
        couponUseSync: null,
        rewardClaim: null,
        planBlock: orderBlock
          ? new VendixHttpException(orderBlock.code, orderBlock.message)
          : null,
        blockedCodes,
        allowOversell,
      };
    }

    const removedIds = new Set(removes.map((r) => r.order_item_id));
    const updateById = new Map(updates.map((u) => [u.line.id, u]));

    interface Resulting {
      line: any;
      quantity: number;
      base: number;
      discount: number | null;
      taxRows: Array<{ id: number; tax_amount: number }>;
      taxTotal: number;
      update: PlannedUpdate | null;
    }
    let currentLineDiscounts = 0; // descuentos de las líneas actuales
    let removedWithDiscount = false;
    const resulting: Resulting[] = [];
    for (const l of activeLines) {
      currentLineDiscounts += Number(l.discount_amount ?? 0);
      if (removedIds.has(l.id)) {
        if (Number(l.discount_amount ?? 0) > 0) removedWithDiscount = true;
        continue;
      }
      const u = updateById.get(l.id) ?? null;
      resulting.push(
        u
          ? {
              line: u.retier?.line ?? l,
              quantity: u.new_quantity,
              base: u.new_total_price,
              discount: u.new_discount,
              taxRows: u.new_tax_rows,
              taxTotal: u.new_tax_total,
              update: u,
            }
          : {
              line: l,
              quantity: l.quantity,
              base: Number(l.total_price),
              discount: l.discount_amount != null ? Number(l.discount_amount) : null,
              taxRows: (l.order_item_taxes ?? []).map((t: any) => ({
                id: t.id,
                tax_amount: Number(t.tax_amount ?? 0),
              })),
              taxTotal: resolveOrderLineTaxTotal(l),
              update: null,
            },
      );
    }

    // La orden no puede quedar sin productos (para anularla: Cancelar orden).
    if (resulting.length + adds.length === 0) {
      throw this.invalid(
        'La orden debe tener al menos un producto; para anularla usa Cancelar orden',
      );
    }

    // Promociones / cupón: se RE-COTIZAN sobre el carrito resultante con el
    // mismo motor del editor (`updateOrderFromEditor`).
    const reprices: PlannedReprice[] = [];
    let planBlock: VendixHttpException | null = null;
    let redistributedDiscount: number | null = null;
    let promotionSync: Array<{ promotion_id: number; discount_amount: number }> | null = null;
    let couponUseSync: { id: number; discount_applied: number } | null = null;
    let rewardClaim: { coupon_id: number; discount_gross: number } | null = null;
    let couponUseRow: { id: number; discount_applied: unknown } | null = null;
    let requotedCouponDiscount: number | null = null;
    // Convención de la orden. line-driven: Σ descuentos de línea ≈ cabecera.
    // header-only (ecommerce/WhatsApp): líneas sin descuento, descuento solo
    // en la cabecera y el impuesto ya calculado ANTES del descuento: nunca se
    // redistribuye en líneas ni se tocan sus impuestos.
    // Una orden POS sin descuento también es line-driven: si con el cambio
    // entra una promoción (p. ej. escala por volumen), se reparte por línea y
    // el impuesto va sobre la base descontada, como al cobrar en el POS.
    const lineDriven =
      headerDiscount > 0
        ? Math.abs(currentLineDiscounts - headerDiscount) <= 0.01
        : isCounterSale(order);
    // mixed: descuentos de línea + un descuento manual de cabecera encima.
    const mixed =
      headerDiscount > 0 &&
      currentLineDiscounts > 0.01 &&
      headerDiscount - currentLineDiscounts > 0.01;
    const manualPart = mixed ? roundMoney2(headerDiscount - currentLineDiscounts) : 0;
    if (mixed) {
      warnings.push(`El descuento manual de la orden (${money(manualPart)}) se mantiene`);
    }
    let headerOverride: number | null = null;
    let quotedSnapshot: Array<{ promotion_id: number; discount_amount: number }> | null = null;
    let couponCode = String(order.coupon_code ?? '').trim();
    // El checkout (WhatsApp/ecommerce) registra el cupón solo en
    // `coupon_uses` (sin `orders.coupon_code`/`coupon_id`): se lee de ahí para
    // re-cotizarlo y no perderlo al editar.
    if (!couponCode && order.coupon_id == null && emptied !== 'new_order') {
      const use = await db.coupon_uses.findFirst({
        where: { order_id: orderId },
        select: { coupon: { select: { code: true } } },
        orderBy: { id: 'desc' },
      });
      couponCode = String(use?.coupon?.code ?? '').trim();
    }
    const promoIds: number[] = (order.order_promotions ?? [])
      .map((p: any) => p.promotion_id)
      .filter((id: unknown): id is number => typeof id === 'number');
    const hasPromoOrCoupon =
      couponCode.length > 0 || order.coupon_id != null || promoIds.length > 0;
    // Se cotiza SIEMPRE, aunque la orden no tenga promoción ni cupón: como en
    // el POS, una promoción automática (escala por volumen) puede empezar a
    // aplicar al cambiar las cantidades.
    {
      const plannedLines: PlannedOrderLine[] = [
        ...resulting.map((r) => this.plannedLineOfRow(r.line, r.base)),
        ...adds.map((a) => a.planned),
      ];
      const quoteItems = [
        ...resulting.map((r) => ({
          product_id: r.line.product_id as number | null,
          variant_id: r.line.product_variant_id ?? null,
          unit_price: Number(r.line.final_unit_price ?? r.line.unit_price ?? 0),
          quantity: r.quantity,
          tier: r.line.applied_price_tier_id ?? null,
          pack_units: linePackStockUnits({
            ...r.line,
            quantity: r.quantity,
            stock_units_consumed:
              r.update?.new_stock_units ?? r.line.stock_units_consumed,
          }),
          weight: r.line.weight == null ? null : Number(r.line.weight),
        })),
        ...adds.map((a) => ({
          product_id: a.product.id as number | null,
          variant_id: a.variant?.id ?? null,
          unit_price: a.resolution.finalUnitPrice,
          quantity: a.quantity,
          tier: null,
          pack_units: null,
          weight: null,
        })),
      ]
        // `index` = posición en `plannedLines` (antes del filtro): el reparto
        // por línea (F1) ubica con él el descuento de cada línea cotizada.
        .map((it, index) => ({ ...it, index }))
        .filter((it) => it.product_id);

      // Categorías por producto (igual que checkout): sin ellas las promos y
      // cupones por categoría cotizan 0 / lanzan CPN_APPLY_001.
      const categoryMap = new Map<number, number[]>();
      const quoteProductIds = [
        ...new Set(quoteItems.map((it) => it.product_id as number)),
      ];
      if (quoteProductIds.length > 0) {
        const catRows: Array<{ product_id: number; category_id: number }> =
          (await db.product_categories.findMany({
            where: { product_id: { in: quoteProductIds } },
            select: { product_id: true, category_id: true },
          })) ?? [];
        for (const row of catRows) {
          const list = categoryMap.get(row.product_id) ?? [];
          list.push(row.category_id);
          categoryMap.set(row.product_id, list);
        }
      }
      const categoriesOf = (productId: number | null): number[] =>
        productId != null ? (categoryMap.get(productId) ?? []) : [];

      let promotionDiscount = 0;
      // F1: descuento promocional por línea de `plannedLines` (null = reparto
      // por bruto: promoción de orden o sin desglose).
      let promotionByLine: number[] | null = null;
      let promoSnapshot: Array<{ promotion_id: number; discount_amount: number }> = [];
      let quoted = true;
      try {
        const quote = await this.promotionEngine.quoteDiscounts({
          customer_id: order.customer_id ?? undefined,
          manual_promotion_ids: promoIds,
          exclude_order_id: orderId,
          // Las de la orden (pausadas incluidas) más las automáticas activas,
          // como el POS: una escala por volumen entra al subir la cantidad.
          order_scope: { promotion_ids: promoIds, include_auto_apply: true },
          // Re-cotiza A LA FECHA DE LA ORDEN: lo que aplicaba al crearla no se
          // cae por vencer después ni entran automáticas creadas después.
          as_of: order.created_at ? new Date(order.created_at) : undefined,
          items: quoteItems.map((it) => ({
            line_id: it.index,
            product_id: it.product_id as number,
            variant_id: it.variant_id,
            category_id: null,
            category_ids: categoriesOf(it.product_id),
            unit_price: it.unit_price,
            quantity: Number(it.quantity || 0),
            applied_price_tier_id: it.tier,
            stock_units_consumed: it.pack_units,
            weight: it.weight,
          })),
        } as any);
        promotionDiscount = Number(quote?.total_discount ?? 0);
        promotionByLine = promotionDiscountByLine(
          quote,
          plannedLines.length,
          (lineId) => (Number.isInteger(Number(lineId)) ? Number(lineId) : null),
        );
        promoSnapshot = (quote?.order_promotions_snapshot ?? []).map((sn: any) => ({
          promotion_id: sn.promotion_id,
          discount_amount: Number(sn.discount_amount || 0),
        }));
      } catch (err) {
        quoted = false;
        this.logger.warn(
          `[item-changes] quoteDiscounts failed order=${orderId}: ${(err as Error).message}`,
        );
        const msg = 'No se pudo recalcular la promoción; intenta de nuevo';
        warnings.push(msg);
        planBlock = new VendixHttpException(
          ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001,
          msg,
        );
      }

      // Orden sin promoción ni cupón: solo cuenta si entra una automática.
      // Sin ella, la orden queda exactamente como estaba (sus descuentos
      // manuales incluidos).
      if (quoted && !hasPromoOrCoupon) {
        if (promotionDiscount <= 0) {
          quoted = false;
        } else if (headerDiscount > 0.01) {
          quoted = false;
          const msg = `Con este cambio entra una promoción automática, pero la orden ya tiene un descuento manual de ${money(headerDiscount)} y no se pueden combinar al editar. Ajusta las cantidades o crea la orden de nuevo en el POS.`;
          warnings.push(msg);
          planBlock = new VendixHttpException(
            ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001,
            msg,
          );
        }
      }

      let couponDiscount = 0;
      // Cupón por línea de `plannedLines`; null = entre toda la venta.
      let couponByLine: number[] | null = null;
      if (quoted && couponCode) {
        // Lo que vale la línea: en peso, medida o caja no es precio × cantidad.
        const lineGross = plannedLines.map((line) =>
          this.ordersService.grossOfPlannedLines([line]),
        );
        const linePromotion = resolveGrossPromotionByLine(lineGross, {
          promotionTotal: promotionDiscount,
          promotionByLine,
        });
        const couponLinesOf = (byItem?: number[]) =>
          couponDiscountByLine(
            byItem,
            plannedLines.length,
            (itemIndex) => quoteItems[itemIndex]?.index,
          );
        const remaining = Math.max(
          0,
          this.ordersService.grossOfPlannedLines(plannedLines) - promotionDiscount,
        );
        const couponDto = {
          code: couponCode,
          cart_subtotal: remaining,
          customer_id: order.customer_id ?? undefined,
          items: quoteItems.map((it) => ({
            product_id: it.product_id as number,
            variant_id: it.variant_id,
            quantity: Number(it.quantity || 0),
            weight: it.weight,
            category_id: null,
            category_ids: categoriesOf(it.product_id),
            line_total: lineGross[it.index],
            promotion_discount: linePromotion[it.index],
          })),
          store_id: storeId,
        } as any;
        const couponOpts = {
          excludeOrderId: orderId,
          asOf: order.created_at ? new Date(order.created_at) : undefined,
          // `current_uses` que el editor subió SIN fila coupon_uses.
          orderCouponId: order.coupon_id ?? null,
          orderState: order.state,
          loyalty: { customer_id: order.customer_id ?? null },
        };
        try {
          const validation = await this.couponsService.validate(couponDto, couponOpts);
          couponUseRow = await db.coupon_uses.findFirst({
            where: { order_id: orderId, coupon_id: validation?.coupon_id ?? order.coupon_id },
            select: { id: true, discount_applied: true },
          });
          couponDiscount = roundMoney2(
            Math.min(validation?.discount_amount || 0, remaining),
          );
          couponByLine = couponLinesOf(validation?.discount_by_line);
          requotedCouponDiscount = couponDiscount;
          if (validation?.loyalty_reward_id != null) {
            rewardClaim = { coupon_id: validation.coupon_id, discount_gross: couponDiscount };
          }
        } catch (err) {
          // `validate` solo encuentra cupones activos (eliminar = desactivar).
          // Si ESTA orden ya tiene el cupón (`orders.coupon_id`, p. ej. la
          // orden POS sin cobrar, o su fila `coupon_uses`) y el comercio lo
          // desactivó después, se respeta: `keepInactiveUsedByOrder` lo cotiza.
          const keptCoupon =
            err instanceof VendixHttpException &&
            err.errorCode === ErrorCodes.CPN_FIND_001.code
              ? await this.couponsService
                  .validate(couponDto, { ...couponOpts, keepInactiveUsedByOrder: true })
                  .catch(() => null)
              : null;
          couponByLine = couponLinesOf(keptCoupon?.discount_by_line);
          if (keptCoupon?.kept_inactive && keptCoupon.discount_type === 'PERCENTAGE') {
            // Porcentual: el porcentaje es la fuente de verdad y el monto se
            // recalcula sobre el nuevo subtotal; nunca se congela en pesos.
            couponUseRow = await db.coupon_uses.findFirst({
              where: { order_id: orderId, coupon_id: keptCoupon.coupon_id },
              select: { id: true, discount_applied: true },
            });
            couponDiscount = roundMoney2(
              Math.min(keptCoupon.discount_amount || 0, remaining),
            );
            requotedCouponDiscount = couponDiscount;
            const pct = `${String(keptCoupon.discount_value).replace('.', ',')} %`;
            warnings.push(
              `El cupón ${couponCode} (${pct}) está desactivado: su descuento se recalcula al ${pct} del nuevo subtotal: ${money(couponDiscount)}`,
            );
          } else if (keptCoupon?.kept_inactive) {
            // Monto fijo: se conserva el monto que la orden ya tenía. El
            // checkout (orden sin `coupon_id`) guarda en `discount_applied`
            // solo el cupón: ese monto se conserva tal cual. El cobro POS
            // (`commitCouponUseForOrder`, orden con `coupon_id`) guarda TODO el
            // descuento de la orden: ahí el cupón nunca supera lo que ocupaba
            // en la cabecera (sin promociones ni descuento manual). La orden
            // POS sin cobrar aún no tiene fila: vale el monto del cupón.
            const usedInactive = await db.coupon_uses.findFirst({
              where: { order_id: orderId, coupon: { code: couponCode, is_active: false } },
              select: { id: true, discount_applied: true },
              orderBy: { id: 'desc' },
            });
            const applied = usedInactive
              ? Number(usedInactive.discount_applied ?? 0)
              : Number(keptCoupon.discount_amount ?? 0);
            const priorPromotions = (order.order_promotions ?? []).reduce(
              (sum: number, p: any) => sum + Number(p.discount_amount ?? 0),
              0,
            );
            const kept = roundMoney2(
              Math.max(
                0,
                order.coupon_id == null || !usedInactive
                  ? applied
                  : Math.min(applied, headerDiscount - priorPromotions - manualPart),
              ),
            );
            couponDiscount = roundMoney2(Math.min(kept, remaining));
            // `requotedCouponDiscount` queda null: la fila `coupon_uses` del
            // cupón inactivo de monto fijo no se reescribe.
            warnings.push(
              couponDiscount < kept
                ? `El cupón ${couponCode} está desactivado: su descuento se reduce de ${money(kept)} a ${money(couponDiscount)} porque supera el nuevo total`
                : `El cupón ${couponCode} está desactivado: se conserva su descuento de ${money(couponDiscount)}`,
            );
          } else if (err instanceof VendixHttpException) {
            // Nunca se descarta un cupón solo: si deja de aplicar, el cambio
            // se bloquea y el usuario ajusta los productos (igual que el editor).
            quoted = false;
            const msg = `Con este cambio el cupón ${couponCode} deja de aplicar (${err.message}). Ajusta los productos para mantenerlo.`;
            warnings.push(msg);
            planBlock = new VendixHttpException(
              ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001,
              msg,
            );
          } else {
            quoted = false;
            this.logger.warn(
              `[item-changes] coupon validate failed order=${orderId}: ${(err as Error).message}`,
            );
            const msg = 'No se pudo recalcular la promoción; intenta de nuevo';
            warnings.push(msg);
            planBlock = new VendixHttpException(
              ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001,
              msg,
            );
          }
        }
      }

      if (quoted) {
        quotedSnapshot = promoSnapshot;
        const next = new Map(promoSnapshot.map((p) => [p.promotion_id, p.discount_amount]));
        // Automáticas que la orden no tenía y que entran con este cambio.
        const newIds = promoSnapshot
          .filter((p) => p.discount_amount > 0 && !promoIds.includes(p.promotion_id))
          .map((p) => p.promotion_id);
        const watchedIds = [...promoIds, ...newIds];
        if (watchedIds.length > 0) {
          const prior = new Map<number, number>(
            (order.order_promotions ?? []).map((p: any) => [
              p.promotion_id,
              Number(p.discount_amount ?? 0),
            ]),
          );
          const named: Array<{ id: number; name: string }> =
            (await db.promotions.findMany({
              where: { id: { in: watchedIds } },
              select: { id: true, name: true },
            })) ?? [];
          const nameOf = new Map(named.map((p) => [p.id, p.name]));
          for (const id of promoIds) {
            const a = prior.get(id) ?? 0;
            const b = next.get(id) ?? 0;
            const name = nameOf.get(id) ?? `#${id}`;
            if (a > 0 && b <= 0) {
              warnings.push(
                `La promoción «${name}» deja de aplicar con este cambio (${money(a)} → $0)`,
              );
            } else if (a <= 0 && b > 0) {
              warnings.push(`La promoción «${name}» vuelve a aplicar`);
            }
          }
          for (const id of newIds) {
            warnings.push(
              `La promoción «${nameOf.get(id) ?? `#${id}`}» aplica con este cambio (${money(next.get(id) ?? 0)})`,
            );
          }
        }
      }
      if (quoted && !(lineDriven || mixed)) {
        // Header-only o cabecera 0 con promo/cupón: no se redistribuye en
        // líneas; solo la cabecera (D' bruto re-cotizado vs cabecera actual).
        const requoted = roundMoney2(promotionDiscount + couponDiscount);
        if (Math.abs(requoted - headerDiscount) > 0.01) {
          headerOverride = requoted;
          warnings.push(
            `El descuento de la promoción/cupón se recalcula: ${money(headerDiscount)} → ${money(requoted)}`,
          );
        }
      } else if (quoted) {
        const grossDiscount = roundMoney2(promotionDiscount + couponDiscount);
        const kernel = this.ordersService.applyGrossDiscountToPlannedLines(
          plannedLines,
          grossDiscount,
          {
            promotionTotal: promotionDiscount,
            promotionByLine,
            couponTotal: couponDiscount,
            couponByLine,
          },
        );
        const lineSum = resulting.reduce((sum, r) => sum + (r.discount ?? 0), 0);
        const redistributes = Math.abs(kernel.baseDiscount - lineSum) > 0.01;
        // D' ≈ Σ descuentos de línea resultantes: nada que redistribuir; las
        // líneas no tocadas quedan intactas.
        if (redistributes) {
          redistributedDiscount = roundMoney2(kernel.baseDiscount);
          const priorDiscount = before.discount;
          warnings.push(
            `El descuento de la promoción/cupón se recalcula: ${money(priorDiscount)} → ${money(redistributedDiscount)} y se reparte entre los productos`,
          );
          resulting.forEach((r, i) => {
            const newDiscount = roundMoney2(kernel.discountByLine[i] ?? 0);
            const newRows = r.taxRows.map((t, k) => ({
              id: t.id,
              tax_amount: kernel.lines[i].taxes[k]?.tax_amount ?? t.tax_amount,
            }));
            const oldDiscount = Number(r.line.discount_amount ?? 0);
            const oldRows = (r.line.order_item_taxes ?? []) as any[];
            const changed =
              Math.abs(newDiscount - (r.update ? (r.discount ?? 0) : oldDiscount)) > 0.001 ||
              newRows.some(
                (t, k) =>
                  Math.abs(
                    t.tax_amount -
                      (r.update
                        ? r.taxRows[k].tax_amount
                        : Number(oldRows[k]?.tax_amount ?? 0)),
                  ) > 0.001,
              );
            const shownBefore = r.update ? (r.discount ?? 0) : oldDiscount;
            r.discount = newDiscount;
            r.taxRows = newRows;
            const kItem = kernel.lines[i].tax_amount_item ?? null;
            const kTax = this.persistedLineTax(
              r.line,
              r.quantity,
              kItem,
              newRows.length,
              kernel.lines[i].line_tax_total,
            );
            r.taxTotal = kTax;
            if (r.update) {
              r.update.new_discount = newDiscount;
              r.update.new_tax_rows = newRows;
              r.update.new_tax_total = kTax;
              r.update.new_tax_amount_item = kItem;
              if (changed) {
                const ul = lines.find((x) => x.key === `existing:${r.line.id}`);
                ul?.messages.push(
                  `Descuento ${money(oldDiscount)} → ${money(newDiscount)}`,
                );
              }
            } else if (changed) {
              reprices.push({
                line: r.line,
                new_discount: newDiscount,
                new_tax_rows: newRows,
                new_tax_amount_item: kItem,
              });
              const k = liveKti(r.line);
              lines.push({
                key: `existing:${r.line.id}`,
                order_item_id: r.line.id,
                product_name: r.line.product_name,
                variant_label: variantLabelOf(r.line),
                action: 'reprice',
                quantity_before: r.line.quantity,
                quantity_after: r.line.quantity,
                kitchen_status: kitchenStatusOf(r.line),
                kitchen_ticket_number: k?.kitchen_ticket?.daily_number ?? null,
                kitchen_effect: 'none',
                stock_effect: 'none',
                requires_cancellation_type: false,
                blocked: false,
                blocked_reason: null,
                messages: [`Descuento ${money(shownBefore)} → ${money(newDiscount)}`],
              });
            }
          });
          adds.forEach((a, k) => {
            const i = resulting.length + k;
            a.discount = roundMoney2(kernel.discountByLine[i] ?? 0);
            a.planned = kernel.lines[i];
            if (a.discount > 0) {
              const al = lines.find((x) => x.key === `add:${a.index}`);
              al?.messages.push(`Descuento ${money(a.discount)}`);
            }
          });
        }
      }
    }

    // ---- totales -------------------------------------------------------------
    let subtotal = 0;
    let tax = 0;
    let lineDiscounts = 0;
    for (const r of resulting) {
      subtotal += r.base;
      tax += r.taxTotal;
      lineDiscounts += r.discount ?? 0;
    }
    for (const a of adds) {
      subtotal += a.resolution.totalPrice;
      tax += a.planned.taxes.reduce((sum, t) => sum + t.tax_amount, 0);
      lineDiscounts += a.discount;
    }
    subtotal = roundMoney2(subtotal);
    tax = roundMoney2(tax);

    // `discountOverride` SOLO si el descuento realmente cambió por el
    // change-set; si no, la cabecera (aunque no cuadre al centavo) queda intacta.
    const discountTouched =
      removedWithDiscount ||
      redistributedDiscount != null ||
      headerOverride != null ||
      resulting.some(
        (r) => Math.abs((r.discount ?? 0) - Number(r.line.discount_amount ?? 0)) > 0.001,
      );
    // order_promotions se sincroniza con lo cotizado SIEMPRE que haya
    // cotización y el descuento haya cambiado.
    if (quotedSnapshot && discountTouched) promotionSync = quotedSnapshot;
    let discountOverride: number | undefined;
    let discount: number;
    if (headerOverride != null) {
      discount = headerOverride;
      discountOverride = headerOverride;
    } else if (redistributedDiscount != null) {
      discount = roundMoney2(Math.min(lineDiscounts + manualPart, subtotal + tax));
      discountOverride = discount;
    } else if (lineDriven || mixed || (hasPromoOrCoupon && discountTouched)) {
      if (discountTouched) {
        discount = roundMoney2(Math.min(lineDiscounts + manualPart, subtotal + tax));
        discountOverride = discount;
      } else {
        discount = roundMoney2(headerDiscount);
      }
    } else {
      discount = Math.min(headerDiscount, subtotal + tax);
      if (headerDiscount > 0) {
        if (discount !== headerDiscount) {
          discountOverride = roundMoney2(discount);
          warnings.push(
            `El descuento de la orden se ajusta de ${money(headerDiscount)} a ${money(discount)} porque supera el nuevo total`,
          );
        } else {
          warnings.push('El descuento fijo de la orden se mantiene igual');
        }
      }
      discount = roundMoney2(discount);
    }
    // `coupon_uses.discount_applied` guarda SOLO el monto del cupón (como lo
    // registra el checkout con `registerUse`), no el descuento de cabecera.
    // Solo si el descuento cambió y el monto del cupón es otro.
    if (
      couponUseRow &&
      discountTouched &&
      requotedCouponDiscount != null &&
      Math.abs(Number(couponUseRow.discount_applied) - requotedCouponDiscount) > 0.001
    ) {
      couponUseSync = { id: couponUseRow.id, discount_applied: requotedCouponDiscount };
    }
    const shipping = before.shipping;
    let tip = before.tip;
    const pct = Number(order.tip_value ?? 0);
    if (order.tip_type === 'percentage' && pct > 0) {
      tip = Math.round(((subtotal + tax) * (pct / 100) + Number.EPSILON) * 100) / 100;
    }
    const after: ItemChangesTotals = {
      subtotal,
      discount,
      tax,
      tip: roundMoney2(tip),
      shipping,
      grand_total: roundMoney2(
        Math.max(0, subtotal + tax + shipping + tip - discount),
      ),
    };

    // Version = updated_at + huella del resumen (totales y, por línea, acción,
    // cantidad, efecto en cocina y montos de precio/descuento resultantes):
    // si precios o estado cambian entre preview y apply, apply lo rechaza.
    const priceByKey = new Map<string, [number, number]>();
    for (const r of resulting) {
      priceByKey.set(`existing:${r.line.id}`, [r.base, r.discount ?? 0]);
    }
    for (const a of adds) {
      priceByKey.set(`add:${a.index}`, [a.resolution.totalPrice, a.discount]);
    }
    const version = this.resolveVersion(
      updatedAtIso,
      after,
      lines,
      priceByKey,
      opts.expectedVersion,
    );

    const canApply =
      lines.every((l) => !l.blocked) &&
      awaitingChoice.size === 0 &&
      planBlock == null;

    return {
      preview: {
        order_id: orderId,
        version,
        can_apply: canApply,
        lines,
        totals: { before, after },
        warnings: [...new Set(warnings)],
      },
      order,
      emptied,
      removes,
      updates,
      reprices,
      adds,
      details,
      detailsOnly: false,
      storedNotes,
      ticketsByLine,
      discountOverride,
      promotionSync,
      couponUseSync,
      rewardClaim,
      planBlock,
      blockedCodes,
      allowOversell,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** QUI-1512 — descarta lo que queda igual: sin cambio real no hay hoja. */
  private planDetails(
    dto: OrderItemChangesDto,
    lineById: Map<number, any>,
    currentOrderNote: string | null,
  ): KitchenDetailChanges {
    const lines: KitchenLineDetailChange[] = [];
    for (const d of dto.details ?? []) {
      const l = lineById.get(d.order_item_id);
      if (!l) {
        throw this.invalid(
          `La línea #${d.order_item_id} no existe en la orden o ya está cancelada`,
        );
      }
      const note = { before: visibleNote(l.notes), after: visibleNote(d.notes) };
      const takeaway = { before: l.is_takeaway === true, after: d.is_takeaway === true };
      const change: KitchenLineDetailChange = {
        order_item_id: l.id,
        ...(d.notes !== undefined && note.before !== note.after && { note }),
        ...(d.is_takeaway != null && takeaway.before !== takeaway.after && { takeaway }),
      };
      if (change.note || change.takeaway) lines.push(change);
    }
    const order_note = {
      before: currentOrderNote?.trim() || null,
      after: dto.order_notes?.trim() || null,
    };
    return {
      lines,
      ...(dto.order_notes !== undefined &&
        order_note.before !== order_note.after && { order_note }),
    };
  }

  /** `updated_at` + huella del resumen; si no es la que vio la persona, se rechaza. */
  private resolveVersion(
    updatedAtIso: string,
    totals: ItemChangesTotals,
    lines: ItemChangesPreviewLine[],
    priceByKey: Map<string, [number, number]>,
    expected: string | undefined,
  ): string {
    const fingerprint = createHash('sha1')
      .update(
        JSON.stringify({
          totals,
          lines: lines.map((l) => [
            l.key,
            l.action,
            l.quantity_after,
            l.kitchen_effect,
            ...(priceByKey.get(l.key) ?? [0, 0]),
          ]),
        }),
      )
      .digest('hex')
      .slice(0, 16);
    const version = `${updatedAtIso}|${fingerprint}`;
    if (expected !== undefined && expected !== version) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_STATE_001,
        'Los precios o el estado de la orden cambiaron; revisa el resumen y vuelve a confirmar',
      );
    }
    return version;
  }

  /**
   * `tax_amount_item` re-tasado de una línea (impuesto de UNA unidad de
   * precio): `impuesto_de_línea / (total_price / unit_price)`, igual que el
   * kernel del editor. `null` = la línea no lo usa (no se escribe).
   */
  private retaxedTaxAmountItem(l: any, base: number, taxTotal: number): number | null {
    return retaxedTaxAmountItem(l, base, taxTotal);
  }

  /** QUI-1311 — cómo sigue una orden sin ítems activos; `null` = se edita como
   * siempre. Solo consulta las líneas si no se puede editar tal como está. */
  private async resolveEmptiedMode(db: any, order: any): Promise<EmptiedMode | null> {
    const inNewOrder = continuesInNewOrder(order.payments);
    if (
      EDITABLE_ORDER_STATES.includes(order.state) && !inNewOrder && order.payment_form !== '2'
    ) return null;
    const order_items = await db.order_items.findMany({
      where: { order_id: order.id },
      select: { cancelled_at: true, quantity: true, refunded_qty: true },
    });
    if (!isEmptiedReopen({ ...order, order_items })) return null;
    return inNewOrder ? 'new_order' : 'same_order';
  }

  private async isEmptiedInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ): Promise<boolean> {
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        id: true,
        state: true,
        payment_form: true,
        payments: {
          select: {
            state: true,
            paid_at: true,
            store_payment_method: {
              select: { system_payment_method: { select: { type: true, processing_mode: true } } },
            },
          },
        },
      },
    });
    return order != null && (await this.resolveEmptiedMode(tx, order)) != null;
  }

  /** Mismas reglas que el botón «Modificar» (`canReopenEmptiedOrder`). */
  private async assertReopenable(db: any, order: any): Promise<void> {
    if (isCreditSaleWithAbono(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_EDIT_CREDIT_PAID_001);
    }
    const [refunds, lodging_folio, reopenInvoiceBlock, undeliveredDispatchNote, openServiceSession, links] = await Promise.all([
      db.refunds.findMany({
        where: { order_id: order.id },
        select: { state: true, amount: true, payment_id: true, notes: true },
      }),
      db.lodging_folios.findFirst({ where: { order_id: order.id }, select: { id: true } }),
      findReopenInvoiceBlock(db, order.id),
      hasUndeliveredDispatchNote(db, order.id),
      hasOpenServiceSession(db, order.id),
      findOrderLinks(db, order.id),
    ]);
    const snapshot: OrderActionSnapshot = {
      ...order, refunds, lodging_folio, reopenInvoiceBlock, undeliveredDispatchNote,
      openServiceSession, continues_in: links.continues_in,
    };
    const verdict = canReopenEmptiedOrder(snapshot);
    if (!verdict.enabled) {
      throw new VendixHttpException(
        findErrorCodeEntry(verdict.reason ?? '') ?? ErrorCodes.ORD_EDIT_NOT_ALLOWED_001,
      );
    }
  }

  /** La orden como queda tras `reopenEmptiedOrderInTx`: sin descuento ni
   * propina, y con el envío que ya tenía. */
  private asReopened(order: any): any {
    return {
      ...order,
      state: 'created',
      subtotal_amount: 0,
      discount_amount: 0,
      tax_amount: 0,
      tip_amount: null,
      tip_type: null,
      tip_value: null,
      grand_total: Number(order.shipping_cost ?? 0),
    };
  }

  /** La orden que creará `createContinuationOrderInTx`, para el resumen previo. */
  private asNewOrder(order: any, openTable: { id: number } | null): any {
    return {
      ...this.asReopened({ ...order, shipping_cost: 0 }),
      state: openTable ? 'draft' : 'created',
      delivery_type: continuationDeliveryType(order.delivery_type, openTable != null),
      table_sessions: openTable ? [openTable] : [],
      payments: [],
      order_promotions: [],
      coupon_id: null,
      coupon_code: null,
      created_at: new Date(),
    };
  }

  /** Mensaje propio de edición (el de cancelar un ítem no aplica a add/update). */
  private editBlockMessage(
    reason: 'paid' | 'terminal_state' | undefined,
    state: string,
  ): string {
    return reason === 'paid'
      ? 'No se pueden modificar los productos de una orden ya cobrada'
      : `No se pueden modificar los productos de una orden en estado '${state}'`;
  }

  /**
   * Tasa (fracción) de una línea SIN filas `order_item_taxes` (custom del POS):
   * `tax_rate` si existe; si no, impuesto / (total_price − discount_amount),
   * porque el impuesto persistido ya está sobre la base descontada.
   */
  private impliedRateOfRowlessLine(l: any): number {
    return impliedRateOfRowlessLine(l);
  }

  /**
   * Impuesto de línea tal como lo leerá `recalcOrderTotalsFromActiveLinesInTx`
   * (`resolveOrderLineTaxTotal` sobre lo persistido): para líneas sin filas es
   * `tax_amount_item` REDONDEADO × unidades, que puede diferir en centavos del
   * impuesto exacto. Con filas, o sin `tax_amount_item`, queda el exacto.
   */
  private persistedLineTax(
    l: any,
    quantity: number,
    taxAmountItem: number | null,
    rowCount: number,
    exact: number,
  ): number {
    return persistedLineTax(l, quantity, taxAmountItem, rowCount, exact);
  }

  /** Tarifa (fracción) de una fila de impuesto; misma regla del kernel del editor. */
  private rateOfTaxRow(t: any, base: number): number {
    return rateOfTaxRow(t, base);
  }

  /**
   * Plan fiscal de una línea persistida (snapshot), vía el mismo
   * `preservePersistedOrderLine` del editor; con `base` distinta se reescala
   * a la nueva base PRE-descuento (el kernel reconstruye el impuesto como
   * `tarifa × base`).
   */
  private plannedLineOfRow(l: any, base: number): PlannedOrderLine {
    const kept = this.ordersService.preservePersistedOrderLine(
      {
        product_id: l.product_id,
        product_variant_id: l.product_variant_id,
        quantity: l.quantity,
        weight: l.weight,
        unit_price: l.unit_price,
        final_unit_price: l.final_unit_price,
        applied_price_tier_id: l.applied_price_tier_id,
      },
      l.price_unit_quantity,
      [l],
    );
    const rows: any[] = l.order_item_taxes ?? [];
    const planned: PlannedOrderLine = kept ?? {
      unit_price: Number(l.unit_price ?? 0),
      total_price: Number(l.total_price ?? 0),
      tax_rate: l.tax_rate == null ? null : Number(l.tax_rate),
      tax_amount_item: l.tax_amount_item == null ? null : Number(l.tax_amount_item),
      final_unit_price: Number(l.final_unit_price ?? l.unit_price ?? 0),
      line_tax_total: rows.reduce((sum, t) => sum + Number(t.tax_amount ?? 0), 0),
      taxes: rows.map((t) => ({
        tax_rate_id: t.tax_rate_id ?? null,
        tax_name: t.tax_name ?? '',
        tax_rate: Number(t.tax_rate ?? 0),
        tax_amount: Number(t.tax_amount ?? 0),
        tax_type: (t.tax_type ?? null) as string | null,
        is_compound: t.is_compound ?? false,
        is_inclusive: t.is_inclusive ?? false,
      })),
      source: 'preserved_snapshot',
    };
    const oldTotal = Number(l.total_price ?? 0);
    if (rows.length === 0) {
      // Línea sin filas: el kernel toma `line_tax_total` como impuesto
      // PRE-descuento, pero el persistido ya está descontado. Se reconstruye
      // con la tasa implícita sobre la base pre-descuento.
      return {
        ...planned,
        total_price: base,
        line_tax_total: roundMoney2(base * this.impliedRateOfRowlessLine(l)),
      };
    }
    if (Math.abs(base - oldTotal) < 0.0001) return planned;
    return {
      ...planned,
      total_price: base,
      line_tax_total:
        oldTotal > 0 ? roundMoney2(planned.line_tax_total * (base / oldTotal)) : 0,
    };
  }

  /** Plan fiscal PRE-descuento de una línea nueva (precio/impuesto de catálogo). */
  private plannedLineOfAdd(
    res: ReturnType<typeof resolveCatalogLine>,
  ): PlannedOrderLine {
    return {
      unit_price: res.unitBase,
      total_price: res.totalPrice,
      tax_rate: res.taxRate,
      tax_amount_item: res.taxAmountItem,
      final_unit_price: res.finalUnitPrice,
      line_tax_total: res.taxRows.reduce((sum, t) => sum + t.tax_amount, 0),
      taxes: res.taxRows.map(({ row, tax_amount }) => ({
        tax_rate_id: row.tax_rate_id,
        tax_name: row.name,
        tax_rate: Math.round((row.rate + Number.EPSILON) * 100000) / 100000,
        tax_amount,
        tax_type: row.tax_type as string | null,
        is_compound: false,
        is_inclusive: row.is_inclusive,
      })),
      source: 'custom_client',
    };
  }

  private validateChangeSet(dto: OrderItemChangesDto): void {
    const add = dto.add ?? [];
    const update = dto.update ?? [];
    const remove = dto.remove ?? [];
    const retier = dto.retier ?? [];
    const details = dto.details ?? [];
    if (
      add.length + update.length + remove.length + retier.length + details.length === 0 &&
      dto.order_notes === undefined
    ) {
      throw this.invalid('No hay cambios para aplicar');
    }
    const dup = (ids: number[]) => new Set(ids).size !== ids.length;
    const updateIds = update.map((u) => u.order_item_id);
    const removeIds = remove.map((r) => r.order_item_id);
    const retierIds = retier.map((r) => r.order_item_id);
    const detailIds = details.map((d) => d.order_item_id);
    if (dup(updateIds) || dup(removeIds) || dup(retierIds) || dup(detailIds)) {
      throw this.invalid('Hay líneas repetidas en los cambios');
    }
    if (updateIds.some((id) => removeIds.includes(id))) {
      throw this.invalid('Una línea no puede estar en update y remove a la vez');
    }
    if (detailIds.some((id) => removeIds.includes(id))) {
      throw this.invalid('Una línea que se quita no puede cambiar de nota a la vez');
    }
    if (retierIds.some((id) => updateIds.includes(id) || removeIds.includes(id))) {
      throw this.invalid(
        'Una línea no puede cambiar de tarifa y de cantidad (o quitarse) a la vez',
      );
    }
  }

  private firstBlock(plan: ItemChangesPlan): VendixHttpException {
    if (plan.planBlock) return plan.planBlock;
    const line = plan.preview.lines.find((l) => l.blocked);
    if (line) {
      const code = plan.blockedCodes.get(line.key);
      const def = findErrorCodeEntry(code) ?? ErrorCodes.ORD_ITEM_CHANGES_INVALID_001;
      return new VendixHttpException(def, line.blocked_reason ?? undefined, {
        key: line.key,
        order_item_id: line.order_item_id,
      });
    }
    const pending = plan.preview.lines.find((l) => l.requires_cancellation_type);
    return this.invalid(
      pending
        ? `Elige reutilizar o desechar los insumos de "${pending.product_name}" antes de quitarlo`
        : 'Los cambios no se pueden aplicar',
    );
  }

  private invalid(message: string): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.ORD_ITEM_CHANGES_INVALID_001,
      message,
    );
  }

  private requireContext(): { storeId: number; userId?: number } {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { storeId: ctx.store_id, userId: ctx.user_id };
  }

  /** Mismo patrón que `OrdersService.reserveOrderItemStrict` (allocator + absorbShortfall). */
  private async reserveUnits(
    item: {
      product_id: number;
      product_variant_id: number | null;
      product_name: string;
    },
    required: number,
    orderId: number,
    storeId: number,
    userId: number | undefined,
    tx: Prisma.TransactionClient,
    allowOversell: boolean,
    warnings: InsufficientStockItem[],
  ): Promise<void> {
    const allocation = await this.sellableStockAllocator.allocateForLine(
      storeId,
      item.product_id,
      item.product_variant_id ?? undefined,
      required,
      [],
      tx,
      { orderId: orderId },
    );
    let slices = allocation.slices;
    if (allocation.shortfall > 0) {
      if (!allowOversell) {
        throw new VendixHttpException(
          ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
          `No hay existencias suficientes de ${item.product_name}.`,
          {
            items: [
              {
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                product_name: item.product_name,
                kind: 'product',
                requested: required,
                available: allocation.available,
              },
            ],
          },
        );
      }
      // Faltante absorbido por sobreventa: no bloquea, pero no es silencioso.
      this.logger.warn(
        `Sobreventa absorbida order=${orderId} product=${item.product_id} variant=${item.product_variant_id ?? 'null'}: pedido=${required} disponible=${allocation.available}`,
      );
      warnings.push({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id,
        product_name: item.product_name,
        kind: 'product',
        requested: required,
        available: allocation.available,
      });
      const fallbackLocationId =
        allocation.slices[0]?.location_id ??
        allocation.restricted_location_ids?.[0] ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          item.product_id,
          item.product_variant_id ?? undefined,
          tx,
        ));
      slices = this.sellableStockAllocator.absorbShortfall(
        allocation,
        fallbackLocationId,
      );
    }
    for (const slice of slices) {
      await this.stockLevelManager.reserveStock(
        item.product_id,
        item.product_variant_id ?? undefined,
        slice.location_id,
        slice.quantity,
        'order',
        orderId,
        userId,
        !allowOversell,
        tx,
        undefined,
        false,
        undefined,
        allowOversell,
      );
    }
  }
}
