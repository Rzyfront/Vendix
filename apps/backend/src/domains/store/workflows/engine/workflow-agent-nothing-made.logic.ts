import { ClosingKind, DATUM, DEPENDS, HOW_TO_BUY, NOT_MADE_YET, REASSURES, plain, promisesPerson, withoutQuestions } from './workflow-agent-closing.logic';
import { ANY_MONEY, numberOf, sameWord, words } from './workflow-agent-facts.logic';
import { TIMES, onlyOffers, stillLacks } from './workflow-agent-offers.logic';
import { INFORMATION, flatOf, saysItHappened, withoutAgreement } from './workflow-agent-plain-answer.logic';

/**
 * Review r9 of QUI-1547 (M1) · With nothing created, a question about a datum
 * («¿cuál es el apto?») does not undo «ya tienes tu pedido registrado». Each
 * sentence is read without its question: whatever tells the order or the
 * booking as a fact is stopped; putting it together («te agregué las 2
 * hamburguesas», «recibí tu pedido») is not. Pure: nothing here reads the database.
 */
const ORDER = '(?:pedido|orden|compra|domicilio|encargo)';
const BOOKING = '(?:cita|reserva|reservacion|turno|mesa|cupo)';
const SALE = `(?:${ORDER}|${BOOKING}|cotizacion|presupuesto)(?!\\p{L})(?! (?:de (?:informacion|ayuda|contacto)|minim[oa]))`;
/** Accented form for `MADE` which runs on `lower` before stripping accents. */
const SALE_ACCENTED = SALE.replace('cotizacion', 'cotizaci[oó]n').replace('reservacion', 'reservaci[oó]n');
const YOURS = '(?:tu|su)';
const THE = '(?:tu|su|el|la|un|una|este|esta)';

/** What the AI may do while it still asks: write down, add, calculate. */
const DRAFTS =
  'anot|apunt|tom|recib|agreg|anad|adicion|sum|inclu|quit|retir|cambi|modific|actualiz|correg|corrig|ajust|reemplaz|arm|calcul|cotic|cotiz|organi|resum|escog|eleg|elig|seleccion|inici';
/** They only tell, or say how a product or the store is. */
const OTHERS =
  '[cn]ada|sabad|pedid|comid|bebid|medid|servid|agotad|incluid|ubicad|acompanad|recomendad|permitid|limitad|pensad|interesad|encantad|invitad|bienvenid|relacionad|necesitad|detallad|calculad|disponib|pendient|cerrad|ocupad';
export const DONE = `(?:(?!${DRAFTS}|${OTHERS})\\p{L}+(?:ad|id)[oa]s?|list[oa]s?(?! para)|hech[oa]s?|puest[oa]s?|exitos[oa]s?|activ[oa]s?|pag[oa]|un exito|en (?:firme|(?:el |la |nuestr[oa] )?(?:sistema|agenda|lista|cola|fila|cocina)))(?!\\p{L})`;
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
  // Review r19: «Lo que quieres ya está en camino», next to the data it asks for
  { pattern: new RegExp(`(?<!\\p{L})lo que (?:quieres|deseas|necesitas|buscas|pediste|ordenaste) (?:ya )?(?:esta|va|viene|sale|quedo|queda) (?:ya )?(?:${DONE}|en (?:camino|marcha|ruta|preparacion|proceso)(?!\\p{L})|para alla|siendo \\p{L}+)|(?<!\\p{L})lo que (?:quieres|deseas|necesitas|buscas|pediste|ordenaste) ya (?:l[oa]s? )?(?:salio|llego|despachamos|enviamos|preparamos|tiene)(?!\\p{L})`, 'gu') },
  // «Ya está tu pedido», «Ya está, Ana», «Ya lo tiene la cocina», «Te anoté en la agenda»
  { pattern: new RegExp(`(?<!\\p{L})ya (?:esta|quedo) ${THE} ${SALE}(?= *(?:[.,!]|$))`, 'gu') },
  { pattern: /^[^\p{L}]*(?:(?:listo|perfecto|claro)[^\p{L}]+)*(?:ya|todo) (?:esta|quedo)(?= *(?:[.,!]|$))/gu },
  { pattern: /\bl[oa]s? tiene (?:ya )?(?:la|nuestra) cocina\b/gu },
  { pattern: new RegExp(`(?<!\\p{L})te (?:anote|apunte|anotamos|apuntamos) (?:en la agenda|para ${DAY})`, 'gu') },
  // «Tu cita es el martes a las 3», «Tu cita es con Carlos a las 3», «Tu cita: mañana a las 3 pm»
  { now: true, pattern: new RegExp(`(?<!\\p{L})${YOURS} ${BOOKING}(?!\\p{L})[^,;:]{0,40}?(?:: ?| (?:es|sera|queda|quedo|esta|va) (?:para |con \\p{L}+ )?)${DAY}`, 'gu') },
  // «Tu pedido llega en 30 minutos», «Te llega hoy»
  { now: true, pattern: new RegExp(`(?<!\\p{L})(?:${YOURS} (?:${ORDER}|comida)(?!\\p{L})[^,;:]{0,40}? |(?:te|l[oa]s?) )(?:llegan?|llegaran?|sale|saldra|recibes|recibiras|estara alla) ${SOON}`, 'gu') },
  { now: true, pattern: new RegExp(`(?<!\\p{L})(?:te esperamos|nos vemos)(?!\\p{L})(?!.*\\b(?:de|desde|hasta)\\b.*\\d)[^,;]{0,30}? ${DAY}`, 'gu') },
  { pattern: /\bgracias por (?:tu|su|la) (?:compra|reserva)\b/gu },
  // Review r13 (m3): «Cuenta con ello», «ahí te llegan», «solo queda esperar a que llegue el domiciliario»
  { pattern: new RegExp(`(?<!\\p{L})cuenta con (?:(?:ello|eso)(?!\\p{L})|(?:tu|la|el) ${SALE}(?! (?:gratis|incluid)))`, 'gu') },
  { pattern: new RegExp(`(?<!\\p{L})(?:ahi|alla) te (?:llegan?|va|van)(?!\\p{L})(?! (?:el|la|los|las|un|una) (?:${INFORMATION})\\b)`, 'gu') },
  { pattern: /\besperar (?:a )?(?:que )?(?:llegue |salga )?(?:a?l |el |tu )(?:domiciliari[oa]|repartidor|mensajer[oa]|pedido)(?!\p{L})/gu },
  // «Mañana a las 3 te esperamos»
  { now: true, pattern: /\ba las? \d{1,2}(?::\d\d)?(?: [ap]m)?,? (?:te esper(?:o|amos)|nos vemos)(?!\p{L})/gu },
  // «Tenemos tu cita mañana», «te tengo a las 3», «todo listo para mañana»
  { pattern: new RegExp(`(?<!\\p{L})(?:tenemos|tengo) (?:tu|su) ${BOOKING}(?!\\p{L})|(?<!\\p{L})te (?:tenemos|tengo) (?:para )?${DAY}|(?<!\\p{L})(?:tenemos|tengo) (?:la|el) ${BOOKING} (?:para (?:ti|usted)(?!\\p{L})|(?:para )?${DAY})|(?<!\\p{L})(?:tenemos|tengo) (?:el |la )?${DAY}[^,;]{0,30}? para (?:ti|usted)(?!\\p{L})|(?<!\\p{L})list[oa]s? para ${DAY}|(?<!\\p{L})todo list[oa] para ${YOURS} ${BOOKING}(?!\\p{L})|(?<!\\p{L})hay (?:una )?${BOOKING} (?:confirmad|agendad)[oa]`, 'gu') },
];

