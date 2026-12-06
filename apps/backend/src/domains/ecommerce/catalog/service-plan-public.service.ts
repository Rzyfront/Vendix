import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { localDateString, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  isMultiDayPlan,
  isPlanProduct,
  isPlanSale,
  planDaysOf,
  planUnitPriceOf,
  planLineName,
  planShowsGroupSize,
  planEndDate,
  resolvePlanPrice,
  type PlanPriceMode,
} from '../../store/reservations/service-plans/service-plan-pricing.util';
import type { PlanQuoteDto } from './dto/plan-quote.dto';
import { PLAN_TAX_SELECT, planAmountWithTaxes, type PlanTaxAssignment } from '../../store/reservations/service-plans/plan-tax.util';
import { BusinessHoursService } from '../../store/reservations/business-hours/business-hours.service';
import {
  buildPublicItinerary,
  type PlanActivitySource,
  type PublicItineraryDay,
} from '../../store/reservations/service-plans/service-plan-itinerary.util';

/** Evento abierto y futuro tal como lo ve el cliente: fecha, cupos y precio, nada interno. */
export interface PublicPlanDeparture {
  /** Id de la salida: el cliente lo manda a la cotización y a la reserva. */
  id: number;
  departure_date: string;
  /** Hora de salida (HH:mm) de un paquete por horas; null sin hora. */
  departure_time: string | null;
  seats_available: number;
  /** Precio especial del paquete en ese evento; null = rige el precio base del plan. */
  price: number | null;
  /** `price` con los impuestos del producto (lo que se cobra); null sin precio especial. */
  final_price: number | null;
}

/** Cotización pública de un plan: el precio lo calcula el servidor. */
export interface PublicPlanQuote {
  /** Total del paquete para el grupo, antes de impuestos agregados (base del pedido). */
  price: number;
  /**
   * `price` con los impuestos del producto: lo que cobra el checkout (IVA agregado
   * encima, impuesto incluido sin crecer). Es el total que debe mostrar la tienda.
   */
  final_price: number;
  unit_price: number;
  price_mode: PlanPriceMode;
  total_pax: number;
  /** `YYYY-MM-DD` del regreso en planes de varios días; null si dura un día o menos. */
  return_date: string | null;
  /** Texto de la línea: «Plan (4 personas × $850.000)» / «Plan (paquete para 4 personas)». */
  label: string;
  /** r5 P3-1: false = paquete común sin mín/máx ni eventos (la línea no dice «paquete para N»). */
  group_sized: boolean;
}

/** Ficha pública de un plan (QUI-1060 F2). Sin costos, responsables ni contactos. */
export interface PublicServicePlan {
  product_id: number;
  /** Cómo se cobra: `per_person` (base × personas) o `per_group` (paquete completo). */
  price_mode: PlanPriceMode;
  /**
   * Precio del plan (por persona o del paquete según `price_mode`) con oferta, el mismo
   * que usa la cotización (`planUnitPriceOf`); null si no tiene.
   */
  base_price: number | null;
  /** `base_price` con los impuestos del producto (lo que se cobra); null sin precio. */
  final_price: number | null;
  /** true = varios días (regreso, noches); false = paquete por horas o minutos. */
  is_multi_day: boolean;
  duration_minutes: number | null;
  duration_unit: string | null;
  /** Días del plan; 1 en un paquete por horas o minutos. */
  duration_days: number;
  duration_nights: number | null;
  /** QUI-1090 (B1): hora de llegada (HH:mm) informada al cliente, o null. */
  arrival_time: string | null;
  departure_mode: 'fixed' | 'on_demand' | 'both';
  min_pax: number | null;
  max_pax: number | null;
  includes: string | null;
  excludes: string | null;
  recommendations: string | null;
  /** Tramos retirados: siempre `[]` (compatibilidad). */
  pax_prices: { min_pax: number; max_pax: number; price: number }[];
  departures: PublicPlanDeparture[];
  itinerary: PublicItineraryDay[];
}

/** Producto de un plan tal como lo leen la ficha y la cotización. */
const PUBLIC_PLAN_SELECT = {
  id: true,
  name: true,
  base_price: true,
  is_on_sale: true,
  sale_price: true,
  requires_booking: true,
  requires_station: true,
  rental_pricing_mode: true,
  service_pricing_type: true,
  service_duration_minutes: true,
  service_duration_unit: true,
  plan_price_mode: true,
  plan_duration_days: true,
  plan_duration_nights: true,
  service_arrival_time: true,
  plan_departure_mode: true,
  plan_min_pax: true,
  plan_max_pax: true,
  plan_includes: true,
  plan_excludes: true,
  plan_recommendations: true,
  // Impuestos del producto: el precio que ve el cliente es el que cobra el checkout.
  product_tax_assignments: PLAN_TAX_SELECT,
} as const;

