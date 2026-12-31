import {
  NOT_ANNEXED_REPLACEMENT_WHERE,
  isAnnexedReplacementNote,
} from '../utils/return-replacement.util';
import {
  deliverOrderNoteDishesInTx,
} from '../utils/deliver-dishes.util';
import { findMissingSerialLines } from '../../dispatch-routes/utils/route-missing-serials.util';
import { STOP_NOTE_ITEMS_SELECT } from '../../dispatch-routes/utils/route-stop-includes';
import { KitchenFireService } from '../../kitchen-fire/kitchen-fire.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { DispatchFulfillmentListener } from '../listeners/dispatch-fulfillment.listener';
import { DispatchCouriersService } from '../../dispatch-couriers/dispatch-couriers.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  dispatch_note_status_enum,
  dispatch_note_direction_enum,
  serial_status_enum,
  sales_document_item_type_enum,
  Prisma,
} from '@prisma/client';
import {
  ConfirmDispatchNoteDto,
  DeliverDispatchNoteDto,
  VoidDispatchNoteDto,
} from '../dto';
import { ConfirmDispatchNoteItemSerialsDto } from '../dto/confirm-dispatch-note.dto';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { Turns } from 'src/common/utils/turns.util';
import { OrderFlowService, SENT_NOTE_WHERE } from '../../orders/order-flow/order-flow.service';
import { CreditNoteBalanceService } from '../../invoicing/credit-notes/credit-note-balance.service';
import {
  OPEN_RETURN_NOTE_WHERE,
  loadUndeliveredReturns,
} from '../../invoicing/credit-notes/undelivered-return.util';
import { DispatchNoteDeliveredEvent } from '../types/dispatch-note-delivered-event.type';
import {
  ReleasedNoteStop,
  releaseOpenStopsOfNoteInTx,
} from '../../dispatch-routes/utils/release-note-stops';
import { emitCarrierRouteUpdated } from '../../dispatch-routes/utils/carrier-route-guard';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import { receiptStockUnits } from '../../orders/purchase-orders/purchase-uom-factor.util';
import { assertReturnNoteFits } from '../../orders/order-flow/utils/return-decision-limits.util';

/** Espacio del candado por remisión: `pg_try_advisory_xact_lock(KEY, id)`. */
const RECEIVE_LOCK_KEY = 1396;
/** Tope de una recepción: el candado se suelta solo si el proceso se cae. */
const RECEIVE_TIMEOUT_MS = 300_000;
/**
 * Recepciones a la vez por proceso. Cada una retiene una conexión para el candado
 * y trabaja con otras del mismo grupo (20): con tantas como conexiones, ninguna
 * avanza y se traban las demás pantallas.
 */
export const MAX_RECEIPTS_AT_ONCE = 5;
const receiptTurns = new Turns(MAX_RECEIPTS_AT_ONCE);

type DispatchNoteStatus = dispatch_note_status_enum;
type DispatchNoteDirection = dispatch_note_direction_enum;

/**
 * Valid state transitions per direction. Outbound follows the classic
 * draft→confirmed→delivered→invoiced cycle. Inbound follows
 * draft→confirmed→received (received is terminal for inbound — invoiced
 * does not apply).
 */
const VALID_TRANSITIONS_BY_DIRECTION: Record<
  DispatchNoteDirection,
  Record<DispatchNoteStatus, DispatchNoteStatus[]>
> = {
  outbound: {
    // delivered → voided is now VALID (Fase 2): voiding a delivered remisión
    // triggers the symmetric stock reversal in the listener. Once invoiced,
    // void is blocked (invoiced: []) — that requires a credit note.
    draft: ['confirmed', 'voided'],
    confirmed: ['delivered', 'voided'],
    delivered: ['invoiced', 'voided'],
    received: [],
    invoiced: [],
    voided: [],
  },
  inbound: {
    // received → voided is now VALID (Fase 2): voiding a received inbound
    // remisión reverses the stock-in via the listener (stock_out -qty).
    draft: ['confirmed', 'voided'],
    confirmed: ['received', 'voided'],
    delivered: [],
    received: ['voided'],
    invoiced: [],
    voided: [],
  },
};

