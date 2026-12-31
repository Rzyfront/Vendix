import {
  Injectable,
  Logger,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, dispatch_route_status_enum } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
import { DispatchRoutesService } from '../dispatch-routes/dispatch-routes.service';
import { RouteFlowService } from '../dispatch-routes/route-flow/route-flow.service';
import { RouteTrackingService } from '../dispatch-routes/tracking/route-tracking.service';
import { PublishPositionsDto } from '../dispatch-routes/tracking/dto/publish-positions.dto';
import { RouteNumberGenerator } from '../dispatch-routes/utils/route-number-generator';
import { withLiveRouteTotals } from '../dispatch-routes/utils/release-note-stops';
import { CreateFromOrderDto } from '../dispatch-notes/dto/create-from-order.dto';
import { UpdateDispatchNoteAddressDto } from '../dispatch-notes/dto';
import { PrintFormatsService } from '../print-formats/services/print-formats.service';
import { PrintJobsService } from '../vendix-print/services/print-jobs.service';
import { printsTicketOnDispatch } from '../settings/utils/dispatch-kitchen-policy.util';
import { ConfirmDispatchNoteItemSerialsDto } from '../dispatch-notes/dto/confirm-dispatch-note.dto';
import {
  SettleStopDto,
  ReleaseStopDto,
  CloseDispatchRouteDto,
  ReorderStopsDto,
} from '../dispatch-routes/dto';
import { PoolQueryDto } from './dto/pool-query.dto';
import { RouteHistoryQueryDto } from './dto/route-history-query.dto';
import { poolMembershipWhere } from './carrier-pool.contract';
import { activeStopWhere } from '../dispatch-routes/utils/active-stop';
import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../dispatch-notes/utils/return-replacement.util';
import {
  CARD_TERMINAL_DUE_ORDER_SELECT,
  CardTerminalDueOrder,
  resolveCardTerminalDue,
  resolveNoteCardTerminalDue,
} from '../dispatch-routes/utils/card-terminal-due';

/**
 * A single order sitting in the carrier pool (published by the admin, not yet
 * claimed). Money is a Decimal string, dates are ISO strings.
 */
export interface PoolItem {
  order_id: number;
  order_number: string;
  customer_name: string | null;
  total_to_collect: string;
  /** «Por cobrar con datáfono» ('0' when it does not apply). */
  card_due_amount: string;
  address: string | null;
  pooled_at: string;
  delivery_type: string;
}

/**
 * Informative payout for a carrier route. B6 returns a placeholder; Fase B8
 * refines it (per-stop vs per-route tariff resolution from user/store config).
 */
export interface CarrierPayout {
  mode: 'per_stop' | 'per_route';
  amount: string;
  currency: string;
  estimated?: string;
  earned?: string;
}

/**
 * Configurable carrier tariff (Fase B8). Money is always a Decimal string,
 * never a float. Resolved via cascade: user_settings → store default → zero.
 */
export interface CarrierTariff {
  mode: 'per_stop' | 'per_route';
  amount: string;
  currency: string;
}

/**
 * Carrier namespace service (Repartos Fase B6).
 *
 * Corazón del sistema de repartos: resuelve "mi ruta" desde el JWT
 * (driver_user_id = ctx.user_id, SIN route-id en la URL), lista el pool y
 * ejecuta el claim atómico primero-gana con compensación (saga).
 *
 * Reuso, no duplicación: el claim delega en
 * `DispatchNotesService.createFromOrder` (motor de despacho) para crear la
 * remisión + la parada; este servicio sólo orquesta el pool y la resolución
 * de ruta.
 *
 * Scoping: `orders` es AUTO-scoped por StorePrismaService; `dispatch_routes` y
 * `dispatch_route_stops` NO lo son → se filtra `store_id` manualmente.
 */
@Injectable()
export class CarrierDeliveryService {
  private readonly logger = new Logger(CarrierDeliveryService.name);

  /** Estados de una ruta carrier "activa" (dentro del índice único parcial). */
  private static readonly ACTIVE_ROUTE_STATES: dispatch_route_status_enum[] = [
    'draft',
    'dispatched',
    'in_transit',
  ];

  /** Remisión de la parada + pagos de su orden (solo para el datáfono pendiente). */
  private static readonly STOP_INCLUDE = {
    dispatch_note: {
      include: { order: { select: CARD_TERMINAL_DUE_ORDER_SELECT } },
    },
  } satisfies Prisma.dispatch_route_stopsInclude;

