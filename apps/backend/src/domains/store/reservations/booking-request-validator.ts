import { BadRequestException, ConflictException } from '@nestjs/common';
import { booking_mode_enum, Prisma } from '@prisma/client';
import { AvailabilityService } from './availability.service';
import { providerDisplayName } from './providers/provider-name.util';

/** QUI-1157 — the slot answer the person reads, with its accent and what to do next. */
export const SLOT_UNAVAILABLE_MESSAGE = 'El horario solicitado no está disponible. Elige otra hora.';

/**
 * Read client the validator queries with: the request's scoped Prisma
 * service, or the transaction that is about to write the booking.
 */
type BookingReadClient = Pick<Prisma.TransactionClient, 'provider_services'>;

export interface BookingRequestCheck {
  storeId: number;
  productId: number;
  bookingMode: booking_mode_enum | null | undefined;
  /** Ticket B: seats of the service without a professional; null/absent = no limit. */
  bookingSlotCapacity?: number | null;
  providerId?: number | null;
  customerId?: number | null;
  date: string;
  startTime: string;
  endTime: string;
  /** Day the slot ends (`YYYY-MM-DD`); null when it ends the same day. */
  endDate?: string | null;
  skipAvailabilityCheck?: boolean;
  isOpenEnded?: boolean;
  /** QUI-1060: a plan is sold by departures and seats, not by provider slots. */
  isPlan?: boolean;
  /**
   * Ticket A r2 (PR #1701) — the multi-day package is booked on a departure
   * (an event with seats). Without one, a package that requires a professional
   * assigns and checks the professional like any other service.
   */
  planHasDeparture?: boolean;
  /**
   * QUI-1089 r2 — extra check for auto-assignment, read with the caller's
   * transaction: the first available professional that also passes it is
   * assigned (a POS sale skips the ones its earlier lines already booked).
   */
  isProviderFree?: (providerId: number) => Promise<boolean>;
  /**
   * QUI-1516 — a service with active professionals is refused when none of them
   * is free, instead of being booked without one. A service without
   * professionals is still booked.
   */
  requireFreeProvider?: boolean;
  /** QUI-1123 pulido: the booking being rescheduled does not collide with itself. */
  excludeBookingId?: number;
}

/**
 * QUI-1089 — the professional and slot checks of `ReservationsService.create`
 * (steps 2-4), extracted so every path that creates a booking applies the
 * same rules: the reservations panel and the bookings created with a POS
 * order (`OrderLineBookingsService`, inside the order transaction).
 *
 * - The chosen professional offers the service, is active and belongs to the
 *   store in context (tenant scoping).
 * - `provider_required` without a professional: the first free one is
 *   assigned automatically.
 * - The slot is available (business hours, capacity, the professional's
 *   agenda) unless the service books freely or has no professionals.
 * - The customer has no overlapping booking.
 *
 * Returns the professional the booking is written with and whether the slot
 * was checked (the caller re-checks it inside its transaction).
 */
export class BookingRequestValidator {
  constructor(private readonly availability: AvailabilityService) {}

