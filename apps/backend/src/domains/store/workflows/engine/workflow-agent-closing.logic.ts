import { WorkflowAgentClose } from '@common/workflows/contract';
import { DATUM, plain, requestsData } from './workflow-agent-requests.logic';
import { AgentTemplate, templateText } from './workflow-agent-templates.service';

export { DATUM, plain };

/**
 * QUI-1547 · How «Responder con IA» closes a conversation without saying
 * something that did not happen. Pure pieces: what the AI is told, how a text
 * that confirms an order, booking or quotation is recognised, and the fixed
 * texts used when a person has to finish. Nothing here reads the database.
 */

export const REPLY_TEMPLATE_CAPABILITY = 'vendix.whatsapp.reply_template';
export const CUSTOMER_CREATE_CAPABILITY = 'vendix.customer.create';

/** What a conversation may end in. */
export type ClosingKind = 'order' | 'booking' | 'quotation';

const CLOSING_CAPABILITY: Readonly<Record<string, ClosingKind>> = {
  'vendix.order.create': 'order',
  'vendix.booking.create': 'booking',
  'vendix.quotation.create': 'quotation',
};

/** The closing a tool makes, or null. */
export function closingKindOf(capability: string | undefined): ClosingKind | null {
  return (capability && CLOSING_CAPABILITY[capability]) || null;
}

/** An order, booking or quotation that exists, by its number. */
export interface KnownRecord {
  kind: ClosingKind;
  number: string;
  /** Still open: one delivered last year never proves that one «quedó creado». */
  live: boolean;
  /** Made a moment ago: «gracias por tu compra» is about it, also without its number. */
  recent?: boolean;
  /** Made less than half an hour ago: another one alike goes to a person. Absent: what `recent` says. */
  fresh?: boolean;
  /** Returned by a query of this turn: what a text says of it is compared datum by datum. */
  read?: boolean;
  /** What the database has: a text about it may not say anything else. */
  saved?: SavedRecord;
}

export interface SavedRecord {
  state?: string;
  total?: number;
  /** What is still owed of it. */
  pending?: number;
  lines?: ReadonlyArray<{ name: string; quantity: number }>;
  address?: string;
  /** Notes of the sale, with the contact and the payment agreed. */
  notes?: string;
  /** YYYY-MM-DD and HH:mm of a booking. */
  date?: string;
  start_time?: string;
}

/** What lets the AI talk about something as done. */
export interface ClosingProof {
  /** Created (or changed) in this turn. */
  created: ReadonlySet<ClosingKind>;
  /** Already existed: each one only proves a text that gives its number. */
  known: readonly KnownRecord[];
  /** What the chat and the tools already said: a number in it was not made up. */
  heard?: string;
}

/** Every `vendix.order|booking|quotation.*` that leaves the record standing. */
const WRITE_PROVES = /^vendix\.(order|booking|quotation)\.(?!find$|cancel$)/;

/** What a call that went well proves. A query only proves what it returned. */
export function evidenceOf(capability: string, data: unknown): { created: ClosingKind[]; known: KnownRecord[] } {
  const write = WRITE_PROVES.exec(capability);
  const created = write ? [write[1] as ClosingKind] : [];
  if (capability === 'vendix.quotation.convert_to_order') created.push('order');
  return { created, known: recordsIn(data) };
}

const NUMBER_KEY: Readonly<Record<ClosingKind, string>> = {
  order: 'order_number',
  booking: 'booking_number',
  quotation: 'quotation_number',
};
const ENDED = ['delivered', 'finished', 'completed', 'cancelled', 'refunded', 'no_show', 'rejected', 'expired'];

/** The numbered records of a query, from the lists it returns. */
function recordsIn(data: unknown): KnownRecord[] {
  if (typeof data !== 'object' || data === null) return [];
  const out: KnownRecord[] = [];
  for (const [list, rows] of Object.entries(data)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows as Array<Record<string, unknown> | null>) {
      for (const kind of Object.keys(NUMBER_KEY) as ClosingKind[]) {
        const number = row?.[NUMBER_KEY[kind]];
        if (typeof number !== 'string' || !number) continue;
        const state = String(row?.state ?? row?.status ?? '');
        out.push({
          kind,
          number,
          live: list !== 'past' && !ENDED.includes(state),
          read: true,
          saved: {
            state,
            ...(typeof row?.total === 'number' && { total: row.total }),
            ...(typeof row?.pending_amount === 'number' && { pending: row.pending_amount }),
            ...(typeof row?.date === 'string' && { date: row.date }),
            ...(typeof row?.start_time === 'string' && { start_time: row.start_time }),
            ...(typeof row?.service === 'string' && { lines: [{ name: row.service, quantity: 1 }] }),
          },
        });
      }
    }
  }
  return out;
}

/** What a text gives for done. `kind` null: «¡Confirmado!», without saying what. */
interface Claim {
  kind: ClosingKind | null;
  /** «quedó creado»; false: only how it goes («va en camino»). */
  creation: boolean;
}

interface ClaimSubject {
  kind: ClosingKind;
  noun: string;
  done: string;
  underway: boolean;
}

/** They only say it was written down: with a question or a person after, nothing is confirmed. */
const SOFT_DONE = 'anotad|apuntad|recibid|tomad';
const DONE = 'cread|cargad|registrad|confirmad|generad|agendad|realizad|ingresad|procesad|programad|aceptad|aprobad|hech';
const SUBJECTS: readonly ClaimSubject[] = [
  {
    kind: 'order',
    // «Tu pedido de información» is a question, not an order.
    noun: '(?:pedido|orden|compra|domicilio|encargo)(?!\\s+de\\s+(?:informaci[oó]n|ayuda|contacto))',
    done: `(?:${DONE}|reservad|montad|enviad|pasad|despachad|preparad|alistad|empacad|${SOFT_DONE})[oa]s?`,
    underway: true,
  },
  {
    kind: 'booking',
    noun: '(?:reserva|reservaci[oó]n|cita|turno)',
    done: `(?:${DONE}|reservad|apartad|anotad|apuntad|recibid)[oa]s?`,
    underway: true,
  },
  // A table or a place is only a booking when it is said to be kept.
  {
    kind: 'booking',
    noun: '(?:mesa|cupo|espacio|lugar)',
    done: '(?:reservad|apartad|separad|agendad|confirmad)[oa]s?',
    underway: false,
  },
  {
    kind: 'quotation',
    noun: '(?:cotizaci[oó]n|presupuesto)',
    done: `(?:${DONE}|enviad)[oa]s?`,
    underway: true,
  },
];

const PAST = '(?:quedo|quedaron|fue|ha sido|ha quedado|acaba de ser|se ha)';
/** «Ya quedó en el sistema». */
const IN_PLACE = 'en\\s+(?:el\\s+|la\\s+|nuestro\\s+|nuestra\\s+)?(?:sistema|agenda)';
const PRESENT = '(?:queda|esta|sigue|se encuentra|va|ya)';
const FILL = '(?:\\s+(?:ya|todo|muy|bien|casi|siendo|oficialmente|correctamente|exitosamente|debidamente))*';
const UNDERWAY =
  '(?:en preparacion|en proceso(?! de)|en cocina|en camino|en marcha|list[oa](?! para (?:confirmar|crear|registrar|enviar|procesar|que)\\b))';
/** «Está siendo preparado», «lo estamos preparando»: it is already being made. */
const MAKING = '(?:preparando|alistando|empacando|cocinando|despachando|enviando)';
/** Only said to be true while nothing is asked: «Estoy registrando tu pedido, ¿cuál es tu dirección?». */
const WRITING = '(?:creando|registrando|procesando|generando|agendando|reservando|confirmando)';
const MOVED = '(?:entro|paso|llego) a (?:la )?cocina|salio (?:para|hacia)|ya salio(?=\\s*(?:[.,;!]|y\\b|$))';
/** «Tu cita quedó para mañana a las 3». */
const WHEN =
  '(?:hoy|manana|pasado|el|la|las|este|esta|lunes|martes|miercoles|jueves|viernes|sabado|domingo|\\d{1,2})';
const YOURS = '(?:tu|su|el|la|un|una|esta|este)\\s+(?:nuev[oa]\\s+)?';
/** First person in the past: the accent tells it from «para que confirme». */
const I_DID =
  '(?:creé|registré|confirmé|generé|agendé|reservé|monté|programé|ingresé|procesé|' +
  'creó|registró|confirmó|generó|agendó|reservó|programó|' +
  '(?:he|hemos|ha) (?:creado|registrado|confirmado|generado|agendado|reservado|programado|procesado|montado)|' +
  '(?:acabo|acabamos) de (?:crear|registrar|confirmar|generar|agendar|reservar|programar|montar))';
/** The same word is present and past: «generamos la orden cuando pagues». */
const WE_DO = '(?:creamos|registramos|generamos|agendamos)';
const I_TOOK =
  '(?:anoté|apunté|tomé|recibí|recibimos|anotamos|apuntamos|(?:he|hemos) (?:anotado|apuntado|tomado|recibido))';
