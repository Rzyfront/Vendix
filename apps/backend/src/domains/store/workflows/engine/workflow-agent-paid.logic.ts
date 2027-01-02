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
const PROOF = '(?:comprobante|soporte|pantallazo|captura)';
const THE = '(?:tus?|sus?|el|la|est[ea]|es[ea])';
const THEIRS = `(?:${THE} (?:\\p{L}+ )?${MONEY_IN}|(?:(?:tus|sus|los|el total de) )?importe)(?!\\p{L})`;
const SOFTLY = '(?:(?:ya|bien|aqui|correctamente|exitosamente|con exito|claro|nos|se|me) )*';
const CHECKED = '(?:confirmad|aprobad|verificad|validad|acreditad)[oa]s?';
const IS_IN = `(?:${CHECKED}|(?:recibid|registrad|procesad|aplicad|reflejad|realizad|completad|efectuad)[oa]s?|exitos[oa]|list[oa])`;
/** Review r17 (m1): an amount asks for the plural, «ya nos llegaron los $42.000». */
const CAME = '(?:llego|llegaron|entro|entraron|ingreso|ingresaron|cayo|cayeron)';
const SHOWED = '(?:acredito|acreditaron|reflejo|reflejaron|registro|registraron|confirmo|confirmaron|aprobo|aprobaron|realizo|realizaron|completo|completaron|efectuo|efectuaron|proceso|procesaron)';
const THE_AMOUNT = '(?:tus|sus|los) importe';
const ENDS = '(?= *(?:[.,;!]|$))';
/** «Está correcto», «coincide con el total»: reviewing it is not seeing the money. */
const RIGHT = '(?:correct[oa]s?|perfect[oa]s?|bien|en (?:orden|regla)|conforme|valid[oa]|ok|okay|complet[oa])';
const IS_RIGHT = `(?:(?:esta|estan|es|quedo|luce|se ve) (?:(?:todo|muy|ya|tambien) )*|todo (?:(?:esta|quedo|muy|ya) )*)${RIGHT}`;
const MATCHES = '(?:coinciden?|coincidio|cuadran?|cuadro|concuerdan?)';