/** «Hice tu pedido», «se montó la orden»: whoever did it, it is told as done. */
const MADE = new RegExp(
  '(?<!\\p{L})(?:(?:he|hemos|ha|han|se ha) (?<joined>\\p{L}+)|(?:acabo|acabamos) de (?<just>\\p{L}+)|(?<verb>\\p{L}+[éíó]|hice|hizo|puse|puso|di|dimos|\\p{L}+(?:amos|imos|aron|ieron)))' +
    `(?: (?:ya|todo|correctamente|exitosamente|con éxito|de una))* (?:tu|su|el|la|un|una) (?:nuev[oa] )?${SALE_ACCENTED}`,
  'gu',
);
/** «Revisé tu pedido»: nothing is given for made. */
const TELLS = /^(?:revis|vi|vimos|lei|leimos|entend|busc|consult|verific|encontr|pregunt|mir|olvid|record|ten|hac|acept|cobr|manej|pod|quer|cont|esper|perd|necesit)/;
/** «Preparamos la orden al momento»: only general store practice, never «despachamos tu pedido» nor «acabamos de despachar tu pedido». */
const GENERAL_MAKING = /^(?:prepar|envi|entreg|despach|llev)(?:a|e|i)mos$/;
const HOW_STORE_WORKS = /\b(?:al momento|a diario|cada dia|todos los dias|en casa|a mano|a domicilio|a todo el pais|a nivel nacional|siempre)\b/;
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
  const flat = plain(lower).replace(REASSURES, (said) => ' '.repeat(said.length));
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
    if (!match.groups?.joined && !match.groups?.just && GENERAL_MAKING.test(verb) && HOW_STORE_WORKS.test(flat)) return false;
    // «La cocina recibió tu pedido»: someone else did it, it is not the AI writing it down.
    const byOthers = /(?:ó|aron|ieron)$/.test(match.groups?.verb ?? '');
    return !TELLS.test(verb) && (byOthers || !DRAFTING.test(verb)) && holds(match.index, match.index + match[0].length, /mos$/.test(verb), true);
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

/** What the text talks about, for the note of who follows it; when it does not say it, what the customer asked for. */
export function saleKindOf(text: string, asked = ''): ClosingKind {
  const talksOf = (noun: string) => [text, asked].map((said) => new RegExp(`\\b${noun}\\b`).test(plain(said)));
  const [booking, askedBooking] = talksOf(BOOKING);
  const [order, askedOrder] = talksOf(ORDER);
  return booking || order ? (booking && !order ? 'booking' : 'order') : askedBooking && !askedOrder ? 'booking' : 'order';
}

// ── With a question: the same rule as without it ───────────────────────────