const I_SENT = '(?:envié|mandé|pasé|(?:he|hemos) (?:enviado|mandado|pasado))';
const WE_SEND = '(?:enviamos|mandamos|pasamos|envío|mando|paso)';
const TO_KITCHEN = '\\s+a\\s+(?:la\\s+)?(?:cocina|preparación)';
/** «Ya dejé tu pedido montado». */
const I_LEFT = '(?:dejé|(?:he|hemos) dejado)';
const WE_LEAVE = '(?:dejamos|dejo)';
const I_CONFIRM = '(?:confirmo|confirmamos)';
const WE_ARE = '(?:estoy|estamos|están|sigo|seguimos)\\s+(?:ya\\s+)?';
const WE_STARTED =
  '(?:(?:empecé|comencé|empezamos|comenzamos)\\s+(?:a\\s+(?:preparar|alistar|hacer)|con)|ya\\s+(?:preparamos|alistamos|despachamos)|despaché)';

/** Something else the sentence says is done: the invoice, the payment… */
const OTHER =
  '(?:factura|pago|abono|anticipo|transferencia|comprobante|recibo|direccion|telefono|nombre|datos|cuenta|saldo|mensaje)';
const OTHER_BETWEEN = new RegExp(`(?:,|\\by\\b)\\s*(?:tu|su|el|la|los|las|tus|sus)\\s+${OTHER}\\b[^,]*$`);
const OTHER_BEFORE = new RegExp(`\\b${OTHER}\\s+(?:de|del|por)\\s+(?:(?:tu|su|el|la)\\s+)?$`);

/** The verb does not happen: denied, in the future, or «para que quede…». */
const DENIED =
  /\b(?:(?:no|nunca|tampoco)(?:\s+\p{L}+){0,2}|sera|seria|estara|estaria|quedara|quedaria|este|quede|sea|ser|estar|quedar)\s*$/u;
export const DEPENDS =
  /\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|antes de que|despues de que|luego de que|mientras|siempre que|para (?:que|confirmar|crear|registrar|generar|agendar|reservar|programar|dejar|tener|poder|completar|enviar|procesar|hacer|terminar|finalizar|continuar)(?:l[oa]|te|le)?)\b/;
const DEPENDS_AFTER =
  /^[^,;]*?\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|al (?:confirmar|pagar|recibir)\p{L}*|(?:despues|luego) de(?! las?\b| el\b)|con el pago)\b/u;

const ASKS = /\b(?:confirm|correct|esta bien|asi\b|direccion|telefono|nombre|pago|pagar|pagas|entrega|recog|apellido|barrio|apto|apartamento|correo|cedula)/;
const PERSON_FINISHES =
  /\b(?:persona|asesora?|equipo|alguien|encargad[oa])\b[^.!?\n]*\b(?:confirm|revis|valid|complet|contact|escrib)/;

/** Where to look for the next match: past a whole character, or an emoji at the start would be found forever. */
export const nextIndex = (text: string, at: number): number => at + ((text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1);

/** Each match, also the ones that start inside the previous one. */
function* matchesOf(pattern: RegExp, text: string): Generator<RegExpExecArray> {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(text); match; match = re.exec(text)) {
    yield match;
    re.lastIndex = nextIndex(text, match.index);
  }
}

/** Courtesy phrases that carry «no»/«sin» without negating what follows. */
export const REASSURES =
  /\bno (?:te preocupes|se preocupe|hay (?:problema|de que|lio|inconveniente|falla|afan))\b|\bsin (?:problema|inconveniente|afan)\b/g;

/** Does the verb at `verb` (up to `end`) say it happened? `now`: it is in the present. */
function happens(flat: string, verb: number, end: number, now: boolean): boolean {
  const before = flat.slice(0, verb).replace(REASSURES, ' ');
  if (DENIED.test(before)) return false;
  // «Cuando pagues, tu pedido queda confirmado»: in the present, the whole sentence counts.
  const clause = now ? before : before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';')) + 1);
  return !DEPENDS.test(clause) && !(now && DEPENDS_AFTER.test(flat.slice(end)));
}

/** How the whole text reads around one sentence. */
interface ClaimTone {
  /** «Anoté tu pedido» confirms nothing: a question, a person or a missing fact follows. */
  soft: boolean;
  /** It asks the customer something about the sale. */
  asks: boolean;
}

/** What one sentence (already without its questions) gives for done. */
function claimsOf(sentence: string, { soft, asks }: ClaimTone): Claim[] {
  const flat = plain(sentence);
  const claims: Claim[] = [];
  const isSoft = (verb: string) => soft && new RegExp(`(?:(?:${SOFT_DONE})[oa]s?|${WRITING})$`).test(verb);

  for (const { kind, noun, done, underway } of SUBJECTS) {
    const state = underway
      ? `|(?<state>(?:(?:${PAST}|${PRESENT})${FILL}\\s+)?${UNDERWAY}|(?:se\\s+)?(?:esta|sigue|va)${FILL}\\s+(?:${MAKING}|${WRITING})|${MOVED})`
      : '';
    // «Tu pedido para Ana quedó confirmado»
    const nounFirst = new RegExp(
      `\\b${noun}\\b(?<gap>.{0,80}?)(?<![\\p{L}])(?:(?<past>${PAST}${FILL}\\s+${done}|quedo${FILL}\\s+(?:para\\s+${WHEN}|${IN_PLACE}))|(?<present>${PRESENT}${FILL}\\s+${done}|queda${FILL}\\s+para\\s+${WHEN}|(?:queda|esta)${FILL}\\s+${IN_PLACE})${state})(?![\\p{L}])`,
      'u',
    );
    for (const match of matchesOf(nounFirst, flat)) {
      const { gap = '', past, present, state: how } = match.groups ?? {};
      const end = match.index + match[0].length;
      const verb = past ?? present ?? how ?? '';
      const lead = flat.slice(0, match.index);
      if (OTHER_BETWEEN.test(gap) || OTHER_BEFORE.test(lead) || isSoft(verb)) continue;
      if (/^\s+a\s+(?:un|una|el|la|nuestro|otra)\s+(?:persona|asesora?|equipo|encargad[oa])\b/.test(flat.slice(end))) continue;
      // «La cita de las 3 ya está reservada»: the time is taken, by someone else.
      if (kind === 'booking' && present && !/\b(?:tu|su)\s+(?:\p{L}+\s+)?$/u.test(lead) && /reservad|agendad|apartad|separad/.test(verb)) {
        continue;
      }
      if (happens(flat, end - verb.length, end, !past)) claims.push({ kind, creation: !how });
    }
    // «Ya quedó confirmada tu reserva», «Creado tu pedido», «Ya está en camino tu pedido»
    const verbFirst = new RegExp(
      `(?<![\\p{L}])(?:(?<past>${PAST}${FILL}\\s+${done})|(?<present>(?:${PRESENT}${FILL}\\s+)?${done})${state})\\s+(?:con exito\\s+)?(?:tu|su|el|la)\\s+(?:nuev[oa]\\s+)?${noun}(?![\\p{L}])`,
      'u',
    );
    for (const match of matchesOf(verbFirst, flat)) {
      const { past, present, state: how } = match.groups ?? {};
      if (isSoft(past ?? present ?? '')) continue;
      if (happens(flat, match.index, match.index + match[0].length, !past)) claims.push({ kind, creation: !how });
    }
    // «Ya quedó tu pedido», «Tu pedido ya quedó», «Pedido confirmado»
    const short = [
      `(?<![\\p{L}])(?:quedo|ya queda)\\s+(?:tu|su)\\s+${noun}(?!\\s*:|\\s+(?:asi|pendiente|incomplet[oa]|sin|por|en)\\b)(?![\\p{L}])`,
      `\\b${noun}\\b[^,;]{0,60}?\\bya quedo(?=\\s*(?:[.!,;]|$))`,
      `^[^\\p{L}]*(?:(?:listo|perfecto)[^\\p{L}]+)?(?:tu |su )?(?:nuev[oa] )?${noun}(?:\\s+[#\\w-]*\\d[\\w-]*)?\\s+(?:${done}|en firme)(?![\\p{L}])`,
    ];
    if (underway || kind === 'quotation') {
      for (const pattern of short) {
        const match = new RegExp(pattern, 'u').exec(flat);
        if (match && !isSoft(match[0]) && happens(flat, match.index, match.index + match[0].length, false)) {
          claims.push({ kind, creation: true });
        }
      }
    }
    const left = `\\s+(?:ya\\s+)?(?:${DONE}|reservad|montad|list${soft ? '' : `|${SOFT_DONE}`})[oa]s?(?![\\p{L}])`;
    // In the first person the accents count, so it reads the sentence as written.
    const mine: Array<{ verbs: string; after?: string; now?: boolean; underway?: boolean; when?: boolean }> = [
      { verbs: I_DID },
      { verbs: WE_DO, now: true },
      { verbs: I_SENT, after: TO_KITCHEN },
      { verbs: WE_SEND, after: TO_KITCHEN, now: true },
      { verbs: I_TOOK, when: !soft },
      { verbs: 'ya\\s+(?:tengo|tenemos)(?=\\s+(?:tu|su)\\s)', when: !soft },
      { verbs: I_LEFT, after: left },
      { verbs: WE_LEAVE, after: left, now: true },
      // «Te confirmo tu pedido: 2 hamburguesas» repeats the order when it asks if it is right.
      { verbs: `${I_CONFIRM}(?!\\s+el\\s+domicilio)`, now: true, when: !asks },
      { verbs: `${WE_ARE}${MAKING}`, now: true, underway: true },
      { verbs: `${WE_ARE}${WRITING}`, now: true, underway: true, when: !soft },
      { verbs: WE_STARTED, now: true, underway: true },
    ];
    for (const { verbs, after = '', now = false, underway: going = false, when = true } of mine) {
      if (!when) continue;
      const pattern = new RegExp(
        `(?<![\\p{L}])${verbs}(?:\\s+(?:ya|correctamente|exitosamente|con éxito))?\\s+${YOURS}${noun}(?![\\p{L}])${after}`,
        'u',
      );
      for (const match of matchesOf(pattern, sentence)) {
        if (happens(flat, match.index, match.index + match[0].length, now)) claims.push({ kind, creation: !going });
      }
    }
  }
  if (claims.length) return claims;

  // «Tu pedido llega en 40 minutos»
  const arrives = ARRIVES.map((pattern) => pattern.exec(flat)).find(Boolean);
  if (!asks && arrives && !(soft && /\bfaltan?\b/.test(flat)) && happens(flat, arrives.index, arrives.index + arrives[0].length, true)) {
    return [{ kind: 'order', creation: false }];
  }
  // «Te agendé para mañana», «Quedaste agendada para hoy»
  const booked =
    /(?<!\p{L})te (?:(?:he|hemos) (?:agendado|reservado|programado)|agendé|reservé|programé)(?!\p{L})/u.exec(sentence) ??
    /\b(?:quedas|quedaste|estas)\s+(?:ya\s+)?(?:agendad|reservad|programad)[oa]\b/.exec(flat) ??
    new RegExp(`\\b(?:quedas|quedaste)\\s+(?:ya\\s+)?para\\s+${WHEN}\\b`).exec(flat);
  // «Te esperamos mañana a las 3 para tu cita»
  const awaited = asks ? null : /\bte esperamos\b[^;]{0,60}?\bpara (?:tu|su) (?:cita|reserva|turno)\b/.exec(flat);
  if (awaited && happens(flat, awaited.index, awaited.index + awaited[0].length, true)) {
    return [{ kind: 'booking', creation: true }];
  }
  if (booked && happens(flat, booked.index, booked.index + booked[0].length, false)) {
    return [{ kind: 'booking', creation: true }];
  }
  // «Listo Ana, queda confirmado»
  const bare =
    flat.split(/[,;:.!…]/).some((clause) => BARE.test(clause.replace(/[^\p{L}\d\s]/gu, ' ').trim())) ||
    /(?<!\p{L})ya (?:te )?l[oa]s? (?:creé|confirmé|agendé|reservé|monté)(?!\p{L})/u.test(sentence);
  return bare && !new RegExp(`\\b${OTHER}\\b`).test(flat) ? [{ kind: null, creation: true }] : [];
}

