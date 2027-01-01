import type { ReceiptMissingField } from './receipt-handoff.contract';

export type PaymentCheckChannel = 'vex' | 'whatsapp' | 'screen';
export type PaymentCheckStatus = 'confirmed' | 'pending' | 'already_used' | 'mismatch';
export const PAYMENT_CHECK_PERMISSION = 'store:payments:check';
/** Sin foto ni hora: cuánto se mira hacia atrás. */
export const CHECK_LOOKBACK_MINUTES = 30;
/** Con hora leída, si la tienda no configuró su margen en el asistente. */
export const CHECK_RECEIPT_WINDOW_MINUTES = 10;
export const CHECK_FOLLOW_UP_MINUTES = 5;
export const CHECK_FOLLOW_UP_EVERY_SECONDS = 15;

/** Tienda y persona salen del contexto, nunca de la entrada. */
export type PaymentCheckInput = { channel: PaymentCheckChannel; payment_ref?: string } & (
  | { attachment_id: string; amount?: never; around?: never }
  /** `around`: ISO con zona. */
  | { amount: number; around?: string; attachment_id?: never }
);

export interface PaymentCheckDifference {
  field: 'amount' | 'occurred_at' | 'destination_account';
  /** Lo que dice la foto o la pregunta. */
  asked: string | null;
  /** Lo que dice el aviso del banco. */
  bank: string | null;
  /** Lo que dice la venta indicada, si la diferencia es con ella. */
  sale?: string | null;
}

export interface PaymentCheckSaleOption {
  /** `order_payment:123` */
  payment_ref: string;
  /** «Mesa 12», «Orden #A-104». */
  order_label: string;
  amount: number;
  registered_at: string;
  /** El comprobante guardado en la venta dice otro valor que el aviso. Solo advierte. */
  receipt_warning?: string;
}

/**
 * Cobro de una orden hecho ahora mismo: con esto el panel saca su ticket.
 * El panel imprime con la respuesta de la acción, no al releerla: solo se guarda para
 * recuperar el ticket de quien perdió esa respuesta.
 */
export interface ChargeTicketRef {
  order_id: number;
  payment_id?: number;
  /** El pago de la orden se registra después de responder. */
  await_payment?: boolean;
  /** Cobro en ruta: parada liquidada o ruta cerrada. La orden se entrega, y factura, después. */
  route?: 'settle' | 'close';
  /** `false`: sin tiquete de despacho (la remisión ya lo es). */
  dispatch?: false;
  /** `false`: este cobro no emite la factura; el ticket no la espera. */
  invoice?: false;
  /** Pago en línea por confirmar (`payment_id`): el ticket sale cuando se apruebe. */
  pending?: true;
  /** La misma petición cobró y despachó: el tiquete de despacho «Al vender» aún no ha salido. */
  shipped_now?: true;
  /** Cobro como venta del POS: factura al cobrar, aunque la orden lleve domicilio. */
  invoices_now?: true;
  /** Quedó una transferencia esperando al banco; `payment_id` dice cuál, si se sabe. */
  awaiting_transfer?: true;
}

export interface PaymentCheckAnswer {
  /** Solo después de «Aplicar»: la venta que cobró esta consulta. */
  ticket_cobro?: ChargeTicketRef;
  outcome: 'answered';
  check_id: number;
  status: PaymentCheckStatus;
  asked_amount: number;
  /** Solo con aviso auténtico que corresponde a lo preguntado. */
  bank_notice: null | {
    notice_id: number;
    amount: number;
    occurred_at: string;
    bank: string;
    payer_name: string | null;
    payer_bank: string | null;
    account_last4: string | null;
  };
  used_in: null | {
    payment_ref: string;
    order_label: string;
    used_at: string;
    /** Quién lo registró; null = el asistente. */
    used_by: string | null;
    same_payment: boolean;
  };
  differences: PaymentCheckDifference[];
  /** Máximo 5. Vacío para quien no puede validar. */
  sale_options: PaymentCheckSaleOption[];
  can_apply: boolean;
  /** null = ya no se espera más. */
  follow_up_until: string | null;
  /** Llegó algo, pero no se pudo comprobar. */
  untrusted_notice: boolean;
  /** Llegó un aviso que puede ser este y espera que digan de qué tienda es. Sin sus datos: puede ser de otra. */
  awaiting_store?: boolean;
  /** La foto dice que la transferencia no se ha hecho. */
  receipt_state: null | 'scheduled' | 'rejected';
  /** Venta a la que se aplicó desde esta consulta. */
  applied_to: null | { payment_ref: string; order_label: string };
  /** De varios pagos iguales, el aviso que eligió la persona: esta consulta ya no mira otro. */
  picked_notice_id?: number;
  /** Con `already_used`: hay un pago igual ya usado, pero el preguntado puede ser otro. Con `follow_up_until` se sigue esperando. */
  maybe_other?: boolean;
  /** El cobro quedó hecho, pero falló un paso posterior: hay que revisar la mesa o la orden. */
  warning?: boolean;
}

export interface PaymentCheckNoAnswer {
  outcome: 'needs_input';
  reason: 'assistant_off' | 'reading_off' | 'unreadable' | 'missing_amount' | 'not_receipt' | 'several_matches' | 'reading';
  /** Solo en several_matches: la consulta donde se elige, para que conserve su comprobante. */
  check_id: number | null;
  /** Solo en several_matches; solo avisos con ese mismo valor. Puede ser uno solo si la foto no muestra la hora. `used`: ya respalda otra venta. */
  matches: Array<{ notice_id: number; occurred_at: string; payer_name: string | null; bank: string; used: boolean }>;
  /** El valor preguntado o leído, si se supo. */
  asked_amount: number | null;
  /** Lo que no se alcanzó a leer en la foto. */
  missing: ReceiptMissingField[];
}

export type PaymentCheckResult = PaymentCheckAnswer | PaymentCheckNoAnswer;
/** Lo que devuelve la API: la respuesta y su texto en palabras. */
export type PaymentCheckView = PaymentCheckResult & { message: string };

/** Interno: la consulta terminó de esperar (llegó, o se venció el tiempo). */
export const PAYMENT_CHECK_SETTLED_EVENT = 'payment_validation.check_settled';
export interface PaymentCheckSettledEvent {
  check_id: number;
  store_id: number;
  user_id: number;
  channel: PaymentCheckChannel;
  answer: PaymentCheckResult;
}
