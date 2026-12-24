/** QUI-1351 — quién subió el comprobante vigente de cada pago. */
export const RECEIPT_UPLOADED_BY_CUSTOMER = 'Cliente';

export const RECEIPT_EVENTS = ['payment_receipt_uploaded', 'payment_receipt_replaced'];

/** El evento y la fecha del pago se escriben en la misma transacción. */
const SAME_UPLOAD_MS = 60_000;

interface ReceiptEventRow {
  payment_id: number | null;
  actor_label: string | null;
  created_at: Date | string;
}

interface OrderEventsReader {
  order_events: { findMany(args: unknown): Promise<ReceiptEventRow[]> };
}

/**
 * La subida desde la tienda en línea guarda el archivo sin evento de historial:
 * sin evento, o con uno anterior al archivo vigente, lo subió el cliente.
 */
export function receiptUploaderFrom(
  uploadedAt: Date | string | null | undefined,
  lastEvent: ReceiptEventRow | undefined,
): string {
  if (!lastEvent) return RECEIPT_UPLOADED_BY_CUSTOMER;
  if (uploadedAt) {
    const gap = new Date(uploadedAt).getTime() - new Date(lastEvent.created_at).getTime();
    if (gap > SAME_UPLOAD_MS) return RECEIPT_UPLOADED_BY_CUSTOMER;
  }
  return lastEvent.actor_label ?? RECEIPT_UPLOADED_BY_CUSTOMER;
}

export async function loadReceiptUploaders(
  db: unknown,
  storeId: number,
  payments: Array<{
    id: number;
    receipt_s3_key?: string | null;
    receipt_uploaded_at?: Date | string | null;
  }>,
): Promise<Map<number, string>> {
  const withReceipt = payments.filter((payment) => payment.receipt_s3_key);
  const uploaders = new Map<number, string>();
  if (!withReceipt.length) return uploaders;
  const events = await (db as OrderEventsReader).order_events.findMany({
    where: {
      store_id: storeId,
      payment_id: { in: withReceipt.map((payment) => payment.id) },
      event_type: { in: RECEIPT_EVENTS },
    },
    select: { payment_id: true, actor_label: true, created_at: true },
    orderBy: { id: 'asc' },
  });
  // Ascendente: el último evento de cada pago gana.
  const last = new Map(events.map((event) => [event.payment_id, event]));
  for (const payment of withReceipt) {
    uploaders.set(payment.id, receiptUploaderFrom(payment.receipt_uploaded_at, last.get(payment.id)));
  }
  return uploaders;
}