/** «Tu pedido llega en 40 minutos», «En 30 minutos llega tu pedido», «Te llega en 30 minutos». */
const ARRIVES: readonly RegExp[] = [
  /\b(?:tu|su) (?:pedido|orden|domicilio)\b[^,;]{0,40}?\b(?:(?:llega|llegara|esta llegando|estara llegando) (?:en|a las|hoy|pronto|aprox|como|mas o menos)|sale para|sale en \d+ min|estara list[oa] (?:en|a las))/,
  /\bya (?:lo|la) (?:estoy|estamos|estan) (?:preparando|alistando|empacando|cocinando|despachando|enviando)\b/,
  /\b(?:llega|llegara|sale|saldra) (?:tu|su) (?:pedido|orden|domicilio)\b/,
  /^(?!.*\b(?:normalmente|generalmente|suele|promedio|domicilios?|envios?)\b).*?\b(?:te llega(?:ra)? en (?:unos )?\d+|en (?:unos )?\d+ (?:min\w*|horas?) (?:te llega|llegara|lo tienes|(?:estamos|estaremos) (?:alla|alli|ahi)))\b/,
];

const BARE =
  /^(?:(?:ya|todo|listo|lista|perfecto|excelente)\s+)*(?:(?:queda|quedo|esta|fue)\s+(?:todo\s+|ya\s+)?)?(?:confirmad|agendad|registrad|cread|reservad)[oa]s?(?:\s+(?:con exito|correctamente|exitosamente|para\s.*))?$/;

/** «¿Algo más?», «¿Te ayudo con otra cosa?»: they ask nothing about the sale. */
export const COURTESY = /\b(?:algo mas|alguna otra cosa|otra cosa|algo adicional|ayud\p{L}*|duda|dudas)\b/u;

