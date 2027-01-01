import { workflowCapability } from '@common/workflows/contract';
import {
  ClosingKind,
  DEPENDS,
  KnownRecord,
  asksCustomer,
  names,
  plain,
  promisesPerson,
  readsAsClosed,
  unprovenClosings,
  withoutQuestions,
} from './workflow-agent-closing.logic';
import { SAVED, givesFacts, onlyThanks, plainAnswer, unbackedAnswer, withoutCourtesy } from './workflow-agent-plain-answer.logic';
import { gaveEverything, gaveSaleData, refuses, saysItCannot } from './workflow-agent-sale-data.logic';

/**
 * Review r6 of QUI-1547 (M1) · The only gate for what the AI says to a
 * customer: answers, templates and hand-off messages. A recent order, a real
 * number or an approval that waits do not open it. Each sentence leaves only if
 *  - a tool of THIS turn did what it says,
 *  - it tells a saved record exactly as the database has it, and the customer
 *    was not asking for something else, or
 *  - it asks, informs, is polite or passes the chat to a person.
 * Pure: nothing here reads the database.
 */
export interface GateContext {
  /** Orders, bookings and quotations of the chat or returned by a query, with what is saved. */
  known: readonly KnownRecord[];
  /** Created by a tool of this turn. */
  created: ReadonlySet<ClosingKind>;
  /** Every other write that went well in this turn. */
  wrote: ReadonlyArray<{ capability: string; args: Readonly<Record<string, unknown>> }>;
  /** What the chat and the tools said: a number in it was not made up. */
  heard: string;
  /** The last thing the customer wrote, and what the store had said before. */
  asked: string;
  saidBefore: string;
  customerName?: string | null;
  /** «Al terminar» is set: the flow has to close what the customer asks for. */
  closes?: boolean;
  /** Today in the store, YYYY-MM-DD. */
  today: string;
}

export interface GateStop {
  kind: ClosingKind | null;
  /** `claims`: gives something for done. `unclear`: nothing tells what it is. */
  reason: 'claims' | 'unclear';
}

const SENTENCES = /(?<=[.!?…])\s+|\n+/;
/** «3 p. m.» is not the end of a sentence. */
const tidy = (text: string): string =>
  text.normalize('NFC').replace(/(\d\s*)([ap])\.?\s?m\b(\.?)/giu, (_all, hour: string, half: string, dot: string) => `${hour.trim()} ${half}m${dot}`);

// ── What the customer wants ────────────────────────────────────────────────

const ONLY_ASKING = /\b(?:quier\p{L}*|quisiera|dese[oa]|necesito) (?:saber|preguntar|consultar|confirmar)\b|\botra (?:pregunta|duda|consulta)\b/gu;
const WANTS =
  /\b(?:quier\p{L}*|quisiera|dese[oa]|necesito|me (?:das|regalas|vendes|mandas|envias|traes|pones|preparas|reservas|agendas|separas|apartas)|dame|deme|regal[ae]me|mandame|enviame|traeme|pon(?:me|le|ga\p{L}*)?|agreg\p{L}*|anad\p{L}*|adicion\p{L}*|sum(?:a|ar|e)\p{L}*|inclu[iy]\p{L}*|cambi\p{L}*|modific\p{L}*|actualiz\p{L}*|corr[ei][gj]\p{L}*|cancel\p{L}*|anul\p{L}*|quit\p{L}*|sac(?:a|ar)\p{L}*|muev\p{L}*|mover\p{L}*|corre(?:r|la|lo|me)\p{L}*|pas(?:a|ar|e)(?:me|l[oa]s?|mel[oa])|reprogram\p{L}*|aplaz\p{L}*|adelant\p{L}*|reemplaz\p{L}*|agend\p{L}*|reserv(?:ar|ame|eme)\p{L}*|mejor|otr[oa]s?|tambien|ademas|en vez|en lugar|ya no|sin|equivo\p{L}*|no (?:quiero|puedo|voy|va|alcanzo)|(?:puede|podria) ser|(?:puedo|podria) (?:ir|llegar|pasar)|(?:se puede|y|que tal) (?:para )?(?:el )?(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana))\b|\b(?:que|y) sean?\b|\b(?:\d+|una?|dos|tres|cuatro|cinco|seis)\s+(?!min|hora|dia|persona|pregunta|duda|momento)\p{L}{4,}|\ba las? \d|\b(?:calle|carrera|cra|avenida|diagonal|transversal)\b.*\d/u;
