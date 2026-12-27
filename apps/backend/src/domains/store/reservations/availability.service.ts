import { Injectable, BadRequestException } from '@nestjs/common';
import { stationChargesOnline } from '../service-stations/station-online-charge.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { Prisma, booking_mode_enum } from '@prisma/client';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { ProvidersService } from './providers/providers.service';
import { dayLongServiceMinutes } from './service-plans/service-plan-pricing.util';
import {
  ALLOCATION_OF_OCCUPYING_BOOKING,
  allocationNotOfBooking,
  occupyingBookingWhere,
} from './booking-occupancy.util';
import {
  resolveStoreTimezone,
  localCivil,
  zonedWallClockToUtc,
} from '@common/utils/store-timezone.util';
import {
  ClockWindow,
  Span,
  addDaysToDateString,
  bookingMinuteSpan,
  continuousSpan,
  bookingsOverlappingRangeWhere,
  coverageForDate,
  daysReachedBy,
  EntrySpan,
  EntrySpanOptions,
  entryOccupancySpan,
  entrySpans,
  intersectSpans,
  isLongServiceSpan,
  isMultiDaySpan,
  isOvernight,
  occupancyPadMinutes,
  spansOverlap,
  startsWithinSpans,
  toMinutes,
  windowSpan,
} from '@common/utils/schedule-window.util';
import { daysBetweenDateStrings } from '@common/utils/store-timezone.util';
import { peakOverlap } from './service-slot-capacity.util';
import { providersAtServingStationWhere } from './station-coverage.util';
import { termsBelongTo, termsDurationMinutes } from '../service-stations/booking-offer/booking-offer.util';

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * QUI-1090 (B5): disponibilidad nominal de una franja de reserva libre. No es un
 * cupo: nunca baja con las reservas, solo dice "hay lugar" al cliente.
 */
const FREE_BOOKING_NOMINAL_AVAILABLE = 10;

export interface AvailableProvider {
  id: number;
  display_name: string;
  avatar_url?: string | null;
}

export interface AvailabilitySlot {
  date: string;
  start_time: string;
  end_time: string;
  available_providers: AvailableProvider[];
  total_available: number;
  /**
   * QUI-1090 (S9): franja de reserva libre. No hay cupos: `total_available` es
   * un valor nominal que no baja, así que ninguna pantalla debe pintarlo como
   * "cupos restantes". Ausente en cualquier otro modo.
   */
  unlimited?: boolean;
  /** Total providers offering the service for this product (denominator). */
  total_capacity?: number;
  /** Bookings overlapping this slot that are NOT in cancelled status. */
  booked_count?: number;
  is_booked?: boolean;
  /** Day the slot ends when it crosses midnight (S21); absent when it ends the same day. */
  end_date?: string;
  /** Station is present only for services that require an assigned station. */
  station_id?: number;
  station_name?: string;
  /** The station requires a deposit or a payment to book: online, it is booked by hold + payment page. */
  charges_online?: boolean;
  /** QUI-1090 (B6): hora de llegada de un servicio de días (solo en esos servicios). */
  arrival_time?: string | null;
}