/**
 * Lee la ficha pública de un plan de la tienda resuelta por el dominio. Usa el
 * cliente de ecommerce (filtra por `store_id` del dominio) y las mismas reglas de
 * visibilidad que el detalle del catálogo: un producto que la tienda no publica
 * no existe para el público.
 */
@Injectable()
export class ServicePlanPublicService {
  constructor(
    private readonly prisma: EcommercePrismaService,
    private readonly storePrisma: StorePrismaService,
    // r5 P3-5: the store hours come from DI, not a hand-made instance.
    private readonly businessHours: BusinessHoursService,
  ) {}

  /**
   * Precio con impuestos de un monto del plan, con la misma regla del checkout: el
   * monto es la base de la línea, el impuesto incluido no crece y el agregado se suma.
   */
  private withTaxes(product: { product_tax_assignments?: PlanTaxAssignment[] | null }, amount: number): number {
    return planAmountWithTaxes(product.product_tax_assignments, amount);
  }

  /** Plan publicado de la tienda del dominio; PROD_FIND_001 si no existe o no es plan. */
  private async findPublicPlanProduct(productId: number) {
    const product = await this.prisma.products.findFirst({
      where: {
        id: productId,
        state: 'active',
        available_for_ecommerce: true,
        is_sellable: true,
        product_type: 'service',
        // store_id lo aplica EcommercePrismaService desde el dominio.
      },
      select: PUBLIC_PLAN_SELECT,
    });
    if (!product || !isPlanProduct(product)) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    return product;
  }

  async getPublicPlan(productId: number): Promise<PublicServicePlan> {
    const product = await this.findPublicPlanProduct(productId);

    const mode = (product.plan_departure_mode ?? 'on_demand') as PublicServicePlan['departure_mode'];
    // Mismo precio que la cotización (variante no aplica a la ficha: oferta → base).
    const basePrice = product.base_price != null ? planUnitPriceOf(product) : null;
    const multiDay = isMultiDayPlan(product);
    // Un paquete por horas o minutos tiene un solo día de itinerario.
    const days = multiDay ? (planDaysOf(product) ?? 1) : 1;
    const today = await this.storeToday();

    const [departures, activities] = await Promise.all([
      mode === 'on_demand'
        ? Promise.resolve([])
        : this.prisma.service_plan_departures.findMany({
            where: {
              product_id: product.id,
              status: 'open',
              departure_date: { gte: new Date(`${today}T00:00:00.000Z`) },
            },
            orderBy: [{ departure_date: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              departure_date: true,
              departure_time: true,
              capacity: true,
              seats_sold: true,
              price_override: true,
            },
          }),
      this.prisma.service_plan_activities.findMany({
        where: { product_id: product.id, is_public: true },
        select: {
          id: true,
          day_number: true,
          sort_order: true,
          start_time: true,
          title: true,
          description: true,
          is_public: true,
        },
      }),
    ]);

    type DepartureRead = {
      id: number;
      departure_date: Date;
      departure_time: string | null;
      capacity: number;
      seats_sold: number;
      price_override: Prisma.Decimal | null;
    };

    return {
      product_id: product.id,
      price_mode: (product.plan_price_mode ?? 'per_group') as PlanPriceMode,
      base_price: basePrice,
      final_price: basePrice != null ? this.withTaxes(product, basePrice) : null,
      is_multi_day: multiDay,
      duration_minutes: product.service_duration_minutes ?? null,
      duration_unit: product.service_duration_unit ?? null,
      duration_days: days,
      duration_nights: multiDay ? product.plan_duration_nights : null,
      arrival_time: product.service_arrival_time ?? null,
      departure_mode: mode,
      min_pax: product.plan_min_pax,
      max_pax: product.plan_max_pax,
      includes: product.plan_includes,
      excludes: product.plan_excludes,
      recommendations: product.plan_recommendations,
      // Los tramos de precio por grupo se retiraron; se devuelve [] por compatibilidad.
      pax_prices: [],
      departures: (departures as DepartureRead[])
        .map((d) => ({
          id: d.id,
          departure_date: d.departure_date.toISOString().slice(0, 10),
          departure_time: d.departure_time ?? null,
          seats_available: Math.max(d.capacity - d.seats_sold, 0),
          price: d.price_override != null ? Number(d.price_override) : null,
          final_price: d.price_override != null ? this.withTaxes(product, Number(d.price_override)) : null,
        }))
        .filter((d) => d.departure_date >= today && d.seats_available > 0),
      itinerary: buildPublicItinerary(activities as PlanActivitySource[], days),
    };
  }

  /**
   * Cotiza un plan con la misma función de precio que la reserva (`resolvePlanPrice`).
   * Valida modo de evento, evento abierto y con cupos, grupo (mín–máx) y precio; no
   * confía en ningún precio del cliente.
   */
  async quotePlan(productId: number, dto: PlanQuoteDto): Promise<PublicPlanQuote> {
    const product = await this.findPublicPlanProduct(productId);
    const variant = dto.product_variant_id
      ? await this.prisma.product_variants.findFirst({
          where: { id: dto.product_variant_id, product_id: product.id },
          select: { service_pricing_type: true, price_override: true, is_on_sale: true, sale_price: true },
        })
      : null;
    if (dto.product_variant_id && !variant) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    if (!isPlanSale(product, variant)) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    const mode = product.plan_departure_mode ?? 'on_demand';
    const departureId = dto.departure_id ?? null;
    if (mode === 'fixed' && departureId == null) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_011);
    if (mode === 'on_demand' && departureId != null) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_012);