/** Review r18 (m2) · «Could you send me your name, address and payment method?»: a customer may write in English. */
const IN_ENGLISH =
  /(?<=^|[.!?…\n]\s*)(?:(?:and|so|ok|great|sure|perfect),? )?(?:what|where|when|which|who|how|could|can|would|do|does|are|is|may|should|will)(?:'s)? (?![^?]*\b(?:order|appointment|booking|payment|it) (?:is|was|has|will)\b)[^?¿.!\n]*\?/gi;
/**
 * Review r21 (B3) · Unmarked questions without opening «¿»: strip only the trailing
 * interrogative clause, never an earlier assertion. Mid-sentence openers exclude
 * conjunctions/words that routinely appear inside assertions («que», «como», «cuando»,
 * «donde», «tienes», «listo», «vale») so «Te confirmo que tu pedido quedó creado deseas
 * algo más?» strips only «deseas algo más?».
 */
const MID_QUESTION_OPENER = new RegExp(
  '(?<!\\p{L})(?:(?:y|o) )?(?:' +
    'qu[eé](?= (?:sabor|tama[nñ]o|producto|plato|bebida|salsa|hora|d[ií]a|direcci[oó]n|barrio|m[eé]todo|medio|forma|cantidad|cambio|opci[oó]n|tipo|servicio|color|talla|m[aá]s|necesitas|quieres|deseas|prefieres|buscas|llevas|vas)\\b)|' +
    'cu[aá]l(?:es)?|qui[eé]n(?:es)?|' +
    'c[oó]mo(?= (?:prefieres|pagas|quieres|deseas|est[aá]s)\\b)|' +
    'cu[aá]ndo(?= (?:quieres|deseas|prefieres|puedes)\\b)|' +
    'd[oó]nde(?= (?:te|enviamos|entregamos|quedas|est[aá]s)\\b)|' +
    'cu[aá]nt[oa]s?|por qu[eé]|para qu[eé]|' +
    'deseas|quieres|necesitas|prefieres|confirmas|puedes|podr[ií]as|podrias|vas a|' +
    'te (?:gustar[ií]a|gustaria|parece|ayudo|sirve|puedo|interesa)|' +
    'me (?:regalas|das|confirmas|indicas|dices|compartes|env[ií]as|envias|puedes|permites)|' +
    'nos (?:regalas|das|confirmas|indicas|dices|compartes|env[ií]as|envias|puedes)|' +
    'algo m[aá]s|otra cosa|alguna (?:otra )?(?:cosa|duda)|puedo ayudarte|necesitas algo|te ayudo' +
    ')\\b',
  'giu',
);
const START_QUESTION_OPENER = new RegExp(
  '^(?:(?:y|o) )?(?:' +
    'qu[eé]|cu[aá]l(?:es)?|qui[eé]n(?:es)?|c[oó]mo|cu[aá]ndo|d[oó]nde|cu[aá]nt[oa]s?|por qu[eé]|para qu[eé]|' +
    'deseas|quieres|necesitas|prefieres|confirmas|puedes|podr[ií]as|podrias|vas a|' +
    'tienes (?:algun[oa]?s?|otr[oa]s?|dudas?|preguntas?|alergias?|preferencias?|direcci[oó]n|tel[eé]fono|correo|datos|nequi|daviplata|efectivo|cup[oó]n|c[oó]digo)|' +
    'te (?:gustar[ií]a|gustaria|parece|ayudo|sirve|puedo|interesa)|' +
    'me (?:regalas|das|confirmas|indicas|dices|compartes|env[ií]as|envias|puedes|permites)|' +
    'nos (?:regalas|das|confirmas|indicas|dices|compartes|env[ií]as|envias|puedes)|' +
    'algo m[aá]s|otra cosa|alguna (?:otra )?(?:cosa|duda)|est[aá](?: todo)? bien|todo bien|list[oa]|vale|de acuerdo|puedo ayudarte|necesitas algo|te ayudo' +
    ')(?!\\p{L})',
  'iu',
);
const UNMARKED_DATUM_QUESTION = new RegExp(`^(?:y )?(?:tus?|sus?|el|la)?\\s*${DATUM}[^?¿.!\\n]{0,20}\\?$`, 'iu');

/** Finds the start index of an unmarked trailing question within `chunk` (which ends with `?`). */
function unmarkedQuestionStart(chunk: string): number {
  // Check the rightmost clause after `,`, `;`, `:` first; fall back to the start of `chunk`.
  const sep = Math.max(chunk.lastIndexOf(','), chunk.lastIndexOf(';'), chunk.lastIndexOf(':'));
  const tailOffset = sep >= 0 ? sep + 1 : 0;
  const tail = chunk.slice(tailOffset);
  const trimmedOffset = tailOffset + tail.length - tail.trimStart().length;
  const trimmed = chunk.slice(trimmedOffset);
  if (START_QUESTION_OPENER.test(trimmed) || UNMARKED_DATUM_QUESTION.test(trimmed)) {
    // Even at clause start, if there is another mid-sentence opener later and an assertion before it,
    // prefer stripping only from the rightmost unambiguous opener unless the whole clause is short/interrogative.
    MID_QUESTION_OPENER.lastIndex = 0;
    const matches = [...trimmed.matchAll(MID_QUESTION_OPENER)];
    if (matches.length >= 2) {
      const last = matches[matches.length - 1];
      const beforeLast = plain(trimmed.slice(0, last.index));
      if (/\b(?:quedo|quedaron|confirmad[oa]|cread[oa]|registrad[oa]|recibimos|salio|entregad[oa]|pag[oa]|pagad[oa]|en cocina|en camino)\b/.test(beforeLast)) {
        return trimmedOffset + last.index;
      }
    }
    return trimmedOffset;
  }
  // No separator before the question: strip only from the RIGHTMOST unambiguous question opener.
  MID_QUESTION_OPENER.lastIndex = 0;
  let lastIndex = -1;
  for (const match of chunk.matchAll(MID_QUESTION_OPENER)) {
    lastIndex = match.index;
  }
  return lastIndex;
}

function splitUnmarkedQuestions(sentence: string): { kept: string; questions: string[] } {
  const questions: string[] = [];
  let kept = sentence
    .replace(IN_ENGLISH, (m) => {
      questions.push(m.trim());
      return ' ';
    })
    .replace(/¿[^?]*(?:\?|$)/g, (m) => {
      questions.push(m.trim());
      return ' ';
    });
  if (!kept.includes('?')) return { kept, questions };
  kept = kept.replace(/[^?¿.!\n]*\?/g, (chunk) => {
    const start = unmarkedQuestionStart(chunk);
    if (start < 0) return chunk;
    questions.push(chunk.slice(start).trim());
    return `${chunk.slice(0, start)} `;
  });
  return { kept, questions };
}

export const withoutQuestions = (sentence: string): string => splitUnmarkedQuestions(sentence).kept;

/** Only the question clauses of a sentence (with or without «¿»), for keeping questions in `left` without re-checking accepted statements. */
export const questionClauseOf = (sentence: string): string => splitUnmarkedQuestions(sentence).questions.join(' ');

function claimsIn(text: string): Claim[] {
  const lower = text.normalize('NFC').toLowerCase();
  const flat = plain(lower);
  const questions = flat.match(/[^.!?\n]*\?/g) ?? [];
  const soft =
    questions.some((question) => ASKS.test(question)) ||
    PERSON_FINISHES.test(flat) ||
    /\bfaltan?\b/.test(flat) ||
    requestsData(text);
  const asks = questions.some((question) => !COURTESY.test(question));
  return lower
    .split(/(?<=[.!?…])\s+|\n+/)
    .flatMap((sentence) =>
      // «Tu pedido quedó creado, ¿algo más?»: only the question is left out.
      claimsOf(withoutQuestions(sentence), { soft, asks }),
    );
}

/** Orders, bookings or quotations the text gives for done. */
export function claimedClosings(text: string): ClosingKind[] {
  return [...new Set(claimsIn(text).flatMap((claim) => claim.kind ?? []))];
}

/** Where the text gives the number of the record («ORD-1» is not «ORD-15»), or -1. */
export function numberAt(text: string, number: string): number {
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.search(new RegExp(`(?<![\\p{L}\\d])${escaped}(?![\\p{L}\\d]|-\\d)`, 'iu'));
}
export const names = (text: string, number: string): boolean => numberAt(text, number) >= 0;

const A_NUMBER = '(?<number>(?:[a-z]{1,5}-?)?\\d[\\w-]*)';
const ITS_NUMBER = '(?:#|n(?:umero|ro|o)?\\s?[.°º]?|codigo)';
/** A number said to be of an order, booking or quotation, or written like one. */
const NUMBERED: ReadonlyArray<readonly [kind: ClosingKind, pattern: RegExp]> = [
  ...SUBJECTS.filter(({ underway }) => underway).flatMap(({ kind, noun }) => [
    // «Tu número de orden es ORD-123»
    [kind, new RegExp(`\\b(?:numero|codigo)\\s+(?:de|del)\\s+(?:(?:tu|su|la|el)\\s+)?${noun}\\s*(?:es)?\\s*:?\\s*(?:el\\s+)?#?\\s*${A_NUMBER}`, 'u')] as const,
    // «Pedido #123», «orden número 45»
    [kind, new RegExp(`\\b${noun}\\s+${ITS_NUMBER}\\s*(?:es)?\\s*:?\\s*${A_NUMBER}`, 'u')] as const,
    // «Tu pedido ORD-9»
    [kind, new RegExp(`\\b${noun}\\s+(?<number>[a-z]{2,5}-?\\d[\\d-]*)(?![\\p{L}\\d])`, 'u')] as const,
  ]),
  // Alone it must be as long as a real one: «COT-100» may be the code of a product.
  ['order', /(?<![\p{L}\d-])(?<number>(?:ord|pos)-?\d[\d-]{3,})/u],
  ['booking', /(?<![\p{L}\d-])(?<number>bkg-?\d[\d-]{3,})/u],
  ['quotation', /(?<![\p{L}\d-])(?<number>cot-?\d[\d-]{3,})/u],
];
/** «No encuentro el pedido ORD-5» gives nothing for real. */
const NOT_FOUND =
  /\bno\s+(?:(?:me|se|te|lo|la|hay|he|hemos)\s+)*(?:encuentr|encontr|aparec|exist|veo|vemos|ubic|hall|tengo|tenemos|pud|pued|corresponde|registr)/;

/** Kinds the text gives a number for that is not of any record of the chat. */
function inventedNumbers(text: string, { known, heard = '' }: ClosingProof): ClosingKind[] {
  const real = [...known.map((record) => record.number), heard].map(plain).join('\n');
  return withoutQuestionsOf(plain(text))
    .filter((sentence) => !NOT_FOUND.test(sentence))
    .flatMap((sentence) =>
      NUMBERED.filter(([, pattern]) =>
        [...sentence.matchAll(new RegExp(pattern.source, 'gu'))].some((match) => {
          const number = (match.groups?.number ?? '').replace(/-+$/, '');
          return number !== '' && !names(real, number);
        }),
      ).map(([kind]) => kind),
    );
}

/** What the text gives for done and nothing proves, or with a number that does not exist. */
export function unprovenClosings(text: string, proof: ClosingProof): ClosingKind[] {
  const named = proof.known.filter((record) => names(text, record.number));
  const unproven = claimsIn(text).filter(({ kind, creation }) =>
    kind
      ? !proof.created.has(kind) && !named.some((record) => record.kind === kind && (record.live || !creation))
      : !proof.created.size && !named.some((record) => record.live),
  );
  return [...new Set([...unproven.map(({ kind }) => kind ?? 'order'), ...inventedNumbers(text, proof)])];
}

/** «¿Está bien?», «¿Listo?»: after «una persona te confirma» the customer has nothing left to give. */
const ASSENT =
  /^[^\p{L}]*(?:(?:te parece|esta|todo)(?: bien)?|vale|listo|ok|okay|de acuerdo|si|bueno|correcto)[^\p{L}]*$/u;
const TELL_ME_WHAT =
  /\b(?:(?:indica|confirma|cuenta|escribe)(?:me|nos)|dime|dinos) (?:que|si)\b(?! (?:mas )?(?:necesitas|tienes|algo))/;
/** «Tengo libre a las 4 o a las 5»: the customer chooses. */
const OFFERS = /\b(?:tengo|tenemos|hay|queda|quedan)\b[^.!?\n]*(?:\ba las? \d|\b\d{1,2}(?::\d\d)?\s*(?:am|pm|a\. ?m|p\. ?m))/;

/** «Libre a las 4 o a las 5»: there is something to choose. */
const TO_CHOOSE = /\b(?:libres?|disponibles?)\b|\bo (?:a )?(?:las? )?\d/;
/** Review r5 (M1): «tu cita queda el martes a las 3» tells it, it does not offer it. */
const TOLD_TIME =
  /\b(?:tu|su) (?:cita|reserva|reservacion|turno|mesa|cupo)\b|\bte esper(?:o|amos)\b|\bnos vemos\b|\bno hay (?:problema|lio)\b|^[^\p{L}]*(?:listo|perfecto|hecho|excelente)\b[^.!?\n]*\bqueda\b/u;

const offersTime = (flat: string): boolean =>
  flat
    .split(/(?<=[.!?…])\s+|\n+/)
    .some((sentence) => OFFERS.test(sentence) && (TO_CHOOSE.test(sentence) || !TOLD_TIME.test(sentence)));

/**
 * The text leaves the customer something to answer. `promised`: it also says
 * that a person finishes, so «¿está bien?» is not a question any more.
 */
export function asksCustomer(text: string, promised = false): boolean {
  const flat = plain(text);
  const questions = (flat.match(/[^.!?\n]*\?/g) ?? []).map((question) => question.slice(question.lastIndexOf('¿') + 1));
  if (questions.some((question) => !COURTESY.test(question) && !(promised && ASSENT.test(question)))) return true;
  return requestsData(text) || TELL_ME_WHAT.test(flat) || (!promised && offersTime(flat));
}

const PERSON =
  '(?:una persona|alguien|(?:un|una|el|la|nuestr[oa]s?) (?:asesor(?:a|es|as)?|companer[oa]s?|encargad[oa]|agente|vendedora?|humano)|(?:el|nuestro|todo el) equipo|la tienda)';
const OF_THE_SALE =
  '(?:tus?|sus?|(?:el|la) (?:pedido|orden|domicilio|reserva|cita|turno|cotizacion|solicitud|envio|disponibilidad|valor|precio|total|costo))';
const FINISH =
  '(?:(?:confirm|revis|valid|verific|complet|contact|llam|ayud|avis|termin|finaliz|gestion|coordin|comunic|tom|continu)(?:a|an|ara|aran|e|en|ar|ando)|(?:escrib|respond|atiend|atend)(?:e|en|a|an|era|eran|ira|iran|er|ir|iendo))';
const PROMISES: readonly RegExp[] = [
  // «Una persona te lo confirma», «Una persona va a confirmarte», «Un asesor revisa tu pedido»
  new RegExp(`\\b${PERSON}\\b[^.!?\\n]{0,80}?\\b(?:te|le|lo|la|se)\\s+(?:(?:lo|la|va a|estara)\\s+)*${FINISH}\\b`),
  new RegExp(`\\b${PERSON}\\b[^.!?\\n]{0,80}?\\b${FINISH}(?:te|le|lo|la|telo|tela)\\b`),
  new RegExp(`\\b${PERSON}\\b[^.!?\\n]{0,80}?\\b${FINISH}\\s+${OF_THE_SALE}\\b`),
  new RegExp(`\\b${PERSON}\\b[^.!?\\n]{0,80}?\\bse (?:pondra|pondran|pone|ponen) en contacto\\b`),
  // «Pronto te contactará un asesor»
  new RegExp(`\\b(?:te|le|lo|la)\\s+${FINISH}\\b(?:\\s+\\p{L}+){0,3}?\\s+${PERSON}\\b`, 'u'),
  // «Te paso con un asesor»
  new RegExp(
    `\\b(?:paso|pasare|pasamos|v(?:oy|amos) a pasar(?:te|lo|la)?|comunico|comunicare|comunicamos|transfiero|transferimos|conecto|remito|dejo|dejamos)\\b[^.!?\\n]{0,50}?\\b(?:con|a|al|en manos de)\\s+(?:${PERSON}|equipo|asesor)\\b`,
  ),
  // «Ese cambio lo hace una persona del equipo», «ya le paso tu mensaje»
  new RegExp(`\\bl[oa]s? (?:hace|maneja|gestiona|realiza|revisa|resuelve) ${PERSON}\\b`),
  /\b(?:le|les) (?:paso|pasamos|pasare|comparto|dejo) (?:tu|el|la) (?:mensaje|solicitud|caso|inquietud|pregunta|comentario)\b/,
  // «Te confirmaremos», «En un momento te confirmamos»
  /\bte (?:l[oa] )?(?:confirmaremos|contactaremos|escribiremos|llamaremos|confirmare|contactare)\b/,
  /\b(?:en (?:un momento|un rato|breve|unos minutos|minutos|seguida)|enseguida|pronto|mas tarde|ahora|ya mismo)\b[^.!?\n]*\bte (?:l[oa] )?(?:confirmamos|contactamos|escribimos|llamamos|confirmo)\b/,
  /\bte (?:l[oa] )?(?:confirmamos|contactamos|escribimos|llamamos|confirmo)\b[^.!?\n]*\b(?:en (?:un momento|un rato|breve|unos minutos|minutos|seguida)|enseguida|pronto|mas tarde|ya mismo|por este chat)\b/,
  // «Tu pedido será confirmado por una persona», «queda pendiente de confirmación»
  new RegExp(`\\b(?:confirmad|revisad|validad)[oa]s? por ${PERSON}\\b`),
  /\b(?:queda|quedo|dejo|dejamos)\b[^.!?\n]{0,40}?\bpendientes? (?:de|por) (?:confirm|revis|valid|aprob)/,
];
/** Only offered («si prefieres, una persona te ayuda»), denied or asked for. */
const NOT_PROMISED =
  /\b(?:si|en caso de(?: que)?|cuando (?:quieras|necesites|prefieras|pagues)|siempre que|puedo|podemos|podria|escribe(?:me|nos)? para que)\b[^,;]*$|\b(?:no|nunca)\s*$/;

/** «Un asesor puede ayudarte en la tienda»: possible, nobody said it will happen. */
const ONLY_POSSIBLE = /\bpued(?:e|en)\b/;
/** «Te atienden de lunes a viernes», «te ayuda con garantía»: how the store works. */
const ATTENDS = /\b(?:atiend|atend|ayud|respond)\p{L}*$/u;
const HOW_IT_WORKS =
  /\b(?:de (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo) a|todos los dias|de \d{1,2}(?::\d\d)?\s*(?:am|pm|a\. ?m\.?|p\. ?m\.?)? a|horarios?|24 horas|garantias?|siempre)\b/;
const SOON = /(?<!\bla )\bmanana\b|\b(?:hoy|pronto|enseguida|ahora|ya mismo|en (?:un|unos|breve))\b/;

/** The customer reads that a person of the store will finish or write to them. */
export function promisesPerson(text: string): boolean {
  return withoutQuestionsOf(plain(text)).some((sentence) =>
    PROMISES.some((pattern) => {
      for (const match of matchesOf(pattern, sentence)) {
        // «Si prefieres, una persona te ayuda»: the condition may come before the comma.
        const before = sentence.slice(0, match.index);
        if (ONLY_POSSIBLE.test(match[0])) continue;
        if (ATTENDS.test(match[0]) && HOW_IT_WORKS.test(sentence) && !SOON.test(sentence)) continue;
        const offered = /^[^\p{L}]*(?:si|en caso|cuando (?:quieras|necesites|prefieras|pagues))\b/u.test(before);
        if (!offered && !NOT_PROMISED.test(before)) return true;
      }
      return false;
    }),
  );
}

const withoutQuestionsOf = (flat: string): string[] =>
  flat.split(/(?<=[.!?…])\s+|\n+/).map((sentence) => withoutQuestions(sentence));

/** The sale of this customer, never the ones of the store («los pedidos salen a las 5»). */
const SALE =
  '(?:pedido|orden|compra|domicilio|encargo|entrega|envio|cita|reserva|reservacion|turno|mesa|cupo|cotizacion|presupuesto)(?!\\s+(?:de\\s+(?:informacion|ayuda|contacto)|minim[oa])\\b)';
const PLACE_IT =
  '(?:hacer|realizar|pedir|tomar|armar|crear|registrar|confirmar|completar|continuar|seguir|procesar|consultar|revisar|ver|rastrear|cambiar|modificar|cancelar|pagar|agendar|reservar|programar|separar|cotizar)(?:te|me|lo|la)?';
/** «Puedes hacer tu pedido», «te ayudo con tu cita», «esperamos tu pedido»: it has not been made. */
export const NOT_MADE_YET = new RegExp(
  `(?:\\b(?:pued\\p{L}*|podemos|podrias?|quier\\p{L}*|dese\\p{L}*|gustaria|para|listos? para|a)\\s+${PLACE_IT}(?:\\s+(?:con|en|de))?|` +
    '\\b(?:ayud\\p{L}*|esper(?:o|amos)|atent[oa]s?)(?:\\s+(?:con|en|a|de))?|' +
    '\\b(?:haz|haga|envia|escribe|cuenta|manda|indica|di|confirma)(?:me|nos|le)?)\\s+$',
  'u',
);
/** «Tu pedido queda confirmado cuando pagues»: the customer still has to do something. */
const AFTER_CUSTOMER =
  /^[^,;]*?\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|despues de|luego de|al|con)\b[^,;]*?\b(?:pag\p{L}*|comprobante|confirm\p{L}*|envies|escribas|quieras|(?:nos|me) digas)/u;
