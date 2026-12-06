import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { resolveStoreTimezone, localDateString } from '@common/utils/store-timezone.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PLAN_TAX_SELECT, planAmountWithTaxes } from './plan-tax.util';
import { BusinessHoursService } from '../business-hours/business-hours.service';
import {
  CreatePlanActivityDto,
  CreatePlanDepartureDto,
  PlanPaxTierDto,
  UpdatePlanActivityDto,
  UpdatePlanDepartureDto,
} from './dto/service-plan.dto';
import { assertPlanDurationKeepsActivities } from './service-plan-duration.util';
import { supplierContactLine } from './service-plan-tasks.util';
import { buildPublicItinerary, compareActivities, type PublicItineraryDay } from './service-plan-itinerary.util';
import {
  isGroupPackage,
  isMultiDayPlan,
  isPlanProduct,
  planDaysOf,
  planLineName,
  planShowsGroupSize,
  planReturnDate,
  planEndDate,
  resolvePlanPrice,
  isPlanSale,
  planUnitPriceOf,
  type PlanPaxTier,
  type PlanVariantFields,
  type PlanPriceMode,
} from './service-plan-pricing.util';

/** Campos del producto que la reserva de un plan necesita. */
export interface PlanBookingProduct {
  id: number;
  service_pricing_type: string | null;
  plan_duration_days: number | null;
  plan_departure_mode: 'fixed' | 'on_demand' | 'both' | null;
  plan_min_pax: number | null;
  plan_max_pax: number | null;
  /** Precio del plan: por paquete completo o por persona (`per_group` si falta). */
  plan_price_mode?: PlanPriceMode | null;
  /** Duración: decide si el paquete es de varios días o por horas/minutos. */
  service_duration_minutes?: number | null;
  service_duration_unit?: string | null;
  /** Precio base del plan (unitario: del paquete o por persona según `plan_price_mode`). */
  base_price?: Prisma.Decimal | number | string | null;
  /** Offer fields: the plan unit price is what the product sells at without plans. */
  is_on_sale?: boolean | null;
  sale_price?: Prisma.Decimal | number | string | null;
  requires_booking?: boolean | null;
}

/** Lo que la reserva de un plan guarda: fechas, salida, grupo y precio del paquete. */
export interface PlanBookingResolution {
  date: string;
  /** `YYYY-MM-DD` del regreso; null cuando el plan dura un día (mismo día). */
  endDate: string | null;
  departureId: number | null;
  paxAdults: number;
  paxChildren: number;
  totalPax: number;
  /** Total del paquete para el grupo (precio de la línea). */
  price: number;
  /** Precio unitario (por persona en `per_person`, del paquete en `per_group`). */
  unitPrice: number;
  priceMode: PlanPriceMode;
  priceSource: 'departure_override' | 'base';
  /** HH:mm de la salida elegida (paquetes por horas); null sin salida u hora. */
  departureTime: string | null;
  /** r5 P3-1: the line says «(paquete para N personas)» only when the group matters. */
  groupSized: boolean;
}

const PLAN_PRODUCT_SELECT = {
  id: true,
  product_type: true,
  service_pricing_type: true,
  plan_duration_days: true,
  plan_duration_nights: true,
  plan_departure_mode: true,
  plan_min_pax: true,
  plan_max_pax: true,
  plan_price_mode: true,
  service_duration_minutes: true,
  service_duration_unit: true,
  requires_booking: true,
  requires_station: true,
  rental_pricing_mode: true,
} as const;

type ActivityRow = {
  id: number;
  product_id: number;
  day_number: number;
  start_time: string | null;
  title: string;
  description: string | null;
  sort_order: number;
  provider_id: number | null;
  supplier_name: string | null;
  supplier_contact: string | null;
  supplier_id: number | null;
  cost: Prisma.Decimal | number | null;
  creates_task: boolean;
  is_public: boolean;
};

type ActivityOwner = {
  provider_id: number | null;
  supplier_id: number | null;
  supplier_name: string | null;
  supplier_contact: string | null;
};

/** Comprobante de una reserva de plan: evento, ida y regreso, grupo e itinerario público. */
export interface PlanBookingItinerary {
  booking_id: number;
  product_id: number;
  departure_id: number | null;
  start_date: string;
  end_date: string;
  duration_days: number;
  duration_nights: number | null;
  pax_adults: number | null;
  pax_children: number | null;
  total_pax: number | null;
  itinerary: PublicItineraryDay[];
}

