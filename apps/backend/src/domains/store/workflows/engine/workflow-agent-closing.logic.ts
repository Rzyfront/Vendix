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

/** What a call that went well lets the AI talk about as done. */
export function evidenceOf(capability: string, data: unknown): ClosingKind[] {
  if (capability === 'vendix.customer.orders_status') return hasRows(data, ['orders']) ? ['order'] : [];
  if (capability === 'vendix.customer.bookings_status') {
    return hasRows(data, ['upcoming', 'past']) ? ['booking'] : [];
  }
  if (capability === 'vendix.quotation.convert_to_order') return ['quotation', 'order'];
  const group = /^vendix\.(order|booking|quotation)\.(?!find$)/.exec(capability);
  return group ? [group[1] as ClosingKind] : [];
}

function hasRows(data: unknown, keys: readonly string[]): boolean {
  if (typeof data !== 'object' || data === null) return false;
  return keys.some((key) => {
    const rows = (data as Record<string, unknown>)[key];
    return Array.isArray(rows) && rows.length > 0;
  });
}

const NOUNS: Readonly<Record<ClosingKind, string>> = {
  order: '(?:pedido|orden|compra|domicilio)',
  booking: '(?:reserva|reservacion|cita|turno)',
  quotation: '(?:cotizacion|presupuesto)',
};
/** «quedó creado», «está confirmada», «ya fue registrada»… */
const DONE =
  '(?:cread|registrad|confirmad|generad|agendad|reservad|realizad|ingresad|montad|procesad|programad|tomad)[oa]s?';
const UNDERWAY = '(?:en preparacion|en proceso|en cocina|en camino|en marcha|list[oa])';
/** First person, in the past: the accent tells it from «para que confirme». */
const I_DID =
  '(?:creé|registré|confirmé|generé|agendé|reservé|monté|programé|ingresé|creamos|registramos|generamos|agendamos|acabo de (?:crear|registrar|confirmar|generar|agendar|reservar|montar))|(?:he|hemos) (?:creado|registrado|confirmado|generado|agendado|reservado)';
/** The sentence says it has not happened, asks, or puts it in the future. */
const NOT_YET =
  /\b(?:no|aun|todavia|falta|faltan|faltaria|pendiente|cuando|si|para|antes de|despues de|una vez|en cuanto|apenas|luego|sera|seria|quedara|quedaria|estara|puedo|podemos|quieres|quiere|deseas|desea|voy a|vamos a|te ayudo|una persona|un asesor|una asesora|alguien|nuestro equipo|el equipo)\b/;

/** Lower case without accents, same length; «sí» is not the «si» of a condition. */
const plain = (text: string): string =>
  text
    .toLowerCase()
    .replace(/(^|[^\p{L}])sí(?!\p{L})/gu, '$1ya')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** Orders, bookings or quotations the text gives for done. */
export function claimedClosings(text: string): ClosingKind[] {
  const found = new Set<ClosingKind>();
  for (const sentence of text.normalize('NFC').toLowerCase().split(/(?<=[.!?…])\s+|\n+/)) {
    if (/[?¿]/.test(sentence)) continue;
    const flat = plain(sentence);
    for (const kind of Object.keys(NOUNS) as ClosingKind[]) {
      const noun = NOUNS[kind];
      const before = new RegExp(`\\b${noun}\\b.{0,60}?\\b(?:${DONE}|${UNDERWAY})\\b`).exec(flat);
      const after = new RegExp(`\\b${DONE}\\b.{0,25}?\\b${noun}\\b`).exec(flat);
      const mine = new RegExp(`(?<!\\p{L})(?:${I_DID}).{0,40}?${nounWithAccents(noun)}`, 'u').exec(sentence);
      const match = before ?? after ?? mine;
      // «No te preocupes, tu pedido quedó creado»: only what goes with the noun counts.
      if (match && !NOT_YET.test(clauseOf(flat, match.index, match[0].length))) found.add(kind);
    }
  }
  return [...found];
}

const nounWithAccents = (noun: string): string =>
  noun.replace('reservacion', 'reservaci[oó]n').replace('cotizacion', 'cotizaci[oó]n');

/** The part of the sentence between commas where the match is. */
function clauseOf(sentence: string, from: number, length: number): string {
  const start = Math.max(sentence.lastIndexOf(',', from), sentence.lastIndexOf(';', from)) + 1;
  return sentence.slice(start, from + length);
}

/** «¡Confirmado!» alone, without saying what. */
const ONLY_CONFIRMED =
  /(?:^|[.!\n])[\s¡]*(?:listo[,!]?\s*)?(?:todo\s+|queda\s+|quedo\s+)?(?:confirmad|agendad|registrad)[oa]s?\s*(?:[.!✅]|$)/;

/** What the text gives for done and nothing in the chat proves. */
export function unprovenClosings(text: string, proven: ReadonlySet<ClosingKind>): ClosingKind[] {
  const claimed = claimedClosings(text);
  if (!claimed.length && !proven.size && ONLY_CONFIRMED.test(plain(text))) return ['order'];
  return claimed.filter((kind) => !proven.has(kind));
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
  'Solo di que algo quedó creado, registrado o confirmado si la herramienta respondió "done", y confirma con el número, los productos y el total que devolvió. Si la herramienta falla o no la tienes, di que una persona de la tienda lo confirma y pasa el chat.';

const CLOSE_TEXT: Readonly<Record<WorkflowAgentClose, string>> = {
  order:
    'Cierre: cuando el cliente ya dijo qué quiere y dio los datos que piden las reglas, crea el pedido con la herramienta en ese mismo turno, sin más preguntas, y confírmaselo.',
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

/** An older record only proves a text that names it. */
const RECORD_PROVES_MS = 3 * 60 * 60_000;

/** What the records of the chat let `text` give for done. */
export function provenByRecords(records: readonly ChatRecord[], text: string, now: Date): ClosingKind[] {
  return records
    .filter(
      (record) =>
        now.getTime() - record.created_at.getTime() <= RECORD_PROVES_MS || text.includes(record.number),
    )
    .map((record) => record.kind);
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
