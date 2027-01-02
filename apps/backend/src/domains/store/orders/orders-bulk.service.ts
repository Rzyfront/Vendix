import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { OrderFlowService } from './order-flow/order-flow.service';
import { ORDER_STATE_LABELS } from './utils/order-labels.util';
import { OrdersService } from './orders.service';
import { PRINTABLE_ORDER_INVOICE_WHERE } from '../print-formats/lib/printable-order-invoice';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
import {
  EVERY_LINE_CANCELLED_MESSAGE,
  NOTE_EXCESS_CODE,
  NOTE_LOAD_SELECT,
  compareNotesWithOrder,
  FREE_ITEMS_ONLY_MESSAGE,
  hasOnlyFreeItems,
  isEveryLineCancelled,
  openRouteStopWhere,
  pendingUnits,
  type ComparableOrderLine,
  type OrderNoteLoad,
  type OrderNotesComparison,
} from '../dispatch-notes/utils/pending-order-lines.util';
import { withReturnedUnits } from '../inventory/shared/helpers/partially-dispatched-lines.helper';
import { DispatchRoutesService } from '../dispatch-routes/dispatch-routes.service';
import {
  PRINT_FORMATS,
  PrintFormat,
} from '../settings/interfaces/store-settings.interface';
import { order_state_enum, Prisma } from '@prisma/client';
import { VALID_TRANSITIONS } from './order-flow/order-flow.service';
import {
  computePendingOrderFingerprint,
  describeKitchenHandoffBlocker,
  getUnpaidBalanceForFinish,
  isEmptiedOnlyCancelable,
  kitchenDispatchBlocker,
  kitchenDispatchError,
  kitchenHandoffBlocker,
  type KitchenHandoffLine,
} from './order-flow/order-action-policy.util';
import { loadDeliverDishesPolicy } from '../settings/utils/dispatch-kitchen-policy.util';
import { isCancelledCreditSale } from './order-flow/credit-sale-closed.util';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { OrderLeaseService } from '@common/locks/order-lease.service';
import {
  BulkAssignRouteDto,
  BulkPrintOrdersDto,
  BulkTransitionOrdersDto,
  BulkOrderItemStatus,
  BulkOrderPreviewItemDto,
  BulkOrderResultItemDto,
  BulkOrdersPreviewResultDto,
  BulkOrdersResultDto,
  BulkPrintResultDto,
  BulkPrintSkippedOrderDto,
  CashSessionFinishPreviewDto,
  CashSessionFinishDto,
  CashSessionProcessOrderDto,
  CashSessionFinishPreviewItemDto,
  CashSessionFinishPreviewResultDto,
} from './dto/bulk-orders.dto';

interface CashPreviewOrderRow {
  id: number;
  store_id: number;
  origin_cash_session_id: number | null;
  order_number: string;
  state: order_state_enum;
  remaining_balance: Prisma.Decimal | number | string | null;
  grand_total: unknown;
  payment_form: string | null;
  updated_at: Date | null;
  shipping_method_id: number | null;
  delivery_type: string | null;
  dispatch_fulfillment: string;
  payments: Array<{ state: string; amount: unknown; gateway_response: unknown }>;
  order_items: Array<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
    quantity: number;
    refunded_qty: number | null;
    product_name: string | null;
    cancelled_at: Date | null;
    skip_kds: boolean | null;
    inventory_committed: boolean;
    products: {
      product_type: string;
      track_inventory: boolean;
      requires_serial_numbers: boolean;
    } | null;
    product_variants: { track_inventory_override: boolean | null } | null;
    kitchen_ticket_items: Array<{ status: string }>;
  }>;
  stores: { industries: unknown };
}

interface CashPreviewRequestOrder {
  id: number;
  version: string;
  fingerprint: string;
}

/**
 * Formas de fila de los dos dry-runs.
 *
 * Los delegates de `StorePrismaService` no propagan la inferencia de `select`
 * (el resultado sale como `{}`), así que hay que declarar la forma esperada a
 * mano. Se hace con un tipo local y no con `any` a propósito: el compilador
 * sigue verificando cada acceso contra lo que el `select` realmente pide, y si
 * alguien quita un campo del `select` sin quitarlo de aquí, el error aparece en
 * el sitio de uso en vez de propagarse como `undefined` en runtime.
 */
interface PreviewOrderRow {
  id: number;
  order_number: string;
  state: order_state_enum;
}

interface PreviewTransitionOrderRow extends PreviewOrderRow {
  payment_form: string | null;
}

interface PreviewDispatchOrderRow extends PreviewOrderRow {
  delivery_type: string | null;
  shipping_address_snapshot: unknown;
  shipping_address_id: number | null;
  shipping_method_id: number | null;
  stores: { industries: string[] | null } | null;
  order_items: Array<
    KitchenHandoffLine & {
      id: number;
      quantity: unknown;
      refunded_qty: unknown;
      product_id: number | null;
      product_variant_id: number | null;
      inventory_committed: boolean;
      inventory_consumed_at_fire: boolean;
    }
  >;
}

/**
 * Estados cuya orden NO entra en la impresión masiva.
 *
 * Son estados terminales negativos: la venta se anuló (`cancelled`) o se
 * devolvió el dinero (`refunded`). Imprimir su comprobante es peor que no
 * imprimirlo — en mostrador un papel con productos y totales se lee como una
 * venta viva.
 *
 * `draft` NO está aquí a propósito: un borrador es una orden en construcción y
 * el operador legítimamente imprime su picking para armarla.
 */
const NON_PRINTABLE_ORDER_STATES: ReadonlySet<order_state_enum> = new Set([
  order_state_enum.cancelled,
  order_state_enum.refunded,
]);

/** Tope de `DispatchNotesService.createFromOrdersBatch` por llamada. */
export const DISPATCH_BATCH_SIZE = 100;

/**
 * Orquestación de operaciones masivas sobre órdenes (QUI-599).
 *
 * Tres acciones, un mismo contrato de resultado parcial (`BulkOrdersResultDto`):
 *
 * 1. `bulkTransition` — delega en `OrderFlowService.forceOrderState` por id.
 *    El carril forzado ya ejecuta los efectos (cancelar pagos, liberar reservas,
 *    emitir `order.shipped` / `order.status_changed`, commit de inventario) y
 *    audita la forzada, así que este método NO escribe `orders.state` en crudo
 *    ni duplica la cadena de efectos. `failed > 0` sigue siendo HTTP 200
 *    (calque de QUI-567).
 *
 * 2. `bulkAssignRoute` — orquesta dos seams existentes en orden: crea las
 *    remisiones vía `DispatchNotesService.createFromOrdersBatch` (que ya
 *    validaba estado / stock / duplicados y devuelve `results[]` por orden) y
 *    luego llama una sola vez a `DispatchRoutesService.addStops` con todas las
 *    remisiones generadas. Las remisiones que no se crearon se reportan como
 *    `failed` en el resultado por orden; las que se crearon pero cuyo stop
 *    falló al asignarse se reportan como `ok` con un mensaje advirtiendo que la
 *    remisión existe pero no está en la planilla (la asignación manual queda
 *    como remedio).
 *
 * 3. `bulkPrint` — NO dibuja nada. Devuelve las órdenes imprimibles hidratadas
 *    con lo que el tiquete POS lee, más el `pos_ticket_format` de la tienda, y
 *    el render lo hace `PosTicketService` en el frontend: el MISMO servicio que
 *    dibuja el tiquete post-venta del POS y la previsualización de
 *    Ajustes → Recibos. Antes había aquí un segundo renderer (PDFKit, layout de
 *    factura) cuyo resultado no se parecía al tiquete configurado; la paridad
 *    con dos renderers es un convenio que se rompe solo, con uno es una
 *    propiedad estructural.
 *
 * El tope de ids por lote lo impone el DTO (`@ArrayMaxSize`); el service no
 * re-valida.
 */