const ABOUT_STATUS =
  /\b(?:cuanto|cuando|donde|demora\p{L}*|tarda\p{L}*|lleg\p{L}*|estado|como va|ya (?:salio|viene|va|esta)|numero|que pedi|a que hora)\b/u;

/** The customer asks for something new or another thing, or answers what the store asked. */
export function wantsSomething(asked: string, saidBefore = ''): boolean {
  const flat = plain(asked).replace(ONLY_ASKING, ' ');
  if (WANTS.test(flat)) return true;
  return asksCustomer(saidBefore) && !onlyThanks(asked) && !ABOUT_STATUS.test(flat);
}

const OF_A_SALE = /\b(?:pedi\p{L}*|orden|compra|domicilio|cita|reserva|turno|cotizacion|qued\p{L}*|direccion|lleg\p{L}*|demor\p{L}*)\b/u;
const ASKS_ABOUT = /\?|^[^\p{L}]*(?:(?:hola|buen[oa]s)[^\p{L}]+(?:(?:dias|tardes|noches)[^\p{L}]+)?)?(?:y |de |para |en )?(?:que|cual(?:es)?|como|cuant[oa]s?|tienen?|traen?|hay|es|son|vienen?)\b/u;

/** «¿De qué es la carne?»: a short answer to it («Carne de res 100 %») informs. */
function asksAboutProducts(ctx: GateContext, text: string, existing: boolean): boolean {
  const flat = plain(ctx.asked);
  return (
    ASKS_ABOUT.test(flat) &&
    !OF_A_SALE.test(flat) &&
    !(existing && (ABOUT_STATUS.test(flat) || /\b(?:ya|ahora)\b/.test(plain(text)))) &&
    !wantsSomething(ctx.asked, ctx.saidBefore) &&
    !/^[^\p{L}\d]*(?:\d+|dos|tres|cuatro|cinco|seis)\b/u.test(plain(text))
  );
}

// ── What the text says was done ────────────────────────────────────────────

/** Verbs that only tell, look up or hand the chat to someone. */
const TELLS =
  /^(?:cuent|cont[oe]|explic|expliqu|recom|compart|muestr|mostr|ofre|ayud|dig|dij|dir|agrad|sugi|suge|recuerd|record|inform|ped|pid|invit|coment|respond|entend|entiend|compren|encontr|encuentr|busc|busqu|revis|vi$|ve[or]|consult|verifi|lei$|leo$|esper|dese|prefier|sient|sent|lament|aclar|equivoc|confund|olvid|escrib|salud|trat|se$|cre[oi]$|habl|interes|gust)/;
const HANDS_OVER = /^(?:pas|comuni|transf|remit|conect|avis|dej|contact|llam)/;
const NOT_VERBS = /^(?:si|ya|asi|aqui|ahi|alli|cafe|te|que|porque|se|pure|pate|consome|bebe|mani|aji|jose|rene|salome|noe|sufle|canape|rose|comite|carne|mi|ti)$/;
/** «Tenemos», «abrimos»: how the store works, not something it just did. */
const STORE_WE =
  /^(?:ten|vend|hac|manej|ofrec|acept|cont|abr|cerr|atend|trabaj|som|est|qued|recib|pod|sab|lament|sent|recom|esper|envi|entreg|llev|despach|us|prepar|agradec|invit|quer|deb|necesit|v|d|fabric|cobr|ayud|encontr|ubic|mand|gram|ram|kilogram|miligram|mism|ultim|proxim|minim|maxim|extrem|suprem|racim)(?:a|e|i)?mos$|^(?:somos|gramos|ramos|kilogramos|miligramos|mismos|ultimos|proximos|minimos|maximos|extremos|supremos|racimos)$/;
/** How a product or the store is. */
const STATIC =
  /^(?:agotad|incluid|ubicad|cerrad|dirigid|pensad|disenad|ocupad|elaborad|fabricad|acompanad|servid|recomendad|permitid|limitad|tenid|sid|estad|llegad|pedid|helad|pescad|asad|salad|interesad|encantad|invitad|bienvenid|autorizad|relacionad|garantizad|sellad|compuest|situad|pendient)/;
/** They change what already exists. */
const CHANGES =
  /^(?:cambi|modific|modifiqu|actualiz|actualic|correg|corrig|corrij|cancel|anul|elimin|borr|agreg|anad|adicion|sum|inclu|quit|retir|mov|muev|mud|reprogram|aplaz|aplac|adelant|reemplaz|reemplac|sustitu|ajust|arregl)/;
