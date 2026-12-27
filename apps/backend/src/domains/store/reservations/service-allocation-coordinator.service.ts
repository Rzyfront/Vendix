import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ALLOCATION_OF_NON_OCCUPYING_BOOKING,
  ALLOCATION_OF_OCCUPYING_BOOKING,
  BOOKING_ORDER_NOT_CANCELLED,
  allocationNotOfBooking,
} from './booking-occupancy.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { resolveStoreTimezone, zonedWallClockToUtc } from '../../../common/utils/store-timezone.util';
import {
  ClockWindow,
  addDaysToDateString,
  bookingEndDateFor,
  bookingInterval,
  bookingMinuteSpan,
  bookingsOverlappingRangeWhere,
  coverageForDate,
  coversSpan,
  isLongServiceSpan,
  spansOverlap,
  startsWithin,
} from '../../../common/utils/schedule-window.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { providerDisplayName } from './providers/provider-name.util';
import { stationsServingProductWhere } from './station-coverage.util';
import {
  STATION_TERMS_SELECT,
  type StationTermsProduct,
  buildStationTerms,
  termsBelongTo,
  termsDurationMinutes,
  withStationTerms,
} from '../service-stations/booking-offer/booking-offer.util';

const ACTIVE_STATES = ['held', 'payment_pending', 'confirmed', 'in_service'];
const DEFAULT_OPEN_END_BLOCK_MINUTES = 360;

export interface BookingAllocationInput {
  storeId: number;
  bookingId: number;
  /** null = booking of a station marked `service_optional`, used for its space only (QUI-1167). */
  productId: number | null;
  productVariantId?: number | null;
  stationId?: number | null;
  providerId?: number | null;
  date: string;
  startTime: string;
  /** Required unless `isOpenEnded`. `endTime <= startTime` ends the next day (S21). */
  endTime?: string;
  /** Day the booking ends (`YYYY-MM-DD`); defaults to D+1 when the booking crosses midnight, else D. */
  endDate?: string | null;
  /** Booking without an end (D9): ends at the station close or after `open_end_block_minutes`. */
  isOpenEnded?: boolean;
  expiresAt?: Date | null;
  state?: 'held' | 'payment_pending' | 'confirmed' | 'in_service';
  excludeBookingId?: number;
}