interface Says {
  /** `all`: nothing is owed any more. `some`: a payment arrived. */
  paid: 'all' | 'some';
  pattern: RegExp;
  /** What is between may join two parts: «recibimos el comprobante y todo está correcto». */
  joins?: boolean;
  /** In the present it may tell how the store works, or what comes next. */
  now?: boolean;
}
const SAYS: readonly Says[] = [
  // «Ya recibimos tu pago», «nos llegó la transferencia», «recibimos los $42.000»
  { paid: 'some', now: true, pattern: new RegExp(`\\b(?:recibimos|tenemos|tengo) ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b(?:recibi|recibio|recibieron|${CAME}|se ${SHOWED}) ${SOFTLY}${THEIRS}`, 'gu') },
  // «Te confirmo tu pago», «ya verificamos tu comprobante»
  { paid: 'some', now: true, pattern: new RegExp(`\\b(?:confirmo|confirmamos|registramos|aprobamos|acreditamos) ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\bya (?:verificamos|validamos|confirmamos|aprobamos) ${SOFTLY}${THE} (?:${MONEY_IN}|${PROOF})(?!\\p{L})`, 'gu') },
  // «Confirmado tu pago», «hemos recibido tu transferencia»
  { paid: 'some', pattern: new RegExp(`\\b${IS_IN} ${SOFTLY}${THEIRS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${CHECKED} ${THE} ${PROOF}(?!\\p{L})`, 'gu') },
  // «Pago recibido», «tu pago ya quedó registrado», «tu transferencia ya llegó», «tu pago del pedido se realizo»
  { paid: 'some', pattern: new RegExp(`\\b${MONEY_IN}(?!\\p{L})(?<between>[^,;.!]{0,50}?) (?:${IS_IN}|se ${SHOWED}|${CAME})(?!\\p{L})`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${PROOF}(?!\\p{L})(?<between>[^,;.!]{0,40}?) ${CHECKED}(?!\\p{L})`, 'gu') },
  // «Los $42.000 ya llegaron», «tus $42.000 quedaron registrados»
  { paid: 'some', pattern: new RegExp(`\\b${THE_AMOUNT}(?<between>[^,;.!]{0,40}?) (?:${CAME}|se ${SHOWED}|${IS_IN})(?!\\p{L})`, 'gu') },
  // Review r16 (m1): «El comprobante está correcto», «…coincide con el total»
  { paid: 'some', joins: true, pattern: new RegExp(`\\b(?:${PROOF}|${MONEY_IN})(?!\\p{L})(?<between>[^;.!]{0,60}?) (?:${IS_RIGHT}|${MATCHES}|(?<=(?:${PROOF}|${MONEY_IN}) )(?:${RIGHT}|corresponde))(?!\\p{L})`, 'gu') },
  { paid: 'some', joins: true, pattern: new RegExp(`\\b(?:valor|monto|total|importe|cifra|cuenta)(?!\\p{L})(?<between>[^;.!]{0,40}?) ${MATCHES}(?!\\p{L})`, 'gu') },
  { paid: 'some', joins: true, pattern: new RegExp(`\\b${MATCHES}(?!\\p{L})(?<between>[^;.!]{0,30}?) (?:${PROOF}|${MONEY_IN}|valor|monto|total|importe)(?!\\p{L})`, 'gu') },
  // «Está bien el comprobante», «todo perfecto con tu pago», «ya vimos tu pago»
  { paid: 'some', pattern: new RegExp(`\\b(?:${IS_RIGHT}|${RIGHT}) (?:con )?${THE} (?:${PROOF}|${MONEY_IN}(?! (?:en|con|por|contra) ))(?!\\p{L})`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b(?:aparece|figura|veo|vemos|vi|vimos) ${SOFTLY}${THE} ${MONEY_IN}(?!\\p{L})`, 'gu') },
  // «Vimos los $42.000 en Nequi», «ya están los $42.000», «ya está tu pago»
  { paid: 'some', pattern: new RegExp(`\\b(?:aparecen|figuran|veo|vemos|vi|vimos|ya estan) ${SOFTLY}${THE_AMOUNT}(?!\\p{L})`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\bya esta ${THE} ${MONEY_IN}${ENDS}`, 'gu') },
  { paid: 'some', pattern: new RegExp(`\\b${MONEY_IN} ${SOFTLY}(?:(?:${CAME}|${SHOWED})(?!\\p{L})|esta${ENDS})`, 'gu') },
  // «Gracias por tu pago»; «gracias por la transferencia» only answers that they sent it
  { paid: 'some', pattern: new RegExp(`\\bgracias por (?:(?:(?:hacer|realizar|completar) )?${THE} (?:pago|abono)|pagar|abonar)(?!\\p{L})`, 'gu') },
  // «Ya quedó pago», «tu pedido está pagado», «pagado, Ana»
  { paid: 'all', pattern: /\b(?:quedo|quedaron) (?:(?:ya|todo|completamente|totalmente) )*(?:pag[oa]|pagad[oa]s?)(?!\p{L})/gu },
  { paid: 'all', now: true, pattern: /\b(?:esta|estan|queda|quedan|ya|todo) (?:(?:ya|todo|completamente|totalmente) )*(?:pagad[oa]s?(?!\p{L})|pag[oa](?= *(?:[.,;!]|$)))/gu },
  { paid: 'all', pattern: /^[^\p{L}]*(?:(?:list[oa]|perfecto|claro)[^\p{L}]+)*pagad[oa](?!\p{L})|\b(?:pedido|orden|compra|cita|reserva|cuenta) (?:[a-z]+-[\d-]+ )?pagad[oa](?!\p{L})/gu },
  { paid: 'all', pattern: /\bya (?:(?:l[oa]|nos|me) )?pagaste(?!\p{L})|\bl[oa] pagaste(?!\p{L})/gu },
  { paid: 'all', pattern: /\bpaz y salvo\b|\b(?:estas|quedas|quedaste|cuenta esta|pedido esta) (?:ya )?al dia\b|\bsaldo (?:(?:pendiente|es|esta|queda|quedo|en|de) )*cero\b/gu },
  // «Cuenta saldada», «tu pedido quedó saldado»
  { paid: 'all', pattern: /\bsaldad[oa]s?(?!\p{L})/gu },
  // «Al domiciliario no le pagas nada»; «no le pagas nada por el envío» is another charge
  { paid: 'all', pattern: /\bno (?:le|les) (?:pagas|pagues|debes|das|(?:tienes|debes|hay) (?:que )?(?:pagar|dar))(?:le)? (?:ya )?nada\b(?! (?:mas )?(?:por|de|extra|adicional)\b)/gu },
  // «Ya no tienes que pagar nada», «no tienes que pagarle nada al domiciliario»
  { paid: 'all', pattern: /\b(?:ya no (?:tienes|debes) (?:que )?pagar(?:le)? nada|no (?:tienes|debes) (?:que )?pagar(?:le)? nada (?:mas )?(?:al|a la|cuando))\b/gu },
];
/** «¿Les llegó el pago?», «ya te transferí» → «Sí, ya llegó» */
const ARRIVES = '(?:lleg|entr|recib|cay|confirm|verific)\\p{L}*';
const ASKS_IF_IT_ARRIVED = new RegExp(`\\b${ARRIVES} (?:(?:ya|el|la|mi|les|bien) )*(?:${MONEY_IN}|${PROOF})|\\b(?:${MONEY_IN}|${PROOF})\\b[^.!]*\\b${ARRIVES}|\\b(?:transferi|consigne|pague)\\b`, 'u');
/** «Mira el comprobante», «ya hice la transferencia», «listo el pago» */
const SENT_PROOF = new RegExp(`\\b${PROOF}\\b|\\b(?:transferi|consigne|pague|gire|abone)\\b|\\b(?:hice|hecha?|list[oa]|realice|realizad[oa]|envie|mande) (?:(?:ya|el|la) )*${MONEY_IN}\\b|\\b${MONEY_IN} (?:ya )?(?:hech[oa]|list[oa]|realizad[oa]|enviad[oa])\\b`);
/** A file says nothing by itself: it is a receipt when the store was talking of the payment. */
const A_FILE = /\barchivo adjunto\b/;
const OF_PAYING = new RegExp(`\\b(?:${PROOF}|${MONEY_IN}|nequi|daviplata|bancolombia|pagar|pagas|transfier\\p{L}*|consigna\\p{L}*)\\b`, 'u');
/** The customer says that they paid, or asks if it arrived: a short yes is about the money. */
export const toldOfPaying = (asked: string, saidBefore = ''): boolean => {
  const flat = flatOf(asked);
  return ASKS_IF_IT_ARRIVED.test(flat) || SENT_PROOF.test(flat) || (A_FILE.test(flat) && OF_PAYING.test(flatOf(saidBefore)));
};
/** «Me llegó, gracias», «gracias, ya quedó», «todo en orden»: only these words, and one that says it. */
const SHORT_YES = /^(?:claro|ya|si|nos|me|te|l[oa]s?|se|todo|list[oa]|perfect[oa]|excelente|genial|super|bien|muy|muchas|mil|gracias|aqui|ok|okay|esta|quedo|queda|en|orden|regla|correct[oa]|correctamente|con|exito|conforme|valid[oa]|de|una|hoy|sin|problema|senora?|llego|entro|cayo|recibi|recibimos|recibid[oa]|confirmad[oa]|verificad[oa]|aprobad[oa]|validad[oa]|coincide|cuadra|vi|vimos|revise|revisamos|validamos|verificamos|confirmamos|aprobamos|y)$/;
const IT_DID = /(?<!\bte (?:l[oa] )?)\b(?:validamos|verificamos|confirmamos|aprobamos)\b|\b(?:llego|entro|cayo|recibi|recibimos|recibid[oa]|confirmad[oa]|verificad[oa]|aprobad[oa]|validad[oa]|quedo|correct[oa]|conforme|valid[oa]|coincide|cuadra|en (?:orden|regla)|(?:todo|esta) (?:(?:esta|muy|ya) )*(?:bien|ok|perfecto))\b/;
const shortYes = (sentence: string, name: readonly string[]): boolean => {
  const said = words(flatOf(pastOf(sentence))).filter((word) => !name.includes(word));
  return said.length > 0 && said.every((word) => SHORT_YES.test(word)) && IT_DID.test(said.join(' '));
};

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
/** «Si el comprobante es para otro pedido y está bien…» */
const NOT_SO = /\b(?:no|ni|sin|ser|sera|sea|si|debe|cuando|una vez|hasta|para que|a ver)\b/;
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
    .replace(/(?<!\p{L})(confirm|registr|aprob|valid|acredit|realiz|complet|efectu|proces)[éó](?!\p{L})/gu, '$1ado')
    .replace(/(?<!\p{L})verifi(?:qué|có)(?!\p{L})/gu, 'verificado');

/** What `sentence` (without its questions) gives for paid, or null. `paying`: the customer was talking of their payment. */
export function paidTold(sentence: string, paying = false, customerName?: string | null): 'all' | 'some' | null {
  if (paying && shortYes(sentence, words(customerName ?? ''))) return 'some';
  const flat = flatOf(pastOf(sentence))
    .replace(ANY_MONEY, ' importe ')
    .replace(/[*_"«»]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let found: 'all' | 'some' | null = null;
  for (const { paid, pattern, now, joins } of SAYS) {
    for (const match of flat.matchAll(pattern)) {
      const clause = clauseBefore(flat, match.index);
      const after = flat.slice(match.index + match[0].length);
      const between = match.groups?.between ?? '';
      if (DENIES.test(clause) || DEPENDS.test(clause) || (joins ? NOT_SO : NOT_YET).test(between) || ANOTHER.test(clause) || /\b(?:ser|sera|sea)\s*$/.test(clause)) continue;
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

const PAYS_WHOM = '(?:al?|a la) (?:domiciliari[oa]|repartidora?|mensajer[oa])';
const NOT_ARRIVED = '(?:(?:nos|me|se|te|ha|han|he|hemos) )*(?:llega|llego|llegado|entra|entro|entrado|recibo|recibimos|recibido|aparece|aparecido|refleja|reflejado|registra|registrado|vemos|veo|visto)';
/** «Falta el pago del domicilio»: another charge. */
const OF_ANOTHER = '(?! (?:de|del|por|para) (?:(?:el|la|tu|un|una|otr[oa]) )?(?:domicilio|envio|otr[oa]|nuev[oa]))';
/** Review r23 (m3) · DINERO: «aún falta el pago», «no nos llega tu pago», «le pagas al domiciliario». */
const STILL_OWED: readonly RegExp[] = [
  // Review r25 (m6): «recuerda tener el dinero listo para cuando llegue»
  /\b(?:ten|tenga|tener) (?:(?:el|la|tu|su) )?(?:dinero|efectivo|plata) (?:ya )?(?:list[oa]|a (?:la )?mano)(?!\p{L})/gu,
  new RegExp(`\\b(?:falta|faltaria|(?:esta|queda|sigue) pendiente) (?:(?:aun|todavia|solo|solamente|que llegue) )*${THE} ${MONEY_IN}(?!\\p{L})${OF_ANOTHER}`, 'gu'),
  new RegExp(`\\b${THE} ${MONEY_IN} (?:(?:aun|todavia) )*(?:esta|queda|sigue|aparece) (?:(?:aun|todavia) )*pendiente(?!\\p{L})`, 'gu'),
  new RegExp(`\\bno ${NOT_ARRIVED} (?:(?:aun|todavia) )*(?:${THE}|ningun) ${MONEY_IN}(?!\\p{L})${OF_ANOTHER}`, 'gu'),
  new RegExp(`\\b${THE} ${MONEY_IN} (?:(?:aun|todavia) )*no ${NOT_ARRIVED}(?!\\p{L})`, 'gu'),
  /\bno (?:l[oa] )?has (?:pagado|cancelado|abonado)(?!\p{L})(?! (?:el|la|tu) (?:domicilio|envio|pedido anterior))/gu,
  // Who brings it charges: «le pagas al domiciliario cuando llegue»
  new RegExp(`\\b(?:(?:le|l[oa]|se l[oa]) )?(?:pagas|pagaras|(?:debes|tienes que|puedes) pagar(?:le|l[oa]|sel[oa])?) (?:(?:el|la|tu) (?:pedido|orden|total|valor) )?(?:${PAYS_WHOM}|contra ?entrega|al recibir(?:l[oa])?|cuando (?:llegue|l[oa] recibas))(?!\\p{L})`, 'gu'),
];
/** It tells the customer that their order is still to be paid. */
export function saysStillOwed(sentence: string): boolean {
  const flat = flatOf(sentence).replace(/[*_"«»]/g, ' ').replace(/\s+/g, ' ').trim();
  return STILL_OWED.some((pattern) => [...flat.matchAll(pattern)].some(({ index }) => !DENIES.test(clauseBefore(flat, index)) && !/\bsi\b/.test(flat.slice(0, index))));
}