@Injectable()
export class AvailabilityService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly businessHoursService: BusinessHoursService,
    private readonly providersService: ProvidersService,
  ) {}

  /**
   * Genera los slots disponibles para un producto/servicio en un rango de fechas.
   * Algoritmo basado en providers: consulta provider_schedules y provider_exceptions.
   */
  async getAvailableSlots(
    product_id: number,
    date_from: string,
    date_to: string,
    options: {
      provider_id?: number;
      product_variant_id?: number;
      station_id?: number;
      include_booked?: boolean;
      /** S10: online booking — with a provider chosen, offer only their preferred station where it is free. */
      prefer_provider_station?: boolean;
      /** QUI-1100: the booking being rescheduled does not occupy its own time. */
      exclude_booking_id?: number;
      prisma?: StorePrismaService;
      /** Ticket B (internal): a hybrid service read through its professionals only. */
      providers_only?: boolean;
    } = {},
  ): Promise<AvailabilitySlot[]> {
    const { provider_id, product_variant_id, station_id, include_booked, prefer_provider_station, exclude_booking_id } = options;
    const queryPrisma = options.prisma ?? this.prisma;
    // 1. Obtener producto con duracion y booking_mode
    const product = await queryPrisma.products.findFirst({
      where: { id: product_id },
      select: {
        id: true,
        store_id: true,
        service_duration_minutes: true,
        buffer_minutes: true,
        booking_mode: true,
        // Ticket B: seats of the service without a professional (null = no limit).
        booking_slot_capacity: true,
        requires_station: true,
        // QUI-1090 (B6): un servicio de días informa su hora de llegada.
        service_duration_unit: true,
        service_pricing_type: true,
        plan_duration_days: true,
        service_arrival_time: true,
      },
    });

    if (!product) return [];

    // Solo los productos con estaciones exigen formato estricto y maximo 62 dias.
    if (product.requires_station) this.assertAvailabilityRange(date_from, date_to);

    // Resolve the store's business-hours master calendar once per call.
    // Empty Map = store never configured their hours (legacy fallback).
    const storeHoursMap = await this.businessHoursService.loadStoreHours(
      product.store_id,
      queryPrisma,
    );
    // Same rule as the booking validator (ServiceAllocationCoordinator): configured store
    // hours decide the open days; `working_days` (Mon-Fri default, no UI) only backs the
    // legacy 08:00-18:00 window of a store that never configured its hours.
    const stationWorkingDays = product.requires_station
      ? storeHoursMap.size > 0
        ? [0, 1, 2, 3, 4, 5, 6]
        : await this.getStoreWorkingDays(product_id, queryPrisma)
      : undefined;

    // Resolve variant-specific duration/buffer if applicable
    let variant: {
      service_duration_minutes: number | null;
      buffer_minutes: number | null;
    } | null = null;
    if (product_variant_id) {
      variant = await queryPrisma.product_variants.findFirst({
        where: { id: product_variant_id, product_id },
        select: { service_duration_minutes: true, buffer_minutes: true },
      });
      // Solo los servicios con estación exigen variante válida; fuera de
      // estación se mantiene el contrato anterior (se ignora y se usa la
      // duración del producto).
      if (!variant && product.requires_station) {
        throw new BadRequestException('La variante no pertenece al servicio solicitado');
      }
    }

    const duration =
      variant?.service_duration_minutes ??
      product.service_duration_minutes ??
      60;
    const buffer = variant?.buffer_minutes ?? product.buffer_minutes ?? 0;
    const isFreeBooking =
      product.booking_mode === booking_mode_enum.free_booking;

    if (product.requires_station) {
      const accepted = exclude_booking_id
        ? await this.acceptedStationBooking(queryPrisma, product, exclude_booking_id)
        : null;
      return this.getStationAvailableSlots(product, date_from, date_to, accepted?.minutes ?? duration, buffer, {
        accepted_station_id: accepted?.stationId,
        provider_id,
        station_id,
        include_booked,
        prefer_provider_station,
        exclude_booking_id,
      }, queryPrisma, stationWorkingDays ?? [1, 2, 3, 4, 5]);
    }

    if (station_id) return [];

    if (provider_id && isFreeBooking) {
      return [];
    }

    // Ticket B (agenda híbrida): without a chosen professional a hybrid service
    // offers the store-hours grid limited by its capacity, and each slot says
    // which professionals are free in it (the person may still pick one).
    // With a professional it follows the `provider_required` path below.
    if (product.booking_mode === booking_mode_enum.hybrid && !provider_id && !options.providers_only) {
      return this.serviceCapacitySlots(product, date_from, date_to, duration, buffer, {
        exclude_booking_id,
        include_booked,
        product_variant_id,
        attachProviders: !options.prisma,
        prisma: queryPrisma,
      });
    }

    let providers: {
      id: number;
      display_name: string;
      avatar_url: string | null;
      allows_concurrent_services?: boolean;
    }[] = [];

    if (!isFreeBooking) {
      const providerWhere: any = {
        is_active: true,
        services: { some: { product_id } },
      };

      if (provider_id) {
        providerWhere.id = provider_id;
      }

      providers = await this.prisma.service_providers.findMany({
        where: providerWhere,
        select: {
          id: true,
          display_name: true,
          avatar_url: true,
          // QUI-1168: a provider with simultaneous services is never busy.
          allows_concurrent_services: true,
        },
      });
    }

    if (isFreeBooking) {
      // Ticket B: a free service with a capacity counts its bookings; without
      // one it keeps the legacy grid with no seats (QUI-1090 B5).
      if (product.booking_slot_capacity != null) {
        return this.serviceCapacitySlots(product, date_from, date_to, duration, buffer, {
          exclude_booking_id,
          include_booked,
          attachProviders: false,
          prisma: queryPrisma,
        });
      }
      return this.withArrivalTime(
        await this.generateGenericSlots(product_id, date_from, date_to, duration, buffer),
        product,
      );
    }

    // provider_required with no active providers offering the service:
    // no generic fallback — store-hour slots with no professional
    // behind them would look bookable and the booking gate would have
    // to reject them later (QUI-969).
    if (providers.length === 0) {
      return [];
    }

    const providerIds = providers.map((p) => p.id);
    // QUI-1168: providers that attend simultaneous services ignore their bookings.
    const concurrentIds = new Set(
      providers.filter((p) => p.allows_concurrent_services === true).map((p) => p.id),
    );

    // 4. Horario semanal efectivo de cada proveedor (Parte 1): el de la
    // tienda si trabaja en él (`uses_store_hours`), o sus bloques propios.
    const schedules = await this.businessHoursService.loadProviderBlocks(providerIds);

    // 5. Obtener excepciones en el rango de fechas
    // S21: a block belongs to the day it starts, so the day before `date_from`
    // can still produce slots that start after midnight inside the range, and
    // bookings of the days around the range can overlap them.
    const scanFrom = addDaysToDateString(date_from, -1);
    const scanTo = addDaysToDateString(date_to, 1);
    const exceptions = await this.prisma.provider_exceptions.findMany({
      where: {
        provider_id: { in: providerIds },
        date: {
          gte: new Date(scanFrom),
          // The day after the range too: a 24 h block continues into it.
          lte: new Date(scanTo),
        },
      },
    });

    // 6. Obtener bookings existentes en el rango que ocupan al profesional.
    // QUI-1060 — también las de varios días que empezaron antes y siguen
    // vigentes, y hasta el día al que llega un servicio que sale en `date_to`.
    // QUI-1151 — una reserva cancelada o de una orden cancelada no ocupa.
    // QUI-1157 — un profesional ocupado con OTRO servicio también está ocupado:
    // se leen sus reservas de cualquier servicio (igual que la validación al
    // guardar), no solo las de este producto.
    const existingBookings = await this.prisma.bookings.findMany({
      where: {
        provider_id: { in: providerIds },
        ...bookingsOverlappingRangeWhere(
          scanFrom,
          addDaysToDateString(date_to, daysReachedBy(duration)),
        ),
        ...occupyingBookingWhere(),
        ...(exclude_booking_id ? { id: { not: exclude_booking_id } } : {}),
      },
      select: {
        date: true,
        end_date: true,
        start_time: true,
        end_time: true,
        provider_id: true,
      },
    });

    // 7. Generar slots por fecha de inicio del bloque y provider
    const slots: AvailabilitySlot[] = [];
    const dates = this.getDatesInRange(scanFrom, date_to);

    // "Ahora" en horario local del store. Se usa SOLO para descartar slots
    // cuyo start_time ya pasó cuando la fecha es hoy — mantiene coherente
    // el calendario de reservas (admin y ecommerce) y el grid de slots.
    const timezone = await resolveStoreTimezone(
      this.prisma,
      product.store_id,
    );
    const nowLocal = localCivil(new Date(), timezone);
    const todayLocal = `${nowLocal.year}-${pad2(nowLocal.month)}-${pad2(nowLocal.day)}`;
    const nowHHMM = `${pad2(nowLocal.hour)}:${pad2(nowLocal.minute)}`;

    // Agrupar datos para acceso rapido
    const schedulesByProvider = new Map<number, typeof schedules>();
    for (const s of schedules) {
      if (!schedulesByProvider.has(s.provider_id)) {
        schedulesByProvider.set(s.provider_id, []);
      }
      schedulesByProvider.get(s.provider_id)!.push(s);
    }

    const exceptionsByProvider = new Map<number, typeof exceptions>();
    for (const e of exceptions) {
      if (!exceptionsByProvider.has(e.provider_id)) {
        exceptionsByProvider.set(e.provider_id, []);
      }
      exceptionsByProvider.get(e.provider_id)!.push(e);
    }

    // Mapa temporal para agrupar providers por slot (date+start+end)
    const slotMap = new Map<
      string,
      {
        date: string;
        start_time: string;
        end_time: string;
        end_date?: string;
        providers: AvailableProvider[];
        is_booked: boolean;
      }
    >();

    for (const currentDate of dates) {
      const dayOfWeek = currentDate.getUTCDay();
      // `dateStr` is the day the BLOCK starts (A5); each slot carries its own date.
      const dateStr = this.formatDate(currentDate);
      const storeCoverage = coverageForDate(storeHoursMap, dayOfWeek);
      if (storeCoverage.length === 0) continue;

      for (const provider of providers) {
        const provSchedules = schedulesByProvider.get(provider.id) || [];
        // Get ALL blocks for this day (supports multiple blocks per day)
        const dayBlocks = provSchedules.filter((s) => s.day_of_week === dayOfWeek);
        if (dayBlocks.length === 0) continue;

        // Verificar excepciones para este provider en este dia
        const provExceptions = exceptionsByProvider.get(provider.id) || [];
        const exception = provExceptions.find(
          (e) => this.formatDate(new Date(e.date)) === dateStr,
        );

        // Si el provider no esta disponible este dia, saltar
        if (exception?.is_unavailable) continue;

        // Blocks of the next day, so a block that ends where the next one
        // starts (24 h + 24 h, 17:00-04:00 + 04:00-...) reads as continuous.
        const nextDate = addDaysToDateString(dateStr, 1);
        const nextException = provExceptions.find(
          (e) => this.formatDate(new Date(e.date)) === nextDate,
        );
        const nextBlocks: ClockWindow[] = nextException?.is_unavailable
          ? []
          : provSchedules
              .filter((s) => s.day_of_week === (dayOfWeek + 1) % 7)
              .map((s) => ({
                start_time: nextException?.custom_start_time || s.start_time,
                end_time: nextException?.custom_end_time || s.end_time,
              }));

        // Process each block for this day
        for (const schedule of dayBlocks) {
          // Determinar horario efectivo (exception overrides entire day if set)
          const effectiveStart =
            exception?.custom_start_time || schedule.start_time;
          const effectiveEnd = exception?.custom_end_time || schedule.end_time;
          const ownBlock = { start_time: effectiveStart, end_time: effectiveEnd };
          // A slot belongs to the block it STARTS in: it may run into the next
          // day's block, but slots starting there are generated by that day.
          const ownEnd = windowSpan(ownBlock).endMin;

          // Intersectar con horario maestro de la tienda
          const clamps = intersectSpans(
            continuousSpan(ownBlock, nextBlocks),
            storeCoverage,
          );

          for (const clamp of clamps) {
            // QUI-1123 r4: the grid of the service plus an entry every 30 min
            // (additive), each whole span inside the provider's schedule; a long
            // service (>= 12 h, QUI-1155) only needs its START inside the clamp
            // and runs its whole duration from there.
            for (const slot of this.generateSlotSpans(clamp, duration, { buffer })) {
              if (slot.startMin >= ownEnd) continue;
              const expanded = this.expandSlot(dateStr, slot);
              if (expanded.date < date_from || expanded.date > date_to) continue;
              // Filtra los slots cuyo start_time ya pasó (solo HOY). Comparación
              // lexicográfica válida porque `HH:mm` está zero-padded.
              if (expanded.date === todayLocal && expanded.start_time < nowHHMM) continue;

              // Verificar si este provider ya tiene booking que se superpone con este slot.
              // Intervalos semiabiertos estrictos: reservas pegadas (8:00-8:20 + slot
              // 8:20-8:40) NO se bloquean. Las reservas nocturnas se comparan por su
              // intervalo real (`end_date`).
              // QUI-1123 r4: only an entry added by the 30 min step is padded
              // with the buffer; the grid of the service keeps its check.
              const providerBooked = !concurrentIds.has(provider.id) && existingBookings.some(
                (b) =>
                  b.provider_id === provider.id &&
                  spansOverlap(bookingMinuteSpan(b, dateStr), entryOccupancySpan(slot, buffer)),
              );

              if (providerBooked) {
                // The slot is blocked by an existing booking on this provider.
                // We still emit it (with total_available=0 and is_booked=true)
                // so the ecommerce UI can render it in red with an X and the
                // customer sees WHY that time is not selectable.
                const blockedKey = `${expanded.date}|${expanded.start_time}|${expanded.end_time}`;
                if (!slotMap.has(blockedKey)) {
                  slotMap.set(blockedKey, {
                    ...expanded,
                    providers: [],
                    is_booked: true,
                  });
                }
                continue;
              }

              const key = `${expanded.date}|${expanded.start_time}|${expanded.end_time}`;
              if (!slotMap.has(key)) {
                slotMap.set(key, {
                  ...expanded,
                  providers: [],
                  is_booked: false,
                });
              }
              const entry = slotMap.get(key)!;
              // QUI-1060 — un profesional libre deja el horario disponible aunque
              // otro profesional anterior lo tuviera ocupado.
              entry.is_booked = false;
              entry.providers.push({
                id: provider.id,
                display_name: provider.display_name || '',
                avatar_url: provider.avatar_url,
              });
            }
          }
        }
      }
    }

    // Convertir mapa a array ordenado
    for (const entry of slotMap.values()) {
      // Si `include_booked === false`, descartamos los slots que
      // quedaron marcados como `is_booked: true` así el caller
      // (ej. el modal de reagendar del admin) solo ve huecos libres.
      // Por defecto (`true`), conservamos todos para que el frontend
      // pueda mostrar la franja completa con OCUPADO标记.
      if (include_booked === false && entry.is_booked) continue;
      slots.push({
        date: entry.date,
        start_time: entry.start_time,
        end_time: entry.end_time,
        ...(entry.end_date ? { end_date: entry.end_date } : {}),
        available_providers: entry.providers,
        total_available: entry.providers.length,
        is_booked: entry.is_booked,
      });
    }

    // Ordenar por fecha y hora
    slots.sort((a, b) => {
      const dateCompare = a.date.localeCompare(b.date);
      if (dateCompare !== 0) return dateCompare;
      return a.start_time.localeCompare(b.start_time);
    });

    // NOTE (QUI-969): no generic fallback here. When the providers
    // offering this service have no schedules covering the range, the
    // truthful answer is "no availability" — generic store-hour slots
    // used to appear bookable with no professional behind them.
    return this.withArrivalTime(slots, product);
  }

  /**
   * QUI-1090 (B6): un servicio de uno o más días se reserva por fecha. Cada
   * fecha ofrecida lleva `arrival_time` (la hora de llegada configurada, o
   * null) para que la página pública muestre fecha + llegada en vez de franjas.
   * Los servicios de horas no cambian.
   */
  private withArrivalTime(
    slots: AvailabilitySlot[],
    product: {
      service_duration_minutes: number | null;
      service_duration_unit?: string | null;
      service_pricing_type?: string | null;
      plan_duration_days: number | null;
      service_arrival_time: string | null;
    },
  ): AvailabilitySlot[] {
    if (dayLongServiceMinutes(product) == null) return slots;
    const arrival = product.service_arrival_time ?? null;
    return slots.map((slot) => ({ ...slot, arrival_time: arrival }));
  }

  /**
   * Ticket B (agenda híbrida) — slots of a service booked without a
   * professional (free with a capacity, or hybrid): the store-hours grid of
   * `generateGenericSlots`, each slot taking at most `booking_slot_capacity`
   * bookings of this service at the same time (null = no limit). The booking
   * being rescheduled does not take its own seat, so its time stays offered.
   * `attachProviders` lists the professionals free in each slot (hybrid).
   */
  private async serviceCapacitySlots(
    product: {
      id: number;
      booking_slot_capacity: number | null;
      service_duration_minutes: number | null;
      service_duration_unit?: string | null;
      service_pricing_type?: string | null;
      plan_duration_days: number | null;
      service_arrival_time: string | null;
    },
    date_from: string,
    date_to: string,
    duration: number,
    buffer: number,
    options: {
      exclude_booking_id?: number;
      include_booked?: boolean;
      product_variant_id?: number;
      attachProviders: boolean;
      prisma: StorePrismaService;
    },
  ): Promise<AvailabilitySlot[]> {
    const generic = await this.generateGenericSlots(product.id, date_from, date_to, duration, buffer, options.prisma);
    const capacity = product.booking_slot_capacity;

    let freeProvidersFor: ((slot: AvailabilitySlot) => AvailableProvider[]) | null = null;
    if (options.attachProviders) {
      const providerSlots = await this.getAvailableSlots(product.id, date_from, date_to, {
        product_variant_id: options.product_variant_id,
        exclude_booking_id: options.exclude_booking_id,
        include_booked: false,
        providers_only: true,
      });
      freeProvidersFor = this.freeProvidersByContainment(providerSlots);
    }

    const bookings =
      capacity == null
        ? []
        : await options.prisma.bookings.findMany({
            where: {
              product_id: product.id,
              ...bookingsOverlappingRangeWhere(
                addDaysToDateString(date_from, -1),
                addDaysToDateString(date_to, daysReachedBy(duration)),
              ),
              ...occupyingBookingWhere(),
              ...(options.exclude_booking_id ? { id: { not: options.exclude_booking_id } } : {}),
            },
            select: { date: true, end_date: true, start_time: true, end_time: true },
          });

    const slots: AvailabilitySlot[] = [];
    for (const slot of generic) {
      const available_providers = freeProvidersFor?.(slot) ?? [];
      if (capacity == null) {
        slots.push({ ...slot, available_providers });
        continue;
      }
      const span = this.slotSpanFor(slot.start_time, slot.end_time, slot.date, slot.end_date);
      const booked = peakOverlap(
        bookings.map((b) => bookingMinuteSpan(b, slot.date)),
        span,
      );
      const remaining = Math.max(0, capacity - booked);
      if (remaining === 0 && options.include_booked === false) continue;
      const { unlimited: _unlimited, ...limited } = slot;
      slots.push({
        ...limited,
        available_providers,
        total_available: remaining,
        total_capacity: capacity,
        booked_count: booked,
        is_booked: remaining === 0,
      });
    }
    return this.withArrivalTime(slots, product);
  }

  /**
   * Ticket B (P2-3) — which professionals are free during a store-grid slot.
   * Their own grid may start at another time than the store (store 08:00,
   * professional 09:15), so an exact `date|start|end` match would leave the
   * hour without anybody. A professional is free in a slot when the slot lies
   * inside the union of that professional's free slots (back-to-back ones
   * merge). An exact match is still contained, so aligned grids are unchanged.
   */
  private freeProvidersByContainment(
    providerSlots: AvailabilitySlot[],
  ): (slot: AvailabilitySlot) => AvailableProvider[] {
    const absoluteSpan = (slot: AvailabilitySlot): Span => {
      const span = this.slotSpanFor(slot.start_time, slot.end_time, slot.date, slot.end_date);
      const dayStart = Date.parse(`${slot.date.slice(0, 10)}T00:00:00.000Z`) / 60000;
      return { startMin: dayStart + span.startMin, endMin: dayStart + span.endMin };
    };
    const byProvider = new Map<number, { provider: AvailableProvider; spans: Span[] }>();
    for (const slot of providerSlots) {
      const span = absoluteSpan(slot);
      for (const provider of slot.available_providers ?? []) {
        const entry = byProvider.get(provider.id) ?? { provider, spans: [] };
        entry.spans.push(span);
        byProvider.set(provider.id, entry);
      }
    }
    const merged = [...byProvider.values()].map(({ provider, spans }) => {
      const sorted = [...spans].sort((a, b) => a.startMin - b.startMin);
      const runs: Span[] = [];
      for (const span of sorted) {
        const last = runs[runs.length - 1];
        if (last && span.startMin <= last.endMin) last.endMin = Math.max(last.endMin, span.endMin);
        else runs.push({ ...span });
      }
      return { provider, runs };
    });
    return (slot) => {
      const span = absoluteSpan(slot);
      return merged
        .filter(({ runs }) => runs.some((run) => run.startMin <= span.startMin && run.endMin >= span.endMin))
        .map(({ provider }) => provider);
    };
  }

  /**
   * Ticket B (agenda híbrida) — a booking without a professional of a free
   * service with a capacity, or of a hybrid service: it starts inside the
   * store hours (when the store configured them; a service of days keeps its
   * arrival time) and the service has a free seat at that time.
   */
  private async serviceSlotFits(
    product: { id: number; store_id: number; booking_slot_capacity: number | null },
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    end_date?: string | null,
  ): Promise<boolean> {
    const dateStr = date.slice(0, 10);
    const slot = this.slotSpanFor(start_time, end_time, dateStr, end_date);
    if (!isMultiDaySpan(slot.endMin - slot.startMin)) {
      const storeHoursMap = await this.businessHoursService.loadStoreHours(product.store_id);
      if (storeHoursMap.size > 0) {
        const coverage = coverageForDate(storeHoursMap, new Date(`${dateStr}T00:00:00.000Z`).getUTCDay());
        if (!startsWithinSpans(coverage, slot.startMin)) return false;
      }
    }
    return this.serviceHasSeat(this.prisma, product, date, start_time, end_time, exclude_booking_id, end_date);
  }

  /**
   * Ticket B (P2-2) — the seat count alone of `serviceSlotFits`, read through
   * `db`. The booking writer calls it with its serializable transaction right
   * before inserting, so two channels racing for the last seat cannot both
   * take it (the same re-check the professional path already does).
   */
  async serviceHasSeat(
    db: Pick<Prisma.TransactionClient, 'bookings'>,
    product: { id: number; booking_slot_capacity: number | null },
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    end_date?: string | null,
  ): Promise<boolean> {
    const capacity = product.booking_slot_capacity;
    if (capacity == null) return true;
    const dateStr = date.slice(0, 10);
    const slot = this.slotSpanFor(start_time, end_time, dateStr, end_date);
    const bookings = await db.bookings.findMany({
      where: {
        product_id: product.id,
        ...bookingsOverlappingRangeWhere(
          addDaysToDateString(dateStr, -1),
          addDaysToDateString(dateStr, Math.max(1, Math.ceil(slot.endMin / 1440))),
        ),
        ...occupyingBookingWhere(),
        ...(exclude_booking_id ? { id: { not: exclude_booking_id } } : {}),
      },
      select: { date: true, end_date: true, start_time: true, end_time: true },
    });
    return peakOverlap(bookings.map((b) => bookingMinuteSpan(b, dateStr)), slot) < capacity;
  }

  /**
   * QUI-1413 — booking of a station's own service that is being moved: it keeps its station, even when the
   * station stopped selling that service, and its own length. Null for any other booking.
   */
  private async acceptedStationBooking(
    prisma: StorePrismaService,
    product: { id: number; store_id: number },
    bookingId: number,
  ): Promise<{ stationId: number; minutes: number | null } | null> {
    const allocation = await prisma.service_allocations.findFirst({
      where: { store_id: product.store_id, booking_id: bookingId },
      orderBy: { id: 'desc' },
      select: {
        station_id: true,
        station_terms: true,
        booking: { select: { date: true, end_date: true, start_time: true, end_time: true, is_open_ended: true } },
      },
    });
    if (!allocation || !termsBelongTo(allocation.station_terms, product.id)) return null;
    const { booking } = allocation;
    const span = booking && !booking.is_open_ended ? bookingMinuteSpan(booking, this.formatDate(booking.date)) : null;
    return {
      stationId: allocation.station_id,
      minutes: span ? span.endMin - span.startMin : termsDurationMinutes(allocation.station_terms),
    };
  }

  /**
   * Station-required services use the intersection of store, station and
   * provider calendars. Occupancy is read from allocations (the durable
   * resource contract); legacy bookings remain a provider-side fallback
   * while existing reservations are reconciled by the reservation writer.
   */
  private async getStationAvailableSlots(
    product: { id: number; store_id: number; booking_mode?: booking_mode_enum | null },
    dateFrom: string,
    dateTo: string,
    duration: number,
    buffer: number,
    options: {
      provider_id?: number;
      station_id?: number;
      include_booked?: boolean;
      prefer_provider_station?: boolean;
      exclude_booking_id?: number;
      /** Station of the booking being moved: offered even without its link to the service. */
      accepted_station_id?: number;
    },
    prisma: StorePrismaService = this.prisma,
    workingDays: number[] = [1, 2, 3, 4, 5],
  ): Promise<AvailabilitySlot[]> {
    const { provider_id, station_id, include_booked, prefer_provider_station, exclude_booking_id, accepted_station_id } = options;
    const stationServices = await prisma.service_station_services.findMany({
      where: { store_id: product.store_id, product_id: product.id },
      select: { station_id: true },
    });
    const stations = await prisma.service_stations.findMany({
      where: {
        store_id: product.store_id,
        status: 'active',
        id: {
          in: [...stationServices.map((relation) => relation.station_id), ...(accepted_station_id ? [accepted_station_id] : [])]
            .filter((id) => !station_id || id === station_id),
        },
      },
      select: { id: true, name: true, capacity: true, deposit_policy: true, booking_prepay_mode: true },
      orderBy: { id: 'asc' },
    });
    if (!stations.length) return [];
    const stationIds = stations.map((station) => station.id);
    const stationProviders = await prisma.service_station_providers.findMany({
      where: { store_id: product.store_id, station_id: { in: stationIds } },
      select: { station_id: true, provider_id: true },
    });
    const providers = await prisma.service_providers.findMany({
      where: {
        is_active: true,
        services: { some: { product_id: product.id } },
        id: {
          in: stationProviders
            .map((row) => row.provider_id)
            .filter((id) => !provider_id || id === provider_id),
        },
      },
      // Cast: `default_station_id` joins the generated client with migration 20261115090000.
      select: { id: true, display_name: true, avatar_url: true, default_station_id: true, allows_concurrent_services: true } as Prisma.service_providersSelect,
    }) as Array<{ id: number; display_name: string | null; avatar_url: string | null; default_station_id?: number | null; allows_concurrent_services?: boolean }>;
    // A13: a station without providers (e.g. a cava) has its own online slots unless
    // the service demands a provider. A provider filter always needs providers.
    // S11: with `free_booking` a station that HAS linked providers must still offer
    // provider-less slots (the professional is optional); its provider slots are added
    // on top so the customer can still pick one.
    const isFreeBooking = product.booking_mode === booking_mode_enum.free_booking;
    const stationOnlyIds = new Set<number>(
      product.booking_mode === booking_mode_enum.provider_required || provider_id
        ? []
        : stations
            .filter((station) => isFreeBooking || !stationProviders.some((row) => row.station_id === station.id))
            .map((station) => station.id),
    );
    const stationsWithProviders = new Set<number>(stationProviders.map((row) => row.station_id));
    if (!providers.length && stationOnlyIds.size === 0) return [];

    const compatibleProviders = new Map<number, typeof providers>();
    for (const station of stations) {
      const stationProviderIds = new Set(
        stationProviders.filter((row) => row.station_id === station.id).map((row) => row.provider_id),
      );
      compatibleProviders.set(station.id, providers.filter((provider) => stationProviderIds.has(provider.id)));
    }
    const providerIds = providers.map((provider) => provider.id);
    const schedules = await this.businessHoursService.loadProviderBlocks(providerIds, prisma);
    // S21: blocks belong to the day they start; scan one day before and after the range.
    const scanFrom = addDaysToDateString(dateFrom, -1);
    const scanTo = addDaysToDateString(dateTo, 1);
    const providerExceptions = await prisma.provider_exceptions.findMany({
      where: { provider_id: { in: providerIds }, date: { gte: new Date(scanFrom), lte: new Date(scanTo) } },
    });
    const stationSchedules = await prisma.service_station_schedules.findMany({
      where: { store_id: product.store_id, station_id: { in: stationIds }, is_active: true },
    });
    const stationsWithSchedule = new Set(stationSchedules.map((row) => row.station_id));
    const stationExceptions = await prisma.service_station_exceptions.findMany({
      where: {
        store_id: product.store_id,
        station_id: { in: stationIds },
        // The date range is store-local while these columns are UTC instants;
        // the two-day pad safely covers every supported IANA offset/DST edge.
        // QUI-1060: plus the service duration, so a multi-day slot leaving on
        // `dateTo` sees an exception on any of the days it runs through.
        start_at: { lt: new Date(new Date(`${dateTo}T23:59:59.999Z`).getTime() + 2 * 86_400_000 + Math.max(0, duration) * 60_000) },
        end_at: { gt: new Date(new Date(`${dateFrom}T00:00:00.000Z`).getTime() - 2 * 86_400_000) },
      },
    });
    const now = new Date();
    const allocations = await prisma.service_allocations.findMany({
      where: {
        store_id: product.store_id,
        state: { in: ['held', 'payment_pending', 'confirmed', 'in_service'] },
        AND: [
          { OR: [{ station_id: { in: stationIds } }, { provider_id: { in: providerIds } }] },
          { OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
          // QUI-1151: the allocation of a cancelled booking (or of a cancelled order) is free.
          ALLOCATION_OF_OCCUPYING_BOOKING,
          // QUI-1100: the booking being rescheduled frees its own station time.
          ...(exclude_booking_id ? [allocationNotOfBooking(exclude_booking_id)] : []),
        ],
      },
      select: { station_id: true, provider_id: true, start_at: true, end_at: true },
    });
    // QUI-1060 — también las reservas de varios días ya iniciadas y las que
    // empiezan dentro del tramo de un servicio que sale en `dateTo`.
    const existingBookings = await prisma.bookings.findMany({
      where: {
        store_id: product.store_id,
        provider_id: { in: providerIds },
        ...bookingsOverlappingRangeWhere(scanFrom, addDaysToDateString(dateTo, daysReachedBy(duration))),
        ...occupyingBookingWhere(),
        ...(exclude_booking_id ? { id: { not: exclude_booking_id } } : {}),
      },
      select: { date: true, end_date: true, start_time: true, end_time: true, provider_id: true, expires_at: true },
    });
    const configuredHours = await this.businessHoursService.loadStoreHours(product.store_id, prisma);
    // A store that never configured its hours keeps the legacy 08:00-18:00 window.
    const storeHours: Map<number, ClockWindow[]> = configuredHours.size === 0
      ? new Map(Array.from({ length: 7 }, (_, day) => [day, [{ start_time: '08:00', end_time: '18:00' }]] as [number, ClockWindow[]]))
      : configuredHours;
    const timezone = await resolveStoreTimezone(prisma, product.store_id);
    const nowLocal = localCivil(now, timezone);
    const today = `${nowLocal.year}-${pad2(nowLocal.month)}-${pad2(nowLocal.day)}`;
    const nowHHMM = `${pad2(nowLocal.hour)}:${pad2(nowLocal.minute)}`;
    // A block belongs to the day it starts (A5): scan from the day before the range.
    const dates = this.getDatesInRange(scanFrom, dateTo);
    const slotMap = new Map<string, AvailabilitySlot>();
    const instantAt = (day: string, minutes: number) => {
      const target = addDaysToDateString(day, Math.floor(minutes / 1440));
      const minuteOfDay = minutes % 1440;
      return zonedWallClockToUtc(
        Number(target.slice(0, 4)),
        Number(target.slice(5, 7)),
        Number(target.slice(8, 10)),
        Math.floor(minuteOfDay / 60),
        minuteOfDay % 60,
        0,
        0,
        timezone,
      );
    };

    for (const date of dates) {
      const dateStr = this.formatDate(date);
      const nextDateStr = addDaysToDateString(dateStr, 1);
      const weekday = date.getUTCDay();
      const nextWeekday = (weekday + 1) % 7;
      const storeCoverage = coverageForDate(storeHours, weekday);
      for (const station of stations) {
        // D2: a station that has its own schedule is governed by it, even where the store hours
        // (configured or the legacy working-days fallback) do not cover it; same as the validator.
        const ownScheduleGoverns = stationsWithSchedule.has(station.id);
        if (!ownScheduleGoverns && (!workingDays.includes(weekday) || !storeCoverage.length)) continue;
        const stationBlocks = stationSchedules.filter((row) => row.station_id === station.id && row.weekday === weekday);
        if (!stationBlocks.length) continue;
        const nextStationBlocks = stationSchedules
          .filter((row) => row.station_id === station.id && row.weekday === nextWeekday)
          .map((row) => ({ start_time: row.start_time, end_time: row.end_time }));
        // Exceptions are instants: overlap is decided per slot below.
        const stationDayExceptions = stationExceptions.filter((exception) => exception.station_id === station.id);
        const stationWindows = stationBlocks.flatMap((block) => {
          const ownBlock = { start_time: block.start_time, end_time: block.end_time };
          const ownEnd = windowSpan(ownBlock).endMin;
          const chained = continuousSpan(ownBlock, nextStationBlocks);
          const spans = ownScheduleGoverns
            ? [chained]
            : intersectSpans(chained, storeCoverage);
          return spans.map((span) => ({ ...span, ownEnd }));
        });
        if (!stationWindows.length) continue;

        const emit = (
          slot: Span,
          providerOf: { id: number; display_name: string | null; avatar_url: string | null } | null,
          busy: boolean,
        ) => {
          const expanded = this.expandSlot(dateStr, slot);
          const key = `${station.id}|${expanded.date}|${expanded.start_time}|${expanded.end_time}`;
          let result = slotMap.get(key);
          if (!result) {
            result = {
              station_id: station.id,
              station_name: station.name,
              charges_online: stationChargesOnline(station),
              ...expanded,
              available_providers: [],
              total_available: 0,
              total_capacity: providerOf ? (compatibleProviders.get(station.id)?.length ?? 0) : 1,
              is_booked: busy,
            };
            slotMap.set(key, result);
          }
          if (!busy && providerOf && !result.available_providers.some((item) => item.id === providerOf.id)) {
            result.available_providers.push({ id: providerOf.id, display_name: providerOf.display_name || '', avatar_url: providerOf.avatar_url });
            result.total_available = result.available_providers.length;
          }
          // A station without providers has a single seat: free means 1 available.
          if (!busy && !providerOf) result.total_available = 1;
          if (busy) result.is_booked = true;
        };
        const inRange = (slot: Span) => {
          const expanded = this.expandSlot(dateStr, slot);
          if (expanded.date < dateFrom || expanded.date > dateTo) return false;
          // Past slots of today are skipped (compared on the store-local clock).
          return !(expanded.date === today && expanded.start_time < nowHHMM);
        };
        // QUI-1123 r3/r4: the slot is checked up to `end + buffer`, the interval
        // the booking validator (ServiceAllocationCoordinator) reserves.
        const stationBusyAt = (slot: Span) => {
          const slotStart = instantAt(dateStr, slot.startMin);
          const slotEnd = instantAt(dateStr, slot.endMin + occupancyPadMinutes(buffer));
          return {
            slotStart,
            slotEnd,
            exceptionBlocked: stationDayExceptions.some((exception) => new Date(exception.start_at) < slotEnd && new Date(exception.end_at) > slotStart),
            stationBusy: allocations.some((allocation) => allocation.station_id === station.id && allocation.start_at < slotEnd && allocation.end_at > slotStart),
          };
        };

        // QUI-1123 r4 P1-2: like ServiceAllocationCoordinator, `duration + buffer`
        // must fit the station (and provider) window; a long service (>= 12 h)
        // only by its entry.
        const stationEntries: EntrySpanOptions = { buffer, fitTail: occupancyPadMinutes(buffer) };

        if (stationOnlyIds.has(station.id)) {
          for (const window of stationWindows) {
            for (const slot of this.generateSlotSpans(window, duration, stationEntries)) {
              if (slot.startMin >= window.ownEnd) continue;
              if (!inRange(slot)) continue;
              const { exceptionBlocked, stationBusy } = stationBusyAt(slot);
              if (exceptionBlocked) continue;
              if (stationBusy && include_booked === false) continue;
              emit(slot, null, stationBusy);
            }
          }
          if (!(isFreeBooking && stationsWithProviders.has(station.id))) continue;
        }

        for (const provider of compatibleProviders.get(station.id) ?? []) {
          const providerBlocks = schedules.filter((row) => row.provider_id === provider.id && row.day_of_week === weekday);
          const providerException = providerExceptions.find((row) => row.provider_id === provider.id && this.formatDate(new Date(row.date)) === dateStr);
          if (!providerBlocks.length || providerException?.is_unavailable) continue;
          const nextProviderException = providerExceptions.find(
            (row) => row.provider_id === provider.id && this.formatDate(new Date(row.date)) === nextDateStr,
          );
          const nextProviderBlocks = nextProviderException?.is_unavailable
            ? []
            : schedules
                .filter((row) => row.provider_id === provider.id && row.day_of_week === nextWeekday)
                .map((row) => ({
                  start_time: nextProviderException?.custom_start_time ?? row.start_time,
                  end_time: nextProviderException?.custom_end_time ?? row.end_time,
                }));
          for (const stationWindow of stationWindows) {
            for (const providerBlock of providerBlocks) {
              const effectiveStart = providerException?.custom_start_time ?? providerBlock.start_time;
              const effectiveEnd = providerException?.custom_end_time ?? providerBlock.end_time;
              const ownProviderBlock = { start_time: effectiveStart, end_time: effectiveEnd };
              const ownProviderEnd = windowSpan(ownProviderBlock).endMin;
              const chainedProvider = continuousSpan(ownProviderBlock, nextProviderBlocks);
              const providerWindows = ownScheduleGoverns
                ? [chainedProvider]
                : intersectSpans(chainedProvider, storeCoverage);
              const ownEnd = Math.min(stationWindow.ownEnd, ownProviderEnd);
              for (const providerWindow of providerWindows) {
                const window: Span = {
                  startMin: Math.max(stationWindow.startMin, providerWindow.startMin),
                  endMin: Math.min(stationWindow.endMin, providerWindow.endMin),
                };
                if (window.endMin <= window.startMin) continue;
                // QUI-1123 r4: the grid of the service plus an entry every 30 min
                // (fitting both windows with the buffer; a long service, QUI-1155,
                // only by its START); the whole span is checked for occupancy below.
                for (const slot of this.generateSlotSpans(window, duration, stationEntries)) {
                  if (slot.startMin >= ownEnd) continue;
                  if (!inRange(slot)) continue;
                  const { slotStart, slotEnd, exceptionBlocked, stationBusy } = stationBusyAt(slot);
                  if (exceptionBlocked) continue;
                  // QUI-1168: a provider with simultaneous services is never busy;
                  // the station occupancy (`stationBusy`) still applies.
                  const providerBusy = !provider.allows_concurrent_services && (allocations.some((allocation) => allocation.provider_id === provider.id && allocation.start_at < slotEnd && allocation.end_at > slotStart)
                    || existingBookings.some((booking) => booking.provider_id === provider.id && (!booking.expires_at || booking.expires_at > now) && spansOverlap(bookingMinuteSpan(booking, dateStr), entryOccupancySpan(slot, buffer))));
                  const busy = stationBusy || providerBusy;
                  if (busy && include_booked === false) continue;
                  emit(slot, provider, busy);
                }
              }
            }
          }
        }
      }
    }
    const result = [...slotMap.values()]
      .map((slot) => ({ ...slot, is_booked: slot.total_available === 0 }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time) || (a.station_id ?? 0) - (b.station_id ?? 0));
    const preferredId = prefer_provider_station && provider_id
      ? providers.find((provider) => provider.id === provider_id)?.default_station_id
      : null;
    return preferredId ? this.keepPreferredStation(result, preferredId) : result;
  }

  /**
   * S10 (D3): where the provider's preferred station is free at a time, that time offers only
   * it (the station is chosen for the customer); where it is busy or absent, every compatible
   * station stays, as before.
   */
  private keepPreferredStation(slots: AvailabilitySlot[], preferredId: number): AvailabilitySlot[] {
    const timeKey = (slot: AvailabilitySlot) => `${slot.date}|${slot.start_time}|${slot.end_time}`;
    const preferredFree = new Set(
      slots.filter((slot) => slot.station_id === preferredId && !slot.is_booked).map(timeKey),
    );
    return slots.filter((slot) => !preferredFree.has(timeKey(slot)) || slot.station_id === preferredId);
  }

  /**
   * Verifica si un slot especifico esta disponible
   */
  async isSlotAvailable(
    product_id: number,
    date: string,
    start_time: string,
    end_time: string,
    provider_id?: number,
    exclude_booking_id?: number,
    /**
     * QUI-1060 — day the slot ends (`YYYY-MM-DD`). Required to tell a multi-day
     * slot (`09:00 → 09:00` two days later) from a same-time overnight one.
     */
    end_date?: string | null,
  ): Promise<boolean> {
    // Obtener booking_mode del producto
    const product = await this.prisma.products.findFirst({
      where: { id: product_id },
      select: { id: true, store_id: true, booking_mode: true, booking_slot_capacity: true },
    });

    if (!product) return false;

    // free_booking siempre esta disponible, salvo que el servicio tenga cupos (Ticket B).
    if (product.booking_mode === booking_mode_enum.free_booking) {
      if (product.booking_slot_capacity == null) return true;
      return this.serviceSlotFits(product, date, start_time, end_time, exclude_booking_id, end_date);
    }

    // Ticket B (agenda híbrida): without a professional the service capacity
    // decides; with one, the professional's agenda (below) does.
    if (product.booking_mode === booking_mode_enum.hybrid && !provider_id) {
      return this.serviceSlotFits(product, date, start_time, end_time, exclude_booking_id, end_date);
    }

    if (provider_id) {
      // Verificar solo este provider
      return this.isProviderAvailableForSlot(
        provider_id,
        product_id,
        date,
        start_time,
        end_time,
        exclude_booking_id,
        end_date,
      );
    }

    // Verificar si ALGUN provider esta disponible
    const availableProviders = await this.getAvailableProvidersForSlot(
      product_id,
      date,
      start_time,
      end_time,
      exclude_booking_id,
      end_date,
    );
    return availableProviders.length > 0;
  }

  /**
   * Retorna la lista de providers disponibles para un slot especifico
   */
  async getAvailableProvidersForSlot(
    product_id: number,
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    /** QUI-1060 — day the slot ends; see `isSlotAvailable`. */
    end_date?: string | null,
  ): Promise<AvailableProvider[]> {
    const targetDate = new Date(date);
    const dayOfWeek = targetDate.getUTCDay();
    const dateStr = this.formatDate(targetDate);

    // Resolve the store_id from the product so we can consult the master
    // business-hours calendar. The store-hours window is the upper bound:
    // a provider can't be available if the venue is closed that day.
    const product = await this.prisma.products.findFirst({
      where: { id: product_id },
      select: { store_id: true, requires_station: true },
    });
    if (!product) return [];
    const storeHoursMap = await this.businessHoursService.loadStoreHours(
      product.store_id,
    );
    const storeCoverage = coverageForDate(storeHoursMap, dayOfWeek);
    // No business-hours coverage for this day → store closed → no providers available.
    if (storeCoverage.length === 0) return [];
    const slot = this.slotSpanFor(start_time, end_time, dateStr, end_date);

    // Obtener providers activos que ofrecen este servicio. Hotfix STATION_012: with a
    // station, only those linked to a station that offers it can take the booking
    // (auto-assignment, "who is free" and the slot check all read this list).
    const providers = await this.prisma.service_providers.findMany({
      where: {
        is_active: true,
        services: { some: { product_id } },
        ...(product.requires_station ? providersAtServingStationWhere(product.store_id, product_id) : {}),
      },
      select: { id: true, display_name: true, avatar_url: true },
    });

    const available: AvailableProvider[] = [];

    for (const provider of providers) {
      if (
        !(await this.providerFitsSlot(
          provider.id,
          dateStr,
          dayOfWeek,
          slot,
          storeCoverage,
          exclude_booking_id,
        ))
      ) {
        continue;
      }
      available.push({
        id: provider.id,
        display_name: provider.display_name || '',
        avatar_url: provider.avatar_url,
      });
    }

    return available;
  }

  /**
   * Ticket A r2 (PR #1701) — agenda of a package of N days that requires a
   * professional (no departure): it runs N x 24 h, through nights outside any
   * working window, so only the professional's own bookings over the real span
   * (`date start_time` → `end_date end_time`) can block it; the working hours do
   * not (the entry may be 00:00 when the service has no arrival time). Read in
   * the opposite direction, the booking it saves keeps the professional busy on
   * every day of the package (`isProviderAvailableForSlot` reads multi-day
   * bookings by their real interval).
   */
  async isProviderFreeForSpan(
    provider_id: number,
    product_id: number,
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    end_date?: string | null,
  ): Promise<boolean> {
    const assignment = await this.prisma.provider_services.findFirst({
      where: { provider_id, product_id },
    });
    if (!assignment) return false;
    const dateStr = this.formatDate(new Date(date));
    return this.providerHasNoBookingOverlap(
      provider_id,
      dateStr,
      this.slotSpanFor(start_time, end_time, dateStr, end_date),
      exclude_booking_id,
    );
  }

  /** Ticket A r2 — active professionals of the service free over the package span; see `isProviderFreeForSpan`. */
  async getProvidersFreeForSpan(
    product_id: number,
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    end_date?: string | null,
  ): Promise<AvailableProvider[]> {
    const dateStr = this.formatDate(new Date(date));
    const slot = this.slotSpanFor(start_time, end_time, dateStr, end_date);
    const providers = await this.prisma.service_providers.findMany({
      where: { is_active: true, services: { some: { product_id } } },
      select: { id: true, display_name: true, avatar_url: true },
    });
    const free: AvailableProvider[] = [];
    for (const provider of providers) {
      if (!(await this.providerHasNoBookingOverlap(provider.id, dateStr, slot, exclude_booking_id))) continue;
      free.push({ id: provider.id, display_name: provider.display_name || '', avatar_url: provider.avatar_url });
    }
    return free;
  }

  /**
   * Valida que el cliente no tenga reservas superpuestas
   */
  async validateNoOverlapForCustomer(
    customer_id: number,
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
  ): Promise<void> {
    // DISABLED — el check de overlap por cliente estaba bloqueando
    // casos legítimos como "el cliente reserva para sí mismo Y para un
    // familiar en el mismo horario" (ej. padre e hijo en paralelo)
    // o auto-reagendadas que se solapan temporalmente durante el flujo.
    // El doble-booking real lo evita `isProviderAvailableForSlot`
    // a nivel de provider — si el provider está ocupado a esa hora,
    // no hay slots disponibles. El check por cliente era ruido de UX.
    //
    // Si en el futuro se quiere reintroducir, considerar:
    //   - Solo para el MISMO logged-in user (no para guest checkout
    //     donde "el mismo customer" puede ser ambiguo)
    //   - Permitir solapamiento entre customer_id distintos
    //     (reservas para familiares con el mismo email)
    void customer_id;
    void date;
    void start_time;
    void end_time;
    void exclude_booking_id;
    return;
  }

  // --- Helpers privados ---

  private async isProviderAvailableForSlot(
    provider_id: number,
    product_id: number,
    date: string,
    start_time: string,
    end_time: string,
    exclude_booking_id?: number,
    end_date?: string | null,
  ): Promise<boolean> {
    const targetDate = new Date(date);
    const dayOfWeek = targetDate.getUTCDay();

    // Verificar que el provider ofrece este servicio
    const assignment = await this.prisma.provider_services.findFirst({
      where: { provider_id, product_id },
    });

    if (!assignment) return false;

    const product = await this.prisma.products.findFirst({
      where: { id: product_id },
      select: { store_id: true },
    });
    if (!product) return false;
    const storeHoursMap = await this.businessHoursService.loadStoreHours(
      product.store_id,
    );
    const storeCoverage = coverageForDate(storeHoursMap, dayOfWeek);

    const dateStr = this.formatDate(targetDate);
    return this.providerFitsSlot(
      provider_id,
      dateStr,
      dayOfWeek,
      this.slotSpanFor(start_time, end_time, dateStr, end_date),
      storeCoverage,
      exclude_booking_id,
    );
  }

  /**
   * Slot span in minutes from 00:00 of its start day; `end <= start` ends the
   * next day. QUI-1060: an explicit `end_date` two or more days later (a
   * multi-day service) places the end on that day.
   */
  private slotSpanFor(
    start_time: string,
    end_time: string,
    date?: string,
    end_date?: string | null,
  ): Span {
    const startMin = toMinutes(start_time);
    let endMin = toMinutes(end_time);
    const endDay = end_date ? end_date.slice(0, 10) : null;
    if (date && endDay && endDay > date.slice(0, 10)) {
      const days = daysBetweenDateStrings(date.slice(0, 10), endDay);
      const explicitEnd = days * 1440 + endMin;
      if (explicitEnd > startMin) return { startMin, endMin: explicitEnd };
    }
    if (endMin <= startMin) endMin += 1440;
    return { startMin, endMin };
  }

  /**
   * True when `slot` (minutes from 00:00 of `dateStr`) fits one provider block
   * inside the store coverage and no booking of the provider overlaps it.
   * Blocks belong to the day they start (A5), so the slot may also sit in the
   * overnight spill of the previous day (block span shifted by -1440).
   */
  private async providerFitsSlot(
    provider_id: number,
    dateStr: string,
    dayOfWeek: number,
    slot: Span,
    storeCoverage: Span[],
    exclude_booking_id?: number,
  ): Promise<boolean> {
    const prevDay = (dayOfWeek + 6) % 7;
    const nextDay = (dayOfWeek + 1) % 7;
    // Effective weekly blocks (Parte 1): the store hours when the provider
    // works them, its own rows otherwise.
    const fetched = (await this.businessHoursService.loadProviderBlocks([provider_id]))
      .filter((row) => [dayOfWeek, prevDay, nextDay].includes(row.day_of_week))
      .sort((a, b) => a.block_order - b.block_order);
    const rows = fetched.filter((row) => row.day_of_week === dayOfWeek || row.day_of_week === prevDay);
    const nextRows = fetched.filter((row) => row.day_of_week === nextDay);
    const ownBlocks = rows.filter((row) => row.day_of_week === dayOfWeek);
    const spillBlocks = rows.filter(
      (row) =>
        row.day_of_week === prevDay &&
        row.day_of_week !== dayOfWeek &&
        isOvernight(row),
    );
    if (ownBlocks.length === 0 && spillBlocks.length === 0) return false;

    // Effective blocks of a date (exceptions applied); [] when unavailable.
    const effectiveBlocks = async (date: string, list: typeof rows): Promise<ClockWindow[]> => {
      if (list.length === 0) return [];
      const exception = await this.prisma.provider_exceptions.findFirst({
        where: { provider_id, date: new Date(date) },
      });
      if (exception?.is_unavailable) return [];
      return list.map((row) => ({
        start_time: exception?.custom_start_time || row.start_time,
        end_time: exception?.custom_end_time || row.end_time,
      }));
    };
    const own = await effectiveBlocks(dateStr, ownBlocks);
    // A block that ends where the next day's block starts (24 h + 24 h,
    // 17:00-04:00 + 04:00-...) continues into it, so a booking may cross midnight.
    const next = own.length ? await effectiveBlocks(addDaysToDateString(dateStr, 1), nextRows) : [];
    const spill = await effectiveBlocks(addDaysToDateString(dateStr, -1), spillBlocks);

    const candidates: Span[] = own.map((w) => continuousSpan(w, next));
    for (const w of spill) {
      const span = continuousSpan(w, own);
      candidates.push({ startMin: span.startMin - 1440, endMin: span.endMin - 1440 });
    }

    const insideBlock = candidates.some(
      (c) => slot.startMin >= c.startMin && slot.endMin <= c.endMin,
    );
    const insideStore = storeCoverage.some(
      (c) => slot.startMin >= c.startMin && slot.endMin <= c.endMin,
    );
    // QUI-1155 / QUI-1060 — a long service (12 h or more, multi-day included) is
    // offered by availability with its START inside the provider's working window
    // (inside the store hours) and runs its whole duration from there. Same
    // criterion here: its START must fall inside both; the whole span only has
    // to be free.
    const longServiceEntry =
      isLongServiceSpan(slot.endMin - slot.startMin) &&
      startsWithinSpans(candidates, slot.startMin) &&
      startsWithinSpans(storeCoverage, slot.startMin);
    if (!(insideBlock && insideStore) && !longServiceEntry) return false;

    return this.providerHasNoBookingOverlap(provider_id, dateStr, slot, exclude_booking_id);
  }

  /**
   * True when no occupying booking of the provider overlaps `slot` (minutes from
   * 00:00 of `dateStr`). A provider with simultaneous services (QUI-1168) is
   * always free.
   */
  private async providerHasNoBookingOverlap(
    provider_id: number,
    dateStr: string,
    slot: Span,
    exclude_booking_id?: number,
  ): Promise<boolean> {
    // QUI-1168: a provider with simultaneous services fits any slot of its schedule.
    if ((await this.concurrentProviderIds(this.prisma, [provider_id])).has(provider_id)) return true;

    // Overlapping bookings of the provider, compared on their real interval.
    // QUI-1060: multi-day bookings that started earlier and the ones that start
    // on any day the slot runs through count too.
    const bookings = await this.prisma.bookings.findMany({
      where: {
        provider_id,
        ...bookingsOverlappingRangeWhere(
          addDaysToDateString(dateStr, -1),
          addDaysToDateString(dateStr, Math.max(1, Math.ceil(slot.endMin / 1440))),
        ),
        ...occupyingBookingWhere(),
        ...(exclude_booking_id ? { id: { not: exclude_booking_id } } : {}),
      },
      select: { date: true, end_date: true, start_time: true, end_time: true },
    });
    return !bookings.some((b) =>
      spansOverlap(bookingMinuteSpan(b, dateStr), slot),
    );
  }

  /**
   * QUI-1168 — ids (of `providerIds`) whose provider attends simultaneous
   * services: their bookings never make them busy.
   */
  private async concurrentProviderIds(db: StorePrismaService, providerIds: number[]): Promise<Set<number>> {
    if (providerIds.length === 0) return new Set();
    const rows = await db.service_providers.findMany({
      where: { id: { in: providerIds }, allows_concurrent_services: true },
      select: { id: true, allows_concurrent_services: true },
    });
    return new Set((rows ?? []).filter((row) => row.allows_concurrent_services === true).map((row) => row.id));
  }

  /**
   * Entry grid inside a window, anchored at the window start (minutes from the
   * start day 00:00; the end may exceed 1440 for blocks that cross midnight).
   * QUI-1123 r4: the grid of the service (`duration + buffer`) plus an entry
   * every 30 min (`entrySpans`); each span fits the window, except a free
   * booking (no provider) longer than an hour and long services (>= 12 h).
   */
  private generateSlotSpans(window: Span, duration: number, options: EntrySpanOptions = {}): EntrySpan[] {
    return entrySpans(window, duration, options);
  }

  /**
   * Turns a slot expressed relative to the block start day into its calendar
   * shape: it belongs to the day it STARTS, and carries `end_date` (D+1) only
   * when it ends on another day.
   */
  private expandSlot(
    blockDay: string,
    slot: Span,
  ): { date: string; start_time: string; end_time: string; end_date?: string } {
    const startDay = Math.floor(slot.startMin / 1440);
    const endDay = Math.floor(slot.endMin / 1440);
    const date = addDaysToDateString(blockDay, startDay);
    return {
      date,
      start_time: this.minutesToTime(slot.startMin % 1440),
      end_time: this.minutesToTime(slot.endMin % 1440),
      ...(endDay !== startDay ? { end_date: addDaysToDateString(blockDay, endDay) } : {}),
    };
  }

  private minutesToTime(minutes: number): string {
    const h = Math.floor(minutes / 60)
      .toString()
      .padStart(2, '0');
    const m = (minutes % 60).toString().padStart(2, '0');
    return `${h}:${m}`;
  }

  private getDatesInRange(from: string, to: string): Date[] {
    const dates: Date[] = [];
    const current = new Date(from);
    const end = new Date(to);
    while (current <= end) {
      dates.push(new Date(current));
      current.setUTCDate(current.getUTCDate() + 1);
    }
    return dates;
  }

  private assertAvailabilityRange(from: string, to: string): void {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateOnly.test(from) || !dateOnly.test(to)) {
      throw new BadRequestException('date_from y date_to deben usar YYYY-MM-DD');
    }
    const start = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(`${to}T00:00:00.000Z`);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      this.formatDate(start) !== from ||
      this.formatDate(end) !== to ||
      start > end
    ) {
      throw new BadRequestException('El rango de disponibilidad no es válido');
    }
    const days = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
    if (days > 62) {
      throw new BadRequestException('El rango de disponibilidad no puede exceder 62 días');
    }
  }

  private formatDate(date: Date): string {
    const y = date.getUTCFullYear();
    const m = (date.getUTCMonth() + 1).toString().padStart(2, '0');
    const d = date.getUTCDate().toString().padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * Resolves the working-days mask for the store that owns `product_id`.
   *
   * Reads `store_settings.settings.availability.working_days` (Mon-Fri by
   * default). Falls back to `[1, 2, 3, 4, 5]` when the setting is missing,
   * the row doesn't exist, or `availability.working_days` is malformed —
   * matching the historic hardcoded skip-weekend behavior so existing
   * stores are unaffected.
   */
  private async getStoreWorkingDays(
    product_id: number,
    prisma: StorePrismaService = this.prisma,
  ): Promise<number[]> {
    const DEFAULT_WORKING_DAYS = [1, 2, 3, 4, 5] as const;

    const product = await prisma.products.findFirst({
      where: { id: product_id },
      select: { store_id: true },
    });
    if (!product?.store_id) {
      return [...DEFAULT_WORKING_DAYS];
    }

    const storeSettings = await prisma.store_settings.findUnique({
      where: { store_id: product.store_id },
      select: { settings: true },
    });

    const raw = (storeSettings?.settings as any)?.availability?.working_days;
    if (
      Array.isArray(raw) &&
      raw.length > 0 &&
      raw.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    ) {
      return raw as number[];
    }

    return [...DEFAULT_WORKING_DAYS];
  }

  private async generateGenericSlots(
    product_id: number,
    date_from: string,
    date_to: string,
    duration: number,
    buffer: number,
    /** Ticket B: the caller's client (the unscoped one of the public day overview). */
    db: StorePrismaService = this.prisma,
  ): Promise<AvailabilitySlot[]> {
    const slots: AvailabilitySlot[] = [];
    // S21: blocks belong to the day they start; scan one day before the range.
    const scanFrom = addDaysToDateString(date_from, -1);
    const dates = this.getDatesInRange(scanFrom, date_to);

    // QUI-1090 (B5): reserva libre no tiene cupos. Las reservas existentes (de
    // un día o de varios) no descuentan franjas ni bloquean días: la rejilla es
    // siempre la del horario de la tienda.

    // Resolve the store's business-hours master calendar.
    const product = await db.products.findFirst({
      where: { id: product_id },
      select: { store_id: true },
    });
    const storeHoursMap = product
      ? await this.businessHoursService.loadStoreHours(product.store_id, db)
      : new Map<number, ClockWindow[]>();
    // QUI-1154: configured store hours decide the open days, the same rule as
    // the station path and the booking validator: a Saturday or Sunday enabled
    // in the hours offers slots, a day without hours offers none. The
    // `working_days` setting (Mon-Fri default, no UI edits it) only backs the
    // legacy 08:00-18:00 window of a store that never configured its hours.
    const configuredHours = storeHoursMap.size > 0;
    const workingDays = configuredHours ? [] : await this.getStoreWorkingDays(product_id, db);

    for (const currentDate of dates) {
      const dateStr = this.formatDate(currentDate);
      const dayOfWeek = currentDate.getUTCDay();

      const dayWindows = storeHoursMap.get(dayOfWeek) ?? [];
      if (configuredHours ? dayWindows.length === 0 : !workingDays.includes(dayOfWeek)) continue;
      const blocks: ClockWindow[] = configuredHours
        ? dayWindows
        : [{ start_time: '08:00', end_time: '18:00' }];

      // A block that ends where the next open day's block starts (24 h + 24 h)
      // continues into it; slots still START inside their own block.
      // QUI-1123 r2/r3/r4 (Rafael): without provider every service keeps its grid
      // and also enters every 30 min inside the store hours; one longer than an
      // hour runs its whole duration from such an entry, past the closing time if
      // needed (one of an hour or less still fits the store hours).
      const nextDow = (dayOfWeek + 1) % 7;
      const nextBlocks = configuredHours ? storeHoursMap.get(nextDow) ?? [] : [];
      const daySpans: Span[] = blocks.flatMap((block) => {
        const ownEnd = windowSpan(block).endMin;
        return this.generateSlotSpans(continuousSpan(block, nextBlocks), duration, { buffer, freeEntry: true }).filter(
          (slot) => slot.startMin < ownEnd,
        );
      });
      // ONE departure per open day at opening time, ending `start + duration`
      // (expandSlot sets `end_date`), for:
      // - an empty open window (no entry fits it);
      // - QUI-1090: a service of one day or more, booked by date — its start is
      //   the arrival time (`applyTimelessStart`), not an entry hour, so the 30 min
      //   entries do not apply to it.
      if ((daySpans.length === 0 || isMultiDaySpan(duration)) && duration > 0) {
        const openMin = Math.min(...blocks.map((block) => windowSpan(block).startMin));
        daySpans.splice(0, daySpans.length, { startMin: openMin, endMin: openMin + duration });
      }

      for (const slot of daySpans) {
        const expanded = this.expandSlot(dateStr, slot);
        if (expanded.date < date_from || expanded.date > date_to) continue;
        slots.push({
          ...expanded,
          available_providers: [],
          total_available: FREE_BOOKING_NOMINAL_AVAILABLE,
          unlimited: true,
        });
      }
    }

    return slots;
  }

  /**
   * Returns dates within a range where the provider has active schedule
   * blocks, along with the count of existing bookings per date.
   * Used by the reschedule modal to show only available days.
   *
   * QUI-1100: `excludeBookingId` is the booking being rescheduled. It does not
   * occupy its own time in the free-slot count, so its day still shows up as
   * available (a 12 h tour with a single guide fills the whole day by itself).
   * The day's `bookings` list keeps it, as before.
   */
  async getProviderDatesWithBookings(
    providerId: number,
    dateFrom: string,
    dateTo: string,
    productId?: number,
    excludeBookingId?: number,
  ): Promise<
    Array<{
      date: string;
      day_of_week: number;
      has_schedule: boolean;
      /** QUI-972: free slots for the service duration (only when product_id is given). */
      available_slot_count?: number;
      booking_count: number;
      bookings: Array<{
        id: number;
        start_time: string;
        end_time: string;
        status: string;
        customer_name: string;
        service_name: string;
      }>;
    }>
  > {
    await this.providersService.assertProviderInStore(providerId);

    // 1. The provider's effective weekly blocks (Parte 1: store hours or own)
    const schedules = await this.businessHoursService.loadProviderBlocks([providerId]);

    // Group by day_of_week for quick lookup
    const blocksByDay = new Map<number, typeof schedules>();
    for (const s of schedules) {
      if (!blocksByDay.has(s.day_of_week)) {
        blocksByDay.set(s.day_of_week, []);
      }
      blocksByDay.get(s.day_of_week)!.push(s);
    }

    // 2. Get exceptions for this provider in the date range
    const exceptions = await this.prisma.provider_exceptions.findMany({
      where: {
        provider_id: providerId,
        date: {
          gte: new Date(dateFrom),
          lte: new Date(dateTo),
        },
      },
    });

    const exceptionsByDate = new Map<
      string,
      (typeof exceptions)[number]
    >();
    for (const e of exceptions) {
      exceptionsByDate.set(this.formatDate(new Date(e.date)), e);
    }

    // 3. Get existing bookings for this provider in the date range
    // QUI-1060 — a multi-day booking that started before `dateFrom` still
    // occupies the provider on the days it runs through.
    const bookingWhere: any = {
      provider_id: providerId,
      ...bookingsOverlappingRangeWhere(dateFrom, dateTo),
      ...occupyingBookingWhere(),
    };
    if (productId) {
      bookingWhere.product_id = productId;
    }

    const existingBookings = await this.prisma.bookings.findMany({
      where: bookingWhere,
      select: {
        id: true,
        date: true,
        end_date: true,
        start_time: true,
        end_time: true,
        status: true,
        product: { select: { name: true } },
        customer: { select: { first_name: true, last_name: true } },
      },
      orderBy: { start_time: 'asc' },
    });

    // Group bookings by date
    const bookingsByDate = new Map<
      string,
      typeof existingBookings
    >();
    for (const b of existingBookings) {
      const startDay = this.formatDate(new Date(b.date));
      // QUI-1060 — a booking of several days is listed on every day it covers
      // (an overnight one keeps its start day only, as before).
      const endDay = b.end_date ? this.formatDate(new Date(b.end_date)) : startDay;
      const lastDay = daysBetweenDateStrings(startDay, endDay) >= 2 ? endDay : startDay;
      for (
        let dateStr = startDay < dateFrom ? dateFrom : startDay;
        dateStr <= lastDay && dateStr <= dateTo;
        dateStr = addDaysToDateString(dateStr, 1)
      ) {
        if (!bookingsByDate.has(dateStr)) {
          bookingsByDate.set(dateStr, []);
        }
        bookingsByDate.get(dateStr)!.push(b);
      }
    }

    // QUI-972: a day with blocks may still have no slot long enough for the
    // service (e.g. 08:00-08:30 blocks and a 60 min service), or the provider
    // may be inactive. With product_id, count the real free slots per date
    // with the same generator the slot grid uses (one call for the range).
    let freeSlotsByDate: Map<string, number> | null = null;
    if (productId) {
      freeSlotsByDate = new Map();
      const slots = await this.getAvailableSlots(productId, dateFrom, dateTo, {
        provider_id: providerId,
        ...(excludeBookingId ? { exclude_booking_id: excludeBookingId } : {}),
      });
      for (const slot of slots) {
        if (slot.total_available <= 0) continue;
        freeSlotsByDate.set(slot.date, (freeSlotsByDate.get(slot.date) ?? 0) + 1);
      }
    }

    // 4. Build result for each date in range
    const dates = this.getDatesInRange(dateFrom, dateTo);
    const result: Array<{
      date: string;
      day_of_week: number;
      has_schedule: boolean;
      /** QUI-972: free slots for the service duration (only when product_id is given). */
      available_slot_count?: number;
      booking_count: number;
      bookings: Array<{
        id: number;
        start_time: string;
        end_time: string;
        status: string;
        customer_name: string;
        service_name: string;
      }>;
    }> = [];

    for (const currentDate of dates) {
      const dateStr = this.formatDate(currentDate);
      const dayOfWeek = currentDate.getUTCDay();

      // Check if provider has blocks for this day
      const dayBlocks = blocksByDay.get(dayOfWeek) || [];
      let hasSchedule = dayBlocks.length > 0;

      // Check exceptions: if marked as unavailable, override
      const exception = exceptionsByDate.get(dateStr);
      if (exception?.is_unavailable) {
        hasSchedule = false;
      }

      // Format bookings for this date
      const dayBookings = (bookingsByDate.get(dateStr) || []).map((b) => ({
        id: b.id,
        start_time: b.start_time,
        end_time: b.end_time,
        status: b.status,
        customer_name: `${b.customer?.first_name || ''} ${b.customer?.last_name || ''}`.trim(),
        service_name: b.product?.name || '',
      }));

      result.push({
        date: dateStr,
        day_of_week: dayOfWeek,
        has_schedule: hasSchedule,
        ...(freeSlotsByDate
          ? { available_slot_count: freeSlotsByDate.get(dateStr) ?? 0 }
          : {}),
        booking_count: dayBookings.length,
        bookings: dayBookings,
      });
    }

    return result;
  }

  /**
   * Public-facing day-by-day overview used by the BookingCalendarComponent
   * to paint the green/red calendar. For each day in [date_from, date_to]
   * returns whether there is at least one slot available (after applying
   * provider_schedules, provider_exceptions, store_business_hours and
   * existing bookings).
   *
   * Used by GET /ecommerce/reservations/availability-overview/:productId
   * which is @Public — so this implementation uses withoutScope() for all
   * queries (the default `this.prisma` is StorePrismaService which requires
   * a store_id in the request context, throwing 403 on public calls).
   *
   * Cheap: O(days) queries, each scoped to one day.
   */
  async getDayAvailabilityOverview(
    product_id: number,
    date_from: string,
    date_to: string,
    provider_id?: number,
    station_id?: number,
    product_variant_id?: number,
  ): Promise<Array<{ date: string; has_slots: boolean; slots_count: number; unlimited?: boolean }>> {
    // Use withoutScope() — this method is called from a @Public endpoint
    // and there is no store_id in the request context.
    const db = this.prisma.withoutScope();

    const product = await db.products.findFirst({
      where: { id: product_id },
      select: { id: true, store_id: true, requires_station: true, booking_mode: true, booking_slot_capacity: true },
    });
    if (!product) return [];

    // Ticket B (agenda híbrida): a free service with a capacity, or a hybrid
    // one without a chosen professional, counts the free slots of its grid
    // (its seats), the same answer as `getAvailableSlots`.
    const servedByCapacity =
      !product.requires_station &&
      ((product.booking_mode === booking_mode_enum.free_booking && product.booking_slot_capacity != null) ||
        (product.booking_mode === booking_mode_enum.hybrid && !provider_id));
    if (servedByCapacity) {
      const slots = await this.getAvailableSlots(product_id, date_from, date_to, {
        product_variant_id,
        include_booked: false,
        prisma: db as unknown as StorePrismaService,
      });
      const timezone = await resolveStoreTimezone(db as unknown as StorePrismaService, product.store_id);
      const now = localCivil(new Date(), timezone);
      const today = `${now.year}-${pad2(now.month)}-${pad2(now.day)}`;
      const nowHHMM = `${pad2(now.hour)}:${pad2(now.minute)}`;
      const unlimited = product.booking_slot_capacity == null;
      return this.getDatesInRange(date_from, date_to).map((date) => {
        const dateKey = this.formatDate(date);
        const count = slots.filter(
          (slot) => slot.date === dateKey && slot.total_available > 0 && !(dateKey === today && slot.start_time < nowHHMM),
        ).length;
        return { date: dateKey, has_slots: count > 0, slots_count: count, ...(unlimited ? { unlimited: true } : {}) };
      });
    }

    if (product.requires_station) {
      this.assertAvailabilityRange(date_from, date_to);
      const slots = await this.getAvailableSlots(product_id, date_from, date_to, {
        provider_id,
        station_id,
        product_variant_id,
        prisma: db as unknown as StorePrismaService,
      });
      return this.getDatesInRange(date_from, date_to).map((date) => {
        const dateKey = this.formatDate(date);
        const count = new Set(slots.filter((slot) => slot.date === dateKey).map((slot) => `${slot.station_id}|${slot.start_time}`)).size;
        return { date: dateKey, has_slots: count > 0, slots_count: count };
      });
    }

    const dates = this.getDatesInRange(date_from, date_to);
    const result: Array<{ date: string; has_slots: boolean; slots_count: number }> = [];

    // Resolve "today" + current HH:mm in the store's local timezone once per
    // call. We use it only for the day that matches `todayLocal` so past-time
    // slots on HOY get excluded from the count, painting HOY as red on the
    // calendar when the business has already closed.
    const timezone = await resolveStoreTimezone(
      db as unknown as StorePrismaService,
      product.store_id,
    );
    const nowLocal = localCivil(new Date(), timezone);
    const todayLocal = `${nowLocal.year}-${pad2(nowLocal.month)}-${pad2(nowLocal.day)}`;
    const nowHHMM = `${pad2(nowLocal.hour)}:${pad2(nowLocal.minute)}`;

    for (const currentDate of dates) {
      const dateStr = this.formatDate(currentDate);
      const dayOfWeek = currentDate.getUTCDay();
      const minStartTime = dateStr === todayLocal ? nowHHMM : undefined;

      // Skip days the store is closed (master calendar).
      const storeHoursMap = await this.businessHoursService.loadStoreHours(
        product.store_id,
        db as unknown as StorePrismaService,
      );
      const storeCoverage = coverageForDate(storeHoursMap, dayOfWeek);
      if (storeCoverage.length === 0) {
        result.push({ date: dateStr, has_slots: false, slots_count: 0 });
        continue;
      }

      // Compute slots for this single day using withoutScope(). Mirrors the
      // core logic of getAvailableSlots but stays unscoped so the public
      // endpoint works.
      try {
        const slotsCount = await this.computeDaySlotsUnscoped(
          db,
          product,
          dateStr,
          dayOfWeek,
          storeCoverage,
          provider_id,
          minStartTime,
        );
        result.push({
          date: dateStr,
          has_slots: slotsCount > 0,
          slots_count: slotsCount,
        });
      } catch {
        result.push({ date: dateStr, has_slots: false, slots_count: 0 });
      }
    }

    // QUI-1090 (S9, P2-3): en reserva libre `slots_count` cuenta franjas, no
    // cupos. Con estación sí hay capacidad (las estaciones se ocupan): no aplica.
    if (product.booking_mode === booking_mode_enum.free_booking && !product.requires_station) {
      return result.map((day) => ({ ...day, unlimited: true }));
    }
    return result;
  }

  /**
   * Computes the number of available slots for a single day, using the
   * provided unscoped Prisma client. Mirrors getAvailableSlots for the
   * relevant subset (no provider-exception filter — we approximate by
   * intersecting the provider schedule with the store window).
   *
   * Today-only behavior (`minStartTime` provided): también consulta
   * reservas existentes para descontar slots ya ocupados. Si después de
   * restar reservas previas y slots pasados no queda ningún slot
   * realmente disponible, devuelve 0 → el día se pinta rojo en el
   * calendario ecommerce como "no quedan cupos para hoy".
   *
   * Semántica de "está todo reservado hoy" según modo:
   *   - `free_booking` (QUI-1090): sin cupos; las reservas no descuentan
   *     franjas, solo las franjas ya pasadas de HOY.
   *   - provider-based: un slot sigue disponible si AL MENOS uno de los
   *     providers activos del producto no tiene booking que lo solape.
   *     "Todo reservado" = cada slot-start del rango está ocupado para
   *     cada provider.
   */
  private async computeDaySlotsUnscoped(
    db: any,
    product: { id: number; store_id: number },
    dateStr: string,
    dayOfWeek: number,
    storeCoverage: Span[],
    provider_id?: number,
    minStartTime?: string,
  ): Promise<number> {
    const productFull = await db.products.findFirst({
      where: { id: product.id },
      select: {
        service_duration_minutes: true,
        buffer_minutes: true,
        booking_mode: true,
      },
    });
    if (!productFull) return 0;
    const duration = productFull.service_duration_minutes ?? 60;
    const buffer = productFull.buffer_minutes ?? 0;
    const isToday = !!minStartTime;

    // free_booking
    if (productFull.booking_mode === 'free_booking') {
      // QUI-1090 / QUI-1155 — same rule as generateGenericSlots: a service of one
      // day or more is booked by date and gets ONE departure at opening time (if it
      // has not passed yet), not the 30 min entries of long services.
      if (isMultiDaySpan(duration) && storeCoverage.length > 0) {
        const openMin = Math.min(...storeCoverage.map((span) => span.startMin));
        return !minStartTime || toMinutes(minStartTime) <= openMin ? 1 : 0;
      }
      // QUI-1123 r2: free entry, the same grid as generateGenericSlots.
      let total = storeCoverage.reduce(
        (sum, span) =>
          sum + this.countTimeSlots(span, duration, buffer, minStartTime, true),
        0,
      );
      // Hotfix: same rule as generateGenericSlots — a service longer than every
      // open window gets ONE departure at opening time (if it has not passed yet).
      if (
        total === 0 &&
        duration > 0 &&
        storeCoverage.length > 0 &&
        storeCoverage.every((span) => span.endMin - span.startMin < duration)
      ) {
        const openMin = Math.min(...storeCoverage.map((span) => span.startMin));
        if (!minStartTime || toMinutes(minStartTime) <= openMin) total = 1;
      }
      // QUI-1090 (B5): sin cupos — las reservas de hoy no restan franjas.
      return total;
    }

    // Provider-based
    const providers = await db.service_providers.findMany({
      where: {
        store_id: product.store_id,
        is_active: true,
        services: { some: { product_id: product.id } },
        ...(provider_id ? { id: provider_id } : {}),
      },
      select: { id: true, allows_concurrent_services: true },
    });
    if (providers.length === 0) return 0;
    const providerIds = providers.map((p) => p.id);
    // QUI-1168: a provider with simultaneous services keeps every slot free.
    const concurrentIds = new Set<number>(
      providers.filter((p: { allows_concurrent_services?: boolean }) => p.allows_concurrent_services === true).map((p: { id: number }) => p.id),
    );

    const schedules = (await this.businessHoursService.loadProviderBlocks(providerIds, db)).filter(
      (row) => row.day_of_week === dayOfWeek,
    );
    if (schedules.length === 0) return 0;

    const targetDate = new Date(`${dateStr}T00:00:00.000Z`);
    const exception = await db.provider_exceptions.findFirst({
      where: {
        provider_id: { in: providerIds },
        date: targetDate,
        is_unavailable: true,
      },
    });
    if (exception) return 0;

    // Itera sobre los bloques. Si para ALGUN bloque queda al menos 1 slot
    // libre (teniendo en cuenta reservas previas en HOY), devolvemos el total.
    // El calendario solo necesita saber "hay / no hay" slots. Los slots que
    // empiezan después de medianoche pertenecen al día en que empieza el bloque.
    for (const s of schedules) {
      for (const clamped of intersectSpans(windowSpan(s), storeCoverage)) {
        const total = this.countTimeSlots(clamped, duration, buffer, minStartTime);
        if (total === 0) continue;
        if (!isToday) return total;
        if (isLongServiceSpan(duration) ? concurrentIds.has(s.provider_id) : providerIds.some((id) => concurrentIds.has(id))) {
          return total;
        }
        // QUI-1155 / QUI-1060 — a long service (12 h or more) runs its whole
        // duration from each entry, past the window and into the next days: a
        // booking of tomorrow can take every entry of today.
        // A long entry is checked against the block's own provider only: another
        // provider's free morning does not make this block's entries free.
        const stillFree = isLongServiceSpan(duration)
          ? await this.hasAnyLongEntryFreeToday(
              db,
              product,
              dateStr,
              [s.provider_id],
              clamped,
              duration,
              minStartTime,
            )
          : await this.hasAnyProviderSlotFreeToday(
              db,
              product,
              dateStr,
              providerIds,
              clamped,
              total,
            );
        if (stillFree) return total;
      }
    }
    return 0;
  }

  /**
   * QUI-1155 / QUI-1060 — provider mode for TODAY, long service (12 h or more):
   * true when some entry of `window` (every 30 min, `entrySpans`, from its
   * start, not before `minStartTime`) has a provider free during its WHOLE span,
   * bookings of the following days included. Bookings of ANY service of the
   * provider count (the same rule `providerFitsSlot` applies when the booking is
   * confirmed), scoped to the product's store because the public calendar runs
   * on `withoutScope()`.
   */
  private async hasAnyLongEntryFreeToday(
    db: any,
    product: { id: number; store_id: number },
    dateStr: string,
    providerIds: number[],
    window: Span,
    duration: number,
    minStartTime?: string,
  ): Promise<boolean> {
    const bookings = await this.loadBookingsAround(
      db,
      // QUI-1157: the provider's bookings of ANY service occupy them.
      { store_id: product.store_id, provider_id: { in: providerIds } },
      dateStr,
      { provider_id: true },
      daysReachedBy(duration),
    );
    const spans = bookings.map((b) => ({ providerId: b.provider_id, span: bookingMinuteSpan(b, dateStr) }));
    const floor = minStartTime ? toMinutes(minStartTime) : window.startMin;
    for (const entry of entrySpans(window, duration)) {
      if (entry.startMin < floor) continue;
      if (entry.startMin >= 1440) break;
      const someoneFree = providerIds.some(
        (pid) => !spans.some((b) => b.providerId === pid && spansOverlap(b.span, entry)),
      );
      if (someoneFree) return true;
    }
    return false;
  }

  /**
   * Bookings that can overlap `dateStr`: the ones that start the day before or
   * that day, plus (QUI-1060) the multi-day ones that started earlier and are
   * still running, and those starting up to `daysAhead` days later (a span that
   * runs through the following days).
   */
  private async loadBookingsAround(
    db: any,
    where: Record<string, unknown>,
    dateStr: string,
    select: Record<string, boolean>,
    daysAhead = 0,
  ): Promise<any[]> {
    return db.bookings.findMany({
      where: {
        ...where,
        ...bookingsOverlappingRangeWhere(
          addDaysToDateString(dateStr, -1),
          addDaysToDateString(dateStr, daysAhead),
        ),
        ...occupyingBookingWhere(),
      },
      select: { date: true, end_date: true, start_time: true, end_time: true, ...select },
    });
  }

  /**
   * Modo provider para HOY: devuelve true si al menos un provider
   * del conjunto conserva al menos 1 slot del rango SIN booking que lo
   * solape. Si todos los providers están ocupados para todos los slots,
   * devuelve false → `has_slots: false` para ese día.
   */
  private async hasAnyProviderSlotFreeToday(
    db: any,
    product: { id: number; store_id: number },
    dateStr: string,
    providerIds: number[],
    window: Span,
    totalSlots: number,
  ): Promise<boolean> {
    const bookings = await this.loadBookingsAround(
      db,
      // QUI-1157: the provider's bookings of ANY service occupy them.
      { provider_id: { in: providerIds } },
      dateStr,
      { provider_id: true },
    );
    // Bookings agrupadas por provider.
    const byProvider = new Map<number, Span[]>();
    for (const b of bookings) {
      const span = bookingMinuteSpan(b, dateStr);
      if (!spansOverlap(span, window)) continue;
      const list = byProvider.get(b.provider_id) ?? [];
      list.push(span);
      byProvider.set(b.provider_id, list);
    }
    // Aproximamos caminando de 30 en 30 minutos (no recibimos la duración
    // aquí): cualquier hueco libre real se proyecta como slot verde.
    const step = 30;
    for (let t = window.startMin; t + 60 <= window.endMin; t += step) {
      const candidate: Span = { startMin: t, endMin: t + 60 };
      for (const pid of providerIds) {
        const provBookings = byProvider.get(pid);
        if (!provBookings || provBookings.length === 0) return true; // provider sin bookings = libre
        if (!provBookings.some((pb) => spansOverlap(pb, candidate))) return true;
      }
    }
    // Todos los slotStart están solapados para TODOS los providers del día.
    void totalSlots;
    return false;
  }

  /** Count the entries of `window` (`entrySpans` grid: the grid of the service
   *  plus an entry every 30 min, QUI-1123 r4) that START on its day (before
   *  24:00). When `minStart` is provided, the cursor starts at
   *  `max(window.startMin, minStart)` so slots whose start_time is already in the
   *  past (today, post-clock) are excluded. */
  private countTimeSlots(
    window: Span,
    duration: number,
    buffer: number,
    minStart?: string,
    freeEntry = false,
  ): number {
    let cur = window.startMin;
    if (minStart) {
      const floor = toMinutes(minStart);
      if (floor > cur) cur = floor;
    }
    if (duration <= 0 || window.endMin <= cur) return 0;
    return entrySpans({ startMin: cur, endMin: window.endMin }, duration, { buffer, freeEntry }).filter(
      (entry) => entry.startMin < 1440,
    ).length;
  }
}
