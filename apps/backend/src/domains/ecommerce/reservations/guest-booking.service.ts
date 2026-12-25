import { Injectable } from '@nestjs/common';
import { user_state_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { emailEquals, normalizeEmail } from '@common/utils/email.util';
import { toGuestContactColumns } from '@common/utils/guest-contact.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { CustomersService } from '../../store/customers/customers.service';
import { GuestBookingDto } from './dto/guest-booking.dto';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Advisory-lock namespace (QUI-1095) that serializes, per store, the storefront
 * bookings that create a NEW guest customer: `pg_try_advisory_xact_lock(KEY, store_id)`.
 */
export const GUEST_BOOKING_LOCK_KEY = 109501;

/**
 * Text of the 409 when the per-store lock is busy (QUI-1095). The lock serializes
 * every new guest of the store, whatever their slot, so the visitor is told to
 * retry, not that their time is taken.
 */
export const GUEST_BOOKING_BUSY_MESSAGE =
  'Estamos procesando otras reservas en este momento: vuelve a intentar en unos segundos.';

/**
 * Tries to take the lock before answering 409. Between tries the request waits
 * WITHOUT a pool connection (backoff 100, 200, 400, 800 ms… with jitter, about
 * 4 s in total), so a queue of guests never drains the shared global pool.
 */
export const GUEST_BOOKING_LOCK_ATTEMPTS = 8;
const GUEST_BOOKING_LOCK_BASE_DELAY_MS = 100;
const GUEST_BOOKING_LOCK_MAX_DELAY_MS = 800;

/**
 * New guests of one store handled at once by this process (the holder plus
 * those waiting for their turn). Beyond it the request gets 409 right away.
 */
export const GUEST_BOOKING_MAX_IN_FLIGHT = 4;

/** Longest wait for a free pool connection to try the lock. */
const GUEST_BOOKING_LOCK_MAX_WAIT_MS = 2_000;

/**
 * Resolves who owns a booking made without a session (switch
 * `ecommerce.checkout.allow_guest_booking`). The store ALWAYS comes from the
 * request's domain context: nothing the visitor sends can pick a store or a
 * customer.
 */
@Injectable()
export class GuestBookingService {
  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly customersService: CustomersService,
  ) {}

  /**
   * Read-only first half of the guest resolution (QUI-1095): checks the store
   * switch and the contact data, and returns the existing customer of this
   * store with that email (used as is: no field of the account is read back
   * or overwritten by an anonymous caller), or `null` when the guest is new.
   * Nothing is written, so a booking refused later (slot taken, outside the
   * store hours) leaves no guest behind.
   */
  async findCustomerId(guest?: GuestBookingDto | null): Promise<number | null> {
    const { storeId, email } = await this.assertGuest(guest);
    const existing = await this.globalPrisma.users.findFirst({
      where: {
        email: emailEquals(email),
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
        state: { not: user_state_enum.archived },
      },
      select: { id: true },
    });
    return existing?.id ?? null;
  }

  /**
   * Second half: creates the guest customer with the same helper the guest
   * checkout uses. Called by the booking only after its slot was validated.
   */
  async createCustomerId(guest?: GuestBookingDto | null): Promise<number> {
    const { storeId, name, email, phone } = await this.assertGuest(guest);
    const [firstName, ...rest] = name.split(/\s+/);
    // The phone is NOT handed to the helper: it also matches (and rewrites)
    // customers by phone, which would attach the booking to a stranger's account.
    const resolved = await this.customersService.resolveGuestCustomerForCheckout(
      storeId,
      {
        first_name: firstName,
        last_name: rest.join(' ') || null,
        email: normalizeEmail(email),
      },
    );
    if (!resolved) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_014);
    }
    if (resolved.was_created) {
      await this.globalPrisma.users.update({
        where: { id: resolved.customer_id },
        data: { phone: phone.replace(/\s+/g, '') },
      });
      // QUI-1256: `customer.created` left before the phone was saved.
      this.customersService.announceContactChange(storeId, resolved.customer_id);
    }
    return resolved.customer_id;
  }

  /** New-guest bookings in progress per store in this process (QUI-1095). */
  private readonly inFlight = new Map<number, number>();

  /**
   * Runs a booking that will create a NEW guest customer while holding
   * `pg_try_advisory_xact_lock(GUEST_BOOKING_LOCK_KEY, store_id)` (QUI-1095).
   * Two new guests of the same store are served one after the other: the second
   * runs its slot checks once the first booking is committed, so it is refused
   * BEFORE creating its customer instead of leaving it behind with no booking.
   * The booking writes on its own connections and completes before the lock
   * transaction ends, so the lock covers it (same pattern as the payroll run).
   *
   * - The lock is never waited for on a connection: a busy lock ends the attempt's
   *   transaction at once and the next try comes after a pause with no connection.
   * - At most `GUEST_BOOKING_MAX_IN_FLIGHT` new guests per store are in progress;
   *   past that, or after the last attempt, or with no free connection to try
   *   (P2028): 409 `SERVICE_BOOKING_CONCURRENCY_001` and nothing is written.
   * - Once `run` succeeded its booking is committed: a failure closing the lock
   *   transaction (e.g. its timeout) does not turn it into an error.
   */
  async withNewGuestLock<T>(run: () => Promise<T>): Promise<T> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_013);

    const busy = () =>
      new VendixHttpException(ErrorCodes.SERVICE_BOOKING_CONCURRENCY_001, GUEST_BOOKING_BUSY_MESSAGE);
    const current = this.inFlight.get(storeId) ?? 0;
    if (current >= GUEST_BOOKING_MAX_IN_FLIGHT) throw busy();
    this.inFlight.set(storeId, current + 1);
    try {
      for (let attempt = 0; attempt < GUEST_BOOKING_LOCK_ATTEMPTS; attempt++) {
        if (attempt > 0) await this.pause(lockRetryDelay(attempt - 1));
        const outcome = await this.tryWithLock(storeId, run);
        if (outcome.locked) return outcome.result;
      }
      throw busy();
    } finally {
      const left = (this.inFlight.get(storeId) ?? 1) - 1;
      if (left > 0) this.inFlight.set(storeId, left);
      else this.inFlight.delete(storeId);
    }
  }

  /**
   * One attempt: a short transaction that tries the lock and, only if it got it,
   * runs the booking inside. A busy lock closes the transaction immediately.
   */
  private async tryWithLock<T>(
    storeId: number,
    run: () => Promise<T>,
  ): Promise<{ locked: false } | { locked: true; result: T }> {
    let locked = false;
    let finished = false;
    let result: T | undefined;
    try {
      await this.globalPrisma.$transaction(
        async (tx: {
          $queryRaw: <R>(query: TemplateStringsArray, ...values: unknown[]) => Promise<R>;
        }) => {
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${GUEST_BOOKING_LOCK_KEY}::integer, ${storeId}::integer) AS locked`;
          if (rows[0]?.locked !== true) return;
          locked = true;
          result = await run();
          finished = true;
        },
        { maxWait: GUEST_BOOKING_LOCK_MAX_WAIT_MS, timeout: 60_000 },
      );
    } catch (err) {
      if (finished) return { locked: true, result: result as T };
      if (!locked && isNoConnection(err)) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_BOOKING_CONCURRENCY_001,
          GUEST_BOOKING_BUSY_MESSAGE,
        );
      }
      throw err;
    }
    return locked ? { locked: true, result: result as T } : { locked: false };
  }

  /** Wait between lock attempts; holds no connection. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Store switch (403 `STATION_BOOKING_013`) and contact data (400 `STATION_BOOKING_014`). */
  private async assertGuest(guest?: GuestBookingDto | null) {
    const storeId = RequestContextService.getContext()?.store_id;
    // Without a resolvable store the switch cannot be verified: fail closed.
    if (!storeId || !(await this.isAllowed(storeId))) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_013);
    }

    const name = guest?.name?.trim();
    const email = guest?.email?.trim();
    const phone = guest?.phone?.trim();
    if (!name || !email || !phone || !EMAIL_PATTERN.test(email)) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_014);
    }
    return { storeId, name, email, phone };
  }

  /**
   * Keeps what the visitor typed (name, phone, email) on the booking, so the
   * agenda shows it even when the booking belongs to an existing customer
   * whose profile is never rewritten by an anonymous caller.
   */
  async recordContact(bookingId: number, guest?: GuestBookingDto | null): Promise<void> {
    const storeId = RequestContextService.getContext()?.store_id;
    const data = toGuestContactColumns(guest);
    if (!storeId || !data) return;
    await this.globalPrisma.bookings.updateMany({
      where: { id: bookingId, store_id: storeId },
      data,
    });
  }

  private async isAllowed(storeId: number): Promise<boolean> {
    const row = await this.globalPrisma.store_settings.findFirst({
      where: { store_id: storeId },
      orderBy: { id: 'desc' },
      select: { settings: true },
    });
    const settings = (row?.settings as any) ?? {};
    return settings.ecommerce?.checkout?.allow_guest_booking === true;
  }
}

/** Backoff before retry `n` (0-based): 100, 200, 400, 800, 800… ms, ±50 % jitter. */
function lockRetryDelay(n: number): number {
  const base = Math.min(GUEST_BOOKING_LOCK_BASE_DELAY_MS * 2 ** n, GUEST_BOOKING_LOCK_MAX_DELAY_MS);
  return Math.round(base * (0.5 + Math.random()));
}

/**
 * Prisma could not open the lock transaction in `maxWait` (P2028): the pool has
 * no free connection. Matched by code only, never by message text. Nothing was
 * written yet.
 */
function isNoConnection(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2028';
}
