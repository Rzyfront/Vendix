export type PaymentRequestStatus = 'pending' | 'awaiting_confirmation' | 'paid' | 'expired' | 'cancelled';

/** Row of GET /store/payment-requests (the token hash and the S3 key never come back). */
export interface PaymentRequest {
  id: number;
  purpose: string;
  amount: number | string;
  currency: string;
  description: string;
  status: PaymentRequestStatus;
  expires_at: string | null;
  transfer_store_payment_method_id: number | null;
  transfer_reference: string | null;
  transfer_submitted_at: string | null;
  rejection_reason: string | null;
  confirmed_at: string | null;
  paid_at: string | null;
  created_at: string;
  has_receipt: boolean;
}

/** GET /store/payment-requests/:id: the row plus a short-lived presigned receipt URL. */
export interface PaymentRequestDetail extends PaymentRequest {
  receipt_url: string | null;
  /** QUI-1406 — a purchase Addi approved when this request no longer needed it. */
  addi_late?: { status: string; message: string; amount: number; needs_answer: boolean } | null;
}

export interface PaymentRequestPage {
  data: PaymentRequest[];
  total: number;
  totalPages: number;
}

export const PAYMENT_REQUEST_STATUS_LABELS: Record<PaymentRequestStatus, string> = {
  pending: 'Pendiente',
  awaiting_confirmation: 'En revisión',
  paid: 'Pagada',
  expired: 'Vencida',
  cancelled: 'Cancelada',
};

export const PAYMENT_REQUEST_PURPOSE_LABELS: Record<string, string> = {
  service_deposit: 'Anticipo de reserva',
};

const RENTAL_PURPOSE = /^service_rental:(\d+)$/;
/** QUI-1063 — online hotel booking (booking engine); its description names the H- number and room type. */
const LODGING_HOLD_PURPOSE = /^lodging_hold:\d+$/;

/** Reserva que paga un «cobro para reservar»; `null` en los demás. */
export function rentalBookingId(purpose: string | null | undefined): number | null {
  const id = RENTAL_PURPOSE.exec(purpose ?? '')?.[1];
  return id ? Number(id) : null;
}

/**
 * Human label of a request purpose; `service_rental:<booking_id>` is the "Cobro para reservar" of that
 * booking and `lodging_hold:<reservation_id>` the payment of an online hotel booking.
 */
export function paymentRequestPurposeLabel(purpose: string | null | undefined): string {
  const value = purpose ?? '';
  const rental = RENTAL_PURPOSE.exec(value);
  if (rental) return `Cobro para reservar · Reserva #${rental[1]}`;
  if (LODGING_HOLD_PURPOSE.test(value)) return 'Reserva de hotel en línea';
  return PAYMENT_REQUEST_PURPOSE_LABELS[value] ?? value;
}
