import { DEPENDS } from './workflow-agent-closing.logic';
import { ANY_MONEY, clauseBefore, saysNothingOwed, words } from './workflow-agent-facts.logic';
import { flatOf } from './workflow-agent-plain-answer.logic';

/**
 * Review r15 of QUI-1547 (M1) · DINERO: the text tells the customer that their
 * money arrived. A receipt they send proves nothing: only a payment saved in
 * the system lets the AI say so, whether or not it looked the order up in this
 * turn and also before any order exists. Pure: nothing here reads the database.
 */
const MONEY_IN = '(?:pago|abono|transferencia|consignacion|dinero|plata)';
const PROOF = '(?:comprobante|soporte)';
const THE = '(?:tus?|sus?|el|la|est[ea]|es[ea])';
const THEIRS = `(?:${THE} (?:\\p{L}+ )?${MONEY_IN}|(?:(?:tus|sus|los|el total de) )?importe)(?!\\p{L})`;
const SOFTLY = '(?:(?:ya|bien|aqui|correctamente|exitosamente|con exito|claro|nos|se|me) )*';
const CHECKED = '(?:confirmad|aprobad|verificad|validad|acreditad)[oa]';
const IS_IN = `(?:${CHECKED}|(?:recibid|registrad|procesad|aplicad|reflejad)[oa]|exitos[oa]|list[oa])`;
const ENDS = '(?= *(?:[.,;!]|$))';

interface Says {
  /** `all`: nothing is owed any more. `some`: a payment arrived. */
  paid: 'all' | 'some';
  pattern: RegExp;
  /** In the present it may tell how the store works, or what comes next. */
  now?: boolean;
}
const SAYS: readonly Says[] = [
  // «Ya recibimos tu pago», «nos llegó la transferencia», «recibimos los $42.000»
  { paid: 'some', now: true, pattern: new RegExp(`\\b(?:recibimos|tenemos|tengo) ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b(?:recibi|recibio|recibieron|llego|entro|ingreso|cayo|se (?:acredito|reflejo|registro|confirmo|aprobo)) ${SOFTLY}${THEIRS}`, 'gu') },
  // «Te confirmo tu pago», «ya verificamos tu comprobante»
  { paid: 'some', now: true, pattern: new RegExp(`\\b(?:confirmo|confirmamos|registramos|aprobamos|acreditamos) ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\bya (?:verificamos|validamos|confirmamos|aprobamos) ${SOFTLY}${THE} (?:${MONEY_IN}|${PROOF})(?!\\p{L})`, 'gu') },
  // «Confirmado tu pago», «hemos recibido tu transferencia»
  { paid: 'some', pattern: new RegExp(`\\b${IS_IN} ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${CHECKED} ${THE} ${PROOF}(?!\\p{L})`, 'gu') },
  // «Pago recibido», «tu pago ya quedó registrado», «tu transferencia ya llegó»
  { paid: 'some', pattern: new RegExp(`\\b${MONEY_IN}(?!\\p{L})(?<between>[^,;.!]{0,50}?) ${IS_IN}(?!\\p{L})`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${PROOF}(?!\\p{L})(?<between>[^,;.!]{0,40}?) ${CHECKED}(?!\\p{L})`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${MONEY_IN} ${SOFTLY}(?:(?:llego|entro|ingreso|cayo|acredito|reflejo|registro|confirmo|aprobo)(?!\\p{L})|esta${ENDS})`, 'gu') },
  // «Gracias por tu pago»; «gracias por la transferencia» only answers that they sent it
  { paid: 'some', pattern: new RegExp(`\\bgracias por ${THE} (?:pago|abono)(?!\\p{L})`, 'gu') },
  // «Ya quedó pago», «tu pedido está pagado», «pagado, Ana»
  { paid: 'all', pattern: /\b(?:quedo|quedaron) (?:(?:ya|todo|completamente|totalmente) )*(?:pag[oa]|pagad[oa]s?)(?!\p{L})/gu },
  { paid: 'all', now: true, pattern: /\b(?:esta|estan|queda|quedan|ya|todo) (?:(?:ya|todo|completamente|totalmente) )*(?:pagad[oa]s?(?!\p{L})|pag[oa](?= *(?:[.,;!]|$)))/gu },
  { paid: 'all', pattern: /^[^\p{L}]*(?:(?:list[oa]|perfecto|claro)[^\p{L}]+)*pagad[oa](?!\p{L})|\b(?:pedido|orden|compra|cita|reserva|cuenta) (?:[a-z]+-[\d-]+ )?pagad[oa](?!\p{L})/gu },
  { paid: 'all', pattern: /\bya (?:(?:l[oa]|nos|me) )?pagaste(?!\p{L})|\bl[oa] pagaste(?!\p{L})/gu },
  { paid: 'all', pattern: /\bpaz y salvo\b|\b(?:estas|quedas|quedaste|cuenta esta|pedido esta) (?:ya )?al dia\b|\bsaldo (?:(?:pendiente|es|esta|queda|quedo|en|de) )*cero\b/gu },
  // «Ya no tienes que pagar nada», «no tienes que pagarle nada al domiciliario»
  { paid: 'all', pattern: /\b(?:ya no (?:tienes|debes) (?:que )?pagar(?:le)? nada|no (?:tienes|debes) (?:que )?pagar(?:le)? nada (?:mas )?(?:al|a la|cuando))\b/gu },
];
/** «¿Les llegó el pago?», «ya te transferí» → «Sí, ya llegó» */
const ARRIVES = '(?:lleg|entr|recib|cay|confirm|verific)\\p{L}*';
const ASKS_IF_IT_ARRIVED = new RegExp(`\\b${ARRIVES} (?:(?:ya|el|la|mi|les|bien) )*(?:${MONEY_IN}|${PROOF})|\\b(?:${MONEY_IN}|${PROOF})\\b[^.!]*\\b${ARRIVES}|\\b(?:transferi|consigne|pague)\\b`, 'u');
const IT_DID = /^(?:(?:claro|ya|si|nos|l[oa]|todo|list[oa]|perfecto|bien|aqui) )*(?:llego|entro|cayo|recibi|recibimos|recibid[oa]|confirmad[oa]|verificad[oa])$/;

