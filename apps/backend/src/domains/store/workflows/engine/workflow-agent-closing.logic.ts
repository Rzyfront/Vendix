import { WorkflowAgentClose } from '@common/workflows/contract';
import { AgentTemplate, templateText } from './workflow-agent-templates.service';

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
}

/** What lets the AI talk about something as done. */
export interface ClosingProof {
  /** Created (or changed) in this turn. */
  created: ReadonlySet<ClosingKind>;
  /** Already existed: each one only proves a text that gives its number. */
  known: readonly KnownRecord[];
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
        out.push({ kind, number, live: list !== 'past' && !ENDED.includes(String(row?.state ?? row?.status ?? '')) });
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
const DONE = 'cread|registrad|confirmad|generad|agendad|realizad|ingresad|procesad|programad|aceptad|aprobad|hech';
const SUBJECTS: readonly ClaimSubject[] = [
  {
    kind: 'order',
    noun: '(?:pedido|orden|compra|domicilio|encargo)',
    done: `(?:${DONE}|reservad|montad|enviad|pasad|despachad|${SOFT_DONE})[oa]s?`,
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
const PRESENT = '(?:queda|esta|sigue|se encuentra|va|ya)';
const FILL = '(?:\\s+(?:ya|todo|muy|bien|casi|siendo|oficialmente|correctamente|exitosamente|debidamente))*';
const UNDERWAY =
  '(?:en preparacion|en proceso(?! de)|en cocina|en camino|en marcha|list[oa](?! para (?:confirmar|crear|registrar|enviar|procesar|que)\\b))';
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
const I_SENT = '(?:envié|mandé|pasé|enviamos|(?:he|hemos) (?:enviado|mandado|pasado))';

/** Something else the sentence says is done: the invoice, the payment… */
const OTHER =
  '(?:factura|pago|abono|anticipo|transferencia|comprobante|recibo|direccion|telefono|nombre|datos|cuenta|saldo|mensaje)';
const OTHER_BETWEEN = new RegExp(`(?:,|\\by\\b)\\s*(?:tu|su|el|la|los|las|tus|sus)\\s+${OTHER}\\b[^,]*$`);
const OTHER_BEFORE = new RegExp(`\\b${OTHER}\\s+(?:de|del|por)\\s+(?:(?:tu|su|el|la)\\s+)?$`);

/** The verb does not happen: denied, in the future, or «para que quede…». */
const DENIED =
  /\b(?:(?:no|nunca|tampoco)(?:\s+\p{L}+){0,2}|sera|seria|estara|estaria|quedara|quedaria|este|quede|sea|ser|estar|quedar)\s*$/u;
const DEPENDS =
  /\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|antes de que|despues de que|luego de que|mientras|siempre que|para (?:que|confirmar|crear|registrar|generar|agendar|reservar|programar|dejar|tener|poder|completar|enviar|procesar|hacer|terminar|finalizar|continuar)(?:l[oa]|te|le)?)\b/;
const DEPENDS_AFTER =
  /^[^,;]*?\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|al (?:confirmar|pagar|recibir)\p{L}*|(?:despues|luego) de(?! las?\b| el\b)|con el pago)\b/u;

const ASKS = /\b(?:confirm|correct|esta bien|asi\b|direccion|telefono|nombre|pago|entrega|recog)/;
const PERSON_FINISHES =
  /\b(?:persona|asesora?|equipo|alguien|encargad[oa])\b[^.!?\n]*\b(?:confirm|revis|valid|complet|contact|escrib)/;

/** Lower case without accents, same length; «sí» is not the «si» of a condition. */
const plain = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/(^|[^\p{L}])sí(?!\p{L})/gu, '$1ya')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** Each match, also the ones that start inside the previous one. */
function* matchesOf(pattern: RegExp, text: string): Generator<RegExpExecArray> {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(text); match; match = re.exec(text)) {
    yield match;
    re.lastIndex = match.index + 1;
  }
}

/** Does the verb at `verb` (up to `end`) say it happened? `now`: it is in the present. */
function happens(flat: string, verb: number, end: number, now: boolean): boolean {
  const before = flat.slice(0, verb);
  if (DENIED.test(before)) return false;
  // «Cuando pagues, tu pedido queda confirmado»: in the present, the whole sentence counts.
  const clause = now ? before : before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';')) + 1);
  return !DEPENDS.test(clause) && !(now && DEPENDS_AFTER.test(flat.slice(end)));
}

