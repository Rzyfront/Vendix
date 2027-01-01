import { ClosingKind, DATUM, DEPENDS, HOW_TO_BUY, NOT_MADE_YET, plain, promisesPerson, withoutQuestions } from './workflow-agent-closing.logic';
import { ANY_MONEY, numberOf, sameWord, words } from './workflow-agent-facts.logic';
import { onlyOffers, stillLacks } from './workflow-agent-offers.logic';
import { INFORMATION, flatOf, plainAnswer, withoutAgreement } from './workflow-agent-plain-answer.logic';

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
  // «Tu cita es el martes a las 3»
  { now: true, pattern: new RegExp(`(?<!\\p{L})${YOURS} ${BOOKING}(?!\\p{L})[^,;:]{0,40}? (?:es|sera|queda|quedo|esta|va) (?:para )?${DAY}`, 'gu') },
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
  /\ba las? \d|\b(?:de )?las? \d{1,2}\b(?! \p{L}{3,}s\b)|\b\d{1,2}:\d\d\b|\b\d{1,2} ?[ap]m\b|\b(?:hoy|(?<!la )manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b|\b(?:en|de) (?:\p{L}+ ){0,2}\d+ ?(?:min\p{L}*|horas?)\b/u;
/** A state («confirmado», «en cocina»): the sale being put together has none. «2 empanadas» is not one. */
const A_STATE = new RegExp(`(?<!\\b(?:\\d+|una?|dos|tres|cuatro|cinco|seis|el|la|los|las|de|con|sin|y) )(?<!\\p{L})${DONE.replace('|pag[oa]|', '|')}|\\b(?:esta|estan|estamos|quedo|quedaron|fue|fueron|sido|siendo|preparacion|proceso|camino|marcha|tuy[oa]s?|suy[oa]s?)\\b`, 'u');
const SUBJECT = '(?:(?:tus?|sus?|el|la|los|las|cada) (?:\\p{L}+ ){1,4}?|\\d+ (?:\\p{L}+ ){1,4}?|todo )?';
const DRAFT_VERB = `(?:${DRAFTS})(?:\\p{L}*[eoi]|\\p{L}*[aei]mos|\\p{L}*(?:ando|iendo)|ue)`;

/** What the sale being put together has: products, quantities, amounts, address, payment. */
const ITS_CONTENT: readonly RegExp[] = [
  // «Tu pedido va en $42.000», «Serían 2 hamburguesas», «Tus hamburguesas vienen con papas»
  new RegExp(`^${SUBJECT}(?:(?:ya|entonces|hasta ahora|tambien|solo|te) )*(?:seria[ns]?|son|suman?|cuestan?|valen?|vienen?|traen?|incluyen?|llevan?|llevas|llevamos|quedarian?|saldrian?|(?:va|van|queda|quedan|sale|salen|es) (?:en|con|sin|de|por) (?!(?:camino|marcha|ruta|proceso|cocina)\\b))`, 'u'),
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
  /^(?:llegamos|cubrimos|hacemos|entregamos|enviamos) (?:a|al|en|hasta|domicilios)\b/,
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

/**
 * Review r10 of QUI-1547 (M1) · With nothing created, a question at the end
 * does not change the rule: what is left of the sentence leaves only when it
 * informs, is polite, or puts the sale together. Anything else, known or not,
 * is given for made. `sentence` comes without its questions.
 */
export function givesForMade(sentence: string, { heard, customerName, questions, promised = false, asked = '', requests = false, awaits = false, gave = false }: Draft): boolean {
  if (saysItIsMade(sentence, questions)) return true;
  const proposed = promised || asksIfRight(questions);
  const name = nameOf(customerName);
  const bare = (text: string): string => trimmed(withoutAgreement(flatOf(text)).replace(name, ' ').replace(/[*_]/g, ''));
  if (!awaits && onlyOffers(bare(sentence), plain(sentence), { heard, asked, lacks: requests || stillLacks(questions), gave })) return false;
  if (BEFORE_MAKING_IT.test(bare(sentence)) || BEFORE_GOING_ON.test(bare(sentence))) return false;
  const fine = (text: string): boolean => {
    const flat = bare(text);
    if (THANKS_FOR.test(plain(text))) return true;
    // «- Método de pago (efectivo o transferencia)»
    if (A_LINE.test(text) && !A_STATE.test(flat) && (proposed || !WHEN.test(flat))) return true;
    if (!/\p{L}{2}|\d/u.test(flat) || assembles(flat, heard, proposed)) return true;
    return ['informs', 'courtesy', 'agrees'].includes(plainAnswer(text)) || (proposed && REPEATS.test(flat) && !A_STATE.test(flat));
  };
  // «Genera un total de $42.000 y ya está en preparación»: each part on its own.
  if (BUYS_ONLINE.test(plain(sentence))) return false;
  const parts = sentence.split(/[,;](?!\d)|\s(?:y|e|pero)\s/);
  const waits = DEPENDS.test(bare(parts[0]));
  const made = parts.some((part) => {
    const flat = bare(part);
    if (waits || promisesPerson(part) || SOMEONE.test(flat)) return false;
    if (/\b(?:no|aun|todavia|casi)\b/.test(flat) || assembles(flat, heard, proposed)) return false;
    if (IT_IS.test(flat)) return true;
    if (proposed || parts.length < 2 || !/\p{L}{2}/u.test(flat)) return false;
    // «…y la cocina ya empezó»
    const answer = plainAnswer(part);
    return answer === 'claims' || (answer === 'unclear' && /\bya\b/.test(flat));
  });
  return made || (!promisesPerson(sentence) && !fine(sentence));
}
/** «Gracias por comunicarte con Comida Rápida Omeiro» */
const THANKS_FOR = /\bgracias por (?:comunicar|escribir|contactar)(?:te|nos|se)? con\b/u;
const A_LINE = /^\s*[-*•·▪]\s*\S/u;
/** «Pide en línea: eliges, pagas y tu pedido entra a cocina»: how it works. */
const BUYS_ONLINE = /\b(?:pide|compra|ordena) en linea\b/;
const SOMEONE = /\b(?:persona|asesora?|equipo|alguien|encargad[oa])\b/;
/** «Ya está en preparación», «van en camino», «está confirmado»: what only a sale that exists can be. */
export const IT_IS = new RegExp(
  `(?:^|\\b(?:tus?|sus?|el|la|los|las|\\d+) (?:\\p{L}+ )+?)(?:(?:ya|todo|todavia|te|se|l[oa]s?) )*(?:esta|estan|estamos|quedo|quedaron|fue|fueron|va|van|sigue) (?:(?:ya|todo|muy) )*(?:${DONE}(?! (?:de|con|a mano|en casa)\\b)|\\p{L}+(?:ando|iendo)\\b|en (?:camino|marcha|ruta|proceso|preparacion)\\b)`,
  'u',
);
/** «Llega en 40 minutos. ¿Confirmas?», «Corte, mañana a las 3. ¿Está bien?» */
const REPEATS = new RegExp(`^(?:${SALE}|te |l[oa]s? |llegan?|sale|${DAY})|${WHEN.source}`, 'u');
