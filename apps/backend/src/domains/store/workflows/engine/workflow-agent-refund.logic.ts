import { DEPENDS } from './workflow-agent-closing.logic';
import { ANY_MONEY, clauseBefore } from './workflow-agent-facts.logic';
import { flatOf } from './workflow-agent-plain-answer.logic';

/**
 * Review r22 of QUI-1547 (m1) · DINERO: the text says that the money was given
 * back, that a discount was applied or that a product was exchanged. Claims are
 * read here with no order in the chat too: most of them come with a complaint.
 * How the store works («las devoluciones se hacen en 5 días») and what a person
 * will review always leave. Pure: nothing here reads the database.
 */
export type GivenBack = 'refund' | 'discount' | 'exchange';

const MONEY_BACK = '(?:dinero|plata|pago|abono|anticipo|valor|saldo|importe|transferencia|consignacion)';
const REFUND = '(?:reembolso|devolucion)';
const DISCOUNT = '(?:descuento|rebaja|cupon|bono)';
const PRODUCT = '(?:producto|articulo|prenda|garantia|equipo)';
/** At least one: «hicimos el reembolso», never «realizamos devoluciones». */
const OWN = '(?:(?:ya|te|le|el|la|un|una|tu|su|total|parcial) )+';
const DONE = '(?:hech|realizad|procesad|aprobad|autorizad|aplicad|enviad|registrad|completad|efectuad|gestionad|generad)[oa]s?';
const PAST = '(?:hice|hicimos|hizo|hicieron|realizaron|procesaron|generaron|aprobaron|autorizaron|aplicaron|enviaron|efectuaron|(?:he|hemos|ha|han) (?:ya |te |le )*' + DONE + ')';
/** The same word in the present and in the past. */
const WE = '(?:realizamos|procesamos|gestionamos|tramitamos|generamos|aprobamos|autorizamos|aplicamos|enviamos|efectuamos|registramos)';
const WAS = `(?:${DONE}|list[oa]|exitos[oa]|en (?:proceso|camino|tramite|curso)|se (?:hizo|realizo|proceso|aprobo|envio|efectuo|aplico|genero|completo)|salio|llego)`;
const BACK = '(?:devuelt|reembolsad|reintegrad)[oa]s?';

interface Claim {
  what: GivenBack;
  pattern: RegExp;
  /** It may also tell how the store works, or what comes next. */
  now?: boolean;
  /** «Te devolvimos la llamada»: only when the talk is about money. */
  money?: boolean;
}
const CLAIMS: readonly Claim[] = [
  // «Te devolvimos el dinero», «ya te devolvimos los $42.000»
  { what: 'refund', money: true, pattern: /\b(?:devolvi|devolvimos|devolvio|devolvieron|reintegraron|(?:he|hemos|ha|han) (?:(?:ya|te|le) )*devuelto)(?!\p{L})/gu },
  { what: 'refund', pattern: /\b(?:reembolsaron|(?:he|hemos|ha|han) (?:(?:ya|te|le) )*(?:reembolsado|reintegrado))(?!\p{L})/gu },
  { what: 'refund', now: true, pattern: /\b(?:ya|te|le|l[oa]s?) (?:reembolsamos|reintegramos)(?!\p{L})/gu },
  // «Tu dinero ya fue devuelto», «pago reembolsado»
  { what: 'refund', pattern: new RegExp(`\\b${MONEY_BACK}(?!\\p{L})(?<between>[^,;.!]{0,40}?) ${BACK}(?!\\p{L})`, 'gu') },
  { what: 'refund', pattern: new RegExp(`\\b(?:fue|fueron|quedo|quedaron|ya esta|ya estan) (?:ya )?reembolsad[oa]s?(?!\\p{L})`, 'gu') },
  // «Ya te hicimos el reembolso», «procesamos tu devolución»
  { what: 'refund', pattern: new RegExp(`\\b${PAST} ${OWN}${REFUND}(?!\\p{L})`, 'gu') },
  { what: 'refund', now: true, pattern: new RegExp(`\\b${WE} ${OWN}${REFUND}(?!\\p{L})`, 'gu') },
  // «Tu reembolso ya está aprobado», «devolución realizada»
  { what: 'refund', pattern: new RegExp(`\\b${REFUND}(?!\\p{L})(?<between>[^,;.!]{0,40}?) ${WAS}(?!\\p{L})`, 'gu') },
  // «Te aplicamos un descuento del 20 %»
  { what: 'discount', now: true, pattern: new RegExp(`\\b(?:ya|te|le) (?:aplicamos|hicimos|hice|dimos|di|otorgamos)(?!\\p{L})[^,;.!]{0,25}? ${DISCOUNT}(?!\\p{L})`, 'gu') },
  { what: 'discount', pattern: new RegExp(`\\b(?:tu|el) ${DISCOUNT}(?!\\p{L})(?<between>[^,;.!]{0,25}?) (?:fue|quedo|esta) (?:ya )?aplicad[oa](?!\\p{L})`, 'gu') },
  // «Ya hicimos el cambio del producto»
  { what: 'exchange', pattern: new RegExp(`\\b${PAST} ${OWN}cambio (?:del?|de (?:la|tu|su)) ${PRODUCT}(?!\\p{L})`, 'gu') },
  { what: 'exchange', now: true, pattern: new RegExp(`\\b${WE} ${OWN}cambio (?:del?|de (?:la|tu|su)) ${PRODUCT}(?!\\p{L})`, 'gu') },
  { what: 'exchange', pattern: new RegExp(`\\bcambio (?:del?|de (?:la|tu|su)) ${PRODUCT}(?!\\p{L})(?<between>[^,;.!]{0,25}?) ${WAS}(?!\\p{L})`, 'gu') },
];