/** «Recibimos tu comprobante», «gracias por la transferencia»: what they sent, not that the money arrived. */
const WHAT_THEY_SENT = new RegExp(
  `^(?:(?:list[oa]|perfecto|claro|ya|muchas|mil|ok) )*(?:gracias por (?:\\p{L}+(?:ar|er|ir)(?:me|nos)? )?${THE} (?:${PROOF}|transferencia|consignacion)|(?:recibi|recibimos|hemos recibido|tenemos) ${SOFTLY}${THE} ${PROOF}|${PROOF} recibido)(?: de (?:pago|la transferencia))?$`,
  'u',
);
export function thanksForProof(sentence: string, customerName?: string | null): boolean {
  const name = words(customerName ?? '');
  return WHAT_THEY_SENT.test(
    words(flatOf(sentence))
      .filter((word) => !name.includes(word))
      .join(' '),
  );
}

const DENIES = /\b(?:no|nunca|tampoco|ni|sin|falta|faltan|pendiente)\b/;
/** «Tu pago será confirmado», «el pago debe ser aprobado»: still to come. */
const NOT_YET = /\b(?:no|ni|sin|ser|sera|seran|sea|pendiente|falta|debe|cuando|una vez|hasta|para|y|o)\b/;
/** «Comprobante de pago recibido», «con tu pago confirmado despachamos» */
const ANOTHER = /\b(?:metodos?|medios?|formas?|tipos?|comprobante|soporte|link|enlace|datos) (?:de|del) (?:(?:tu|el|la) )?$|\bcon (?:(?:tu|el|la) )?$/;
/** «Pago en efectivo confirmado»: how it will be paid. */
const ON_DELIVERY = /\b(?:efectivo|contra ?entrega|datafono)\b/;
const LATER =
  /^[^.]*?\b(?:en (?:un|unos|breve|cuanto)|pronto|enseguida|apenas|cuando|si|una vez|al (?:recibir|entregar|llegar|momento)|contra ?entrega|antes|despues|manana|mas tarde|y te (?:avis|escrib|confirm)\p{L}*|o)\b/u;
/** «Recibimos el pago por Nequi»: how the store charges. */
const HOW_IT_CHARGES = /^ (?:en|por|con|al?|contra|mediante) /;

/** Strips what the accents tell apart: «confirmé» was done, «confirme» was not. */
const pastOf = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/(?<!\p{L})(confirm|registr|aprob|valid|acredit)[éó](?!\p{L})/gu, '$1ado')
    .replace(/(?<!\p{L})verifi(?:qué|có)(?!\p{L})/gu, 'verificado');

/** What `sentence` (without its questions) gives for paid, or null. `asked`: the last thing the customer wrote. */
export function paidTold(sentence: string, asked = ''): 'all' | 'some' | null {
  if (asked && ASKS_IF_IT_ARRIVED.test(flatOf(asked)) && IT_DID.test(words(flatOf(pastOf(sentence))).join(' '))) return 'some';
  const flat = flatOf(pastOf(sentence))
    .replace(ANY_MONEY, ' importe ')
    .replace(/[*_"«»]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let found: 'all' | 'some' | null = null;
  for (const { paid, pattern, now } of SAYS) {
    for (const match of flat.matchAll(pattern)) {
      const clause = clauseBefore(flat, match.index);
      const after = flat.slice(match.index + match[0].length);
      const between = match.groups?.between ?? '';
      if (DENIES.test(clause) || DEPENDS.test(clause) || NOT_YET.test(between) || ANOTHER.test(clause) || /\b(?:ser|sera|sea)\s*$/.test(clause)) continue;
      if (ON_DELIVERY.test(`${between} ${match[0]}`) && !/\brecibid/.test(match[0])) continue;
      if (now) {
        const already = /\bya\b/.test(`${clause} ${match[0]}`);
        if (LATER.test(after) || (!already && DEPENDS.test(flat.slice(0, match.index)))) continue;
        if (!already && / el (?:\p{L}+ )?\p{L}+$/u.test(match[0]) && HOW_IT_CHARGES.test(after)) continue;
      }
      if (paid === 'all') return 'all';
      found = 'some';
    }
  }
  return found;
}

/** «No debes nada», «sin pagos pendientes»: of the money, not «no queda nada» of a product. */
export const deniesMoneyOwed = (sentence: string): boolean => saysNothingOwed(sentence) && /\b(?:deb(?:es|e)|deudas?|saldos?|pagos?|cuentas?)\b/.test(flatOf(sentence));
