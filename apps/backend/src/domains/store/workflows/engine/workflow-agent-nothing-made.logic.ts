import { ClosingKind, DATUM, DEPENDS, HOW_TO_BUY, NOT_MADE_YET, plain } from './workflow-agent-closing.logic';
import { INFORMATION } from './workflow-agent-plain-answer.logic';

/**
 * Review r9 of QUI-1547 (M1) · With nothing created, a question about a datum
 * («¿cuál es el apto?») does not undo «ya tienes tu pedido registrado». Each
 * sentence is read without its question: whatever tells the order or the
 * booking as a fact is stopped; putting it together («te agregué las 2
 * hamburguesas», «recibí tu pedido») is not. Pure: nothing here reads the database.
 */
const ORDER = '(?:pedido|orden|compra|domicilio|encargo)';
const BOOKING = '(?:cita|reserva|reservacion|turno|mesa|cupo)';
const SALE = `(?:${ORDER}|${BOOKING}|cotizacion)(?!\\p{L})(?! (?:de (?:informacion|ayuda|contacto)|minim[oa]))`;
const YOURS = '(?:tu|su)';
const THE = '(?:tu|su|el|la|un|una|este|esta)';

/** What the AI may do while it still asks: write down, add, calculate. */
const DRAFTS =
  'anot|apunt|tom|recib|agreg|anad|adicion|sum|inclu|quit|retir|cambi|modific|actualiz|correg|corrig|ajust|reemplaz|arm|calcul|cotic|cotiz|organi|resum|escog|eleg|elig|seleccion|inici';
/** They only tell, or say how a product or the store is. */
const OTHERS =
  '[cn]ada|pedid|comid|bebid|medid|servid|agotad|incluid|ubicad|acompanad|recomendad|permitid|limitad|pensad|interesad|encantad|invitad|bienvenid|relacionad|necesitad|detallad|calculad|disponib|pendient|cerrad|ocupad';
const DONE = `(?:(?!${DRAFTS}|${OTHERS})\\p{L}+(?:ad|id)[oa]s?|list[oa]s?(?! para)|hech[oa]s?|puest[oa]s?|exitos[oa]s?|activ[oa]s?|pag[oa]|un exito|en (?:firme|(?:el |la |nuestr[oa] )?(?:sistema|agenda|lista|cola|fila|cocina)))(?!\\p{L})`;
const IS = '(?:esta|estan|quedo|quedaron|queda|quedan|va|van|sigue|se encuentra|aparece|figura|fue|salio|ya|ha sido|han sido|ha quedado|existe|todo)';
const FILL = '(?: (?:ya|todo|muy|bien|oficialmente|correctamente|exitosamente|debidamente|siendo))*';
const DAY = '(?:hoy|manana|pasado manana|(?:el |este |proximo )*(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)|el \\d{1,2}|a las? \\d)';
const SOON = `(?:en (?:(?:unos|aproximadamente|menos de|como|maximo) )*\\d|en (?:un|unos|breve)|pronto|enseguida|ya mismo|${DAY})`;