/** What one sentence (already without its questions) gives for done. */
function claimsOf(sentence: string, soft: boolean): Claim[] {
  const flat = plain(sentence);
  const claims: Claim[] = [];
  const isSoft = (verb: string) => soft && new RegExp(`(?:${SOFT_DONE})[oa]s?$`).test(verb);

  for (const { kind, noun, done, underway } of SUBJECTS) {
    const state = underway ? `|(?<state>(?:(?:${PAST}|${PRESENT})${FILL}\\s+)?${UNDERWAY})` : '';
    // «Tu pedido para Ana quedó confirmado»
    const nounFirst = new RegExp(
      `\\b${noun}\\b(?<gap>.{0,80}?)(?<![\\p{L}])(?:(?<past>${PAST}${FILL}\\s+${done})|(?<present>${PRESENT}${FILL}\\s+${done})${state})(?![\\p{L}])`,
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
      `^[^\\p{L}]*(?:(?:listo|perfecto)[^\\p{L}]+)?(?:tu |su )?(?:nuev[oa] )?${noun}(?:\\s+[#\\w-]*\\d[\\w-]*)?\\s+${done}(?![\\p{L}])`,
    ];
    if (underway || kind === 'quotation') {
      for (const pattern of short) {
        const match = new RegExp(pattern, 'u').exec(flat);
        if (match && !isSoft(match[0]) && happens(flat, match.index, match.index + match[0].length, false)) {
          claims.push({ kind, creation: true });
        }
      }
    }
    // In the first person the accents count, so it reads the sentence as written.
    const mine: Array<[verbs: string, after: string, now: boolean]> = [
      [I_DID, '', false],
      [WE_DO, '', true],
      [I_SENT, '\\s+a\\s+(?:la\\s+)?cocina', false],
      ...(soft ? [] : [[I_TOOK, '', false] as [string, string, boolean]]),
    ];
    for (const [verbs, after, now] of mine) {
      const pattern = new RegExp(
        `(?<![\\p{L}])${verbs}(?:\\s+(?:ya|correctamente|exitosamente|con éxito))?\\s+${YOURS}${noun}(?![\\p{L}])${after}`,
        'u',
      );
      for (const match of matchesOf(pattern, sentence)) {
        if (happens(flat, match.index, match.index + match[0].length, now)) claims.push({ kind, creation: true });
      }
    }
  }
  if (claims.length) return claims;

  // «Tu pedido llega en 40 minutos»
  const arrives = /\b(?:tu|su) (?:pedido|orden|domicilio)\b[^,;]{0,40}?\b(?:llega (?:en|a las|hoy)|sale para|sale en \d+ min)/.exec(flat);
  if (!soft && arrives && happens(flat, arrives.index, arrives.index + arrives[0].length, true)) {
    return [{ kind: 'order', creation: false }];
  }
  // «Te agendé para mañana», «Quedaste agendada para hoy»
  const booked =
    /(?<!\p{L})te (?:(?:he|hemos) (?:agendado|reservado|programado)|agendé|reservé|programé)(?!\p{L})/u.exec(sentence) ??
    /\b(?:quedas|quedaste|estas)\s+(?:ya\s+)?(?:agendad|reservad|programad)[oa]\b/.exec(flat);
  if (booked && happens(flat, booked.index, booked.index + booked[0].length, false)) {
    return [{ kind: 'booking', creation: true }];
  }
  // «Listo Ana, queda confirmado»
  const bare =
    flat.split(/[,;:.!…]/).some((clause) => BARE.test(clause.replace(/[^\p{L}\d\s]/gu, ' ').trim())) ||
    /(?<!\p{L})ya (?:te )?l[oa]s? (?:creé|confirmé|agendé|reservé|monté)(?!\p{L})/u.test(sentence);
  return bare && !new RegExp(`\\b${OTHER}\\b`).test(flat) ? [{ kind: null, creation: true }] : [];
}

const BARE =
  /^(?:(?:ya|todo|listo|lista|perfecto|excelente)\s+)*(?:(?:queda|quedo|esta|fue)\s+(?:todo\s+|ya\s+)?)?(?:confirmad|agendad|registrad|cread|reservad)[oa]s?(?:\s+(?:con exito|correctamente|exitosamente|para\s.*))?$/;

function claimsIn(text: string): Claim[] {
  const lower = text.normalize('NFC').toLowerCase();
  const flat = plain(lower);
  const asks = (flat.match(/[^.!?\n]*\?/g) ?? []).some((question) => ASKS.test(question));
  const soft = asks || PERSON_FINISHES.test(flat) || /\bfaltan?\b/.test(flat);
  return lower
    .split(/(?<=[.!?…])\s+|\n+/)
    .flatMap((sentence) =>
      // «Tu pedido quedó creado, ¿algo más?»: only the question is left out.
      claimsOf(sentence.replace(/¿[^?]*(?:\?|$)/g, ' ').replace(/[^,;]*\?/g, ' '), soft),
    );
}

