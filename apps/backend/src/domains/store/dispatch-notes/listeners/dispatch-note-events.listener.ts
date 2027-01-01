import { Injectable, Logger } from '@nestjs/common';
import { OnEvent, EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  serial_status_enum,
  sales_document_item_type_enum,
} from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  StockLevelManager,
  UpdateStockParams,
} from '../../inventory/shared/services/stock-level-manager.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { PurchaseOrdersService } from '../../orders/purchase-orders/purchase-orders.service';
import { ReceiptNoteItem } from '../../orders/purchase-orders/dto/receive-purchase-order.dto';
import {
  PurchaseOrderReceiveQueueService,
  PURCHASE_ORDER_RECEIVE_BATCH_SIZE,
} from '../../orders/purchase-orders/purchase-order-receive-queue.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import {
  isAnnexedReplacementNote,
  NOT_ANNEXED_REPLACEMENT_WHERE,
} from '../utils/return-replacement.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { resolveLineStockUnits } from '../../products/services/packaging.util';
import { loadComboLeaves } from '../../inventory/shared/helpers/combo-availability.helper';
import {
  restockAtSoldCost,
  type SoldLot,
} from '../../inventory/shared/helpers/restock-at-sold-cost.helper';
import { deliveryNoteOf } from '../../orders/shared/booked-sale-cost.util';
import {
  addReturnedCost,
  addReturnedCosts,
  returnedTotal,
  type CostExit,
  type ExitRef,
} from '../../orders/shared/cost-exit';
import {
  leftWithNote,
  returnedParts,
  type ReturnedLine,
  type ReturnedPart,
} from '../../orders/shared/returned-parts.util';
import { linesFreedByVoid, withReturnedUnits } from '../../inventory/shared/helpers/partially-dispatched-lines.helper';
import { runStockBatch, stockBatchOf } from '../../inventory/shared/helpers/stock-batch.helper';
import {
  LEFT_TO_DISPATCH_LINE_SELECT,
  LEFT_TO_DISPATCH_NOTE_SELECT,
  linesLeftToDispatch,
} from '../utils/pending-order-lines.util';
import { claimDeliveryRows } from '../../inventory/shared/helpers/stock-lock.helper';

/** Líneas por transacción al recibir: acota cuánto duran tomadas las filas. */
const RECEIVE_BATCH_LINES = 50;

/** Nota de los movimientos con que vuelve una devolución de cliente. */
const returnNoteOf = (dispatch_note_id: number): string =>
  `Customer return remisión #${dispatch_note_id}`;

/** Dónde buscar los movimientos de una remisión: la nota no tiene índice (QUI-1396). */
interface NoteWindow {
  organization_id?: number;
  AND?: Array<{ OR: Array<{ created_at: { gte: Date } | null }> }>;
}

/** Lo que mueve una línea de la remisión en el inventario. */
interface StockMove {
  item: any;
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  /** Línea del pedido de la que salió. */
  order_line: ReturnedLine | null;
}

/** QUI-1419 — unidades que vuelven de una misma salida. `exit` null: salió sin asiento. */
interface ReturnedLot extends SoldLot {
  exit: ExitRef | null;
}

interface DispatchNoteEvent {
  dispatch_note_id: number;
  dispatch_number: string;
  store_id: number;
  sales_order_id?: number | null;
  order_id?: number | null;
  /** See `DispatchNoteDeliveredEvent.defer_order_reconcile`. */
  defer_order_reconcile?: boolean;
  /** See `DispatchNoteDeliveredEvent.replayed`. */
  replayed?: boolean;
}

/** QUI-893 B3 — `dispatch_note.invoiced` carries the invoicer. */
interface DispatchNoteInvoicedEvent extends DispatchNoteEvent {
  user_id?: number;
  /** Off-route contra entrega: the balance is collected into user_id's drawer. */
  cod_cash_collection?: boolean;
}

interface DispatchNoteVoidedEvent extends DispatchNoteEvent {
  void_reason: string;
}

interface DispatchNoteReceivedEvent {
  dispatch_note_id: number;
  dispatch_number: string;
  store_id: number;
  direction: string;
  subtype: string;
  supplier_id?: number | null;
  related_dispatch_id?: number | null;
  from_location_id?: number | null;
  to_location_id?: number | null;
}

@Injectable()
export class DispatchNoteEventsListener {
  private readonly logger = new Logger(DispatchNoteEventsListener.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly stockLevelManager: StockLevelManager,
    // Canonical delivery-commit path. Routes every remisión delivery through
    // the single OrderStockCommitService so stock deduction behaves identically
    // to order-flow / POS (fix stock fantasma + doble descuento standalone).
    // Required in DI — OrderStockCommitModule is imported by DispatchNotesModule.
    private readonly orderStockCommit: OrderStockCommitService,
    // QUI-431 — optional so the existing unit spec (2-arg construction) keeps
    // compiling/working: when absent (tests), the serial side-effects no-op.
    private readonly serials?: InventorySerialNumbersService,
    // Fase 4 — optional (mismo motivo que `serials`): cuando falta (tests) los
    // eventos contables `dispatch_note.accounting.*` simplemente no se emiten.
    // En producción lo inyecta el EventEmitterModule global. Los nombres de
    // evento contable son DISTINTOS de dispatch_note.delivered/received/voided
    // para NO re-disparar estos mismos handlers de stock (evita bucle).
    private readonly eventEmitter?: EventEmitter2,
    // Order-first receipt bridge: when a purchase_receipt remisión carries a
    // purchase_order_id, the `received` handler delegates the canonical
    // stock-in / FIFO / UoM / IVA / accounting to PurchaseOrdersService.receive()
    // instead of doing its own stock_in. Optional so the existing unit spec
    // (3-arg construction) keeps compiling; when absent the delegation is a
    // logged no-op (never a silent double stock-in).
    private readonly purchaseOrdersService?: PurchaseOrdersService,
    // QUI-498 — SINGLE reconciler for the order ↔ remisión lifecycle. Optional
    // for the same reason as `serials` / `eventEmitter` / `purchaseOrdersService`:
    // the existing unit spec constructs with 3 args, so when absent (tests) the
    // order-state reconciliation and COD balance clearing simply no-op. In
    // production Nest injects it (OrderFlowModule is imported by
    // DispatchNotesModule). It replaces the old direct `checkAndUpdateOrderStatus`
    // updateMany: reconcileOrderFromDispatch derives the order state from its
    // remisiones + balance (POST-COMMIT) and applyDispatchCodPayment clears a COD
    // balance idempotently.
    private readonly orderFlowService?: OrderFlowService,
    // Dispatch events may run after the HTTP tenant context has unwound. The
    // order/KDS projection uses scoped Prisma, so restore the store context
    // explicitly instead of relying on the event emitter's async boundary.
    private readonly storeContextRunner?: StoreContextRunner,
    private readonly stockValidator?: StockValidatorService,
    // Recepción asíncrona por lotes: cuando la remisión de compra trae más de
    // 100 líneas, se encola en vez de llamar receive() en línea (504 / P2028).
    // Opcional por el mismo motivo que los demás (specs con pocos args).
    private readonly poReceiveQueue?: PurchaseOrderReceiveQueueService,
  ) {}

  /**
   * Resuelve el organization_id del contexto de request; si falta (p.ej. un
   * re-disparo fuera de request), cae a leer store.organization_id. Devuelve
   * null cuando no hay forma de resolverlo (el emisor contable se omite).
   */
  private async resolveOrgId(store_id: number): Promise<number | null> {
    const fromCtx = RequestContextService.getOrganizationId();
    if (fromCtx) return fromCtx;
    try {
      const store = await this.prisma.withoutScope().stores.findUnique({
        where: { id: store_id },
        select: { organization_id: true },
      });
      return store?.organization_id ?? null;
    } catch {
      return null;
    }
  }

  /**
   * QUI-1396 — dónde puede estar un movimiento de esta remisión: en su
   * organización y desde que la remisión existe. El día de margen cubre
   * diferencias de reloj o de zona; las filas sin fecha no se descartan.
   */
  private async movementsOfNoteWindow(note: {
    store_id: number;
    created_at: Date | null;
  }): Promise<NoteWindow> {
    const organization_id = await this.resolveOrgId(note.store_id);
    return {
      ...(organization_id ? { organization_id } : {}),
      ...(note.created_at
        ? {
            AND: [
              {
                OR: [
                  {
                    created_at: {
                      gte: new Date(note.created_at.getTime() - 86_400_000),
                    },
                  },
                  { created_at: null },
                ],
              },
            ],
          }
        : {}),
    };
  }

  /** Lo mismo para la remisión que se devuelve: es anterior, así que solo la organización. */
  private relatedNoteWindow(dispatch_note: { store_id: number }): Promise<NoteWindow> {
    return this.movementsOfNoteWindow({ store_id: dispatch_note.store_id, created_at: null });
  }

  /**
   * Token de idempotencia DELIMITADO de la recepción de una remisión.
   *
   * Espeja la convención `[VOID-REV#N]` que ya usa `reverseStockOnVoid`: sin
   * delimitadores, un `contains` de `remisión #1` casa también dentro de
   * `remisión #12`. Ese falso positivo hacía que los guards de idempotencia
   * cortaran la ejecución y `POST /store/dispatch-notes/:id/receive` respondiera
   * 200 sin recibir nada — y, en la reversa por anulación, disparara un
   * `stock_out` fantasma de mercancía que nunca entró.
   */
  private receiptTag(dispatchNoteId: number): string {
    return `[DN-RCP#${dispatchNoteId}]`;
  }