interface Fact {
  pattern: RegExp;
  /** In the present: «¿confirmas?» after it means it is still a proposal. */
  now?: boolean;
}
const FACTS: readonly Fact[] = [
  // «Tu pedido ya está guardado», «la orden quedó en firme»
  { pattern: new RegExp(`(?<!\\p{L})(?:${THE} (?:nuev[oa] )?${ORDER}|${YOURS} (?:nuev[oa] )?(?:${BOOKING}|cotizacion))(?!\\p{L})[^.;]{0,60}?(?<!\\p{L})${IS}${FILL} ${DONE}`, 'gu') },
  // «Pedido guardado», «Tu cita, lista»
  { pattern: new RegExp(`(?:^[^\\p{L}]*|(?<!\\p{L})${YOURS} |[,:!] *)${SALE}(?: [#\\w-]*\\d[\\w-]*)?[ ,:]+(?:ya )?${DONE}`, 'gu') },
  // «Listo con tu pedido», «Asegurada tu mesa»
  { pattern: new RegExp(`(?<!\\p{L})${DONE} (?:con )?${THE} (?:nuev[oa] )?${SALE}`, 'gu') },
  // «Ya tienes tu pedido», «Tienes una cita el martes»
  { pattern: new RegExp(`(?<!\\p{L})(?:tienes|tiene|cuentas con) (?:ya )?(?:${THE} )?(?:nuev[oa] )?${SALE}(?![^,;:]*\\b(?:disponible|libre|pendiente))`, 'gu') },
  { pattern: new RegExp(`(?<!\\p{L})(?:hay|existe|quedo|esta|aparece|figura|tienes)(?!\\p{L})[^.;]{0,40}?(?<!\\p{L})a tu nombre(?!\\p{L})`, 'gu') },
  { pattern: new RegExp(`(?<!\\p{L})l[oa]s? (?:tenemos|tengo) (?:ya )?${DONE}`, 'gu') },
  // «Te confirmo tu cita»; with «:» it repeats what was asked for
  { now: true, pattern: new RegExp(`(?<!\\p{L})(?:confirmo|confirmamos) ${THE} ${SALE}(?! *:)`, 'gu') },
  // «Ya quedó guardado», «Todo listo»
  { pattern: new RegExp(`^[^\\p{L}]*(?:(?:listo|perfecto|claro|ok|super|excelente)[^\\p{L}]+)*(?:\\p{L}+, )?(?:(?:(?:ya|todo) )+(?:(?:esta|quedo|queda|va) )?|(?:te )?quedo )${FILL} ?${DONE}`, 'gu') },
  // «Ya está tu pedido», «Ya está, Ana», «Ya lo tiene la cocina», «Te anoté en la agenda»
  { pattern: new RegExp(`(?<!\\p{L})ya (?:esta|quedo) ${THE} ${SALE}(?= *(?:[.,!]|$))`, 'gu') },
  { pattern: /^[^\p{L}]*(?:(?:listo|perfecto|claro)[^\p{L}]+)*(?:ya|todo) (?:esta|quedo)(?= *(?:[.,!]|$))/gu },
  { pattern: /\bl[oa]s? tiene (?:ya )?(?:la|nuestra) cocina\b/gu },
  { pattern: new RegExp(`(?<!\\p{L})te (?:anote|apunte|anotamos|apuntamos) (?:en la agenda|para ${DAY})`, 'gu') },
  // «Tu cita es el martes a las 3»
  { now: true, pattern: new RegExp(`(?<!\\p{L})${YOURS} ${BOOKING}(?!\\p{L})[^,;:]{0,40}? (?:es|sera|queda|quedo|esta|va) (?:para )?${DAY}`, 'gu') },
  // «Tu pedido llega en 30 minutos», «Te llega hoy»
  { now: true, pattern: new RegExp(`(?<!\\p{L})(?:${YOURS} (?:${ORDER}|comida)(?!\\p{L})[^,;:]{0,40}? |(?:te|l[oa]s?) )(?:llegan?|llegaran?|sale|saldra|recibes|recibiras|estara alla) ${SOON}`, 'gu') },
  { now: true, pattern: new RegExp(`(?<!\\p{L})(?:te esperamos|nos vemos)(?!\\p{L})(?!.*\\b(?:de|desde|hasta)\\b.*\\d)[^,;]{0,30}? ${DAY}`, 'gu') },
  { pattern: /\bgracias por (?:tu|su|la) (?:compra|reserva)\b/gu },
];

/** «Hice tu pedido», «se montó la orden»: whoever did it, it is told as done. */
const MADE = new RegExp(
  '(?<!\\p{L})(?:(?:he|hemos|ha|han|se ha) (?<joined>\\p{L}+)|(?:acabo|acabamos) de (?<just>\\p{L}+)|(?<verb>\\p{L}+[éíó]|hice|hizo|puse|puso|di|dimos|\\p{L}+(?:amos|imos|aron|ieron)))' +
    `(?: (?:ya|todo|correctamente|exitosamente|con éxito|de una))* (?:tu|su|el|la|un|una) (?:nuev[oa] )?${SALE}`,
  'gu',
);
/** «Revisé tu pedido», «preparamos la orden al momento»: nothing is given for made. */
const TELLS = /^(?:revis|vi|vimos|lei|leimos|entend|busc|consult|verific|encontr|pregunt|mir|olvid|record|ten|hac|acept|prepar|envi|entreg|despach|llev|cobr|manej|pod|quer|cont|esper|perd|necesit)/;
const DRAFTING = new RegExp(`^(?:${DRAFTS})`);