const DISPATCH_NOTE_INCLUDE = {
  dispatch_note_items: {
    include: {
      product: true,
      product_variant: true,
      location: true,
    },
  },
  customer: {
    select: {
      id: true,
      first_name: true,
      last_name: true,
      email: true,
      phone: true,
    },
  },
  sales_order: {
    select: {
      id: true,
      order_number: true,
      status: true,
    },
  },
  dispatch_location: {
    select: {
      id: true,
      name: true,
      code: true,
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  confirmed_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  delivered_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  voided_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
};

@Injectable()
export class DispatchNoteFlowService {
  private readonly logger = new Logger(DispatchNoteFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly serialEnforcement: SerialNumberEnforcementService,
    private readonly serials: InventorySerialNumbersService,
    // QUI-893 B3 — cash-session gate of an off-route contra entrega invoice.
    // `@Optional()` keeps the manual 4-arg constructions of older specs.
    @Optional() private readonly orderFlowService?: OrderFlowService,
    // Despacho rápido: guarda el nombre usado. Opcional por la misma razón.
    @Optional() private readonly couriers?: DispatchCouriersService,
    // Confirmar entrega los platos: historial de la orden y tableros de cocina.
    @Optional() private readonly orderHistory?: OrderHistoryService,
    @Optional() private readonly kitchenFire?: KitchenFireService,
    @Optional() private readonly dispatchFulfillment?: DispatchFulfillmentListener,
  ) {}

  /**
   * Entrega los platos de un borrador dentro de la transacción que lo confirma,
   * sea aquí o en una planilla. `together` son los otros borradores de la orden que
   * se confirman a la vez: un plato repartido entre ellos sale completo. Devuelve
   * los tickets para {@link announceKitchen}.
   */
  async deliverDraftDishesInTx(
    tx: Prisma.TransactionClient,
    note: { id: number; order_id: number | null; store_id: number; together?: number[] },
  ): Promise<number[]> {
    const context = RequestContextService.getContext();
    if (note.order_id == null) return [];
    return deliverOrderNoteDishesInTx(
      tx,
      {
        order_id: note.order_id,
        store_id: note.store_id,
        note_ids: [note.id, ...(note.together ?? [])],
      },
      {
        organization_id: context?.organization_id ?? null,
        user_id: context?.user_id ?? null,
      },
      this.orderHistory,
    );
  }

  /**
   * Confirma los borradores de una orden en la transacción de quien la despacha,
   * con la orden ya bloqueada. Entrega sus platos junto con los de `units`, lo que
   * lleva la remisión que nace con ellos. Los que esperan seriales siguen en
   * borrador: se piden cuando salga la ruta.
   *
   * `confirmed` son los avisos `dispatch_note.confirmed` por emitir tras el commit.
   */
  async confirmOrderDraftsInTx(
    tx: Prisma.TransactionClient,
    scope: { order_id: number; store_id: number; draft_ids: number[] },
    units?: ReadonlyMap<number, number>,
  ) {
    const { order_id, store_id, draft_ids } = scope;
    const context = RequestContextService.getContext();
    const drafts =
      draft_ids.length > 0
        ? await tx.dispatch_notes.findMany({
            where: { id: { in: draft_ids }, order_id, store_id },
            select: {
              id: true,
              dispatch_number: true,
              status: true,
              order_id: true,
              sales_order_id: true,
              dispatch_location_id: true,
              dispatch_note_items: STOP_NOTE_ITEMS_SELECT,
            },
            orderBy: { id: 'asc' },
          })
        : [];
    // Otra persona lo confirmó, lo anuló o lo borró mientras tanto.
    if (
      drafts.length !== draft_ids.length ||
      drafts.some((draft) => draft.status !== 'draft')
    ) {
      throw new VendixHttpException(ErrorCodes.DSP_ORDER_CONCURRENT_001);
    }
    const waiting = new Set(
      (
        await findMissingSerialLines(
          tx,
          drafts.map((dispatch_note) => ({ status: 'pending', dispatch_note })),
          'leaving',
        )
      ).map((line) => line.dispatch_note_id),
    );
    const leaving = drafts.filter((draft) => !waiting.has(draft.id));
    const kitchen_ticket_ids = await deliverOrderNoteDishesInTx(
      tx,
      { order_id, store_id, note_ids: leaving.map((draft) => draft.id), units },
      {
        organization_id: context?.organization_id ?? null,
        user_id: context?.user_id ?? null,
      },
      this.orderHistory,
    );
    for (const draft of leaving) {
      const { count } = await tx.dispatch_notes.updateMany({
        where: { id: draft.id, status: 'draft' },
        data: {
          status: 'confirmed',
          confirmed_by_user_id: context?.user_id,
          confirmed_at: new Date(),
          updated_at: new Date(),
        },
      });
      if (count === 0) throw new VendixHttpException(ErrorCodes.DSP_ORDER_CONCURRENT_001);
    }
    return {
      kitchen_ticket_ids,
      confirmed: leaving.map((draft) => ({
        dispatch_note_id: draft.id,
        dispatch_number: draft.dispatch_number,
        store_id,
        sales_order_id: draft.sales_order_id,
        order_id,
      })),
    };
  }

  /** Tras el commit: pone al día los tableros abiertos. Nunca lanza. */
  async announceKitchen(ticket_ids: ReadonlyArray<number>): Promise<void> {
    for (const ticket_id of new Set(ticket_ids)) {
      await this.kitchenFire?.emitTicketUpdatedEvent(ticket_id);
    }
  }

  /**
   * Guardar un borrador ya no marca la orden enviada: lo hace confirmarlo, si
   * con él sale todo lo que faltaba. Con unidades por remitir, otro borrador o una
   * remisión que sigue en la tienda (planilla sin despachar, esperando repartidor)
   * la orden sigue en preparación. Lo que falta lo cuenta
   * `reconcileOrderFromDispatch`: el resumen `dispatch_fulfillment` no llega a
   * completo si la orden tiene un ítem libre, que no cabe en una remisión.
   */
  async shipOrderSentInFull(note: {
    order_id: number | null;
    store_id: number;
  }): Promise<void> {
    if (note.order_id == null || !this.orderFlowService) return;
    try {
      // El evento lo recalcula sin que nadie lo espere: la pantalla relee la orden
      // al volver y debe verlo al día.
      await this.dispatchFulfillment?.recomputeOrderFulfillment(note.order_id, note.store_id);
      const order = await this.prisma.orders.findFirst({
        where: {
          id: note.order_id,
          store_id: note.store_id,
          state: { in: ['processing', 'pending_payment'] },
        },
        select: { id: true },
      });
      if (!order) return;
      const in_store = await this.prisma.dispatch_notes.count({
        where: {
          order_id: order.id,
          status: { in: ['draft', 'confirmed'] },
          ...NOT_ANNEXED_REPLACEMENT_WHERE,
          NOT: SENT_NOTE_WHERE,
        },
      });
      if (in_store > 0) return;
      await this.orderFlowService.reconcileOrderFromDispatch(order.id, note.store_id);
    } catch (error) {
      // La remisión ya quedó confirmada: su entrega vuelve a poner la orden al día.
      this.logger.error(
        `[confirm] No se pudo marcar enviada la orden #${note.order_id}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * QUI-1130 — post-commit notice to the carrier of each route that lost a
   * stop, same notice `RouteFlowService.releaseStop` sends.
   */
  private notifyReleasedStops(store_id: number, released: ReleasedNoteStop[]) {
    const seen = new Set<number>();
    for (const { route } of released) {
      if (seen.has(route.id)) continue;
      seen.add(route.id);
      emitCarrierRouteUpdated(
        this.eventEmitter,
        store_id,
        route,
        'stop_updated',
      );
      this.logger.log(
        `Parada de la remisión liberada en la planilla ${route.route_number}`,
      );
    }
  }

  private async getDispatchNote(id: number) {
    const dispatch_note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
      include: DISPATCH_NOTE_INCLUDE,
    });

    if (!dispatch_note) {
      throw new NotFoundException(`Remisión #${id} no encontrada`);
    }

    return dispatch_note;
  }

  private validateTransition(
    current_status: DispatchNoteStatus,
    target_status: DispatchNoteStatus,
    direction: DispatchNoteDirection = dispatch_note_direction_enum.outbound,
  ): void {
    const transitions = VALID_TRANSITIONS_BY_DIRECTION[direction];
    const valid_targets = transitions?.[current_status];
    if (!valid_targets || !valid_targets.includes(target_status)) {
      throw new BadRequestException(
        `Transición de estado inválida: no se puede cambiar de '${current_status}' a '${target_status}' (direction: ${direction}). ` +
          `Transiciones válidas desde '${current_status}': [${(valid_targets || []).join(', ') || 'ninguna'}]`,
      );
    }
  }

  /**
   * QUI-1383 — con una nota crédito viva, anular la devolución sacaría la
   * mercancía de la bodega mientras la factura sigue descontada. Bloquea la fila
   * que bloquea la nota al crearse: ninguna se cuela mientras se anula.
   */
  private async assertReturnWithoutNote(
    tx: Prisma.TransactionClient,
    id: number,
    store_id: number,
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT id FROM dispatch_notes WHERE id = ${id} AND store_id = ${store_id} FOR UPDATE
    `;
    const linked = await tx.invoices.findFirst({
      where: {
        store_id,
        ...OPEN_RETURN_NOTE_WHERE,
        OR: [
          { return_resolution: { is: { return_dispatch_note_id: id } } },
          { return_manual_notes: { some: { return_dispatch_note_id: id } } },
        ],
      },
      orderBy: { id: 'asc' },
      select: { id: true, invoice_number: true, status: true },
    });
    const note = linked ?? (await this.noteCoveringReturn(tx, id, store_id));
    if (!note) return;
    const number = note.invoice_number || `#${note.id}`;
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_NOTE_VOID_RETURN_CREDITED,
      note.status === 'accepted'
        ? `La DIAN ya aceptó la nota crédito ${number} de estos productos: la devolución no se puede anular.`
        : `Estos productos están en la nota crédito ${number}. Anula primero la nota para anular la devolución.`,
      { credit_note_id: note.id, credit_note_status: note.status },
    );
  }

  /**
   * Nota que no está ligada a la devolución pero ya descontó sus unidades: la del
   * reembolso de ellas o una hecha a mano antes de que se ligaran. Toda nota crédito
   * bloquea la orden: con ella bloqueada ninguna se cuela.
   */
  private async noteCoveringReturn(
    tx: Prisma.TransactionClient,
    id: number,
    store_id: number,
  ) {
    const stop = await tx.dispatch_route_stops.findFirst({
      where: { return_dispatch_note_id: id, route: { store_id } },
      select: { dispatch_note: { select: { order_id: true } } },
    });
    const order_id = stop?.dispatch_note?.order_id;
    if (!order_id) return undefined;
    await tx.$queryRaw`
      SELECT id FROM orders WHERE id = ${order_id} AND store_id = ${store_id} FOR UPDATE
    `;
    const balance = new CreditNoteBalanceService(this.prisma);
    const returns = await loadUndeliveredReturns(
      tx,
      { credited: (invoice_id) => balance.credited(invoice_id, tx) },
      // Reembolsada por completo, su nota sigue descontando estas unidades.
      { store_id, order_ids: [order_id], include_closed_orders: true },
    );
    return returns.find((row) => row.id === id)?.covering_notes?.[0];
  }

  /**
   * QUI-1396 — de dos toques simultáneos solo uno cambia el estado: el otro
   * espera la fila, la encuentra cambiada y se rechaza como cualquier repetido.
   * Antes pasaban los dos y las existencias salían dos veces.
   */
  private async claimTransition(
    tx: Prisma.TransactionClient,
    note: {
      id: number;
      status: DispatchNoteStatus;
      direction: DispatchNoteDirection;
    },
    target: DispatchNoteStatus,
  ): Promise<void> {
    const claimed = await tx.dispatch_notes.updateMany({
      where: { id: note.id, status: note.status },
      data: { status: target },
    });
    if (claimed.count === 0) {
      this.validateTransition(target, target, note.direction);
    }
  }

  /**
   * Confirm a remisión (draft → confirmed).
   *
   * QUI-431 — Serial enforcement for B2B dispatch. For every dispatch line whose
   * product is serialized (`products.requires_serial_numbers = true`) the caller
   * MUST provide the concrete units being dispatched (as pool ids and/or free
   * text). The confirm step then, ATOMICALLY (one $transaction):
   *   1. Resolves free-text serials into real pool rows.
   *   2. Enforces that exactly `dispatched_quantity` valid in_stock/reserved
   *      serials were supplied (else SERIAL_REQUIRED_001 — the note STAYS draft).
   *   3. Transitions each serial `in_stock → reserved`.
   *   4. Links each serial to the dispatch line via `sales_document_serials`
   *      (document_item_type = 'dispatch_note_item'). The
   *      @@unique([document_item_type, serial_number_id]) constraint is the
   *      anti-double-dispatch guard (SERIAL_DUP_001 on a concurrent commit).
   *      Linking at CONFIRM (not deliver) makes the serial↔line binding durable
   *      so the async deliver/void listeners can find exactly which serials to
   *      transition without ambiguity.
   *   5. Writes a human-readable `lot_serial` CSV snapshot on the line (already
   *      printed on the remisión PDF) and flips status to `confirmed`.
   *
   * QUI-1424 — a purchase receipt is an ENTRY: its typed serials are registered
   * and linked, never reserved, and they become sellable when it is received.
   *
   * Non-serialized products ignore the serial fields completely (the
   * enforcement service no-ops).
   *
   * Despacho rápido (D5) — confirmar entrega los platos de la remisión en la
   * misma transacción: si falta uno, no se confirma nada.
   */
  async confirm(
    id: number,
    dto?: ConfirmDispatchNoteDto,
    /** Queda esperando repartidor: la orden pasa a enviada cuando él salga. */
    options: { awaiting_carrier?: boolean } = {},
  ) {
    const dispatch_note = await this.getDispatchNote(id);

    this.validateTransition(
      dispatch_note.status as DispatchNoteStatus,
      'confirmed',
      dispatch_note.direction as DispatchNoteDirection,
    );

    // Validate customer is active — only for customer-linked notes. Inbound
    // purchase_receipt (supplier_id) and transfer_out/transfer_in (location)
    // carry no customer_id; guarding avoids a Prisma `id must not be null`
    // crash when confirming those bidirectional subtypes.
    if (dispatch_note.customer_id) {
      const customer = await this.prisma.users.findUnique({
        where: { id: dispatch_note.customer_id },
        select: { id: true, state: true },
      });

      if (!customer) {
        throw new BadRequestException('El cliente asociado no existe');
      }
    }

    const user_id = RequestContextService.getUserId();

    // Map per-item serial input by dispatch_note_item_id for O(1) lookup.
    const serialsByItem = new Map(
      (dto?.item_serials ?? []).map((s) => [s.dispatch_note_item_id, s]),
    );

    // Detect whether any line is serialized: most remisiones carry none.
    let anySerialized = false;
    for (const item of dispatch_note.dispatch_note_items) {
      if (await this.serialEnforcement.isSerialized(item.product_id)) {
        anySerialized = true;
        break;
      }
    }

    if (!anySerialized) {
      let kitchen_ticket_ids: number[] = [];
      const updated = await this.prisma.$transaction(async (tx) => {
        kitchen_ticket_ids = await this.deliverDraftDishesInTx(tx, dispatch_note);
        await this.claimTransition(tx, dispatch_note, 'confirmed');
        return tx.dispatch_notes.update({
          where: { id },
          data: {
            status: 'confirmed',
            confirmed_by_user_id: user_id,
            confirmed_at: new Date(),
            updated_at: new Date(),
          },
          include: DISPATCH_NOTE_INCLUDE,
        });
      });

      this.eventEmitter.emit('dispatch_note.confirmed', {
        dispatch_note_id: id,
        dispatch_number: updated.dispatch_number,
        store_id: updated.store_id,
        sales_order_id: updated.sales_order_id,
        order_id: updated.order_id,
      });

      await this.announceKitchen(kitchen_ticket_ids);
      if (!options.awaiting_carrier) await this.shipOrderSentInFull(updated);

      this.logger.log(`Dispatch note #${id} confirmed`);
      return updated;
    }

    const isPurchaseReceipt =
      dispatch_note.direction === 'inbound' &&
      dispatch_note.subtype === 'purchase_receipt';

    // ── Serialized path: enforce + reserve + link + snapshot, all-or-nothing.
    let kitchen_ticket_ids: number[] = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      kitchen_ticket_ids = await this.deliverDraftDishesInTx(tx, dispatch_note);
      if (isPurchaseReceipt) {
        // Dos toques seguidos: el segundo encuentra la remisión ya confirmada.
        await this.claimTransition(tx, dispatch_note, 'confirmed');
        // Repetido entre dos líneas de la misma compra.
        this.serials.cleanTypedSerials(
          (dto?.item_serials ?? []).flatMap((s) => s.serial_numbers ?? []),
        );
      }
      const receiptUnits = isPurchaseReceipt
        ? await receiptStockUnits(
            tx,
            dispatch_note.purchase_order_id,
            dispatch_note.dispatch_note_items,
          )
        : null;
      for (const item of dispatch_note.dispatch_note_items) {
        const isSerialized = await this.serialEnforcement.isSerialized(
          item.product_id,
          tx,
        );
        if (!isSerialized) continue;

        const location_id =
          (isPurchaseReceipt ? dispatch_note.to_location_id : null) ??
          item.location_id ??
          dispatch_note.dispatch_location_id ??
          null;
        if (!location_id) {
          // Serialized goods cannot be dispatched without a location: the pool
          // rows are scoped relationally by location, so we cannot resolve or
          // reserve serials. Reuse SERIAL_REQUIRED_001 with diagnostic context.
          throw new VendixHttpException(
            ErrorCodes.SERIAL_REQUIRED_001,
            'A dispatch location is required to dispatch serialized products',
            { dispatch_note_item_id: item.id, product_id: item.product_id },
          );
        }

        if (isPurchaseReceipt) {
          await this.registerReceiptLineSerials(
            tx,
            { ...item, purchase_order_id: dispatch_note.purchase_order_id },
            location_id,
            receiptUnits?.get(item.id) ?? item.dispatched_quantity,
            serialsByItem.get(item.id)?.serial_numbers,
          );
          continue;
        }

        await this.assignLineSerialsInTx(
          tx,
          item,
          location_id,
          item.dispatched_quantity,
          serialsByItem.get(item.id),
        );
      }

      return tx.dispatch_notes.update({
        where: { id },
        data: {
          status: 'confirmed',
          confirmed_by_user_id: user_id,
          confirmed_at: new Date(),
          updated_at: new Date(),
        },
        include: DISPATCH_NOTE_INCLUDE,
      });
    });

    this.eventEmitter.emit('dispatch_note.confirmed', {
      dispatch_note_id: id,
      dispatch_number: updated.dispatch_number,
      store_id: updated.store_id,
      sales_order_id: updated.sales_order_id,
      order_id: updated.order_id,
    });

    await this.announceKitchen(kitchen_ticket_ids);
    if (!options.awaiting_carrier) await this.shipOrderSentInFull(updated);

    this.logger.log(
      `Dispatch note #${id} confirmed (serials ${isPurchaseReceipt ? 'registered' : 'reserved'})`,
    );
    return updated;
  }

  /** The serials typed for ONE line of a purchase receipt, one per stock unit. */
  private async registerReceiptLineSerials(
    tx: Prisma.TransactionClient,
    item: {
      id: number;
      product_id: number;
      product_variant_id?: number | null;
      purchase_order_id: number | null;
    },
    location_id: number,
    units: number,
    serial_numbers: string[] | undefined,
  ): Promise<void> {
    const typed = await this.serialEnforcement.requireTypedSerials(
      item.product_id,
      units,
      serial_numbers,
      tx,
    );
    await this.serials.registerReceiptSerials(item, location_id, typed, tx);
    await tx.dispatch_note_items.update({
      where: { id: item.id },
      data: { lot_serial: this.buildLotSerialCsv(typed) },
    });
  }

  /**
   * Binds to ONE line the units that go out: resolves free text into the pool,
   * requires exactly `quantity` valid serials, moves them to `target` and links
   * them. Shared by {@link confirm} and the dispatch route, so both ask for and
   * validate serials with the same rules.
   */
  async assignLineSerialsInTx(
    tx: Prisma.TransactionClient,
    item: { id: number; product_id: number; product_variant_id?: number | null },
    location_id: number,
    quantity: number,
    input?: ConfirmDispatchNoteItemSerialsDto,
    target: serial_status_enum = serial_status_enum.reserved,
  ): Promise<void> {
    // Resolve free text into real pool rows, then merge with any explicit ids.
    const freeTextIds =
      input?.serial_numbers && input.serial_numbers.length > 0
        ? await this.serialEnforcement.resolveOrCreateFromFreeText(
            item.product_id,
            location_id,
            input.serial_numbers,
            tx,
            item.product_variant_id ?? undefined,
          )
        : [];
    const serialIds = Array.from(
      new Set([...(input?.serial_ids ?? []), ...freeTextIds]),
    );

    // Strict: exactly `quantity` valid in_stock/reserved serials.
    await this.serialEnforcement.requireConfirmedSerials(
      item.product_id,
      quantity,
      serialIds,
      tx,
    );

    // Move each serial + bind it to this dispatch line. Collect the
    // human-readable serial_number for the CSV snapshot.
    const serialNumbers: string[] = [];
    for (const serial_id of serialIds) {
      const moved = await this.serials.transition(serial_id, target, tx);
      if (moved?.serial_number) serialNumbers.push(moved.serial_number);
      await this.serials.linkToDocument(
        serial_id,
        sales_document_item_type_enum.dispatch_note_item,
        item.id,
        tx,
      );
    }

    // Persist the readable snapshot on the line (printed on the PDF). Cap to
    // the lot_serial VarChar(100) budget so the write never truncates-fail.
    if (serialNumbers.length > 0) {
      await tx.dispatch_note_items.update({
        where: { id: item.id },
        data: { lot_serial: this.buildLotSerialCsv(serialNumbers) },
      });
    }
  }

  /**
   * Join serial numbers into a CSV that fits the `dispatch_note_items.lot_serial`
   * VarChar(100) column. When the full list would overflow, keep as many whole
   * serials as fit and append a "+N" overflow marker. The strong link is the
   * `sales_document_serials` junction; this is only a printable snapshot.
   */
  private buildLotSerialCsv(serialNumbers: string[]): string {
    const MAX = 100;
    const full = serialNumbers.join(', ');
    if (full.length <= MAX) return full;

    const kept: string[] = [];
    let length = 0;
    for (let i = 0; i < serialNumbers.length; i++) {
      const piece = serialNumbers[i];
      const addition = (kept.length > 0 ? 2 : 0) + piece.length;
      const remaining = serialNumbers.length - (kept.length + 1);
      const marker = remaining > 0 ? ` +${remaining}` : '';
      if (length + addition + marker.length > MAX) break;
      kept.push(piece);
      length += addition;
    }
    const remaining = serialNumbers.length - kept.length;
    const base = kept.join(', ');
    return remaining > 0 ? `${base} +${remaining}` : base;
  }

  async deliver(id: number, dto: DeliverDispatchNoteDto) {
    const dispatch_note = await this.getDispatchNote(id);

    this.validateTransition(
      dispatch_note.status as DispatchNoteStatus,
      'delivered',
      dispatch_note.direction as DispatchNoteDirection,
    );

    const user_id = RequestContextService.getUserId();

    // QUI-1130 — delivering the remisión here is an off-route delivery (the
    // route path settles the stop instead): its still-open stop is released in
    // the same transaction so it stops reserving the note and blocking the
    // planilla's close.
    const { updated, released_stops } = await this.prisma.$transaction(
      async (tx) => {
        await this.claimTransition(tx, dispatch_note, 'delivered');
        const updated = await tx.dispatch_notes.update({
          where: { id },
          data: {
            status: 'delivered',
            delivered_by_user_id: user_id,
            delivered_at: new Date(),
            actual_delivery_date: dto.actual_delivery_date
              ? new Date(dto.actual_delivery_date)
              : new Date(),
            ...(dto.notes && { notes: dto.notes }),
            // Domiciliario de la entrega rapida (plan despacho-rapido-domiciliario,
            // paso 2): texto libre con trim. Solo-nombre por decision del usuario;
            // delivered_by_user_id sigue siendo el usuario interno que registra.
            // Sin el campo, el update es identico al anterior (flujo normal intacto).
            ...(dto.courier_name !== undefined
              ? { courier_name: dto.courier_name?.trim() || null }
              : {}),
            updated_at: new Date(),
          },
          include: DISPATCH_NOTE_INCLUDE,
        });
        const released_stops = await releaseOpenStopsOfNoteInTx(tx, {
          dispatch_note_id: id,
          cause: 'note_delivered_off_route',
          reason: `Remisión ${updated.dispatch_number} entregada por fuera de la ruta`,
          user_id,
        });
        return { updated, released_stops };
      },
    );
    this.notifyReleasedStops(updated.store_id, released_stops);

    // Canonical emitter. The route-settle path emits the same event with
    // origin 'route_settle'; see DispatchNoteDeliveredEvent (QUI-750).
    const deliveredEvent: DispatchNoteDeliveredEvent = {
      dispatch_note_id: id,
      dispatch_number: updated.dispatch_number,
      store_id: updated.store_id,
      sales_order_id: updated.sales_order_id,
      order_id: updated.order_id,
      origin: 'dispatch_note_flow',
    };
    this.eventEmitter.emit('dispatch_note.delivered', deliveredEvent);
    await this.couriers?.recordUse(updated.store_id, dto.courier_name);

    this.logger.log(`Dispatch note #${id} delivered`);
    return updated;
  }

  async void(id: number, dto: VoidDispatchNoteDto) {
    const dispatch_note = await this.getDispatchNote(id);

    // Fase 2: voiding a delivered (outbound) or received (inbound) remisión is
    // now allowed. The listener's `dispatch_note.voided` handler performs the
    // symmetric stock reversal (return/+qty for outbound, stock_out/-qty for
    // inbound), reverts serials, and releases order_items.inventory_committed.
    // Invoiced notes stay non-voidable (invoiced: [] in the transition map) —
    // those require a credit note / refund from the order detail.
    this.validateTransition(
      dispatch_note.status as DispatchNoteStatus,
      'voided',
      dispatch_note.direction as DispatchNoteDirection,
    );

    const user_id = RequestContextService.getUserId();

    // QUI-1130 — a voided remisión can no longer be delivered by any route:
    // its still-open stop is released in the same transaction.
    const { updated, released_stops } = await this.prisma.$transaction(
      async (tx) => {
        // Una entrada a medio recibir no se anula: quedaría «recibida» después
        // de anulada, con la mercancía adentro.
        if (dispatch_note.direction === 'inbound') await this.lockReceipt(tx, id);
        if (dispatch_note.subtype === 'customer_return') {
          await this.assertReturnWithoutNote(tx, id, dispatch_note.store_id);
        }
        await this.assertNoReturnDecided(tx, dispatch_note);
        await this.claimTransition(tx, dispatch_note, 'voided');
        const updated = await tx.dispatch_notes.update({
          where: { id },
          data: {
            status: 'voided',
            voided_by_user_id: user_id,
            voided_at: new Date(),
            void_reason: dto.void_reason,
            updated_at: new Date(),
          },
          include: DISPATCH_NOTE_INCLUDE,
        });
        const released_stops = await releaseOpenStopsOfNoteInTx(tx, {
          dispatch_note_id: id,
          cause: 'note_voided',
          reason: `Remisión ${updated.dispatch_number} anulada: ${dto.void_reason}`,
          user_id,
        });
        return { updated, released_stops };
      },
    );
    this.notifyReleasedStops(updated.store_id, released_stops);

    this.eventEmitter.emit('dispatch_note.voided', {
      dispatch_note_id: id,
      dispatch_number: updated.dispatch_number,
      store_id: updated.store_id,
      sales_order_id: updated.sales_order_id,
      order_id: updated.order_id,
      void_reason: dto.void_reason,
    });

    this.logger.log(`Dispatch note #${id} voided: ${dto.void_reason}`);
    return updated;
  }

  /**
   * QUI-1402 — anular devuelve al inventario todo lo entregado: lo que ya volvió o se repuso
   * en una devolución entraría dos veces. Con el pedido bloqueado, nadie decide mientras tanto.
   */
  private async assertNoReturnDecided(
    tx: Prisma.TransactionClient,
    note: { status: string; direction: string; order_id: number | null; store_id: number },
  ): Promise<void> {
    if (note.status !== 'delivered' || note.direction !== 'outbound' || note.order_id == null) return;
    await lockOrderLifecycle(tx, note.order_id, note.store_id);
    const decided = await tx.order_return_decisions.findFirst({
      where: {
        order_id: note.order_id,
        decision: { in: ['replace', 'customer_assumes', 'partial_refund'] },
        OR: [
          { replacement_status: { in: ['pending', 'delivered'] } },
          { inventory_action: { not: 'no_return' } },
        ],
      },
      select: { id: true },
    });
    if (!decided) return;
    throw new VendixHttpException(
      ErrorCodes.RET_DECISION_CHANGED_001,
      'Este pedido ya tiene una devolución registrada, así que su remisión no se puede anular.',
    );
  }

  async invoice(id: number) {
    const dispatch_note = await this.getDispatchNote(id);

    this.validateTransition(
      dispatch_note.status as DispatchNoteStatus,
      'invoiced',
      dispatch_note.direction as DispatchNoteDirection,
    );

    // QUI-893 B3 — an off-route contra entrega remisión with a balance is
    // collected when invoiced (`dispatch_note.invoiced` listener): the cash
    // enters the invoicer's drawer, so it must be open before anything moves.
    // Route remisiones are unchanged (their cash enters at planilla close).
    const user_id = RequestContextService.getUserId() ?? undefined;
    // QUI-1127 fase 2 — a $0 replacement annexed to the original order
    // collects nothing: no drawer is required for it.
    const settles_order =
      dispatch_note.order_id != null &&
      dispatch_note.sales_order_id == null &&
      !(
        dispatch_note.reason === 'replacement_shipment' &&
        dispatch_note.related_dispatch_id != null &&
        (await isAnnexedReplacementNote(this.prisma, id))
      );
    const cod_cash_collection = settles_order
      ? ((await this.orderFlowService?.assertStandaloneCodInvoiceCashSession({
          storeId: dispatch_note.store_id,
          dispatchNoteId: id,
          userId: user_id,
        })) ?? false)
      : false;
    // Con saldo, facturar la remisión cobra la orden: solo entonces hay ticket. Un
    // crédito sin contra entrega no se cobra aquí (misma regla que el cobro).
    const order = settles_order
      ? await this.prisma.orders.findFirst({
          where: { id: dispatch_note.order_id!, store_id: dispatch_note.store_id },
          select: { id: true, remaining_balance: true, payment_form: true },
        })
      : null;
    const collects_balance =
      order != null &&
      Number(order.remaining_balance) > 0 &&
      ((await this.orderFlowService?.isStandaloneCodCollectable(order)) ?? false);

    // Dos equipos a la vez: solo uno la cierra, cobra y saca el ticket. El cambio y su
    // lectura van juntos: si la lectura falla no queda `invoiced` sin el evento que cobra.
    const updated = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.dispatch_notes.updateMany({
        where: { id, store_id: dispatch_note.store_id, status: dispatch_note.status },
        data: { status: 'invoiced', updated_at: new Date() },
      });
      if (claimed.count !== 1) throw new VendixHttpException(ErrorCodes.DSP_VALIDATE_001);
      return tx.dispatch_notes.findFirstOrThrow({
        where: { id, store_id: dispatch_note.store_id },
        include: DISPATCH_NOTE_INCLUDE,
      });
    });

    this.eventEmitter.emit('dispatch_note.invoiced', {
      dispatch_note_id: id,
      dispatch_number: updated.dispatch_number,
      store_id: updated.store_id,
      sales_order_id: updated.sales_order_id,
      order_id: updated.order_id,
      // QUI-893 B3 — who invoiced, and whether the balance goes to their drawer.
      user_id,
      cod_cash_collection,
    });

    this.logger.log(`Dispatch note #${id} invoiced`);
    return { ...updated, collects_balance };
  }

  /**
   * Receive an inbound dispatch note (confirmed → received).
   *
   * This is the inbound equivalent of `deliver()` for outbound notes. It marks
   * the goods as physically received at the destination location and stamps
   * `actual_delivery_date` (reused as the reception timestamp — there is no
   * dedicated `received_at` column). Emits `dispatch_note.received` which the
   * listener uses to fire StockLevelManager.updateStock with the appropriate
   * movement_type per subtype (stock_in for purchase_receipt, transfer for
   * transfer_in, return for customer_return).
   *
   * QUI-1396 — el estado cambia al final, así que dos toques seguidos pasaban los
   * dos y la mercancía entraba dos veces. El candado deja recibir a uno; al otro
   * se le dice que espere.
   */
  async receive(id: number) {
    return receiptTurns.run(() =>
      this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await this.lockReceipt(tx, id);
          return this.receiveLocked(id, tx);
        },
        { timeout: RECEIVE_TIMEOUT_MS },
      ),
    );
  }

  /** Candado de la recepción: no espera, avisa que ya la están recibiendo. */
  private async lockReceipt(
    tx: Prisma.TransactionClient,
    id: number,
  ): Promise<void> {
    const [row] = await tx.$queryRaw<
      Array<{ locked: boolean }>
    >`SELECT pg_try_advisory_xact_lock(${RECEIVE_LOCK_KEY}::integer, ${id}::integer) AS locked`;
    if (!row?.locked) {
      throw new VendixHttpException(ErrorCodes.DSP_RECEIVE_IN_PROGRESS_001);
    }
  }

  private async receiveLocked(id: number, tx: Prisma.TransactionClient) {
    // QUI-1396 — aquí solo se usan columnas de la remisión; el detalle completo
    // lo devuelve el `update` del final.
    const dispatch_note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
    });
    if (!dispatch_note) {
      throw new NotFoundException(`Remisión #${id} no encontrada`);
    }

    this.validateTransition(
      dispatch_note.status as DispatchNoteStatus,
      'received',
      dispatch_note.direction as DispatchNoteDirection,
    );
    if (dispatch_note.subtype === 'customer_return') await assertReturnNoteFits(tx, dispatch_note);

    const user_id = RequestContextService.getUserId();

    // ORDEN DELIBERADO: el efecto va PRIMERO, el commit de estado después.
    //
    // emitAsync (no emit): se espera al listener `received` para que el stock-in
    // y, en purchase_receipts ligados a OC, la delegación a
    // `PurchaseOrdersService.receive()` (que crea el purchase_order_reception)
    // TERMINEN antes de que esta llamada HTTP responda. Quien encadena un pago
    // justo después de recibir (el flujo POP "crear + recibir + pagar") se
    // correría de otro modo: el pago contaría 0 recepciones y lo clasificaría como
    // anticipo a proveedor (DR 133005) en vez de abonar la CxP (DR 2205).
    //
    // Y emite ANTES del update precisamente para que un fallo del listener impida
    // el commit del estado: como `inbound` solo permite `received → voided`,
    // comprometer `received` antes del efecto dejaba la remisión atascada para
    // siempre y la OC sin recibir, sin forma de reintentar `POST /:id/receive`.
    // Con este orden, un throw del listener deja la remisión en `confirmed` y la
    // operación es reintentable.
    //
    // El payload se arma con la nota PRE-update: el `data` de abajo solo toca
    // status / delivered_by_user_id / delivered_at / actual_delivery_date /
    // updated_at, ninguno de los campos que viajan acá.
    const receivedResults = await this.eventEmitter.emitAsync(
      'dispatch_note.received',
      {
        dispatch_note_id: id,
        dispatch_number: dispatch_note.dispatch_number,
        store_id: dispatch_note.store_id,
        direction: dispatch_note.direction,
        subtype: dispatch_note.subtype,
        supplier_id: dispatch_note.supplier_id,
        related_dispatch_id: dispatch_note.related_dispatch_id,
        from_location_id: dispatch_note.from_location_id,
        to_location_id: dispatch_note.to_location_id,
      },
    );

    const updated = await this.prisma.dispatch_notes.update({
      where: { id },
      data: {
        status: 'received',
        // Reuse actual_delivery_date as the reception timestamp (no dedicated
        // received_at column in the schema). delivered_by_user_id is also
        // reused for the receiving user audit trail.
        delivered_by_user_id: user_id,
        delivered_at: new Date(),
        actual_delivery_date: new Date(),
        updated_at: new Date(),
      },
      include: DISPATCH_NOTE_INCLUDE,
    });

    this.logger.log(`Dispatch note #${id} received (inbound)`);

    // Recepción de OC con > 100 líneas: el listener no llamó a receive() en
    // línea sino que encoló el job; su id vuelve en el resultado del emitAsync.
    const po_receive_job_id = (
      Array.isArray(receivedResults) ? receivedResults : []
    ).find((r) => r && typeof r.po_receive_job_id === 'string')
      ?.po_receive_job_id as string | undefined;
    return po_receive_job_id ? { ...updated, po_receive_job_id } : updated;
  }
}