  /**
   * ¿El texto persistido (`notes` / `reason`) referencia DE VERDAD la remisión
   * `dispatchNoteId`?
   *
   * Prisma `contains` no tiene frontera de palabra, así que en los guards se usa
   * solo como PREFILTRO (barato y aprovecha el índice). La confirmación exacta
   * se hace acá:
   *  - token nuevo `[DN-RCP#N]`: substring exacto, ya viene delimitado;
   *  - marcador LEGADO (`remisión #N`, `Despacho remisión #N`): filas escritas
   *    antes de este cambio, cuando la glosa no llevaba token. Se valida con un
   *    lookahead negativo para que `#1` no case dentro de `#12`.
   *
   * El id es `number` (no hay inyección posible) y los marcadores son literales
   * de este archivo; se escapan igualmente para no depender de esa suposición.
   */
  private matchesDispatchMarker(
    text: string | null | undefined,
    dispatchNoteId: number,
    legacyMarker: string,
  ): boolean {
    if (!text) return false;
    if (text.includes(this.receiptTag(dispatchNoteId))) return true;
    const escaped = legacyMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${escaped}(?![0-9])`).test(text);
  }

  /**
   * ORDER-FIRST receipt delegation. When a purchase_receipt remisión carries a
   * purchase_order_id, the received goods must flow through the SINGLE canonical
   * engine — PurchaseOrdersService.receive() — which owns stock-in, FIFO/CPP
   * costing, UoM conversion (purchase_to_stock_factor), IVA lifecycle and the
   * `purchase_order.received` accounting. We never call updateStock for this
   * path (that would double the stock-in).
   *
   * Idempotency: receive() stamps its stock-in movements with reason
   * 'Purchase order receipt' (no "remisión #N"), so the top-level
   * inventory_movements guard cannot catch a re-fire of THIS path. We dedupe on
   * purchase_order_receptions instead: every delegation writes the remisión ref
   * (glosa legible + token `[DN-RCP#N]`) into the reception notes, and a re-fire
   * finds that reception and skips.
   *
   * Fallos de resolución de línea LANZAN (no `return`): el emisor
   * (`DispatchNoteFlowService.receive`) emite ANTES de comprometer el estado, así
   * que un throw deja la remisión `confirmed` y reintentable en vez de responder
   * 200 con la OC sin recibir.
   */
  private async delegatePurchaseReceiptToPurchaseOrder(
    dispatchNoteId: number,
    purchaseOrderId: number,
    items: Array<{
      id: number;
      lot_serial: string | null;
      product_id: number;
      product_variant_id: number | null;
      dispatched_quantity: number;
      // Línea EXACTA de la OC que liquida esta línea de recepción. Es la verdad
      // desde la migración que agregó la columna; `null` solo en remisiones
      // creadas antes de eso (camino legado por producto+variante más abajo).
      purchase_order_item_id: number | null;
      // QUI-425 — per-line pricing overrides persisted on the dispatch_note_item.
      // Prisma returns Decimal columns as Prisma.Decimal (null when unset).
      new_base_price?: Prisma.Decimal | null;
      new_profit_margin?: Prisma.Decimal | null;
    }>,
    dispatchNumber: string,
  ): Promise<{ po_receive_job_id?: string } | void> {
    if (!this.purchaseOrdersService) {
      this.logger.error(
        `[received] Dispatch note #${dispatchNumber}: PurchaseOrdersService not injected — cannot delegate PO-linked receipt (PO #${purchaseOrderId}). Skipping to avoid a wrong/duplicate stock-in.`,
      );
      return;
    }

    // Idempotency dedupe on purchase_order_receptions (see method doc).
    // El `contains` es solo PREFILTRO: casa el token delimitado nuevo O la glosa
    // legada, y `matchesDispatchMarker` confirma la frontera en JS.
    const receiptTag = this.receiptTag(dispatchNoteId);
    const legacyReceiptMarker = `remisión #${dispatchNoteId}`;
    const candidateReceptions = await this.prisma
      .withoutScope()
      .purchase_order_receptions.findMany({
        where: {
          purchase_order_id: purchaseOrderId,
          OR: [
            { notes: { contains: receiptTag } },
            { notes: { contains: legacyReceiptMarker } },
          ],
        },
        select: { id: true, notes: true },
      });
    const existingReception = candidateReceptions.find((r) =>
      this.matchesDispatchMarker(r.notes, dispatchNoteId, legacyReceiptMarker),
    );
    if (existingReception) {
      this.logger.warn(
        `[received] Dispatch note #${dispatchNumber}: PO reception already exists for ${legacyReceiptMarker} ${receiptTag} (reception #${existingReception.id}) — re-fire, skipping delegation`,
      );
      return;
    }

    const poItems = await this.prisma
      .withoutScope()
      .purchase_order_items.findMany({
        where: { purchase_order_id: purchaseOrderId },
        select: { id: true, product_id: true, product_variant_id: true },
      });
    // El findMany ya está acotado a `purchaseOrderId`, así que todo id presente
    // en este mapa pertenece por construcción a ESTA orden de compra.
    const poItemsById = new Map(poItems.map((p) => [p.id, p]));

    // QUI-1424 — los seriales escritos al confirmar son los que entran: sin
    // mandarlos, receive() no los conoce e inventa otros.
    const serialsByLine = await this.linkedSerialsByLine(items);

    const receiveItems: ReceiptNoteItem[] = [];
    for (const item of items) {
      let poLine: { id: number } | undefined;
      if (item.purchase_order_item_id != null) {
        // Camino canónico: la línea de OC viene FIJADA en la remisión.
        poLine = poItemsById.get(item.purchase_order_item_id);
        if (!poLine) {
          // Un id fijado que no resuelve contra la OC es corrupción de datos
          // (línea de otra orden, o borrada), no un miss blando: recibir "lo que
          // se parezca" descuadraría cantidades, costeo e IVA de la OC.
          throw new VendixHttpException(
            ErrorCodes.DISPATCH_NOTE_PO_LINE_UNRESOLVED,
            `Remisión #${dispatchNumber}: la línea fija purchase_order_item_id=${item.purchase_order_item_id} ` +
              `no pertenece a la orden de compra #${purchaseOrderId}. La recepción se aborta sin recibir nada.`,
            {
              dispatch_number: dispatchNumber,
              purchase_order_id: purchaseOrderId,
              purchase_order_item_id: item.purchase_order_item_id,
            },
          );
        }
      } else {
        // Camino LEGADO — remisiones creadas antes de que
        // `dispatch_note_items.purchase_order_item_id` existiera: se reconstruye
        // la línea por producto+variante. No puede desambiguar dos líneas de la
        // OC con el mismo producto/variante (colapsa sobre la primera).
        poLine = poItems.find(
          (p) =>
            p.product_id === item.product_id &&
            (p.product_variant_id ?? null) === (item.product_variant_id ?? null),
        );
        if (!poLine) {
          this.logger.error(
            `[received] Dispatch note #${dispatchNumber}: emparejamiento LEGADO (sin purchase_order_item_id) sin resultado — ` +
              `producto #${item.product_id} (variante ${item.product_variant_id ?? '—'}) no está en la OC #${purchaseOrderId} — línea omitida`,
          );
          continue;
        }
      }
      // dispatched_quantity is in PURCHASE units (same basis the direct receive
      // path uses); receive() applies purchase_to_stock_factor internally.
      const receiveItem: ReceiptNoteItem = {
        id: poLine.id,
        quantity_received: item.dispatched_quantity,
      };
      const receipt_serial_ids = serialsByLine.get(item.id);
      if (receipt_serial_ids) receiveItem.receipt_serial_ids = receipt_serial_ids;
      // QUI-425 — forward the operator's per-line price/margin override to
      // receive() ONLY when it was actually captured. Attaching the field
      // unconditionally would push receive() down its pricing path (recomputing
      // base_price/margin) even for plain receipts with no override, so we
      // replicate the frontend's "attach-only-if-defined" contract.
      if (item.new_base_price != null) {
        receiveItem.new_base_price = Number(item.new_base_price);
      }
      if (item.new_profit_margin != null) {
        receiveItem.new_profit_margin = Number(item.new_profit_margin);
      }
      receiveItems.push(receiveItem);
    }

    if (receiveItems.length === 0) {
      // Tras la resolución por id, cero líneas significa que la remisión no
      // tiene NADA recibible. Lanza en vez de `return`: un `return` acá era
      // exactamente el bug — HTTP 200 con la OC intacta en `approved`.
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_NOTHING_RECEIVABLE,
        `Remisión #${dispatchNumber}: ninguna de sus líneas resolvió contra la orden de compra #${purchaseOrderId} — ` +
          `no hay nada que recibir.`,
        { dispatch_number: dispatchNumber, purchase_order_id: purchaseOrderId },
      );
    }

    // Stamp the remisión ref so the reception is deduped on re-fire (above)
    // and the PO reception history is traceable back to the remisión document.
    // La glosa legible se mantiene para el operador; el token delimitado es lo
    // que leen los guards de idempotencia.
    const receiveNotes = `Recepción por ${legacyReceiptMarker} ${receiptTag}`;

    // > 100 líneas: receive() en línea haría un 504 (nginx 60 s) o P2028. Se
    // encola el job de lotes de 100 y el id viaja de vuelta al emisor
    // (`DispatchNoteFlowService.receive`) por el resultado del `emitAsync`.
    if (
      this.poReceiveQueue &&
      receiveItems.length > PURCHASE_ORDER_RECEIVE_BATCH_SIZE
    ) {
      const { job_id } = await this.poReceiveQueue.enqueueReceive(
        purchaseOrderId,
        { items: receiveItems, notes: receiveNotes },
        'event:dispatch_note.received',
      );
      this.logger.log(
        `[received] Dispatch note #${dispatchNumber}: ${receiveItems.length} line(s) > ${PURCHASE_ORDER_RECEIVE_BATCH_SIZE} — queued PO #${purchaseOrderId} receive job ${job_id}`,
      );
      return { po_receive_job_id: job_id };
    }

    await this.purchaseOrdersService.receive(purchaseOrderId, {
      items: receiveItems,
      notes: receiveNotes,
    });

    this.logger.log(
      `[received] Dispatch note #${dispatchNumber}: delegated ${receiveItems.length} line(s) to PurchaseOrdersService.receive(PO #${purchaseOrderId})`,
    );
  }

  // ─── CONFIRMED ──────────────────────────────────────────────
  /**
   * QUI-1127 fase 2 — a replacement remisión annexed to the ORIGINAL order
   * (destination `original_order`) carries `order_id` only so the order detail
   * lists it. It ships goods the customer already paid, at $0, and its lines
   * are not order lines: reservation, stock commit + COGS, order-line stamps,
   * kitchen projection, order reconcile, COD collection and the void release
   * must all treat it as STANDALONE. Returning the note with `order_id: null`
   * routes every branch below through the standalone path.
   */
  private async detachAnnexedReplacement<
    T extends {
      id: number;
      order_id: number | null;
      reason?: string | null;
      related_dispatch_id?: number | null;
    },
  >(note: T | null): Promise<T | null> {
    if (!note?.order_id) return note;
    // Cheap prefilter: only a replacement related to another remisión can be one.
    if (note.reason !== 'replacement_shipment' || !note.related_dispatch_id) {
      return note;
    }
    if (!(await isAnnexedReplacementNote(this.prisma, note.id))) return note;
    return { ...note, order_id: null };
  }

  @OnEvent('dispatch_note.confirmed')
  async handleConfirmed(event: DispatchNoteEvent) {
    try {
      const dispatch_note = await this.detachAnnexedReplacement(await this.prisma.dispatch_notes.findFirst({
        where: { id: event.dispatch_note_id },
        include: {
          dispatch_note_items: true,
        },
      }));

      if (!dispatch_note) {
        this.logger.warn(
          `[confirmed] Dispatch note #${event.dispatch_note_id} not found`,
        );
        return;
      }

      // Only reserve stock for OUTBOUND standalone dispatch notes (no sales
      // order and no order). When linked to a sales order OR an order, stock was
      // already reserved during that order's confirmation — reserving again here
      // would double-count. INBOUND subtypes (purchase_receipt, transfer_in,
      // customer_return) bring goods IN at `received`; reserving at confirm would
      // lock phantom stock at the destination that `handleReceived` never
      // releases. `!== 'inbound'` (not `=== 'outbound'`) so legacy rows with a
      // null direction still reserve as before.
      const isInbound = dispatch_note.direction === 'inbound';
      if (
        !isInbound &&
        !dispatch_note.sales_order_id &&
        !dispatch_note.order_id
      ) {
        for (const item of dispatch_note.dispatch_note_items) {
          const location_id =
            item.location_id || dispatch_note.dispatch_location_id;

          if (!location_id) continue;

          try {
            await this.stockLevelManager.reserveStock(
              item.product_id,
              item.product_variant_id ?? undefined,
              location_id,
              item.dispatched_quantity,
              // El id que llevamos es `dispatch_notes.id`, así que el tipo TIENE
              // que ser 'dispatch_note'. Con 'order' esta reserva quedaba en el
              // mismo espacio de nombres que la orden del mismo número, y desde
              // ahí el guard de la entrega y el release de la anulación leían y
              // escribían filas ajenas. Ver `ReservationRefType`.
              'dispatch_note',
              dispatch_note.id,
              undefined,
              false, // Don't validate availability — already confirmed by user
              undefined,
              null, // No expiration for dispatch reservations
            );
          } catch (err) {
            this.logger.error(
              `[confirmed] Failed to reserve stock for product ${item.product_id} on dispatch note #${event.dispatch_number}: ${err.message}`,
            );
          }
        }
      }

      this.logger.log(
        `[confirmed] Dispatch note #${event.dispatch_number} processed` +
          (dispatch_note.sales_order_id
            ? ` (linked to SO #${dispatch_note.sales_order_id})`
            : dispatch_note.order_id
              ? ` (linked to order #${dispatch_note.order_id})`
              : ' (standalone — stock reserved)'),
      );
    } catch (error) {
      this.logger.error(
        `[confirmed] Error processing dispatch note #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * La ENTREGA de la remisión es el hecho de servicio de la ORDEN.
   *
   * Desde QUI-652 la entrega de cada línea vive en `order_items.delivered_at`,
   * independiente del ticket de cocina. Pero ese sello sólo lo escribían dos
   * caminos: el KDS (al marcar el plato entregado) y el seam manual
   * `OrderFlowService.deliverOrderItem`. El despacho —remisión suelta o parada
   * de planilla de ruta— movía el ESTADO de la orden y dejaba las líneas sin
   * sellar: una orden "Entregada" cuyos items seguían figurando como no
   * entregados. Entregar un item al domiciliario y entregar la orden al cliente
   * son hechos distintos, y el segundo lo cierra este flujo.
   *
   * Cubre los dos emisores de `dispatch_note.delivered` (el flujo directo y
   * `RouteFlowService.markDispatchNoteDeliveredInTx`), así que planilla de ruta
   * y entrega directa sellan igual sin duplicar la regla.
   *
   * Alcance:
   *   - Orden COMPLETA (todas las remisiones activas entregadas/facturadas):
   *     se sella TODA línea sin entregar y sin cancelar. Incluye las que nunca
   *     viajaron en una remisión (un plato preparado, una bebida) — si la orden
   *     salió completa, el cliente las recibió. Con unidades por remitir y la
   *     orden aún en preparación no salió completa: se trata como parcial.
   *   - Despacho PARCIAL: sólo las líneas que viajan en ESTA remisión.
   *     `dispatch_note_items` no guarda `order_item_id`, así que se emparejan
   *     por producto+variante reclamando cada fila UNA sola vez, el mismo
   *     criterio con el que `OrderStockCommitService` marca
   *     `inventory_committed`. Sin el claim-once, dos líneas del mismo producto
   *     se llevarían la misma fila dos veces.
   *
   * NO aplica la compuerta de cocina de `deliverOrderItem` (exigir
   * `kitchen_ticket_items.status === 'ready'`): esa compuerta protege el gesto
   * del mesero —no sirvas un plato que cocina no terminó—, no el hecho del
   * despacho. Acá la mercancía YA salió físicamente con el domiciliario; negar
   * el sello dejaría la contradicción que este puente corrige.
   * Excepción de despacho: este carril puede sellar una línea sin ticket de
   * cocina asociado; se registra su ID. Si sí hay ticket, el listener proyecta
   * el hecho de entrega a su última fila KDS, incluso si seguía pending.
   *
   * Idempotente por `delivered_at: null` en la `where`: la primera entrega es
   * la que ocurrió, un re-disparo del evento nunca mueve la fecha adelante.
   */
  private async stampOrderItemsDeliveredFromDispatch(dispatch_note: {
    id: number;
    order_id: number | null;
    store_id: number;
    dispatch_note_items: {
      product_id: number | null;
      product_variant_id: number | null;
      sales_order_item_id?: number | null;
    }[];
  }): Promise<void> {
    if (!dispatch_note.order_id) return;

    // El listener corre POST-COMMIT, fuera del request: se fija el tenant a
    // mano (order.store_id) en vez de depender del scope de contexto.
    const db = this.prisma.withoutScope();
    const order_id = dispatch_note.order_id;
    const store_id = dispatch_note.store_id;

    const pending = await db.order_items.findMany({
      where: {
        order_id,
        orders: { store_id },
        delivered_at: null,
        cancelled_at: null,
      },
      select: { id: true, product_id: true, product_variant_id: true },
    });
    if (pending.length === 0) return;

    const notes = await db.dispatch_notes.findMany({
      where: {
        order_id,
        store_id,
        status: { not: 'voided' },
        ...NOT_ANNEXED_REPLACEMENT_WHERE,
      },
      select: LEFT_TO_DISPATCH_NOTE_SELECT,
    });
    let allFulfilled =
      notes.length > 0 &&
      notes.every((n) => n.status === 'delivered' || n.status === 'invoiced');
    if (allFulfilled) {
      // Misma regla que el estado de la orden (`reconcileOrderFromDispatch`).
      const order = await db.orders.findFirst({
        where: {
          id: order_id,
          store_id,
          state: { in: ['processing', 'pending_payment'] },
        },
        select: {
          delivery_type: true,
          order_items: {
            select: LEFT_TO_DISPATCH_LINE_SELECT,
            orderBy: { id: 'asc' },
          },
        },
      });
      allFulfilled =
        !order ||
        linesLeftToDispatch(
          order.order_items,
          await withReturnedUnits(db, order_id, notes),
          order.delivery_type,
        ).length === 0;
    }

    let targetIds: number[];
    if (allFulfilled) {
      targetIds = pending.map((it) => it.id);
    } else {
      const claimed = new Set<number>();
      targetIds = [];
      for (const line of dispatch_note.dispatch_note_items || []) {
        if (line.product_id == null) continue;
        // La remisión sabe qué línea lleva: con el mismo plato repetido, buscar
        // por producto marcaría la otra cuando la suya ya está entregada.
        const match = pending.find((it) =>
          line.sales_order_item_id != null
            ? it.id === line.sales_order_item_id
            : !claimed.has(it.id) &&
              it.product_id === line.product_id &&
              (it.product_variant_id ?? null) ===
                (line.product_variant_id ?? null),
        );
        if (match) {
          claimed.add(match.id);
          targetIds.push(match.id);
        }
      }
    }
    if (targetIds.length === 0) return;

    const now = new Date();
    const userId = RequestContextService.getUserId() ?? null;
    const res = await db.order_items.updateMany({
      where: { id: { in: targetIds }, delivered_at: null },
      data: {
        delivered_at: now,
        delivered_by_user_id: userId,
        updated_at: now,
      },
    });

    if (res.count > 0) {
      this.logger.log(
        `[delivered] Order #${order_id}: ${res.count} item(s) marked delivered by dispatch note #${dispatch_note.id} (${
          allFulfilled ? 'orden completa' : 'despacho parcial'
        })`,
      );
      try {
        // Confirmar qué líneas estampó ESTA escritura (no solo las candidatas,
        // que pueden perder la carrera contra otro escritor) antes de reportar
        // la excepción sin ticket.
        const stamped = await db.order_items.findMany({
          where: { id: { in: targetIds }, delivered_at: now },
          select: { id: true },
        });
        const ticketLinks = await db.kitchen_ticket_items.findMany({
          where: { order_item_id: { in: stamped.map((item) => item.id) } },
          select: { order_item_id: true },
        });
        const linkedIds = new Set(ticketLinks.map((link) => link.order_item_id));
        const withoutTicket = stamped
          .map((item) => item.id)
          .filter((id) => !linkedIds.has(id));
        if (withoutTicket.length > 0) {
          this.logger.warn(
            `[delivered] Dispatch note #${dispatch_note.id} stamped order #${order_id} line(s) without kitchen ticket: ${withoutTicket.join(', ')}`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `[delivered] Dispatch note #${dispatch_note.id}: could not audit stamped lines without kitchen tickets: ${(error as Error).message}`,
        );
      }
    }
  }

  // ─── DELIVERED ──────────────────────────────────────────────
  @OnEvent('dispatch_note.delivered')
  async handleDelivered(event: DispatchNoteEvent) {
    try {
      const dispatch_note = await this.detachAnnexedReplacement(await this.prisma.dispatch_notes.findFirst({
        where: { id: event.dispatch_note_id },
        include: {
          dispatch_note_items: true,
        },
      }));

      if (!dispatch_note) {
        this.logger.warn(
          `[delivered] Dispatch note #${event.dispatch_note_id} not found`,
        );
        return;
      }

      // ── Guard anti re-deducción ─────────────────────────────────────────
      // CONTRATO VERIFICADO: cuando este listener corre, la remisión YA quedó
      // status:'delivered' con delivered_at seteado. Tanto el flujo directo
      // (DispatchNoteFlowService.deliver) como la liquidación de ruta
      // (RouteFlowService.markDispatchNoteDeliveredInTx) persisten la
      // transición ANTES de emitir el evento — por eso delivered_at/status NO
      // distinguen un primer disparo de un re-disparo.
      //
      // Idempotencia real por caso:
      //  - Ligada a orden (order_id): el servicio canónico marca
      //    order_items.inventory_committed por línea → un re-disparo es no-op.
      //  - Standalone (sin orden ni SO): sus reservas se llavean por
      //    dispatch_note.id (único). Un commit previo las dejó 'consumed' sin
      //    ninguna 'active'; ese es el marcador de re-disparo para el caso que
      //    NO tiene order_items que marcar. Una remisión cuya reserva se
      //    liberó/canceló antes de entregar (caso stock fantasma) no deja
      //    filas 'consumed', así que igual deduce (el bug que este refactor
      //    corrige).
      //
      // El par que se consulta es ('dispatch_note', dispatch_note.id), NO
      // ('order', dispatch_note.id): con 'order' este guard contaba las reservas
      // de la ORDEN cuyo id coincidía con el de la remisión, y decidía omitir o
      // repetir la deducción por el estado de un documento que no tiene nada que
      // ver. El writer (handleConfirmed) escribe con el mismo par: si uno de los
      // dos vuelve a 'order', el guard deja de encontrar sus propias filas y el
      // re-disparo deduce dos veces.
      // Repetido tras un reinicio (QUI-1376): la salida de la remisión es una sola
      // transacción, así que un movimiento suyo prueba que ya salió completa. Se
      // sigue con lo demás usando el costo que quedó guardado.
      if (
        event.replayed &&
        dispatch_note.status !== 'delivered' &&
        dispatch_note.status !== 'invoiced'
      ) {
        return;
      }
      const reason = deliveryNoteOf(dispatch_note.id);
      const alreadyOut = event.replayed ? await this.movedCost(reason) : null;

      if (alreadyOut == null && !dispatch_note.sales_order_id && !dispatch_note.order_id) {
        const [active, consumed] = await Promise.all([
          this.prisma.withoutScope().stock_reservations.count({
            where: {
              reserved_for_type: 'dispatch_note',
              reserved_for_id: dispatch_note.id,
              status: 'active',
            },
          }),
          this.prisma.withoutScope().stock_reservations.count({
            where: {
              reserved_for_type: 'dispatch_note',
              reserved_for_id: dispatch_note.id,
              status: 'consumed',
            },
          }),
        ]);
        if (active === 0 && consumed > 0) {
          this.logger.warn(
            `[delivered] Remisión standalone #${event.dispatch_number}: reservas ya consumidas (active=0, consumed=${consumed}) — re-disparo, se omite la deducción para evitar doble descuento`,
          );
          return;
        }
      }

      // Deducción de stock unificada vía servicio canónico. blockOnInsufficient
      // FALSE: la mercancía ya salió físicamente, no se bloquea — el canónico
      // deduce con piso 0 y alerta el faltante (fix stock fantasma). Internamente
      // consume la reserva activa de la referencia (SO ?? order ?? note.id),
      // deduce una sola vez (movement_type stock_out), marca
      // order_items.inventory_committed cuando la remisión liga a una orden, y su
      // barrido defensivo libera residuales con decrementOnHand:false (fix doble
      // descuento standalone). consumeSerials FALSE: el ciclo de vida de seriales
      // de la remisión lo maneja markDispatchSerialsSold más abajo.
      //
      // NOTA transfer_out: para transfer_out, commitDispatchDelivery deduce
      // stock_out del origen (movement_type stock_out). El +destino lo hace el
      // listener handleReceived cuando la transfer_in llega a 'received'. NO
      // hay doble deducción: commitDispatchDelivery usa el order_id/note.id como
      // referencia, y el transfer_in usa el dispatch_note.id de la transfer_in
      // (una remisión distinta). Para transfers standalone (sin order_id), el
      // guard anti-doble-deducción de stock_reservations arriba aplica.
      // For order-linked POS deliveries, the same store switch that admitted
      // the oversold order must also allow a negative stock_out on handoff.
      // Standalone notes retain the legacy non-blocking floor-zero behavior.
      const allowOversell = dispatch_note.order_id != null &&
        (await this.stockValidator?.resolveInventoryPolicy(event.store_id))
          ?.allowOversell === true;
      const userId = RequestContextService.getUserId();
      const res = alreadyOut != null
        ? { totalCost: alreadyOut, committedItemCount: 0 }
        : await this.orderStockCommit.commitDispatchDelivery(
        dispatch_note,
        {
          movementType: 'stock_out',
          blockOnInsufficient: false,
          allowNegativeOnShortfall: allowOversell,
          consumeSerials: false,
          reason,
          userId: userId ?? undefined,
          onShortfall: (item) => this.logger.error(
            `[delivered] Remisión #${dispatch_note.id}: faltante de ${item.product_name} ` +
            `(producto ${item.product_id}, variante ${item.product_variant_id ?? 'base'}): ` +
            `requerido ${item.requested}, disponible ${item.available}. Conciliar inventario.`,
          ),
        },
      );

      // Sincronización de estado del documento padre (idempotente). El servicio
      // canónico ya liberó/consumió las reservas; aquí sólo avanzamos el estado
      // del documento padre. La rama sales_order CONSERVA
      // checkAndUpdateSalesOrderStatus intacta. La rama `orders` (QUI-498) ahora
      // delega en el reconciliador único (reconcileOrderFromDispatch), que corre
      // DESPUÉS de commitDispatchDelivery (arriba) para garantizar el orden
      // stock_out → order.status_changed (nunca `finished` sin haber deducido
      // stock). Best-effort: el reconciliador ya traga sus propios errores.
      if (dispatch_note.sales_order_id) {
        try {
          await this.checkAndUpdateSalesOrderStatus(
            dispatch_note.sales_order_id,
            'shipped',
          );
        } catch (err) {
          this.logger.error(
            `[delivered] Failed to update sales order #${dispatch_note.sales_order_id}: ${err.message}`,
          );
        }
      } else if (dispatch_note.order_id && this.orderFlowService) {
        // La ENTREGA de la orden precede a su reconciliación de estado: primero
        // se sella el hecho por línea (`order_items.delivered_at`), después el
        // reconciliador deriva el estado del documento. Best-effort, igual que
        // el reconciliador: un fallo al sellar no puede romper la liquidación.
        try {
          await this.stampOrderItemsDeliveredFromDispatch(dispatch_note);
        } catch (err) {
          this.logger.error(
            `[delivered] Failed to stamp delivered order items of order #${dispatch_note.order_id}: ${err.message}`,
          );
        }
        // Physical delivery is authoritative even if the kitchen had not
        // marked the dish ready. Project the committed order-side fact to
        // the latest KDS row before reconciling the document state. Run on
        // every event, including a replay with zero new stamps, so a prior
        // best-effort failure can heal without moving delivered_at.
        if (!this.storeContextRunner) {
          this.logger.error(
            `[delivered] StoreContextRunner unavailable: kitchen projection skipped for order #${dispatch_note.order_id}`,
          );
        } else {
          try {
            await this.storeContextRunner.runInStoreContext(
              dispatch_note.store_id,
              () => this.orderFlowService!.reconcileKitchenAfterDispatch(
                dispatch_note.order_id!,
                dispatch_note.store_id,
              ),
            );
          } catch (err) {
            this.logger.error(
              `[delivered] Failed to project kitchen state for order #${dispatch_note.order_id}: ${(err as Error).message}`,
            );
          }
        }
        // The route quick close reconciles each order after its last remisión.
        if (!event.defer_order_reconcile) {
          try {
            await this.orderFlowService.reconcileOrderFromDispatch(
              dispatch_note.order_id,
              dispatch_note.store_id,
            );
          } catch (err) {
            this.logger.error(
              `[delivered] Failed to reconcile order #${dispatch_note.order_id}: ${err.message}`,
            );
          }
        }
      }

      // QUI-431 — serial lifecycle: the serials reserved + linked at confirm
      // are now sold. Transition reserved → sold for every serial linked to
      // this remisión's items. Idempotent (transition is a no-op when already
      // in the target status) and isolated: a serial failure never blocks the
      // stock flow above (already committed).
      await this.markDispatchSerialsSold(
        dispatch_note.dispatch_note_items.map((i) => i.id),
        event.dispatch_number,
      );

      // Fase 4 — COGS contable para customer_delivery, tanto STANDALONE como
      // ligada a una orden (order_id). BUG-2: antes se excluían las remisiones
      // con order_id asumiendo que ya reconocían COGS vía `order.completed`; esa
      // asunción es FALSA en el camino de despacho. El stock se deduce AQUÍ
      // (commitDispatchDelivery), así que cuando la orden luego llega a
      // `finished`, commitOrderDelivery encuentra las líneas ya commiteadas y
      // devuelve totalCost=0 → `order.completed` NO postea COGS. Resultado: sin
      // este gate el COGS de un pedido COD despachado nunca se contabilizaba.
      // Por eso se reconoce aquí con el costo REAL devuelto por
      // commitDispatchDelivery (iguala el movimiento de inventario). Se siguen
      // excluyendo: las ligadas a un sales_order (SO), cuyo ciclo contable es
      // propio, y los traslados (transfer_out) que NO son venta → sin COGS.
      if (
        dispatch_note.subtype === 'customer_delivery' &&
        !dispatch_note.sales_order_id &&
        Number(res.totalCost) > 0
      ) {
        const organization_id = await this.resolveOrgId(dispatch_note.store_id);
        if (organization_id && this.eventEmitter) {
          await this.emitAndWait('dispatch_note.accounting.cogs', {
            dispatch_note_id: dispatch_note.id,
            dispatch_number: dispatch_note.dispatch_number,
            organization_id,
            store_id: dispatch_note.store_id,
            total_cost: Number(res.totalCost),
            user_id: userId ?? undefined,
          });
        }
      }

      this.logger.log(
        `[delivered] Dispatch note #${event.dispatch_number} processed — ${res.committedItemCount} item(s) deducted (stock_out)`,
      );
    } catch (error) {
      this.logger.error(
        `[delivered] Error processing dispatch note #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** Emits and waits: the caller marks its work as done right after. */
  private async emitAndWait(event: string, payload: object): Promise<void> {
    if (typeof this.eventEmitter?.emitAsync === 'function') {
      await this.eventEmitter.emitAsync(event, payload);
    } else {
      this.eventEmitter?.emit(event, payload);
    }
  }

  /**
   * Cost of the stock already moved under this exact reason (a combo adds its
   * own suffix), or `null` when nothing moved.
   */
  private async movedCost(reason: string): Promise<number | null> {
    const text = [{ equals: reason }, { startsWith: `${reason} ·` }];
    const db = this.prisma.withoutScope();
    const moved = await db.inventory_movements.findFirst({
      where: { movement_type: 'stock_out', OR: text.map((notes) => ({ notes })) },
      select: { id: true },
    });
    if (!moved) return null;
    const { _sum } = await db.inventory_transactions.aggregate({
      where: { OR: text.map((notes) => ({ notes })) },
      _sum: { total_cost: true },
    });
    return Math.abs(Number(_sum.total_cost ?? 0));
  }

  /**
   * QUI-1419 — de qué salidas es lo que vuelve con cada movimiento. `note_id`: la remisión
   * que se devuelve o se anula. Lo que ella no sacó, y lo que se repuso después, se mira por
   * la línea del pedido. `window` acota la búsqueda por nota.
   */
  private async returnedLots(
    db: Prisma.TransactionClient,
    note_id: number | null | undefined,
    moves: StockMove[],
    window: NoteWindow,
    /** Se anula la entrega misma: lo que ella sacó es suyo. */
    voids_delivery = false,
  ): Promise<ReturnedLot[][]> {
    const left =
      note_id == null || moves.length === 0
        ? []
        : await db.inventory_transactions.findMany({
            where: {
              ...window,
              ...leftWithNote(note_id),
              product_id: { in: [...new Set(moves.map((move) => move.product_id))] },
              quantity_change: { lt: 0 },
            },
            select: { product_id: true, product_variant_id: true, order_item_id: true },
          });
    const by_line = new Map<number, ReturnedPart[]>();
    const result: ReturnedLot[][] = [];
    for (const { item, product_id, product_variant_id, order_line: line } of moves) {
      const by_note = left.filter(
        (row) =>
          row.product_id === product_id &&
          (row.product_variant_id ?? null) === product_variant_id &&
          // Una devolución hecha a mano puede no decir la línea: basta el producto.
          (line == null ||
            item.sales_order_item_id == null ||
            row.order_item_id == null ||
            row.order_item_id === line.id),
      );
      const is_of_note =
        line == null ||
        (by_note.length > 0 &&
          (voids_delivery || !by_note.some((row) => row.order_item_id === line.id)));
      if (is_of_note) {
        result.push([
          note_id == null
            ? { units: 1, sold: { id: { in: [] } }, exit: {} }
            : {
                units: 1,
                sold: { ...window, ...leftWithNote(note_id) },
                exit: { dispatch_note_id: note_id },
              },
        ]);
        continue;
      }
      let parts = by_line.get(line.id);
      if (!parts) {
        // Un combo mueve varios productos por línea de la remisión: se cuenta una vez.
        const items = new Set(
          moves.filter((other) => other.order_line?.id === line.id).map((other) => other.item),
        );
        const units = [...items].reduce((sum, row) => sum + Number(row.dispatched_quantity), 0);
        parts = await returnedParts(db, line, units);
        by_line.set(line.id, parts);
      }
      result.push(parts);
    }
    return result;
  }

  /** Movimientos con que entró una devolución de cliente ya recibida. */
  private async receivedReturnRows(dispatch_note: any) {
    return this.prisma.withoutScope().inventory_transactions.findMany({
      where: {
        ...(await this.movementsOfNoteWindow(dispatch_note)),
        notes: returnNoteOf(dispatch_note.id),
      },
      select: { product_id: true, product_variant_id: true, total_cost: true },
    });
  }

  /** Costo por contabilizar de una devolución cuyo inventario ya había entrado. */
  private async receivedReturnExits(dispatch_note: any): Promise<CostExit[]> {
    const exits: CostExit[] = [];
    const rows = await this.receivedReturnRows(dispatch_note);
    if (rows.length === 0) return exits;
    // Sus movimientos no dicen de qué línea del pedido son: se reparten por producto.
    const moves = (await this.resolveStockMoves(dispatch_note)).filter(
      ({ item }) => item.return_disposition !== 'discard',
    );
    const note_id: number | null = dispatch_note.related_dispatch_id ?? null;
    const lots = await this.returnedLots(
      this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
      note_id,
      moves,
      await this.relatedNoteWindow(dispatch_note),
    );
    for (const row of rows) {
      const cost = Math.abs(Number(row.total_cost ?? 0));
      const same = moves.flatMap((move, index) =>
        move.product_id === row.product_id &&
        move.product_variant_id === (row.product_variant_id ?? null)
          ? [{ quantity: move.quantity, lots: lots[index] }]
          : [],
      );
      const units = same.reduce((sum, move) => sum + move.quantity, 0);
      if (units === 0) {
        addReturnedCost(exits, note_id == null ? {} : { dispatch_note_id: note_id }, cost);
      }
      for (const move of same) {
        const lot_units = move.lots.reduce((sum, lot) => sum + lot.units, 0);
        addReturnedCosts(
          exits,
          move.lots.map((lot) => lot.exit),
          move.lots.map((lot) => (cost * move.quantity * lot.units) / (units * lot_units)),
        );
      }
    }
    return exits;
  }

  private async bookReceivedCost(
    dispatch_note: {
      id: number;
      dispatch_number: string;
      store_id: number;
      subtype: string;
    },
    cost_exits: CostExit[],
    occurred_at: Date,
  ): Promise<void> {
    const total_cost = returnedTotal(cost_exits);
    if (!(total_cost > 0)) return;
    const organization_id = await this.resolveOrgId(dispatch_note.store_id);
    if (!organization_id) return;
    await this.emitAndWait('dispatch_note.accounting.received', {
      dispatch_note_id: dispatch_note.id,
      dispatch_number: dispatch_note.dispatch_number,
      organization_id,
      store_id: dispatch_note.store_id,
      subtype: dispatch_note.subtype,
      total_cost,
      cost_exits,
      occurred_at,
      user_id: RequestContextService.getUserId() ?? undefined,
    });
  }

  // ─── VOIDED ─────────────────────────────────────────────────
  @OnEvent('dispatch_note.voided')
  async handleVoided(event: DispatchNoteVoidedEvent) {
    try {
      const dispatch_note = await this.detachAnnexedReplacement(await this.prisma.dispatch_notes.findFirst({
        where: { id: event.dispatch_note_id },
        include: {
          dispatch_note_items: true,
        },
      }));

      if (!dispatch_note) {
        this.logger.warn(
          `[voided] Dispatch note #${event.dispatch_note_id} not found`,
        );
        return;
      }

      // Dos ramas mutuamente excluyentes por el sello temporal:
      //  - was_confirmed (confirmada, NO entregada): sólo libera reservas +
      //    devuelve seriales (aún no hubo movimiento de stock que revertir).
      //  - delivered_at != null (ya materializada): reversión completa de stock
      //    (Fase 2). Desde Fase 2 `delivered→voided` y `received→voided` SON
      //    transiciones válidas (ver dispatch-note-flow.service.ts).
      const was_confirmed =
        dispatch_note.confirmed_at != null &&
        dispatch_note.delivered_at == null;

      if (was_confirmed) {
        if (!dispatch_note.sales_order_id && !dispatch_note.order_id) {
          // Standalone dispatch: cancel the reservations we made on confirm.
          // El par es ('dispatch_note', dispatch_note.id) — el mismo con el que
          // handleConfirmed las creó. Con 'order' esto CANCELABA las reservas de
          // la orden cuyo id coincidía con el de la remisión: anular una remisión
          // liberaba stock apartado para una venta ajena, que quedaba vendible
          // dos veces.
          try {
            await this.stockLevelManager.releaseReservationsByReference(
              'dispatch_note',
              dispatch_note.id,
              'cancelled',
            );
          } catch (err) {
            this.logger.error(
              `[voided] Failed to release reservations for dispatch note #${event.dispatch_number}: ${err.message}`,
            );
          }
        }
        // If linked to a sales order OR an order, we do NOT release their
        // reservations — they belong to that order's own lifecycle.

        // QUI-431 — serial lifecycle: revert the serials reserved at confirm
        // back to in_stock and unlink them, so they rejoin the sellable pool
        // and can be dispatched again. Runs for ALL voided-while-confirmed
        // notes (standalone or order-linked): the serial reservation + junction
        // link belong to THIS remisión regardless of how the stock reservation
        // is owned. A purchase that never arrived takes its serials with it.
        await this.removeReceiptSerials(dispatch_note);
        await this.revertDispatchSerialsToStock(
          dispatch_note.dispatch_note_items.map((i) => i.id),
          event.dispatch_number,
        );
      }

      if (dispatch_note.delivered_at != null) {
        // Fase 2 (P0): la remisión ya se materializó (outbound entregada o
        // inbound recibida — `receive()` reutiliza delivered_at como sello de
        // recepción). Anularla revierte el movimiento de stock de forma
        // simétrica, devuelve los seriales al pool y libera el flag
        // inventory_committed de la orden ligada.
        await this.reverseStockOnVoid(dispatch_note, event.dispatch_number);

        // Seriales: sold/reserved → in_stock + desvincular (funciona desde
        // cualquier estado de origen). Cubre el caso post-entrega que la rama
        // was_confirmed no alcanza (delivered_at != null).
        await this.removeReceiptSerials(dispatch_note);
        await this.revertDispatchSerialsToStock(
          dispatch_note.dispatch_note_items.map((i) => i.id),
          event.dispatch_number,
        );

        // Liberar inventory_committed sólo para remisiones outbound ligadas a
        // una orden (el claim atómico lo puso commitDispatchDelivery). Así la
        // orden puede volver a despacharse tras la anulación.
        if (
          dispatch_note.direction === 'outbound' &&
          dispatch_note.order_id
        ) {
          await this.releaseCommittedOrderItems(dispatch_note);
        }
      }

      // Reconciliación orden↔despacho al anular. handleDelivered/handleInvoiced
      // ya reconcilian el estado de la orden (L410-421 / handleInvoiced); el void
      // era el ÚNICO handler ligado a orden que lo omitía, dejando la orden
      // colgada en 'shipped'/'delivered' sin remisión activa que lo respalde.
      // Corre DESPUÉS de revertir stock/seriales/committed para que el
      // reconciliador lea el estado ya consistente (nota ya persistida como
      // 'voided'). Best-effort: el reconciliador traga sus propios errores.
      if (dispatch_note.order_id && this.orderFlowService) {
        try {
          await this.orderFlowService.reconcileOrderFromDispatch(
            dispatch_note.order_id,
            dispatch_note.store_id,
            { note_voided: true },
          );
        } catch (err) {
          this.logger.error(
            `[voided] Failed to reconcile order #${dispatch_note.order_id}: ${err.message}`,
          );
        }
      }

      this.logger.log(
        `[voided] Dispatch note #${event.dispatch_number} processed — reason: ${event.void_reason}`,
      );
    } catch (error) {
      this.logger.error(
        `[voided] Error processing dispatch note #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ─── RECEIVED (inbound) ─────────────────────────────────────
  // `suppressErrors: false` es IMPRESCINDIBLE, no cosmético. El wrapper de
  // `@nestjs/event-emitter` envuelve cada `@OnEvent` en un try/catch cuyo default
  // es `options?.suppressErrors ?? true` (ver
  // `node_modules/@nestjs/event-emitter/dist/event-subscribers.loader.js`): con el
  // default, un throw de este handler se registra como `ERROR [Event]` y se
  // DESCARTA, así que el `emitAsync` de `DispatchNoteFlowService.receive` resuelve
  // igual y la remisión se marca `received` con la OC intacta en `approved` — el
  // bug exacto que este arreglo persigue. Poniéndolo en false, el throw sube hasta
  // el `emitAsync` y la recepción falla de verdad.
  //
  // El radio de impacto sigue acotado por el catch de abajo: sólo re-lanzan la
  // recepción ligada a una OC y la devolución de cliente. Los demás (transfer_in
  // y el purchase_receipt standalone sin OC) conservan el swallow-and-log
  // histórico, así que para ellos nada cambia.
  @OnEvent('dispatch_note.received', { suppressErrors: false })
  async handleReceived(
    event: DispatchNoteReceivedEvent,
  ): Promise<{ po_receive_job_id?: string } | void> {
    let mustSucceed = false;
    let poReceiveJobId: string | undefined;
    try {
      const dispatch_note = await this.prisma.dispatch_notes.findFirst({
        where: { id: event.dispatch_note_id },
        include: {
          dispatch_note_items: true,
        },
      });

      if (!dispatch_note) {
        this.logger.warn(
          `[received] Dispatch note #${event.dispatch_note_id} not found`,
        );
        return;
      }

      // Guard anti doble-deducción: check whether we already processed this
      // dispatch note by looking for an inventory_movements row whose notes
      // contain the dispatch note id. The StockLevelManager persists the
      // `reason` string (which includes "remisión #N") into both
      // inventory_movements.reason and inventory_movements.notes, so a match
      // means stock was already moved.
      //
      // El `contains` es solo PREFILTRO (no tiene frontera de palabra): casa el
      // token delimitado nuevo O la glosa legada, y `matchesDispatchMarker`
      // confirma en JS. Antes, `remisión #1` casaba dentro de `remisión #12` y el
      // guard cortaba en falso → HTTP 200 sin recibir nada.
      //
      // QUI-1396 — acotado a la organización y a la vida de la remisión: sin eso
      // el texto se buscaba en los movimientos de TODAS las tiendas.
      const legacyMovementMarker = `remisión #${dispatch_note.id}`;
      const candidateMovements = await this.prisma
        .withoutScope()
        .inventory_movements.findMany({
          where: {
            ...(await this.movementsOfNoteWindow(dispatch_note)),
            OR: [
              { notes: { contains: this.receiptTag(dispatch_note.id) } },
              { notes: { contains: legacyMovementMarker } },
            ],
          },
          select: { id: true, notes: true, created_at: true },
        });
      const existingMovement = candidateMovements.find((m) =>
        this.matchesDispatchMarker(
          m.notes,
          dispatch_note.id,
          legacyMovementMarker,
        ),
      );
      if (existingMovement) {
        this.logger.warn(
          `[received] Dispatch note #${event.dispatch_number}: stock already moved (inventory_movement exists) — re-fire, skipping`,
        );
        // Quedó `confirmed` a mitad de la recepción: el asiento (idempotente por
        // remisión) puede faltar; su costo quedó en los movimientos.
        if (dispatch_note.subtype === 'customer_return') {
          await this.bookReceivedCost(
            dispatch_note,
            await this.receivedReturnExits(dispatch_note),
            // El día en que entró la mercancía, no el de este segundo intento.
            existingMovement.created_at ?? new Date(),
          );
        }
        return;
      }

      const userId = RequestContextService.getUserId();

      // Determine the destination location for the stock-in movement.
      // Priority: to_location_id (set on the note) → item.location_id →
      // dispatch_location_id.
      const resolveLocationId = (
        item: { location_id: number | null },
      ): number | null =>
        dispatch_note.to_location_id ??
        item.location_id ??
        dispatch_note.dispatch_location_id ??
        null;

      // Branch by subtype — each does a different StockLevelManager movement.
      const subtype = dispatch_note.subtype;
      this.logger.log(
        `[received] Processing dispatch note #${event.dispatch_number} — subtype: ${subtype}`,
      );

      // Fase 4 — costo real acumulado de la entrada (suma de cost_snapshot de
      // cada updateStock). Alimenta el asiento contable para que el valor del
      // asiento iguale exactamente el movimiento de inventario.
      let receivedCost = 0;
      let returnedExits: CostExit[] | undefined;

      if (subtype === 'purchase_receipt') {
        if (dispatch_note.purchase_order_id != null) {
          // ORDER-FIRST: delegate the canonical stock-in / FIFO / UoM / IVA /
          // accounting to PurchaseOrdersService.receive(). This is the SINGLE
          // stock-in path for PO-linked receipts — we do NOT call updateStock
          // here (that would double-count). receive() also emits
          // `purchase_order.received`, which drives the DR 1435 / CR 2205
          // accounting, so the dispatch_note.accounting.received emit below is
          // intentionally skipped (receivedCost stays 0 for this path).
          //
          // Desde acá el fallo DEBE viajar: se marca antes de delegar para que el
          // catch de este handler re-lance (ver `mustSucceed` arriba).
          mustSucceed = true;
          const delegated = await this.delegatePurchaseReceiptToPurchaseOrder(
            dispatch_note.id,
            dispatch_note.purchase_order_id,
            dispatch_note.dispatch_note_items,
            event.dispatch_number,
          );
          poReceiveJobId = delegated?.po_receive_job_id;
        } else {
          // Standalone purchase receipt (no PO). Stock-in with
          // movement_unit_cost = item unit_price.
          const notReceived = new Set<number>();
          receivedCost = await this.receiveLines(
            dispatch_note.id,
            dispatch_note.dispatch_note_items.flatMap((item) => {
              const location_id = resolveLocationId(item);
              if (!location_id) return [];
              return [{
                product_id: item.product_id,
                variant_id: item.product_variant_id ?? undefined,
                location_id,
                quantity_change: item.dispatched_quantity,
                movement_type: 'stock_in' as const,
                // Glosa legible + token delimitado: el token es lo que leen los
                // guards de idempotencia (`[DN-RCP#N]`), la frase es para el
                // operador.
                reason: `Purchase receipt remisión #${dispatch_note.id} ${this.receiptTag(dispatch_note.id)}`,
                user_id: userId ?? undefined,
                movement_unit_cost: Number(item.unit_price) || undefined,
                create_movement: true,
              }];
            }),
            (line, err) => {
              notReceived.add(line.product_id);
              return `[received] Failed to stock_in for product ${line.product_id} on dispatch note #${event.dispatch_number}: ${err.message}`;
            },
          );
          await this.enterReceiptSerials(
            dispatch_note.dispatch_note_items.filter(
              (item) => !notReceived.has(item.product_id),
            ),
            resolveLocationId,
          );
        }
      } else if (subtype === 'transfer_in') {
        // Transfer-in: add stock at the destination location. The -origen was
        // already done by the transfer_out's `delivered` event. We use
        // movement_type 'transfer' with a positive quantity_change.
        await this.receiveLines(
          dispatch_note.id,
          dispatch_note.dispatch_note_items.flatMap((item) => {
            const location_id = resolveLocationId(item);
            if (!location_id) return [];
            return [{
              product_id: item.product_id,
              variant_id: item.product_variant_id ?? undefined,
              location_id,
              quantity_change: item.dispatched_quantity,
              movement_type: 'transfer' as const,
              reason: `Transfer-in remisión #${dispatch_note.id}`,
              user_id: userId ?? undefined,
              from_location_id: dispatch_note.from_location_id ?? undefined,
              to_location_id: location_id,
              create_movement: true,
            }];
          }),
          (line, err) =>
            `[received] Failed to transfer-in for product ${line.product_id} on dispatch note #${event.dispatch_number}: ${err.message}`,
        );
      } else if (subtype === 'customer_return') {
        // Un fallo aquí deja la devolución `confirmed` y reintentable: marcarla
        // recibida sin mover el stock perdía esas unidades (QUI-1376).
        mustSucceed = true;
        returnedExits = await this.restockCustomerReturn(
          dispatch_note,
          resolveLocationId,
          userId ?? undefined,
        );
        receivedCost = returnedTotal(returnedExits);
      } else {
        this.logger.warn(
          `[received] Dispatch note #${event.dispatch_number}: unhandled subtype '${subtype}' — no stock movement`,
        );
      }

      // Fase 4 — asiento contable de entrada SOLO para purchase_receipt
      // (DR inventario / CR proveedores) y customer_return (DR inventario /
      // CR reversa COGS). transfer_in se DIFIERE (requiere cuenta de tránsito
      // para balancear entre las dos notas separadas — gap documentado).
      if (
        (subtype === 'purchase_receipt' || subtype === 'customer_return') &&
        receivedCost > 0
      ) {
        const organization_id = await this.resolveOrgId(dispatch_note.store_id);
        if (organization_id && this.eventEmitter) {
          // Snapshot de proveedor para la línea CxP (purchase_receipt). Se
          // adjunta en el payload — PROHIBIDO resolverlo en AutoEntryService.
          let supplier:
            | { id: number; name?: string; tax_id?: string }
            | undefined;
          if (subtype === 'purchase_receipt' && dispatch_note.supplier_id) {
            try {
              const s = await this.prisma.withoutScope().suppliers.findUnique({
                where: { id: dispatch_note.supplier_id },
                select: { id: true, name: true, tax_id: true },
              });
              if (s) {
                supplier = {
                  id: s.id,
                  name: s.name ?? undefined,
                  tax_id: s.tax_id ?? undefined,
                };
              }
            } catch {
              // Snapshot best-effort: si falla, la línea CxP se postea sin
              // tercero (sin regresión — third_party es opcional).
            }
          }

          await this.emitAndWait('dispatch_note.accounting.received', {
            dispatch_note_id: dispatch_note.id,
            dispatch_number: dispatch_note.dispatch_number,
            organization_id,
            store_id: dispatch_note.store_id,
            subtype,
            total_cost: receivedCost,
            ...(returnedExits ? { cost_exits: returnedExits } : {}),
            occurred_at: new Date(),
            user_id: userId ?? undefined,
            supplier,
          });
        }
      }

      this.logger.log(
        `[received] Dispatch note #${event.dispatch_number} processed — subtype: ${subtype}`,
      );
      if (poReceiveJobId) return { po_receive_job_id: poReceiveJobId };
    } catch (error) {
      this.logger.error(
        `[received] Error processing dispatch note #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
      // Recepción ligada a OC o devolución de cliente: el fallo llega al emisor.
      // `DispatchNoteFlowService.receive` emite con `emitAsync` ANTES de
      // comprometer `status = 'received'`, así que este re-throw impide el commit
      // y deja la remisión `confirmed` y reintentable, en vez de responder 200 con
      // la orden de compra sin recibir. El resto NO re-lanza.
      if (mustSucceed) throw error;
    }
  }

  // ─── INVOICED ───────────────────────────────────────────────
  @OnEvent('dispatch_note.invoiced')
  async handleInvoiced(event: DispatchNoteInvoicedEvent) {
    try {
      const dispatch_note = await this.detachAnnexedReplacement(await this.prisma.dispatch_notes.findFirst({
        where: { id: event.dispatch_note_id },
        select: {
          id: true,
          sales_order_id: true,
          order_id: true,
          dispatch_number: true,
          reason: true,
          related_dispatch_id: true,
        },
      }));

      if (!dispatch_note) {
        this.logger.warn(
          `[invoiced] Dispatch note #${event.dispatch_note_id} not found`,
        );
        return;
      }

      if (dispatch_note.sales_order_id) {
        try {
          // Check if ALL dispatch notes for this SO are now invoiced
          await this.checkAndUpdateSalesOrderStatus(
            dispatch_note.sales_order_id,
            'invoiced',
          );
        } catch (err) {
          this.logger.error(
            `[invoiced] Failed to update sales order #${dispatch_note.sales_order_id}: ${err.message}`,
          );
        }
      } else if (dispatch_note.order_id && this.orderFlowService) {
        // QUI-498 — COD order settled at invoice time (standalone remisión):
        //  (a) if the order still carries a balance, clear it idempotently via
        //      the shared helper with the standalone correlation key
        //      `dispatch_note:{id}` (route flow uses `dispatch_route_stop:{id}`);
        //  (b) reconcile the order state from its remisiones + (now-zero)
        //      balance → typically advancing it to `finished`.
        // Best-effort: both helpers already swallow their own errors, but the
        // try/catch keeps a settlement glitch from ever tumbling the listener.
        const store_id = event.store_id;
        try {
          const order = await this.prisma.orders.findFirst({
            where: { id: dispatch_note.order_id, store_id },
            select: { remaining_balance: true, payment_form: true },
          });
          const remaining = Number(order?.remaining_balance ?? 0);
          // Credit orders (payment_form '2') are filtered inside the helper:
          // a pure credit sale stays in cartera (invoicing the remisión is NOT
          // a payment); a contra entrega sale invoiced on credit before
          // delivery is collected here and settles its AR (cod-auto-invoicing S6).
          if (remaining > 0) {
            await this.orderFlowService.applyDispatchCodPayment({
              storeId: store_id,
              dispatchNoteId: dispatch_note.id,
              amount: remaining,
              correlationKey: `dispatch_note:${dispatch_note.id}`,
              // QUI-893 B3 — off-route: the sale lands in the invoicer drawer.
              ...(event.cod_cash_collection && event.user_id
                ? { cashUserId: event.user_id }
                : {}),
              collectedByUserId: event.user_id ?? null,
            });
          }
          await this.orderFlowService.reconcileOrderFromDispatch(
            dispatch_note.order_id,
            store_id,
          );
        } catch (err) {
          this.logger.error(
            `[invoiced] Failed to settle/reconcile order #${dispatch_note.order_id}: ${err.message}`,
          );
        }
      }

      this.logger.log(
        `[invoiced] Dispatch note #${event.dispatch_number} processed`,
      );
    } catch (error) {
      this.logger.error(
        `[invoiced] Error processing dispatch note #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ─── HELPERS ────────────────────────────────────────────────

  /**
   * Checks whether ALL dispatch notes for a sales order meet the target status,
   * and if so, updates the sales order status accordingly.
   */
  private async checkAndUpdateSalesOrderStatus(
    sales_order_id: number,
    target_status: 'shipped' | 'invoiced',
  ): Promise<void> {
    const sales_order = await this.prisma.sales_orders.findFirst({
      where: { id: sales_order_id },
      include: {
        sales_order_items: true,
        dispatch_notes: {
          where: { status: { not: 'voided' } },
          include: { dispatch_note_items: true },
        },
      },
    });

    if (!sales_order) {
      this.logger.warn(
        `[checkSOStatus] Sales order #${sales_order_id} not found`,
      );
      return;
    }

    if (target_status === 'shipped') {
      // Check if all SO items have been fully dispatched (delivered)
      const delivered_notes = sales_order.dispatch_notes.filter(
        (dn) => dn.status === 'delivered' || dn.status === 'invoiced',
      );

      // Build a map of total dispatched quantities per SO item
      const dispatched_by_so_item = new Map<number, number>();
      for (const dn of delivered_notes) {
        for (const item of dn.dispatch_note_items) {
          if (item.sales_order_item_id) {
            const current =
              dispatched_by_so_item.get(item.sales_order_item_id) || 0;
            dispatched_by_so_item.set(
              item.sales_order_item_id,
              current + item.dispatched_quantity,
            );
          }
        }
      }

      // Verify all SO items are fully dispatched
      const all_shipped = sales_order.sales_order_items.every((so_item) => {
        const dispatched = dispatched_by_so_item.get(so_item.id) || 0;
        return dispatched >= so_item.quantity;
      });

      if (all_shipped && sales_order.status === 'confirmed') {
        await this.prisma.sales_orders.update({
          where: { id: sales_order_id },
          data: {
            status: 'shipped',
            updated_at: new Date(),
          },
        });

        this.logger.log(
          `[checkSOStatus] Sales order #${sales_order_id} marked as shipped`,
        );
      }
    }

    if (target_status === 'invoiced') {
      // Check if ALL non-voided dispatch notes are invoiced
      const non_voided_notes = sales_order.dispatch_notes;
      const all_invoiced =
        non_voided_notes.length > 0 &&
        non_voided_notes.every((dn) => dn.status === 'invoiced');

      if (
        all_invoiced &&
        (sales_order.status === 'shipped' || sales_order.status === 'confirmed')
      ) {
        await this.prisma.sales_orders.update({
          where: { id: sales_order_id },
          data: {
            status: 'invoiced',
            updated_at: new Date(),
          },
        });

        this.logger.log(
          `[checkSOStatus] Sales order #${sales_order_id} marked as invoiced`,
        );
      }
    }
  }

  // ─── REVERSIÓN AL ANULAR (Fase 2) ───────────────────────────

  /**
   * Reversión de stock al anular una remisión ya materializada
   * (outbound entregada / inbound recibida). Simétrica al movimiento original:
   *
   *   outbound customer_delivery : stock_out -qty  →  return   +qty (reingreso vendible)
   *   outbound transfer_out      : stock_out -qty  →  transfer +qty (reingreso al origen)
   *   inbound  purchase_receipt  : stock_in  +qty  →  stock_out -qty
   *   inbound  transfer_in       : transfer  +qty  →  transfer -qty (destino)
   *   inbound  customer_return   : return    +qty  →  stock_out -qty
   *
   * Idempotente: si ya existe un movimiento de reversa para esta remisión
   * (`notes` contiene `VOID-REV #{id}`) no hace nada.
   *
   * Precondición: sólo revierte si EXISTE el movimiento original que ESTE
   * listener creó (`Despacho remisión #{id}` para outbound, `remisión #{id}`
   * para inbound). Evita reversar recepciones delegadas a PurchaseOrdersService
   * (que llevan otra glosa) o líneas de servicio que nunca movieron stock —
   * disparar un stock_out sin entrada previa corrompería el inventario.
   *
   * Aislado: los fallos por línea se loguean, nunca re-lanzan (el estado del
   * documento ya es `voided`).
   */
  private async reverseStockOnVoid(
    dispatch_note: any,
    dispatch_number: string,
  ): Promise<void> {
    const id: number = dispatch_note.id;
    const direction: string = dispatch_note.direction;
    const subtype: string = dispatch_note.subtype;
    const userId = RequestContextService.getUserId();

    // Idempotencia: ¿ya se revirtió? Token con delimitadores `[VOID-REV#N]`
    // para evitar colisión de substring (`#1` vs `#12`) — un falso positivo
    // aquí saltaría la reversa y perdería el reingreso/salida de stock.
    const alreadyReversed = await this.prisma
      .withoutScope()
      .inventory_movements.findFirst({
        where: { notes: { contains: `[VOID-REV#${id}]` } },
        select: { id: true },
      });
    if (alreadyReversed) {
      this.logger.warn(
        `[voided] Remisión #${dispatch_number}: reversa ya aplicada (VOID-REV existe) — se omite`,
      );
      return;
    }

    // Precondición: el movimiento original debe existir (lo creó este listener).
    //
    // El `contains` es solo PREFILTRO (sin frontera de palabra): casa el token
    // delimitado nuevo O la glosa legada, y `matchesDispatchMarker` confirma en
    // JS. Es el más peligroso de los tres guards: un falso positivo por colisión
    // de substring (`#1` dentro de `#12`) dispararía un `stock_out` fantasma de
    // mercancía que nunca entró.
    const originalMarker =
      direction === 'outbound'
        ? deliveryNoteOf(id)
        : `remisión #${id}`;
    const originalCandidates = await this.prisma
      .withoutScope()
      .inventory_movements.findMany({
        where: {
          OR: [
            { notes: { contains: this.receiptTag(id) } },
            { notes: { contains: originalMarker } },
          ],
        },
        select: {
          id: true,
          notes: true,
          product_id: true,
          product_variant_id: true,
          to_location_id: true,
          quantity: true,
        },
      });
    const originalMovements = originalCandidates.filter((m) =>
      this.matchesDispatchMarker(m.notes, id, originalMarker),
    );
    if (originalMovements.length === 0) {
      this.logger.warn(
        `[voided] Remisión #${dispatch_number}: sin movimiento original (${originalMarker}) — ` +
          `stock no movido por este listener (recepción delegada a PO o líneas de servicio); no se revierte stock`,
      );
      return;
    }

    const reason = `Reversa anulación [VOID-REV#${id}]`;

    // Resolutor de ubicación por dirección (mirror de handleDelivered /
    // handleReceived).
    const resolveLoc = (item: { location_id: number | null }): number | null =>
      direction === 'outbound'
        ? item.location_id ?? dispatch_note.dispatch_location_id ?? null
        : dispatch_note.to_location_id ??
          item.location_id ??
          dispatch_note.dispatch_location_id ??
          null;

    // La reversa mueve exactamente lo que movió el commit o la devolución:
    // paquetes en sus unidades y combos en sus componentes. Una devolución de
    // cliente sale por lo que dice su movimiento: lo desechado nunca entró
    // (QUI-1127) y las recibidas antes de QUI-1376 repusieron la cantidad
    // comercial (1 caja = 1 unidad).
    const stockMoves: StockMove[] =
      subtype === 'customer_return'
        ? originalMovements.map((m) => ({
            item: { location_id: m.to_location_id },
            product_id: m.product_id,
            product_variant_id: m.product_variant_id,
            quantity: Math.abs(m.quantity),
            order_line: null,
          }))
        : await this.resolveStockMoves(dispatch_note);

    // QUI-1419 — anular una entrega regresa el costo de la salida que sacó cada línea: esta
    // remisión u otra. Anular una devolución deshace lo que su recepción cargó.
    const window = await this.movementsOfNoteWindow(dispatch_note);
    const deliveredLots =
      direction === 'outbound' && subtype !== 'transfer_out'
        ? await this.returnedLots(
            this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
            id,
            stockMoves,
            window,
            true,
          )
        : null;
    const voidedExits: CostExit[] = [];
    const received_cost =
      subtype === 'customer_return'
        ? (await this.receivedReturnRows(dispatch_note)).reduce(
            (sum, row) => sum + Math.abs(Number(row.total_cost ?? 0)),
            0,
          )
        : 0;

    let reversedLines = 0;
    let reversedCost = 0;
    for (const [index, move] of stockMoves.entries()) {
      const { item, product_id, product_variant_id, quantity: qty } = move;
      const location_id = resolveLoc(item);
      if (!location_id) continue;
      if (!qty || qty <= 0) continue;

      if (deliveredLots) {
        // customer_delivery → reingreso vendible, al costo con el que salió (QUI-1419).
        const lots = deliveredLots[index];
        try {
          const costs = await this.restockVoidedDelivery(lots, {
            product_id,
            variant_id: product_variant_id ?? undefined,
            location_id,
            quantity_change: qty,
            reason,
            user_id: userId ?? undefined,
            create_movement: true,
          });
          addReturnedCosts(voidedExits, lots.map((lot) => lot.exit), costs);
          reversedLines++;
        } catch (err: any) {
          this.logger.error(
            `[voided] Falló reversa de stock para producto ${product_id} en remisión #${dispatch_number}: ${err.message}`,
          );
        }
        continue;
      }

      // Construir el movimiento de reversa por caso.
      let params: UpdateStockParams;
      if (direction === 'outbound') {
        // transfer_out → reingreso a la ubicación desde donde salió (+qty).
        params = {
          product_id,
          variant_id: product_variant_id ?? undefined,
          location_id,
          quantity_change: qty,
          movement_type: 'transfer',
          reason,
          user_id: userId ?? undefined,
          from_location_id: dispatch_note.to_location_id ?? undefined,
          to_location_id: location_id,
          create_movement: true,
        };
      } else {
        // inbound → salida que reversa la entrada (-qty).
        if (subtype === 'transfer_in') {
          params = {
            product_id,
            variant_id: product_variant_id ?? undefined,
            location_id,
            quantity_change: -qty,
            movement_type: 'transfer',
            reason,
            user_id: userId ?? undefined,
            from_location_id: location_id,
            to_location_id: dispatch_note.from_location_id ?? undefined,
            create_movement: true,
          };
        } else {
          // purchase_receipt / customer_return → stock_out.
          params = {
            product_id,
            variant_id: product_variant_id ?? undefined,
            location_id,
            quantity_change: -qty,
            movement_type: 'stock_out',
            reason,
            user_id: userId ?? undefined,
            create_movement: true,
          };
        }
      }

      try {
        const r = await this.stockLevelManager.updateStock(params);
        reversedCost += Number(r.cost_snapshot?.total_cost || 0);
        reversedLines++;
      } catch (err: any) {
        this.logger.error(
          `[voided] Falló reversa de stock para producto ${product_id} en remisión #${dispatch_number}: ${err.message}`,
        );
      }
    }

    if (deliveredLots) reversedCost = returnedTotal(voidedExits);

    this.logger.log(
      `[voided] Remisión #${dispatch_number}: stock revertido (${direction}/${subtype}) — ${reversedLines} línea(s)`,
    );

    // Fase 4 — reversa CONTABLE de la anulación. Sólo para los casos cuyo
    // asiento original posteó ESTE módulo (mismos gates que cogs/received):
    //  - outbound customer_delivery (STANDALONE o ligada a una orden): BUG-2 —
    //    ambas postean COGS en dispatch_note.delivered, así que anular DEBE
    //    reversarlo (dispatch_note.void) para mantener el libro balanceado.
    //  - inbound purchase_receipt / customer_return (posteó dispatch_note.received)
    // Los traslados y las remisiones ligadas a un sales_order (SO) NO postearon
    // asiento propio en este módulo → no se reversa contablemente (su
    // contabilidad la maneja su propio ciclo / no existe).
    const shouldReverseAccounting =
      (direction === 'outbound' &&
        subtype === 'customer_delivery' &&
        !dispatch_note.sales_order_id) ||
      (direction === 'inbound' &&
        (subtype === 'purchase_receipt' || subtype === 'customer_return'));

    if (shouldReverseAccounting && reversedCost > 0) {
      const organization_id = await this.resolveOrgId(dispatch_note.store_id);
      if (organization_id && this.eventEmitter) {
        let supplier:
          | { id: number; name?: string; tax_id?: string }
          | undefined;
        if (subtype === 'purchase_receipt' && dispatch_note.supplier_id) {
          try {
            const s = await this.prisma.withoutScope().suppliers.findUnique({
              where: { id: dispatch_note.supplier_id },
              select: { id: true, name: true, tax_id: true },
            });
            if (s) {
              supplier = {
                id: s.id,
                name: s.name ?? undefined,
                tax_id: s.tax_id ?? undefined,
              };
            }
          } catch {
            // best-effort (ver handleReceived)
          }
        }

        this.eventEmitter.emit('dispatch_note.accounting.void', {
          dispatch_note_id: id,
          dispatch_number,
          organization_id,
          store_id: dispatch_note.store_id,
          direction,
          subtype,
          total_cost: reversedCost,
          ...(deliveredLots ? { cost_exits: voidedExits } : {}),
          ...(received_cost > 0 ? { received_cost } : {}),
          occurred_at: dispatch_note.voided_at ?? new Date(),
          user_id: userId ?? undefined,
          supplier,
        });
      }
    }
  }

  /** Una línea de una remisión anulada vuelve a la bodega. Devuelve el costo de cada salida. */
  private async restockVoidedDelivery(
    lots: readonly SoldLot[],
    params: Parameters<typeof restockAtSoldCost>[3],
  ): Promise<number[]> {
    const afterCommit: Array<() => void> = [];
    const { costs } = await this.prisma.$transaction((tx) =>
      restockAtSoldCost(tx as Prisma.TransactionClient, this.stockLevelManager, lots, {
        ...params,
        afterCommit,
      }),
    );
    for (const publish of afterCommit) {
      try {
        publish();
      } catch (error) {
        this.logger.warn(
          `[voided] Stock committed; notification failed: ${(error as Error).message}`,
        );
      }
    }
    return costs;
  }

  /**
   * Libera el flag `inventory_committed` de los `order_items` de la orden
   * ligada, invirtiendo el claim atómico que hizo `commitDispatchDelivery` al
   * entregar. Libera la línea que la remisión lleva; sin vínculo usa un match
   * claim-once (producto + variante) para liberar UN order_item por línea,
   * evitando liberar de más cuando la orden repite el producto. Aislado: los fallos se
   * loguean, no re-lanzan.
   */
  private async releaseCommittedOrderItems(dispatch_note: any): Promise<void> {
    if (!dispatch_note.order_id) return;
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: dispatch_note.order_id },
        include: {
          order_items: {
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              inventory_committed: true,
            },
          },
        },
      });
      if (!order) return;

      // Claim-once inverso: por cada línea de la remisión libera un order_item
      // committed que haga match por producto + variante.
      const available = (order.order_items ?? []).filter(
        (oi) => oi.inventory_committed,
      );
      const toRelease: number[] = [];
      for (const line of dispatch_note.dispatch_note_items) {
        const idx = available.findIndex((oi) =>
          line.sales_order_item_id != null
            ? oi.id === line.sales_order_item_id
            : oi.product_id === line.product_id &&
              (oi.product_variant_id ?? null) ===
                (line.product_variant_id ?? null),
        );
        if (idx >= 0) {
          toRelease.push(available[idx].id);
          available.splice(idx, 1);
        }
      }
      if (toRelease.length === 0) return;

      // Línea partida: si otra remisión entregada ya sacó unidades, la marca se
      // queda y la próxima salida descuenta solo lo que falta.
      const released = await linesFreedByVoid(this.prisma.withoutScope(), {
        order_id: dispatch_note.order_id,
        line_ids: toRelease,
        voided_note_id: dispatch_note.id,
      });
      if (released.length === 0) return;

      await this.prisma.order_items.updateMany({
        where: { id: { in: released }, inventory_committed: true },
        data: { inventory_committed: false, inventory_committed_at: null },
      });

      this.logger.log(
        `[voided] Remisión #${dispatch_note.dispatch_number}: ${released.length} order_item(s) liberados (inventory_committed=false)`,
      );
    } catch (err: any) {
      this.logger.error(
        `[voided] Falló liberar inventory_committed para remisión #${dispatch_note.dispatch_number}: ${err.message}`,
      );
    }
  }

  // ─── SERIAL LIFECYCLE (QUI-431) ─────────────────────────────

  /**
   * Load the serial pool ids linked to a set of dispatch_note_items via the
   * polymorphic junction `sales_document_serials`
   * (document_item_type = 'dispatch_note_item'). Returns [] when no serials are
   * linked (the common case: no serialized goods on the remisión).
   */
  private async getLinkedDispatchSerialIds(
    dispatch_note_item_ids: number[],
  ): Promise<number[]> {
    if (dispatch_note_item_ids.length === 0) return [];
    const links = await this.prisma.sales_document_serials.findMany({
      where: {
        document_item_type: sales_document_item_type_enum.dispatch_note_item,
        document_item_id: { in: dispatch_note_item_ids },
      },
      select: { serial_number_id: true },
    });
    return links.map((l) => l.serial_number_id);
  }

  /**
   * Seriales enlazados a cada línea de la remisión. Confirmar deja en `lot_serial`
   * los que se escribieron: sin ninguno no se consulta nada.
   */
  private async linkedSerialsByLine(
    items: Array<{ id: number; lot_serial: string | null }>,
  ): Promise<Map<number, number[]>> {
    const item_ids = items.filter((i) => i.lot_serial).map((i) => i.id);
    const byLine = new Map<number, number[]>();
    if (!this.serials || item_ids.length === 0) return byLine;
    const links = await this.prisma.sales_document_serials.findMany({
      where: {
        document_item_type: sales_document_item_type_enum.dispatch_note_item,
        document_item_id: { in: item_ids },
      },
      select: { document_item_id: true, serial_number_id: true },
      orderBy: { id: 'asc' },
    });
    for (const link of links) {
      const ids = byLine.get(link.document_item_id) ?? [];
      ids.push(link.serial_number_id);
      byLine.set(link.document_item_id, ids);
    }
    return byLine;
  }

  /**
   * QUI-1424 — compra recibida sin orden: los seriales escritos al confirmarla
   * quedan en la bodega. Con orden lo hace `PurchaseOrdersService.receive()`.
   */
  private async enterReceiptSerials(
    items: Array<{
      id: number;
      lot_serial: string | null;
      product_id: number;
      product_variant_id: number | null;
      location_id: number | null;
      unit_price: Prisma.Decimal | null;
    }>,
    resolveLocationId: (item: { location_id: number | null }) => number | null,
  ): Promise<void> {
    if (!this.serials) return;
    const serialsByLine = await this.linkedSerialsByLine(items);
    for (const item of items) {
      const ids = serialsByLine.get(item.id);
      const location_id = resolveLocationId(item);
      if (!ids || !location_id) continue;
      try {
        await this.serials.enterStock(ids, {
          product_id: item.product_id,
          product_variant_id: item.product_variant_id ?? undefined,
          location_id,
          unit_cost: Number(item.unit_price) || undefined,
        });
      } catch (err: any) {
        this.logger.error(
          `[received] Failed to put serials in stock for line #${item.id}: ${err.message}`,
        );
      }
    }
  }

  /**
   * QUI-1424 — anular una compra borra los seriales que registró y que no
   * quedaron en existencias, para poder escribirlos otra vez: los que nunca
   * llegaron y, si la anulación saca la mercancía (compra sin orden), los
   * recibidos. Aislado: los fallos se loguean, nunca re-lanzan.
   */
  private async removeReceiptSerials(dispatch_note: {
    direction: string;
    subtype: string;
    delivered_at: Date | null;
    purchase_order_id: number | null;
    dispatch_number: string;
    dispatch_note_items: Array<{ id: number }>;
  }): Promise<void> {
    if (
      !this.serials ||
      dispatch_note.direction !== 'inbound' ||
      dispatch_note.subtype !== 'purchase_receipt'
    ) {
      return;
    }
    const leftStock =
      dispatch_note.delivered_at != null &&
      dispatch_note.purchase_order_id == null;
    try {
      await this.prisma.$transaction(async (tx) => {
        const links = await tx.sales_document_serials.findMany({
          where: {
            document_item_type: sales_document_item_type_enum.dispatch_note_item,
            document_item_id: {
              in: dispatch_note.dispatch_note_items.map((i) => i.id),
            },
            serial: {
              status: {
                in: leftStock
                  ? [serial_status_enum.in_transit, serial_status_enum.in_stock]
                  : [serial_status_enum.in_transit],
              },
            },
          },
          select: { id: true, serial_number_id: true },
        });
        if (links.length === 0) return;
        await tx.sales_document_serials.deleteMany({
          where: { id: { in: links.map((l) => l.id) } },
        });
        // Con otro documento de por medio (vendido y devuelto) se conserva.
        await tx.inventory_serial_numbers.deleteMany({
          where: {
            id: { in: links.map((l) => l.serial_number_id) },
            sales_document_serials: { none: {} },
          },
        });
      });
    } catch (err: any) {
      this.logger.error(
        `[voided] Failed to remove receipt serials for dispatch note #${dispatch_note.dispatch_number}: ${err.message}`,
      );
    }
  }

  /**
   * Stock movements of the lines of a remisión, in stock units. Lines travel in
   * the COMMERCIAL unit of the document (1 box), so each one is converted with
   * its order line — for a customer return, the order of the remisión it comes
   * from — and a combo moves its components, exactly as the delivery commit did
   * (`OrderStockCommitService`). Without an order there is no presentation and
   * the quantity is already in stock units.
   */
  private async resolveStockMoves(dispatch_note: any): Promise<StockMove[]> {
    const db: any = this.prisma.withoutScope();
    const items: any[] = dispatch_note.dispatch_note_items ?? [];
    let order_id: number | null = dispatch_note.order_id ?? null;
    if (order_id == null && dispatch_note.related_dispatch_id) {
      const related = await db.dispatch_notes.findFirst({
        where: {
          id: dispatch_note.related_dispatch_id,
          store_id: dispatch_note.store_id,
        },
        select: { order_id: true },
      });
      order_id = related?.order_id ?? null;
    }
    const orderLines: Array<
      ReturnedLine & { quantity: number; stock_units_consumed: number | null }
    > = order_id
      ? await db.order_items.findMany({
          where: { order_id },
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            quantity: true,
            stock_units_consumed: true,
            order_id: true,
            addons_consumed_at: true,
            fulfillment_destination: true,
          },
        })
      : [];
    const comboLeaves = await loadComboLeaves(
      db,
      dispatch_note.store_id,
      items.map((item) => item.product_id),
    );

    return items.flatMap((item) => {
      const line =
        (item.sales_order_item_id != null
          ? orderLines.find((l) => l.id === item.sales_order_item_id)
          : undefined) ??
        orderLines.find(
          (l) =>
            l.product_id === item.product_id &&
            (l.product_variant_id ?? null) === (item.product_variant_id ?? null),
        );
      const units = resolveLineStockUnits(
        item.dispatched_quantity,
        line?.quantity,
        line?.stock_units_consumed,
      );
      const leaves = comboLeaves.get(item.product_id);
      if (!leaves) {
        return [
          {
            item,
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            quantity: units,
            order_line: line ?? null,
          },
        ];
      }
      return leaves
        .filter((leaf) => leaf.track_inventory && leaf.product_type !== 'service')
        .map((leaf) => ({
          item,
          product_id: leaf.product_id,
          product_variant_id: null,
          quantity: Number((leaf.quantity * Number(units)).toFixed(6)),
          order_line: line ?? null,
        }));
    });
  }

  /**
   * QUI-1396 — entra lo recibido, por tandas: cada tanda es una transacción que
   * lee una vez los datos de referencia. Si la tanda no se puede guardar entera
   * (una línea falla, o alguien tiene tomada alguna de sus filas), no queda nada
   * de ella y sus líneas entran de una en una: la que falla se anota y las demás
   * entran, como siempre. Devuelve el costo de lo que entró.
   */
  private async receiveLines(
    dispatch_note_id: number,
    lines: UpdateStockParams[],
    describeFailure: (line: UpdateStockParams, err: Error) => string,
  ): Promise<number> {
    let cost = 0;
    let recorded = 0;
    for (let start = 0; start < lines.length; start += RECEIVE_BATCH_LINES) {
      const chunk = lines.slice(start, start + RECEIVE_BATCH_LINES);
      const together =
        chunk.length > 1
          ? await this.receiveTogether(dispatch_note_id, chunk, recorded)
          : null;
      if (together) {
        cost += together.cost;
        recorded += together.recorded;
        continue;
      }
      for (const line of chunk) {
        try {
          const r = await this.stockLevelManager.updateStock(line);
          cost += Number(r.cost_snapshot?.total_cost || 0);
          if (r.transaction) recorded += 1;
        } catch (err) {
          this.logger.error(describeFailure(line, err as Error));
        }
      }
    }
    return cost;
  }

  /** Una tanda entera, o `null` si no quedó nada guardado. */
  private async receiveTogether(
    dispatch_note_id: number,
    lines: UpdateStockParams[],
    recordedBefore: number,
  ): Promise<{ cost: number; recorded: number } | null> {
    const afterCommit: Array<() => void> = [];
    let cost = 0;
    let recorded = 0;
    let written = false;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          // Toma todas las filas sin esperar: así dos recepciones con los mismos
          // productos en otro orden no se bloquean entre sí.
          await claimDeliveryRows(tx, {
            orderId: null,
            reservedForType: 'dispatch_note',
            reservedForId: dispatch_note_id,
            productIds: [...new Set(lines.map((line) => line.product_id))],
          });
          await runStockBatch(tx, async () => {
            stockBatchOf(tx)?.hint(
              lines.map((line) => ({
                product_id: line.product_id,
                product_variant_id: line.variant_id,
              })),
            );
            for (const line of lines) {
              const r = await this.stockLevelManager.updateStock(
                { ...line, afterCommit },
                tx as Prisma.TransactionClient,
              );
              cost += Number(r.cost_snapshot?.total_cost || 0);
              if (r.transaction) recorded += 1;
            }
          });
          written = true;
        },
        { timeout: 30_000 },
      );
    } catch (error) {
      // Falló antes de confirmar: se deshizo entera. Si se cayó justo al
      // confirmar no se sabe, y repetirla duplicaría las existencias: se mira.
      const saved =
        written &&
        (await this.prisma.withoutScope().inventory_movements.count({
          where: { notes: lines[0].reason },
        })) > recordedBefore;
      if (!saved) {
        this.logger.warn(
          `[received] Dispatch note #${dispatch_note_id}: batch not saved, receiving line by line (${(error as Error).message})`,
        );
        return null;
      }
    }
    for (const publish of afterCommit) {
      try {
        publish();
      } catch (error) {
        this.logger.warn(
          `[received] Stock committed; notification failed: ${(error as Error).message}`,
        );
      }
    }
    return { cost, recorded };
  }

  /**
   * Puts a customer return back in stock: all of its lines and serials or none.
   * Lines marked `discard` (damaged goods, QUI-1127) stay OUT: they already
   * left with the original delivery. Returns the cost that came back, by the exit
   * that took it out.
   */
  private async restockCustomerReturn(
    dispatch_note: any,
    resolveLocationId: (item: { location_id: number | null }) => number | null,
    user_id: number | undefined,
  ): Promise<CostExit[]> {
    const moves = (await this.resolveStockMoves(dispatch_note)).filter((move) => {
      if (move.item.return_disposition === 'discard') {
        this.logger.log(
          `[received] Dispatch note #${dispatch_note.dispatch_number}: product ${move.product_id} discarded (${move.item.disposition_reason ?? 'no reason'}) — not restocked`,
        );
        return false;
      }
      return !!resolveLocationId(move.item) && move.quantity > 0;
    });
    const afterCommit: Array<() => void> = [];
    const exits: CostExit[] = [];
    const window = await this.relatedNoteWindow(dispatch_note);
    await this.prisma.$transaction(async (tx) => {
      // QUI-1419 — vuelve al costo con el que salió, no al de hoy.
      const lots = await this.returnedLots(
        tx as Prisma.TransactionClient,
        dispatch_note.related_dispatch_id,
        moves,
        window,
      );
      // QUI-1396 — una tanda: los datos de referencia se leen una vez y todo se
      // escribe antes de los seriales, en esta misma transacción.
      await runStockBatch(tx, async () => {
        for (const [index, move] of moves.entries()) {
          const { costs } = await restockAtSoldCost(
            tx as Prisma.TransactionClient,
            this.stockLevelManager,
            lots[index],
            {
              product_id: move.product_id,
              variant_id: move.product_variant_id ?? undefined,
              location_id: resolveLocationId(move.item)!,
              quantity_change: move.quantity,
              reason: returnNoteOf(dispatch_note.id),
              user_id,
              create_movement: true,
              afterCommit,
            },
          );
          addReturnedCosts(exits, lots[index].map((lot) => lot.exit), costs);
        }
      });
      await this.settleReturnedSerials(
        dispatch_note.dispatch_note_items ?? [],
        tx as Prisma.TransactionClient,
      );
    });
    for (const publish of afterCommit) {
      try {
        publish();
      } catch (error) {
        this.logger.warn(
          `[received] Stock committed; notification failed: ${(error as Error).message}`,
        );
      }
    }
    return exits;
  }

  /**
   * Serials tied to the lines of a customer return: back to `in_stock` (and
   * free for another remisión), or `damaged` when the line is discarded.
   */
  private async settleReturnedSerials(
    items: Array<{ id: number; return_disposition?: string | null }>,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (!this.serials || items.length === 0) return;
    const links = await tx.sales_document_serials.findMany({
      where: {
        document_item_type: sales_document_item_type_enum.dispatch_note_item,
        document_item_id: { in: items.map((item) => item.id) },
      },
      select: {
        id: true,
        document_item_id: true,
        serial_number_id: true,
        serial: { select: { status: true } },
      },
    });
    for (const link of links) {
      const discarded =
        items.find((item) => item.id === link.document_item_id)
          ?.return_disposition === 'discard';
      if (link.serial.status === serial_status_enum.sold) {
        await this.serials.transition(
          link.serial_number_id,
          serial_status_enum.returned,
          tx,
        );
      }
      await this.serials.transition(
        link.serial_number_id,
        discarded ? serial_status_enum.damaged : serial_status_enum.in_stock,
        tx,
      );
      if (!discarded) {
        await tx.sales_document_serials.delete({ where: { id: link.id } });
      }
    }
  }

  /**
   * deliver: transition every serial linked to this remisión reserved → sold.
   * All transitions share ONE $transaction so the serial states move
   * atomically; `transition()` no-ops when a serial is already `sold` (so a
   * re-fired delivered event is safe). Isolated from the stock flow: failures
   * are logged, never re-thrown (the stock side is already committed).
   */
  private async markDispatchSerialsSold(
    dispatch_note_item_ids: number[],
    dispatch_number: string,
  ): Promise<void> {
    if (!this.serials) return; // unit-test construction (no serial service)
    try {
      const serialIds = await this.getLinkedDispatchSerialIds(
        dispatch_note_item_ids,
      );
      if (serialIds.length === 0) return;

      await this.prisma.$transaction(async (tx) => {
        for (const serial_id of serialIds) {
          await this.serials!.transition(
            serial_id,
            serial_status_enum.sold,
            tx,
          );
        }
      });

      this.logger.log(
        `[delivered] Dispatch note #${dispatch_number}: ${serialIds.length} serial(s) marked sold`,
      );
    } catch (err: any) {
      this.logger.error(
        `[delivered] Failed to transition serials to sold for dispatch note #${dispatch_number}: ${err.message}`,
      );
    }
  }

  /**
   * void: transition every serial linked to this remisión reserved → in_stock
   * and unlink it (delete the junction row) so it rejoins the sellable pool and
   * can be re-dispatched. All in ONE $transaction. Isolated: failures logged,
   * never re-thrown.
   */
  private async revertDispatchSerialsToStock(
    dispatch_note_item_ids: number[],
    dispatch_number: string,
  ): Promise<void> {
    if (!this.serials) return; // unit-test construction (no serial service)
    try {
      const serialIds = await this.getLinkedDispatchSerialIds(
        dispatch_note_item_ids,
      );
      if (serialIds.length === 0) return;

      await this.prisma.$transaction(async (tx) => {
        for (const serial_id of serialIds) {
          await this.serials!.transition(
            serial_id,
            serial_status_enum.in_stock,
            tx,
          );
        }
        // Unlink: delete the junction rows for these dispatch lines so the
        // serial is free to be linked to a future remisión (the
        // @@unique([document_item_type, serial_number_id]) guard otherwise
        // blocks re-dispatch).
        await tx.sales_document_serials.deleteMany({
          where: {
            document_item_type:
              sales_document_item_type_enum.dispatch_note_item,
            document_item_id: { in: dispatch_note_item_ids },
          },
        });
      });

      this.logger.log(
        `[voided] Dispatch note #${dispatch_number}: ${serialIds.length} serial(s) reverted to in_stock and unlinked`,
      );
    } catch (err: any) {
      this.logger.error(
        `[voided] Failed to revert serials for dispatch note #${dispatch_number}: ${err.message}`,
      );
    }
  }
}