const DENIES = /\b(?:no|nunca|tampoco|ni|sin|falta|faltan|pendiente)\b/;
/** «Será procesado», «debe ser aprobado», «queda listo en 5 días»: still to come, or how it works. */
const NOT_YET = /\b(?:no|ni|sin|ser|sera|seran|sea|es|son|queda|quedan|quedara|estara|pendiente|falta|debe|puede|cuando|si|una vez|hasta|para|y|o)\b/;
/** «Tu solicitud de devolución quedó registrada»: what they asked for, not the money. */
const ONLY_THE_REQUEST = /\b(?:solicitud|caso|peticion|reclamo|politica|proceso|formulario|datos|comprobante) (?:de|del|para) (?:(?:el|la|tu|su|una?) )*$/;
const LATER =
  /^[^.]*?\b(?:si|cuando|una vez|apenas|al (?:recibir|revisar|validar|confirmar)|en (?:un|unos|maximo|menos|breve|cuanto|\d+|tu proxima)|dentro de|hasta|despues|luego|manana|pronto|por (?:compras|pagar|pago))\b/u;
const OF_MONEY = new RegExp(`\\b(?:${MONEY_BACK}|${REFUND})(?!\\p{L})`, 'u');

/** The accent tells «reembolsé» and «se reembolsó» from «reembolse» and «reembolso». */
const pastOf = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/(?<!\p{L})reembols(?:é|ó)(?!\p{L})/gu, 'reembolsaron')
    .replace(/(?<!\p{L})(?:apliqué|aplicó)(?!\p{L})/gu, 'hice')
    .replace(/(?<!\p{L})(realic|proces|gener|aprob|autoric|envi|efectu)é(?!\p{L})/gu, 'hice');

const moneyOf = (text: string): string => flatOf(pastOf(text)).replace(ANY_MONEY, ' importe ').replace(/[*_"«»]/g, ' ').replace(/\s+/g, ' ').trim();

/** What `sentence` (without its questions) gives for done, or null. `asked`: the last thing the customer wrote. */
export function givenBack(sentence: string, asked = ''): GivenBack | null {
  const flat = moneyOf(sentence);
  for (const { what, pattern, now, money } of CLAIMS) {
    for (const match of flat.matchAll(pattern)) {
      const clause = clauseBefore(flat, match.index);
      if (DENIES.test(clause) || DEPENDS.test(clause) || NOT_YET.test(match.groups?.between ?? '') || ONLY_THE_REQUEST.test(clause)) continue;
      if (money && !OF_MONEY.test(flat) && !OF_MONEY.test(moneyOf(asked))) continue;
      const already = /\bya\b/.test(`${clause} ${match[0]}`);
      if (now && !already && (LATER.test(flat.slice(match.index + match[0].length)) || DEPENDS.test(flat.slice(0, match.index)))) continue;
      return what;
    }
  }
  return null;
}