@Injectable()
export class ServiceAllocationCoordinator {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly businessHours: BusinessHoursService,
  ) {}

  /**
   * QUI-1095: the same checks `allocateBooking` runs (service, window, hours, a free station,
   * provider), without writing anything. A storefront guest's customer is only created once
   * this passes, so a slot refused for its station leaves no guest behind.
   */
  async checkBooking(tx: Prisma.TransactionClient, input: Omit<BookingAllocationInput, 'bookingId'>): Promise<void> {
    await this.allocateBooking(tx, { ...input, bookingId: 0 }, { checkOnly: true });
  }

  async allocateBooking(
    tx: Prisma.TransactionClient,
    input: BookingAllocationInput,
    options: { checkOnly?: boolean } = {},
  ) {
    // QUI-1167: without a service the booking takes the station alone: it must be named, marked
    // `service_optional` (checked below) and follows the free-duration rule; no variant applies.
    const stationOnly = input.productId === null;
    if (stationOnly && (!input.stationId || input.productVariantId)) throw new VendixHttpException(ErrorCodes.STATION_009);
    const product = stationOnly
      ? { id: null, product_type: 'service', requires_station: true, booking_mode: null, buffer_minutes: 0, service_duration_minutes: null, rental_pricing_mode: null }
      : await tx.products.findFirst({
          where: { id: input.productId!, store_id: input.storeId },
          select: { id: true, product_type: true, requires_station: true, booking_mode: true, buffer_minutes: true, service_duration_minutes: true, rental_pricing_mode: true },
        });
    if (!product?.requires_station) return null;
    if (product.product_type !== 'service') throw new VendixHttpException(ErrorCodes.STATION_001);
    const isOpenEnded = !!input.isOpenEnded;
    const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    const endTime = input.endTime ?? input.startTime;
    if (
      !isDate(input.date) ||
      !this.isTime(input.startTime) ||
      (!isOpenEnded && !this.isTime(input.endTime ?? '')) ||
      (input.endDate != null && !isDate(input.endDate))
    ) {
      throw new VendixHttpException(ErrorCodes.STATION_009);
    }

    const variant = input.productVariantId && !stationOnly
      ? await tx.product_variants.findFirst({
          where: { id: input.productVariantId, product_id: input.productId! },
          select: { buffer_minutes: true, service_duration_minutes: true },
        })
      : null;
    if (input.productVariantId && !variant) throw new VendixHttpException(ErrorCodes.STATION_001);
    const buffer = Math.max(0, variant?.buffer_minutes ?? product.buffer_minutes ?? 0);
    const duration = variant?.service_duration_minutes ?? product.service_duration_minutes;
    const timezone = await resolveStoreTimezone(this.prisma, input.storeId);
    const now = new Date();
    // S21: `end <= start` (or an explicit `endDate`) puts the end on another day. A booking
    // without an end plans a placeholder block until the station (and its close) is known (D9).
    const planned = bookingInterval(
      { date: input.date, end_date: isOpenEnded ? null : input.endDate, start_time: input.startTime, end_time: isOpenEnded ? input.startTime : endTime },
      timezone,
    );
    let startAt = planned.startAt;
    let serviceEndAt = isOpenEnded ? new Date(startAt.getTime() + DEFAULT_OPEN_END_BLOCK_MINUTES * 60_000) : planned.endAt;
    const requestedMinutes = Math.round((serviceEndAt.getTime() - startAt.getTime()) / 60_000);
    // The end day can never precede the start, and a same-day booking must end after it starts.
    if (!isOpenEnded && requestedMinutes <= 0) throw new VendixHttpException(ErrorCodes.STATION_009);
    let endAt = new Date(serviceEndAt.getTime() + buffer * 60_000);
    if (startAt <= now || endAt <= startAt) throw new VendixHttpException(ErrorCodes.STATION_009);

    // Sin estación elegida: se asigna una elegible; si no hay, el error de siempre.
    // S10 (D3): the provider's preferred station goes first; if unusable, today's auto-assignment.
    const stationId = input.stationId
      ?? await this.preferredStation(tx, { storeId: input.storeId, productId: input.productId!, providerId: input.providerId, startAt, endAt })
      ?? await this.pickStation(tx, { storeId: input.storeId, productId: input.productId!, providerId: input.providerId, startAt, endAt });
    if (!stationId) throw await this.missingStationError(tx, { storeId: input.storeId, productId: input.productId!, providerId: input.providerId });

    const liveStation = await tx.service_stations.findFirst({
      where: { id: stationId, store_id: input.storeId, status: 'active', capacity: 1 },
      select: { id: true, booking_duration_mode: true, open_end_block_minutes: true, rental_block_minutes: true, service_optional: true, provider_optional: true, is_bookable: true, booking_product_id: true },
    });
    const stationService = liveStation && !stationOnly && await tx.service_station_services.findFirst({
      where: { store_id: input.storeId, station_id: stationId, product_id: input.productId! },
      select: { id: true },
    });
    if (!liveStation) throw new VendixHttpException(ErrorCodes.STATION_004);
    // QUI-1413: a booking that is being moved keeps the conditions it was made with, when it has them frozen: the
    // ones of the station's own service, and the ones made before the station offered it.
    const accepted = await this.acceptedTerms(tx, input);
    const station = withStationTerms(liveStation, accepted?.terms);
    // The station may have stopped selling its service: the booking it already has can still be moved in it.
    const offersService = Boolean(stationService) || accepted?.stationId === stationId;
    if (stationOnly ? !station.service_optional : !offersService) {
      throw new VendixHttpException(ErrorCodes.STATION_001, stationOnly ? 'Esta estación requiere un servicio para reservarla.' : undefined);
    }

    // Duration rule: fixed stations take exactly the service duration; free ones accept any
    // positive duration that is a multiple of the rental block (S1). Open-ended skips it (D9).
    if (!isOpenEnded) {
      // A booking without a service has no service duration: it always follows the free rule.
      if (station.booking_duration_mode === 'free' || stationOnly) {
        const block = station.rental_block_minutes;
        if (requestedMinutes <= 0 || (block && requestedMinutes % block !== 0)) throw new VendixHttpException(ErrorCodes.STATION_009);
      } else {
        const expected = termsDurationMinutes(accepted?.terms) ?? duration;
        if (!expected || requestedMinutes !== expected) throw new VendixHttpException(ErrorCodes.STATION_009);
      }
    }

    // QUI-1168: a provider that attends simultaneous services skips the provider
    // overlap checks; the station occupancy is still enforced.
    let providerConcurrent = false;
    if (input.providerId) {
      const [stationProvider, providerService, provider] = await Promise.all([
        tx.service_station_providers.findFirst({ where: { store_id: input.storeId, station_id: stationId, provider_id: input.providerId }, select: { id: true } }),
        // Without a service there is no service to be compatible with: the station assignment is enough.
        stationOnly ? Promise.resolve({ id: 0 }) : tx.provider_services.findFirst({ where: { provider_id: input.providerId, product_id: input.productId! }, select: { id: true } }),
        tx.service_providers.findFirst({ where: { id: input.providerId, store_id: input.storeId, is_active: true }, select: { id: true, allows_concurrent_services: true } }),
      ]);
      if (!stationProvider || !providerService || !provider) throw new VendixHttpException(ErrorCodes.STATION_001);
      providerConcurrent = provider.allows_concurrent_services === true;
    } else if (product.booking_mode === 'provider_required') {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'Selecciona un proveedor compatible para este servicio.');
    } else if (stationOnly && !station.provider_optional) {
      // Same station rule as the walk-in (QUI-1167): a staffed station needs its responsible person.
      const activeStaff = await tx.service_station_providers.findFirst({
        where: { store_id: input.storeId, station_id: stationId, provider: { is_active: true } },
        select: { id: true },
      });
      if (activeStaff) throw new VendixHttpException(ErrorCodes.STATION_001, 'Esta estación exige un responsable. Elige quién la atiende.');
    }

    const weekday = new Date(`${input.date}T00:00:00.000Z`).getUTCDay();
    const dayBefore = addDaysToDateString(input.date, -1);
    const dayAfter = addDaysToDateString(input.date, 1);
    const [stationRows, storeWindows] = await Promise.all([
      tx.service_station_schedules.findMany({ where: { store_id: input.storeId, station_id: stationId, is_active: true }, select: { weekday: true, start_time: true, end_time: true } }),
      this.businessHours.loadStoreWindows(input.storeId, tx as unknown as StorePrismaService),
    ]);
    const stationWindows = new Map<number, ClockWindow[]>();
    for (const row of stationRows) {
      stationWindows.set(row.weekday, [...(stationWindows.get(row.weekday) ?? []), { start_time: row.start_time, end_time: row.end_time }]);
    }
    const startMinutes = this.minutes(input.startTime);

    // Open-ended (D9): occupies until the covering station block closes or after
    // `open_end_block_minutes`, whichever comes first. Nothing closes it later (D4).
    let endTimeOut = endTime;
    let endDateOut: string | null = isOpenEnded
      ? null
      : (input.endDate && input.endDate !== input.date ? input.endDate : bookingEndDateFor(input.date, input.startTime, endTime));
    if (isOpenEnded) {
      const covering = coverageForDate(stationWindows, weekday).find((span) => startMinutes >= span.startMin && startMinutes < span.endMin);
      if (!covering) throw new VendixHttpException(ErrorCodes.STATION_016);
      const blockMinutes = station.open_end_block_minutes ?? DEFAULT_OPEN_END_BLOCK_MINUTES;
      const endMinute = Math.min(covering.endMin - buffer, startMinutes + blockMinutes);
      if (endMinute <= startMinutes) throw new VendixHttpException(ErrorCodes.STATION_016);
      const dayOffset = Math.floor(endMinute / 1440);
      const minuteOfDay = endMinute % 1440;
      endTimeOut = `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`;
      endDateOut = dayOffset > 0 ? addDaysToDateString(input.date, dayOffset) : null;
      const closed = bookingInterval({ date: input.date, end_date: endDateOut, start_time: input.startTime, end_time: endTimeOut }, timezone);
      startAt = closed.startAt;
      serviceEndAt = closed.endAt;
      endAt = new Date(serviceEndAt.getTime() + buffer * 60_000);
    }

    const stationExceptions = await tx.service_station_exceptions.findMany({ where: { store_id: input.storeId, station_id: stationId, start_at: { lt: endAt }, end_at: { gt: startAt } }, select: { id: true } });
    const serviceSpan = bookingMinuteSpan({ date: input.date, end_date: endDateOut, start_time: input.startTime, end_time: endTimeOut }, input.date);
    const bufferedEndMin = serviceSpan.endMin + buffer;
    // QUI-1155 / QUI-1060 — a long service (12 h or more, multi-day included) is
    // offered by availability with its START inside the window and runs its whole
    // duration from there. Same criterion here: its START must fall inside each
    // calendar; the whole interval still has to be free (exceptions, allocations
    // and legacy bookings below are checked on it).
    const longService = !isOpenEnded && isLongServiceSpan(serviceSpan.endMin - serviceSpan.startMin);
    const fits = (windows: Map<number, ClockWindow[]>) =>
      coversSpan(windows, weekday, serviceSpan.startMin, bufferedEndMin) ||
      (longService && startsWithin(windows, weekday, serviceSpan.startMin));
    if (!fits(stationWindows) || stationExceptions.length > 0) {
      throw new VendixHttpException(ErrorCodes.STATION_016);
    }
    // D2: a station with its own schedule is governed by it, even where the store hours
    // (configured or the legacy working-days fallback) do not cover it, e.g. a Saturday
    // 22:00-02:00 block while the store closes 23:59.
    if (stationRows.length > 0) {
      // Own schedule already validated above.
    } else if (storeWindows.size > 0) {
      if (!fits(storeWindows)) throw new VendixHttpException(ErrorCodes.STATION_016);
    } else {
      const storeSettings = await tx.store_settings.findUnique({ where: { store_id: input.storeId }, select: { settings: true } });
      const rawWorkingDays = (storeSettings?.settings as any)?.availability?.working_days;
      const workingDays = Array.isArray(rawWorkingDays) && rawWorkingDays.length > 0 && rawWorkingDays.every((d: unknown) => Number.isInteger(d) && Number(d) >= 0 && Number(d) <= 6)
        ? rawWorkingDays as number[]
        : [1, 2, 3, 4, 5];
      const fallbackWindow = workingDays.includes(weekday) && serviceSpan.startMin >= 8 * 60 &&
        (bufferedEndMin <= 18 * 60 || (longService && serviceSpan.startMin < 18 * 60));
      if (!fallbackWindow) throw new VendixHttpException(ErrorCodes.STATION_016);
    }

    if (input.providerId) {
      const [schedules, exceptions] = await Promise.all([
        // Effective weekly blocks (Parte 1): store hours when the provider works them.
        this.businessHours.loadProviderBlocks([input.providerId], tx as unknown as StorePrismaService),
        tx.provider_exceptions.findMany({ where: { provider_id: input.providerId, date: { gte: new Date(`${dayBefore}T00:00:00.000Z`), lte: new Date(`${dayAfter}T00:00:00.000Z`) } } }),
      ]);
      // Weekly blocks, replaced per calendar day by that day's exception: an exception on D
      // governs D's own blocks only; the one on D-1 governs the spill (A5).
      const providerWindows = new Map<number, ClockWindow[]>();
      for (const day of [dayBefore, input.date, dayAfter]) {
        const dow = new Date(`${day}T00:00:00.000Z`).getUTCDay();
        const exception = exceptions.find((e: any) => e.date instanceof Date ? e.date.toISOString().slice(0, 10) === day : String(e.date).slice(0, 10) === day);
        if (exception?.is_unavailable) {
          providerWindows.set(dow, []);
        } else if (exception?.custom_start_time && exception.custom_end_time) {
          providerWindows.set(dow, [{ start_time: exception.custom_start_time, end_time: exception.custom_end_time }]);
        } else {
          providerWindows.set(dow, schedules.filter((row: any) => row.day_of_week === dow).map((row: any) => ({ start_time: row.start_time, end_time: row.end_time })));
        }
      }
      if (!fits(providerWindows)) throw new VendixHttpException(ErrorCodes.STATION_003);
    }

    // A check-only pass writes nothing: it skips the housekeeping and ignores the rows it would
    // expire (the QUI-1151 non-occupying rows are already left out by the overlap filter).
    if (!options.checkOnly) {
      await tx.service_allocations.updateMany({
        where: { store_id: input.storeId, state: { in: ACTIVE_STATES }, expires_at: { lte: now } },
        data: { state: 'expired', updated_at: now },
      });
      // QUI-1151: free the rows that no longer occupy before the overlap check and the insert.
      await this.releaseNonOccupyingAllocations(tx, { storeId: input.storeId, stationId, providerId: input.providerId, startAt, endAt });
    }

    const overlaps = await tx.service_allocations.findMany({
      where: {
        store_id: input.storeId,
        state: { in: ACTIVE_STATES },
        AND: [
          { start_at: { lt: endAt } },
          { end_at: { gt: startAt } },
          ...(options.checkOnly ? [{ OR: [{ expires_at: null }, { expires_at: { gt: now } }] }] : []),
          { OR: [{ station_id: stationId }, ...(input.providerId ? [{ provider_id: input.providerId }] : [])] },
          // QUI-1151: an allocation left active by a cancelled booking or a cancelled order is free.
          ALLOCATION_OF_OCCUPYING_BOOKING,
          // A plain `booking_id <> X` would also drop the session-owned rows (NULL owner) in SQL.
          ...(input.excludeBookingId ? [allocationNotOfBooking(input.excludeBookingId)] : []),
        ],
      },
      select: { station_id: true, provider_id: true },
    });
    if (overlaps.some((allocation) => allocation.station_id === stationId)) {
      throw new VendixHttpException(ErrorCodes.STATION_002);
    }
    if (input.providerId && !providerConcurrent && overlaps.some((allocation) => allocation.provider_id === input.providerId)) {
      throw new VendixHttpException(ErrorCodes.STATION_003);
    }

    // Legacy bookings predate allocations. Conservatively keep their provider
    // interval exclusive until they are completed or reconciled.
    if (input.providerId && !providerConcurrent) {
      const legacyRows = await tx.bookings.findMany({
        where: {
          store_id: input.storeId,
          provider_id: input.providerId,
          status: { notIn: ['cancelled', 'completed', 'no_show'] },
          service_allocation_id: null,
          ...(input.excludeBookingId ? { id: { not: input.excludeBookingId } } : {}),
          AND: [
            // QUI-1060: multi-day bookings already running and the ones starting
            // on any day this booking runs through.
            bookingsOverlappingRangeWhere(dayBefore, addDaysToDateString(input.date, Math.max(1, Math.ceil(bufferedEndMin / 1440)))),
            { OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
            // QUI-1151: a legacy booking of a cancelled order does not occupy the provider.
            BOOKING_ORDER_NOT_CANCELLED,
          ],
        },
        select: { date: true, end_date: true, start_time: true, end_time: true },
      });
      if (legacyRows.some((row: any) => spansOverlap(bookingMinuteSpan(row, input.date), serviceSpan))) {
        throw new VendixHttpException(ErrorCodes.STATION_003);
      }
    }

    if (options.checkOnly) return null;

    // Every booking of a station that takes bookings keeps today's conditions. For a service that is not the
    // station's own, only the station rules are frozen: its price and its tax stay in the catalog.
    const isOwnService = product.id !== null && station.booking_product_id === product.id;
    const stationTerms = accepted?.terms
      ?? (isOwnService || station.is_bookable
        ? await this.currentTerms(tx, input.storeId, stationId, isOwnService
          ? product
          : {
              id: product.id,
              manual: true,
              rental_pricing_mode: product.rental_pricing_mode,
              service_duration_minutes: isOpenEnded ? duration : requestedMinutes,
            })
        : null);

    let allocation: { id: number };
    try {
      allocation = await tx.service_allocations.create({
        data: {
          store_id: input.storeId,
          station_id: stationId,
          provider_id: input.providerId ?? null,
          ...(providerConcurrent ? { provider_concurrent: true } : {}),
          booking_id: input.bookingId,
          session_id: null,
          start_at: startAt,
          end_at: endAt,
          expires_at: input.expiresAt ?? null,
          state: input.state ?? (input.expiresAt ? 'held' : 'confirmed'),
          ...(stationTerms ? { station_terms: stationTerms } : {}),
        },
        select: { id: true },
      });
    } catch (error) {
      if (this.isExclusionConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_008);
      if (this.isForeignKeyConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_004);
      throw error;
    }
    let linked;
    try {
      linked = await tx.bookings.updateMany({
        where: { id: input.bookingId, store_id: input.storeId },
        data: isOpenEnded
          ? { service_allocation_id: allocation.id, end_time: endTimeOut, end_date: endDateOut ? new Date(`${endDateOut}T00:00:00.000Z`) : null, is_open_ended: true }
          : { service_allocation_id: allocation.id },
      });
    } catch (error) {
      if (this.isForeignKeyConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_004);
      throw error;
    }
    if (linked.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_001);
    return { id: allocation.id, station_id: stationId, provider_id: input.providerId ?? null, start_at: startAt, end_at: endAt, end_time: endTimeOut, end_date: endDateOut, is_open_ended: isOpenEnded };
  }

  /** Terms the booking already accepted for this service and the station that gave them; null for a new booking. */
  private async acceptedTerms(
    tx: Prisma.TransactionClient,
    input: BookingAllocationInput,
  ): Promise<{ stationId: number; terms: Prisma.InputJsonObject } | null> {
    if (!input.bookingId) return null;
    const previous = await tx.service_allocations.findFirst({
      where: { store_id: input.storeId, booking_id: input.bookingId },
      orderBy: { id: 'desc' },
      select: { station_id: true, station_terms: true },
    });
    return previous && termsBelongTo(previous.station_terms, input.productId)
      ? { stationId: previous.station_id, terms: previous.station_terms as Prisma.InputJsonObject }
      : null;
  }

  /** The conditions the station has right now, for a booking made now. */
  private async currentTerms(
    tx: Prisma.TransactionClient,
    storeId: number,
    stationId: number,
    product: StationTermsProduct,
  ): Promise<Prisma.InputJsonObject | null> {
    const [station, windows] = await Promise.all([
      tx.service_stations.findFirst({ where: { id: stationId, store_id: storeId }, select: STATION_TERMS_SELECT }),
      tx.service_station_rate_windows.findMany({
        where: { store_id: storeId, station_id: stationId, is_active: true },
        orderBy: [{ weekday: 'asc' }, { block_order: 'asc' }],
        select: { weekday: true, start_time: true, end_time: true, block_price: true },
      }),
    ]);
    return station ? buildStationTerms(station, product, windows) : null;
  }

  /**
   * Hotfix STATION_012 (9-dic): why no station could be assigned, told to the person who books.
   * Keeps the STATION_012 code (callers that react to codes see no change); only the message
   * says which of the three cases happened: the service has no active station, the chosen
   * provider serves in none of its stations, or every compatible station is taken then.
   */
  private async missingStationError(
    tx: Prisma.TransactionClient,
    input: { storeId: number; productId: number; providerId?: number | null },
  ): Promise<VendixHttpException> {
    const serving = stationsServingProductWhere(input.storeId, input.productId);
    const anyStation = await tx.service_stations.findFirst({ where: serving, select: { id: true } });
    if (!anyStation) {
      return new VendixHttpException(
        ErrorCodes.STATION_012,
        'Este servicio no tiene ninguna estación activa que lo ofrezca. Asígnalo a una estación para poder reservarlo.',
        { reason: 'service_without_station' },
      );
    }
    const providerStation = input.providerId
      ? await tx.service_stations.findFirst({
          where: { ...serving, service_station_providers_station_fkey: { some: { provider_id: input.providerId } } },
          select: { id: true },
        })
      : anyStation;
    if (!providerStation) {
      const provider = await tx.service_providers.findFirst({
        where: { id: input.providerId!, store_id: input.storeId },
        select: {
          display_name: true,
          user: { select: { first_name: true, last_name: true } },
          employee: { select: { first_name: true, last_name: true } },
        },
      });
      const name = providerDisplayName(provider) || 'El proveedor elegido';
      return new VendixHttpException(
        ErrorCodes.STATION_012,
        `${name} no atiende en ninguna estación con este servicio; asígnalo a una estación o elige otro proveedor.`,
        { reason: 'provider_not_at_station' },
      );
    }
    return new VendixHttpException(
      ErrorCodes.STATION_012,
      input.providerId
        ? 'No hay ninguna estación libre para este servicio y este proveedor en ese horario. Elige otro horario u otro proveedor.'
        : 'No hay ninguna estación libre para este servicio en ese horario. Elige otro horario.',
      { reason: 'no_free_station' },
    );
  }

  /**
   * S10: estación preferida del proveedor (`service_providers.default_station_id`), solo si
   * hoy sirve con los MISMOS filtros que `pickStation` (activa, de la tienda, presta el
   * servicio, vinculada al proveedor y libre en [startAt, endAt)). `null` si no hay
   * preferida o no sirve: el llamador cae a `pickStation`. No toca `pickStation` (walk-ins).
   */
  private async preferredStation(
    tx: Prisma.TransactionClient,
    input: { storeId: number; productId: number; providerId?: number | null; startAt: Date; endAt: Date },
  ): Promise<number | null> {
    if (!input.providerId) return null;
    const provider = await tx.service_providers.findFirst({
      where: { id: input.providerId, store_id: input.storeId },
      // Cast: `default_station_id` joins the generated client with migration 20261115090000.
      select: { default_station_id: true } as Prisma.service_providersSelect,
    }) as { default_station_id?: number | null } | null;
    const preferredId = provider?.default_station_id;
    if (!preferredId) return null;
    const usable = await tx.service_stations.findFirst({
      where: {
        id: preferredId,
        store_id: input.storeId,
        status: 'active',
        capacity: 1,
        service_station_services_station_fkey: { some: { product_id: input.productId } },
        service_station_providers_station_fkey: { some: { provider_id: input.providerId } },
        service_allocations_station_fkey: {
          none: {
            state: { in: ACTIVE_STATES },
            start_at: { lt: input.endAt },
            end_at: { gt: input.startAt },
            OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
            // QUI-1151: same "occupied" rule as the overlap check of `allocateBooking`.
            AND: [ALLOCATION_OF_OCCUPYING_BOOKING],
          },
        },
      },
      select: { id: true },
    });
    return usable?.id ?? null;
  }

  /**
   * Estación elegible cuando la reserva o el walk-in no indica una: activa, de la tienda,
   * con el servicio asignado (y el proveedor, si viene) y sin asignación vigente que se
   * cruce con [startAt, endAt). `requireIdle` (walk-in que empieza ya) descarta además las
   * estaciones con una atención abierta o pausada; `excludeStationIds`, las ya intentadas.
   * Desempate determinista: menos atenciones abiertas y luego el id más bajo. `null` si no
   * hay ninguna; el llamador mantiene su error de siempre.
   */
  async pickStation(
    db: Pick<Prisma.TransactionClient, 'service_stations'>,
    input: { storeId: number; productId: number; providerId?: number | null; startAt: Date; endAt: Date; requireIdle?: boolean; excludeStationIds?: number[] },
  ): Promise<number | null> {
    const now = new Date();
    const candidates = await db.service_stations.findMany({
      where: {
        ...stationsServingProductWhere(input.storeId, input.productId),
        ...(input.excludeStationIds?.length ? { id: { notIn: input.excludeStationIds } } : {}),
        ...(input.providerId ? { service_station_providers_station_fkey: { some: { provider_id: input.providerId } } } : {}),
        ...(input.requireIdle ? { service_sessions_station_fkey: { none: { status: { in: ['open', 'paused'] } } } } : {}),
        service_allocations_station_fkey: {
          none: {
            state: { in: ACTIVE_STATES },
            start_at: { lt: input.endAt },
            end_at: { gt: input.startAt },
            OR: [{ expires_at: null }, { expires_at: { gt: now } }],
            // QUI-1151: an allocation of a cancelled booking or order leaves the station eligible.
            AND: [ALLOCATION_OF_OCCUPYING_BOOKING],
          },
        },
      },
      select: {
        id: true,
        _count: { select: { service_sessions_station_fkey: { where: { status: { in: ['open', 'paused'] } } } } },
      },
    });
    candidates.sort((a, b) =>
      a._count.service_sessions_station_fkey - b._count.service_sessions_station_fkey || a.id - b.id,
    );
    return candidates[0]?.id ?? null;
  }

  async transferBookingToSession(
    tx: Prisma.TransactionClient,
    input: { storeId: number; bookingId: number; allocationId: number; sessionId: number; startAt: Date },
  ) {
    try {
      const claimed = await tx.service_allocations.updateMany({
        where: { id: input.allocationId, store_id: input.storeId, booking_id: input.bookingId, session_id: null, state: { in: ['confirmed', 'in_service'] } },
        data: { booking_id: null, session_id: input.sessionId, start_at: input.startAt, state: 'in_service', expires_at: null, updated_at: new Date() },
      });
      if (claimed.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_005);
    } catch (error) {
      if (this.isExclusionConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_008);
      throw error;
    }
  }

  async allocateSession(
    tx: Prisma.TransactionClient,
    input: { storeId: number; sessionId: number; stationId: number; providerId: number | null; startAt: Date; endAt: Date },
  ) {
    const now = new Date();
    await tx.service_allocations.updateMany({
      where: { store_id: input.storeId, state: { in: ['held', 'payment_pending', 'confirmed'] }, expires_at: { lte: now } },
      data: { state: 'expired', updated_at: now },
    });
    // QUI-1151: a walk-in may take the time of a cancelled booking or of a cancelled order.
    await this.releaseNonOccupyingAllocations(tx, input);
    // QUI-1168: a provider that attends simultaneous services is never busy
    // (only the station occupancy is checked for it).
    const providerConcurrent = input.providerId
      ? (await tx.service_providers.findFirst({ where: { id: input.providerId, store_id: input.storeId }, select: { allows_concurrent_services: true } }))?.allows_concurrent_services === true
      : false;
    const overlap = await tx.service_allocations.findFirst({
      where: {
        store_id: input.storeId,
        state: { in: ACTIVE_STATES },
        start_at: { lt: input.endAt },
        end_at: { gt: input.startAt },
        OR: [{ station_id: input.stationId }, ...(input.providerId && !providerConcurrent ? [{ provider_id: input.providerId }] : [])],
        AND: [ALLOCATION_OF_OCCUPYING_BOOKING],
      },
      select: { station_id: true, provider_id: true },
    });
    if (overlap?.station_id === input.stationId) throw new VendixHttpException(ErrorCodes.STATION_002);
    if (input.providerId && !providerConcurrent && overlap?.provider_id === input.providerId) throw new VendixHttpException(ErrorCodes.STATION_003);
    try {
      return await tx.service_allocations.create({
        data: { store_id: input.storeId, station_id: input.stationId, provider_id: input.providerId, ...(providerConcurrent ? { provider_concurrent: true } : {}), booking_id: null, session_id: input.sessionId, start_at: input.startAt, end_at: input.endAt, state: 'in_service', updated_at: now },
      });
    } catch (error) {
      if (this.isExclusionConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_008);
      if (this.isForeignKeyConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_004);
      throw error;
    }
  }

  /**
   * QUI-1151 — releases the active allocations overlapping [startAt, endAt) on the station
   * or the provider whose booking is cancelled or belongs to a cancelled order. Reads
   * already treat them as free (`ALLOCATION_OF_OCCUPYING_BOOKING`), but the exclusion
   * constraints only look at the allocation state: without this, inserting or extending
   * an allocation over them fails with 23P01 (STATION_008). Session-owned rows and rows
   * of live bookings are never touched. Call it inside the writing transaction.
   */
  async releaseNonOccupyingAllocations(
    tx: Prisma.TransactionClient,
    input: { storeId: number; stationId: number; providerId?: number | null; startAt: Date; endAt: Date; excludeAllocationId?: number },
  ): Promise<number> {
    const released = await tx.service_allocations.updateMany({
      where: {
        store_id: input.storeId,
        state: { in: ACTIVE_STATES },
        start_at: { lt: input.endAt },
        end_at: { gt: input.startAt },
        ...(input.excludeAllocationId ? { id: { not: input.excludeAllocationId } } : {}),
        AND: [
          { OR: [{ station_id: input.stationId }, ...(input.providerId ? [{ provider_id: input.providerId }] : [])] },
          ALLOCATION_OF_NON_OCCUPYING_BOOKING,
        ],
      },
      data: { state: 'cancelled', expires_at: null, updated_at: new Date() },
    });
    return released.count;
  }

  async releaseBooking(tx: Prisma.TransactionClient, storeId: number, bookingId: number, state: 'released' | 'expired' | 'cancelled' = 'released') {
    await tx.service_allocations.updateMany({
      where: { store_id: storeId, booking_id: bookingId, state: { in: ACTIVE_STATES } },
      data: { state, expires_at: null, updated_at: new Date() },
    });
  }

  isExclusionConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const value = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { code?: string } } }; cause?: { code?: string } };
    return value.code === '23P01' || value.meta?.code === '23P01' || value.meta?.driverAdapterError?.cause?.code === '23P01' || value.cause?.code === '23P01';
  }

  private isForeignKeyConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const value = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { code?: string } } }; cause?: { code?: string } };
    return value.code === 'P2003' || value.code === '23503' || value.meta?.code === '23503' || value.meta?.driverAdapterError?.cause?.code === '23503' || value.cause?.code === '23503';
  }

  private isTime(value: string) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  }

  private minutes(value: string) {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
  }
}