  async resolveProviderAndSlot(
    db: BookingReadClient,
    input: BookingRequestCheck,
  ): Promise<{ providerId: number | null; availabilityChecked: boolean; serviceSlotChecked: boolean }> {
    let resolvedProviderId: number | null = input.providerId ?? null;
    // Ticket A r2: a package of N days with a professional and no departure keeps the
    // professional busy over its real span (N x 24 h); only an event package or one
    // without professionals skips the professional and its agenda.
    const planAgenda =
      !!input.isPlan &&
      !input.planHasDeparture &&
      input.bookingMode === booking_mode_enum.provider_required;
    const skipsAsPlan = !!input.isPlan && !planAgenda;

    if (input.providerId) {
      const providerAssignment = await db.provider_services.findFirst({
        where: {
          provider_id: input.providerId,
          product_id: input.productId,
          provider: { store_id: input.storeId },
        },
        include: { provider: { select: { id: true, is_active: true } } },
      });
      if (!providerAssignment || !providerAssignment.provider.is_active) {
        throw new BadRequestException(
          'El proveedor especificado no ofrece este servicio o no esta activo',
        );
      }
    } else if (
      input.bookingMode === booking_mode_enum.provider_required &&
      !input.skipAvailabilityCheck &&
      !input.isOpenEnded &&
      !skipsAsPlan
    ) {
      const serviceProviders = await db.provider_services.findMany({
        where: { product_id: input.productId, provider: { store_id: input.storeId } },
        include: { provider: { select: { id: true, is_active: true } } },
      });
      if (serviceProviders.some((sp) => sp.provider.is_active)) {
        const slotArgs = [
          input.productId,
          input.date,
          input.startTime,
          input.endTime,
          input.excludeBookingId,
          input.endDate,
        ] as const;
        const availableProviders = planAgenda
          ? await this.availability.getProvidersFreeForSpan(...slotArgs)
          : await this.availability.getAvailableProvidersForSlot(...slotArgs);
        for (const candidate of availableProviders) {
          if (!input.isProviderFree || (await input.isProviderFree(candidate.id))) {
            resolvedProviderId = candidate.id;
            break;
          }
        }
        if (availableProviders.length > 0 && !resolvedProviderId) {
          // Every free professional is taken by this same sale.
          throw new ConflictException(SLOT_UNAVAILABLE_MESSAGE);
        }
        // Ticket A r2: every guide of the package is busy over its days.
        if (planAgenda && !resolvedProviderId) throw new ConflictException(SLOT_UNAVAILABLE_MESSAGE);
        if (input.requireFreeProvider && !resolvedProviderId) {
          throw new ConflictException(SLOT_UNAVAILABLE_MESSAGE);
        }
        // Without `requireFreeProvider` the booking is written without a professional.
      }
      // No providers configured at all: no provider validation (fallback).
    }

    const isFreeBooking = input.bookingMode === booking_mode_enum.free_booking;
    const noProvidersConfigured = !resolvedProviderId && !input.providerId;
    const shouldSkipAvailability =
      !!input.skipAvailabilityCheck ||
      isFreeBooking ||
      noProvidersConfigured ||
      !!input.isOpenEnded ||
      skipsAsPlan;
    // Ticket B (agenda híbrida): a free service with seats, or a hybrid one
    // booked without a professional, is checked against the service seats and
    // store hours. A free service without seats keeps skipping the check. It
    // does not change `availabilityChecked`: that drives the professional re-check.
    const checksServiceSlot =
      !input.skipAvailabilityCheck &&
      !input.isOpenEnded &&
      !input.isPlan &&
      ((isFreeBooking && input.bookingSlotCapacity != null) ||
        (input.bookingMode === booking_mode_enum.hybrid && !resolvedProviderId));

    if (!shouldSkipAvailability || checksServiceSlot) {
      const isAvailable = planAgenda
        ? !!resolvedProviderId &&
          (await this.availability.isProviderFreeForSpan(
            resolvedProviderId,
            input.productId,
            input.date,
            input.startTime,
            input.endTime,
            input.excludeBookingId,
            input.endDate,
          ))
        : await this.availability.isSlotAvailable(
            input.productId,
            input.date,
            input.startTime,
            input.endTime,
            isFreeBooking ? undefined : resolvedProviderId ?? undefined,
            input.excludeBookingId,
            input.endDate,
          );
      if (!isAvailable) {
        throw new ConflictException(
          await this.unavailableMessage(db, input.storeId, input.productId, isFreeBooking ? null : input.providerId),
        );
      }
    }

    if (input.customerId) {
      await this.availability.validateNoOverlapForCustomer(
        input.customerId,
        input.date,
        input.startTime,
        input.endTime,
      );
    }

    return {
      providerId: resolvedProviderId,
      availabilityChecked: !shouldSkipAvailability,
      // Ticket B (P2-2): the writer re-checks the service seats inside its transaction.
      serviceSlotChecked: checksServiceSlot,
    };
  }

  /**
   * QUI-1157 — names the professional the person chose, so they know who is
   * not free at that time; without a chosen professional (or a readable
   * name) the message stays generic. Only read when the slot was rejected.
   */
  private async unavailableMessage(
    db: BookingReadClient,
    storeId: number,
    productId: number,
    chosenProviderId?: number | null,
  ): Promise<string> {
    if (!chosenProviderId) return SLOT_UNAVAILABLE_MESSAGE;
    const assignment = await db.provider_services.findFirst({
      where: {
        provider_id: chosenProviderId,
        product_id: productId,
        provider: { store_id: storeId },
      },
      select: {
        provider: {
          select: {
            display_name: true,
            user: { select: { first_name: true, last_name: true } },
            employee: { select: { first_name: true, last_name: true } },
          },
        },
      },
    });
    const name = providerDisplayName(assignment?.provider);
    return name
      ? `El horario solicitado no está disponible para ${name}. Elige otra hora u otro profesional.`
      : SLOT_UNAVAILABLE_MESSAGE;
  }
}