const NOT_DONE_AFTER = /^\s+(?:aun\s+|todavia\s+)?no\s+(?:ha|se|esta|fue|quedo|pud|exist|aparec|tiene)/;
const A_TIME = `(?:en\\s+(?:unos\\s+|aproximadamente\\s+)?\\d|a\\s+las?\\s+\\d|hoy|manana|pronto|enseguida|ya\\s+mismo|en\\s+(?:un|unos|breve))`;

/** «Eliges, pagas y tu pedido entra a cocina»: how buying works. */
export const HOW_TO_BUY = /\b(?:eliges|pagas|(?:pide|compra|ordena) en linea)\b/;

/** It only mentions the sale: also true right after a real one («gracias por tu compra»). */
const MENTIONS: readonly RegExp[] = [
  // «Gracias por tu pedido», «todo listo para tu cita»
  new RegExp(`\\b(?:tus?|sus?)\\s+(?:\\p{L}+\\s+)?${SALE}(?![\\p{L}])`, 'u'),
  new RegExp(`\\bgracias por (?:(?:la|el)\\s+${SALE}|(?:comprar|pedir|ordenar|reservar|agendar))\\b`),
  new RegExp(`\\b(?:el|la)\\s+${SALE}\\s+(?:ya\\s+)?(?:te\\s+)?(?:llega|sale|va en|es (?:el|hoy|manana|a las))\\b`),
  // «Lo recibirás en 40 minutos»
  /\b(?:l[oa]s?|te)\s+(?:recibiras|recibira|llegaran?|estara llegando)\b/,
  new RegExp(
    `\\b(?:l[oa]s?|te l[oa]s?)\\s+(?:recibes|recibe|llegan?|entregamos|entregaremos|enviamos|enviaremos|llevamos|llevaremos|despachamos|despacharemos|preparamos|tenemos listo)\\b[^,;]{0,30}?\\b${A_TIME}`,
  ),
  /\b(?:va|vamos|sale|salio) (?:ya )?(?:en camino|para alla|para tu (?:casa|direccion))\b/,
  // «Te esperamos el martes a las 3»: «hoy hasta las 8» is when the store opens.
  new RegExp(`\\b(?:te esperamos|nos vemos)\\b(?!.*\\b(?:de|desde|hasta)\\b.*\\d)[^,;]{0,30}?\\ba las? \\d`),
];
/** What only reads like a sale that was just closed. */
const SETTLED: readonly RegExp[] = [
  /\b(?:quedo|quedaron|quedaste|quedas|queda|quedan)\s+(?:(?:ya|todo|muy|bien)\s+)*(?:asi|list|separad|apartad|agendad|reservad|registrad|confirmad|anotad|apuntad|montad|programad|cread|en firme)/,
  /\btodo\s+(?:(?:ya|quedo|queda|esta|muy|bien)\s+)*(?:list|registrad|confirmad|anotad|agendad|separad|en orden)[oa]?\b(?!\s+para\s+(?:atender|ayudar|recibir|empezar|tomar))/,
  /(?<!\p{L})(?:registre|anote|apunte|aparte|separe|agende|reserve|programe|monte|confirme|cree|(?:he|hemos) (?:registrado|anotado|apartado|separado|agendado|reservado|creado)|registramos|anotamos|apartamos|separamos)\s+(?:ya\s+)?(?:todo|tus productos|lo que pediste)(?!\p{L})/u,
  /^[^\p{L}]*(?:(?:resumen|detalle) (?:de|del) )?(?:tu |el |la )?(?:pedido|orden|compra|cita|reserva)\s*:/u,
];
const TOTAL = /\b(?:total|valor a pagar)\b[^.!?\n]{0,25}?\d/;
/** Review r25 (m2) · «Total con domicilio: $34.000», «en total serían $34.000»: what it would cost, nothing closed. */
const WOULD_COST = /\b(?:serian?|quedarian?)\b/;
const WITH_DELIVERY = '(?:con|incluyendo|incluido) (?:el )?(?:domicilio|envio)(?: incluido)?';
const ONLY_A_TOTAL = new RegExp(`^[^\\p{L}\\d]*(?:(?:el )?total ${WITH_DELIVERY}|${WITH_DELIVERY},? (?:el )?total)(?: (?:es|queda en))?(?: de)?[^\\p{L}\\d]*[\\d.,]+(?: pesos)?[^\\p{L}\\d]*$`, 'u');
const BALANCE = /\b(?:saldo|deuda|deb(?:es|e)|cartera|credito|abono|factura)\b/;
const UNDONE = /\b(?:cancel|anul|devol|devuelt|reembols)/;
/** «Nombre: \nDirección:»: a form for the customer to fill in. */
const BLANK_FIELD = new RegExp(`\\b${DATUM}\\b[^:\\n]{0,40}:[\\s*_]*(?:\\n|$)`);

