/**
 * QUI-1165 — price edited while booking from the agenda (Reservas → Calendario, Agenda).
 *
 * `POST /store/reservations` accepts `final_unit_price` (QUI-1158) with the same rule the
 * POS cart line uses: the product allows price editing (`allow_pos_price_override`) and the
 * user holds `store:pos:price_override` (or is super admin). The server checks it again.
 */
import { differsByAtLeastCents } from '@money-kernel/money-compare';

/** Authorized price edit a booking sends with its order (the booking line is one unit). */
export interface BookingPriceEdit {
  /** Edited final price (taxes included) the booking's order charges. */
  final_unit_price: number;
  /** Optional audit reason, saved on the order line. */
  price_override_reason?: string;
}

/** Product fields the price-edit rule reads (catalog list or plan product). */
export interface PriceOverrideProductFields {
  allow_pos_price_override?: boolean | null;
}

/** Permission that lets the POS (and the agenda) edit a line price. */
export const PRICE_OVERRIDE_PERMISSION = 'store:pos:price_override';

/**
 * Same rule as the POS cart (`pos.component.ts` `canEditItemPrice` + `hasPermission`):
 * the product allows price editing and the user holds the permission or is super admin.
 */
export function canOverrideBookingPrice(
  product: PriceOverrideProductFields | null | undefined,
  permissions: readonly string[],
  roles: readonly string[],
): boolean {
  if (product?.allow_pos_price_override !== true) return false;
  return (
    permissions.includes(PRICE_OVERRIDE_PERMISSION) ||
    roles.includes('super_admin') ||
    roles.includes('SUPER_ADMIN')
  );
}

export type BookingPriceEditResult =
  | { ok: true; edit: BookingPriceEdit | null }
  | { ok: false; error: string };

/**
 * Reads the typed price and reason. A price equal to the charged one (less than one cent
 * apart, as the POS decides) is not an edit: `edit` is null and nothing extra travels.
 */
export function readBookingPriceEdit(
  rawPrice: unknown,
  rawReason: unknown,
  chargedPrice: number,
): BookingPriceEditResult {
  const text = String(rawPrice ?? '').trim();
  const price = Number(text);
  if (!text || !Number.isFinite(price) || price < 0) {
    return { ok: false, error: 'El precio debe ser un número válido' };
  }
  const rounded = Math.round((price + Number.EPSILON) * 100) / 100;
  if (!differsByAtLeastCents(rounded, chargedPrice)) {
    return { ok: true, edit: null };
  }
  const reason = String(rawReason ?? '').trim().slice(0, 500);
  return {
    ok: true,
    edit: {
      final_unit_price: rounded,
      ...(reason ? { price_override_reason: reason } : {}),
    },
  };
}

/** Body fields of an edit for `POST /store/reservations`; empty without an edit. */
export function bookingPriceEditFields(
  edit: BookingPriceEdit | null | undefined,
): Partial<BookingPriceEdit> {
  if (!edit) return {};
  return {
    final_unit_price: edit.final_unit_price,
    ...(edit.price_override_reason ? { price_override_reason: edit.price_override_reason } : {}),
  };
}