const UNDOES = /^(?:cancel|anul|mov|muev|mud|reprogram|aplaz|aplac)/;
/** «Anoté 2 hamburguesas»: with a question or a person after, it confirms nothing. */
const WRITES_DOWN = /^(?:anot|apunt|tom|recib)/;

interface Act {
  verb: string;
  /** In the present, a condition before it means it has not happened. */
  past: boolean;
  pattern: RegExp;
  /** Only when something already exists, or for the verbs that change. */
  loose?: boolean;
}

const LEAD = '(?:^|[,;:.!¡—–-]\\s*|(?<!\\p{L})(?:y|ya|te|l[oa]s?|se|les?|me|nos|listo|lista|perfecto|claro)\\s+)';
const FILL = '(?:\\s+(?:ya|todo|muy|bien|correctamente|tambien|también))*';
const PARTICIPLE = '(?<verb>\\p{L}+(?:ad|id)[oa]s?|hech[oa]s?|puest[oa]s?|resuelt[oa]s?)';
const ACTS: ReadonlyArray<Omit<Act, 'verb'>> = [
  // «Lo cambié», «Te agregué la gaseosa»: the accent tells it from «para que cambie».
  { past: true, pattern: new RegExp(`${LEAD}(?<verb>\\p{L}+[éí])(?!\\p{L})`, 'gu') },
  // «Se cambió», «ya se agregaron»
  { past: true, pattern: /(?<!\p{L})se\s+(?:te\s+|l[oae]s?\s+)?(?<verb>\p{L}+(?:ó|aron|ieron))(?!\p{L})/gu },
  // «Quedó actualizado», «fue cancelado», «hemos cambiado», «ha sido movida»
  {
    past: true,
    pattern: new RegExp(`(?<!\\p{L})(?:quedó|quedo|quedaron|quedaste|fue|fueron|h[ae]n? sido|he|hemos|se han?)${FILL}\\s+${PARTICIPLE}(?!\\p{L})`, 'gu'),
  },
  // «Acabo de cambiarlo»
  { past: true, pattern: /(?<!\p{L})(?:acabo|acabamos|acaban) de (?<verb>\p{L}+)/gu },
  // «Actualizado.», «Agregada la gaseosa»
  {
    past: true,
    pattern: new RegExp(`(?:^|[,;:.!¡]\\s*|(?<!\\p{L})(?:ya|todo|listo|cambio)\\s+)${PARTICIPLE}(?=\\s*(?:[.,;:!]|$)|\\s+(?:el|la|los|las|tus?|sus?|una?)\\s)`, 'gu'),
  },
  // «Cambiamos la dirección»
  { past: false, loose: true, pattern: /(?<!\p{L})(?<verb>\p{L}+[aei]mos)(?!\p{L})/gu },
  // «Te agrego la gaseosa», «te la muevo»
  { past: false, pattern: /(?<!\p{L})(?:te|se|ya|l[oa]s?|les?)\s+(?:l[oa]s?\s+)?(?<verb>\p{L}{3,}o)(?!\p{L})/gu, loose: true },
  // «Está actualizado», «va agregada»
  {
    past: false,
    loose: true,
    pattern: new RegExp(`(?<!\\p{L})(?:está|estan|están|esta|queda|quedan|va|van|sigue|tienes)${FILL}\\s+${PARTICIPLE}(?!\\p{L})`, 'gu'),
  },
];
const PERSON = /\b(?:persona|asesora?|equipo|alguien|encargad[oa]|companer[oa])\b/;
/** «Cambio listo», «La cancelación está hecha». */
const CHANGE_DONE = /\b(?:cambios?|cancelacion|modificacion|correccion|actualizacion|ajuste)\b[^,;]{0,30}?\b(?:list[oa]s?|hech[oa]s?|realizad[oa]s?|aplicad[oa]s?)\b/;

/** The verbs of a sentence (without its questions) that say something was done. */
function actsOf(sentence: string, existing: boolean): string[] {
  const lower = sentence.toLowerCase();
  const flat = plain(lower);
  const found: string[] = [];
  for (const { pattern, past, loose } of ACTS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(lower); match; match = pattern.exec(lower)) {
      pattern.lastIndex = match.index + 1;
      const verb = plain(match.groups?.verb ?? '');
      const at = match.index + match[0].indexOf(match.groups?.verb ?? '');
      if (TELLS.test(verb) || NOT_VERBS.test(verb) || STORE_WE.test(verb) || STATIC.test(verb)) continue;
      if (loose && !existing && !CHANGES.test(verb)) continue;
      if (HANDS_OVER.test(verb) && PERSON.test(flat)) continue;
      const before = flat.slice(0, at);
      const clause = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';'), before.lastIndexOf(':')) + 1);
      if (/\b(?:no|nunca|tampoco|aun no|sin)\b/.test(clause) || DEPENDS.test(past ? clause : before)) continue;
      // «Lo cambiamos si nos confirmas»: it waits for the customer.
      if (!past && /^[^.!]*?\b(?:si|cuando|una vez|apenas|en cuanto|hasta que)\b/.test(flat.slice(at + verb.length))) continue;
      found.push(verb);
    }
  }
  if (CHANGE_DONE.test(flat) && !/\b(?:no|si|cuando)\b/.test(flat)) found.push('cambio');
  return [...new Set(found)];
}

