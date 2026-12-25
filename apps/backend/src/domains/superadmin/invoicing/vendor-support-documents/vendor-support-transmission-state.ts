/** La DIAN no contestó de forma definitiva: el documento pudo quedar recibido. */
export const VENDOR_SUPPORT_UNCERTAIN_CODE = 'VENDOR_SUPPORT_FISCAL_UNCERTAIN';

/** Pasado este tiempo, un envío sin cerrar se considera interrumpido. */
export const VENDOR_SUPPORT_SEND_STALE_MS = 3 * 60 * 1000;

export type VendorSupportTransmissionOutcome =
  | 'none'
  | 'accepted'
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

/** Respuesta que no permite afirmar que la DIAN rechazó el documento. */
export function isInconclusiveDianResponse(provider_data: unknown): boolean {
  const data = (provider_data ?? {}) as {
    timed_out?: boolean;
    already_processed?: boolean;
    dian_status_code?: string;
  };
  return (
    data.timed_out === true ||
    data.already_processed === true ||
    data.dian_status_code === 'unknown' ||
    data.dian_status_code === 'PARSE_ERROR'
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
      return 'accepted';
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

export type VendorSupportVoidBlock =
  | 'paid'
  | 'accepted'
  | 'in_progress'
  | 'uncertain';

export const VENDOR_SUPPORT_VOID_BLOCK_MESSAGES: Record<
  VendorSupportVoidBlock,
  string
> = {
  paid: 'Ya está pagado: no se puede anular.',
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
  let void_block: VendorSupportVoidBlock | null = null;
  // La razón de la DIAN va primero: es la que explica qué hacer.
  if (
    approved &&
    (outcome === 'accepted' ||
      outcome === 'in_progress' ||
      outcome === 'uncertain')
  ) {
    void_block = outcome;
  } else if (status === 'paid' && outcome !== 'rejected') {
    // Rechazado y pagado sí se anula: si el error está en un valor, es la única
    // forma de corregirlo. Se reversan la compra y su pago.
    void_block = 'paid';
  }
  const retryable =
    outcome === 'none' || outcome === 'failed' || outcome === 'rejected';
  return {
    can_edit: status === 'pending',
    /** Corregir datos del proveedor sin tocar los valores ya contabilizados. */
    can_correct: approved && retryable,
    can_transmit: approved && (retryable || outcome === 'uncertain'),
    void_blocked_reason: void_block
      ? VENDOR_SUPPORT_VOID_BLOCK_MESSAGES[void_block]
      : null,
  };
}
