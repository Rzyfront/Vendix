import type { ReceiptReading } from '../payment-validation.types';

/** sha256 en hex de los bytes originales. Lo calcula SIEMPRE el servidor. */
export type ReceiptSha256 = string;
export const receiptFileKey = (sha256: ReceiptSha256) => `file:${sha256}`;
export const RECEIPT_MIN_CONFIDENCE = 70;
export type ReceiptMissingField = 'amount' | 'occurred_at' | 'confidence';

/**
 * `rejected`: el comprobante dice que la transferencia no se hizo.
 * `not_receipt`: el archivo claramente no es un comprobante de transferencia.
 */
export type ReceiptHandoffReading = ReceiptReading & { rejected?: boolean; not_receipt?: boolean };

export interface ReceiptHandoff {
  store_id: number;
  sha256: ReceiptSha256;
  /** Fila de `payment_ai_analyses`. */
  analysis_id: number;
  reading: ReceiptHandoffReading;
  /** Vacío = no se vuelve a leer. */
  missing: ReceiptMissingField[];
  /** ISO UTC. */
  read_at: string;
}

export type ReadOnceResult =
  | { status: 'ready'; handoff: ReceiptHandoff; reused: boolean }
  | { status: 'in_progress' }
  | { status: 'unreadable' | 'no_balance' | 'ai_disabled' };
