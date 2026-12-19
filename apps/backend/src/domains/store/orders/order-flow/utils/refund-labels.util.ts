/**
 * QUI-1300 — etiquetas en español simple y formato monetario compartido entre
 * el tiquete individual de reembolso y la sección de reembolsos de la
 * reimpresión de la orden.
 */

const REFUND_STATE_LABELS: Record<string, string> = {
  completed: 'Completado',
  processing: 'En proceso',
  pending_approval: 'Pendiente de aprobación',
  requested: 'Solicitado',
  approved: 'Aprobado',
  failed: 'Fallido',
  cancelled: 'Cancelado',
};

const REFUND_METHOD_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  bank_transfer: 'Transferencia bancaria',
  store_credit: 'Billetera del cliente',
  original_payment: 'Medio de pago original',
  gateway: 'Pasarela de pago',
  card: 'Tarjeta',
};

export function formatRefundStateLabel(state: string | null | undefined): string {
  if (!state) return 'Registrado';
  return REFUND_STATE_LABELS[state] ?? state;
}

export function formatRefundMethodLabel(
  method: string | null | undefined,
  opts?: {
    originalPaymentLabel?: string | null;
    isSplitPayment?: boolean;
  },
): string {
  if (!method) return 'Medio no especificado';
  if (method === 'original_payment') {
    if (opts?.isSplitPayment) return 'Pago dividido (medio original)';
    if (opts?.originalPaymentLabel?.trim()) return opts.originalPaymentLabel.trim();
  }
  return REFUND_METHOD_LABELS[method] ?? method;
}

export function formatRefundMoney(amount: number): string {
  const rounded = Math.round((Number(amount) || 0) * 100) / 100;
  return `$${rounded.toLocaleString('es-CO')}`;
}

/**
 * Nombre de quien hizo el reembolso para el papel del cliente. Sin nombre no
 * se imprime nada: el correo del empleado nunca sale en un tiquete.
 */
export function formatRefundActorName(
  user?: {
    first_name?: string | null;
    last_name?: string | null;
  } | null,
): string | null {
  if (!user) return null;
  const full = [user.first_name, user.last_name]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ');
  return full || null;
}