/** What each write lets the AI tell; any other one never proves a change. */
const PROVES: Readonly<Record<string, RegExp>> = {
  'vendix.booking.cancel': /^(?:cancel|anul)/,
  'vendix.booking.confirm': /^confirm/,
  'vendix.order.apply_coupon': /^(?:aplic|apliqu|descont)/,
};
const CONTACT_DATUM = /\b(?:nombre|apellido|telefono|celular|correo|email|datos)\b/;
const STATE_VERB = /^(?:confirm|registr|actualiz|actualic|pas|qued|despach|envi|entreg)/;

function wasDone(verb: string, sentence: string, ctx: GateContext): boolean {
  const flat = plain(sentence);
  return ctx.wrote.some(({ capability, args }) => {
    if (PROVES[capability]) return PROVES[capability].test(verb);
    if (capability === 'vendix.order.change_status') {
      return /cancel/.test(String(args.status ?? args.state ?? '')) ? /^(?:cancel|anul)/.test(verb) : STATE_VERB.test(verb) && !/\d/.test(flat);
    }
    if (capability === 'vendix.customer.update') return CONTACT_DATUM.test(flat) && !/\bpedido|orden|cita|reserva\b/.test(flat);
    // A payment, a note, an invoice, a link…: told, but it never changed the sale.
    return workflowCapability(capability)?.kind === 'write' && !CHANGES.test(verb) && !/\b(?:pedido|cita|reserva)\b/.test(flat);
  });
}

// ── What the text says of a saved record ───────────────────────────────────

const words = (text: string): string[] => plain(text).match(/\p{L}+|\d+/gu) ?? [];
const singular = (word: string): string => word.replace(/s$/, '');
const sameWord = (a: string, b: string): boolean =>
  singular(a) === singular(b) || (a.length > 4 && b.length > 4 && a.replace(/es$/, '') === b.replace(/es$/, ''));

const NUMBERS: Readonly<Record<string, number>> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, media: 0.5 };
const numberOf = (word: string): number | null => (/^\d+$/.test(word) ? Number(word) : (NUMBERS[word] ?? null));