/**
 * Review r4 (M1) · When the flow must close the sale and nothing was created,
 * a text that talks about the purchase or the appointment of the customer and
 * leaves them nothing to answer reads as a closed one, whatever its words.
 * Prices, opening hours and how to order do not count. Null: it may be sent.
 */
export function readsAsClosed(text: string): ClosingKind | null {
  if (!text || asksCustomer(text) || promisesPerson(text)) return null;
  const flat = plain(text);
  if (BLANK_FIELD.test(flat)) return null;
  const closed = withoutQuestionsOf(flat).some((sentence) => {
    if (NOT_FOUND.test(sentence) || UNDONE.test(sentence)) return false;
    const holds = (pattern: RegExp, mention: boolean) =>
      [...matchesOf(pattern, sentence)].some((match) => {
        const before = sentence.slice(0, match.index);
        const after = sentence.slice(match.index + match[0].length);
        const clause = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf(':')) + 1);
        if (DEPENDS.test(clause) || HOW_TO_BUY.test(before) || DENIED.test(before) || AFTER_CUSTOMER.test(after)) return false;
        if (!mention) return true;
        return !NOT_MADE_YET.test(before) && !OTHER_BEFORE.test(before) && !NOT_DONE_AFTER.test(after) && !ONLY_COST.test(after) && !HOW_TO_ORDER.test(after);
      });
    if (!BALANCE.test(sentence) && !WOULD_COST.test(sentence) && !ONLY_A_TOTAL.test(sentence) && holds(TOTAL, false)) return true;
    return SETTLED.some((pattern) => holds(pattern, false)) || MENTIONS.some((pattern) => holds(pattern, true));
  });
  if (!closed) return null;
  if (/\b(?:cita|reserva|reservacion|turno|mesa|cupo)\b/.test(flat)) return 'booking';
  return /\b(?:cotizacion|presupuesto)\b/.test(flat) && !/\b(?:pedido|orden|compra)\b/.test(flat) ? 'quotation' : 'order';
}

/** «Tu domicilio cuesta $5.000», «tu pedido va en $42.000»: a price, not a closing. */
const ONLY_COST =
  /^\s+(?:(?:a|hasta|para|en)\s+[^,;.]{1,40}?\s+)?(?:(?:cuesta|vale|tiene (?:un )?(?:costo|valor)|seria|saldria)\b|va en \$?\s?\d[\d.,]*(?!\d| min| hora))/;
/** «Tu pedido lo puedes hacer en https://…» */
const HOW_TO_ORDER = /^\s+(?:tambien\s+)?(?:l[oa]\s+)?(?:pued\p{L}*|podrias?)\s+(?:hacer|realizar|pedir|armar|crear|completar)(?:l[oa])?\b/u;

/** The text gives the number of one that exists. */
export function namesKnown(text: string, known: readonly KnownRecord[]): boolean {
  return known.some((record) => names(text, record.number));
}

/** Review r18 (M1): asking for what is missing is never a reason to pass the chat. */
const ONLY_LACKS_DATA = 'Si solo faltan datos para crearla, no pases el chat: pídelos todos en un solo mensaje. ';

/** Told to the AI, once, when its text reads as a closing and nothing was created. */
export function nothingClosedNote(canClose: boolean, canHandOff: boolean): string {
  return (
    'Tu mensaje NO se envió: el cliente entendería que su compra o su cita ya quedó, y en este chat no se creó nada. ' +
    (canClose ? `Si ya dio sus datos, créala ahora con la herramienta. ${OWNER_ASKS_FIRST} ` : '') +
    ONLY_LACKS_DATA +
    (canHandOff
      ? `Si ${canClose ? 'no la puedes crear' : 'ya dio sus datos'}, pasa el chat a una persona con la herramienta. `
      : 'Si no la puedes crear, di que una persona de la tienda lo confirma. ') +
    'Si falta algo o solo le estás informando, termina con la pregunta que el cliente debe responder. ' +
    'Si hablas de una que ya existía, escribe su número exacto.'
  );
}

/** DINERO · Told to the AI, once, when it gives for received a payment that is not saved. */
export function paymentNotSavedNote(canHandOff: boolean): string {
  return (
    'Tu mensaje NO se envió: le dice al cliente que ya pagó o que no debe nada, y el sistema no tiene ese pago registrado. ' +
    'Un comprobante o un «ya transferí» no prueban que el dinero llegó. No digas que se recibió ni que quedó pago: agradece el comprobante y di que una persona de la tienda lo revisa y le confirma' +
    (canHandOff ? '; si no falta nada más, pasa el chat a una persona con la herramienta. ' : '. ') +
    'Si todavía faltan datos del pedido, pídelos.'
  );
}

/** DINERO · Told to the AI, once, when it gives for done, or promises, a refund, a discount or an exchange that nobody made. */
export function refundNotMadeNote(canHandOff: boolean): string {
  return (
    'Tu mensaje NO se envió: le dice al cliente que ya se le devolvió el dinero, se le aplicó un descuento o se le cambió el producto, o se lo promete, y el sistema no lo tiene registrado. ' +
    'No lo des por hecho ni lo prometas: di que una persona de la tienda revisa su caso y le confirma' +
    (canHandOff ? ', y pasa el chat a una persona con la herramienta. ' : '. ') +
    'Si el cliente apenas está comprando, sigue con los precios del catálogo, sin ofrecer rebajas ni regalos. '
  );
}