type DepartureRow = {
  id: number;
  product_id: number;
  departure_date: Date;
  capacity: number;
  seats_sold: number;
  price_override: Prisma.Decimal | null;
  departure_time?: string | null;
  status: 'open' | 'closed' | 'cancelled';
  notes: string | null;
};

/** QUI-1090 (B3): mensaje accionable de SERVICE_PLAN_001 (tramos, eventos y actividades). */
export const SERVICE_PLAN_NOT_PACKAGE_MESSAGE =
  'Guarda el servicio con tipo de cobro «Paquete» antes de cargar eventos o tramos.';

@Injectable()
export class ServicePlansService {
  private readonly businessHours: BusinessHoursService;

  constructor(
    private readonly prisma: StorePrismaService,
    // QUI-1060 — horario de la tienda (fuente única `settings.pos.business_hours`,
    // con el fallback legado que ya aplica ese servicio). Opcional solo para
    // instanciar el servicio sin DI (specs); en Nest siempre se inyecta.
    @Optional() businessHours?: BusinessHoursService,
  ) {
    this.businessHours = businessHours ?? new BusinessHoursService(prisma);
  }

  // ---------------------------------------------------------------------------
  // Lectura
  // ---------------------------------------------------------------------------

  /** Configuración del plan, sus tramos y sus salidas (desde hoy, salvo `includePast`). */
  async getPlan(productId: number, includePast = false) {
    const product = await this.findServiceProduct(productId);
    const today = await this.storeToday();
    const [tiers, departures, activities] = await Promise.all([
      this.prisma.service_plan_pax_prices.findMany({
        where: { product_id: productId },
        orderBy: { min_pax: 'asc' },
      }),
      this.prisma.service_plan_departures.findMany({
        where: {
          product_id: productId,
          ...(includePast ? {} : { departure_date: { gte: new Date(`${today}T00:00:00.000Z`) } }),
        },
        orderBy: [{ departure_date: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.service_plan_activities.findMany({ where: { product_id: productId } }),
    ]);
    return {
      product_id: product.id,
      is_plan: isPlanProduct(product),
      is_multi_day: isMultiDayPlan(product),
      plan_price_mode: product.plan_price_mode ?? 'per_group',
      plan_duration_days: product.plan_duration_days,
      plan_duration_nights: product.plan_duration_nights,
      plan_departure_mode: product.plan_departure_mode,
      plan_min_pax: product.plan_min_pax,
      plan_max_pax: product.plan_max_pax,
      pax_prices: tiers.map((t) => this.mapTier(t)),
      departures: departures.map((d) => this.mapDeparture(d as DepartureRow)),
      activities: (activities as ActivityRow[]).sort(compareActivities).map((a) => this.mapActivity(a)),
    };
  }

  // ---------------------------------------------------------------------------
  // Tramos de precio por tamaño de grupo
  // ---------------------------------------------------------------------------

  /**
   * @deprecated Group-size tiers were retired (the plan price is the service price, per
   * person or per package). r4 P3-5: only an empty list is accepted, to delete old tiers;
   * new tiers are rejected (SERVICE_PLAN_031) so nobody configures prices with no effect.
   */
  async replacePaxPrices(productId: number, tiers: PlanPaxTierDto[]) {
    await this.findPackageProduct(productId);
    if (tiers.length > 0) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_031);
    const storeId = this.requireStoreId();
    await this.prisma.service_plan_pax_prices.deleteMany({ where: { store_id: storeId, product_id: productId } });
    const saved = await this.prisma.service_plan_pax_prices.findMany({
      where: { product_id: productId },
      orderBy: { min_pax: 'asc' },
    });
    return saved.map((t) => this.mapTier(t));
  }

  // ---------------------------------------------------------------------------
  // Salidas fijas
  // ---------------------------------------------------------------------------

  async createDeparture(productId: number, dto: CreatePlanDepartureDto) {
    await this.findPackageProduct(productId);
    const date = dto.departure_date.slice(0, 10);
    await this.assertNotPast(date);
    const storeId = this.requireStoreId();
    const created = await this.prisma.service_plan_departures.create({
      data: {
        store_id: storeId,
        product_id: productId,
        departure_date: new Date(`${date}T00:00:00.000Z`),
        capacity: dto.capacity,
        price_override: dto.price_override != null ? new Prisma.Decimal(dto.price_override) : null,
        departure_time: dto.departure_time ?? null,
        notes: dto.notes ?? null,
      },
    });
    return this.mapDeparture(created as DepartureRow);
  }

  /**
   * Cupo ≥ vendidos; cambiar la fecha exige fecha no pasada y cero vendidos;
   * cancelar exige cero vendidos (las reservas quedarían sin salida).
   */
  async updateDeparture(productId: number, departureId: number, dto: UpdatePlanDepartureDto) {
    await this.findPackageProduct(productId);
    const current = await this.findDeparture(productId, departureId);
    const data: Prisma.service_plan_departuresUpdateManyMutationInput = { updated_at: new Date() };

    if (dto.departure_date !== undefined) {
      const date = dto.departure_date.slice(0, 10);
      if (date !== this.dateOnly(current.departure_date)) {
        if (current.seats_sold > 0) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_013);
        await this.assertNotPast(date);
        data.departure_date = new Date(`${date}T00:00:00.000Z`);
      }
    }
    if (dto.status !== undefined && dto.status !== current.status) {
      if (dto.status === 'cancelled' && current.seats_sold > 0) {
        throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_013);
      }
      data.status = dto.status;
    }
    if (dto.price_override !== undefined) {
      data.price_override = dto.price_override === null ? null : new Prisma.Decimal(dto.price_override);
    }
    if (dto.departure_time !== undefined) data.departure_time = dto.departure_time;
    if (dto.notes !== undefined) data.notes = dto.notes;

    const storeId = this.requireStoreId();
    if (dto.capacity !== undefined) {
      // Condicional: una reserva concurrente pudo vender cupos después de la lectura.
      const result = await this.prisma.service_plan_departures.updateMany({
        where: { id: departureId, store_id: storeId, product_id: productId, seats_sold: { lte: dto.capacity } },
        data: { ...data, capacity: dto.capacity },
      });
      if (result.count === 0) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_005);
    } else {
      await this.prisma.service_plan_departures.updateMany({
        where: { id: departureId, store_id: storeId, product_id: productId },
        data,
      });
    }
    return this.mapDeparture(await this.findDeparture(productId, departureId));
  }