/** Orders, bookings or quotations the text gives for done. */
export function claimedClosings(text: string): ClosingKind[] {
  return [...new Set(claimsIn(text).flatMap((claim) => claim.kind ?? []))];
}

/** The text gives the number of the record («ORD-1» is not «ORD-15»). */
function names(text: string, number: string): boolean {
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\d])${escaped}(?![\\p{L}\\d]|-\\d)`, 'iu').test(text);
}

/** What the text gives for done and nothing proves. */
export function unprovenClosings(text: string, proof: ClosingProof): ClosingKind[] {
  const named = proof.known.filter((record) => names(text, record.number));
  const unproven = claimsIn(text).filter(({ kind, creation }) =>
    kind
      ? !proof.created.has(kind) && !named.some((record) => record.kind === kind && (record.live || !creation))
      : !proof.created.size && !named.some((record) => record.live),
  );
  return [...new Set(unproven.map(({ kind }) => kind ?? 'order'))];
}

const KIND_TEXT: Readonly<Record<ClosingKind, { noun: string; article: string; created: string }>> = {
  order: { noun: 'pedido', article: 'el pedido', created: 'creado' },
  booking: { noun: 'reserva', article: 'la reserva', created: 'creada' },
  quotation: { noun: 'cotización', article: 'la cotización', created: 'creada' },
};

/** Told to the AI, once, when its text confirms something that does not exist. */
export function falseClaimNote(kinds: readonly ClosingKind[], canClose: boolean): string {
  const what = kinds.map((kind) => KIND_TEXT[kind].article).join(' ni ');
  return (
    `Tu mensaje NO se envió: da por hecho ${what}, y ninguna herramienta lo ha creado en esta conversación. ` +
    (canClose
      ? 'Si ya tienes los datos, créalo ahora con la herramienta. Si no, escribe otra respuesta sin decir que quedó creado o confirmado. '
      : 'Escribe otra respuesta sin decir que quedó creado o confirmado. ') +
    'Si hablas de uno que ya existía, escribe su número exacto. ' +
    'Si no lo puedes crear, di que una persona de la tienda lo confirma.'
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
  const number = receipt.number ? ` ${String(receipt.number)}` : '';
  const lines = Array.isArray(receipt.lines) ? (receipt.lines as ReceiptLine[]) : [];
  const detail = lines.map(
    (line) => `• ${Number(line.quantity) || 1} x ${String(line.name ?? '')}${line.notes ? ` (${String(line.notes)})` : ''}`,
  );
  const when = [receipt.date, receipt.start_time].filter(Boolean).join(' ');
  return [
    `Tu ${noun}${number} quedó ${created}.`,
    ...detail,
    ...(when ? [when] : []),
    ...(receipt.total !== undefined ? [`Total: ${money(receipt.total)}`] : []),
    ...(receipt.delivery_type === 'home_delivery' ? ['El costo del envío no está incluido.'] : []),
  ].join('\n');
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
    'El cliente ya sabe que una persona le confirma.',
  ].join('\n');
}

const CLOSE_ONE_MESSAGE =
  'Lee toda la conversación antes de responder y no vuelvas a pedir un dato que el cliente ya dio. Si faltan datos, pídelos todos juntos en un solo mensaje, nunca uno por uno.';
const CLOSE_TRUTH =
  'Solo di que algo quedó creado, registrado o confirmado si la herramienta respondió "done", y confirma con el número, los productos y el total que devolvió. Si hablas de un pedido, reserva o cotización que ya existía, escribe siempre su número exacto. Si la herramienta falla o no la tienes, di que una persona de la tienda lo confirma y pasa el chat.';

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
  return close ? [CLOSE_ONE_MESSAGE, CLOSE_TEXT[close], CLOSE_TRUTH] : [CLOSE_TRUTH];
}

/** An order, booking or quotation already made in this chat. */
export interface ChatRecord {
  kind: ClosingKind;
  number: string;
  text: string;
  created_at: Date;
}

export function recordsInstructions(records: readonly ChatRecord[]): string[] {
  if (!records.length) return [];
  return [
    '',
    'YA CREADO EN ESTE CHAT (no lo crees otra vez, salvo que el cliente pida otro distinto):',
    ...records.map((record) => `- ${record.text}`),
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