/** DINERO · Review r24 (m1): told to the AI, once, when it offers a product at another price. */
export function wrongPriceNote(): string {
  return (
    'Tu mensaje NO se envió: le da al cliente un precio que no es el del catálogo, y el pedido se crea con el del catálogo. ' +
    'Busca el producto con la herramienta del catálogo y escribe ese precio, sin rebajas; si son varios, suma esos precios. '
  );
}

/** Told to the AI, once, when its text gives for done a change that no tool made. */
export function nothingChangedNote(records: readonly TextedRecord[], canHandOff: boolean): string {
  return (
    'Tu mensaje NO se envió: da por hecho algo que ninguna herramienta hizo en este turno, o no coincide con lo que está guardado. ' +
    (records.length ? `Lo guardado es: ${records.map((record) => record.text).join('; ')}. ` : '') +
    'Si el cliente quiere algo nuevo y todavía le faltan datos, no es un cambio ni hay que pasar el chat: pide en un solo mensaje lo que falta, sin dar nada por hecho. ' +
    'Si el cliente pide un cambio, una cancelación, algo más u otro pedido, hazlo con la herramienta que corresponda; si no la tienes, ' +
    (canHandOff ? 'pasa el chat a una persona con la herramienta. ' : 'di que una persona de la tienda lo confirma. ') +
    'Si solo pregunta por lo que ya existe, responde con su número y los datos exactos.'
  );
}

const KIND_TEXT: Readonly<Record<ClosingKind, { noun: string; article: string; created: string }>> = {
  order: { noun: 'pedido', article: 'el pedido', created: 'creado' },
  booking: { noun: 'reserva', article: 'la reserva', created: 'creada' },
  quotation: { noun: 'cotización', article: 'la cotización', created: 'creada' },
};

const MAX_QUOTE = 300;
/** Review r20 (M1) · The exact words that were stopped: without them the AI does not know what to change. */
export function stoppedQuote(said?: string): string {
  const quote = said?.replace(/\s+/g, ' ').trim();
  return quote ? `La frase que lo frenó es: «${quote.length > MAX_QUOTE ? `${quote.slice(0, MAX_QUOTE)}…` : quote}». Cámbiala o quítala. ` : '';
}

/** Told to the AI, once, when its text confirms something that does not exist. `said`: the sentence that does. */
export function falseClaimNote(kinds: readonly ClosingKind[], canClose: boolean, canHandOff = false, said?: string): string {
  const what = kinds.map((kind) => KIND_TEXT[kind].article).join(' ni ');
  return (
    `Tu mensaje NO se envió: da por hecho ${what} o escribe un número que no existe, y ninguna herramienta lo respalda en esta conversación. ` +
    stoppedQuote(said) +
    (canClose
      ? `Si ya tienes los datos, créalo ahora con la herramienta. ${OWNER_ASKS_FIRST} Si no, escribe otra respuesta sin decir que quedó creado o confirmado. `
      : 'Escribe otra respuesta sin decir que quedó creado o confirmado. ') +
    'Si hablas de uno que ya existía, escribe su número exacto. ' +
    ONLY_LACKS_DATA +
    (canHandOff
      ? 'Si no lo puedes crear, pasa el chat a una persona con la herramienta.'
      : 'Si no lo puedes crear, di que una persona de la tienda lo confirma.')
  );
}

/** The only thing the customer reads when a person has to finish. */
export function personConfirmsText(kind: ClosingKind | null): string {
  return kind
    ? `¡Gracias! Ya tenemos tus datos. Una persona de la tienda revisa ${KIND_TEXT[kind].article} y te confirma por este chat.`
    : '¡Gracias! Una persona de la tienda revisa tu solicitud y te confirma por este chat.';
}

const money = (value: unknown): string => `$${Math.round(Number(value) || 0).toLocaleString('es-CO')}`;

interface ReceiptLine {
  name?: unknown;
  quantity?: unknown;
  total?: unknown;
  notes?: unknown;
}

/** Confirmation written by the system when the AI created it and said nothing. */
export function receiptText(receipt: Record<string, unknown>): string {
  const kind = (['order', 'booking', 'quotation'] as const).find((k) => k === receipt.kind) ?? 'order';
  const { noun, created } = KIND_TEXT[kind];
  if (receipt.already_created) {
    return `Tu ${noun}${receipt.number ? ` ${String(receipt.number)}` : ''} ya estaba ${created}.${receipt.total === undefined ? '' : ` Total: ${money(receipt.total)}`}`;
  }
  const number = receipt.number ? ` ${String(receipt.number)}` : '';
  const when = [receipt.date, receipt.start_time].filter(Boolean).join(' ');
  if (receipt.cancelled) return `Tu ${noun}${number} quedó cancelad${created.slice(-1)}.`;
  if (receipt.moved) return `Tu ${noun}${number} quedó para el ${when}.`;
  const lines = Array.isArray(receipt.lines) ? (receipt.lines as ReceiptLine[]) : [];
  const detail = lines.map(
    (line) => `• ${Number(line.quantity) || 1} x ${String(line.name ?? '')}${line.notes ? ` (${String(line.notes)})` : ''}`,
  );
  return [
    `Tu ${noun}${number} quedó ${created}.`,
    ...detail,
    ...(when ? [when] : []),
    ...(receipt.total !== undefined ? [`Total: ${money(receipt.total)}`] : []),
    ...(receipt.delivery_type === 'home_delivery' ? ['El costo del envío no está incluido.'] : []),
  ].join('\n');
}

/** The total of the sale: stops at sentence boundaries without breaking `$50.000`. */
const SAID_TOTAL = /\b(?:total|(?:valor|monto) a pagar|a pagar|pagas|pagarias|quedo en|por un valor de)\b(?:[^.!?\n]|\.(?=\d)){0,60}/g;
/** «Total del domicilio: $5.000» is only the shipping fee, not the total of the order. */
const SHIPPING_ONLY_LABEL = /^(?:total|(?:valor|monto) a pagar|a pagar|pagas|pagarias|quedo en|por un valor de) (?:de|del) (?:el |la )?(?:domicilio|envio|flete|entrega)\b/;

/**
 * Review r5 (m1) & r21 (M3) · DINERO: the AI writes a total that is not the one saved, so
 * the customer would read another price. «Con domicilio incluido» or «Entrega en…» never exempts a wrong total.
 */