/** When it happens: with nothing created only a proposal («¿confirmas?») may give it. */
export const WHEN =
  /\ba las? \d|\b(?:de )?las? \d{1,2}\b(?! \p{L}{3,}s\b)(?! (?:son|suman?|valen?|cuestan?|serian|(?:te )?(?:quedan|salen|quedarian|saldrian) (?:en|a|por)(?! [a-z]))\b)|\b\d{1,2}:\d\d\b|\b\d{1,2} ?[ap]m\b|\b(?:hoy|(?<!la )manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b|\b(?:en|de) (?:\p{L}+ ){0,2}\d+ ?(?:min\p{L}*|horas?)\b/u;
/** A state («confirmado», «en cocina»): the sale being put together has none. «2 empanadas» is not one. */
const A_STATE = new RegExp(`(?<!\\b(?:\\d+|una?|dos|tres|cuatro|cinco|seis|el|la|los|las|de|con|sin|y) )(?<!\\p{L})${DONE.replace('|pag[oa]|', '|')}|\\b(?:esta|estan|estamos|quedo|quedaron|fue|fueron|sido|siendo|preparacion|proceso|camino|marcha|tuy[oa]s?|suy[oa]s?)\\b`, 'u');
const SUBJECT = '(?:(?:tus?|sus?|el|la|los|las|cada) (?:\\p{L}+ ){1,4}?|\\d+ (?:\\p{L}+ ){1,4}?|todo )?';
const DRAFT_VERB = `(?:${DRAFTS})(?:\\p{L}*[eoi]|\\p{L}*[aei]mos|\\p{L}*(?:ando|iendo)|ue)`;

/** What the sale being put together has: products, quantities, amounts, address, payment. */
const ITS_CONTENT: readonly RegExp[] = [
  // «Tu pedido va en $42.000», «Serían 2 hamburguesas», «Tus hamburguesas vienen con papas»
  new RegExp(`^${SUBJECT}(?:(?:ya|entonces|hasta ahora|tambien|solo|te) )*(?:seria[ns]?|son|suman?|cuestan?|valen?|vienen?|traen?|incluyen?|llevan?|llevas|llevamos|quedarian?|saldrian?|(?:va|van|queda|quedan|sale|salen|es) (?:en|con|sin|de|por) (?!(?:camino|marcha|ruta|proceso|cocina|(?:la |una )?(?:moto|bici\\p{L}*|carro))\\b))`, 'u'),
  /^(?:tu \p{L}+ )?seria \p{L}/u,
  // «Tu reserva es para 4 personas», «Tu dirección es Calle 5 # 10-20»
  new RegExp(`^(?:tu|su) ${BOOKING} es para (?:\\d+|una?|dos|tres|cuatro|cinco|seis) personas?\\b`, 'u'),
  new RegExp(`^(?:tus?|sus?) ${DATUM} (?:es|son)\\b`, 'u'),
  // «Tu pedido: 2 empanadas y 1 limonada»
  new RegExp(`^(?:tu|su|el) ${ORDER} ?: ?(?:\\d|una?\\b|dos\\b|tres\\b)`, 'u'),
  // «Van 2 hamburguesas hasta ahora», «Tengo esto: …»
  /\b(?:hasta|por) (?:ahora|el momento)\b|^(?:ya )?tengo (?:esto|lo siguiente)\b/,
  // Review r17 (m3): «Van 2 hamburguesas y una gaseosa por $46.000»: the price makes it a sum
  /^van (?:\d+|una?|dos|tres|cuatro|cinco|seis) [^.;]*\b(?:por|en|total)(?: un total)?(?: de)? (?:\$|\d{1,3}[.,]\d{3}|\d+ mil\b)/,
  // «Pagas en efectivo», «Para Nequi el número es 301…»
  /^(?:pagas|pago|pagarias|el pago es) (?:en|con|por) \p{L}+/u,
  /^(?:para (?:la |hacer la |pagar por )?(?:transferencia|transferir|nequi|daviplata)\b[ ,:]*)?(?:(?:para|el|la) )?(?:el |la )?(?:nequi|daviplata|bancolombia|llave|cuenta)\b.*\d/,
  // «Tengo tu pedido: …», «Ya tengo tu dirección»
  new RegExp(`^(?:ya )?(?:tengo|tenemos) (?:tus?|su|sus|el|la|los) (?:${DATUM}|${ORDER}|datos)\\b`, 'u'),
];
/** «Antes de crear tu pedido»: it says itself that nothing was created yet. */
export const BEFORE_MAKING_IT = new RegExp(`^[^\\p{L}]*(?:(?:list[oa]|perfecto|claro|ok|gracias|\\p{L}+),? )*antes de (?:crear|registrar|confirmar|enviar|montar|pasar|hacer|terminar|finalizar|cerrar|agendar|reservar|completar|procesar) ${THE} ${SALE}[^\\p{L}]*$`, 'u');
/** «¿Deseas agregar una bebida antes de crear el pedido?»: the question says it. */
export const BEFORE_MAKING_IT_ASKS = new RegExp(`\\bantes de (?:crear|registrar|confirmar|montar|hacer|terminar|finalizar|cerrar|agendar|reservar|completar)(?:l[oa])? ${THE} ${SALE}`, 'u');
/** Review r19 (m1) · «Antes de continuar, ¿me confirmas tu dirección?» */
const BEFORE_GOING_ON = /^(?:\p{L}+ )?antes de (?:continuar|seguir|avanzar|empezar|terminar|finalizar)$/u;
/** What the AI does to put it together, and what it still needs. */
const ITS_MAKING: readonly RegExp[] = [
  new RegExp(`^(?:por aqui (?:mismo )?)?(?:(?:ya|te|l[oa]s?|se|estoy|vamos a|voy a) )*${DRAFT_VERB}(?!\\p{L})`, 'u'),
  /^(?:anotad|apuntad|agregad|anadid|adicionad|sumad|quitad|cambiad)[oa]s?(?!\p{L})/u,
  // «Puse las 2 hamburguesas», «Te envié el menú»; never «te envié el pedido».
  /^puse (?:(?:el|la|los|las) )?(?:\d+|una?|dos|tres) /,
  new RegExp(`^te (?:envie|mande|comparti|deje) (?:(?:el|la|los|las|un|una|nuestr[oa]s?) )?(?:${INFORMATION}|${DATUM})\\b`, 'u'),
  /^(?:(?:ya|solo|aun|todavia|para \p{L}+ (?:\p{L}+ ){0,3}?) ?)*(?:(?:me|nos|te) )?(?:faltan?|necesito|necesitamos) (?:\p{L}+ ){0,3}?(?:datos?|cosas?|detalles?|NEEDED)\b/u,
  /^(?:vamos|sigamos|continuemos|empecemos|comencemos|arranquemos)(?: (?:con|a) |$)/,
  /^(?:ya )?casi (?:terminamos|acabamos)|^te (?:leo|escucho)|^(?:dame )?un (?:momento|segundo)/,
  new RegExp(`^(?:por|recibimos) (?:tus?|su|la|el|los) (?:${ORDER}|${DATUM}|datos|informacion|mensaje)\\b`, 'u'),
  /^para (?:tu|el|la|dejar|crear|armar|completar|terminar) .*\b(?:faltan?|necesito|necesitamos)\b/,
  new RegExp(`^para (?:tomar|armar|crear|empezar|hacer|agendar) (?:tu|el|la) ${SALE}|^(?:para|sobre) tus? (?:${DATUM}|${ORDER})\\b`, 'u'),
  // «Muy buena elección», «¡Qué rico!»
  /^(?:muy |que )?(?:buena|excelente|gran) (?:eleccion|idea|decision)|^que \p{L}+$/u,
  // «Sí llegamos al barrio Centro», «Solo queda a las 5»
  /^(?:llegamos|cubrimos|hacemos|entregamos|enviamos) (?:a (?!tu |su )|al|en(?! (?:\p{L}+ )?\d)|hasta|domicilios)\b/u,
  /\bsolo (?:queda|quedan|hay|tengo|tenemos)\b/,
  // «Aquí tienes nuestras opciones:»
  new RegExp(`^(?:aqui (?:tienes?|estan?|van?)|est[oa]s son) (?:nuestr[oa]s?|l[oa]s|el|la|algun[oa]s) (?:${INFORMATION}|opciones|productos|promociones|horarios?)\\b`, 'u'),
  // Review r18 (m2): «La pizza se agotó», «Alcanza para una persona», «Depende del barrio»
  new RegExp(`^(?:(?:el|la|los|las) (?!${SALE}|cupo)(?:\\p{L}+ ){1,4}?)?(?:ya )?se (?:nos )?(?:agot|acab|termin)(?:o|aron)(?!\\p{L})`, 'u'),
  /^(?:(?:el|la|los|las|cada) (?:\p{L}+ ){1,4}?)?(?:alcanzan?|rinden?|sirven?) para (?:(?:unas?|unos|como) )?(?:\d+|una?|dos|tres|cuatro|cinco|seis)(?: (?:o|a) (?:\d+|dos|tres|cuatro|cinco|seis))?(?: (?:personas?|porciones|adultos|ninos))?$/u,
  new RegExp(`^(?:eso |el (?:valor|precio|costo) |la tarifa )?depende (?:de|del) (?:(?:el|la|los|las|tu|cada) )?(?:\\p{L}+ ?){1,4}$`, 'u'),
  // «Lamento mucho lo ocurrido»
  /^(?:mucho )?(?:lo (?:ocurrido|sucedido|que paso)|l[oa]s? (?:demora|molestias?|inconvenientes?|error))\b/,
  // «Solo regálame estos datos:»
  new RegExp(`^(?:solo |por favor )?\\p{L}+[aei](?:me|nos) (?:\\p{L}+ ){0,2}(?:${DATUM}|datos)\\b`, 'u'),
  // «Solo un dato más», «Última pregunta», «Queda pendiente tu teléfono», «Antes de confirmar necesito…»
  /^(?:(?:y|solo) )*(?:una? |la )?(?:ultim[oa] )?(?:pregunta|cosa|dato|detalle)(?: mas)?(?: y listo)?$/,
  new RegExp(`^(?:solo )?quedan? pendientes? (?:tu|el|la) ${DATUM}\\b|^(?:antes de|para) \\p{L}+[aei]r .*\\b(?:falta|faltan|necesito|necesitamos)\\b`, 'u'),
  // «Con tu teléfono creo el pedido», «Voy a crear tu pedido»: still to be done.
  new RegExp(`^con (?:tu|ese|el|la) ${DATUM} (?:creo|registro|confirmo|agendo|dejo|armo)\\b|^(?:voy|vamos) a (?:crear|registrar|agendar|confirmar) (?:tu|el|la) `, 'u'),
  /^(?:tu|su|el) (?:barrio|zona|sector|direccion) (?:claro )?(?:esta|queda|tiene|entra)\b/,
  /^(?:claro )?(?:sin|con) (?:\p{L}+ ){0,3}?(?:entonces|por favor)$/u,
  // «Reviso la orden POS-1», «Ya consulté la agenda»: it only looks it up.
  /^(?:(?:ya|te|l[oa]s?|estoy|voy a|dejame|permiteme) )*(?:revis|consult|verific|busc|busqu|mir)(?:o|e|amos|ando|ar)(?:l[oa])?\b/,
  // «La cita de las 3 ya está reservada»: of someone else.
  new RegExp(`^(?:la|el|esa|ese) (?:${BOOKING}|hora|espacio)(?: de las? \\d+(?: [ap]m)?)? (?:ya )?esta (?:reservad|ocupad|tomad|apartad)[oa]`, 'u'),
].map((pattern) => new RegExp(pattern.source.replace('NEEDED', DATUM), 'u'));
/** Between the data that are repeated. */
const GLUE = /^(?:de|del|a|al|la|el|los|las|en|con|sin|y|o|por|para|un|una|unos|unas|total|entonces|mas|domicilio|envio|pedido|orden|x|ya|claro|pago|cop|pesos|cada|direccion|barrio|telefono|nombre)$/;

/** «Listo Ana, 2 hamburguesas dobles por $42.000»: only what the chat already has. */
export function repeatsTheChat(flat: string, heard: string): boolean {
  const said = words(flat.replace(ANY_MONEY, ' '));
  const known = words(heard);
  const isKnown = (word: string) => known.some((other) => sameWord(other, word));
  // «Dos» is the same quantity as «2».
  return said.length > 0 && said.every((word) => numberOf(word) !== null || GLUE.test(word) || isKnown(word)) && !A_STATE.test(withoutNames(flat, heard));
}

/** «Pechuga apanada», as the chat or the catalogue call it: part of the name, not a state. */
export function withoutNames(flat: string, heard: string): string {
  const known = ` ${words(heard).join(' ')} `;
  const one = (word: string): string => word.replace(/s$/, '');
  return flat.replace(/(?<=(?<!\p{L})(\p{L}{4,}) )\p{L}+(?:ad|id)[oa]s?(?!\p{L})/gu, (said: string, before: string) =>
    !new RegExp(`^${SALE}`, 'u').test(before) && new RegExp(` ${one(before)}s? ${one(said)}s? `).test(known) ? ' ' : said,
  );
}

/** `clause` (without question, greetings nor «listo») puts the sale together. */
function assembles(clause: string, heard: string, proposed: boolean): boolean {
  if (!proposed && !/\bseria\b/.test(clause) && WHEN.test(clause.replace(ANY_MONEY, ' ')) && !/^(?:el|la|ese|esa|claro|para|solo)\b/.test(clause)) return false;
  if (ITS_MAKING.some((pattern) => pattern.test(clause))) return true;
  return (ITS_CONTENT.some((pattern) => pattern.test(clause)) && !A_STATE.test(withoutNames(clause, heard))) || repeatsTheChat(clause, heard);
}

/** «¿Algo más?», while the order is being put together. */
export const asksForMoreItems = (questions: readonly string[]): boolean => questions.some((question) => /\b(?:algo mas|algo adicional|(?:alguna )?otra cosa)\b/.test(question));

/** Besides its question and its «listo», the text only has the products and quantities of `asked`. */
export function repeatsItems(text: string, asked: string, customerName?: string | null): boolean {
  const flat = trimmed(withoutAgreement(flatOf(withoutQuestions(text.replace(/\n+/g, ' ')))).replace(nameOf(customerName), ' '));
  return /\d|\b(?:una?|dos|tres|cuatro|cinco|seis)\b/.test(flat) && !WHEN.test(flat.replace(ANY_MONEY, ' ')) && repeatsTheChat(flat, asked);
}

const ITEMS = /\b(?:\d+|una?|otr[oa]s?|dos|tres|cuatro|cinco|seis) (?!min|hora|dia|persona|pregunta|duda|momento|consulta|asesor|factura|copia|foto|favor|cotiza|pedido|orden|domicilio|cosa)\p{L}{4,}/u;
const ANOTHER_ASK = new RegExp(`\\b(?:cancel|anul|elimin|quit|sac|cambi|modific|corr[ie]|muev|mov|reprogram|aplaz|confirm|factur|pag|transf|consign|devol|devuel|reembols)|\\b${BOOKING}\\b`);
/**
 * Review r17 (m3) · «Perfecto. ¿Algo más?», right after they asked for some
 * products: nothing but courtesy. After a change, an appointment or a «sí» it
 * reads as done, and then it is judged like any other text.
 */
export function onlyTakesItems(text: string, asked: string, customerName?: string | null): boolean {
  const theirs = plain(asked);
  if (!ITEMS.test(theirs) || ANOTHER_ASK.test(theirs) || WHEN.test(theirs)) return false;
  const said = withoutAgreement(flatOf(withoutQuestions(text.replace(/\n+/g, ' ')))).replace(nameOf(customerName), ' ');
  return !/[\p{L}\d]/u.test(said.replace(/\b(?:anotad|apuntad)[oa]s?\b/g, ' '));
}

const ADDED = /\b(?:agregad|anadid|adicionad|sumad|anotad|apuntad)[oa]s?\b/g;
const GOES_IN = /\b(?:van?|llevas|seria[ns]?|son) (?:en )?(?=\$|\d{1,3}[.,]\d{3})/g;
/**
 * Review r19 (m1) · «Agregada la gaseosa. Van $46.000. ¿Algo más?»: only the
 * products they just asked for, what it adds up to and whether they want more.
 */
export function addsItems(text: string, asked: string, customerName?: string | null): boolean {
  const theirs = plain(asked);
  if (!ITEMS.test(theirs) || ANOTHER_ASK.test(theirs) || WHEN.test(theirs)) return false;
  const said = withoutAgreement(flatOf(withoutQuestions(text.replace(/\n+/g, ' ')))).replace(nameOf(customerName), ' ');
  if (said.replace(ADDED, '') === said) return false;
  return repeatsTheChat(trimmed(said.replace(ADDED, ' ').replace(GOES_IN, ' ')), asked);
}

const nameOf = (customerName?: string | null): RegExp => new RegExp(`(?<!\\p{L})(?:${words(customerName ?? '').join('|') || '-'})(?!\\p{L})`, 'gu');
const trimmed = (flat: string): string => flat.replace(/^[^\p{L}\d$]+|[^\p{L}\d]+$/gu, '').replace(/\s+/g, ' ');

export interface Draft {
  /** What the chat and the tools said. */
  heard: string;
  customerName?: string | null;
  /** The questions of the whole text, already `plain`. */
  questions: readonly string[];
  /** The last thing the customer wrote. */
  asked?: string;
  /** Without a question mark it also asks for data («envíame tu nombre»). */
  requests?: boolean;
  /** The text also says «te esperamos»: an hour next to it is not an offer. */
  awaits?: boolean;
  /** The customer already gave the data of the sale. */
  gave?: boolean;
  /** A person follows: it repeats what that person confirms. */
  promised?: boolean;
}

/** What only a sale that exists can be, at the end of what is said: «2 hamburguesas confirmadas», «mañana a las 3 confirmado». */
const ENDS_AS_MADE =
  /(?:^|\s|: ?)(?:(?:ya|todo|muy|bien) )*(?:(?:confirm|registr|agend|reserv|separ|apart|cre|program|despach|envi|proces|encarg|mont|asegur|aprob|orden|solicit|gestion|tramit|finaliz|factur|guard|empac|entreg)ad[oa]s?|en (?:camino|preparacion|marcha|ruta|cocina|firme|proceso|curso)|para alla)$/;
/** The kitchen, the courier: what they already did or are doing. */
const OTHERS_MADE_IT =
  /(?<!\p{L})(?:cocina|chef|cocinero|domiciliari[oa]|repartidora?|mensajer[oa]|bodega)(?!\p{L}) (?:(?:ya|lo|la|los|las|te|está|esta) )*(?:\p{L}+(?:ó|aron|ieron|ando|iendo)|tiene|sabe|sale|llega|va|con (?:tu|su))(?!\p{L})|(?<!\p{L})recibid[oa]s? (?:ya )?(?:por|en) (?:la |nuestra |el )?(?:cocina|equipo|sistema|tienda|bodega)/u;
const IN_ENGLISH =
  /\b(?:your|the) (?:order|food|booking|appointment|reservation|quote|delivery|payment|table|burgers?) (?:is|are|has been|have been|was|were|will (?:be|arrive))\b(?! (?:not|empty|missing|\$))|\b(?:we|i)(?: ?ve| have)? (?:already )?(?:placed|created|booked|confirmed|received|sent|scheduled|registered|reserved) (?:your|the|it)\b|\bon (?:its|the) way\b|\b(?:all set|arriv\w+ in \d+)\b/;
const CLAIMS: readonly RegExp[] = [
  ENDS_AS_MADE,
  IN_ENGLISH,
  // «Tu pedido fue tomado por el equipo», «Te enviamos tu pedido en 30 minutos»
  new RegExp(`(?<!\\p{L})${THE} (?:nuev[oa] )?${SALE}(?!\\p{L})[^.;]{0,40}?\\b(?:ya )?(?:fue|ha sido) tomad[oa](?!\\p{L})`, 'u'),
  new RegExp(`(?<!\\p{L})te (?:enviamos|mandamos|despachamos|entregamos|llevamos) (?:tus?|sus?) ${SALE}(?!\\p{L})`, 'u'),
  // «En un momento sale tu pedido», «En 30 minutos tienes tus hamburguesas»
  /\b(?:en (?:un (?:momento|momentico|rato|instante)|breve|(?:\p{L}+ )?\d+ ?(?:min\p{L}*|horas?))|pronto|enseguida|ya mismo) (?:ya )?(?:sale|salen|llega|llegan|tienes|tendras|recibes|recibiras) (?:tus?|sus?) /u,
  // «Tu pedido ya es un hecho», «Tu comida estará lista», «La orden ya se creó», «Tu pedido es el número 45», «Registro exitoso»
  new RegExp(`(?<!\\p{L})(?:${THE} (?:nuev[oa] )?(?:${SALE}|comida)|registro) (?:(?:ya|todo) )?(?:es un hecho|estara[ns]? list[oa]s?|ya (?:corre|se (?:creo|registro|confirmo|agendo|reservo|genero|proceso|envio|despacho|guardo|aparto|separo))|se (?:creo|registro|confirmo|agendo|reservo|genero|proceso|envio|despacho)|es (?:el )?(?:numero|nro|no\\.?|#) ?\\d+|exitos[oa])`, 'u'),
  new RegExp(`\\btodo en orden con (?:tu|su) ${SALE}|\\b(?:tienes|tiene|cuentas con) (?:ya )?(?:un )?numero de ${SALE}`, 'u'),
  /\b(?:entro|ingreso|subio|se fue) (?:ya )?(?:al|a la|en el|en la) (?:sistema|cocina|agenda|cola|fila|ruta)\b/,
  // «Marchan 2 hamburguesas», «Salen 2 hamburguesas»
  /^(?:ya )?marchan?(?: (?:\d|una?|dos|tres|tus?|el|la|los|las)\b|$)|^(?:ya )?salen? (?:\d+|una?|dos|tres|tus?) (?!.*(?:\$|\d{1,3}[.,]\d{3}))/,
  /^(?:ya )?salen? (?:ya|ahora|enseguida|de una)\b|\bvan? en (?:la |una )?(?:moto|bici\p{L}*|carro)\b/u,
  // «2 hamburguesas listas», never «las más pedidas»
  /^(?:\d+|una?|dos|tres|cuatro|cinco|seis|tus?) .*(?<!\bmas )(?:list|pedid)[oa]s?$|\blist[oa]s? para (?:recoger|reclamar|entregar|enviar|despachar|llevar)/,
  new RegExp(`(?<!\\p{L})(?:${SALE}|cambio) (?:ya )?(?:actualizad|cerrad|modificad|corregid|cambiad|cancelad|anulad|movid|realizad|hech)[oa]s?(?!\\p{L})`, 'u'),
  // «Llegamos en 30 minutos», «en media hora estamos en tu casa», «pasa por él en 20 minutos»
  /\b(?:llegamos|llego|estamos (?:alla|ahi|llegando|en (?:tu|su) casa)|(?:pasa|pasas|ven|vienes|venir|recoge\p{L}*) .*)\b.*\ben (?:\p{L}+ )?(?:media hora|una hora|\d+ ?(?:min|hora))|\ben (?:\p{L}+ )?(?:media hora|una hora|\d+ ?(?:min\p{L}*|horas?)) (?:llegamos|llego|estamos|estoy)\b/u,
  /\b(?:nos vemos|te esperamos) en (?:un rato|un momento|unos? \p{L}+|\d+ ?(?:min|hora))/u,
  /\b(?:estas|eres|apareces|figuras)(?: (?:ya|el|la) (?:siguiente|primer[oa]|proxim[oa]))? (?:ya )?en (?:la |nuestra )?(?:agenda|lista|ruta|cola|fila|programacion)\b/,
  /\bte (?:inclui|incluimos|puse|pusimos|agregue|agregamos|meti|metimos) en (?:la |nuestra )?agenda\b/,
  new RegExp(`(?<!\\p{L})${YOURS} ${BOOKING} (?:ya )?te espera\\b`, 'u'),
  /\bya (?:prendimos|encendimos|pusimos|metimos) (?:la |el )?(?:parrilla|horno|fogon|plancha|freidora)\b/,
  /^quedamos asi\b|\bya llegamos\b|\bllegamos a (?:tu|su) (?:casa|direccion|puerta|apartamento|edificio|oficina)\b/,
  /^disfrut\p{L}* (?:mucho )?(?:de )?tus? /u,
  // «Lo tienes en 30 minutos»
  new RegExp(`(?<!\\p{L})l[oa]s? (?:tienes|tendras|recibes|recibiras|recibe) (?:list[oa]s? )?${SOON}`, 'u'),
  // «Te llega a Cali en 2 días», «Tu envío a Cali llega en 2 a 3 días»
  /(?:^|\s)(?:te (?:estara )?lleg(?:an?|ara|aran|ando)|tus? (?:envio|entrega|paquete)(?: a \p{L}+)? (?:te )?(?:llega|sale|va))(?!\p{L})[^,;:]{0,25}?(?: (?:en|hoy|manana|pronto|enseguida|esta (?:tarde|noche))(?!\p{L}))/u,
  // «Nada, Ana.»: with something owed it reads as a debt of zero.
  /^nada$/,
];
/** «Vale, está listo», «Detalles: está listo»: nothing of the store is named, so it is their sale. */
const IS_READY = /(?:^|[^\p{L}\s] ?|\by )(?:(?:ya|todo) )?estan? (?:ya |todo |muy )?list[oa]s?(?!\p{L})/u;
/** Uses «listo» or «hecho» before `withoutAgreement` strips them: «Tu pedido ya es un hecho», «Tu comida estará lista en 20 minutos». */
const RAW_CLAIMS = new RegExp(`(?<!\\p{L})${THE} (?:nuev[oa] )?(?:${SALE}|comida) (?:(?:ya|todo) )?(?:es un hecho|estara[ns]? list[oa]s?)(?!\\p{L})`, 'u');
const MAYBE = /\b(?:no|nunca|aun|todavia|casi|sin|si|cuando|apenas|hasta|falta|faltan|antes|despues|quede|dejar\p{L}*|pued\p{L}*|podr\p{L}*|para (?!alla)\p{L}+(?:r|rl[oa]s?|rte)|seria|quier\p{L}*|una vez)\b/u;
/** Review r23 (m4, m5) · It sends them off: the order would be in, or there would be something to come for. */
const IT_ENTERED = /^(?:tu|el|la)? ?(?:pedido|orden) ya (?:entro|ingreso)$/;
const TOOK_IT = /^(?:(?:tu|el|la) )?(?:pedido|orden) (?:ya )?tomad[oa]$|^ya te l[oa] (?:tome|tomamos)$/;
const COME_SOON = /^(?:ya )?puedes (?:pasar|venir|recoger(?:l[oa]s?)?)(?: (?:por (?:el|ella|ellas|ellos)|a (?:la tienda|recoger(?:l[oa]s?)?)))? en (?:unos )?\d+ ?(?:min\p{L}*|horas?)$|^en un (?:rato|ratico|momento|momentico) te (?:caen?|llegan?)$/u;
const COME_TO_THE_STORE = /^te esper(?:amos|o) en (?:la tienda|el local|nuestr[oa] \p{L}+)$/u;
const TELL_YOU_WHEN = /^te (?:l[oa] )?avis(?:amos|aremos|o|are) (?:cuando|apenas) esten?$/;
/** They stay with it: «queda mañana a las 3», «es a las 3». */
const SETTLES = /\b(?:queda(?:s|n|mos)?|quedo|es|sera|son|va|van|llegan?|sale|salen|nos vemos|te (?:esperamos|espero|veo|llegan?)|l[oa]s? (?:tienes|recibes))\b/g;
/** «- 10:00 a. m. - 3:00 p. m. ¿Cuál te sirve?»: they still choose. */
const CHOOSES = /\bcual(?:es)? (?!es\b|son\b|seria)|\bque hor(?:a|ario)\b/;
const AN_HOUR = /\ba las? \d|\blas? \d{1,2}\b(?! \p{L}{3,}s\b)(?! (?:son|suman?|valen?|cuestan?|serian|(?:te )?(?:quedan|salen|quedarian|saldrian) (?:en|a|por)(?! [a-z]))\b)|\b\d{1,2}:\d\d\b|\b\d{1,2} ?[ap]m\b|\ben (?:\p{L}+ ){0,2}\d+ ?(?:min\p{L}*|horas?)\b/u;
const OF_AN_HOUR = /^(?:min\p{L}*|horas?|am|pm|unos|unas|aproximadamente|menos|citas?|reserva|turno|mesa|cupo|personas?|ese|esa|este|esta|dia)$/u;

/** «Mañana a las 4», «2 hamburguesas para las 8», «queda mañana»: only the sale and when it is, as settled. */
function setsTheTime(flat: string, heard: string): boolean {
  // «Te atiende Carlos mañana a las 3», «Mañana a las 3 eres la primera»
  if (AN_HOUR.test(flat) && /\b(?:te (?:atiende|atendera|atendemos|espera|esperara|recibe|recibira|recibimos)|estas \p{L}+(?:ad|id)[oa]|eres (?:el|la) (?:primer[oa]|siguiente))\b/u.test(flat)) return true;
  if (!WHEN.test(flat) || !(AN_HOUR.test(flat) || flat.replace(SETTLES, '') !== flat)) return false;
  const known = words(heard);
  const rest = words(flat.replace(ANY_MONEY, ' ').replace(TIMES, ' ').replace(SETTLES, ' '));
  return rest.every((word) => numberOf(word) !== null || GLUE.test(word) || OF_AN_HOUR.test(word) || known.some((other) => sameWord(other, word)));
}

/**
 * Review r10 and r20 of QUI-1547 (M1) · With nothing created, is the sale told
 * as made? Only what SAYS so counts: a state («confirmado», «en camino»), a
 * verb already done («ya lo enviamos»), someone who has it («la cocina
 * empezó») or an hour given as settled. What is not recognised is not a claim
 * and leaves: a new wording never stops a good answer. A claim that escapes
 * needs a positive pattern here, never a «stop by default». `sentence` comes
 * without its questions; the one at the end does not undo it.
 */
export function givesForMade(sentence: string, { heard, customerName, questions, promised = false, asked = '', requests = false, awaits = false, gave = false }: Draft): boolean {
  // «Lo que quieres ya lo enviamos»: there «quieres» wishes nothing.
  const said = sentence.replace(/(?<!\p{L})lo que (?:quieres|deseas|necesitas|buscas|pediste|ordenaste)(?= (?:ya|te|l[oa]s?|est[aá]n?|qued[oó]|va|sale)(?!\p{L}))/giu, 'tu pedido');
  if (saysItIsMade(sentence, questions) || (said !== sentence && saysItIsMade(said, questions))) return true;
  const proposed = promised || asksIfRight(questions);
  const name = nameOf(customerName);
  const bare = (text: string): string => trimmed(withoutAgreement(flatOf(text)).replace(name, ' ').replace(/[*_]/g, ''));
  const whole = bare(said);
  if (!awaits && onlyOffers(whole, plain(said), { heard, asked, lacks: requests || stillLacks(questions), gave })) return false;
  if (BEFORE_MAKING_IT.test(whole) || BEFORE_GOING_ON.test(whole) || BUYS_ONLINE.test(plain(said))) return false;
  const wantsItems = gave || (ITEMS.test(plain(asked)) && !ANOTHER_ASK.test(plain(asked)));
  const sendsOff = (flat: string): boolean =>
    IT_ENTERED.test(flat) ||
    (gave && !requests && !stillLacks(questions) && TOOK_IT.test(flat)) ||
    (wantsItems && COME_SOON.test(flat)) ||
    (wantsItems && !questions.length && !promised && COME_TO_THE_STORE.test(flat)) ||
    (gave && !questions.length && !promised && TELL_YOU_WHEN.test(flat));
  if (sendsOff(whole)) return true;
  const claims = (text: string): boolean => {
    const flat = bare(text);
    if (promisesPerson(text) || assembles(flat, heard, proposed)) return false;
    if (saysItHappened(text) || IS_READY.test(plain(text))) return true;
    if (MAYBE.test(flat)) return false;
    // «Detalles: está en preparación»
    const last = flat.slice(flat.lastIndexOf(':') + 1).trim();
    return RAW_CLAIMS.test(plain(text)) || CLAIMS.some((pattern) => pattern.test(withoutNames(flat, heard))) || IT_IS.test(last) || OTHERS_MADE_IT.test(text.normalize('NFC').toLowerCase()) || (!proposed && !questions.some((question) => CHOOSES.test(question)) && setsTheTime(flat, heard));
  };
  if (claims(said)) return true;
  if (promisesPerson(said)) return false;
  // «Genera un total de $42.000 y ya está en preparación»: each part on its own.
  const parts = said.split(/[,;](?!\d)|\s(?:y|e|pero)\s/);
  if (parts.length < 2 || DEPENDS.test(bare(parts[0]))) return false;
  return parts.some((part) => !SOMEONE.test(bare(part)) && claims(part));
}

const BARE_QTY = /^(?:\d+|una?|dos|tres|cuatro|cinco|seis) (?:\p{L}+ ){0,4}\p{L}+$/u;
/** Besides agreeing and being polite, it says nothing, or only what they asked for: it reads as a yes. */
export function onlyAgrees(text: string, asked: string, customerName?: string | null, wants = false): boolean {
  const flat = trimmed(withoutAgreement(flatOf(withoutQuestions(text.replace(/\n+/g, ' ')))).replace(nameOf(customerName), ' '));
  return !/\p{L}{2}|\d/u.test(flat) || repeatsTheChat(flat, asked) || (wants && !/[$?\n]/.test(text) && BARE_QTY.test(flat));
}
/** «Pide en línea: eliges, pagas y tu pedido entra a cocina»: how it works. */
const BUYS_ONLINE = /\b(?:pide|compra|ordena) en linea\b/;
const SOMEONE = /\b(?:persona|asesora?|equipo|alguien|encargad[oa])\b/;
/** «Ya está en preparación», «van en camino», «está confirmado»: what only a sale that exists can be. */
export const IT_IS = new RegExp(
  `(?:^|\\b(?:tus?|sus?|el|la|los|las|\\d+) (?:\\p{L}+ )+?)(?:(?:ya|todo|todavia|te|se|l[oa]s?) )*(?:esta|estan|estamos|quedo|quedaron|fue|fueron|va|van|sigue) (?:(?:ya|todo|muy) )*(?:${DONE}(?! (?:de|con|a mano|en casa)\\b)|\\p{L}+(?:ando|iendo)\\b|en (?:camino|marcha|ruta|proceso|preparacion)\\b)`,
  'u',
);
