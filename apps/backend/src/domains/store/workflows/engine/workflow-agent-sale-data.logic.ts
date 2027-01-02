import { asksCustomer, plain, promisesPerson, withoutQuestions } from './workflow-agent-closing.logic';
import { onlyThanks } from './workflow-agent-plain-answer.logic';

/**
 * Review r7 of QUI-1547 (M1) · The state of the turn: did the customer just
 * give what the store needs to close? Then an answer that only informs («le
 * pagas al domiciliario cuando llegue») sends them off with nothing created.
 * Pure: nothing here reads the database.
 */
const SENTENCES = /(?<=[.!?…])\s+|\n+/;

/** «Hacen domicilios a la Calle 5», without its question marks. */
const A_QUESTION =
  /^[^\p{L}]*(?:(?:hola|buen[oa]s|dias|tardes|noches|y|de|a|para|en)[^\p{L}]+)*(?:que|cual(?:es)?|como|cuando|donde|cuant[oa]s?|tienen?|hay|hacen|aceptan|reciben|manejan|venden|envian|llegan|llevan|atienden|abren|cierran|pued[oe]n?|podria\p{L}*|(?:quier\p{L}*|quisiera|necesito|dese[oa]) (?:saber|preguntar|consultar|ver|informacion))\b/u;
const ASKS_TO_KNOW = /\b(?:precios?|informacion|info|menu|carta|catalogo|horarios?|ubicacion|ubicados|fotos?|opciones|promociones)\b/;
const LEAVES_IT = /\b(?:lo (?:voy a )?pens\p{L}*|lo pienso|despues|luego|mas tarde|otro dia|por ahora no|solo (?:pregunt|mir|averigu|quer)\p{L}*)\b/u;
const SAYS_NO = /^[^\p{L}]*no\b/u;
/** «Dame un momento», «ya te digo»: they have not answered yet. */
const WAIT_FOR_ME = /\b(?:(?:da(?:me|nos)|deme|espera(?:me)?|espere(?:me)?) (?:un|una|unos|que)|un (?:momento|momentico|minuto|segundo)|(?:ya|ahora|ahorita) (?:te|le|les) (?:digo|confirmo|escribo|mando|envio|paso|aviso)|(?:dejame|deja) (?:ver|pensar|revisar|mirar|preguntar)|ya vuelvo)\b/;
export const asksToWait = (asked: string): boolean => WAIT_FOR_ME.test(plain(asked));
/** «Gracias, lo voy a pensar» */
export const leavesIt = (asked: string): boolean => LEAVES_IT.test(plain(asked));
const declinesToBuy = (told: string): boolean => SAYS_NO.test(told) || LEAVES_IT.test(told);

/** What an order or a booking is made with, each one a different piece. */
const PIECES: readonly RegExp[] = [
  /\b(?:calle|carrera|cra|cr|cll?|avenida|av|diagonal|transversal|manzana|mz|barrio|vereda|conjunto|apto|apartamento)\b/,
  /(?:\d[\s-]?){7,}/,
  /\b(?:efectivo|nequi|daviplata|transferencia|transfiero|tarjeta|contra ?entrega|datafono|bancolombia|pse)\b/,
  /\b(?:\d{1,3}|una?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?!min|hora|dia|persona|pregunta|duda|momento|de\b)\p{L}{4,}/u,
  /\b(?:a domicilio|para domicilio|(?:lo|la|los|las) recojo|paso por|recoger|para llevar)\b/,
  /\b(?:soy|me llamo|mi nombre|a nombre de)\b/,
  /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana)\b/,
  /\ba las? \d|\b\d{1,2}(?::\d\d)? ?[ap]\.? ?m\b/,
];
const ENOUGH_PIECES = 2;
/** With this many in one message nothing is left to ask. */
const EVERY_PIECE = 3;

/** What the store asks to close; «¿qué se te antoja?» is not one of them. */
const ASKS_A_PIECE =
  /\b(?:nombre|apellido|direccion|barrio|telefono|celular|correo|cedula|talla|color|cantidad|cuant[oa]s|hora|fecha|dia|pag\p{L}*|efectivo|domicilio|recog\p{L}*|confirm\p{L}*|datos)\b/u;
const YES = /^[^\p{L}]*(?:ya|claro|dale|listo|ok|okay|vale|correcto|confirm\p{L}*|de una|por favor|hagale|perfecto|asi es|esta bien|todo bien)\b/u;

/** What the customer wrote (already `plain`) that is not a question. */
const toldIn = (asked: string): string =>
  plain(asked)
    .split(SENTENCES)
    .map(withoutQuestions)
    .filter((sentence) => /[\p{L}\d]/u.test(sentence) && !A_QUESTION.test(sentence))
    .join('\n');
const piecesIn = (told: string): number => PIECES.filter((piece) => piece.test(told)).length;

/** Who they are or where they live: an address, a phone or a name. */
const THEIR_DATA: readonly RegExp[] = [PIECES[0], PIECES[1], PIECES[5]];
/**
 * Review r19 (M1) · «Ya tenemos tus datos» is only true when the customer wrote
 * them in the chat: «hola» or «quiero 2 hamburguesas» gives none.
 */
export function gaveTheirData(turns: ReadonlyArray<{ role: string; content?: unknown }>): boolean {
  const told = turns
    .filter(({ role }) => role === 'user')
    .map(({ content }) => toldIn(String(content ?? '')))
    .join('\n');
  return piecesIn(told) >= ENOUGH_PIECES && THEIR_DATA.some((piece) => piece.test(told));
}

