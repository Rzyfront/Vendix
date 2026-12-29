import { amountToSpanishWords, type CountedNoun } from '../../../common/utils/amount-in-words.util';
import type { PaymentVoiceSettings } from '../settings/interfaces/store-settings.interface';

export type PaymentVoiceDetail = NonNullable<PaymentVoiceSettings['detail']>;

/** Repetido o por revisar: discreto, sin valor ni nombre. */
export const REVIEW_PHRASE = 'Revisa el último pago';

/** Apagado de fábrica. Encendido, dice solo el valor de los pagos confirmados, por verificar, repetidos y por revisar. */
export function resolvePaymentVoice(saved: unknown): Required<PaymentVoiceSettings> {
  const voice = (saved ?? {}) as PaymentVoiceSettings;
  return {
    enabled: voice.enabled === true,
    detail: (['amount', 'bank', 'table', 'customer'] as const).find((d) => d === voice.detail) ?? 'amount',
    announce_confirmed: voice.announce_confirmed !== false,
    // Quien ya había callado los cobros no empieza a oír estos (QUI-1488).
    announce_unverified: voice.announce_unverified ?? voice.announce_confirmed !== false,
    announce_repeated: voice.announce_repeated !== false,
    announce_review: voice.announce_review !== false,
  };
}

const UNITS: Record<string, CountedNoun> = {
  USD: { singular: 'dólar', plural: 'dólares' },
  EUR: { singular: 'euro', plural: 'euros' },
};
const PESOS = new Set(['', 'COP', 'MXN', 'ARS', 'CLP', 'UYU', 'DOP']);

/** «ciento nueve mil pesos». */
export function spokenAmount(amount: number, currency: string | null | undefined): string {
  const code = (currency ?? '').trim().toUpperCase();
  const unit = UNITS[code] ?? (PESOS.has(code) ? undefined : { singular: code, plural: code });
  return amountToSpanishWords(amount, { uppercase: false, ...(unit && { unit }) });
}

const clean = (text: string | null | undefined): string =>
  (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60).trim();

/**
 * «Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12. De Andrea.»
 * Con `unverified` dice «Transferencia por verificar»: nadie la ha comparado con el banco.
 */
export function confirmedPhrase(
  payment: {
    amount: number;
    currency?: string | null;
    bank?: string | null;
    table?: string | null;
    customer?: string | null;
  },
  detail: PaymentVoiceDetail,
  unverified = false,
): string {
  const bank = detail === 'amount' ? '' : clean(payment.bank);
  const table = detail === 'table' || detail === 'customer' ? clean(payment.table) : '';
  const customer = detail === 'customer' ? clean(payment.customer) : '';
  return [
    `${unverified ? 'Transferencia por verificar' : 'Pago confirmado'}: ${spokenAmount(payment.amount, payment.currency)}${bank ? `, por ${bank}` : ''}`,
    // Una mesa llamada solo «12» se dice «Mesa 12».
    table && (/^\d+$/.test(table) ? `Mesa ${table}` : table),
    customer && `De ${customer}`,
  ]
    .filter(Boolean)
    .join('. ');
}
