/** Tipo del aviso en vivo: `order.*` no entra a la campana ni suena como aviso. */
export const PAYMENT_VOICE_EVENT = 'order.payment_voice';

export const PAYMENT_VOICE_CLAIM_ROLES = ['origin', 'open_register', 'announce_all'] as const;
export type PaymentVoiceClaimRole = (typeof PAYMENT_VOICE_CLAIM_ROLES)[number];

/** Lo recibe toda la tienda: nunca lleva valor, banco ni nombre. */
export interface PaymentVoiceSignal {
  type: typeof PAYMENT_VOICE_EVENT;
  event_id: string;
  /** `order_payment:<id>` o `payment_request:<id>`. */
  payment_ref: string | null;
  order_id: number | null;
  cash_session_id: number | null;
  created_by_user_id: number | null;
}

export interface PaymentVoiceClaim {
  event_id: string;
  device_id: string;
  as: PaymentVoiceClaimRole;
}

export interface PaymentVoiceClaimResult {
  play: boolean;
  text: string | null;
  tone: 'confirmed' | 'review' | null;
}
