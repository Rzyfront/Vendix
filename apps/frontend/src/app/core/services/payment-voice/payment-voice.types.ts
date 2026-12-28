/** Mensaje en vivo «entró un pago» (`order.payment_voice`): no trae valor ni nombre. */
export const PAYMENT_VOICE_EVENT = 'order.payment_voice';

/** Lo exige reclamar un anuncio (`POST store/payment-voice/claim`): cocina no oye pagos. */
export const PAYMENT_VOICE_PERMISSION = 'store:orders:read';

export interface PaymentVoiceSignal {
  type: typeof PAYMENT_VOICE_EVENT;
  event_id: string;
  /** `order_payment:<id>` o `payment_request:<id>`. */
  payment_ref: string | null;
  order_id: number | null;
  cash_session_id: number | null;
  created_by_user_id: number | null;
}

export type PaymentVoiceTone = 'confirmed' | 'review';

export type PaymentVoiceClaimRole = 'origin' | 'open_register' | 'announce_all';

export interface PaymentVoiceClaimResult {
  play: boolean;
  text: string | null;
  tone: PaymentVoiceTone | null;
}

export function isPaymentVoiceSignal(data: unknown): data is PaymentVoiceSignal {
  const signal = data as Partial<PaymentVoiceSignal> | null;
  return signal?.type === PAYMENT_VOICE_EVENT && typeof signal.event_id === 'string';
}
