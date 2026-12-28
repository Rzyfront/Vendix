import { ConflictException, HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { costLayerUnits } from '../../../inventory/shared/helpers/cost-layer-units.helper';
import { restockAtSoldCost } from '../../../inventory/shared/helpers/restock-at-sold-cost.helper';
import { replacementNoteOf } from '../../shared/booked-sale-cost.util';
import { addReturnedCosts, returnedTotal, type CostExit } from '../../shared/cost-exit';
import { returnedLeafCost, returnedParts } from '../../shared/returned-parts.util';
import {
  OrderStockCommitService,
  soldCostOf,
  type SoldSerial,
} from '../../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../../inventory/shared/services/stock-validator.service';
import {
  restockStockLineAddons,
  restockedDecisionUnits,
} from '../../../kitchen-fire/addon-return';
import { resolveLineStockUnits } from '../../../products/services/packaging.util';
import { OrderHistoryService } from '../../order-history/order-history.service';
import {
  RETURN_DECISION_COST_EVENT,
  type ReturnDecisionCostEvent,
} from '../../shared/return-decision-cost.event';
import { lineConsumesOwnStock } from '../../utils/resolve-line-destination.util';
import type { CreateRefundDto } from '../dto/create-refund.dto';
import type {
  CreateReturnDecisionDto,
  DeliverReplacementDto,
  ReturnDecisionLineDto,
} from '../dto/return-decision.dto';
import { REFUNDABLE_ORDER_STATES, isPreDeliveryRefundState } from '../order-action-policy.util';
import { lockOrderLifecycle } from '../order-lifecycle-lock.util';
import { assertComboRestockSupported } from '../utils/combo-restock.util';
import {
  limitsForLine,
  loadUnitsBackByNote,
  type UnitsBackByNote,
} from '../utils/return-decision-limits.util';
import { isMoneyDecision, returnVersion } from '../utils/return-decision.util';
import { REFUND_LEDGER_STATES } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { ReturnedMoneyService } from './returned-money.service';

const USER = { select: { id: true, first_name: true, last_name: true } } as const;

const DECISION_INCLUDE = {
  decided_by: USER,
  replaced_by: USER,
  refunds: { select: { state: true } },
  order_items: { select: { product_name: true, variant_sku: true, variant_attributes: true } },
} satisfies Prisma.order_return_decisionsInclude;

const ORDER_INCLUDE = {
  stores: { select: { organization_id: true } },
  order_items: {
    where: { cancelled_at: null },
    include: {
      products: {
        select: {
          id: true, track_inventory: true, product_type: true, is_combo: true,
          requires_serial_numbers: true,
        },
      },
      product_variants: { select: { id: true, track_inventory_override: true } },
    },
    orderBy: { id: 'asc' },
  },
  refunds: { select: { id: true, state: true, refund_items: true } },
  return_decisions: true,
} satisfies Prisma.ordersInclude;

type Order = Prisma.ordersGetPayload<{ include: typeof ORDER_INCLUDE }>;
type Line = Order['order_items'][number];
type Tx = Prisma.TransactionClient;
type Decision = Prisma.order_return_decisionsGetPayload<{ include: typeof DECISION_INCLUDE }>;

export interface ReturnLineOptions {
  order_item_id: number;
  available: number;
  returnable: number;
  decidable: number;
  held: number;
  pending_replacement: number;
  /** Ya se entregó: se puede reponer o lo puede asumir el cliente. */
  is_delivered: boolean;
  /** Existencias para reponer, en unidades vendidas. `null` si no limitan o no se saben antes. */
  replaceable: number | null;
  is_serialized: boolean;
  serials_per_unit: number;
  /** Seriales que tiene el cliente. */
  sold_serials: SoldSerial[];
  /** Seriales que se pueden entregar. */
  available_serials: SoldSerial[];
}

/** Lo que falta publicar cuando la transacción ya quedó. */
interface AfterCommit {
  stock: Array<() => void>;
  costs: ReturnDecisionCostEvent[];
}

/**
 * QUI-1402 — la persona decide qué se hace con cada producto devuelto. El dinero sigue
 * por el reembolso de siempre; aquí se registra la decisión y se mueve la mercancía de lo
 * que no devuelve dinero. Reponer y «el cliente lo asume» no tocan venta, pagos,
 * impuestos ni cartera.
 */
@Injectable()
export class ReturnDecisionService {
  private readonly logger = new Logger(ReturnDecisionService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly refundFlow: RefundFlowService,
    private readonly returnedMoney: ReturnedMoneyService,
    private readonly stockCommit: OrderStockCommitService,
    private readonly stockLevels: StockLevelManager,
    private readonly allocator: SellableStockAllocator,
    private readonly validator: StockValidatorService,
    private readonly serialRules: SerialNumberEnforcementService,
    private readonly serials: InventorySerialNumbersService,
    private readonly history: OrderHistoryService,
    private readonly events: EventEmitter2,
  ) {}

  async getOptions(orderId: number) {
    const db = this.prisma as unknown as Tx;
    const order = await this.load(db, orderId);
    const [by_note, { allowOversell }] = await Promise.all([
      loadUnitsBackByNote(db, order),
      this.validator.resolveInventoryPolicy(order.store_id),
    ]);
    const lines = await Promise.all(
      order.order_items.map(async (line): Promise<ReturnLineOptions> => {
        const is_serialized = line.products?.requires_serial_numbers === true;
        const units = this.stockUnits(line, 1);
        const own_stock =
          line.product_id != null &&
          line.products?.is_combo !== true &&
          line.products?.product_type === 'physical' &&
          (line.product_variants?.track_inventory_override ?? line.products?.track_inventory) === true;
        const levels = own_stock
          ? await this.allocator.getSellableLevels(
              order.store_id, line.product_id!, line.product_variant_id ?? undefined,
            )
          : null;
        return {
          order_item_id: line.id,
          ...limitsForLine(order, line, by_note),
          is_delivered: this.isDelivered(order, line),
          // Con «Permitir sobreventa» faltar existencias no frena reponer; un serial sí hace falta.
          replaceable: levels && (is_serialized || !allowOversell)
            ? Math.floor(
                levels.reduce((sum, row) => sum + Math.max(0, row.quantity_available), 0) / units,
              )
            : null,
          is_serialized,
          serials_per_unit: is_serialized ? units : 0,
          sold_serials: is_serialized ? await this.soldSerials(db, line.id) : [],
          available_serials:
            is_serialized && levels?.length
              ? await db.inventory_serial_numbers.findMany({
                  where: {
                    product_id: line.product_id!,
                    product_variant_id: line.product_variant_id,
                    status: 'in_stock',
                    location_id: { in: levels.map((row) => row.location_id) },
                  },
                  select: { id: true, serial_number: true },
                  orderBy: { created_at: 'asc' },
                  take: 200,
                })
              : [],
        };
      }),
    );
    return {
      version: returnVersion(order.return_decisions, order.refunds),
      is_open: REFUNDABLE_ORDER_STATES.includes(order.state),
      lines,
    };
  }

  /** Lo decidido en el pedido, lo más reciente primero. */
  async list(orderId: number): Promise<Decision[]> {
    const own = await this.prisma.orders.findFirst({ where: { id: orderId }, select: { id: true } });
    if (!own) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    return this.decisionsOf(orderId);
  }

  async decide(orderId: number, dto: CreateReturnDecisionDto, user: { id: number }) {
    const own = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, subtotal_amount: true },
    });
    if (!own) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    if (await this.isRecorded(orderId, dto.request_key)) return this.result(orderId, dto, true);

    const of = (decision: string) => dto.lines.filter((line) => line.decision === decision);
    const refund = of('refund');
    const credit = of('store_credit');
    const partial = of('partial_refund');
    const goods = dto.lines.filter((line) => !isMoneyDecision(line.decision));
    if (partial.length > 0 !== !!dto.partial) {
      throw new VendixHttpException(ErrorCodes.REF_VALIDATE_001, 'Escribe cuánto dinero se devuelve.');
    }
    if (partial.length > 0 && refund.length + credit.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        'Devuelve una parte del dinero en una devolución aparte.',
      );
    }
    if (refund.length > 0 && !dto.money?.refund_method) {
      throw new VendixHttpException(ErrorCodes.REF_VALIDATE_001, 'Elige cómo sale el dinero.');
    }

    // Lo primero que mueve dinero lleva también lo que no lo mueve: queda todo o nada.
    const after: AfterCommit = { stock: [], costs: [] };
    let is_recorded = false;
    let attempt_id: number | null = null;
    let money_error: string | null = null;
    const record = (lines: ReturnDecisionLineDto[]) => async (tx: Tx, money: { id: number } | null) => {
      after.stock = [];
      after.costs = [];
      attempt_id = null;
      attempt_id = await this.record(
        tx, orderId, dto, lines, money?.id ?? null, user.id, after, !is_recorded,
      );
    };
    const saved = () => {
      is_recorded = true;
      this.publish(after);
    };
    const last_refund_id = partial.length > 0 ? await this.lastRefundId(orderId) : 0;
    try {
      if (partial.length > 0) {
        await this.returnedMoney
          .refund(orderId, { ...dto.partial!, reason: dto.reason }, user, record(goods))
          .then((money) => {
            // La pasarela no lo confirmó: la persona tiene que saberlo.
            if ('message' in money && money.message) money_error = String(money.message);
          });
      } else if (refund.length + credit.length === 0) {
        await this.prisma.$transaction((tx) => record(goods)(tx, null), {
          timeout: 20_000, maxWait: 5_000,
        });
      } else {
        let carried = goods;
        let is_first = true;
        for (const [lines, method] of [
          [refund, dto.money?.refund_method],
          [credit, 'store_credit'],
        ] as const) {
          if (lines.length === 0) continue;
          await this.refundFlow.createRefund(
            orderId,
            {
              items: lines.map((line) => ({
                order_item_id: line.order_item_id,
                quantity: line.quantity,
                inventory_action: line.inventory_action,
                location_id: line.location_id,
                route_returned_quantity: line.route_returned_quantity,
                reason: line.reason,
                bank_account_id:
                  method === 'bank_transfer' ? dto.money?.bank_account_id : undefined,
              })),
              // Cada reembolso lleva el envío de sus productos; la propina sale una sola vez.
              include_shipping: dto.money?.include_shipping === true,
              tip_mode: is_first ? (dto.money?.tip_mode ?? 'none') : 'none',
              ...(is_first && dto.money?.tip_amount !== undefined
                ? { tip_amount: dto.money.tip_amount }
                : {}),
              refund_method: method!,
              reason: dto.reason,
              notes: dto.notes,
              confirm_voided_payment: dto.money?.confirm_voided_payment,
              // QUI-1398 — la respuesta vale para toda la devolución; cada reembolso lleva
              // los intereses de sus productos.
              interest_owed: dto.money?.interest_owed,
              interest_paid: dto.money?.interest_paid,
              interest_seen:
                method === 'store_credit'
                  ? dto.money?.credit_interest_seen
                  : dto.money?.interest_seen,
            },
            record([...lines, ...carried]),
            Number(own.subtotal_amount),
          );
          saved();
          carried = [];
          is_first = false;
        }
      }
      if (!is_recorded) saved();
    } catch (error) {
      // ¿Quedó lo de este envío y solo falló el dinero, o no quedó nada?
      if (!is_recorded && !(await this.isSaved(attempt_id))) {
        // Otro envío igual llegó primero: este no movió nada.
        if (await this.isRecorded(orderId, dto.request_key)) return this.result(orderId, dto, true);
        throw error;
      }
      if (!is_recorded) saved();
      if (!(error instanceof HttpException)) this.logger.error(`Order #${orderId} return: ${error}`);
      money_error = error instanceof HttpException ? error.message : 'El dinero no salió.';
    }
    if (partial.length > 0) await this.linkPartialRefund(orderId, dto.request_key, last_refund_id);
    return this.result(orderId, dto, false, money_error);
  }

  /** El reembolso de siempre, dejando registrado lo que eligió la persona (Vex). */
  refund(
    orderId: number,
    dto: CreateRefundDto,
    choice: { decision: 'refund' | 'store_credit'; request_key: string },
    user: { id: number },
  ) {
    const after: AfterCommit = { stock: [], costs: [] };
    return this.refundFlow.createRefund(orderId, dto, async (tx, money) => {
      await this.record(
        tx,
        orderId,
        { request_key: choice.request_key, reason: dto.reason, notes: dto.notes },
        dto.items.map((item) => ({
          order_item_id: item.order_item_id,
          quantity: item.quantity,
          decision: choice.decision,
          inventory_action: item.inventory_action,
          location_id: item.location_id,
        })),
        money.id,
        user.id,
        after,
        true,
      );
    });
  }

  /** Entrega una reposición que quedó pendiente. */
  async deliver(
    orderId: number,
    decisionId: number,
    dto: DeliverReplacementDto,
    user: { id: number },
  ) {
    const after: AfterCommit = { stock: [], costs: [] };
    await this.prisma.$transaction(async (tx) => {
      const { order, row, line } = await this.lockPending(tx, orderId, decisionId);
      if (!REFUNDABLE_ORDER_STATES.includes(order.state) || !line) {
        throw new VendixHttpException(ErrorCodes.RET_DECISION_CHANGED_001);
      }
      const replaced = await this.replace(tx, order, line, row.quantity, {
        serial_ids: dto.replacement_serial_ids, user_id: user.id, after,
      });
      await tx.order_return_decisions.update({
        where: { id: row.id },
        data: {
          replacement_status: 'delivered',
          replacement_cost: replaced.total_cost + replaced.untracked_cost,
          replacement_serials: csv(replaced.serials),
          replacement_at: new Date(),
          replacement_by_user_id: user.id,
        },
      });
      this.queueCost(after, order, row.id, 'delivered', replaced.total_cost, user.id);
      await this.historyOf(tx, order, 'replacement_delivered', user.id, {
        decision_id: row.id, product_name: line.product_name, quantity: row.quantity,
      });
    }, { timeout: 20_000, maxWait: 5_000 });
    this.publish(after);
    return this.list(orderId);
  }

  /** Ya no se va a reponer: las unidades vuelven a quedar por decidir. */
  async cancel(orderId: number, decisionId: number, user: { id: number }) {
    await this.prisma.$transaction(async (tx) => {
      const { order, row, line } = await this.lockPending(tx, orderId, decisionId);
      await tx.order_return_decisions.update({
        where: { id: row.id },
        data: {
          replacement_status: 'cancelled',
          replacement_at: new Date(),
          replacement_by_user_id: user.id,
        },
      });
      if (line && row.inventory_action === 'no_return') {
        await this.relinkSerials(tx, line, row.returned_serials);
      }
      await this.historyOf(tx, order, 'replacement_cancelled', user.id, {
        decision_id: row.id, product_name: line?.product_name ?? null, quantity: row.quantity,
      });
    });
    return this.list(orderId);
  }

  // ─── REGISTRO ───────────────────────────────────────────────

  /** Registra las líneas y mueve la mercancía de las que no devuelven su dinero. */
  private async record(
    tx: Tx,
    orderId: number,
    dto: Pick<CreateReturnDecisionDto, 'request_key' | 'reason' | 'notes' | 'expected_version'>,
    lines: ReturnDecisionLineDto[],
    refund_id: number | null,
    user_id: number,
    after: AfterCommit,
    is_first: boolean,
  ): Promise<number> {
    const order = await this.lockAndLoad(tx, orderId);
    if (is_first) {
      if (order.return_decisions.some((row) => row.request_key === dto.request_key)) {
        throw new VendixHttpException(ErrorCodes.RET_DECISION_CHANGED_001);
      }
      const seen = returnVersion(
        order.return_decisions,
        order.refunds.filter((row) => row.id !== refund_id),
      );
      if (dto.expected_version && dto.expected_version !== seen) {
        throw new VendixHttpException(ErrorCodes.RET_DECISION_CHANGED_001);
      }
    }
    if (!REFUNDABLE_ORDER_STATES.includes(order.state)) {
      throw new VendixHttpException(ErrorCodes.REF_VALIDATE_001, 'Este pedido ya está cerrado.');
    }
    const by_note = await loadUnitsBackByNote(tx, order);
    const told: Prisma.InputJsonObject[] = [];
    let last_id = 0;
    for (const input of lines) {
      const line = order.order_items.find((row) => row.id === input.order_item_id);
      // Un reembolso antes de la entrega ya sacó la línea del pedido.
      if (!line && !isMoneyDecision(input.decision)) {
        throw new VendixHttpException(ErrorCodes.RET_DECISION_QUANTITY_001);
      }
      if (line && isMoneyDecision(input.decision)) {
        this.assertNotBackByHand(order, line, input, refund_id, by_note);
      }
      const moved = isMoneyDecision(input.decision)
        ? null
        : await this.moveGoods(tx, order, line!, input, by_note, dto.reason, user_id, after);
      // El reembolso puede cambiarla: lo que no salió de la tienda vuelve a la venta.
      const applied = isMoneyDecision(input.decision)
        ? order.refunds
            .find((refund) => refund.id === refund_id)
            ?.refund_items.find((item) => item.order_item_id === input.order_item_id)
        : undefined;
      const inventory_action = applied?.inventory_action ?? input.inventory_action;
      const row = await tx.order_return_decisions.create({
        data: {
          store_id: order.store_id,
          order_id: orderId,
          order_item_id: input.order_item_id,
          refund_id: isMoneyDecision(input.decision) || input.decision === 'partial_refund'
            ? refund_id
            : null,
          request_key: dto.request_key,
          decision: input.decision,
          quantity: input.quantity,
          reason: dto.reason,
          notes: dto.notes ?? null,
          inventory_action,
          location_id: inventory_action === 'no_return'
            ? null
            : (moved?.location_id ?? applied?.location_id ?? input.location_id ?? null),
          // Lo que no pasó por el inventario cuenta en los reportes, no en los asientos.
          returned_cost: moved ? moved.returned_cost + moved.untracked_cost : 0,
          returned_serials: moved?.returned_serials ?? null,
          decided_by_user_id: user_id,
          ...(input.decision === 'replace'
            ? moved?.replaced
              ? {
                  replacement_status: 'delivered',
                  replacement_cost: moved.replaced.total_cost + moved.replaced.untracked_cost,
                  replacement_serials: csv(moved.replaced.serials),
                  replacement_at: new Date(),
                  replacement_by_user_id: user_id,
                }
              : { replacement_status: 'pending' }
            : {}),
        },
      });
      last_id = row.id;
      if (!moved) continue;
      this.queueCost(
        after, order, row.id, 'returned', returnedTotal(moved.exits), user_id, moved.exits,
      );
      this.queueCost(after, order, row.id, 'delivered', moved.replaced?.total_cost ?? 0, user_id);
      told.push({
        decision_id: row.id,
        product_name: line!.product_name,
        quantity: input.quantity,
        decision: input.decision,
        inventory_action: input.inventory_action,
        replacement_status: row.replacement_status,
      });
    }
    if (told.length > 0) {
      await this.historyOf(tx, order, 'return_decided', user_id, {
        reason: dto.reason, refund_id, lines: told,
      });
    }
    return last_id;
  }

  /** Devolver el dinero no mete otra vez lo que ya volvió con una remisión hecha a mano. */
  private assertNotBackByHand(
    order: Order,
    line: Line,
    input: ReturnDecisionLineDto,
    refund_id: number | null,
    by_note: Map<number, UnitsBackByNote>,
  ): void {
    if (input.inventory_action === 'no_return' || !by_note.get(line.id)?.by_hand) return;
    // El reembolso de esta devolución ya está guardado: se mide sin él.
    const refunds = order.refunds.filter((row) => row.id !== refund_id);
    const { returnable } = limitsForLine({ ...order, refunds }, line, by_note);
    if (input.quantity > returnable) {
      throw new VendixHttpException(ErrorCodes.RET_DECISION_ALREADY_BACK_001, undefined, {
        order_item_id: line.id, returnable,
      });
    }
  }

  private async moveGoods(
    tx: Tx,
    order: Order,
    line: Line,
    input: ReturnDecisionLineDto,
    by_note: Map<number, UnitsBackByNote>,
    reason: string,
    user_id: number,
    after: AfterCommit,
  ) {
    const limits = limitsForLine(order, line, by_note);
    // Una parte del dinero sin que vuelva el producto no mueve mercancía: vale antes de la
    // entrega y para lo que ya volvió con una remisión.
    if (input.decision === 'partial_refund' && input.inventory_action === 'no_return') {
      if (input.quantity > limits.available) {
        throw new VendixHttpException(ErrorCodes.RET_DECISION_QUANTITY_001, undefined, {
          order_item_id: line.id, available: limits.available,
        });
      }
      return {
        location_id: null, returned_cost: 0, exits: [], untracked_cost: 0, returned_serials: null,
        replaced: null,
      };
    }
    if (!this.isDelivered(order, line)) {
      throw new VendixHttpException(ErrorCodes.RET_DECISION_NOT_DELIVERED_001);
    }
    if (input.quantity > limits.decidable) {
      throw new VendixHttpException(
        ErrorCodes.RET_DECISION_QUANTITY_001,
        limits.decidable < limits.available
          ? `«${line.product_name}» ya volvió con una remisión: repónlo desde esa devolución.`
          : undefined,
        { order_item_id: line.id, available: limits.decidable },
      );
    }
    if (input.inventory_action !== 'no_return' && input.quantity > limits.held) {
      throw new VendixHttpException(ErrorCodes.RET_DECISION_ALREADY_BACK_001, undefined, {
        order_item_id: line.id, returnable: limits.held,
      });
    }
    // Lo que se repone sin que vuelva es primero lo que ya estaba en la tienda.
    const from_customer = Math.max(0, input.quantity - (limits.decidable - limits.held));
    const back = await this.takeBack(tx, order, line, input, from_customer, reason, user_id, after);
    const replaced =
      input.decision === 'replace' && input.replace_later !== true
        ? await this.replace(tx, order, line, input.quantity, {
            serial_ids: input.replacement_serial_ids, user_id, after,
          })
        : null;
    return { ...back, replaced };
  }

  // ─── MERCANCÍA ──────────────────────────────────────────────

  /**
   * Lo que devolvió el cliente: vuelve a la venta, queda como dañado o no volvió.
   * `untracked_cost` es el costo que llevaba la venta de lo que vuelve a venderse sin
   * pasar por el inventario. `exits` es la parte de `returned_cost` que se asienta, por la
   * salida que la sacó.
   */
  private async takeBack(
    tx: Tx,
    order: Order,
    line: Line,
    input: ReturnDecisionLineDto,
    /** De las que se reponen sin que vuelvan, las que todavía tiene el cliente. */
    from_customer: number,
    reason: string,
    user_id: number,
    after: AfterCommit,
  ): Promise<{
    location_id: number | null;
    returned_cost: number;
    exits: CostExit[];
    untracked_cost: number;
    returned_serials: string | null;
  }> {
    const nothing = {
      location_id: null, returned_cost: 0, exits: [], untracked_cost: 0, returned_serials: null,
    };
    const sold_cost = input.inventory_action === 'restock' ? soldCostOf(line, input.quantity) : 0;
    if (line.product_id == null) return { ...nothing, untracked_cost: sold_cost };
    if (input.inventory_action === 'no_return') {
      return input.decision === 'replace'
        ? { ...nothing, returned_serials: await this.dropReplacedSerials(tx, line, input, from_customer) }
        : nothing;
    }
    const is_restock = input.inventory_action === 'restock';
    const text = `Devolución del pedido ${order.order_number}: ${reason}`;
    if (line.products?.product_type === 'prepared' && line.skip_kds !== true) {
      if (!is_restock) return nothing;
      const back = await this.takeDishBack(tx, order, line, input.quantity, text, user_id, after);
      return back === null ? { ...nothing, untracked_cost: sold_cost } : { ...nothing, ...back };
    }
    if (is_restock) await assertComboRestockSupported(tx, line);
    const location_id = input.location_id
      ? await this.ownLocation(tx, input.location_id)
      : await this.stockLevels.getDefaultLocationForProduct(
          line.product_id, line.product_variant_id ?? undefined, tx,
        );
    // Nunca salió del inventario: no hay nada que devolverle.
    if (!lineConsumesOwnStock(line) && line.inventory_committed !== true) {
      const is_untracked = is_restock && (await this.stockCommit.consumedByLine(line, tx)).length === 0;
      return { ...nothing, location_id, untracked_cost: is_untracked ? sold_cost : 0 };
    }
    const quantity = this.stockUnits(line, input.quantity);
    const returned_serials = await this.takeSerialsBack(tx, line, quantity, input);
    let returned_cost = 0;
    const exits: CostExit[] = [];
    let untracked_cost = 0;
    if (is_restock) {
      const units_before = await this.unitsRestockedBefore(tx, line.id);
      const parts = await returnedParts(tx, line, input.quantity);
      const { moved, cost, costs } = await restockAtSoldCost(tx, this.stockLevels, parts, {
        product_id: line.product_id,
        variant_id: line.product_variant_id ?? undefined,
        location_id,
        quantity_change: quantity,
        reason: text,
        source_module: 'return_decision',
        user_id,
        create_movement: true,
        afterCommit: after.stock,
      });
      returned_cost = cost;
      addReturnedCosts(exits, parts.map((part) => part.exit), costs);
      if (!moved?.stock_level) untracked_cost = sold_cost;
      // Las adiciones vuelven con el producto: su costo también.
      returned_cost += await restockStockLineAddons(tx, this.stockLevels, {
        order_item_id: line.id,
        units: input.quantity,
        units_before,
        reason: text,
        source_module: 'return_decision',
        user_id,
        returned: { parts, exits },
        afterCommit: after.stock,
      });
    } else if (line.inventory_committed === true) {
      await this.stockLevels.recordDamagedReturn(
        {
          product_id: line.product_id,
          variant_id: line.product_variant_id ?? undefined,
          location_id,
          quantity,
          reason: text,
          user_id,
        },
        tx,
      );
    }
    return { location_id, returned_cost, exits, untracked_cost, returned_serials };
  }

  /**
   * Un plato no vuelve como plato: vuelven sus insumos, a lo que costaron. `null` si la
   * venta no sacó ninguno.
   */
  private async takeDishBack(
    tx: Tx,
    order: Order,
    line: Line,
    units: number,
    reason: string,
    user_id: number,
    after: AfterCommit,
  ): Promise<{ returned_cost: number; exits: CostExit[] } | null> {
    const leaves = await this.stockCommit.consumedByLine(line, tx);
    if (leaves.length === 0) return null;
    const before = await this.unitsRestockedBefore(tx, line.id);
    const parts = await returnedParts(tx, line, units);
    const exits: CostExit[] = [];
    const sold = Number(line.quantity);
    let returned_cost = 0;
    for (const leaf of leaves) {
      const share = (count: number) => Math.round((leaf.quantity * count) / sold);
      const quantity = share(Math.min(sold, before + units)) - share(before);
      if (quantity <= 0) continue;
      const { unit_cost, by_part } = await returnedLeafCost(tx, parts, leaf, leaf.unit_cost ?? 0);
      const location_id = await this.stockLevels.getDefaultLocationForProduct(
        leaf.product_id, leaf.product_variant_id ?? undefined, tx,
      );
      const moved = await this.stockLevels.updateStock(
        {
          product_id: leaf.product_id,
          variant_id: leaf.product_variant_id ?? undefined,
          location_id,
          quantity_change: quantity,
          movement_type: 'return',
          movement_unit_cost: unit_cost > 0 ? unit_cost : undefined,
          reason,
          source_module: 'return_decision',
          user_id,
          create_movement: true,
          validate_availability: false,
          afterCommit: after.stock,
        },
        tx,
      );
      // `updateStock(return)` no recrea la capa de costo.
      await tx.inventory_cost_layers.create({
        data: {
          organization_id: order.stores.organization_id,
          product_id: leaf.product_id,
          product_variant_id: leaf.product_variant_id,
          location_id,
          quantity_remaining: costLayerUnits(moved?.stock_level?.quantity_on_hand, quantity),
          unit_cost: new Prisma.Decimal(unit_cost),
          received_at: new Date(),
        },
      });
      returned_cost += quantity * unit_cost;
      addReturnedCosts(exits, parts.map((part) => part.exit), by_part.map((cost) => cost * quantity));
    }
    return { returned_cost, exits };
  }

  /** El serial que volvió deja de ser del cliente. */
  private async takeSerialsBack(
    tx: Tx,
    line: Line,
    quantity: number,
    input: ReturnDecisionLineDto,
  ): Promise<string | null> {
    const picked = await this.pickSerials(tx, line, quantity, input);
    for (const serial of picked) {
      await this.serials.returnSerial(serial.id, input.inventory_action === 'restock', tx);
    }
    await this.unlinkSerials(tx, line.id, picked);
    return csv(picked);
  }

  /**
   * El serial que se repone sin que vuelva deja de ser de la venta: una devolución posterior
   * es del que se entregó en su lugar. El de una unidad que ya estaba en la tienda salió de la
   * venta cuando volvió: el cliente conserva los demás.
   */
  private async dropReplacedSerials(
    tx: Tx,
    line: Line,
    input: ReturnDecisionLineDto,
    from_customer: number,
  ): Promise<string | null> {
    if (from_customer === 0) return null;
    const picked = await this.pickSerials(tx, line, this.stockUnits(line, from_customer), input);
    await this.unlinkSerials(tx, line.id, picked);
    return csv(picked);
  }

  /** Los seriales de esta devolución. Si el cliente tiene más, la persona dice cuáles. */
  private async pickSerials(
    tx: Tx,
    line: Line,
    quantity: number,
    input: ReturnDecisionLineDto,
  ): Promise<SoldSerial[]> {
    if (line.products?.requires_serial_numbers !== true) return [];
    const sold = await this.soldSerials(tx, line.id);
    // Una venta sin seriales registrados se devuelve igual que hoy.
    if (sold.length === 0) return [];
    const needed = Math.min(quantity, sold.length);
    const picked = input.returned_serial_ids?.length
      ? sold.filter((serial) => input.returned_serial_ids!.includes(serial.id))
      : sold;
    if (picked.length !== needed) {
      throw new VendixHttpException(
        ErrorCodes.RET_DECISION_SERIAL_001,
        needed === 1
          ? `Elige el serial de «${line.product_name}» que es de esta devolución.`
          : `Elige los ${needed} seriales de «${line.product_name}» que son de esta devolución.`,
        { order_item_id: line.id, needed },
      );
    }
    return picked;
  }

  private async unlinkSerials(tx: Tx, order_item_id: number, serials: SoldSerial[]) {
    if (serials.length === 0) return;
    await tx.sales_document_serials.deleteMany({
      where: {
        document_item_type: 'order_item',
        document_item_id: order_item_id,
        serial_number_id: { in: serials.map((serial) => serial.id) },
      },
    });
  }

  /** Ya no se repone: el serial que tenía el cliente vuelve a ser el de la venta. */
  private async relinkSerials(tx: Tx, line: Line, names: string | null) {
    if (!names || line.product_id == null) return;
    const kept = await tx.inventory_serial_numbers.findMany({
      where: {
        product_id: line.product_id, status: 'sold', serial_number: { in: names.split(SEPARATOR) },
      },
      select: { id: true },
    });
    for (const serial of kept) {
      await this.serials.linkToDocument(serial.id, 'order_item', line.id, tx);
    }
  }

  private async replace(
    tx: Tx,
    order: Order,
    line: Line,
    units: number,
    opts: { serial_ids?: number[]; user_id: number; after: AfterCommit },
  ) {
    if (line.product_id != null && (await this.serialRules.isSerialized(line.product_id, tx))) {
      const needed = this.stockUnits(line, units);
      if (new Set(opts.serial_ids ?? []).size !== needed) {
        throw new VendixHttpException(
          ErrorCodes.RET_DECISION_SERIAL_001,
          needed === 1
            ? `Elige el serial que entregas de «${line.product_name}».`
            : `Elige los ${needed} seriales que entregas de «${line.product_name}».`,
          { order_item_id: line.id, needed },
        );
      }
    }
    const replaced = await this.stockCommit
      .commitReplacement(
        line,
        units,
        {
          store_id: order.store_id,
          reason: replacementNoteOf(order.order_number),
          user_id: opts.user_id,
          serial_ids: opts.serial_ids,
          afterCommit: opts.after.stock,
        },
        tx,
      )
      .catch((error: unknown) => {
        const is_short =
          (error instanceof VendixHttpException &&
            error.errorCode === ErrorCodes.INV_STOCK_002.code) ||
          (error instanceof ConflictException && !(error instanceof VendixHttpException));
        if (!is_short) throw error;
        throw new VendixHttpException(
          ErrorCodes.RET_DECISION_STOCK_001,
          `No hay existencias para reponer «${line.product_name}». Elige otra opción o repónlo cuando llegue.`,
          { order_item_id: line.id },
        );
      });
    // El serial nuevo queda en la venta: su garantía y una devolución posterior lo leen de ahí.
    for (const serial of replaced.serials) {
      await this.serials.linkToDocument(serial.id, 'order_item', line.id, tx);
    }
    return replaced;
  }

  // ─── LECTURAS ───────────────────────────────────────────────

  private async load(db: Tx, orderId: number): Promise<Order> {
    const order = await db.orders.findFirst({ where: { id: orderId }, include: ORDER_INCLUDE });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    return order;
  }

  private async lockAndLoad(tx: Tx, orderId: number): Promise<Order> {
    // El cliente de la transacción no filtra por tienda: la orden se valida antes con él.
    const own = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { store_id: true },
    });
    if (!own) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    await lockOrderLifecycle(tx, orderId, own.store_id);
    return this.load(tx, orderId);
  }

  private async lockPending(tx: Tx, orderId: number, decisionId: number) {
    const order = await this.lockAndLoad(tx, orderId);
    const row = order.return_decisions.find((item) => item.id === decisionId);
    if (!row || row.replacement_status !== 'pending') {
      throw new VendixHttpException(ErrorCodes.RET_DECISION_PENDING_001);
    }
    return { order, row, line: order.order_items.find((item) => item.id === row.order_item_id) };
  }

  private async ownLocation(tx: Tx, id: number): Promise<number> {
    const own = await this.prisma.inventory_locations.findFirst({
      where: { id, is_active: true },
      select: { id: true },
    });
    if (!own) throw new VendixHttpException(ErrorCodes.INV_LOC_001);
    return own.id;
  }

  private isDelivered(order: Order, line: Line): boolean {
    return !isPreDeliveryRefundState(order.state) || line.delivered_at != null;
  }

  private stockUnits(line: Line, units: number): number {
    return resolveLineStockUnits(units, line.quantity, line.stock_units_consumed);
  }

  private async soldSerials(db: Tx, order_item_id: number): Promise<SoldSerial[]> {
    const links = await db.sales_document_serials.findMany({
      where: {
        document_item_type: 'order_item',
        document_item_id: order_item_id,
        serial: { status: 'sold' },
      },
      select: { serial: { select: { id: true, serial_number: true } } },
      orderBy: { id: 'asc' },
    });
    return links.map((link) => link.serial);
  }

  private async unitsRestockedBefore(tx: Tx, order_item_id: number): Promise<number> {
    const refunded = await tx.refund_items.findMany({
      where: {
        order_item_id,
        inventory_action: 'restock',
        refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
      },
      select: { quantity: true },
    });
    return (
      refunded.reduce((sum, row) => sum + Number(row.quantity), 0) +
      (await restockedDecisionUnits(tx, order_item_id, REFUND_LEDGER_STATES))
    );
  }

  private async isRecorded(order_id: number, request_key: string): Promise<boolean> {
    return !!(await this.prisma.order_return_decisions.findFirst({
      where: { order_id, request_key },
      select: { id: true },
    }));
  }

  private async isSaved(id: number | null): Promise<boolean> {
    return (
      id != null &&
      !!(await this.prisma.order_return_decisions.findFirst({ where: { id }, select: { id: true } }))
    );
  }

  private decisionsOf(order_id: number, request_key?: string): Promise<Decision[]> {
    return this.prisma.order_return_decisions.findMany({
      where: { order_id, ...(request_key ? { request_key } : {}) },
      include: DECISION_INCLUDE,
      orderBy: { id: 'desc' },
    });
  }

  private async result(
    orderId: number,
    dto: CreateReturnDecisionDto,
    is_repeated: boolean,
    money_error: string | null = null,
  ) {
    const decisions = await this.decisionsOf(orderId, dto.request_key);
    const missing = dto.lines
      .map((line) => line.order_item_id)
      .filter((id) => !decisions.some((row) => row.order_item_id === id));
    const refund_ids = [...new Set(decisions.flatMap((row) => row.refund_id ?? []))];
    const refunds = refund_ids.length
      ? await this.prisma.refunds.findMany({
          where: { id: { in: refund_ids } },
          select: {
            id: true, amount: true, state: true, refund_method: true, gateway_response: true,
          },
          orderBy: { id: 'asc' },
        })
      : [];
    const problems = [
      money_error,
      !money_error && refunds.some((row) => row.state === 'failed') ? 'El dinero no salió.' : null,
      missing.length ? await this.missingText(missing, is_repeated) : null,
    ].filter(Boolean);
    return { is_repeated, money_error: problems.join(' ') || null, decisions, refunds };
  }

  /** El saldo a favor sale después del dinero: si falla, sus productos siguen por decidir. */
  private async missingText(order_item_ids: number[], is_repeated: boolean): Promise<string> {
    const items = await this.prisma.order_items.findMany({
      where: { id: { in: order_item_ids } },
      select: { product_name: true },
    });
    const names = items.map((item) => `«${item.product_name}»`).join(', ');
    // En un reenvío, el primer envío puede estar guardándolo todavía.
    return is_repeated
      ? `Todavía no aparece registrado ${names}: revisa el pedido antes de repetir esa devolución.`
      : `Quedó sin registrar ${names}: haz esa devolución otra vez.`;
  }

  private async lastRefundId(order_id: number): Promise<number> {
    const last = await this.prisma.refunds.findFirst({
      where: { order_id }, select: { id: true }, orderBy: { id: 'desc' },
    });
    return last?.id ?? 0;
  }

  /** La pasarela crea su reembolso después de la decisión: aquí se unen. */
  private async linkPartialRefund(order_id: number, request_key: string, after_id: number) {
    try {
      const where = { order_id, request_key, decision: 'partial_refund', refund_id: null };
      if ((await this.prisma.order_return_decisions.count({ where })) === 0) return;
      const money = await this.prisma.refunds.findFirst({
        where: { order_id, id: { gt: after_id }, refund_items: { none: {} } },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      if (!money) return;
      await this.prisma.order_return_decisions.updateMany({ where, data: { refund_id: money.id } });
    } catch (error) {
      this.logger.error(`Order #${order_id}: partial refund not linked to its return: ${error}`);
    }
  }

  // ─── DESPUÉS DE GUARDAR ─────────────────────────────────────

  private queueCost(
    after: AfterCommit,
    order: Order,
    decision_id: number,
    movement: ReturnDecisionCostEvent['movement'],
    total_cost: number,
    user_id: number,
    cost_exits?: CostExit[],
  ): void {
    if (total_cost <= 0) return;
    after.costs.push({
      decision_id, movement, total_cost, user_id,
      ...(cost_exits ? { cost_exits } : {}),
      occurred_at: new Date(),
      order_number: order.order_number,
      organization_id: order.stores.organization_id,
      store_id: order.store_id,
    });
  }

  /** La devolución ya quedó: un aviso que falle no la deshace. */
  private publish(after: AfterCommit): void {
    const pending = [
      ...after.stock,
      ...after.costs.map((event) => () => this.events.emit(RETURN_DECISION_COST_EVENT, event)),
    ];
    after.stock = [];
    after.costs = [];
    for (const run of pending) {
      try {
        run();
      } catch (error) {
        this.logger.warn(`Return recorded; notification failed: ${(error as Error).message}`);
      }
    }
  }

  private historyOf(
    tx: Tx,
    order: Order,
    type: 'return_decided' | 'replacement_delivered' | 'replacement_cancelled',
    user_id: number,
    payload: Prisma.InputJsonObject,
  ) {
    return this.history.record(tx, {
      orderId: order.id,
      storeId: order.store_id,
      organizationId: order.stores.organization_id,
      type,
      actorUserId: user_id,
      payload,
    });
  }
}

const SEPARATOR = ', ';
const csv = (serials: SoldSerial[]): string | null =>
  serials.length ? serials.map((serial) => serial.serial_number).join(SEPARATOR) : null;