  // ---------------------------------------------------------------------------
  // Itinerario (QUI-1060 F2)
  // ---------------------------------------------------------------------------

  /** Agrega una actividad al final de su día. */
  async createActivity(productId: number, dto: CreatePlanActivityDto) {
    const product = await this.findPackageProduct(productId);
    this.assertActivityDay(dto.day_number, this.itineraryDays(product));
    const title = this.requireTitle(dto.title);
    const owner = await this.resolveActivityOwner(dto, null);
    const storeId = this.requireStoreId();
    const now = new Date();
    const created = await this.prisma.service_plan_activities.create({
      data: {
        store_id: storeId,
        product_id: productId,
        day_number: dto.day_number,
        start_time: dto.start_time ?? null,
        title,
        description: dto.description ?? null,
        sort_order: await this.nextSortOrder(productId, dto.day_number),
        ...owner,
        cost: dto.cost != null ? new Prisma.Decimal(dto.cost) : null,
        creates_task: dto.creates_task ?? false,
        is_public: dto.is_public ?? true,
        created_at: now,
        updated_at: now,
      },
    });
    return this.mapActivity(created as ActivityRow);
  }

  /** Edita una actividad; cambiar de día la manda al final del nuevo día. */
  async updateActivity(productId: number, activityId: number, dto: UpdatePlanActivityDto) {
    const product = await this.findPackageProduct(productId);
    const current = await this.findActivity(productId, activityId);
    const data: Prisma.service_plan_activitiesUpdateManyMutationInput = { updated_at: new Date() };

    if (dto.day_number !== undefined && dto.day_number !== current.day_number) {
      this.assertActivityDay(dto.day_number, this.itineraryDays(product));
      data.day_number = dto.day_number;
      data.sort_order = await this.nextSortOrder(productId, dto.day_number);
    }
    if (dto.title !== undefined) data.title = this.requireTitle(dto.title);
    if (dto.start_time !== undefined) data.start_time = dto.start_time;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.cost !== undefined) data.cost = dto.cost === null ? null : new Prisma.Decimal(dto.cost);
    if (dto.creates_task !== undefined) data.creates_task = dto.creates_task;
    if (dto.is_public !== undefined) data.is_public = dto.is_public;
    if (
      dto.provider_id !== undefined ||
      dto.supplier_id !== undefined ||
      dto.supplier_name !== undefined ||
      dto.supplier_contact !== undefined
    ) {
      Object.assign(data, await this.resolveActivityOwner(dto, current));
    }

