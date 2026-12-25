import { dianVerdictFromStatus } from '../../../store/invoicing/utils/invoice-number-recycle.util';

/** La DIAN no contestó de forma definitiva: el documento pudo quedar recibido. */
export const VENDOR_SUPPORT_UNCERTAIN_CODE = 'VENDOR_SUPPORT_FISCAL_UNCERTAIN';

/** Pasado este tiempo, un envío sin cerrar se considera interrumpido. */
export const VENDOR_SUPPORT_SEND_STALE_MS = 3 * 60 * 1000;

export type VendorSupportTransmissionOutcome =
  | 'none'
  | 'accepted'
  /** Aceptado en Sandbox: es una prueba, la DIAN no lo tiene como documento. */
  | 'accepted_test'
  | 'in_progress'
  | 'uncertain'
  | 'rejected'
  | 'failed'
  | 'cancelled';

export interface VendorSupportTransmissionLike {
  transmission_status: string;
  error_code?: string | null;
  sent_at?: Date | string | null;
  provider_response?: unknown;
}

/** Ambiente al que se envió; `null` si no quedó guardado. */
export function transmissionEnvironment(
  transmission: Pick<VendorSupportTransmissionLike, 'provider_response'> | null,
): 'test' | 'production' | null {
  const value = (
    transmission?.provider_response as { environment?: unknown } | null
  )?.environment;
  return value === 'test' || value === 'production' ? value : null;
}

/**
 * Respuesta que no permite afirmar que la DIAN rechazó el documento. Solo el
 * código 99 con errores es un rechazo: con 98 («en proceso»), 66 («no
 * encontrado») o cualquier otro, todavía puede aceptarlo.
 */
export function isInconclusiveDianResponse(provider_data: unknown): boolean {
  const already_processed =
    (provider_data as { already_processed?: boolean } | null | undefined)
      ?.already_processed === true;
  // La regla 90 («ya procesado») también llega como 99 con errores.
  return (
    already_processed ||
    dianVerdictFromStatus({ provider_data }) !== 'rejected'
  );
}

/**
 * Qué se sabe del envío a la DIAN. `rejected` y `failed` son seguros (la DIAN
 * no tiene el documento); `uncertain` no lo es: solo se puede reenviar igual.
 */
export function vendorSupportTransmissionOutcome(
  transmission: VendorSupportTransmissionLike | null | undefined,
  now: Date = new Date(),
): VendorSupportTransmissionOutcome {
  if (!transmission) return 'none';
  switch (transmission.transmission_status) {
    case 'accepted':
      // Sin ambiente guardado se trata como real: nunca se libera por error.
      return transmissionEnvironment(transmission) === 'test'
        ? 'accepted_test'
        : 'accepted';
    case 'cancelled':
      return 'cancelled';
    case 'rejected':
      return isInconclusiveDianResponse(transmission.provider_response)
        ? 'uncertain'
        : 'rejected';
    case 'error':
      return transmission.error_code === VENDOR_SUPPORT_UNCERTAIN_CODE
        ? 'uncertain'
        : 'failed';
    case 'submitted':
    case 'signing':
    case 'signed': {
      const sent_at = transmission.sent_at
        ? new Date(transmission.sent_at).getTime()
        : 0;
      return now.getTime() - sent_at < VENDOR_SUPPORT_SEND_STALE_MS
        ? 'in_progress'
        : 'uncertain';
    }
    case 'contingency':
      return 'uncertain';
    default:
      return 'failed';
  }
}

export type VendorSupportVoidBlock = 'accepted' | 'in_progress' | 'uncertain';

export const VENDOR_SUPPORT_VOID_BLOCK_MESSAGES: Record<
  VendorSupportVoidBlock,
  string
> = {
  accepted:
    'La DIAN ya lo aceptó: solo se puede anular con una nota de ajuste.',
  in_progress: 'Se está enviando a la DIAN. Espera el resultado.',
  uncertain:
    'No sabemos si la DIAN lo recibió. Vuelve a enviarlo para confirmar antes de anularlo.',
};

/** Lo que se puede hacer con el documento; la pantalla solo lo muestra. */
export function vendorSupportActions(
  status: string,
  outcome: VendorSupportTransmissionOutcome,
) {
  const approved = status === 'approved' || status === 'paid';
  // Solo la DIAN impide anular. Uno pagado que ella no tiene sí se anula: si el
  // error está en un valor, es la única salida. Se reversan compra y pago.
  const void_block: VendorSupportVoidBlock | null =
    approved &&
    (outcome === 'accepted' ||
      outcome === 'in_progress' ||
      outcome === 'uncertain')
      ? outcome
      : null;
  const retryable =
    outcome === 'none' || outcome === 'failed' || outcome === 'rejected';
  return {
    can_edit: status === 'pending',
    /** Corregir datos del proveedor sin tocar los valores ya contabilizados. */
    can_correct: approved && retryable,
    can_transmit: approved && (retryable || outcome === 'uncertain'),
    /** Aceptado (o probado en Sandbox): se anula o corrige con una nota. */
    can_adjust:
      approved && (outcome === 'accepted' || outcome === 'accepted_test'),
    void_blocked_reason: void_block
      ? VENDOR_SUPPORT_VOID_BLOCK_MESSAGES[void_block]
      : null,
  };
}
