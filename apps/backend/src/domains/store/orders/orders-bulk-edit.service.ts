import { Injectable, Logger } from '@nestjs/common';
import { order_state_enum, Prisma, user_state_enum } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { OrderLeaseService } from '@common/locks/order-lease.service';
import { carrierRoleWhere } from '@common/utils/role-scope.util';
import {
  formatStoreDate,
  formatStoreTime,
  localDateString,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
import {
  NOTE_EXCESS_CODE,
  NOTE_LOAD_SELECT,
  compareNotesWithOrder,
  openRouteStopWhere,
  pendingUnits,
} from '../dispatch-notes/utils/pending-order-lines.util';
import { withReturnedUnits } from '../inventory/shared/helpers/partially-dispatched-lines.helper';
import { DispatchRoutesService } from '../dispatch-routes/dispatch-routes.service';
import { effectiveDriverUserId } from '../dispatch-routes/utils/carrier-route-guard';
import { normalizeKitchenMode } from '../kitchen-fire/kitchen-mode.util';
import { FulfillmentAvailabilityService } from '../scheduled-orders/fulfillment-availability.service';
import { ScheduledOrdersService } from '../scheduled-orders/scheduled-orders.service';
import {
  ORDER_CREATOR_SELECT,
  ORDER_PERSON_SELECT,
  orderSeller,
  personName,
} from '../sellers/order-people.util';
import { readSellerCodePolicy } from '../sellers/pos-seller.util';
import {
  findActiveSellerById,
  STAFF_USER_WHERE,
} from '../sellers/seller-code.util';
import { SettingsService } from '../settings/settings.service';
import {
  BulkEditOrdersDto,
  BulkOrderDocumentsDto,
  BulkOrderDocumentsResultDto,
  BulkOrderOptionsDto,
} from './dto/bulk-edit-orders.dto';
import {
  BulkOrderPreviewItemDto,
  BulkOrderResultItemDto,
  BulkOrdersPreviewResultDto,
  BulkOrdersResultDto,
} from './dto/bulk-orders.dto';
import { OrderHistoryService } from './order-history/order-history.service';
import { DISPATCH_BATCH_SIZE, OrdersBulkService } from './orders-bulk.service';
import { OrdersService } from './orders.service';
import {
  appendInternalNote,
  hasInternalNote,
  visibleInternalNote,
} from './utils/internal-note.util';
import { ORDER_STATE_LABELS } from './utils/order-labels.util';

/** Rutas que se ofrecen en el filtro: las más recientes. */
const MAX_ROUTE_OPTIONS = 200;
const RESCHEDULABLE = ['scheduled', 'in_production', 'ready'];
const CLOSED_STATES: order_state_enum[] = [
  'delivered',
  'finished',
  'cancelled',
  'refunded',
];
/** Entregas que no lleva un mensajero. */
const NO_CARRIER_DELIVERY: Record<string, string> = {
  pickup: 'El cliente la recoge en la tienda: no lleva mensajero',
  dine_in: 'Se consume en el local: no lleva mensajero',
  direct_delivery: 'Se entregó en el mostrador: no lleva mensajero',
};

interface OrderRef {
  id: number;
  order_number: string;
  state: order_state_enum;
}

// El cliente por tienda devuelve filas sin tipo; estos son los que se leen.
const SELLER_SELECT = {
  id: true,
  order_number: true,
  state: true,
  store_id: true,
  users_orders_seller: { select: ORDER_PERSON_SELECT },
  users_orders_created_by: { select: ORDER_CREATOR_SELECT },
} satisfies Prisma.ordersSelect;
type SellerOrder = Prisma.ordersGetPayload<{ select: typeof SELLER_SELECT }>;

const NOTE_SELECT = {
  id: true,
  order_number: true,
  state: true,
  internal_notes: true,
} satisfies Prisma.ordersSelect;
type NoteOrder = Prisma.ordersGetPayload<{ select: typeof NOTE_SELECT }>;

const SCHEDULE_SELECT = {
  id: true,
  order_number: true,
  state: true,
  fulfillment_schedule: {
    select: { status: true, scheduled_start: true, scheduled_end: true },
  },
} satisfies Prisma.ordersSelect;
type ScheduleOrder = Prisma.ordersGetPayload<{
  select: typeof SCHEDULE_SELECT;
}>;

const carrierSelect = (store_id: number) =>
  ({
    id: true,
    order_number: true,
    state: true,
    delivery_type: true,
    order_items: {
      select: {
        id: true,
        quantity: true,
        refunded_qty: true,
        cancelled_at: true,
        product_id: true,
        product_variant_id: true,
      },
    },
    dispatch_notes: {
      where: { store_id, status: { not: 'voided' } },
      select: {
        ...NOTE_LOAD_SELECT,
        dispatch_route_stops: {
          where: openRouteStopWhere(),
          select: {
            route: {
              select: {
                route_number: true,
                planned_date: true,
                driver_user_id: true,
                is_primary_driver_external: true,
                external_driver_name: true,
              },
            },
          },
        },
      },
    },
  }) satisfies Prisma.ordersSelect;
type CarrierOrder = Prisma.ordersGetPayload<{
  select: ReturnType<typeof carrierSelect>;
}>;

const sameSlot = (
  schedule: { scheduled_start: Date; scheduled_end: Date },
  start: Date,
  end: Date,
): boolean =>
  schedule.scheduled_start.getTime() === start.getTime() &&
  schedule.scheduled_end.getTime() === end.getTime();

type Verdict = Pick<BulkOrderPreviewItemDto, 'status' | 'code' | 'message'>;

interface CarrierPlan {
  items: BulkOrderPreviewItemDto[];
  /** Remisiones sin ruta que la orden ya tiene, por orden. */
  freeNotes: Map<number, number[]>;
  /** Avisos por orden: unidades sin remisión o de más en una que ya va en ruta. */
  notices: Map<number, string[]>;
}

/**
 * QUI-1412 — acciones de la edición masiva que cambian un dato de la orden:
 * vendedor, mensajero, fecha programada y nota interna.
 *
 * Cada acción tiene un solo clasificador que usan la vista previa y el
 * guardado, así que lo prometido es lo que pasa. Repetir la acción no duplica
 * nada: la orden que ya quedó como se pide sale «sin cambio». La escritura la
 * hacen los mismos servicios que el cambio de una en una.
 */
@Injectable()
export class OrdersBulkEditService {
  private readonly logger = new Logger(OrdersBulkEditService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly ordersService: OrdersService,
    private readonly ordersBulkService: OrdersBulkService,
    private readonly dispatchNotesService: DispatchNotesService,
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly scheduledOrders: ScheduledOrdersService,
    private readonly availability: FulfillmentAvailabilityService,
    private readonly settingsService: SettingsService,
    private readonly orderHistory: OrderHistoryService,
    private readonly lease: OrderLeaseService,
  ) {}

  async preview(dto: BulkEditOrdersDto): Promise<BulkOrdersPreviewResultDto> {
    const items = await this.classify({ ...dto, ids: [...new Set(dto.ids)] });
    const count = (status: BulkOrderPreviewItemDto['status']) =>
      items.filter((item) => item.status === status).length;
    return {
      total: items.length,
      ok: count('ok'),
      warnings: count('warning'),
      skipped: count('skipped'),
      errors: count('error'),
      items,
    };
  }

  async apply(input: BulkEditOrdersDto): Promise<BulkOrdersResultDto> {
    const dto = { ...input, ids: [...new Set(input.ids)] };
    const results =
      dto.action === 'carrier'
        ? await this.applyCarrier(dto)
        : await this.applyOneByOne(dto);
    const failed = results.filter((row) => row.status === 'error').length;
    return {
      total: results.length,
      successful: results.length - failed,
      failed,
      results,
    };
  }

  // ─── Listas para los filtros y las acciones ─────────────────────────

  async options(): Promise<BulkOrderOptionsDto> {
    const store_id = this.storeId();
    const canReadCustomers = this.can('store:customers:read');
    const byName = { orderBy: { name: 'asc' as const } };
    const person = {
      user: { select: { ...ORDER_PERSON_SELECT, state: true } },
    };
    const [
      methods,
      staff,
      carriers,
      tables,
      categories,
      routes,
      shipping_zones,
      customer_segments,
      customer_tags,
      settings,
      can_schedule,
    ] = await Promise.all([
      this.ordersService.listPaymentMethods(),
      this.prisma.store_users.findMany({
        where: { store_id, user: STAFF_USER_WHERE },
        select: person,
        orderBy: [{ user: { first_name: 'asc' } }, { user_id: 'asc' }],
      }),
      this.prisma.store_users.findMany({
        where: this.carrierWhere(store_id),
        select: person,
        orderBy: [{ user: { first_name: 'asc' } }, { user_id: 'asc' }],
      }),
      this.prisma.tables.findMany({
        select: { id: true, name: true, zone: true },
        ...byName,
      }),
      this.prisma.categories.findMany({
        where: { store_id },
        select: { id: true, name: true },
        ...byName,
      }),
      this.prisma.dispatch_routes.findMany({
        where: { store_id, status: { not: 'voided' } },
        select: { id: true, route_number: true, route_code: true },
        orderBy: { id: 'desc' },
        take: MAX_ROUTE_OPTIONS,
      }),
      this.prisma.shipping_zones.findMany({
        where: { store_id },
        select: { id: true, name: true, display_name: true },
        ...byName,
      }),
      canReadCustomers
        ? this.prisma.crm_segments.findMany({
            select: { id: true, name: true },
            ...byName,
          })
        : [],
      canReadCustomers
        ? this.prisma.crm_tags.findMany({
            select: { id: true, name: true },
            ...byName,
          })
        : [],
      this.settingsService.getSettings(),
      this.availability.getEnabledConfig(store_id).then(
        () => true,
        () => false,
      ),
    ]);
    const named = (
      user: Parameters<typeof personName>[0] & { id: number },
    ) => ({
      id: user.id,
      name: personName(user) || `Usuario #${user.id}`,
    });
    return {
      payment_methods: methods.map((method) => ({
        id: method.id,
        name:
          method.display_name ||
          method.system_payment_method?.display_name ||
          `Método #${method.id}`,
      })),
      staff: staff.map(({ user }) => ({
        ...named(user),
        active: user.state === user_state_enum.active,
      })),
      carriers: carriers.map(({ user }) => named(user)),
      tables: tables.map(({ id, name }) => ({ id, name })),
      table_zones: [
        ...new Set<string>(
          tables.flatMap(
            (table: { zone: string | null }) => table.zone?.trim() || [],
          ),
        ),
      ].sort((a, b) => a.localeCompare(b, 'es')),
      categories,
      routes: routes.map((route) => ({
        id: route.id,
        name: route.route_code
          ? `${route.route_number} (${route.route_code})`
          : route.route_number,
      })),
      shipping_zones: shipping_zones.map((zone) => ({
        id: zone.id,
        name: zone.display_name || zone.name,
      })),
      customer_segments,
      customer_tags,
      can_set_seller: readSellerCodePolicy(settings).enabled,
      can_schedule,
    };
  }

  // ─── Otros documentos ───────────────────────────────────────────────

  /**
   * Documentos que ya existen para estas órdenes. No crea ninguno: la orden que
   * no lo tiene sale en `skipped` con el motivo.
   */
  async documents(
    dto: BulkOrderDocumentsDto,
  ): Promise<BulkOrderDocumentsResultDto> {
    const ids = [...new Set(dto.ids)];
    const orders: Array<OrderRef & { delivery_type: string | null }> =
      await this.prisma.orders.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          order_number: true,
          state: true,
          delivery_type: true,
        },
      });
    const byId = new Map(orders.map((order) => [order.id, order] as const));
    const documents: BulkOrderDocumentsResultDto['documents'] = [];
    let missing = '';

    if (dto.document === 'dispatch_note') {
      missing = 'No tiene una remisión confirmada';
      const notes = await this.prisma.dispatch_notes.findMany({
        where: {
          order_id: { in: orders.map((order) => order.id) },
          status: { notIn: ['draft', 'voided'] },
        },
        select: {
          id: true,
          order_id: true,
          dispatch_number: true,
          status: true,
        },
        orderBy: { id: 'asc' },
      });
      for (const note of notes) {
        if (note.order_id === null) continue;
        documents.push({
          id: note.id,
          order_id: note.order_id,
          number: note.dispatch_number,
          status: note.status,
        });
      }
    } else if (dto.document === 'kitchen_ticket') {
      missing = 'No tiene comandas de cocina';
      const tickets = await this.prisma.kitchen_tickets.findMany({
        where: {
          order_id: { in: orders.map((order) => order.id) },
          status: { not: 'cancelled' },
        },
        select: {
          id: true,
          order_id: true,
          daily_number: true,
          status: true,
          items: { select: { is_delivery_only: true } },
        },
        orderBy: { id: 'asc' },
      });
      // QUI-1518 — en híbrida, un ticket que solo tiene «Por entregar» es de la
      // pantalla. Sin renglones es la hoja de lo elegido para el papel.
      const settings = await this.settingsService.getSettings();
      const isHybrid =
        normalizeKitchenMode(settings?.restaurant?.kitchen_mode) === 'hybrid';
      const sheets = tickets.filter(
        (ticket) =>
          !isHybrid ||
          ticket.items.length === 0 ||
          ticket.items.some((item) => !item.is_delivery_only),
      );
      documents.push(
        ...sheets.map((ticket) => ({
          id: ticket.id,
          order_id: ticket.order_id,
          number: `#${ticket.daily_number ?? ticket.id}`,
          status: ticket.status,
        })),
      );
    } else {
      missing = 'Cancelada o entregada en el mostrador: no lleva despacho';
      for (const order of orders) {
        if (
          order.delivery_type === 'direct_delivery' ||
          order.state === 'cancelled' ||
          order.state === 'refunded'
        ) {
          continue;
        }
        documents.push({
          id: order.id,
          order_id: order.id,
          number: order.order_number,
          status: order.state,
        });
      }
    }

    const position = new Map(ids.map((id, index) => [id, index]));
    documents.sort(
      (a, b) =>
        (position.get(a.order_id) ?? 0) - (position.get(b.order_id) ?? 0) ||
        a.id - b.id,
    );
    const withDocument = new Set(documents.map((doc) => doc.order_id));
    return {
      documents,
      skipped: ids
        .filter((id) => !withDocument.has(id))
        .map((id) => ({
          id,
          order_number: byId.get(id)?.order_number ?? `#${id}`,
          message: byId.has(id)
            ? missing
            : 'La orden no existe o no pertenece a esta tienda',
        })),
    };
  }

  // ─── Clasificación (vista previa y guardado) ────────────────────────

  private async classify(
    dto: BulkEditOrdersDto,
  ): Promise<BulkOrderPreviewItemDto[]> {
    switch (dto.action) {
      case 'seller':
        return this.classifySeller(dto.ids, dto.seller_user_id!);
      case 'carrier':
        return (await this.planCarrier(dto)).items;
      case 'schedule':
        return this.classifySchedule(dto);
      case 'note':
        return this.classifyNote(dto.ids, dto.note!);
    }
  }

  private toItems<T extends OrderRef>(
    ids: number[],
    orders: T[],
    verdict: (order: T) => Verdict,
  ): BulkOrderPreviewItemDto[] {
    const byId = new Map(orders.map((order) => [order.id, order] as const));
    return ids.map((id) => {
      const order = byId.get(id);
      return order
        ? {
            id,
            order_number: order.order_number,
            current_state: order.state,
            ...verdict(order),
          }
        : {
            id,
            order_number: `#${id}`,
            current_state: 'desconocido',
            status: 'error' as const,
            code: 'ORD_BULK_NOT_FOUND',
            message: 'La orden no existe o no pertenece a esta tienda',
          };
    });
  }

  private async classifySeller(
    ids: number[],
    sellerId: number,
  ): Promise<BulkOrderPreviewItemDto[]> {
    const store_id = this.storeId();
    const policy = readSellerCodePolicy(
      await this.settingsService.getSettings(),
    );
    if (!policy.enabled) {
      throw new VendixHttpException(ErrorCodes.SELLER_FEATURE_OFF_001);
    }
    const next = await findActiveSellerById(this.prisma, store_id, sellerId);
    const orders: SellerOrder[] = await this.prisma.orders.findMany({
      where: { id: { in: ids } },
      select: SELLER_SELECT,
    });
    return this.toItems(ids, orders, (order) => {
      const current = orderSeller(order);
      if (current?.user_id === next.id) {
        return {
          status: 'skipped',
          message: `Ya la vendió ${personName(next)}`,
        };
      }
      return {
        status: 'ok',
        message: `Vendedor: ${current?.name || 'Sin vendedor'} → ${personName(next)}`,
      };
    });
  }

  private async classifyNote(
    ids: number[],
    note: string,
  ): Promise<BulkOrderPreviewItemDto[]> {
    const orders: NoteOrder[] = await this.prisma.orders.findMany({
      where: { id: { in: ids } },
      select: NOTE_SELECT,
    });
    return this.toItems(ids, orders, (order) =>
      hasInternalNote(order.internal_notes, note)
        ? { status: 'skipped', message: 'Ya tiene esta nota' }
        : {
            status: 'ok',
            message: visibleInternalNote(order.internal_notes)
              ? 'Se agrega debajo de la nota que ya tiene'
              : 'Se agrega la nota',
          },
    );
  }

  private async classifySchedule(
    dto: BulkEditOrdersDto,
  ): Promise<BulkOrderPreviewItemDto[]> {
    const store_id = this.storeId();
    const start = new Date(dto.start!);
    const end = new Date(dto.end!);
    const tz = await resolveStoreTimezone(this.prisma, store_id);
    const date = localDateString(start, tz);

    // Lo que impide la franja a TODAS (día cerrado, fuera de horario, poca
    // anticipación). El cupo se mira aparte: puede alcanzar para algunas.
    let blocked: Verdict | null = null;
    try {
      await this.availability.assertSlotAvailable(store_id, start, end);
    } catch (error) {
      const { code, message } = this.describe(error);
      if (code !== ErrorCodes.SCHED_SLOT_FULL.code) {
        blocked = { status: 'error', code, message };
      }
    }
    const [day] = blocked
      ? []
      : await this.availability.getAvailability(store_id, date, date);
    const slot = day?.slots.find((s) => s.start === start.toISOString());
    let slotRoom = slot ? slot.capacity - slot.taken : 0;
    let dayRoom =
      day?.day_capacity == null ? Infinity : day.day_capacity - day.day_taken;

    const orders: ScheduleOrder[] = await this.prisma.orders.findMany({
      where: { id: { in: dto.ids } },
      select: SCHEDULE_SELECT,
    });
    const when = (value: Date) =>
      `${formatStoreDate(value, tz)} ${formatStoreTime(value, tz)}`;

    return this.toItems(dto.ids, orders, (order) => {
      const schedule = order.fulfillment_schedule;
      if (!schedule) {
        return {
          status: 'error',
          code: 'ORD_BULK_NOT_SCHEDULED',
          message: 'No es un pedido programado: no tiene fecha que cambiar',
        };
      }
      if (
        !RESCHEDULABLE.includes(schedule.status) ||
        CLOSED_STATES.includes(order.state)
      ) {
        return {
          status: 'error',
          code: ErrorCodes.SCHED_INVALID_TRANSITION.code,
          message: 'Ya se entregó o se canceló: no se puede reprogramar',
        };
      }
      if (sameSlot(schedule, start, end)) {
        return { status: 'skipped', message: 'Ya está en esa fecha y hora' };
      }
      if (blocked) return blocked;
      const needsDay = localDateString(schedule.scheduled_start, tz) !== date;
      if (slotRoom <= 0 || (needsDay && dayRoom <= 0)) {
        return {
          status: 'error',
          code: ErrorCodes.SCHED_SLOT_FULL.code,
          message: 'No queda cupo en esa franja para esta orden',
        };
      }
      slotRoom--;
      if (needsDay) dayRoom--;
      return {
        status: 'ok',
        message: `Fecha: ${when(schedule.scheduled_start)} → ${when(start)}`,
      };
    });
  }

  /**
   * Una orden que ya va en una ruta con otro mensajero no se mueve desde aquí:
   * cambiarlo afectaría a las demás órdenes de esa ruta. La que ya tiene
   * remisión por una parte viaja con esa, y se avisa lo que falta. Si su
   * remisión suelta lleva algo que la orden ya no tiene, no se despacha.
   */
  private async planCarrier(
    dto: Pick<BulkEditOrdersDto, 'ids' | 'carrier_user_id' | 'planned_date'>,
  ): Promise<CarrierPlan> {
    const ids = dto.ids;
    const carrierId = dto.carrier_user_id!;
    const store_id = this.storeId();
    const carrier = await this.prisma.store_users.findFirst({
      where: { ...this.carrierWhere(store_id), user_id: carrierId },
      select: { user: { select: ORDER_PERSON_SELECT } },
    });
    if (!carrier) {
      throw new VendixHttpException(
        ErrorCodes.ORD_VALIDATE_001,
        'La persona elegida no es un mensajero activo de esta tienda',
      );
    }
    const name = personName(carrier.user);
    const orders: CarrierOrder[] = await this.prisma.orders.findMany({
      where: { id: { in: ids } },
      select: carrierSelect(store_id),
    });
    const tz = await resolveStoreTimezone(this.prisma, store_id);
    const plannedDay = formatStoreDate(new Date(dto.planned_date!), tz);
    const freeNotes = new Map<number, number[]>();
    const notices = new Map<number, string[]>();
    const loads = new Map<
      number,
      { looseExcess: string | null; routedExcess: string | null }
    >();
    /** Órdenes con una remisión por entregar: no se les crea otra. */
    const withNote = new Set<number>();
    for (const order of orders) {
      const open = order.dispatch_notes.filter(
        (note) => note.status === 'draft' || note.status === 'confirmed',
      );
      if (!open.length) continue;
      withNote.add(order.id);
      const free = open
        .filter((note) => note.dispatch_route_stops.length === 0)
        .map((note) => note.id);
      if (free.length) freeNotes.set(order.id, free);
      const load = compareNotesWithOrder(
        order.order_items,
        await withReturnedUnits(this.prisma, order.id, order.dispatch_notes),
      );
      loads.set(order.id, load);
      const units = pendingUnits(load.pending);
      const notice = [
        ...(load.routedExcess ? [load.routedExcess] : []),
        ...(units > 0
          ? [
              `${units === 1 ? 'Queda 1 unidad' : `Quedan ${units} unidades`} sin remisión: créala desde la orden para enviar lo que falta`,
            ]
          : []),
      ];
      if (notice.length) notices.set(order.id, notice);
    }

    // Las que aún no tienen remisión pasan por las mismas compuertas que
    // «Crear remisiones y asignar a ruta».
    const toCreate = orders
      .filter((order) => !withNote.has(order.id))
      .map((order) => order.id);
    const dispatchable = new Map(
      toCreate.length
        ? (
            await this.ordersBulkService.previewAssignRoute({
              ids: toCreate,
              route_id: 0,
            })
          ).items.map((item) => [item.id, item] as const)
        : [],
    );

    const canCreateNotes = this.hasNamed('store:dispatch_notes:create');
    const items = this.toItems(ids, orders, (order): Verdict => {
      const noCarrier = NO_CARRIER_DELIVERY[order.delivery_type];
      if (noCarrier) {
        return {
          status: 'error',
          code: 'ORD_BULK_NO_CARRIER_DELIVERY',
          message: noCarrier,
        };
      }
      if (CLOSED_STATES.includes(order.state)) {
        return {
          status: 'error',
          code: 'ORD_BULK_CLOSED',
          message: `Está en ${ORDER_STATE_LABELS[order.state] ?? order.state}: ya no se despacha`,
        };
      }
      const routes = order.dispatch_notes.flatMap((note) =>
        note.dispatch_route_stops.map((stop) => stop.route),
      );
      const other = routes.find(
        (route) => effectiveDriverUserId(route) !== carrierId,
      );
      const load = loads.get(order.id);
      if (other) {
        const assigned =
          effectiveDriverUserId(other) !== null || other.external_driver_name;
        return {
          status: 'error',
          code: 'ORD_BULK_ON_OTHER_ROUTE',
          message: `Ya va en la ruta ${other.route_number} ${
            assigned ? 'con otro mensajero' : 'sin mensajero'
          }: cámbialo desde esa ruta${load?.routedExcess ? `. ${load.routedExcess}` : ''}`,
        };
      }
      const excess = load?.looseExcess;
      if (excess) {
        return { status: 'error', code: NOTE_EXCESS_CODE, message: excess };
      }
      const notice = notices.get(order.id) ?? [];
      const withNotice = (message: string) => [message, ...notice].join('. ');
      if (freeNotes.has(order.id)) {
        return {
          status: notice.length ? 'warning' : 'ok',
          message: withNotice(
            `Su remisión entra a una ruta nueva de ${name}`,
          ),
        };
      }
      if (routes.length) {
        const otherDay = routes.find(
          (route) => formatStoreDate(route.planned_date, tz) !== plannedDay,
        );
        return {
          status: 'skipped',
          message: withNotice(
            otherDay
              ? `Ya la lleva ${name} en la ruta ${otherDay.route_number} del ${formatStoreDate(otherDay.planned_date, tz)}: el día se cambia desde esa ruta`
              : `Ya la lleva ${name}`,
          ),
        };
      }
      const gate = dispatchable.get(order.id);
      if (gate && gate.status !== 'ok') {
        return { status: gate.status, code: gate.code, message: gate.message };
      }
      if (!canCreateNotes) {
        return {
          status: 'error',
          code: ErrorCodes.AUTH_PERM_001.code,
          message:
            'No tiene remisión y tu usuario no tiene permiso para crearla',
        };
      }
      return {
        status: 'ok',
        message: `Se crea su remisión y entra a una ruta nueva de ${name}`,
      };
    });
    return { items, freeNotes, notices };
  }

  // ─── Guardado ───────────────────────────────────────────────────────

  private async applyOneByOne(
    dto: BulkEditOrdersDto,
  ): Promise<BulkOrderResultItemDto[]> {
    const results: BulkOrderResultItemDto[] = [];
    // Vendedor, franja o permiso inválidos fallan aquí, antes de tocar nada.
    const verdicts = await this.classify(dto);
    for (const item of verdicts) {
      if (item.status === 'error' || item.status === 'skipped') {
        results.push(this.settled(item));
        continue;
      }
      try {
        const message = await this.lease.withLease(item.id, () =>
          this.applyTo(item.id, dto),
        );
        results.push({ id: item.id, status: 'ok', message });
      } catch (error) {
        results.push(this.failure(item.id, error));
      }
    }
    return results;
  }

  private async applyTo(id: number, dto: BulkEditOrdersDto): Promise<string> {
    switch (dto.action) {
      case 'seller':
        await this.ordersService.changeSeller(id, dto.seller_user_id!);
        return 'Vendedor asignado';
      case 'schedule': {
        const schedule =
          await this.prisma.order_fulfillment_schedules.findFirst({
            where: { order_id: id },
            select: { id: true, scheduled_start: true, scheduled_end: true },
          });
        if (!schedule) {
          throw new VendixHttpException(ErrorCodes.SCHED_INVALID_TRANSITION);
        }
        // Otra pestaña pudo dejarla en esa franja después de clasificar: sin
        // esto quedarían dos registros y dos avisos del mismo cambio.
        if (sameSlot(schedule, new Date(dto.start!), new Date(dto.end!))) {
          return 'Ya está en esa fecha y hora';
        }
        await this.scheduledOrders.reschedule(schedule.id, {
          start: dto.start!,
          end: dto.end!,
        });
        return 'Fecha cambiada';
      }
      default:
        await this.appendNote(id, dto.note!);
        return 'Nota agregada';
    }
  }

  private async appendNote(id: number, note: string): Promise<void> {
    const store_id = this.storeId();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const [row] = await tx.$queryRaw<
        Array<{ internal_notes: string | null }>
      >`
        SELECT internal_notes FROM orders
        WHERE id = ${id} AND store_id = ${store_id} FOR UPDATE
      `;
      if (!row) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
      if (hasInternalNote(row.internal_notes, note)) return;
      const next = appendInternalNote(row.internal_notes, note);
      await tx.orders.updateMany({
        where: { id, store_id },
        data: { internal_notes: next, updated_at: new Date() },
      });
      await this.orderHistory.record(tx, {
        orderId: id,
        storeId: store_id,
        organizationId:
          RequestContextService.getContext()?.organization_id ?? null,
        type: 'order_updated',
        payload: {
          origin: 'order_update',
          changes: [
            {
              field: 'internal_notes',
              from: visibleInternalNote(row.internal_notes) || null,
              to: visibleInternalNote(next),
            },
          ],
        },
      });
    });
  }

  /**
   * Una sola ruta nueva para todo el lote. Si la ruta falla, las remisiones ya
   * creadas quedan sin ruta y repetir la acción las reutiliza: no se duplican.
   */
  private async applyCarrier(
    dto: BulkEditOrdersDto,
  ): Promise<BulkOrderResultItemDto[]> {
    const results: BulkOrderResultItemDto[] = [];
    const leases: Array<{ release(): Promise<void> }> = [];
    try {
      const ids: number[] = [];
      for (const id of dto.ids) {
        const handle = await this.lease.acquire(id);
        if (handle) {
          leases.push(handle);
          ids.push(id);
        } else {
          results.push(
            this.failure(
              id,
              new VendixHttpException(ErrorCodes.ORDERS_BULK_LOCKED_001),
            ),
          );
        }
      }
      if (!ids.length) return results;

      const { items, freeNotes, notices } = await this.planCarrier({
        ...dto,
        ids,
      });
      const notes: Array<{ order_id: number; note_id: number }> = [];
      const toCreate: number[] = [];
      /** Remisiones confirmadas aquí, por orden: la pantalla imprime su tiquete. */
      const confirmed = new Map<number, number[]>();
      const markConfirmed = (order_id: number, note_id: number) =>
        confirmed.set(order_id, [...(confirmed.get(order_id) ?? []), note_id]);
      for (const item of items) {
        if (item.status === 'error' || item.status === 'skipped') {
          results.push(this.settled(item));
          continue;
        }
        const free = freeNotes.get(item.id);
        if (free) {
          notes.push(
            ...free.map((note_id) => ({ order_id: item.id, note_id })),
          );
        } else {
          toCreate.push(item.id);
        }
      }
      for (let i = 0; i < toCreate.length; i += DISPATCH_BATCH_SIZE) {
        const group = toCreate.slice(i, i + DISPATCH_BATCH_SIZE);
        try {
          const batch = await this.dispatchNotesService.createFromOrdersBatch({
            orders: group,
            target_status: 'confirmed',
          } as Parameters<DispatchNotesService['createFromOrdersBatch']>[0], {
            // Van a una planilla: la orden pasa a enviada cuando la ruta salga.
            awaiting_carrier: true,
          });
          for (const row of batch.results) {
            if (row.status === 'created') {
              notes.push({
                order_id: row.order_id,
                note_id: row.dispatch_note_id,
              });
              markConfirmed(row.order_id, row.dispatch_note_id);
            } else {
              results.push({
                id: row.order_id,
                status: 'error',
                code:
                  row.status === 'failed'
                    ? row.error_code
                    : 'ORD_BULK_CREATE_NOTE_FAIL',
                message: row.status === 'failed' ? row.message : row.reason,
              });
            }
          }
        } catch (error) {
          results.push(...group.map((id) => this.failure(id, error)));
        }
      }
      if (!notes.length) return results;

      // Crear las remisiones del lote toma tiempo: un producto cancelado
      // mientras tanto tampoco sale a la ruta.
      const excess = await this.ordersBulkService.findLooseNoteExcess([
        ...new Set(notes.map((note) => note.order_id)),
      ]);
      for (const [id, message] of excess) {
        results.push({ id, status: 'error', code: NOTE_EXCESS_CODE, message });
      }
      const ready = notes.filter((note) => !excess.has(note.order_id));
      if (!ready.length) return results;

      const creation = await this.createCarrierRoute(dto, ready);
      const { route, orderIds } = creation;
      for (const [id, error] of creation.held) {
        results.push({
          ...this.failure(id, error),
          ...(confirmed.has(id) && { dispatch_note_ids: confirmed.get(id) }),
        });
      }
      if (!route) {
        if (!orderIds.length) return results;
        const { code, message } = this.describe(creation.error);
        results.push(
          ...orderIds.map((id) => ({
            id,
            status: 'error' as const,
            code,
            message: `Su remisión quedó lista, pero no se pudo crear la ruta: ${message}. Puedes repetir la acción.`,
            ...(confirmed.has(id) && { dispatch_note_ids: confirmed.get(id) }),
          })),
        );
        return results;
      }
      for (const note of route.confirmed_dispatch_notes ?? []) {
        markConfirmed(note.order_id, note.id);
      }
      results.push(
        ...orderIds.map((id) => {
          const warnings = notices.get(id);
          const dispatch_note_ids = confirmed.get(id);
          return {
            id,
            status: 'ok' as const,
            message: `Va en la ruta ${route.route_number}`,
            ...(warnings && { warnings }),
            ...(dispatch_note_ids && { dispatch_note_ids }),
          };
        }),
      );
      // Igual que al agregarlas a una ruta: dejan de ofrecerse a los demás
      // mensajeros. La ruta ya existe: un fallo aquí no la da por no creada.
      try {
        await this.prisma.orders.updateMany({
          where: { id: { in: orderIds }, dispatch_pool_at: { not: null } },
          data: { dispatch_pool_at: null, claimed_by_carrier_user_id: null },
        });
      } catch (error) {
        this.logger.error(
          `Edición masiva: la ruta se creó, pero sus órdenes siguen ofrecidas a los mensajeros: ${this.describe(error).message}`,
        );
      }
      return results;
    } finally {
      await Promise.all(leases.map((handle) => handle.release()));
    }
  }

  /**
   * Crea la ruta. Un borrador con un plato que la cocina no ha terminado no frena
   * a las demás: se aparta su orden y se intenta con el resto. Crear la ruta es
   * una sola transacción, así que el intento fallido no deja nada a medias.
   */
  private async createCarrierRoute(
    dto: BulkEditOrdersDto,
    notes: Array<{ order_id: number; note_id: number }>,
  ): Promise<{
    route?: Awaited<ReturnType<DispatchRoutesService['create']>>;
    error?: unknown;
    /** Órdenes que siguen en juego: van en la ruta o comparten el error. */
    orderIds: number[];
    held: Map<number, unknown>;
  }> {
    const held = new Map<number, unknown>();
    let rest = notes;
    while (rest.length) {
      const orderIds = [...new Set(rest.map((note) => note.order_id))];
      try {
        const route = await this.dispatchRoutesService.create({
          driver_user_id: dto.carrier_user_id,
          planned_date: dto.planned_date!,
          stops: rest.map((note, index) => ({
            dispatch_note_id: note.note_id,
            stop_sequence: index + 1,
          })),
        });
        return { route, orderIds, held };
      } catch (error) {
        const blocked = await this.ordersHeldByKitchen(error, orderIds);
        if (!blocked.length) return { error, orderIds, held };
        for (const id of blocked) held.set(id, error);
        rest = rest.filter((note) => !held.has(note.order_id));
      }
    }
    return { orderIds: [], held };
  }

  /** De qué órdenes son los platos por los que la cocina no deja despachar. */
  private async ordersHeldByKitchen(
    error: unknown,
    orderIds: number[],
  ): Promise<number[]> {
    if (
      !(error instanceof VendixHttpException) ||
      error.errorCode !== ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code
    ) {
      return [];
    }
    const { details } = error.getResponse() as {
      details?: { dishes?: Array<{ order_item_id?: number | null }> };
    };
    const itemIds = (details?.dishes ?? [])
      .map((dish) => dish.order_item_id)
      .filter((id): id is number => typeof id === 'number');
    if (!itemIds.length) return [];
    const rows = await this.prisma.order_items.findMany({
      where: { id: { in: itemIds }, order_id: { in: orderIds } },
      select: { order_id: true },
    });
    return [...new Set<number>(rows.map((row) => row.order_id))];
  }

  // ─── Internos ───────────────────────────────────────────────────────

  /** Fila que no se toca: la que ya estaba así cuenta como hecha. */
  private settled(item: BulkOrderPreviewItemDto): BulkOrderResultItemDto {
    return {
      id: item.id,
      status: item.status === 'error' ? 'error' : 'ok',
      ...(item.code && { code: item.code }),
      message: item.message,
    };
  }

  private failure(id: number, error: unknown): BulkOrderResultItemDto {
    const { code, message } = this.describe(error);
    this.logger.warn(
      `Edición masiva: orden ${id} sin cambio (${code}): ${message}`,
    );
    return { id, status: 'error', code, message };
  }

  private describe(error: unknown): { code: string; message: string } {
    return {
      code:
        error instanceof VendixHttpException
          ? error.errorCode
          : 'ORD_BULK_EDIT_FAIL',
      message:
        error instanceof Error && error.message
          ? error.message
          : 'No se pudo aplicar el cambio',
    };
  }

  private carrierWhere(store_id: number): Prisma.store_usersWhereInput {
    return {
      store_id,
      user: {
        state: user_state_enum.active,
        user_roles: { some: carrierRoleWhere(store_id) },
      },
    };
  }

  private can(permission: string): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      !!context?.permissions?.includes(permission)
    );
  }

  /** Por su nombre y sin excepción por dueño, igual que `PermissionsGuard`. */
  private hasNamed(permission: string): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin || !!context?.permissions?.includes(permission)
    );
  }

  private storeId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }
}