/** The only words, besides the saved data, that a sentence about a record may have. */
const PLAIN_TALK = new Set(
  (
    'tu tus su sus pedido orden compra domicilio encargo entrega envio cita reserva reservacion turno cotizacion numero es el la los las lo te de del a al en y con por para que ' +
    'ya esta estan va van sigue queda quedo fue llega llegara llegan llegaran recibes recibiras tiempo demora tarda tomar aproximadamente aproximado aprox unos minutos hora horas hoy ' +
    'manana pronto momento esperamos vemos nos total valor direccion productos producto son tienes tiene lleva incluye listo lista perfecto claro bien servicio dia tarde noche estado ' +
    'hola gracias este esta x pm am comprar preferirnos nuestro nuestra'
  ).split(' '),
);
/** The state each word needs, besides one that is alive for «creado». */
const STATE_WORDS: ReadonlyArray<readonly [word: RegExp, states: readonly string[]]> = [
  [/^(?:confirmad[oa]|aceptad[oa]|aprobad[oa])$/, ['created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'confirmed', 'in_progress', 'arriving', 'attending', 'accepted', 'converted']],
  [/^(?:cread[oa]|registrad[oa]|recibid[oa]|agendad[oa]|reservad[oa]|programad[oa]|hech[oa])$/, ['draft', 'sent', 'pending', 'created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'confirmed', 'in_progress', 'arriving', 'attending', 'accepted', 'converted']],
  [/^(?:preparacion|preparando|proceso|cocina)$/, ['processing', 'in_progress']],
  [/^(?:camino|despachad[oa]|enviad[oa]|salio|sale)$/, ['shipped', 'sent']],
  [/^(?:entregad[oa]|finalizad[oa]|terminad[oa])$/, ['delivered', 'finished', 'completed']],
  [/^(?:cancelad[oa]|anulad[oa])$/, ['cancelled', 'refunded']],
  [/^pendiente$/, ['created', 'pending_payment', 'pending_delivery', 'pending', 'draft', 'sent']],
];
const READY = ['pending_delivery', 'shipped', 'delivered', 'finished', 'completed'];
const KIND_WORDS: Readonly<Record<ClosingKind, RegExp>> = {
  order: /\b(?:pedido|orden|compra|domicilio|encargo|entrega|envio)\b/,
  booking: /\b(?:cita|reserva|reservacion|turno)\b/,
  quotation: /\bcotizacion\b/,
};
const IN_A_WHILE =
  /\b(?:en|de) (?:(?:unos|aproximadamente|menos de|como|maximo|mas o menos) )*(?:\d+|una|media|dos)(?: ?(?:a|-|o|y) ?\d+)? ?(?:min\p{L}*|horas?)\b/gu;
const CLOCK = /\b(?:a )?las? (\d{1,2})(?:[:.](\d\d))?(?: ?(am|pm)\b| (?:de|en|por) la (manana|tarde|noche)\b)?|\b(\d{1,2})[:.](\d\d)(?: ?(am|pm)\b)?|\b(\d{1,2}) ?(am|pm)\b/g;
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MONEY = /\$\s?(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2}(?!\d))?|\btotal(?: es)?(?: de)?:? ?(\d{1,3}(?:[.,]\d{3})+|\d{4,})/g;

/** «A las 3» is 15:00 or 03:00; with «pm» only 15:00. */
function sameTime(saved: string, match: RegExpMatchArray): boolean {
  const [hour, minute] = saved.split(':').map(Number);
  const saidHour = Number(match[1] ?? match[5] ?? match[8]);
  const saidMinute = Number(match[2] ?? match[6] ?? 0);
  const half = match[3] ?? match[7] ?? match[9] ?? (match[4] === 'manana' ? 'am' : match[4] ? 'pm' : undefined);
  if (saidMinute !== (minute || 0)) return false;
  if (saidHour > 12) return saidHour === hour;
  return saidHour % 12 === hour % 12 && (!half || (half === 'pm') === hour >= 12);
}

const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Takes the saved date out of the sentence; null when it gives another one. */
function withoutDate(flat: string, saved: string | undefined, today: string): string | null {
  let wrong = false;
  const check = (said: boolean): string => {
    if (!said) wrong = true;
    return ' ';
  };
  const day = saved ? new Date(`${saved}T00:00:00Z`) : null;
  const out = flat
    .replace(/\b\d{4}-\d\d-\d\d\b/g, (said) => check(said === saved))
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g, (_all, d: string, m: string) => check(day?.getUTCDate() === Number(d) && day.getUTCMonth() + 1 === Number(m)))
    .replace(new RegExp(`\\b(\\d{1,2}) de (${MONTHS.join('|')})\\b(?: (?:de|del) \\d{4})?`, 'g'), (_all, d: string, m: string) =>
      check(day?.getUTCDate() === Number(d) && MONTHS[day.getUTCMonth()] === m),
    )
    .replace(new RegExp(`\\b(${WEEKDAYS.join('|')})(?: (\\d{1,2})\\b(?!:))?`, 'g'), (_all, name: string, d?: string) =>
      check(!!day && WEEKDAYS[day.getUTCDay()] === name && (!d || day.getUTCDate() === Number(d))),
    )
    .replace(/\bpasado manana\b/g, () => check(saved === addDays(today, 2)))
    .replace(/(?<!\bla )\bmanana\b/g, () => check(saved === addDays(today, 1)))
    .replace(/\bhoy\b/g, () => check(saved === today));
  return wrong ? null : out;
}

/** Takes the saved address (or how it begins) out of the sentence. */
function withoutAddress(said: string[], address: string | undefined): string[] {
  const saved = words(address ?? '');
  for (let at = 0; saved.length > 1 && at < said.length; at += 1) {
    let length = 0;
    while (length < saved.length && said[at + length] === saved[length]) length += 1;
    if (length > 1 && saved.slice(0, length).some((word) => /\d/.test(word))) return [...said.slice(0, at), ...said.slice(at + length)];
  }
  return said;
}

/** The quantity said of a product is not the saved one (or it is another product). */
function wrongQuantity(said: readonly string[], record: KnownRecord): boolean {
  const lines = (record.saved?.lines ?? []).map((line) => ({ name: words(line.name), quantity: line.quantity }));
  return said.some((word, i) => {
    const quantity = numberOf(word);
    const next = said[i + 1] === 'x' ? said[i + 2] : said[i + 1];
    if (quantity === null || !next) return false;
    const same = lines.filter((line) => line.name.some((part) => sameWord(part, next)));
    if (!same.length) return false;
    const all = same.reduce((sum, line) => sum + line.quantity, 0);
    return quantity !== all && !same.some((line) => line.quantity === quantity);
  });
}

/** The sentence says of `record` only what is saved. */
function tellsSaved(sentence: string, record: KnownRecord, ctx: GateContext): boolean {
  const named = names(sentence, record.number);
  const saved = record.saved;
  if (!saved || (!named && !record.recent)) return false;
  let flat = plain(sentence);
  if (named) flat = flat.split(plain(record.number)).join(' ');
  flat = withoutCourtesy(flat);
  if (!named && !/\p{L}{2}/u.test(flat)) return false;
  if ((Object.keys(KIND_WORDS) as ClosingKind[]).some((kind) => kind !== record.kind && KIND_WORDS[kind].test(flat))) return false;

  let wrong = false;
  flat = flat.replace(MONEY, (_all, a?: string, b?: string) => {
    if (saved.total === undefined || Math.abs(Number((a ?? b ?? '').replace(/\D/g, '')) - saved.total) > 1) wrong = true;
    return ' total ';
  });
  // How long it takes is not saved: the owner's rules say it.
  if (record.kind === 'order') flat = flat.replace(IN_A_WHILE, ' ').replace(/\b(?:hoy|manana)\b/g, ' ');
  flat = flat.replace(CLOCK, (...match) => {
    if (record.kind === 'booking' && !(saved.start_time && sameTime(saved.start_time, match as unknown as RegExpMatchArray))) wrong = true;
    return ' ';
  });
  const dated = withoutDate(flat, saved.date, ctx.today);
  if (wrong || dated === null) return false;

  const said = withoutAddress(words(dated), saved.address);
  if (wrongQuantity(said, record)) return false;
  const own = [...(saved.lines ?? []).flatMap((line) => words(line.name)), ...words(saved.notes ?? ''), ...words(ctx.customerName ?? '')].filter(
    (word) => !/^\d+$/.test(word),
  );
  const products = (saved.lines ?? []).flatMap((line) => words(line.name));
  return said.every((word, i) => {
    if (numberOf(word) !== null) {
      const next = said[i + 1] === 'x' ? said[i + 2] : said[i + 1];
      return !!next && products.some((part) => sameWord(part, next));
    }
    const state = STATE_WORDS.find(([pattern]) => pattern.test(word));
    if (state) return !!saved.state && state[1].includes(saved.state);
    if (/^list[oa]$/.test(word) && /^(?:esta|estan|queda|quedo|ya|va)$/.test(said[i - 1] ?? '')) return READY.includes(saved.state ?? '');
    return PLAIN_TALK.has(word) || own.some((part) => sameWord(part, word));
  });
}

/** Without a change verb, it still gives another quantity or address than the saved ones. */
function contradicts(sentence: string, ctx: GateContext): boolean {
  const flat = plain(sentence);
  if (/\$|\b(?:cuestan?|valen?|tenemos|vendemos|manejamos|ofrecemos|hay|combos?|promocion|estamos|quedamos|ubicad\p{L}*)\b/u.test(flat)) return false;
  const live = ctx.known.filter((record) => record.live && record.saved);
  const said = words(flat);
  if (live.length > 0 && live.every((record) => wrongQuantity(said, record))) return true;
  return /\b(?:son|van|va con|quedan?(?: con| en)?|serian?|llevas?) (?:l[oa]s )?(?:\d+|dos|tres|cuatro|cinco|seis)\b(?! ?(?:min|hora|dia|am\b|pm\b))/.test(flat);
}

// ── A change that was asked for and nobody made ────────────────────────────

/** «$4.000» is not «las 4:00». */
const withoutMoney = (flat: string): string => flat.replace(MONEY, ' ').replace(/\b\d{1,3}(?:[.,]\d{3})+\b/g, ' ');
/** «¿Algo de tomar?», «¿quieres agregar bebida?»: not a question about the change. */
const EXTRA = /\balgo\b|\b(?:bebidas?|postres?|salsas?)\b|\b(?:quieres|deseas|te gustaria) (?:agregar|adicionar|sumar|anadir|llevar)\b/;
const AGREED = /(?:^|[.!,;:¡]\s*)(?:ya|claro|list[oa]|perfecto|por supuesto|con (?:mucho )?gusto|ok|okay|de una|dale|sin problema|no hay (?:problema|lio))(?!\p{L})/u;
const ONLY_WANTS_TO_KNOW = /\b(?:tienen?|venden?|manejan?|hacen|aceptan|reciben|cuant[oa]s?|cuestan?|valen?|precios?|horarios?)\b/;
/** «Pagas $46.000», «la cancelación no tiene costo», «te esperamos»: it counts on the change. */
const COUNTS_ON_IT =
  /\b(?:pagas|pagarias|total|a pagar|quedaria|serian?|(?:cancelacion(?:es)?|cambios?|modificacion(?:es)?|reprogramacion|adicion)(?! de (?:clima|aceite)))\b|\bte (?:atendemos|esperamos|recibimos|lleg\p{L}*)\b|\bnos vemos\b|\bpuedes (?:venir|llegar|pasar)\b/u;

/**
 * Review r7 (M2) · With something saved and a change asked for, another time,
 * date, quantity or total is not a fact of the store: it reads as accepted.
 * What the sentence refuses («a las 4 no hay cupo») accepts nothing.
 */
function acceptsChange(text: string, ctx: GateContext): boolean {
  const asked = plain(ctx.asked);
  const askedWords = words(asked);
  const justAsks = ONLY_WANTS_TO_KNOW.test(asked) && !askedWords.some((word) => CHANGES.test(word) || word === 'mejor');
  const numbers = new Set(askedWords.map(numberOf).filter((n): n is number => n !== null && n > 1));
  const live = ctx.known.filter((record) => record.live);
  const booked = live.filter((record) => record.kind === 'booking');
  return text
    .split(SENTENCES)
    .map(withoutQuestions)
    .filter((sentence) => /\p{L}{2}/u.test(sentence) && !saysItCannot(sentence))
    .some((sentence) => {
      const flat = plain(sentence);
      if (COUNTS_ON_IT.test(flat) || (!justAsks && AGREED.test(flat))) return true;
      if (booked.length > 0 && /\bcupos?\b|\bdisponib|\blibres?\b/.test(flat)) return true;
      const told = withoutMoney(flat);
      const times = [...told.matchAll(CLOCK)];
      if (times.some((time) => !booked.some(({ saved }) => saved?.start_time && sameTime(saved.start_time, time)))) return true;
      const rest = told.replace(CLOCK, ' ').replace(IN_A_WHILE, ' ');
      if (booked.length > 0 && booked.every(({ saved }) => withoutDate(rest, saved?.date, ctx.today) === null)) return true;
      const said = words(rest);
      if (said.some((word) => numbers.has(numberOf(word) ?? 0))) return true;
      return live.some((record) => record.saved) && live.every((record) => wrongQuantity(said, record));
    });
}

/** Nobody asked, and it still gives the customer another time than the saved one. */
function anotherTime(sentence: string, ctx: GateContext): boolean {
  const flat = plain(sentence);
  const booked = ctx.known.filter((record) => record.live && record.kind === 'booking' && record.saved?.start_time);
  if (!booked.length || saysItCannot(sentence) || /\b(?:desde|hasta|de \d)/.test(flat)) return false;
  if (!/\bte (?:atendemos|esperamos|recibimos)\b|\bnos vemos\b|\bpuedes (?:venir|llegar|pasar)\b/.test(flat)) return false;
  return [...withoutMoney(flat).matchAll(CLOCK)].some((time) => !booked.some(({ saved }) => sameTime(saved!.start_time!, time)));
}

// ── The gate ───────────────────────────────────────────────────────────────

const ALL_KINDS: ReadonlySet<ClosingKind> = new Set<ClosingKind>(['order', 'booking', 'quotation']);

const tellsAnySaved = (sentence: string, ctx: GateContext): boolean => ctx.known.some((record) => tellsSaved(sentence, record, ctx));

/** Some sentence of `text` tells a saved record as it is. */
export function talksOfSaved(text: string, ctx: GateContext): boolean {
  return tidy(text)
    .split(SENTENCES)
    .some((sentence) => tellsAnySaved(withoutQuestions(sentence), ctx));
}

/** Why `text` may not reach the customer, or null when it may. */
export function gateStop(text: string, ctx: GateContext): GateStop | null {
  if (!text) return null;
  const whole = tidy(text);
  const existing = ctx.known.some((record) => record.live);
  const heard = [ctx.heard, ...ctx.known.map((record) => record.number)].join('\n');
  const [invented] = unprovenClosings(whole, { created: ALL_KINDS, known: [], heard });
  if (invented) return { kind: invented, reason: 'claims' };

  const wants = wantsSomething(ctx.asked, ctx.saidBefore);
  const promised = promisesPerson(whole);
  const open = promised || asksCustomer(whole, promised);
  const questions = plain(whole).match(/[^.!?\n]*\?/g) ?? [];
  /** What it asks is only whether they want something more. */
  const onlyExtra = !promised && questions.length > 0 && questions.every((question) => EXTRA.test(question));
  const about = ctx.known.find((record) => record.live)?.kind ?? null;
  const left: string[] = [];
  let backed = false;
  for (const sentence of whole.split(SENTENCES)) {
    const said = withoutQuestions(sentence);
    if (!/\p{L}{2}/u.test(said)) {
      left.push(sentence);
      continue;
    }
    // Asked for something else, telling how the saved one goes reads as a yes.
    if (!wants && tellsAnySaved(said, ctx)) {
      backed = true;
      continue;
    }
    const acts = actsOf(said, existing);
    if (acts.length > 0 && acts.every((verb) => wasDone(verb, said, ctx))) {
      backed = true;
      continue;
    }
    const pending = acts.filter((verb) => {
      if (open && WRITES_DOWN.test(verb)) return false;
      // Before anything exists the AI may put the order together while it asks.
      if (!existing && ctx.created.size === 0) return !(open && !UNDOES.test(verb)) && !SAVED.test(plain(said));
      return ctx.created.size === 0 || CHANGES.test(verb);
    });
    if (pending.length > 0) return { kind: about, reason: 'claims' };
    if (existing && (contradicts(said, ctx) || (!open && anotherTime(said, ctx)))) return { kind: about, reason: 'claims' };
    if (existing && open && !promisesPerson(said)) {
      const closed = readsAsClosed(said);
      if (closed || plainAnswer(said) === 'claims') return { kind: closed ?? about, reason: 'claims' };
    }
    left.push(sentence);
  }
  const rest = backed ? left.join('\n') : whole;
  if (!/\p{L}{2}/u.test(rest)) return null;
  const [unproven] = unprovenClosings(rest, { created: ctx.created, known: [], heard });
  if (unproven) return { kind: unproven, reason: 'claims' };
  // Created in this turn by a tool that gives no receipt.
  if (ctx.created.size > 0) return null;
  const closed = readsAsClosed(rest);
  if (closed) return { kind: closed, reason: 'claims' };
  const answer = unbackedAnswer(rest, onlyThanks(ctx.asked), existing);
  if (answer === 'claims') return { kind: about, reason: 'claims' };
  if (answer === 'unclear') return asksAboutProducts(ctx, rest, existing) ? null : { kind: about, reason: 'unclear' };
  // Asked to change what exists, only prices and how the store works are not a yes:
  // «No te cobraremos nada», «nos vemos a las 4».
  if (wants && existing && !backed && (!open || onlyExtra) && acceptsChange(rest, ctx)) return { kind: about, reason: 'claims' };
  if (wants && existing && !open && !backed && !givesFacts(rest)) return { kind: about, reason: 'unclear' };
  // «Quiero una pizza» → «¡Con gusto, Ana!» reads as a yes too.
  if (wants && !open && !backed && plainAnswer(rest) === 'courtesy') return { kind: about, reason: 'unclear' };
  // The flow closes the sale and the customer just gave their data: whatever it
  // informs, they would wait for something that does not exist.
  const nothingMissing = !open || (onlyExtra && gaveEverything(ctx.asked));
  if (ctx.closes && !existing && nothingMissing && !backed && gaveSaleData(ctx.asked, ctx.saidBefore) && !refuses(rest)) {
    return { kind: null, reason: 'unclear' };
  }
  return null;
}

/**
 * What the AI wrote besides the order it just created and is only information
 * («envía el comprobante al 301…»): it goes after the summary of the system.
 */
export function informationOf(text: string, ctx: GateContext): string {
  return tidy(text)
    .split(SENTENCES)
    .filter(
      (sentence) =>
        !/\$|\?|\btotal\b/i.test(sentence) &&
        !promisesPerson(sentence) &&
        !tellsAnySaved(sentence, ctx) &&
        !actsOf(sentence, true).length &&
        !/\b(?:no|sin)\b/.test(plain(sentence)) &&
        !readsAsClosed(sentence) &&
        !contradicts(sentence, ctx) &&
        !unprovenClosings(sentence, { created: new Set(), known: [], heard: ctx.heard }).length &&
        plainAnswer(sentence, true) === 'informs',
    )
    .map((sentence) => sentence.trim())
    .join('\n');
}