  /**
   * La UI de Mi Ruta (F4) lee cliente/dirección/remisión/total de la remisión
   * asociada a cada parada; sin este include las celdas quedan vacías y el gate
   * de "parada sin dirección" da falso positivo.
   */
  private static readonly ACTIVE_ROUTE_INCLUDE = {
    stops: {
      orderBy: { stop_sequence: 'asc' },
      include: CarrierDeliveryService.STOP_INCLUDE,
    },
  } satisfies Prisma.dispatch_routesInclude;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatchNotesService: DispatchNotesService,
    // Reuso del agregador de rutas para ADJUNTAR una remisión ya existente
    // (pooleada con remisión) a la ruta del carrier, sin duplicarla.
    // DispatchRoutesModule ya está importado por CarrierModule y exporta este
    // servicio → inyección directa, sin forwardRef (no hay ciclo de módulos).
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly routeNumberGenerator: RouteNumberGenerator,
    private readonly routeFlowService: RouteFlowService,
    private readonly eventEmitter: EventEmitter2,
    private readonly routeTrackingService: RouteTrackingService,
    private readonly printJobs: PrintJobsService,
    private readonly printFormats: PrintFormatsService,
  ) {}

  // ── Context helper ──────────────────────────────────────────────────────

  /**
   * QUI-660 (P2-1): el motor vuelve a exigir, bajo el lock de la fila de la
   * ruta, que el conductor siga siendo el del JWT. Cierra la carrera con una
   * reasignación de la tienda entre `resolveMyRoute` y la escritura.
   */
  private expectedDriver(): { expectedDriverUserId: number } {
    return { expectedDriverUserId: this.requireContext().user_id };
  }

  private requireContext(): { store_id: number; user_id: number } {
    const ctx = RequestContextService.getContext();
    const store_id = ctx?.store_id;
    const user_id = ctx?.user_id;
    // JwtAuthGuard is global, so user_id is normally present; guard defensively.
    if (!store_id || !user_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { store_id, user_id };
  }

  // ── Mi ruta activa ──────────────────────────────────────────────────────

  /**
   * Resolve the caller's active carrier route from the JWT (no route-id in the
   * URL). Returns null when the carrier has no active route.
   *
   * `dispatch_routes` is NOT auto-scoped → filter `store_id` manually.
   */
  async getMyActiveRoute() {
    const { store_id, user_id } = this.requireContext();
    return this.prisma.dispatch_routes.findFirst({
      where: {
        store_id,
        driver_user_id: user_id,
        is_carrier_route: true,
        status: { in: CarrierDeliveryService.ACTIVE_ROUTE_STATES },
      },
      include: CarrierDeliveryService.ACTIVE_ROUTE_INCLUDE,
    });
  }

  /**
   * Resolver la ruta sobre la que actúa el repartidor (QUI-660).
   *
   *  - Sin `route_id` → MI ruta del pool (`requireMyActiveRoute`), comportamiento
   *    histórico exacto.
   *  - Con `route_id` → cualquier ruta ACTIVA asignada a mí como conductor
   *    (p. ej. una planilla armada en el panel y asignada por la tienda). El
   *    filtro `store_id + driver_user_id = JWT` garantiza el aislamiento: una
   *    ruta ajena, de otra tienda o ya cerrada devuelve 404
   *    `CARRIER_NO_ACTIVE_ROUTE`.
   */
  private async resolveMyRoute(route_id?: number) {
    if (route_id === undefined || route_id === null) {
      return this.requireMyActiveRoute();
    }
    const { store_id, user_id } = this.requireContext();
    const route = await this.prisma.dispatch_routes.findFirst({
      where: {
        id: route_id,
        store_id,
        driver_user_id: user_id,
        // Con conductor externo no hay conductor interno, aunque quede un
        // `driver_user_id` viejo en la fila (defensa en profundidad, QUI-660).
        is_primary_driver_external: false,
        status: { in: CarrierDeliveryService.ACTIVE_ROUTE_STATES },
      },
      include: CarrierDeliveryService.ACTIVE_ROUTE_INCLUDE,
    });
    if (!route) {
      throw new VendixHttpException(ErrorCodes.CARRIER_NO_ACTIVE_ROUTE);
    }
    return route;
  }

  /**
   * `GET /store/carrier/route` — active route + stops + informative payout.
   *
   * Fase B8: `estimated` se calcula con la tarifa resuelta (cascada
   * user_settings → store default → cero). `per_stop` → amount × nº de paradas
   * planificadas; `per_route` → amount. Meramente informativo (no persiste ni
   * emite eventos contables).
   */
  async getActiveRouteWithPayout(route_id?: number) {
    const { store_id, user_id } = this.requireContext();
    // Sin route_id: ruta del pool (null si no hay, sin 404). Con route_id: la
    // ruta asignada indicada, validada contra driver_user_id = JWT (404 si no).
    const route =
      route_id === undefined || route_id === null
        ? await this.getMyActiveRoute()
        : await this.resolveMyRoute(route_id);
    const tariff = await this.resolveTariff(user_id, store_id);
    const plannedStops = route?.stops?.length ?? 0;
    const estimated =
      tariff.mode === 'per_route'
        ? tariff.amount
        : this.multiplyMoney(tariff.amount, plannedStops);
    const payout: CarrierPayout = {
      mode: tariff.mode,
      amount: tariff.amount,
      currency: tariff.currency,
      estimated,
    };
    const projected = route
      ? this.withCardTerminalDue(await this.withLiveTotals(route))
      : null;
    return {
      route: projected,
      stops: projected?.stops ?? [],
      payout,
    };
  }

  // ── Ejecución de ruta (Fase B7) — delegan en RouteFlowService ─────────────

  /**
   * Despachar MI ruta activa (draft → dispatched). Reuso: delega en el motor
   * `RouteFlowService.dispatch` tras resolver la ruta desde el JWT.
   */
  async dispatch(
    route_id?: number,
    item_serials?: ConfirmDispatchNoteItemSerialsDto[],
  ) {
    const route = await this.resolveMyRoute(route_id);
    const dispatched = await this.routeFlowService.dispatch(
      route.id,
      this.expectedDriver(),
      item_serials,
    );
    return {
      ...dispatched,
      ...(await this.printDispatchTickets(dispatched.confirmed_dispatch_notes)),
    };
  }

  /**
   * El tiquete de cada remisión que se acaba de confirmar. Lo encola el servidor:
   * la app de Repartos no puede leer órdenes ni imprimir. Solo envíos, y solo si
   * la tienda lo pide al despachar. Va tras el commit y nunca falla la acción.
   *
   * `unprinted_ticket_orders`: órdenes cuyo tiquete no llegó a una impresora. Vacío:
   * falló antes de saber cuáles.
   */
  private async printDispatchTickets(
    notes: ReadonlyArray<{ id: number; order_id: number }> | undefined,
  ): Promise<{ unprinted_ticket_orders?: string[] }> {
    if (!notes?.length) return {};
    const unprinted: string[] = [];
    try {
      const { store_id } = this.requireContext();
      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });
      if (!printsTicketOnDispatch(row?.settings)) return {};
      const format = await this.printFormats.getStoreFormatDetail(store_id, 'dispatch_ticket');
      if (!format.is_active) return {};
      const orders: Array<{ id: number; order_number: string }> =
        await this.prisma.orders.findMany({
          where: {
            id: { in: notes.map((note) => note.order_id) },
            store_id,
            delivery_type: 'home_delivery',
          },
          select: { id: true, order_number: true },
        });
      const numbers = new Map<number, string>(
        orders.map((order) => [order.id, order.order_number]),
      );
      for (const note of notes) {
        const order_number = numbers.get(note.order_id);
        if (order_number === undefined) continue;
        if (!(await this.enqueueDispatchTicket(note))) unprinted.push(order_number);
      }
    } catch (error) {
      this.logger.error(
        `[carrier] No se pudieron imprimir los tiquetes de despacho: ${(error as Error).message}`,
      );
      return { unprinted_ticket_orders: [] };
    }
    return unprinted.length > 0 ? { unprinted_ticket_orders: [...new Set(unprinted)] } : {};
  }

  /** `true`: quedó en cola. Sin impresora de Vendix Print no hay por dónde sacarlo. */
  private async enqueueDispatchTicket(note: {
    id: number;
    order_id: number;
  }): Promise<boolean> {
    try {
      const { browser_documents } = await this.printJobs.enqueue({
        format_type: 'dispatch_ticket',
        document_id: `${note.order_id}:note:${note.id}`,
        trigger: 'auto',
      });
      return browser_documents.length === 0;
    } catch (error) {
      this.logger.warn(
        `[carrier] Tiquete de la remisión #${note.id} sin imprimir: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Publicar la posición del repartidor en MI ruta activa. El servicio de
   * tracking valida estado (dispatched|in_transit) y que el usuario sea el driver.
   */
  async publishPositions(dto: PublishPositionsDto, route_id?: number) {
    const route = await this.resolveMyRoute(route_id);
    return this.routeTrackingService.publishPositions(route.id, dto);
  }

  /** Iniciar una parada de MI ruta (pending → in_progress). */
  async startStop(stopId: number, route_id?: number) {
    const route = await this.resolveMyRoute(route_id);
    this.assertStopBelongsToRoute(route, stopId);
    return this.routeFlowService.startStop(
      route.id,
      stopId,
      this.expectedDriver(),
    );
  }

  /**
   * Liquidar una parada de MI ruta. El motor emite los eventos contables
   * (payment/credit/refund/withholding) vía CashSettlementService — aquí NO se
   * duplica contabilidad, sólo se delega.
   */
  async settleStop(stopId: number, dto: SettleStopDto, route_id?: number) {
    const route = await this.resolveMyRoute(route_id);
    this.assertStopBelongsToRoute(route, stopId);
    return this.routeFlowService.settleStop(
      route.id,
      stopId,
      dto,
      this.expectedDriver(),
    );
  }

  /**
   * Liberar una parada de MI ruta y, si la orden estaba en el pool,
   * reexponerla: suelta el claim (CONSERVA `dispatch_pool_at`) para que la
   * orden REAPAREZCA en el pool y re-emite `order.awaiting_carrier` para
   * re-notificar a los carriers (mismo shape que B5).
   */
  async releaseStop(stopId: number, dto: ReleaseStopDto, route_id?: number) {
    const { store_id } = this.requireContext();
    const route = await this.resolveMyRoute(route_id);
    this.assertStopBelongsToRoute(route, stopId);

    const result = await this.routeFlowService.releaseStop(
      route.id,
      stopId,
      dto,
      this.expectedDriver(),
    );

    // Efecto de facade (NO en el motor): reexponer la orden al pool.
    await this.reexposeReleasedPoolOrder(route.id, stopId, store_id);

    return result;
  }

  /**
   * Reordenar las paradas de MI ruta ("Aplicar orden óptimo" del mapa del
   * repartidor). Valida que TODAS las paradas del payload pertenezcan a mi ruta
   * antes de delegar en el motor.
   */
  async reorderStops(dto: ReorderStopsDto, route_id?: number) {
    const route = await this.resolveMyRoute(route_id);
    const stopIds = dto.order.map((o) => o.stopId);
    const routeStopIds = new Set(route.stops.map((s) => s.id));
    const foreign = stopIds.filter((sid) => !routeStopIds.has(sid));
    if (foreign.length > 0) {
      throw new ForbiddenException(
        `Las paradas ${foreign.join(', ')} no pertenecen a tu ruta activa`,
      );
    }
    return this.routeFlowService.reorderStops(
      route.id,
      dto,
      this.expectedDriver(),
    );
  }

  /**
   * Cerrar MI ruta (cuadre de caja) + payout informativo DEVENGADO.
   *
   * Fase B8: `earned` = `per_stop` → amount × paradas delivered; `per_route` →
   * amount si la ruta cerró con ≥1 entrega, si no '0'. `variance` se toma del
   * `cash_variance` que calcula el motor. El payout NO se persiste ni emite
   * eventos contables (sólo informativo).
   */
  async close(dto: CloseDispatchRouteDto, route_id?: number) {
    const { store_id, user_id } = this.requireContext();
    const route = await this.resolveMyRoute(route_id);

    const closed = await this.routeFlowService.close(route.id, dto, {
      expectedDriverUserId: user_id,
    });

    const tariff = await this.resolveTariff(user_id, store_id);
    const deliveredCount = (closed.stops ?? []).filter(
      (s) => s.result === 'delivered',
    ).length;
    const earned =
      tariff.mode === 'per_route'
        ? deliveredCount >= 1
          ? tariff.amount
          : '0'
        : this.multiplyMoney(tariff.amount, deliveredCount);

    const variance =
      closed.cash_variance == null ? null : closed.cash_variance.toString();

    return {
      route: closed,
      variance,
      payout: {
        mode: tariff.mode,
        amount: tariff.amount,
        currency: tariff.currency,
        earned,
      } as CarrierPayout,
    };
  }

  // ── Detalle de parada + editar dirección ──────────────────────────────────

  /**
   * Detalle de una parada de MI ruta activa: resuelve el `dispatch_note_id` de
   * la parada y REUSA `DispatchNotesService.findOne` para devolver la remisión
   * completa (ítems + producto + …), el MISMO shape que el admin
   * `GET /store/dispatch-notes/:id`. Aislamiento por construcción:
   * `assertStopBelongsToRoute` garantiza que la parada es de mi ruta.
   */
  async getStopDetail(stopId: number, route_id?: number) {
    const route = await this.resolveMyRoute(route_id);
    this.assertStopBelongsToRoute(route, stopId);
    const noteId = this.resolveStopNoteId(route, stopId);
    return this.dispatchNotesService.findOne(noteId);
  }

  /**
   * Editar la dirección de entrega de una parada de MI ruta activa. Delega en
   * `DispatchNotesService.updateCustomerAddressSnapshot`, que sólo re-snapshotea
   * la dirección (display + mapa) — NO toca inventario ni contabilidad.
   */
  async updateStopAddress(
    stopId: number,
    dto: UpdateDispatchNoteAddressDto,
    route_id?: number,
  ) {
    const route = await this.resolveMyRoute(route_id);
    this.assertStopBelongsToRoute(route, stopId);
    const noteId = this.resolveStopNoteId(route, stopId);
    return this.dispatchNotesService.updateCustomerAddressSnapshot(noteId, dto);
  }

  /** Resolver el `dispatch_note_id` de una parada YA validada como mía. */
  private resolveStopNoteId(
    route: { stops: Array<{ id: number; dispatch_note_id: number }> },
    stopId: number,
  ): number {
    const stop = route.stops.find((s) => s.id === stopId);
    const noteId = stop?.dispatch_note_id;
    if (!noteId) {
      throw new NotFoundException(
        `La parada #${stopId} no tiene remisión asociada`,
      );
    }
    return noteId;
  }

  // ── Historial de rutas del carrier ────────────────────────────────────────

  /**
   * Historial paginado de MIS planillas (TODOS los estados, incl. closed/voided).
   * `dispatch_routes` NO es auto-scoped → se filtra `store_id` manualmente,
   * junto con `driver_user_id` (mías).
   *
   * QUI-660: la visibilidad depende de a quién está ASIGNADA la ruta (conductor),
   * no de quién la creó: incluye las rutas que el repartidor armó desde el pool
   * (`is_carrier_route=true`) y las planillas del panel que la tienda le asignó
   * (`is_carrier_route=false`). La UI distingue ambas por `is_carrier_route`.
   * `active=true` limita a estados activos (draft/dispatched/in_transit).
   */
  async listMyRoutes(query: RouteHistoryQueryDto): Promise<{
    data: unknown[];
    total: number;
    page: number;
    limit: number;
  }> {
    const { store_id, user_id } = this.requireContext();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: Prisma.dispatch_routesWhereInput = {
      store_id,
      driver_user_id: user_id,
      is_primary_driver_external: false,
      ...(query.status
        ? { status: query.status as dispatch_route_status_enum }
        : query.active
          ? { status: { in: CarrierDeliveryService.ACTIVE_ROUTE_STATES } }
          : {}),
    };

    const [routes, total] = await Promise.all([
      this.prisma.dispatch_routes.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: {
          vehicle: true,
          _count: { select: { stops: true } },
        },
      }),
      this.prisma.dispatch_routes.count({ where }),
    ]);

    return {
      data: await withLiveRouteTotals(this.prisma, routes),
      total,
      page,
      limit,
    };
  }

  /**
   * Detalle de UNA de mis planillas del historial (por id, cualquier estado).
   * Aislamiento: el `findFirst` filtra `store_id` + `driver_user_id`, así una
   * planilla ajena (o de otra tienda) devuelve null → 404. Como en el listado,
   * la visibilidad depende de a quién está asignada, no de quién la creó.
   */
  async getMyRouteById(id: number) {
    const { store_id, user_id } = this.requireContext();
    const route = await this.prisma.dispatch_routes.findFirst({
      where: {
        id,
        store_id,
        driver_user_id: user_id,
        is_primary_driver_external: false,
      },
      include: {
        stops: {
          orderBy: { stop_sequence: 'asc' },
          include: CarrierDeliveryService.STOP_INCLUDE,
        },
        vehicle: true,
      },
    });
    if (!route) {
      throw new NotFoundException(`Ruta #${id} no encontrada`);
    }
    return this.withCardTerminalDue(await this.withLiveTotals(route));
  }

  /** «A recaudar» sigue el saldo vivo: un abono tardío ya no se cobra (QUI-1376). */
  private async withLiveTotals<
    R extends Parameters<typeof withLiveRouteTotals>[1][number],
  >(route: R): Promise<R> {
    const [live] = await withLiveRouteTotals(this.prisma, [route]);
    return live;
  }

  /**
   * Proyecta «Por cobrar con datáfono» en cada parada. La orden que se lee para
   * calcularlo no viaja en la respuesta.
   */
  private withCardTerminalDue<
    S extends {
      dispatch_note?:
        | { grand_total?: unknown; order?: CardTerminalDueOrder | null }
        | null;
    },
    R extends { stops: S[] },
  >(route: R) {
    return {
      ...route,
      stops: route.stops.map((stop) => {
        const card_due_amount = resolveNoteCardTerminalDue(stop.dispatch_note);
        if (!stop.dispatch_note) return { ...stop, card_due_amount };
        const { order: _order, ...dispatch_note } = stop.dispatch_note;
        return { ...stop, dispatch_note, card_due_amount };
      }),
    };
  }

  // ── Helpers de ejecución (Fase B7) ────────────────────────────────────────

  /** Resolver MI ruta activa o lanzar CARRIER_NO_ACTIVE_ROUTE (404). */
  private async requireMyActiveRoute() {
    const route = await this.getMyActiveRoute();
    if (!route) {
      throw new VendixHttpException(ErrorCodes.CARRIER_NO_ACTIVE_ROUTE);
    }
    return route;
  }

  /** Validar que la parada pertenece a MI ruta (aislamiento por construcción). */
  private assertStopBelongsToRoute(
    route: { stops: Array<{ id: number }> },
    stopId: number,
  ): void {
    if (!route.stops.some((s) => s.id === stopId)) {
      throw new ForbiddenException(
        `La parada #${stopId} no pertenece a tu ruta activa`,
      );
    }
  }

  /**
   * Tras liberar una parada, si su orden estaba publicada en el pool
   * (`dispatch_pool_at != null`), suelta el claim CONSERVANDO
   * `dispatch_pool_at` (reaparece en el pool) y re-emite
   * `order.awaiting_carrier`. Best-effort: un fallo aquí NO revierte la
   * liberación ya efectuada por el motor.
   */
  private async reexposeReleasedPoolOrder(
    route_id: number,
    stopId: number,
    store_id: number,
  ): Promise<void> {
    try {
      const stop = await this.prisma.dispatch_route_stops.findFirst({
        where: { id: stopId, route_id },
        select: { dispatch_note: { select: { order_id: true } } },
      });
      const order_id = stop?.dispatch_note?.order_id ?? null;
      if (!order_id) return;

      // Sólo reexponer si la orden vino del pool de repartidores.
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { dispatch_pool_at: true },
      });
      if (!order?.dispatch_pool_at) return;

      await this.prisma.orders.updateMany({
        where: { id: order_id, store_id },
        data: { claimed_by_carrier_user_id: null },
      });

      // Re-notificar a los carriers (mismo shape que B5).
      this.eventEmitter.emit('order.awaiting_carrier', { order_id, store_id });
    } catch (e) {
      this.logger.error(
        `[carrier.releaseStop] no se pudo reexponer la orden de la parada #${stopId} al pool: ${String(
          e,
        )}`,
      );
    }
  }

  // ── Tarifa configurable + payout (Fase B8) ────────────────────────────────

  /**
   * Resolver la tarifa del repartidor por cascada:
   *   1. `user_settings.config.carrier_tariff` (por user_id — user_settings NO
   *      es store-scoped).
   *   2. `store_settings.settings.carrier.default_tariff` (por store_id).
   *   3. `{ mode:'per_stop', amount:'0', currency:'COP' }`.
   * `amount` ausente/malformado se trata como '0' (nunca lanza). Dinero SIEMPRE
   * string, nunca float.
   */
  private async resolveTariff(
    user_id: number,
    store_id: number,
  ): Promise<CarrierTariff> {
    const fromUser = await this.readUserTariff(user_id);
    if (fromUser) return fromUser;
    const fromStore = await this.readStoreTariff(store_id);
    if (fromStore) return fromStore;
    return { mode: 'per_stop', amount: '0', currency: 'COP' };
  }

  /** Lee `user_settings.config.carrier_tariff` por user_id (no store-scoped). */
  private async readUserTariff(user_id: number): Promise<CarrierTariff | null> {
    try {
      const row = await this.prisma.user_settings.findFirst({
        where: { user_id },
        select: { config: true },
      });
      const config = this.asObject(row?.config);
      return this.parseTariff(config['carrier_tariff']);
    } catch {
      return null;
    }
  }

  /** Lee `store_settings.settings.carrier.default_tariff` por store_id. */
  private async readStoreTariff(store_id: number): Promise<CarrierTariff | null> {
    try {
      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });
      const settings = this.asObject(row?.settings);
      const carrier = this.asObject(settings['carrier']);
      return this.parseTariff(carrier['default_tariff']);
    } catch {
      return null;
    }
  }

  /**
   * Parse un blob JSON como CarrierTariff. Devuelve null cuando NO hay un `mode`
   * válido (⇒ el nivel de la cascada se considera "ausente"). Un `mode` válido
   * con `amount` ausente/malformado produce una tarifa con `amount:'0'`.
   */
  private parseTariff(raw: unknown): CarrierTariff | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const mode =
      obj.mode === 'per_route'
        ? 'per_route'
        : obj.mode === 'per_stop'
          ? 'per_stop'
          : null;
    if (!mode) return null;
    const currency =
      typeof obj.currency === 'string' && obj.currency.trim().length > 0
        ? obj.currency
        : 'COP';
    return { mode, amount: this.normalizeAmount(obj.amount), currency };
  }

  /** Dinero como string; ausente/malformado ⇒ '0'. Nunca lanza, nunca float. */
  private normalizeAmount(value: unknown): string {
    if (value === null || value === undefined) return '0';
    if (typeof value === 'string') {
      const t = value.trim();
      if (t.length === 0 || Number.isNaN(Number(t))) return '0';
      return t;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? String(value) : '0';
    }
    return '0';
  }

  /** Multiplica dinero (string) por un contador entero vía Decimal (no float). */
  private multiplyMoney(amount: string, count: number): string {
    try {
      return new Prisma.Decimal(amount).mul(count).toString();
    } catch {
      return '0';
    }
  }

  /** Coacciona un JsonValue a objeto plano ({} si no es objeto). */
  private asObject(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return {};
  }

  // ── Pool ────────────────────────────────────────────────────────────────

  /**
   * `GET /store/carrier/pool` — orders published by the admin and not yet
   * claimed. `orders` is auto-scoped; la pertenencia al pool la define el
   * contrato único {@link poolMembershipWhere} (publicada + sin reclamar + en un
   * estado todavía entregable).
   *
   * El filtro `dispatch_fulfillment != 'full'` que vivía aquí fue RETIRADO: el
   * flujo crea la remisión al publicar, así que ese rollup queda en `'full'`
   * para toda orden pooleada sana y el predicado escondía exactamente los
   * registros que debía mostrar (ver `carrier-pool.contract.ts`).
   */
  async listPool(query: PoolQueryDto): Promise<{
    data: PoolItem[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const where: Prisma.ordersWhereInput = {
      ...poolMembershipWhere(),
      ...(search && {
        OR: [
          {
            order_number: { contains: search, mode: 'insensitive' as any },
          },
          {
            users: {
              first_name: { contains: search, mode: 'insensitive' as any },
            },
          },
          {
            users: {
              last_name: { contains: search, mode: 'insensitive' as any },
            },
          },
        ],
      }),
    };

    const [rows, total] = await Promise.all([
      this.prisma.orders.findMany({
        where,
        skip,
        take: limit,
        // FIFO: la orden que lleva más tiempo en el pool aparece primero.
        orderBy: { dispatch_pool_at: 'asc' },
        select: {
          id: true,
          order_number: true,
          delivery_type: true,
          ...CARD_TERMINAL_DUE_ORDER_SELECT,
          dispatch_pool_at: true,
          shipping_address_snapshot: true,
          users: { select: { first_name: true, last_name: true } },
          addresses_orders_shipping_address_idToaddresses: {
            select: {
              address_line1: true,
              address_line2: true,
              city: true,
              state_province: true,
            },
          },
        },
      }),
      this.prisma.orders.count({ where }),
    ]);

    const data: PoolItem[] = rows.map((o) => ({
      order_id: o.id,
      order_number: o.order_number,
      customer_name: this.buildCustomerName(o.users),
      // Lo que el repartidor cobra al entregar (COD). Prepago → '0'.
      total_to_collect: o.remaining_balance.toString(),
      // Datáfono pendiente: saldo 0, pero la orden aún no está pagada.
      card_due_amount: String(resolveCardTerminalDue(o)),
      address: this.buildAddressLine(
        o.shipping_address_snapshot,
        o.addresses_orders_shipping_address_idToaddresses,
      ),
      pooled_at: o.dispatch_pool_at ? o.dispatch_pool_at.toISOString() : '',
      delivery_type: o.delivery_type,
    }));

    return { data, total, page, limit };
  }

  // ── Claim (atómico primero-gana + saga con compensación) ─────────────────

  /**
   * `POST /store/carrier/pool/:orderId/claim`
   *
   * Saga:
   *  1. Claim atómico: `updateMany` con guard `claimed_by_carrier_user_id IS
   *     NULL` — ÚNICO punto de verdad de la carrera (affected=1 gana, resto
   *     409 CARRIER_CLAIM_TAKEN).
   *  2. Resolver mi ruta activa (tomar-en-recorrido) o crear una nueva ruta
   *     carrier `draft` (índice único parcial impide 2 rutas carrier activas).
   *  3. Reuso: `createFromOrder` crea la remisión + la parada en mi ruta.
   *  4. Si (3) lanza → compensar: soltar el claim y anular la ruta si quedó
   *     vacía (status='voided' → terminal, FUERA del índice parcial, libera el
   *     slot). Re-lanzar el error de dominio.
   */
  async claim(order_id: number): Promise<{
    route_id: number;
    stop_id: number;
    order_id: number;
    unprinted_ticket_orders?: string[];
  }> {
    const { store_id, user_id } = this.requireContext();

    // STEP 1 — Claim atómico primero-gana. MISMO predicado que `listPool` (vía
    // el contrato compartido) + `store_id` explícito porque esto ESCRIBE.
    const claimed = await this.prisma.orders.updateMany({
      where: {
        ...poolMembershipWhere(),
        id: order_id,
        store_id,
      },
      data: { claimed_by_carrier_user_id: user_id },
    });
    if (claimed.count === 0) {
      throw new VendixHttpException(ErrorCodes.CARRIER_CLAIM_TAKEN, undefined, {
        order_id,
      });
    }

    // La orden salió del pool → notificar a los streams SSE de repartidores
    // para que la retiren de su lista en vivo (mismo shape que la limpieza).
    this.eventEmitter.emit('carrier.pool.changed', { store_id });

    // STEP 2 — Resolver ruta: existente (tomar-en-recorrido) o crear nueva.
    let route_id: number;
    let routeCreatedNow = false;
    const existing = await this.getMyActiveRoute();
    if (existing) {
      route_id = existing.id;
    } else {
      try {
        route_id = await this.createCarrierRoute(store_id, user_id);
        routeCreatedNow = true;
      } catch (err) {
        // Doble-claim concurrente del MISMO repartidor sin ruta previa: el
        // índice único parcial (dispatch_routes_active_carrier_driver_idx)
        // rechazó la 2ª ruta. Re-resolver: la ruta hermana ya existe → usarla.
        if (this.isActiveCarrierRouteConflict(err)) {
          const retry = await this.getMyActiveRoute();
          if (retry) {
            route_id = retry.id;
          } else {
            await this.releaseClaim(order_id, store_id);
            throw err;
          }
        } else {
          await this.releaseClaim(order_id, store_id);
          throw err;
        }
      }
    }

    // STEP 3 — Adjuntar remisión a mi ruta.
    //
    // Con el nuevo flujo de despacho, la orden pooleada YA trae sus remisiones
    // (creadas o confirmadas al enviarla al pool en sendToDispatchPool). En ese
    // caso las ADJUNTAMOS a mi ruta con addStops en vez de crear otra. Solo las
    // que siguen en la tienda: una entregada o en otra ruta no se puede llevar.
    // Si no hay ninguna (orden pooleada por un flujo antiguo) se remite lo
    // pendiente; si tampoco queda nada, el rechazo lo dice.
    let dispatchNoteId: number;
    // Las que ya venían confirmadas imprimieron su tiquete en la tienda.
    let confirmedNow: Array<{ id: number; order_id: number }>;
    try {
      const existingNotes = await this.prisma.dispatch_notes.findMany({
        where: {
          order_id,
          direction: 'outbound',
          status: { in: ['draft', 'confirmed'] },
          dispatch_route_stops: { none: activeStopWhere() },
          ...NOT_ANNEXED_REPLACEMENT_WHERE,
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      if (existingNotes.length > 0) {
        const added = await this.dispatchRoutesService.addStops(route_id, {
          stops: existingNotes.map((note) => ({ dispatch_note_id: note.id })),
        });
        confirmedNow = added.confirmed_dispatch_notes;
        dispatchNoteId = existingNotes[0].id;
      } else {
        const dto: CreateFromOrderDto = {
          target_status: 'confirmed',
          // Sin líneas = todo lo pendiente que no esté cancelado.
          items: [],
          route_assignment: { mode: 'existing', route_id },
        };
        const note = await this.dispatchNotesService.createFromOrder(
          order_id,
          dto,
          { awaiting_carrier: true },
        );
        dispatchNoteId = note.id;
        confirmedNow = [{ id: note.id, order_id }];
      }
    } catch (err) {
      // STEP 4 — Compensación.
      await this.releaseClaim(order_id, store_id);
      if (routeCreatedNow) {
        await this.voidRouteIfEmpty(route_id, store_id);
      }
      throw err;
    }

    // STEP 5 — Resolver la parada creada (el índice único parcial de paradas
    // activas garantiza una única parada activa por remisión).
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { dispatch_note_id: dispatchNoteId, route_id },
      orderBy: { id: 'desc' },
      select: { id: true },
    });

    return {
      route_id,
      stop_id: stop?.id ?? 0,
      order_id,
      ...(await this.printDispatchTickets(confirmedNow)),
    };
  }

  // ── Helpers privados ─────────────────────────────────────────────────────

  /**
   * Create a brand-new carrier route (`is_carrier_route=true`, `draft`) owned by
   * the caller. Retries on route_number collision; lets the active-carrier-driver
   * partial-unique conflict propagate (handled by the caller's saga).
   *
   * `dispatch_routes` is NOT auto-scoped → `store_id` is set explicitly.
   */
  private async createCarrierRoute(
    store_id: number,
    user_id: number,
  ): Promise<number> {
    let attempts = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        const route_number =
          await this.routeNumberGenerator.generateNextNumber(store_id);
        const route = await this.prisma.dispatch_routes.create({
          data: {
            store_id,
            route_number,
            status: 'draft',
            is_carrier_route: true,
            driver_user_id: user_id,
            planned_date: new Date(),
            currency: 'COP',
            created_by_user_id: user_id,
            updated_at: new Date(),
          },
          select: { id: true },
        });
        return route.id;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          this.p2002TargetIncludes(error, 'route_number')
        ) {
          if (++attempts < 3) continue;
        }
        // Incluye el conflicto del índice único parcial de ruta carrier activa.
        throw error;
      }
    }
  }

  /** Compensación: soltar el claim (no debe lanzar — swallow + log). */
  private async releaseClaim(order_id: number, store_id: number): Promise<void> {
    try {
      await this.prisma.orders.updateMany({
        where: { id: order_id, store_id },
        data: { claimed_by_carrier_user_id: null },
      });
    } catch (e) {
      this.logger.error(
        `[carrier.claim] compensation failed to release claim on order #${order_id}: ${String(
          e,
        )}`,
      );
    }
  }

  /**
   * Compensación: anular la ruta si quedó vacía (0 paradas). 'voided' es
   * terminal y queda FUERA del índice único parcial → libera el slot del
   * conductor. NO se borra la fila. No debe lanzar.
   */
  private async voidRouteIfEmpty(
    route_id: number,
    store_id: number,
  ): Promise<void> {
    try {
      const stopCount = await this.prisma.dispatch_route_stops.count({
        where: { route_id },
      });
      if (stopCount === 0) {
        await this.prisma.dispatch_routes.updateMany({
          where: { id: route_id, store_id },
          data: {
            status: 'voided',
            voided_at: new Date(),
            void_reason: 'Carrier claim rollback (empty route)',
            updated_at: new Date(),
          },
        });
      }
    } catch (e) {
      this.logger.error(
        `[carrier.claim] compensation failed to void empty route #${route_id}: ${String(
          e,
        )}`,
      );
    }
  }

  /** True when the P2002 comes from the active-carrier-driver partial unique index. */
  private isActiveCarrierRouteConflict(err: unknown): boolean {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const target = err.meta?.target;
      const asText = Array.isArray(target)
        ? target.join(',')
        : String(target ?? '');
      return (
        asText.includes('active_carrier') || asText.includes('driver_user_id')
      );
    }
    return false;
  }

  private p2002TargetIncludes(
    err: Prisma.PrismaClientKnownRequestError,
    needle: string,
  ): boolean {
    const target = err.meta?.target;
    if (Array.isArray(target)) return target.includes(needle);
    return String(target ?? '').includes(needle);
  }

  private buildCustomerName(
    user: { first_name: string | null; last_name: string | null } | null,
  ): string | null {
    if (!user) return null;
    const name = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
    return name.length > 0 ? name : null;
  }

  /**
   * Build a human-readable address line from the order's shipping snapshot JSON
   * (preferred, immutable at order time) with a fallback to the live relation.
   */
  private buildAddressLine(
    snapshot: Prisma.JsonValue | null | undefined,
    relation:
      | {
          address_line1: string | null;
          address_line2: string | null;
          city: string | null;
          state_province: string | null;
        }
      | null,
  ): string | null {
    const fromSnapshot = this.addressFromSnapshot(snapshot);
    if (fromSnapshot) return fromSnapshot;
    if (relation) {
      const parts = [
        relation.address_line1,
        relation.address_line2,
        relation.city,
        relation.state_province,
      ].filter((p): p is string => !!p && p.trim().length > 0);
      if (parts.length > 0) return parts.join(', ');
    }
    return null;
  }

  private addressFromSnapshot(
    snapshot: Prisma.JsonValue | null | undefined,
  ): string | null {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return null;
    }
    const obj = snapshot as Record<string, unknown>;
    const pick = (key: string): string | null => {
      const v = obj[key];
      return typeof v === 'string' && v.trim().length > 0 ? v : null;
    };
    const parts = [
      pick('address_line1'),
      pick('address_line2'),
      pick('city'),
      pick('state_province'),
    ].filter((p): p is string => p !== null);
    return parts.length > 0 ? parts.join(', ') : null;
  }
}