/** «Cuando confirmes, tu pedido queda registrado» waits; «…ya quedó registrado» does not. */
const HAPPENED = /\b(?:ya|quedo|quedaron|fue|ha|he|hemos)\b/;
/** «Con eso dejo listo tu pedido» */
const WITH_THAT = /\bcon (?:eso|ese dato|esos datos|esto)\b/;
const NOT_A_FACT = /\b(?:no|nunca|tampoco|casi|aun no|sin|falta|para (?:que|tener|dejar))\b|\b(?:pued|podr|podem|quier|dese)\p{L}*[^,;]*$/u;
const WAITS = /^[^,;]*?\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|despues de|al (?:confirmar|pagar|recibir))\b/;
/** «¿Está todo correcto?», «¿Confirmas?»: about the whole, not about a datum. */
const ASKS_IF_RIGHT = /\b(?:confirm\p{L}*|correct[oa]s?|esta (?:todo )?bien|de acuerdo|te parece|te sirve|asi)\b/u;
const A_DATUM = new RegExp(`\\b${DATUM}\\b`);

/** Some question only asks if what was said is right. */
export const asksIfRight = (questions: readonly string[]): boolean =>
  questions.some((question) => ASKS_IF_RIGHT.test(question) && !A_DATUM.test(question));

/** `sentence` comes without its questions; `questions` are the ones of the whole text. */
export function saysItIsMade(sentence: string, questions: readonly string[] = []): boolean {
  const lower = sentence.normalize('NFC').toLowerCase().replace(/[*_]/g, '').replace(/\s+/g, ' ').trim();
  const flat = plain(lower).replace(/\bno (?:te preocupes|se preocupe|hay (?:problema|lio))\b/g, (said) => ' '.repeat(said.length));
  const holds = (at: number, end: number, now: boolean, past = false): boolean => {
    const before = flat.slice(0, at);
    const clause = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';'), before.lastIndexOf(':')) + 1);
    if (!past && !HAPPENED.test(flat.slice(at, end)) && WITH_THAT.test(before)) return false;
    if (NOT_A_FACT.test(clause) || DEPENDS.test(now || (!past && !HAPPENED.test(flat.slice(at, end))) ? before : clause) || HOW_TO_BUY.test(before) || NOT_MADE_YET.test(before)) return false;
    // What is denied may be inside: «tu pedido aún no está registrado».
    return !/\b(?:no|sin|casi|falta|si|cuando)\b/.test(flat.slice(at, end)) && !(now && WAITS.test(flat.slice(end)));
  };
  const proposes = asksIfRight(questions);
  const told = FACTS.some(
    ({ pattern, now = false }) => !(now && proposes) && [...flat.matchAll(pattern)].some((match) => holds(match.index, match.index + match[0].length, now)),
  );
  if (told) return true;
  return [...lower.matchAll(MADE)].some((match) => {
    const verb = plain(match.groups?.joined ?? match.groups?.just ?? match.groups?.verb ?? '');
    return !TELLS.test(verb) && !DRAFTING.test(verb) && holds(match.index, match.index + match[0].length, /mos$/.test(verb), true);
  });
}

/** «La pizza se acabó»: it happened, and it is not the sale. */
const HAPPENS = /^(?:acab|agot|cay|dan|descontinu|renov|aliment|subi|baj)/;

const PUT_THEM = new RegExp(`\\b(?:puse|deje) (?:(?:el|la|los|las|una?|dos|tres|\\d+) )+(?!${SALE})\\p{L}`, 'u');
const A_DONE = new RegExp(`(?<!\\p{L})${DONE}|\\b(?:sistema|cocina)\\b`, 'u');

/** With a question after it, the verb only puts the sale together or sends information. */
export function putsTogether(verb: string, sentence: string): boolean {
  if (DRAFTING.test(verb) || HAPPENS.test(verb)) return true;
  const flat = plain(sentence);
  // «Puse las 2 hamburguesas», never «lo puse en el sistema» nor «dejé las hamburguesas listas»
  if (/^(?:puse|deje)$/.test(verb) && PUT_THEM.test(flat) && !A_DONE.test(flat)) return true;
  return new RegExp(
    `\\b${verb} (?:(?:ya|aqui|tambien) )?(?:(?:tus?|sus?|el|la|los|las|nuestr[oa]s?|un|una|unos|unas|tod[oa]s?) )*(?:${INFORMATION}|${DATUM}|datos|nota|opciones|promociones|horarios?)\\b`,
  ).test(flat);
}

/** What the text talks about, for the note of who follows it. */
export const saleKindOf = (text: string): ClosingKind =>
  new RegExp(`\\b${BOOKING}\\b`).test(plain(text)) && !new RegExp(`\\b${ORDER}\\b`).test(plain(text)) ? 'booking' : 'order';
