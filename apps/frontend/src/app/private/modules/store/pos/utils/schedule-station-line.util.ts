import type { DestroyRef, WritableSignal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  PosCartService,
  StationBookingCartError,
} from '../services/pos-cart.service';
import {
  applyAdoptedStationBooking,
  type BookingBlock,
} from './station-booking-blocks.util';

interface SchedulerToast {
  error(message: string, title?: string, duration?: number): void;
  warning(message: string, title?: string, duration?: number): void;
}

/**
 * QUI-649 (r4 P3-1) — single flow to schedule a station line from the cart
 * and the cart modal: blocker, persistence (`scheduleStationBooking`),
 * adoption of the order born with the booking and the error toast.
 * On error the scheduler stays open so the cashier picks another slot.
 */
export function scheduleStationLineFromCart(params: {
  cartService: PosCartService;
  destroyRef: DestroyRef;
  toast: SchedulerToast;
  busy: WritableSignal<boolean>;
  /** Cart line being scheduled: the order's service line replaces it. */
  itemId: string;
  /** Booking block, with `customer_id` resolved. */
  block: BookingBlock;
  fallbackCustomerId: number | null;
  blocks: WritableSignal<Map<string, BookingBlock>>;
  emit: (blocks: Map<string, BookingBlock>) => void;
  /** The order was adopted: the scheduler can close. */
  onAdopted: () => void;
  /** The booking was saved: attach it to its line. */
  onAttached: (bookingId: number) => void;
}): void {
  const isNewBooking = !(
    Number(params.block['booking_id'] ?? params.block['id'] ?? 0) > 0
  );
  const blocker = isNewBooking
    ? params.cartService.stationBookingOrderBlocker(params.itemId)
    : null;
  if (blocker) {
    params.toast.error(blocker);
    return;
  }
  params.busy.set(true);
  params.cartService
    .scheduleStationBooking({
      block: params.block,
      fallbackCustomerId: params.fallbackCustomerId,
      replacesItemId: params.itemId,
    })
    .pipe(takeUntilDestroyed(params.destroyRef))
    .subscribe({
      next: (scheduled) => {
        params.busy.set(false);
        if (scheduled.outcome === 'adopted') {
          applyAdoptedStationBooking({
            adopted: scheduled.state,
            warnings: scheduled.warnings,
            replacedItemId: params.itemId,
            blocks: params.blocks,
            emit: params.emit,
            toast: params.toast,
          });
          params.onAdopted();
          return;
        }
        params.onAttached(scheduled.bookingId);
      },
      error: (err) => {
        params.busy.set(false);
        params.toast.error(
          err instanceof StationBookingCartError
            ? err.message
            : err?.error?.message ||
                'No se pudo reservar la estación. Elige otro horario.',
        );
      },
    });
}
