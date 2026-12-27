import { normalizeSearchText } from '../../../../../common/utils/search-text.util';
import { clearWinner, matchScore, rankCandidates } from './chat-order-match.util';

/** An enabled payment method of the store. */
export interface StorePaymentOption {
  id: number;
  name: string;
  type: string;
}

/** How customers call a kind of payment when no method has that name. */
const TYPE_WORDS: ReadonlyArray<[type: string, words: RegExp]> = [
  ['cash_on_delivery', /\b(contraentrega|contra entrega)\b/],
  ['cash', /\b(efectivo|cash|plata|contraentrega|contra entrega)\b/],
  ['card', /\b(tarjeta|datafono|debito|visa|mastercard)\b/],
  [
    'bank_transfer',
    /\b(transferencia|transfiero|transferir|consignacion|nequi|daviplata|bancolombia|davivienda|llave|bre b|breb)\b/,
  ],
];

/** «Nequi» is not «Daviplata», although both are transfers. */
const BRANDS = /\b(nequi|daviplata|bancolombia|davivienda|visa|mastercard)\b/g;

/** «A crédito» or «fiado» is to pay later, not a card, unless they name one. */
function paysLater(said: string): boolean {
  return (
    /\b(credito|fiado|fiar|fia|fie)\b/.test(said) &&
    !/\b(tarjeta|datafono|debito|visa|mastercard)\b/.test(said)
  );
}

function anotherBrand(said: string, method: string): boolean {
  const asked: string[] = said.match(BRANDS) ?? [];
  const own: string[] = normalizeSearchText(method).match(BRANDS) ?? [];
  return asked.length > 0 && own.length > 0 && !own.some((brand) => asked.includes(brand));
}

/**
 * The store's method for what the customer said: first by name («Nequi»), then
 * by kind, only when a single method of that kind exists and it is not another
 * brand («Daviplata» in a store that only has «Nequi»). Null = the store does
 * not have it or it is not clear; the person chooses.
 */
export function matchPaymentMethod(
  said: string,
  enabled: readonly StorePaymentOption[],
): StorePaymentOption | null {
  const text = normalizeSearchText(said);
  const methods = paysLater(text) ? enabled.filter(({ type }) => type !== 'card') : enabled;
  const byName = clearWinner(
    rankCandidates([...methods], (method) => matchScore(said, method.name)),
  );
  if (byName) return byName;
  for (const [type, words] of TYPE_WORDS) {
    if (!words.test(text)) continue;
    const ofType = methods.filter((method) => method.type === type);
    if (ofType.length === 1 && !anotherBrand(text, ofType[0].name)) return ofType[0];
  }
  return null;
}