export function wrongTotal(text: string, receipt: Record<string, unknown> | null): boolean {
  if (!receipt || receipt.total === undefined || receipt.total === null) return false;
  const saved = Math.round(Number(receipt.total) || 0);
  return [...plain(text).matchAll(SAID_TOTAL)].some(([said]) => {
    if (SHIPPING_ONLY_LABEL.test(said)) return false;
    const amounts = [...said.matchAll(/(\$\s?|cop\s*\$?\s*)?(\d{1,3}(?:[.,']\d{3})+|\d+)(?:[.,]\d{1,2}(?!\d))?(\s*mil\b)?(\s*(?:pesos|cop)\b)?/g)]
      // «Total de 2 productos»: a count is not money, but explicit 0 or COP/$/pesos/4+ digits is.
      .filter(([, sign, digits, thousands, currency]) => sign || thousands || currency || digits === '0' || digits.length >= 4)
      .map(([, , digits, thousands]) => Number(digits.replace(/\D/g, '')) * (thousands ? 1000 : 1));
    return amounts.length > 0 && !amounts.some((amount) => Math.abs(amount - saved) <= 1);
  });
}

const STATE_TEXT: Readonly<Record<string, string>> = {
  created: 'creado',
  pending_payment: 'pendiente de pago',
  processing: 'en preparación',
  pending_delivery: 'pendiente de entrega',
  shipped: 'en camino',
  delivered: 'entregado',
  finished: 'finalizado',
  refunded: 'reembolsado',
  cancelled: 'cancelado',
  pending: 'pendiente',
  confirmed: 'confirmado',
  in_progress: 'en curso',
  completed: 'completado',
  no_show: 'el cliente no asistió',
};

/** One record that a query returned, for the AI and for the team. */
export function readText({ kind, number, saved }: KnownRecord): string {
  const { noun } = KIND_TEXT[kind];
  const when = kind === 'booking' ? [saved?.date, saved?.start_time].filter(Boolean).join(' ') : '';
  const state = STATE_TEXT[saved?.state ?? ''];
  return [
    `${noun[0].toUpperCase()}${noun.slice(1)} ${number}`,
    ...(state ? [`estado: ${state}`] : []),
    ...(when ? [when] : []),
    ...(saved?.total !== undefined ? [`total ${money(saved.total)}`] : []),
    ...(saved?.pending ? [`por pagar ${money(saved.pending)}`] : kind === 'order' && saved?.pending === 0 ? ['pagado'] : []),
  ].join(', ');
}

const ARG_LABEL: ReadonlyArray<readonly [key: string, label: string]> = [
  ['contact_name', 'Nombre'],
  ['contact_phone', 'Teléfono'],
  ['delivery_type', 'Entrega'],
  ['delivery_address', 'Dirección'],
  ['payment_method', 'Medio de pago'],
  ['date', 'Fecha'],
  ['start_time', 'Hora'],
  ['notes', 'Nota'],
];

/**
 * Note for the person who receives the chat when it could not be created: why,
 * and everything the customer already gave. `names`: products by id.
 */
export function failedClosingSummary(
  kind: ClosingKind,
  args: Readonly<Record<string, unknown>>,
  error: string,
  names: ReadonlyMap<number, string>,
): string {
  const nameOf = (id: unknown) => names.get(Number(id)) ?? `Producto #${String(id)}`;
  const items = Array.isArray(args.items)
    ? (args.items as Array<Record<string, unknown>>)
    : args.product_id
      ? [args]
      : [];
  const lines = items.map(
    (item) =>
      `• ${Number(item.quantity) || 1} x ${nameOf(item.product_id)}` +
      `${item !== args && item.notes ? ` (${String(item.notes)})` : ''}`,
  );
  const data = ARG_LABEL.filter(([key]) => args[key] !== undefined && args[key] !== '').map(([key, label]) => {
    const value = args[key];
    if (key !== 'delivery_type') return `${label}: ${String(value)}`;
    return `${label}: ${value === 'home_delivery' ? 'Domicilio' : 'Recoge en la tienda'}`;
  });
  return [
    `La IA no pudo crear ${KIND_TEXT[kind].article}: ${error}`,
    ...(lines.length ? ['Lo que pidió:', ...lines] : []),
    ...data,
  ].join('\n');
}

/** Review r19 (M1) · Note when the AI could not answer and the customer had not given their data yet: there was nothing to create. */
export function noDataSummary(asked: string): string {
  return ['La IA no pudo responder y el cliente todavía no ha dado sus datos. Respóndele tú.', ...(asked ? [`El cliente escribió: «${asked.slice(0, 500)}»`] : [])].join('\n');
}

/** Note for the team when the AI told the customer that a person follows. */
export function promisedSummary(text: string): string {
  return [
    'La IA respondió que una persona confirma y no creó nada. Revisa la conversación y respóndele al cliente.',
    `Mensaje de la IA: «${text}»`,
  ].join('\n');
}

/**
 * Note when the customer asked for something about what already exists and no
 * tool did it. `read`: what a query of the turn returned. `onlyAsked`: they
 * wanted no change, only to know how it goes.
 */
export function notDoneSummary(asked: string, records: readonly TextedRecord[], read: readonly TextedRecord[] = [], onlyAsked = false): string {
  const list = (title: string, rows: readonly TextedRecord[]) => (rows.length ? [title, ...rows.map((row) => `• ${row.text}`)] : []);
  return [
    onlyAsked
      ? 'El cliente preguntó por algo que ya existe y la IA no respondió con los datos guardados. Respóndele tú.'
      : 'La IA no hizo lo que pidió el cliente: nada cambió. Revisa si es un cambio o algo aparte y respóndele.',
    ...(asked ? [`El cliente escribió: «${asked.slice(0, 500)}»`] : []),
    ...list('Ya creado en este chat:', records),
    ...list('Lo que el cliente ya tiene en la tienda:', read),
  ].join('\n');
}

/** Review r6 (m5): the notice did not leave, so the person must write first. */
export const NOT_TOLD_NOTE = 'El aviso al cliente no se pudo enviar: todavía no sabe que una persona le va a responder. Escríbele tú.';

const CLOSE_ONE_MESSAGE =
  'Lee toda la conversación antes de responder y no vuelvas a pedir un dato que el cliente ya dio. Si faltan datos, pídelos todos juntos en un solo mensaje, nunca uno por uno.';
const CLOSE_TRUTH =
  'Solo di que algo quedó creado, registrado o confirmado si la herramienta respondió "done", y confirma con el número, los productos y el total que devolvió. Si hablas de un pedido, reserva o cotización que ya existía, escribe siempre su número exacto. Si la herramienta falla o no la tienes, di que una persona de la tienda lo confirma y pasa el chat.';

/** A booking can be moved only with its own tool; another one would charge twice. */
const CLOSE_MOVE =
  'Si después de creada la reserva el cliente cambia el día, la hora o el servicio, o la cancela, no crees otra: si tienes la herramienta de reprogramar o cancelar, úsala con la reserva que ya existe; si no, pasa el chat a una persona y dile que una persona le confirma el cambio.';

/** Nothing the AI has can edit what it created. */
const CLOSE_CHANGE =
  'Si después de creado el cliente cambia una cantidad, agrega, quita o cambia un producto, o corrige sus datos, no crees otro: pasa el chat a una persona y dile que una persona le confirma el cambio.';

/** Review r14 (M1): the owner may ask for the «sí» of the customer first. */
const OWNER_ASKS_FIRST =
  'Si las reglas del dueño piden que el cliente confirme antes, muéstrale el resumen, pregúntale si confirma y espera su «sí»: no lo crees antes.';

const CLOSE_TEXT: Readonly<Record<WorkflowAgentClose, string>> = {
  order:
    'Cierre: cuando el cliente ya dijo qué quiere y dio los datos que piden las reglas, crea el pedido con la herramienta en ese mismo turno, sin más preguntas, y confírmaselo. Escribe en notes de cada producto todo lo que pidió para él, también las adiciones.',
  booking:
    'Cierre: cuando el cliente ya dijo el servicio, la fecha y la hora, crea la reserva con la herramienta en ese mismo turno, sin más preguntas, y confírmasela.',
  quotation:
    'Cierre: cuando el cliente ya dijo qué quiere cotizar, crea la cotización con la herramienta en ese mismo turno, sin más preguntas, y dile el total.',
  handoff:
    'Cierre: tú no creas pedidos, reservas ni cotizaciones. Cuando tengas los datos que piden las reglas, pasa el chat a una persona con la herramienta. En summary escribe un dato por línea: nombre, teléfono, lo que pidió con cantidades y precios, dirección, medio de pago, envío y lo que falte. En customer_message dile al cliente que una persona le confirma.',
};

/** What the AI is told about closing (`on_close` absent = only the truth rule). */
export function closingInstructions(close: WorkflowAgentClose | undefined): string[] {
  if (!close) return [CLOSE_TRUTH];
  const edits = close === 'booking' ? [CLOSE_MOVE] : close === 'handoff' ? [] : [CLOSE_CHANGE];
  return [CLOSE_ONE_MESSAGE, CLOSE_TEXT[close], ...(close === 'handoff' ? [] : [OWNER_ASKS_FIRST]), ...edits, CLOSE_TRUTH];
}

/** What exists, in words. */
type TextedRecord = Pick<ChatRecord, 'text'>;

/** An order, booking or quotation already made in this chat. */
export interface ChatRecord {
  /** Of a booking: what moves or cancels it asks for it. */
  id?: number;
  kind: ClosingKind;
  number: string;
  text: string;
  created_at: Date;
  live?: boolean;
  saved?: SavedRecord;
}

export function recordsInstructions(records: readonly ChatRecord[]): string[] {
  if (!records.length) return [];
  return [
    '',
    'YA CREADO EN ESTE CHAT (no lo crees otra vez; solo crea otro si el cliente dice que es uno aparte):',
    ...records.map((record) => `- ${record.text}${record.id ? ` (booking_id ${record.id})` : ''}`),
    ...(records.some((record) => record.kind !== 'booking') ? [CLOSE_CHANGE] : []),
    ...(records.some((record) => record.kind === 'booking') ? [CLOSE_MOVE] : []),
    // Review r18 (M1): the customer who comes back is taken a new order like anyone else.
    'Si el cliente pide productos o una cita y no habla de lo que ya existe, es algo nuevo: reúne sus datos como con cualquier cliente.',
  ];
}

const MAX_TEMPLATE_TEXT = 900;

/** The approved templates the AI may answer with and how to fill each one. */
export function templatesInstructions(templates: readonly AgentTemplate[], windowOpen: boolean): string[] {
  if (!templates.length) return [];
  return [
    '',
    'PLANTILLAS APROBADAS (para la herramienta whatsapp__reply_template):',
    windowOpen
      ? 'Las reglas del dueño dicen cuándo usar cada una. Si una plantilla dice lo que ibas a escribir, úsala en vez de texto.'
      : 'Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp solo deja responder con una de estas plantillas.',
    ...templates.map((template) => {
      const fields = template.fields.map(
        (field) =>
          `  ${field.key} = ${field.label}: ` +
          (field.value
            ? `ya la tenemos («${field.value}»); envíala solo para cambiarla`
            : `escríbela tú${field.example ? ` (ejemplo: ${field.example})` : ''}`),
      );
      return [
        `- template: ${template.name} · language: ${template.language}`,
        `  Texto: «${templateText(template.design).slice(0, MAX_TEMPLATE_TEXT)}»`,
        ...(fields.length ? ['  Variables:', ...fields.map((f) => `  ${f}`)] : ['  Sin variables.']),
      ].join('\n');
    }),
  ];
}