    const paxAdults = dto.pax_adults ?? 0;
    const paxChildren = dto.pax_children ?? 0;
    const totalPax = paxAdults + paxChildren;
    if (paxAdults < 1) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_010, 'Indica al menos un adulto en el grupo.');
    }

    const today = await this.storeToday();
    let date = dto.date ? dto.date.slice(0, 10) : null;
    let override: number | null = null;
    if (departureId != null) {
      const departure = await this.prisma.service_plan_departures.findFirst({
        where: { id: departureId, product_id: product.id },
        select: { departure_date: true, capacity: true, seats_sold: true, price_override: true, status: true },
      });
      if (!departure) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_006);
      const departureDate = departure.departure_date.toISOString().slice(0, 10);
      if (departure.status !== 'open' || departureDate < today) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_007);
      if (date && date !== departureDate) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_014);
      const left = Math.max(departure.capacity - departure.seats_sold, 0);
      if (totalPax > left) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_PLAN_008,
          `No quedan cupos suficientes en este evento: ${left === 1 ? 'queda 1 cupo' : `quedan ${left} cupos`}.`,
        );
      }
      date = departureDate;
      override = departure.price_override != null ? Number(departure.price_override) : null;
    } else if (date && date < today) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_004);
    } else if (date) {
      // Same rule as the booking (`ServicePlansService.resolveBooking`): a free date on a
      // day the store is closed is refused here, not later at checkout (SERVICE_PLAN_028).
      await this.assertStoreOpenOn(date);
    }

    const priced = resolvePlanPrice({
      priceMode: (product.plan_price_mode ?? 'per_group') as PlanPriceMode,
      totalPax,
      minPax: product.plan_min_pax,
      maxPax: product.plan_max_pax,
      departureOverride: override,
      basePrice: planUnitPriceOf(product, variant),
    });
    if (!priced.ok) {
      if (priced.reason === 'no_price') {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_PLAN_009,
          'El plan no tiene un precio configurado.',
        );
      }
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_010, this.paxRangeMessage(totalPax, product.plan_min_pax, product.plan_max_pax));
    }

    let returnDate: string | null = null;
    if (date && isMultiDayPlan(product)) {
      // Ticket A: N días = N × 24 h desde la entrada (termina salida + N).
      const end = planEndDate(date, planDaysOf(product) ?? 1);
      returnDate = end === date ? null : end;
    }
    return {
      price: priced.price,
      final_price: this.withTaxes(product, priced.price),
      unit_price: priced.unitPrice,
      price_mode: priced.priceMode,
      total_pax: totalPax,
      return_date: returnDate,
      label: planLineName(product.name ?? 'Plan', { ...priced, groupSized: planShowsGroupSize(product, departureId) }),
      group_sized: planShowsGroupSize(product, departureId),
    };
  }

  /** SERVICE_PLAN_028 when the store has hours and none on that weekday (none configured = open). */
  private async assertStoreOpenOn(date: string): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    const windows = await this.businessHours.loadStoreWindows(storeId);
    if (windows.size === 0) return;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    if (!windows.get(weekday)?.length) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_028);
  }

  private paxRangeMessage(total: number, min: number | null, max: number | null): string {
    const range =
      min != null && max != null ? `entre ${min} y ${max}` : min != null ? `desde ${min}` : `hasta ${max}`;
    return `El plan admite grupos ${range} personas; el grupo tiene ${total}.`;
  }

  /** Hoy (`YYYY-MM-DD`) en la zona horaria de la tienda del dominio. */
  private async storeToday(): Promise<string> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const tz = await resolveStoreTimezone(this.storePrisma, storeId);
    return localDateString(new Date(), tz);
  }
}