@Injectable()
export class OrdersBulkService {
  private readonly logger = new Logger(OrdersBulkService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlowService: OrderFlowService,
    private readonly ordersService: OrdersService,
    private readonly dispatchNotesService: DispatchNotesService,
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly stockValidator: StockValidatorService,
    private readonly lease: OrderLeaseService,
  ) {}

  /**
   * Preview de finalización para el cierre de caja. Solo acepta órdenes que
   * siguen en la unión autoritativa de pendientes de esa sesión y cuyas
   * versiones coinciden con el GET previo. Es estrictamente de lectura.
   */
  async previewCashSessionFinish(
    dto: CashSessionFinishPreviewDto,
  ): Promise<CashSessionFinishPreviewResultDto> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { id: dto.session_id, store_id },
      select: { id: true, store_id: true },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
    }

    const requested = dto.orders as CashPreviewRequestOrder[];
    const ids = requested.map((row) => row.id);
    if (new Set(ids).size !== ids.length) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
    }

    const terminalStates: order_state_enum[] = [
      order_state_enum.finished,
      order_state_enum.delivered,
      order_state_enum.cancelled,
      order_state_enum.refunded,
    ];
    const rows = (await this.prisma.orders.findMany({
      where: {
        id: { in: ids },
        store_id: session.store_id,
        origin_cash_session_id: session.id,
        OR: [
          { state: { notIn: terminalStates } },
          { remaining_balance: { gt: 0 } },
        ],
      },
      select: {
        id: true,
        store_id: true,
        origin_cash_session_id: true,
        order_number: true,
        state: true,
        remaining_balance: true,
        grand_total: true,
        payment_form: true,
        updated_at: true,
        shipping_method_id: true,
        delivery_type: true,
        dispatch_fulfillment: true,
        payments: {
          select: { state: true, amount: true, withheld_amount: true, gateway_response: true },
        },
        stores: { select: { industries: true } },
        // Con las canceladas: sin ellas no se reconoce una orden sin ítems (QUI-1311).
        order_items: {
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            quantity: true,
            refunded_qty: true,
            product_name: true,
            cancelled_at: true,
            skip_kds: true,
            inventory_committed: true,
            products: {
              select: {
                product_type: true,
                track_inventory: true,
                requires_serial_numbers: true,
              },
            },
            product_variants: { select: { track_inventory_override: true } },
            kitchen_ticket_items: {
              orderBy: { id: 'desc' },
              take: 1,
              select: { status: true },
            },
          },
        },
      },
    })) as CashPreviewOrderRow[];

    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const validatedRows: CashPreviewOrderRow[] = [];
    for (const requestedRow of requested) {
      const row = byId.get(requestedRow.id);
      if (!row) {
        // Un ID de otra sesión/tienda y uno ya finalizado son indistinguibles
        // para el cliente; se rechaza todo el lote sin revelar datos ajenos.
        throw new VendixHttpException(
          ErrorCodes.CASH_SESSION_EXPECTED_STALE_001,
        );
      }
      const version = row.updated_at?.toISOString() ?? null;
      const currentFingerprint = this.cashPendingOrderFingerprint(row, version);
      if (
        version !== requestedRow.version ||
        currentFingerprint !== requestedRow.fingerprint
      ) {
        throw new VendixHttpException(
          ErrorCodes.CASH_SESSION_EXPECTED_STALE_001,
        );
      }
      validatedRows.push(row);
    }

    const items: CashSessionFinishPreviewItemDto[] = [];
    for (const row of validatedRows) {
      const reasons: string[] = [];
      const latestVersion = row.updated_at?.toISOString() ?? null;
      const rowFingerprint = this.cashPendingOrderFingerprint(
        row,
        latestVersion,
      );
      const from = row.state as order_state_enum;

      if (
        !(VALID_TRANSITIONS[from] ?? []).includes(order_state_enum.finished)
      ) {
        reasons.push('La orden no tiene una transición canónica a finalizada.');
      }
      if (['finished', 'delivered', 'cancelled', 'refunded'].includes(from)) {
        reasons.push('La orden está en un estado terminal.');
      }
      if (isEmptiedOnlyCancelable(row)) {
        reasons.push(
          'La orden no tiene ítems activos: cancélala para anular la deuda o devolver el dinero.',
        );
      }

      const unpaid = Math.max(
        Number(row.remaining_balance ?? 0),
        getUnpaidBalanceForFinish({
          grand_total: row.grand_total as any,
          remaining_balance: row.remaining_balance as any,
          payment_form: row.payment_form,
          payments: row.payments as any,
        }),
      );
      if (unpaid > 0.01) {
        reasons.push(`Saldo pendiente de ${unpaid.toFixed(2)}.`);
      }

      const liveItems = row.order_items.filter((line) => line.cancelled_at == null);
      const lines = liveItems.map((line) => ({
        ...line,
        products: line.products
          ? { product_type: line.products.product_type }
          : null,
        kitchen_ticket_items: line.kitchen_ticket_items,
      }));
      const kitchenBlocker = kitchenHandoffBlocker(lines as any, {
        isRestaurant: storeIsRestaurant(row.stores?.industries as any),
      });
      if (kitchenBlocker) {
        reasons.push(
          describeKitchenHandoffBlocker(kitchenBlocker) ??
            `El plato "${kitchenBlocker.itemName}" aún no está entregado por cocina.`,
        );
      }

      // La finalización del flujo puede cerrar el despacho; no se aprueba una
      // orden con envío asignado hasta que el estado de entrega sea explícito.
      if (
        ['home_delivery', 'direct_delivery'].includes(
          row.delivery_type ?? '',
        ) &&
        row.shipping_method_id != null &&
        from !== order_state_enum.delivered
      ) {
        reasons.push(
          'El envío asignado aún no está confirmado como entregado.',
        );
      }

      const inventoryLines = liveItems
        .filter((line) => !line.inventory_committed)
        .map((line) => ({
          product_id: line.product_id,
          product_variant_id: line.product_variant_id,
          quantity: Number(line.quantity),
          product_name: line.product_name ?? undefined,
        }));
      const missingIdentity = inventoryLines.some(
        (line) => !Number.isInteger(line.product_id) || !(line.quantity > 0),
      );
      if (missingIdentity) {
        reasons.push(
          'No se puede verificar el inventario de una o más líneas.',
        );
      } else {
        const serializedUncommitted = liveItems.some(
          (line) =>
            !line.inventory_committed &&
            line.products?.requires_serial_numbers === true,
        );
        if (serializedUncommitted) {
          reasons.push(
            'No se puede confirmar de forma segura la disponibilidad de seriales antes del commit.',
          );
        }
        try {
          const policy = await this.stockValidator.resolveInventoryPolicy(
            row.store_id,
          );
          await this.stockValidator.assertLinesAvailable(
            inventoryLines as any,
            {
              orderId: row.id,
              allowOversell: policy.allowOversell,
            },
          );
        } catch (error: any) {
          reasons.push(
            error?.message || 'No se pudo verificar el inventario disponible.',
          );
        }
      }

      items.push({
        id: row.id,
        order_number: row.order_number,
        current_state: from,
        target_state: 'finished',
        eligible: reasons.length === 0,
        reasons,
        effects: [
          'Transición canónica de estado a finalizada con auditoría.',
          ...(inventoryLines.length
            ? ['Commit de inventario pendiente según las líneas de la orden.']
            : []),
          'Publicación de eventos del ciclo de vida después del commit.',
        ],
        version: latestVersion,
        fingerprint: rowFingerprint,
      });
    }

    const fingerprint = createHash('sha256')
      .update(
        `${session.id}:${items
          .map((item) => `${item.id}:${item.fingerprint}`)
          .sort()
          .join('|')}`,
      )
      .digest('hex');
    const eligible = items.filter((item) => item.eligible).length;
    const eligible_fingerprint = createHash('sha256')
      .update(
        `${session.id}:${items
          .filter((item) => item.eligible)
          .map((item) => `${item.id}:${item.fingerprint}`)
          .sort()
          .join('|')}`,
      )
      .digest('hex');
    return {
      session_id: session.id,
      total: items.length,
      eligible,
      ineligible: items.length - eligible,
      fingerprint,
      eligible_fingerprint,
      items,
    };
  }

  async processCashSessionOrder(dto: CashSessionProcessOrderDto) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: {
        id: dto.session_id,
        store_id: storeId,
        status: 'open',
        pending_orders_tracking_enabled: true,
      },
      select: { id: true },
    });
    const order = await this.prisma.orders.findFirst({
      where: {
        id: dto.order_id,
        store_id: storeId,
        origin_cash_session_id: dto.session_id,
      },
      select: { id: true, updated_at: true, state: true },
    });
    if (
      !session ||
      !order
    ) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
    }
    if (order.updated_at?.toISOString() !== dto.expected_version) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CASH_SESSION_ORDER_STALE_001,
      );
    }
    if (dto.shipping)
      await this.ordersService.assignShipping(order.id, dto.shipping);
    return this.orderFlowService.fastTrackOrder(order.id, dto.flow);
  }

  /** Aplica la selección confirmada por el preview mediante el seam atómico
   * de OrderFlowService. Este endpoint nunca cae en el bulkTransition parcial. */
  async finishCashSessionOrders(dto: CashSessionFinishDto) {
    const storeId = RequestContextService.getStoreId();
    const actorId = RequestContextService.getUserId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    if (!actorId) throw new UnauthorizedException();

    return this.orderFlowService.finishCashSessionOrders({
      storeId,
      sessionId: dto.session_id,
      selected: dto.orders,
      expectedFingerprint: dto.fingerprint,
      reason: dto.reason,
      actorId,
    });
  }

  private cashPendingOrderFingerprint(
    row: Pick<CashPreviewOrderRow, 'id' | 'state' | 'remaining_balance'>,
    version: string | null,
  ): string {
    return computePendingOrderFingerprint(row, version);
  }

  // ─── Transition ────────────────────────────────────────────────────

  /**
   * Transiciona N órdenes al mismo estado destino. Cada orden delega en
   * `forceOrderState`, que es idempotente y audita. Un fallo en una orden no
   * aborta las demás.
   */
  async bulkTransition(
    dto: BulkTransitionOrdersDto,
  ): Promise<BulkOrdersResultDto> {
    // QUI-1151 (pulido): la cancelación masiva deja un motivo de negocio en la
    // orden y en las notas de sus reservas; los demás destinos no cambian.
    const reason =
      dto.reason?.trim() ||
      (dto.targetState === 'cancelled'
        ? 'Cancelación masiva desde Órdenes'
        : `Operación masiva QUI-599 (${dto.targetState})`);

    const results: BulkOrderResultItemDto[] = [];
    let successful = 0;
    let failed = 0;

    for (const id of dto.ids) {
      try {
        // Lease por orden (S6b): si la facturación masiva u otra operación ya
        // la tiene, esta orden falla con ORDERS_BULK_LOCKED_001 y el lote sigue.
        const forced = await this.lease.withLease(id, () =>
          this.orderFlowService.forceOrderState(id, dto.targetState, {
            reason,
          }),
        );
        // QUI-1151 (pulido): avisos de la cancelación (p. ej. una reserva con
        // anticipo que queda viva) para que el operador los vea en el informe.
        const warnings = (forced as { warnings?: unknown } | null | undefined)?.warnings;
        results.push({
          id,
          status: 'ok',
          message: `Orden ${id} → ${dto.targetState}`,
          ...(Array.isArray(warnings) && warnings.length > 0
            ? { warnings: warnings.map(String) }
            : {}),
        });
        successful++;
      } catch (error: any) {
        failed++;
        const code =
          error?.errorCode ?? error?.code ?? 'ORD_BULK_TRANSITION_FAIL';
        const message =
          error?.message ??
          `No se pudo transicionar la orden ${id} a ${dto.targetState}`;
        results.push({ id, status: 'error', code, message });
        this.logger.warn(
          `bulkTransition falló para orden ${id} → ${dto.targetState}: ${message}`,
        );
      }
    }

    return { total: dto.ids.length, successful, failed, results };
  }

  // ─── Preview de transición (dry-run) ───────────────────────────────

  /**
   * Dry-run de `bulkTransition`. NO escribe nada: clasifica cada orden contra
   * la misma máquina de estados que va a usar `forceOrderState`, así que lo que
   * el modal promete es lo que va a pasar.
   *
   * Un solo `findMany` para las N órdenes — no `getValidTransitions(id)` por
   * orden, que haría N consultas para leer un mapa constante. El mapa se
   * importa de `order-flow.service` en vez de copiarse: una copia local
   * quedaría desactualizada en cuanto se abra una arista nueva allá.
   *
   * Los ids que el `findMany` no devuelve son `error`: o no existen, o son de
   * otra tienda y el scope del `StorePrismaService` los filtró. Se reportan
   * igual para que el operador vea que su selección traía ids inválidos.
   */
  async previewTransition(
    dto: BulkTransitionOrdersDto,
  ): Promise<BulkOrdersPreviewResultDto> {
    const orders = (await this.prisma.orders.findMany({
      where: { id: { in: dto.ids } },
      select: { id: true, order_number: true, state: true, payment_form: true },
    })) as PreviewTransitionOrderRow[];
    // `as const` para que el callback devuelva una TUPLA y no `(number | T)[]`:
    // sin él, `new Map` infiere `Map<number | T, number | T>` y el valor que
    // sale de `.get()` pierde la forma de la orden.
    const byId = new Map(orders.map((o) => [o.id, o] as const));

    const items: BulkOrderPreviewItemDto[] = dto.ids.map((id) => {
      const order = byId.get(id);
      if (!order) {
        return {
          id,
          order_number: `#${id}`,
          current_state: 'desconocido',
          status: 'error' as const,
          code: 'ORD_BULK_NOT_FOUND',
          message: 'La orden no existe o no pertenece a esta tienda',
        };
      }

      const from = order.state as order_state_enum;
      const base = {
        id,
        order_number: order.order_number,
        current_state: from,
      };

      // Idempotencia: `forceOrderState` hace no-op cuando ya está en destino.
      // Es el caso "seleccioné 100 y 30 ya estaban finalizadas": no es un
      // fallo, simplemente no se toca.
      if (from === dto.targetState) {
        return {
          ...base,
          status: 'skipped' as const,
          code: 'ORD_BULK_ALREADY_IN_STATE',
          message: `Ya está en ${ORDER_STATE_LABELS[dto.targetState] ?? dto.targetState}`,
        };
      }

      // QUI-1361 — `forceOrderState` la rechaza: solo vuelve con «Reactivar».
      if (isCancelledCreditSale(order)) {
        const { code, devMessage } = ErrorCodes.ORD_CREDIT_REACTIVATE_REQUIRED_001;
        return { ...base, status: 'error' as const, code, message: devMessage };
      }

      const canonical = (VALID_TRANSITIONS[from] ?? []).includes(
        dto.targetState as order_state_enum,
      );
      if (canonical) {
        return {
          ...base,
          status: 'ok' as const,
          message: `${ORDER_STATE_LABELS[from] ?? from} → ${ORDER_STATE_LABELS[dto.targetState] ?? dto.targetState}`,
        };
      }

      // Se APLICARÁ, pero por el carril forzado: el destino no es una arista
      // válida desde el estado actual. Se avisa como warning en vez de error
      // porque el backend sí lo va a ejecutar y auditar como forzada — decir
      // "error" aquí mentiría sobre el resultado.
      return {
        ...base,
        status: 'warning' as const,
        code: 'ORD_BULK_FORCED_TRANSITION',
        message: `Transición forzada: ${ORDER_STATE_LABELS[from] ?? from} → ${ORDER_STATE_LABELS[dto.targetState] ?? dto.targetState} no es un paso válido y quedará auditada como forzada`,
      };
    });

    return this.summarize(items);
  }

  // ─── Preview de asignación a ruta (dry-run) ────────────────────────

  /**
   * Dry-run de `bulkAssignRoute`. Replica las compuertas que
   * `DispatchNotesService.createFromOrder` aplica antes de crear la remisión,
   * para que el modal anticipe los rechazos que produciría la ejecución real:
   *
   * 1. estado debe ser `processing` o `pending_payment`
   * 2. `direct_delivery` no pasa por el ciclo de remisión
   * 3. ninguna remisión sin ruta lleva algo que la orden ya no tiene; si todo
   *    está cancelado o ya se remitió, no hay nada que crear
   *    (`compareNotesWithOrder`, la misma regla)
   * 4. la cocina ya entregó los platos que el despacho no entrega por su cuenta
   * 5. un envío «otro» ya tiene método de envío asignado
   * 6. sin dirección de envío no hay dónde entregar (salvo `pickup`)
   * 7. todas las líneas son productos del catálogo
   * 8. alcanzan las existencias (`findStockBlockers`, la misma regla)
   *
   * Es una réplica de reglas, no la ejecución: si `createFromOrder` gana una
   * compuerta nueva, este preview se queda corto y hay que actualizarlo — el
   * resultado real sigue siendo la autoridad, y por eso la aplicación real
   * también reporta por orden.
   */
  async previewAssignRoute(
    dto: BulkAssignRouteDto,
  ): Promise<BulkOrdersPreviewResultDto> {
    const orders = (await this.prisma.orders.findMany({
      where: { id: { in: dto.ids } },
      select: {
        id: true,
        order_number: true,
        state: true,
        delivery_type: true,
        shipping_address_snapshot: true,
        shipping_address_id: true,
        shipping_method_id: true,
        stores: { select: { industries: true } },
        order_items: {
          select: {
            id: true,
            quantity: true,
            refunded_qty: true,
            product_id: true,
            product_variant_id: true,
            product_name: true,
            cancelled_at: true,
            skip_kds: true,
            inventory_committed: true,
            inventory_consumed_at_fire: true,
            products: { select: { product_type: true } },
            kitchen_ticket_items: {
              select: { status: true },
              orderBy: { id: 'desc' },
              take: 1,
            },
          },
        },
      },
    })) as PreviewDispatchOrderRow[];
    // `as const` para que el callback devuelva una TUPLA y no `(number | T)[]`:
    // sin él, `new Map` infiere `Map<number | T, number | T>` y el valor que
    // sale de `.get()` pierde la forma de la orden.
    const byId = new Map(orders.map((o) => [o.id, o] as const));

    // Qué platos entrega la remisión al confirmarse, según el ajuste de la tienda.
    const store_id = RequestContextService.getContext()?.store_id;
    const has_dishes = orders.some((order) =>
      order.order_items.some((line) => (line.kitchen_ticket_items?.length ?? 0) > 0),
    );
    const deliverDishes =
      store_id && has_dishes ? await loadDeliverDishesPolicy(this.prisma, store_id) : 'off';

    // Lo que falta y lo que sobra en sus remisiones, en UNA consulta por lote.
    const loads = await this.compareNotes(orders);

    /** Líneas con existencias por descontar de las que pasan lo demás. */
    const toCheck: Parameters<DispatchNotesService['findStockBlockers']>[0][number][] =
      [];
    const items: BulkOrderPreviewItemDto[] = dto.ids.map((id) => {
      const order = byId.get(id);
      if (!order) {
        return {
          id,
          order_number: `#${id}`,
          current_state: 'desconocido',
          status: 'error' as const,
          code: 'ORD_BULK_NOT_FOUND',
          message: 'La orden no existe o no pertenece a esta tienda',
        };
      }

      const base = {
        id,
        order_number: order.order_number,
        current_state: order.state as string,
      };

      if (order.state !== 'processing' && order.state !== 'pending_payment') {
        return {
          ...base,
          status: 'error' as const,
          code: 'DSP_ORDER_STATE_001',
          message: `Solo se remiten órdenes en Procesando o Pago Pendiente (está en ${ORDER_STATE_LABELS[order.state] ?? order.state})`,
        };
      }

      if (order.delivery_type === 'direct_delivery') {
        return {
          ...base,
          status: 'error' as const,
          code: 'DSP_ORDER_DELIVERY_001',
          message:
            'Entrega directa en mostrador: no pasa por el ciclo de remisión',
        };
      }

      const load = loads.get(id)!;
      if (load.looseExcess) {
        return {
          ...base,
          status: 'error' as const,
          code: NOTE_EXCESS_CODE,
          message: load.looseExcess,
        };
      }
      const notice = load.routedExcess ? `. ${load.routedExcess}` : '';

      if (isEveryLineCancelled(order.order_items)) {
        return {
          ...base,
          status: 'error' as const,
          code: 'ORD_BULK_ALL_LINES_CANCELLED',
          message: EVERY_LINE_CANCELLED_MESSAGE,
        };
      }

      if (hasOnlyFreeItems(order.order_items)) {
        return {
          ...base,
          status: 'error' as const,
          code: 'ORD_BULK_CUSTOM_LINE',
          message: FREE_ITEMS_ONLY_MESSAGE,
        };
      }

      const pendingLines = load.pending;
      const pending = pendingUnits(pendingLines);
      if (pending <= 0) {
        return {
          ...base,
          status: 'skipped' as const,
          code: 'ORD_BULK_ALREADY_DISPATCHED',
          message: `Ya tiene remisión por todas sus unidades${notice}`,
        };
      }

      const kitchen = kitchenDispatchBlocker(order.order_items, {
        isRestaurant: storeIsRestaurant(order.stores?.industries),
        deliverDishes,
      });
      if (kitchen) {
        return {
          ...base,
          status: 'error' as const,
          code: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code,
          message:
            describeKitchenHandoffBlocker(kitchen) ??
            (deliverDishes === 'off'
              ? `Cocina todavía no ha entregado «${kitchen.itemName}»`
              : kitchenDispatchError(kitchen, deliverDishes).message),
        };
      }

      if (order.delivery_type === 'other' && order.shipping_method_id == null) {
        return {
          ...base,
          status: 'error' as const,
          code: ErrorCodes.ORD_SHIP_REQUIRED_001.code,
          message: 'Falta asignarle el método de envío',
        };
      }

      // `pickup` está exento: el cliente retira en tienda, la remisión
      // documenta el handover y no necesita dirección de entrega.
      if (order.delivery_type !== 'pickup' && !this.hasShippingAddress(order)) {
        return {
          ...base,
          status: 'error' as const,
          code: 'DISPATCH_NOTE_NO_SHIPPING_ADDRESS',
          message: 'La orden no tiene dirección de envío',
        };
      }

      toCheck.push({
        id,
        lines: pendingLines.flatMap((line) =>
          line.product_id == null ||
          line.inventory_committed ||
          line.inventory_consumed_at_fire
            ? []
            : [
                {
                  product_id: line.product_id,
                  product_variant_id: line.product_variant_id,
                  quantity: line.pending,
                },
              ],
        ),
      });
      return {
        ...base,
        status: 'ok' as const,
        message: `Se creará la remisión (${pending} ${pending === 1 ? 'unidad' : 'unidades'} pendientes) y se asignará a la ruta${notice}`,
      };
    });

    const blockers = await this.dispatchNotesService.findStockBlockers(toCheck);
    return this.summarize(
      items.map((item) => {
        const message = blockers.get(item.id);
        return message
          ? {
              ...item,
              status: 'error' as const,
              code: ErrorCodes.DISPATCH_NOTE_INSUFFICIENT_STOCK.code,
              message,
            }
          : item;
      }),
    );
  }

  /** Remisiones vigentes de cada orden frente a sus líneas vivas. */
  private async compareNotes<T extends ComparableOrderLine>(
    orders: ReadonlyArray<{ id: number; order_items: T[] }>,
  ): Promise<Map<number, OrderNotesComparison<T>>> {
    const notes = (await this.prisma.dispatch_notes.findMany({
      where: {
        order_id: { in: orders.map((order) => order.id) },
        status: { not: 'voided' },
      },
      select: {
        ...NOTE_LOAD_SELECT,
        order_id: true,
        dispatch_route_stops: {
          where: openRouteStopWhere(),
          select: { id: true },
        },
      },
      orderBy: { id: 'asc' },
    })) as Array<OrderNoteLoad & { order_id: number | null }>;
    const byOrder = new Map<number | null, OrderNoteLoad[]>();
    for (const note of notes) {
      const rows = byOrder.get(note.order_id);
      if (rows) rows.push(note);
      else byOrder.set(note.order_id, [note]);
    }
    const result = new Map<number, OrderNotesComparison<T>>();
    for (const order of orders) {
      result.set(
        order.id,
        compareNotesWithOrder(
          order.order_items,
          await withReturnedUnits(this.prisma, order.id, byOrder.get(order.id) ?? []),
        ),
      );
    }
    return result;
  }

  /** `compareNotes` con lo que hay AHORA en la base, para guardar. */
  private async loadNoteComparisons(ids: number[]) {
    const orders = (await this.prisma.orders.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        order_items: {
          select: {
            id: true,
            quantity: true,
            cancelled_at: true,
            product_id: true,
            product_variant_id: true,
          },
        },
      },
    })) as Array<{ id: number; order_items: ComparableOrderLine[] }>;
    return this.compareNotes(orders);
  }

  /**
   * Órdenes cuya remisión sin ruta lleva algo que la orden ya no tiene, con el
   * motivo y qué hacer. La misma regla de la vista previa, releída al guardar.
   */
  async findLooseNoteExcess(ids: number[]): Promise<Map<number, string>> {
    const excess = new Map<number, string>();
    if (!ids.length) return excess;
    for (const [id, load] of await this.loadNoteComparisons(ids)) {
      if (load.looseExcess) excess.set(id, load.looseExcess);
    }
    return excess;
  }

  /**
   * ¿La orden tiene a dónde entregar? Acepta el snapshot JSON o la relación
   * poblada, igual que `createFromOrder`. Aquí basta con saber si existe
   * alguno de los dos — construir el snapshot completo es trabajo de la
   * ejecución real, no del preview.
   */
  private hasShippingAddress(order: {
    shipping_address_snapshot: unknown;
    shipping_address_id: number | null;
  }): boolean {
    if (order.shipping_address_id != null) return true;
    const snap = order.shipping_address_snapshot as Record<
      string,
      unknown
    > | null;
    const line = snap?.address_line1 ?? snap?.line1 ?? snap?.address;
    return typeof line === 'string' && line.trim().length > 0;
  }

  /** Cuenta las cuatro categorías. Un solo lugar para no descuadrar la cabecera. */
  private summarize(
    items: BulkOrderPreviewItemDto[],
  ): BulkOrdersPreviewResultDto {
    return {
      total: items.length,
      ok: items.filter((i) => i.status === 'ok').length,
      warnings: items.filter((i) => i.status === 'warning').length,
      skipped: items.filter((i) => i.status === 'skipped').length,
      errors: items.filter((i) => i.status === 'error').length,
      items,
    };
  }

  // ─── Assign route ──────────────────────────────────────────────────

  /**
   * Crea remisiones desde cada orden y las asigna como stops a la planilla
   * `route_id` en una sola llamada a `addStops`. El resultado es por orden,
   * tolerante a fallos: si una orden no produce remisión, se reporta como
   * `failed` y las demás siguen.
   */
  async bulkAssignRoute(dto: BulkAssignRouteDto): Promise<BulkOrdersResultDto> {
    const results: BulkOrderResultItemDto[] = [];
    let successful = 0;
    let failed = 0;

    // 0. Lease por orden (S6b): las que otra operación está procesando se
    //    reportan con ORDERS_BULK_LOCKED_001 y no entran al lote.
    const leases: Array<{ release(): Promise<void> }> = [];
    const lockable_ids: number[] = [];
    for (const id of dto.ids) {
      const handle = await this.lease.acquire(id);
      if (!handle) {
        failed++;
        results.push({
          id,
          status: 'error',
          code: ErrorCodes.ORDERS_BULK_LOCKED_001.code,
          message: ErrorCodes.ORDERS_BULK_LOCKED_001.devMessage,
        });
        continue;
      }
      leases.push(handle);
      lockable_ids.push(id);
    }
    try {
      const inner = await this.assignRouteLocked(dto, lockable_ids);
      return {
        total: dto.ids.length,
        successful: inner.successful,
        failed: failed + inner.failed,
        results: [...results, ...inner.results],
      };
    } finally {
      await Promise.all(leases.map((handle) => handle.release()));
    }
  }

  private async assignRouteLocked(
    dto: BulkAssignRouteDto,
    leased_ids: number[],
  ): Promise<BulkOrdersResultDto> {
    const results: BulkOrderResultItemDto[] = [];
    let successful = 0;
    let failed = 0;
    if (leased_ids.length === 0) {
      return { total: 0, successful, failed, results };
    }

    // 0. La remisión que sobra frena su orden, aunque se haya cancelado algo
    //    después de la vista previa. Las demás siguen.
    const loads = await this.loadNoteComparisons(leased_ids);
    const ids = leased_ids.filter((id) => {
      const excess = loads.get(id)?.looseExcess;
      if (!excess) return true;
      failed++;
      results.push({
        id,
        status: 'error',
        code: NOTE_EXCESS_CODE,
        message: excess,
      });
      return false;
    });

    // 1. Crear remisiones en lote reutilizando el seam existente. Admite 100
    //    órdenes por llamada y la selección hasta 300: se parte. Un grupo que
    //    falla entero (p. ej. store context ausente) reporta todas sus órdenes
    //    con el mismo code/mensaje y no tumba a los demás.
    const rows: Awaited<
      ReturnType<DispatchNotesService['createFromOrdersBatch']>
    >['results'] = [];
    for (let i = 0; i < ids.length; i += DISPATCH_BATCH_SIZE) {
      const group = ids.slice(i, i + DISPATCH_BATCH_SIZE);
      try {
        const batch = await this.dispatchNotesService.createFromOrdersBatch({
          orders: group,
          target_status: 'confirmed',
        } as any, {
          // Van a una planilla: la orden pasa a enviada cuando la ruta salga.
          awaiting_carrier: true,
        });
        rows.push(...(batch.results ?? []));
      } catch (error: any) {
        failed += group.length;
        results.push(
          ...group.map((id) => ({
            id,
            status: 'error' as BulkOrderItemStatus,
            code: error?.code ?? 'ORD_BULK_CREATE_NOTES_FAIL',
            message: error?.message ?? 'No se pudieron crear las remisiones',
          })),
        );
      }
    }

    // Crear el lote toma tiempo: lo cancelado mientras tanto no sale a la ruta.
    const late = await this.findLooseNoteExcess(
      rows.flatMap((row) => (row.status === 'created' ? [row.order_id] : [])),
    );

    // 2. Mapear el resultado del batch a nuestro contrato por orden.
    const createdNotes: Array<{ order_id: number; dispatch_note_id: number }> =
      [];
    for (const row of rows) {
      const excess = late.get(row.order_id);
      if (excess) {
        failed++;
        results.push({
          id: row.order_id,
          status: 'error',
          code: NOTE_EXCESS_CODE,
          message: excess,
        });
      } else if (row.status === 'created') {
        createdNotes.push({
          order_id: row.order_id,
          dispatch_note_id: row.dispatch_note_id,
        });
        successful++;
        const notice = loads.get(row.order_id)?.routedExcess;
        results.push({
          id: row.order_id,
          status: 'ok',
          message: `Remisión ${row.dispatch_number} creada y asignada a ruta ${dto.route_id}`,
          dispatch_note_ids: [row.dispatch_note_id],
          ...(notice && { warnings: [notice] }),
        });
      } else if (row.status === 'skipped') {
        // Idempotente: ya estaba aplicado (batch_key). Lo contamos como ok.
        successful++;
        results.push({
          id: row.order_id,
          status: 'ok',
          message: row.reason ?? 'Remisión ya existía (batch_key aplicado)',
        });
      } else {
        failed++;
        results.push({
          id: row.order_id,
          status: 'error',
          code: row.error_code ?? 'ORD_BULK_CREATE_NOTE_FAIL',
          message: row.message ?? 'No se pudo crear la remisión',
        });
      }
    }

    // 3. Asignar todas las remisiones generadas a la planilla en una sola
    //    llamada. Si falla, las remisiones ya existen (efecto deseado: la
    //    orden está remitida) pero el operador debe agregarlas manualmente a
    //    la planilla. Se marca la fila como ok con advertencia para no
    //    contradecir que la remisión se creó.
    if (createdNotes.length > 0) {
      try {
        await this.dispatchRoutesService.addStops(dto.route_id, {
          stops: createdNotes.map((n) => ({
            dispatch_note_id: n.dispatch_note_id,
          })),
        } as any);
      } catch (error: any) {
        this.logger.warn(
          `bulkAssignRoute: remisiones creadas pero addStops a ruta ${dto.route_id} falló: ${error?.message}`,
        );
        // Las remisiones ya existen (efecto deseado: la orden está remitida),
        // pero NO quedaron en la planilla. Se advierte en cada fila ok para que
        // el operador sepa que debe agregarlas manualmente.
        const okOrderIds = new Set(createdNotes.map((n) => n.order_id));
        for (const r of results) {
          if (r.status === 'ok' && okOrderIds.has(r.id)) {
            r.message =
              (r.message ?? '') +
              ` | ADVERTENCIA: no se pudo asignar a la ruta ${dto.route_id}: ${error?.message ?? 'error desconocido'}`;
          }
        }
      }
    }

    return { total: leased_ids.length, successful, failed, results };
  }

  // ─── Print ─────────────────────────────────────────────────────────

  /**
   * Devuelve las órdenes imprimibles de la selección, hidratadas con
   * exactamente lo que el tiquete POS lee, más el formato de papel de la
   * tienda. **No genera ningún documento**: el render lo hace
   * `PosTicketService` en el frontend.
   *
   * ## Por qué el backend ya no dibuja
   *
   * Dibujar aquí obligaba a mantener un segundo renderer (PDFKit, layout de
   * factura) en paralelo al que ya pinta el tiquete post-venta del POS y la
   * previsualización de Ajustes → Recibos. Dos renderers del mismo documento
   * divergen: el masivo salía sin `receipt_header`/`receipt_footer`, sin
   * `pos_ticket_copies`, con otra tipografía y otro orden de bloques, y encima
   * resolvía el papel con `invoice_format ?? pos_ticket_format` — y como
   * `invoice_format` tiene default `'letter'`, `pos_ticket_format` nunca se
   * aplicaba. Con un solo renderer la paridad deja de ser un convenio.
   *
   * ## Tolerancia por orden (regla de negocio)
   *
   * Una selección de 100 órdenes casi nunca es homogénea: hay canceladas,
   * reembolsadas, e ids que ya no están en la tienda. Que una sola de ellas
   * tumbe el lote entero obliga al operador a depurar la selección a mano
   * antes de poder imprimir nada, que es exactamente lo que la operación
   * masiva viene a evitar.
   *
   * Por eso el método NUNCA falla por una orden: la omite, la reporta, y sigue
   * con el resto. El backend emite dos de los tres carriles de
   * `BulkPrintSkipReason`:
   *
   * 1. `not_found` — el id no volvió del `findMany`. El scope de tienda de
   *    `StorePrismaService` ya excluye lo ajeno, así que esto cubre tanto ids
   *    borrados como ids de otra tienda.
   * 2. `non_printable_state` — `cancelled` / `refunded`. Se descartan antes de
   *    entregarlas: un comprobante de una venta anulada o devuelta induce a
   *    error en mostrador.
   *
   * El tercero (`render_error`) ahora lo reporta el frontend, que es quien
   * dibuja; `summarizeSkipped` sigue sabiendo redactarlo.
   *
   * El único caso que sí es error HTTP es que NO quede ninguna orden
   * imprimible: devolver una lista vacía ahí le miente al operador, que abriría
   * un diálogo de impresión sin páginas y sin explicación.
   *
   * @returns las órdenes a dibujar, el detalle completo de lo omitido y el
   *   formato de papel canónico de la tienda.
   */
  async bulkPrint(dto: BulkPrintOrdersDto): Promise<BulkPrintResultDto> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // 1. Cargar las órdenes con lo que el tiquete POS lee, y solo con eso. Una
    //    sola consulta con includes (no N queries) para hasta 300 órdenes.
    //
    //    Deliberadamente NO se reutiliza el include de `OrdersService.findOne`:
    //    arrastra `product_images` + `signOrderItemImages` (una firma de S3 por
    //    ítem, N round-trips) y `kitchen_ticket_items` / `promotions` /
    //    `installments`, que el tiquete no lee.
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: dto.ids } },
      include: {
        // `include` sobre `order_items` devuelve TODAS sus columnas escalares,
        // que es justo lo que el tiquete necesita: `product_name`,
        // `variant_sku`, `quantity`, `unit_price`, `total_price`,
        // `tax_amount_item`, `stock_units_consumed` y
        // `applied_price_tier_name_snapshot`.
        //
        // Sin join con `products`: el tiquete imprime `product_name`, que es
        // columna de la LÍNEA (el nombre en el momento de vender), no del
        // catálogo actual — que es además lo correcto en un comprobante.
        order_items: {
          orderBy: { id: 'asc' },
          // carril D / lina — D2: filtrar ítems cancelados. La impresión
          // masiva NO debe imprimir líneas canceladas como si fueran
          // cobrables: el operador quiere ver el tiquete con lo que
          // efectivamente se cobró. (El detalle de orden en pantalla
          // sigue mostrando TODAS las líneas, tachadas, vía
          // `order-detail-page` — son dos consumidores distintos, este
          // filtro aplica solo a la impresión del comprobante.)
          where: { cancelled_at: null },
        },
        // El identificador fiscal del cliente en `users` es `document_number`
        // (+ `document_type`), no `tax_id` — `tax_id` solo existe en
        // `organizations` (schema.prisma). `phone` va porque el bloque de
        // cliente del tiquete lo imprime.
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
            phone: true,
            document_number: true,
          },
        },
        // Solo la dirección de ENVÍO. La de facturación la consumía el layout
        // de factura de PDFKit, que ya no existe.
        addresses_orders_shipping_address_idToaddresses: true,
        // Sin este include el tiquete perdía las filas "Efectivo recibido" /
        // "Cambio" y el método de pago: el frontend hace
        // `payments.find(p => p.state === 'succeeded')` y de ahí lee
        // `gateway_response.metadata.amount_received` y `.change`.
        //
        // El filtro por `succeeded` va en la consulta y no en memoria para no
        // mandarle al cliente los intentos de pago fallidos de la orden.
        //
        // `store_payment_method` va porque el NOMBRE del método de pago no está
        // en `gateway_response`. El frontend lo lee de
        // `gateway_response.metadata.payment_method`, pero NADIE escribe esa
        // clave: el escritor del cobro POS
        // (`payments.service.ts:3387`) guarda `metadata` con `register_id`,
        // `seller_user_id`, `amount_received` e `is_pos_payment`, y el método
        // viaja como FK en `store_payment_method_id`. Verificado en dev contra
        // 5 órdenes: `metadata.payment_method` es `undefined` en todas. Sin
        // esta relación el tiquete seguiría imprimiendo `Método de pago: N/A`
        // aunque el include de `payments` esté puesto.
        payments: {
          where: { state: 'succeeded' },
          select: {
            id: true,
            state: true,
            gateway_response: true,
            created_at: true,
            store_payment_method: {
              select: {
                display_name: true,
                system_payment_method: {
                  select: { name: true, display_name: true },
                },
              },
            },
          },
          orderBy: { created_at: 'asc' },
        },
        // Solo la factura ACEPTADA por la DIAN, y solo la última.
        //
        // El filtro es `accepted` y no `pending` porque el pie del tiquete
        // afirma literalmente "validada por la DIAN": con `pending`,
        // `rejected` o `error` esa afirmación sería falsa. La AUSENCIA de fila
        // es entonces la señal correcta para que el frontend imprima el
        // desglose de IVA y el pie de "este documento no es una factura
        // electrónica".
        // `dian_status` viaja aunque el `where` ya lo fije a `accepted`: el
        // mapper del tiquete (`OrderTicketService.toTicketData`) también sirve
        // al detalle de orden, cuyo `findOne` NO pre-filtra, así que decide la
        // aceptación leyendo la columna. Mandarla aquí —redundante para esta
        // consulta— es lo que le permite exigirla en vez de tratar su ausencia
        // como "aceptada", que sería afirmar validación DIAN por defecto.
        invoices: {
          where: PRINTABLE_ORDER_INVOICE_WHERE,
          select: { invoice_number: true, cufe: true, dian_status: true },
          orderBy: { id: 'desc' },
          take: 1,
        },
        // El tiquete suma de aquí el envío y la propina devueltos, que no están
        // en las líneas.
        refunds: {
          select: {
            state: true,
            amount: true,
            order_effect: true,
            order_discount_amount: true,
            order_effect_at: true,
            refund_items: { select: { refund_amount: true } },
          },
        },
        // Solo cuándo nació el crédito (`credit_since`): el plan no viaja.
        order_installments: {
          select: { created_at: true },
          orderBy: { installment_number: 'asc' },
          take: 1,
        },
        // `id` + `name`, nada más. El emisor (razón social, NIT, dirección) y
        // el logo los resuelve `PosTicketService.generateTicketHTML` por su
        // cuenta desde el snapshot de `vendix_auth_state`, así que repetir aquí
        // organización, direcciones y `store_settings` sería payload muerto ×N
        // — y `store_settings.settings` lleva `fiscal_data` completo, que no
        // tiene por qué viajar 300 veces al navegador para imprimir tiquetes.
        stores: { select: { id: true, name: true } },
      },
    });

    // 2. Repartir la selección entre imprimibles y omitidas.
    const { printable, skipped } = this.partitionPrintable(
      dto.ids,
      orders as any[],
    );

    if (printable.length === 0) {
      // Ninguna orden imprimible. Devolver una lista vacía sería un fallo
      // silencioso: el operador abriría un diálogo de impresión sin páginas y
      // sin saber por qué.
      throw new VendixHttpException(
        ErrorCodes.ORD_BULK_PRINT_001,
        this.summarizeSkipped(dto.ids.length, skipped),
      );
    }

    // 3. Formato de papel y copias: de la DB, una vez por lote (son de la
    //    tienda, no de la orden), y en una consulta aparte en vez de un include
    //    en `stores`. El lote NO puede mezclar tiendas — `orders` es un modelo
    //    store-scoped y la extensión de Prisma inyecta `store_id` en el `where`,
    //    así que un id ajeno cae en `not_found` —, luego un solo formato es
    //    correcto para todo el documento.
    const { pos_ticket_format, pos_ticket_copies } =
      await this.resolvePosTicketSettings(store_id);

    return {
      total: dto.ids.length,
      printable: printable.length,
      orders: printable.map(({ order_installments, ...order }) => ({
        ...order,
        ...(order_installments?.length
          ? { credit_since: order_installments[0].created_at }
          : {}),
      })),
      skipped,
      pos_ticket_format,
      pos_ticket_copies,
    };
  }

  /**
   * Reparte los ids pedidos entre las órdenes a imprimir y las omitidas, **en
   * el orden en que el cliente mandó los ids**: `findMany` no garantiza
   * ninguno y el operador espera el taco de tiquetes en el orden en que
   * seleccionó.
   *
   * Genérico en la forma de la fila porque los includes varían según para qué
   * se lea el lote; solo exige lo que la clasificación necesita (`id` para el
   * mapa, `order_number` + `state` para redactar el motivo). Así un `select`
   * más pequeño o más grande sigue sirviendo sin castear.
   *
   * El chequeo de "no quedó nada imprimible" NO vive aquí: es una decisión del
   * llamador (unos querrán 400, otros una lista vacía legítima).
   */
  private partitionPrintable<
    T extends { id: number; order_number: string; state: any },
  >(
    ids: number[],
    orders: T[],
  ): { printable: T[]; skipped: BulkPrintSkippedOrderDto[] } {
    const byId = new Map<number, T>(orders.map((o) => [o.id, o]));
    const skipped: BulkPrintSkippedOrderDto[] = [];
    const printable: T[] = [];

    for (const id of ids) {
      const order = byId.get(id);
      if (!order) {
        skipped.push({
          id,
          reason: 'not_found',
          message: `La orden #${id} no existe o no pertenece a esta tienda`,
        });
        continue;
      }
      if (NON_PRINTABLE_ORDER_STATES.has(order.state)) {
        skipped.push({
          id,
          order_number: order.order_number,
          reason: 'non_printable_state',
          message: `${order.order_number}: ${ORDER_STATE_LABELS[order.state] ?? order.state} — no se imprime`,
        });
        continue;
      }
      printable.push(order);
    }

    return { printable, skipped };
  }

  /**
   * Resumen legible de por qué no quedó nada que imprimir. Agrupa por motivo en
   * vez de listar 100 ids: el operador necesita saber "todas estaban
   * canceladas", no la enumeración.
   */
  private summarizeSkipped(
    total: number,
    skipped: BulkPrintSkippedOrderDto[],
  ): string {
    const counts = skipped.reduce<Record<string, number>>((acc, s) => {
      acc[s.reason] = (acc[s.reason] ?? 0) + 1;
      return acc;
    }, {});

    const parts: string[] = [];
    if (counts.non_printable_state) {
      parts.push(`${counts.non_printable_state} canceladas o reembolsadas`);
    }
    if (counts.not_found) {
      parts.push(`${counts.not_found} no encontradas en esta tienda`);
    }
    if (counts.render_error) {
      parts.push(`${counts.render_error} con datos que impiden imprimir`);
    }

    return parts.length > 0
      ? `Ninguna de las ${total} órdenes seleccionadas se puede imprimir: ${parts.join(', ')}.`
      : `Ninguna de las ${total} órdenes seleccionadas se puede imprimir.`;
  }

  // ─── Helpers ────────────────────────────────────────────────────────

  /**
   * Formato de papel y número de copias del tiquete POS, leídos de la DB.
   *
   * Lee ÚNICAMENTE `receipts.pos_ticket_format`, con fallback `thermal_80` (el
   * mismo default que `getPersistableDefaultStoreSettings`). El código anterior
   * hacía `invoice_format ?? pos_ticket_format` y su comentario declaraba la
   * intención opuesta a lo que ejecutaba: `invoice_format` tiene default
   * `'letter'`, así que SIEMPRE existe y siempre ganaba — `pos_ticket_format`
   * nunca se aplicaba. Aquí no hay cascada porque no hay ambigüedad: lo que se
   * imprime es el tiquete POS, luego el setting que manda es el del tiquete POS.
   *
   * Ambos valores viajan al frontend porque allí se leerían del snapshot de
   * `vendix_auth_state`, que solo se rehidrata al re-loguear: un comerciante que
   * acaba de cambiar formato o copias imprimiría con los valores viejos hasta
   * cerrar sesión. Devolverlos aquí los hace canónicos para esta impresión.
   *
   * `copies` se acota a [1, 5]: `pos_ticket_copies` admite 0 en settings con el
   * significado "no imprimir automáticamente tras la venta", pero quien pulsa
   * "Imprimir" pidió papel explícitamente, así que 0 copias sería obedecer el
   * setting equivocado. El techo de 5 es el mismo del DTO de settings.
   *
   * Se consulta `store_settings` aparte en vez de incluirlo en `stores`: son un
   * par de valores por lote y el include repetiría el JSON completo de settings
   * (con `fiscal_data` dentro) una vez por orden, en una respuesta que puede
   * llevar 300.
   */
  private async resolvePosTicketSettings(
    store_id: number,
  ): Promise<{ pos_ticket_format: PrintFormat; pos_ticket_copies: number }> {
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const receipts = (row?.settings as any)?.receipts;

    const format = receipts?.pos_ticket_format;
    const raw_copies = Number(receipts?.pos_ticket_copies);

    return {
      pos_ticket_format: PRINT_FORMATS.includes(format as PrintFormat)
        ? (format as PrintFormat)
        : 'thermal_80',
      pos_ticket_copies: Number.isFinite(raw_copies)
        ? Math.min(5, Math.max(1, Math.trunc(raw_copies)))
        : 1,
    };
  }
}
