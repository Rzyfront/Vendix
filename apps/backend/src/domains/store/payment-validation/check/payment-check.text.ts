import { formatStoreDate, formatStoreTime, localDateString } from '../../../../common/utils/store-timezone.util';
import type {
  PaymentCheckAnswer,
  PaymentCheckDifference,
  PaymentCheckNoAnswer,
  PaymentCheckResult,
} from '../contracts/payment-check.contract';

export interface CheckTextOptions {
  tz: string;
  /** La persona puede validar pagos. */
  can_validate: boolean;
  /** Ofrecer aplicarlo desde aquí; sin esto se indica la pantalla. */
  offer_apply?: boolean;
  now?: Date;
}

const MAX_NAME = 60;
export const APPLIED_WARNING = 'El cobro quedó hecho, pero un paso posterior no se completó. Revisa la mesa o la orden.';
const ASSISTANT = 'Pagos › Asistente de validación';
const CHOOSE_STORE = 'Quien administra las tiendas lo elige en Pagos › Bandeja de avisos. No entregues todavía.';
const MISSING_LABEL = { amount: 'el valor', occurred_at: 'la hora', confidence: 'los datos con claridad' } as const;

/** La misma respuesta corta en el chat de Vex y en WhatsApp. */
export function describeCheck(result: PaymentCheckResult, options: CheckTextOptions): string {
  const lines = result.outcome === 'answered' ? answered(result, options) : unanswered(result, options);
  return lines.filter(Boolean).join('\n');
}