/** Everything in one message: «¿algo de tomar?» is not a missing datum any more. */
export const gaveEverything = (asked: string): boolean => piecesIn(toldIn(asked)) >= EVERY_PIECE;

/** The customer gave the data of the sale, or answered what the store asked to close it. */
export function gaveSaleData(asked: string, saidBefore: string): boolean {
  if (!asked || onlyThanks(asked)) return false;
  const told = toldIn(asked);
  if (!told) return false;
  if (piecesIn(told) >= ENOUGH_PIECES) return true;
  if (WAIT_FOR_ME.test(told) || declinesToBuy(told) || ASKS_TO_KNOW.test(told)) return false;
  const before = plain(saidBefore);
  if (ASKS_A_PIECE.test(before) && (asksCustomer(saidBefore) || /\bdatos\b/.test(before))) return true;
  return asksCustomer(saidBefore) && YES.test(told) && !ASKS_TO_KNOW.test(before);
}

/** What they buy or when they come: without it there is no sale to close. */
const WHAT_OR_WHEN: readonly RegExp[] = [PIECES[3], PIECES[6], PIECES[7]];
/** «¿Algo más?», «¿Quieres salsas?»: a «no» to it does not give up the sale. */
const ASKS_FOR_EXTRA = /\balgo\b|\botra cosa\b|\b(?:bebidas?|postres?|salsas?|adicional(?:es)?)\b/;
const lastQuestion = (said: string): string => plain(said).match(/[^.!?\n]*\?/g)?.at(-1) ?? '';

/** «No, gracias» to «¿algo más?»: that is all, they still want what they asked for. */
export const nothingMore = (asked: string, saidBefore: string): boolean => ASKS_FOR_EXTRA.test(lastQuestion(saidBefore)) && !LEAVES_IT.test(plain(asked));

/**
 * Review r9 (M1) · Before their last message (`turns` ends with it) the customer
 * had given what a sale needs, in one or several messages, and nobody refused it
 * nor told them that a person follows: a goodbye now would lose it.
 */
export function leftWaiting(turns: ReadonlyArray<{ role: string; content?: unknown }>): boolean {
  let given = '';
  let before = '';
  for (const { role, content } of turns.slice(0, -1)) {
    const text = String(content ?? '');
    if (role !== 'user') {
      if (promisesPerson(text) || refuses(text)) given = '';
      before = text;
      continue;
    }
    const told = toldIn(text);
    const givesUp = LEAVES_IT.test(told) || (SAYS_NO.test(told) && ASKS_TO_CLOSE.test(lastQuestion(before)));
    given = givesUp ? '' : `${given}\n${told}`;
  }
  return piecesIn(given) >= EVERY_PIECE && WHAT_OR_WHEN.some((piece) => piece.test(given));
}
/** «¿Confirmas el pedido?»: a «no» to it gives it up. */
const ASKS_TO_CLOSE = /\bconfirm\p{L}*|\b(?:pedido|orden|cita|reserva|compra)\b/u;

const NOT_ABOUT_IT = '(?! (?:cost|recarg|problem|lio|inconvenient|afan|demor|que\\b|datafono|cambio\\b))';
/** «No tenemos pizza», «no llegamos a esa zona»: nobody waits for it. */
const SAYS_IT_CANNOT = new RegExp(
  `\\bno (?:(?:te|lo|la|los|las|nos|se) )?(?:tenemos|tengo|hay|queda|quedan|manejamos|vendemos|hacemos|llegamos|cubrimos|podemos|puedo|contamos|atendemos|abrimos|enviamos|esta disponible|estan disponibles)\\b${NOT_ABOUT_IT}|\\bagotad[oa]s?\\b|\\b(?:estamos|ya) cerra(?:dos|mos)\\b`,
);
/** Next to them, what follows is a yes again: «no hay a las 3, pero te esperamos a las 4». */
const BUT_YES = /\bpero\b|\bte (?:esperamos|atendemos|lleg\p{L}*|lo|la)\b|\bpagas\b/u;

export const saysItCannot = (sentence: string): boolean => {
  const flat = plain(sentence);
  return SAYS_IT_CANNOT.test(flat) && !BUT_YES.test(flat);
};

/** «…pero puedes recoger en la tienda»: another way, that the customer has to choose. */
const INSTEAD = /^ *(?:si (?:quieres|deseas|prefieres|gustas),? *)?(?:tambien )?(?:(?:l[oa]s? |te )?(?:puedes|podrias|podemos|puedo|ofrecemos|ofrezco)|tenemos|manejamos|hay)\b/;
const ALREADY = /\b(?:ya|list[oa]s?|quedo|queda|te (?:esperamos|atendemos|lleg\p{L}*|l[oa]s?)|pagas|camino|cocina|a las? \d|en (?:unos )?\d+)\b/u;
function offersInstead(sentence: string): boolean {
  const [cannot, instead, ...rest] = plain(sentence).split(/,? *\bpero\b/);
  return !!instead && !rest.length && saysItCannot(cannot) && INSTEAD.test(instead) && !ALREADY.test(instead);
}

/** The text refuses what was asked, and at most offers something else instead. */
export function refuses(text: string): boolean {
  const told = text
    .split(SENTENCES)
    .filter((sentence) => (plain(sentence).match(/\p{L}+/gu) ?? []).length > 3);
  const cannot = (sentence: string): boolean => saysItCannot(sentence) || offersInstead(sentence);
  return (
    told.some(cannot) &&
    told.every((sentence) => cannot(sentence) || /\b(?:tenemos|manejamos|ofrecemos|abrimos|atendemos|lo sentimos|lamentamos)\b/.test(plain(sentence)))
  );
}