    const storeId = this.requireStoreId();
    await this.prisma.service_plan_activities.updateMany({
      where: { id: activityId, store_id: storeId, product_id: productId },
      data,
    });
    return this.mapActivity(await this.findActivity(productId, activityId));
  }

  async deleteActivity(productId: number, activityId: number): Promise<{ id: number }> {
    await this.findPackageProduct(productId);
    await this.findActivity(productId, activityId);
    const storeId = this.requireStoreId();
    await this.prisma.service_plan_activities.deleteMany({
      where: { id: activityId, store_id: storeId, product_id: productId },
    });
    return { id: activityId };
  }

  /** Reordena un día: `activityIds` debe ser exactamente el conjunto de actividades de ese día. */
  async reorderActivities(productId: number, dayNumber: number, activityIds: number[]) {
    await this.findPackageProduct(productId);
    const dayRows = await this.prisma.service_plan_activities.findMany({
      where: { product_id: productId, day_number: dayNumber },
      select: { id: true },
    });
    const expected = new Set(dayRows.map((r) => r.id));
    const unique = new Set(activityIds);
    if (unique.size !== activityIds.length || unique.size !== expected.size || activityIds.some((id) => !expected.has(id))) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_024);
    }
    const storeId = this.requireStoreId();
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      for (const [index, id] of activityIds.entries()) {
        await tx.service_plan_activities.updateMany({
          where: { id, store_id: storeId, product_id: productId, day_number: dayNumber },
          data: { sort_order: index, updated_at: now },
        });
      }
    });
    const rows = await this.prisma.service_plan_activities.findMany({
      where: { product_id: productId, day_number: dayNumber },
    });
    return (rows as ActivityRow[]).sort(compareActivities).map((a) => this.mapActivity(a));
  }

  /**
   * Comprobante de una reserva de plan: evento, ida y regreso, grupo e itinerario
   * público con fechas reales (día 1 = fecha de inicio). null si no es de un plan.
   */
  async getBookingItinerary(bookingId: number): Promise<PlanBookingItinerary | null> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId },
      select: {
        id: true,
        product_id: true,
        date: true,
        end_date: true,
        departure_id: true,
        pax_adults: true,
        pax_children: true,
        product: { select: PLAN_PRODUCT_SELECT },
      },
    });
    if (!booking) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_026);
    const product = booking.product;
    if (!product || !isPlanProduct(product)) return null;

    const days = this.itineraryDays(product) as number;
    const start = this.dateOnly(booking.date);
    const end = booking.end_date ? this.dateOnly(booking.end_date) : planReturnDate(start, days);
    const activities = await this.prisma.service_plan_activities.findMany({
      where: { product_id: product.id, is_public: true },
    });
    const adults = booking.pax_adults ?? null;
    const children = booking.pax_children ?? null;
    return {
      booking_id: booking.id,
      product_id: product.id,
      departure_id: booking.departure_id ?? null,
      start_date: start,
      end_date: end,
      duration_days: days,
      duration_nights: isMultiDayPlan(product) ? (product.plan_duration_nights ?? null) : null,
      pax_adults: adults,
      pax_children: children,
      total_pax: adults == null && children == null ? null : (adults ?? 0) + (children ?? 0),
      itinerary: buildPublicItinerary(activities as ActivityRow[], days, start),
    };
  }

  /** Ver `assertPlanDurationKeepsActivities`. */
  async assertDurationKeepsActivities(productId: number, durationDays: number): Promise<void> {
    await assertPlanDurationKeepsActivities(this.prisma, productId, durationDays);
  }

  // ---------------------------------------------------------------------------
  // Reserva de un plan
  // ---------------------------------------------------------------------------

  /**
   * QUI-1060 — "Fecha libre" no revisaba días no laborales. Se toma el horario
   * de la tienda con `BusinessHoursService.loadStoreWindows` (la misma fuente
   * que lee la disponibilidad: `store_settings.settings.pos.business_hours`,
   * y la tabla legada `store_business_hours` solo como fallback). Si la tienda
   * tiene horarios y el día pedido no tiene ningún bloque, la salida no se
   * ofrece. Sin horarios configurados no se bloquea nada.
   */
  async assertStoreOpenOn(product_id: number, date: string): Promise<void> {
    const product = await this.prisma.products.findFirst({
      where: { id: product_id },
      select: { store_id: true },
    });
    if (!product?.store_id) return;
    const windows = await this.businessHours.loadStoreWindows(product.store_id);
    if (windows.size === 0) return;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    if (!(windows.get(weekday)?.length)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_028);
    }
  }

  /**
   * Valida modo de salida, salida (lectura), grupo y precio de una reserva de plan.
   * No toca cupos: `reserveSeatsInTx` los toma dentro de la transacción de la reserva.
   */
  async resolveBooking(
    product: PlanBookingProduct,
    input: {
      date: string;
      end_date?: string | null;
      departure_id?: number | null;
      pax_adults?: number | null;
      pax_children?: number | null;
      /** Chosen variant (its price and pricing type); omit for the product itself. */
      variant?: PlanVariantFields | null;
    },
  ): Promise<PlanBookingResolution> {
    const mode = product.plan_departure_mode ?? 'on_demand';
    const departureId = input.departure_id ?? null;
    if (mode === 'fixed' && departureId == null) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_011);
    if (mode === 'on_demand' && departureId != null) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_012);

    const paxAdults = input.pax_adults ?? 1;
    const paxChildren = input.pax_children ?? 0;
    const totalPax = paxAdults + paxChildren;
    // Un grupo viaja con al menos un adulto (el modal de reserva exige lo mismo).
    if (paxAdults < 1) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_010, 'Indica al menos un adulto en el grupo.');

    let date = input.date.slice(0, 10);
    let override: number | null = null;
    let departureTime: string | null = null;
    // QUI-1060 — a fecha libre la reserva caía en cualquier día, incluso uno
    // cerrado. Solo se valida cuando la tienda tiene horarios configurados:
    // sin configuración no hay "día no laboral" que hacer valer.
    if (departureId == null) {
      await this.assertStoreOpenOn(product.id, date);
    }
    if (departureId != null) {
      const departure = await this.findDeparture(product.id, departureId);
      if (departure.status !== 'open') throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_007);
      const departureDate = this.dateOnly(departure.departure_date);
      if (date !== departureDate) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_014);
      date = departureDate;
      override = departure.price_override != null ? Number(departure.price_override) : null;
      departureTime = departure.departure_time ?? null;
    }

    const priced = resolvePlanPrice({
      priceMode: product.plan_price_mode ?? 'per_group',
      totalPax,
      minPax: product.plan_min_pax,
      maxPax: product.plan_max_pax,
      departureOverride: override,
      basePrice: planUnitPriceOf(product, input.variant ?? null),
    });
    if (!priced.ok) {
      if (priced.reason === 'no_price') {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_PLAN_009,
          'El plan no tiene un precio configurado: define el precio del servicio.',
        );
      }
      throw new VendixHttpException(
        ErrorCodes.SERVICE_PLAN_010,
        this.paxRangeMessage(totalPax, product.plan_min_pax, product.plan_max_pax),
      );
    }

    // Un paquete por horas o minutos es de un solo día: la fecha de regreso es la de salida.
    // Ticket A: un paquete de N días ocupa N × 24 h desde la entrada (termina el día
    // salida + N a la hora de entrada), igual que cualquier servicio de N días.
    const days = isMultiDayPlan(product) ? (planDaysOf(product) ?? 1) : null;
    const returnDate = days != null ? planEndDate(date, days) : date;
    const endDate = returnDate === date ? null : returnDate;
    const sentEnd = input.end_date ? input.end_date.slice(0, 10) : null;
    // The server always derives the end; a client still sending the legacy inclusive
    // return day (salida + días − 1) is accepted and corrected, not rejected.
    const legacyEnd = days != null ? planReturnDate(date, days) : null;
    if (sentEnd && sentEnd !== returnDate && sentEnd !== legacyEnd) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_015);
    }

    return {
      date,
      endDate,
      departureId,
      paxAdults,
      paxChildren,
      totalPax,
      price: priced.price,
      unitPrice: priced.unitPrice,
      priceMode: priced.priceMode,
      priceSource: priced.source,
      departureTime,
      groupSized: planShowsGroupSize(product, departureId),
    };
  }

  /**
   * Rejects (SERVICE_PLAN_008) when a departure has fewer seats left than `pax`. A read-only
   * pre-check for channels that charge before the booking takes the seats (online checkout).
   */
  async assertDepartureSeats(productId: number, departureId: number, pax: number): Promise<void> {
    const departure = await this.findDeparture(productId, departureId);
    this.assertSeatsLeft(Math.max(departure.capacity - departure.seats_sold, 0), pax);
  }

  private assertSeatsLeft(seatsLeft: number, pax: number): void {
    if (pax <= seatsLeft) return;
    throw new VendixHttpException(
      ErrorCodes.SERVICE_PLAN_008,
      `No quedan cupos suficientes en este evento: ${seatsLeft === 1 ? 'queda 1 cupo' : `quedan ${seatsLeft} cupos`}.`,
    );
  }

  /**
   * Cotización para el panel y el POS: misma resolución que la reserva (`resolveBooking` →
   * `resolvePlanPrice`), con la misma forma de respuesta que la cotización pública. Sin fecha
   * ni evento cotiza para hoy; con evento y sin fecha usa la fecha del evento. Con evento,
   * además comprueba que al grupo le quepan cupos.
   */
  async quote(
    productId: number,
    dto: {
      date?: string | null;
      departure_id?: number | null;
      pax_adults: number;
      pax_children?: number | null;
      product_variant_id?: number | null;
    },
  ) {
    const product = await this.prisma.products.findFirst({
      where: { id: productId, state: { not: 'archived' } },
      select: {
        ...PLAN_PRODUCT_SELECT,
        name: true,
        base_price: true,
        is_on_sale: true,
        sale_price: true,
        product_tax_assignments: PLAN_TAX_SELECT,
      },
    });
    if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    const variant = dto.product_variant_id
      ? await this.prisma.product_variants.findFirst({
          where: { id: dto.product_variant_id, product_id: product.id },
          select: { service_pricing_type: true, price_override: true, is_on_sale: true, sale_price: true },
        })
      : null;
    if (dto.product_variant_id && !variant) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    if (!isPlanSale(product, variant)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_001, SERVICE_PLAN_NOT_PACKAGE_MESSAGE);
    }
    const departureId = dto.departure_id ?? null;
    let date = dto.date ? dto.date.slice(0, 10) : null;
    let seatsLeft: number | null = null;
    if (departureId != null) {
      const departure = await this.findDeparture(product.id, departureId);
      seatsLeft = Math.max(departure.capacity - departure.seats_sold, 0);
      date = date ?? this.dateOnly(departure.departure_date);
    }
    const resolved = await this.resolveBooking(product, {
      date: date ?? (await this.storeToday()),
      departure_id: departureId,
      pax_adults: dto.pax_adults,
      pax_children: dto.pax_children ?? 0,
      variant,
    });
    if (seatsLeft != null) this.assertSeatsLeft(seatsLeft, resolved.totalPax);
    return {
      price: resolved.price,
      // What the order charges: the plan price with the product taxes (panel and POS show it).
      final_price: planAmountWithTaxes(product.product_tax_assignments, resolved.price),
      unit_price: resolved.unitPrice,
      price_mode: resolved.priceMode,
      total_pax: resolved.totalPax,
      return_date: resolved.endDate,
      label: planLineName(product.name ?? 'Plan', resolved),
      group_sized: resolved.groupSized,
    };
  }

  /**
   * Toma `pax` cupos de la salida con UNA actualización condicional: solo pasa si la
   * salida es de esta tienda y plan, está abierta, no salió aún y le caben. Dos
   * reservas simultáneas por el último cupo: Postgres serializa el UPDATE sobre la
   * fila y la segunda ya no cumple `seats_sold + pax <= capacity`.
   */
  async reserveSeatsInTx(
    tx: Prisma.TransactionClient,
    args: { storeId: number; productId: number; departureId: number; pax: number },
  ): Promise<void> {
    const today = await this.storeToday(args.storeId);
    const updated = await tx.$executeRaw`
      UPDATE "service_plan_departures"
         SET "seats_sold" = "seats_sold" + ${args.pax}, "updated_at" = NOW()
       WHERE "id" = ${args.departureId}
         AND "store_id" = ${args.storeId}
         AND "product_id" = ${args.productId}
         AND "status" = 'open'
         AND "departure_date" >= ${today}::date
         AND "seats_sold" + ${args.pax} <= "capacity"`;
    if (updated === 1) return;

    // Diagnóstico del rechazo (la escritura ya no ocurrió).
    const departure = await tx.service_plan_departures.findFirst({
      where: { id: args.departureId, store_id: args.storeId, product_id: args.productId },
      select: { status: true, departure_date: true, capacity: true, seats_sold: true },
    });
    if (!departure) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_006);
    if (departure.status !== 'open' || this.dateOnly(departure.departure_date) < today) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_007);
    }
    const left = Math.max(departure.capacity - departure.seats_sold, 0);
    throw new VendixHttpException(
      ErrorCodes.SERVICE_PLAN_008,
      `No quedan cupos suficientes en este evento: ${left === 1 ? 'queda 1 cupo' : `quedan ${left} cupos`}.`,
    );
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async findServiceProduct(productId: number) {
    const product = await this.prisma.products.findFirst({
      where: { id: productId, state: { not: 'archived' } },
      select: PLAN_PRODUCT_SELECT,
    });
    if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    return product;
  }

  /** Tramos y salidas solo existen en servicios con precio tipo paquete. */
  private async findPackageProduct(productId: number) {
    const product = await this.findServiceProduct(productId);
    if (product.product_type !== 'service' || product.service_pricing_type !== 'package') {
      // QUI-1090 (B3): el caso típico es elegir «Paquete» en el formulario y
      // cargar eventos antes de guardar; el mensaje dice qué hacer.
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_001, SERVICE_PLAN_NOT_PACKAGE_MESSAGE);
    }
    return product;
  }

  private async findDeparture(productId: number, departureId: number): Promise<DepartureRow> {
    const departure = await this.prisma.service_plan_departures.findFirst({
      where: { id: departureId, product_id: productId },
    });
    if (!departure) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_006);
    return departure as DepartureRow;
  }

  private async findActivity(productId: number, activityId: number): Promise<ActivityRow> {
    const activity = await this.prisma.service_plan_activities.findFirst({
      where: { id: activityId, product_id: productId },
    });
    if (!activity) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_022);
    return activity as ActivityRow;
  }

  private assertActivityDay(day: number, durationDays: number | null): void {
    if (durationDays == null || durationDays < 1) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_PLAN_019,
        'Define la duración del plan (días) antes de cargar el itinerario.',
      );
    }
    if (!Number.isInteger(day) || day < 1 || day > durationDays) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_PLAN_019,
        `El plan dura ${durationDays} ${durationDays === 1 ? 'día' : 'días'}: elige un día entre 1 y ${durationDays}.`,
      );
    }
  }

  /** Días del itinerario: los del plan de varios días; un paquete por horas tiene un solo día. */
  private itineraryDays(product: {
    service_pricing_type?: string | null;
    plan_duration_days?: number | null;
    service_duration_minutes?: number | null;
    service_duration_unit?: string | null;
  }): number | null {
    if (isMultiDayPlan(product)) return planDaysOf(product);
    // Itinerary setup works on any package, booked or not yet.
    return isGroupPackage(product) ? 1 : (product.plan_duration_days ?? null);
  }

  private requireTitle(title: string | null | undefined): string {
    const value = typeof title === 'string' ? title.trim() : '';
    if (!value) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_025);
    }
    return value;
  }

  /**
   * Responsable efectivo (lo enviado sobre lo guardado): interno XOR tercero. El
   * interno es un prestador de esta tienda; el tercero registrado es un proveedor
   * activo de la organización (general o de esta tienda) y su nombre y contacto se
   * copian como respaldo (QUI-1060 F3).
   */
  private async resolveActivityOwner(
    dto: {
      provider_id?: number | null;
      supplier_id?: number | null;
      supplier_name?: string | null;
      supplier_contact?: string | null;
    },
    current: Pick<ActivityRow, 'provider_id' | 'supplier_id' | 'supplier_name' | 'supplier_contact'> | null,
  ): Promise<ActivityOwner> {
    const pick = <K extends keyof ActivityOwner>(key: K) =>
      dto[key] !== undefined ? (dto[key] ?? null) : (current?.[key] ?? null);
    const owner: ActivityOwner = {
      provider_id: pick('provider_id') as number | null,
      supplier_id: pick('supplier_id') as number | null,
      supplier_name: pick('supplier_name') as string | null,
      supplier_contact: pick('supplier_contact') as string | null,
    };
    if (
      owner.provider_id != null &&
      (owner.supplier_id != null || owner.supplier_name != null || owner.supplier_contact != null)
    ) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_020);
    }
    const storeId = this.requireStoreId();
    if (owner.provider_id != null && owner.provider_id !== current?.provider_id) {
      const provider = await this.prisma.service_providers.findFirst({
        where: { id: owner.provider_id, store_id: storeId },
        select: { id: true },
      });
      if (!provider) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_021);
    }
    // Con proveedor registrado, nombre y contacto salen de su ficha. Elegirlo exige que
    // esté activo; conservar el ya guardado (otro proveedor inactivado después) no
    // bloquea la edición: refresca la copia si sigue activo y si no deja la guardada.
    if (owner.supplier_id != null) {
      const changed = owner.supplier_id !== current?.supplier_id;
      const supplier = changed
        ? await this.findSelectableSupplier(owner.supplier_id, storeId)
        : await this.findSelectableSupplier(owner.supplier_id, storeId).catch(() => null);
      owner.supplier_name = supplier ? supplier.name.slice(0, 200) : (current?.supplier_name ?? null);
      owner.supplier_contact = supplier ? supplierContactLine(supplier) : (current?.supplier_contact ?? null);
    }
    return owner;
  }

  /** Proveedor activo de la organización de la tienda: general (sin tienda) o de esta tienda. */
  private async findSelectableSupplier(supplierId: number, storeId: number) {
    // El cliente de tienda ya filtra `suppliers` por la organización del contexto.
    const supplier = await this.prisma.suppliers.findFirst({
      where: {
        id: supplierId,
        state: 'active',
        OR: [{ store_id: null }, { store_id: storeId }],
      },
      select: { id: true, name: true, contact_person: true, mobile: true, phone: true, email: true },
    });
    if (!supplier) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_027);
    return supplier;
  }

  private async nextSortOrder(productId: number, dayNumber: number): Promise<number> {
    const last = await this.prisma.service_plan_activities.findFirst({
      where: { product_id: productId, day_number: dayNumber },
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    return last ? last.sort_order + 1 : 0;
  }

  private mapActivity(a: ActivityRow) {
    return {
      id: a.id,
      product_id: a.product_id,
      day_number: a.day_number,
      start_time: a.start_time,
      title: a.title,
      description: a.description,
      sort_order: a.sort_order,
      provider_id: a.provider_id,
      supplier_name: a.supplier_name,
      supplier_contact: a.supplier_contact,
      supplier_id: a.supplier_id ?? null,
      cost: a.cost != null ? Number(a.cost) : null,
      creates_task: a.creates_task,
      is_public: a.is_public,
    };
  }

  private async assertNotPast(date: string): Promise<void> {
    if (date < (await this.storeToday())) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_004);
  }

  /** Hoy (`YYYY-MM-DD`) en la zona horaria de la tienda. */
  private async storeToday(storeId?: number): Promise<string> {
    const id = storeId ?? this.requireStoreId();
    const tz = await resolveStoreTimezone(this.prisma, id);
    return localDateString(new Date(), tz);
  }

  private requireStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  private dateOnly(value: Date | string): string {
    return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
  }

  private paxRangeMessage(total: number, min: number | null, max: number | null): string {
    const range =
      min != null && max != null
        ? `entre ${min} y ${max}`
        : min != null
          ? `desde ${min}`
          : `hasta ${max}`;
    return `El plan admite grupos ${range} personas; el grupo tiene ${total}.`;
  }

  private mapTier(t: { id?: number; min_pax: number; max_pax: number; price: Prisma.Decimal | number }): PlanPaxTier & { id?: number } {
    return { ...(t.id != null ? { id: t.id } : {}), min_pax: t.min_pax, max_pax: t.max_pax, price: Number(t.price) };
  }

  private mapDeparture(d: DepartureRow) {
    return {
      id: d.id,
      product_id: d.product_id,
      departure_date: this.dateOnly(d.departure_date),
      capacity: d.capacity,
      seats_sold: d.seats_sold,
      seats_available: Math.max(d.capacity - d.seats_sold, 0),
      price_override: d.price_override != null ? Number(d.price_override) : null,
      departure_time: d.departure_time ?? null,
      status: d.status,
      notes: d.notes,
    };
  }
}