export function checkMoney(value: number): string {
  const digits = Number.isInteger(value) ? 0 : 2;
  return `$${value.toLocaleString('es-CO', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** «a las 3:42 p. m.», y con la fecha si no fue hoy. */
export function checkWhen(iso: string, tz: string, now = new Date()): string {
  const date = new Date(iso);
  const time = `a las ${formatStoreTime(date, tz)}`;
  return localDateString(date, tz) === localDateString(now, tz) ? time : `el ${formatStoreDate(date, tz)} ${time}`;
}

/** «a la Mesa 12», «a la Orden #A-104», «al Anticipo #7», «a Domicilios». */
export const toSale = (label: string): string =>
  /^(Mesa|Orden|Terraza|Barra)\b/.test(label) ? `a la ${label}` : /^Anticipo\b/.test(label) ? `al ${label}` : `a ${label}`;

/** Un nombre que llega en un aviso es un dato: sin saltos, formato ni enlaces. */
export function plainName(text: string | null | undefined): string | null {
  const clean = (text ?? '')
    .replace(/[^\p{L}\p{N} .,&'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
  return clean || null;
}

function answered(answer: PaymentCheckAnswer, options: CheckTextOptions): string[] {
  const { tz, now } = options;
  const notice = answer.bank_notice;
  const payer = plainName(notice?.payer_name);
  const payerBank = plainName(notice?.payer_bank);
  const detail = notice
    ? `${checkMoney(notice.amount)} ${checkWhen(notice.occurred_at, tz, now)}${payer ? `, de ${payer}` : ''}. Banco: ${plainName(notice.bank) ?? 'sin dato'}.${payerBank ? ` Pagó desde ${payerBank}.` : ''}`
    : '';
  switch (answer.status) {
    case 'confirmed':
      return [`✅ Confirmado: entraron ${detail}`, ...receiptWarnings(answer), applyLine(answer, options), answer.warning ? `⚠️ ${APPLIED_WARNING}` : ''];
    case 'already_used': {
      const used = answer.used_in;
      if (used?.same_payment) {
        return [`✅ Este pago ya estaba validado en ${used.order_label}.`, detail && `Entraron ${detail}`];
      }
      const where = used
        ? ` en ${used.order_label}, ${checkWhen(used.used_at, tz, now)}. Lo registró ${plainName(used.used_by) ?? 'el asistente de pagos'}`
        : '';
      if (answer.maybe_other) {
        return [
          `🔁 Hay un pago igual que ya se usó${where}.`,
          detail && `Entraron ${detail}`,
          answer.awaiting_store
            ? `Llegó otro aviso igual, pero falta decir de qué tienda es. ${CHOOSE_STORE}`
            : answer.follow_up_until
              ? 'Si es ese, no lo uses para otra venta. Si es otro, todavía no se refleja: sigo revisando unos minutos y te digo si llega.'
              : 'No llegó otro pago igual. Mira tu banco antes de entregar.',
        ];
      }
      return [`🔁 Ese pago ya se usó${where}.`, detail && `Entraron ${detail}`, 'No lo uses para otra venta.'];
    }
    case 'mismatch':
      return [
        '⚠️ No coincide. No entregues todavía.',
        ...answer.differences.map((diff) => difference(diff, options)),
        detail && `En el banco: ${detail}`,
        answer.differences.some((diff) => diff.field === 'destination_account')
          ? `Esa cuenta no está entre las de la tienda. Si es tu llave Bre-B, agrégala en ${ASSISTANT} › Conectar mi banco y envíame la foto otra vez.`
          : '',
      ];
    case 'pending':
      return pending(answer);
  }
}

function pending(answer: PaymentCheckAnswer): string[] {
  const asked = checkMoney(answer.asked_amount);
  if (answer.receipt_state === 'scheduled') {
    return [
      `⏳ La foto dice que la transferencia de ${asked} está programada: todavía no se ha hecho.`,
      'Pide que la hagan ahora y envíame el nuevo comprobante.',
    ];
  }
  if (answer.receipt_state === 'rejected') {
    return [`⚠️ La foto dice que la transferencia de ${asked} fue rechazada: la plata no salió.`, 'Pide que la repitan.'];
  }
  if (answer.awaiting_store) {
    return [
      `⏳ Llegó un aviso por ${asked}, pero falta decir de qué tienda es${answer.untrusted_notice ? ' y no pude comprobar que sea del banco' : ''}.`,
      CHOOSE_STORE,
      answer.follow_up_until ? 'Sigo revisando unos minutos y te digo si es de esta tienda.' : '',
    ];
  }
  if (answer.untrusted_notice) {
    return [
      `⏳ Llegó un aviso por ${asked}, pero no pude comprobar que sea del banco.`,
      'Revísalo en Pagos › Bandeja de avisos antes de entregar.',
    ];
  }
  return answer.follow_up_until
    ? [`⏳ Todavía no se refleja un pago de ${asked}.`, 'Sigo revisando unos minutos y te digo si llega.']
    : [
        `⏳ No llegó: el banco no ha avisado de un pago de ${asked}.`,
        'El pago sigue pendiente. Mira tu banco antes de entregar.',
      ];
}

/** Con varias ventas dice de cuál habla. */
function receiptWarnings({ sale_options }: PaymentCheckAnswer): string[] {
  return sale_options.flatMap(({ receipt_warning, order_label }) =>
    receipt_warning ? [`⚠️ ${sale_options.length > 1 ? `${order_label}: ` : ''}${receipt_warning}.`] : [],
  );
}

function applyLine(answer: PaymentCheckAnswer, { can_validate, offer_apply = true }: CheckTextOptions): string {
  if (answer.applied_to) return `Ya quedó aplicado ${toSale(answer.applied_to.order_label)}.`;
  if (!can_validate) return 'Para aplicarlo a una venta, pídeselo a quien valida los pagos.';
  const [first, ...rest] = answer.sale_options;
  if (!first) return 'No hay una venta por verificar con ese valor: queda por asignar en Pagos. Si es de una mesa u orden abierta, registra primero ahí la transferencia.';
  if (!offer_apply) return 'Aplícalo a su venta en Vendix, en Pagos › Por verificar.';
  return rest.length ? '¿A cuál venta lo aplico?' : `¿Lo aplico ${toSale(first.order_label)}?`;
}

function difference(diff: PaymentCheckDifference, { tz, now }: CheckTextOptions): string {
  const show = (value: string | null): string => {
    if (!value) return 'sin dato';
    if (diff.field === 'amount') return checkMoney(Number(value));
    if (diff.field === 'occurred_at') return checkWhen(value, tz, now);
    const last = value.replace(/\D/g, '').slice(-4);
    return last ? `termina en ${last}` : 'otra cuenta';
  };
  const label = { amount: 'Valor', occurred_at: 'Hora', destination_account: 'Cuenta de destino' }[diff.field];
  const parts = [
    `en el comprobante o la pregunta, ${show(diff.asked)}`,
    diff.sale != null && `en la venta, ${show(diff.sale)}`,
    diff.bank != null && `en el banco, ${show(diff.bank)}`,
  ];
  return `${label}: ${parts.filter(Boolean).join('; ')}.`;
}

function unanswered(result: PaymentCheckNoAnswer, { tz, now }: CheckTextOptions): string[] {
  switch (result.reason) {
    case 'assistant_off':
      return [
        'No puedo revisar tu banco: falta activar el asistente o conectar una cuenta.',
        `Se activa en ${ASSISTANT}.`,
      ];
    case 'reading_off':
      return [
        'No puedo leer comprobantes ahora: la lectura con IA está apagada o sin saldo.',
        `Escríbeme el valor, por ejemplo «¿entraron 45 mil?», o actívala en ${ASSISTANT}.`,
      ];
    case 'unreadable': {
      const missing = result.missing.map((field) => MISSING_LABEL[field]).join(' ni ');
      return [`No alcanzo a ver ${missing || 'los datos'} en la foto.`, 'Envíame otra más clara y completa.'];
    }
    case 'not_receipt':
      return ['Eso no parece un comprobante de transferencia. ¿Me envías el comprobante o me escribes el valor?'];
    case 'missing_amount':
      return ['No alcanzo a ver el valor en la foto.', 'Envíame otra más clara o escríbeme el valor.'];
    case 'reading':
      return ['Todavía estoy leyendo ese comprobante.', 'Pregúntame otra vez en unos segundos.'];
    case 'several_matches': {
      const asked = result.asked_amount ? ` de ${checkMoney(result.asked_amount)}` : '';
      return [
        result.missing.includes('occurred_at') ? 'No alcanzo a ver la hora en la foto.' : '',
        result.matches.length === 1
          ? `Llegó un pago${asked}. Elígelo solo si es el de este comprobante, o envíame una foto donde se vea la hora.`
          : `Llegaron ${result.matches.length} pagos${asked}. ¿Cuál es?`,
        ...result.matches.map((match, i) => {
          const payer = plainName(match.payer_name);
          return `${i + 1}. ${checkWhen(match.occurred_at, tz, now)}${payer ? `, de ${payer}` : ''} (${plainName(match.bank) ?? 'sin banco'})${match.used ? ', ya se usó' : ''}`;
        }),
      ];
    }
  }
}
