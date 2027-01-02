import { ClosingKind, DEPENDS, KnownRecord, SavedRecord, names, plain } from './workflow-agent-closing.logic';
import { REASSURES, flatOf, withoutCourtesy } from './workflow-agent-plain-answer.logic';

/**
 * Review r8 of QUI-1547 (M1) · What a sentence says of a saved record, datum by
 * datum: number, state, total, quantities, date, hour and address. The words
 * around them do not matter. Pure: nothing here reads the database.
 */

export const words = (text: string): string[] => plain(text).match(/\p{L}+|\d+(?:\/\d+)?/gu) ?? [];
const singular = (word: string): string => word.replace(/s$/, '');
export const sameWord = (a: string, b: string): boolean =>
  singular(a) === singular(b) || (a.length > 4 && b.length > 4 && a.replace(/es$/, '') === b.replace(/es$/, ''));

const NUMBERS: Readonly<Record<string, number>> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, media: 0.5 };
export const numberOf = (word: string): number | null => (/^\d+$/.test(word) ? Number(word) : (NUMBERS[word] ?? null));

export const READY = ['shipped', 'delivered', 'finished', 'completed'];
/** Review r11 (m1): a delivery with a dish is born in `pending_delivery`, before the kitchen starts. */
export const BEING_MADE = ['processing', 'in_progress', 'pending_delivery'];
/** «En espera de preparación»: nobody started it. */
export const NOT_STARTED = ['created', 'pending_payment', 'pending_delivery', 'pending', 'confirmed'];
export const WAITS_ITS_TURN = /\b(?:en|a la) espera de (?:(?:la|su) )?(?:preparacion|ser preparad[oa])\b/g;
export const KIND_WORDS: Readonly<Record<ClosingKind, RegExp>> = {
  order: /\b(?:pedido|orden|compra|domicilio|encargo|entrega|envio)\b/,
  booking: /\b(?:cita|reserva|reservacion|turno)\b/,
  quotation: /\bcotizacion\b/,
};
export const IN_A_WHILE =
  /\b(?:en|de) (?:(?:unos|aproximadamente|menos de|como|maximo|mas o menos) )*(?:\d+|una|media|dos)(?: ?(?:a|-|o|y) ?\d+)? ?(?:min\p{L}*|horas?)\b/gu;
/** Review r25 (m1) · «Demora unos 40 minutos», «tarda entre 30 y 40 minutos»: the same as «llega en 40 minutos». */
export const TAKES_A_WHILE = /\b(?:se )?(?:demora|tarda)(?: (?:en llegar|aproximadamente|mas o menos|unos|como|entre|de))* \d+(?: ?(?:a|-|o|y) ?\d+)? ?(?:min\p{L}*|horas?)(?!\p{L})/gu;
/** «Va por la 80» is a street, not an hour; «45.000» is money, not `45:00`. */
export const CLOCK = /\b(?:a )?(?:las (?=(?:[01]?\d|2[0-4])\b)|la (?=1\b))(\d{1,2})(?:[:.]([0-5]\d)(?!\d))?(?: ?(am|pm)\b| (?:de|en|por) la (manana|tarde|noche)\b)?|\b([01]?\d|2[0-4])[:.]([0-5]\d)(?!\d)(?: ?(am|pm)\b)?|\b([01]?\d|2[0-4]) ?(am|pm)\b/g;
export const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const MONEY = /\$\s?(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2}(?!\d))?|\b(?:total|valor)(?: es)?(?: de)?:? ?(\d{1,3}(?:[.,]\d{3})+|\d{4,})/g;

/** «A las 3» is 15:00 or 03:00; with «pm» only 15:00. */
export function sameTime(saved: string, match: RegExpMatchArray): boolean {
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

/** «1/2 pollo», «1/4 libra»: a fraction before a product/unit, never a calendar date. */
const FRACTION_NEXT = /^(?:de|del|a|al|en|para|por|y|o|es|fue|esta|quedo|ya|am|pm)$/;

/** Takes the saved date out of the sentence; null when it gives another one. */
export function withoutDate(flat: string, saved: string | undefined, today: string): string | null {
  let wrong = false;
  const check = (said: boolean): string => {
    if (!said) wrong = true;
    return ' ';
  };
  const day = saved ? new Date(`${saved}T00:00:00Z`) : null;
  const out = flat
    .replace(/\b\d{4}-\d\d-\d\d\b/g, (said) => check(said === saved))
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g, (all, d: string, m: string, y: string | undefined, at: number, whole: string) => {
      const nextWord = whole.slice(at + all.length).match(/^\s+(\p{L}{3,})/u)?.[1];
      if (!y && Number(d) < Number(m) && Number(m) <= 8 && nextWord && !FRACTION_NEXT.test(nextWord)) return all;
      return check(day?.getUTCDate() === Number(d) && day.getUTCMonth() + 1 === Number(m));
    })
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
export function withoutAddress(said: string[], address: string | undefined): string[] {
  const saved = words(address ?? '');
  for (let at = 0; saved.length > 1 && at < said.length; at += 1) {
    let length = 0;
    while (length < saved.length && said[at + length] === saved[length]) length += 1;
    if (length > 1 && saved.slice(0, length).some((word) => /\d/.test(word))) return [...said.slice(0, at), ...said.slice(at + length)];
  }
  return said;
}

/** The quantity said of a product is not the saved one (or it is another product). */
export function wrongQuantity(said: readonly string[], record: KnownRecord): boolean {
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

// ── A record that a query of this turn returned ────────────────────────────

/**
 * `agrees`: it talks of the record and every datum is the saved one.
 * `contradicts`: some datum is another one. `unknown`: it does not talk of the
 * record, or says something of it that the query did not return.
 */
export type Told = 'agrees' | 'contradicts' | 'unknown';
export interface ToldRecord {
  told: Told;
  /** What it contradicts is how the order or the booking goes. */
  state?: boolean;
}

const NEVER_HAPPENED = ['cancelled', 'refunded', 'rejected', 'expired', 'no_show'];
export const OVER = [...NEVER_HAPPENED, 'delivered', 'finished', 'completed', 'converted'];
const ARRIVED = ['delivered', 'finished', 'completed'];
const LEFT = ['shipped', 'arriving', 'sent', 'accepted', 'converted', ...ARRIVED];
const MADE = ['processing', 'in_progress', 'attending', 'arriving', 'pending_delivery', 'shipped', ...ARRIVED];
const WAITS = ['created', 'pending_payment', 'processing', 'pending_delivery', 'pending', 'confirmed', 'draft', 'sent'];

/** DINERO · `pending` is the balance of the order screen (`orderBalanceDue`), never the bare column. */
const isPaid = (saved: SavedRecord): boolean => saved.pending === 0;

/** What each way of telling how it goes needs saved. `later`: it only has to be still open. */
const STATE_CLAIMS: ReadonlyArray<{ says: RegExp; holds: (saved: SavedRecord, state: string) => boolean; later?: boolean }> = [
  { says: /\b(?:confirmad|aceptad|aprobad)[oa]s?\b|\bse confirmo\b/, holds: (_s, state) => [...MADE, 'created', 'pending_payment', 'confirmed', 'accepted', 'converted'].includes(state) },
  {
    says: /\b(?:cread|registrad|recibid|agendad|reservad|programad|hech|realizad|montad|activ|vigente)[oa]?s?\b|\bse (?:creo|registro|agendo|reservo|programo)\b/,
    holds: (_s, state) => !NEVER_HAPPENED.includes(state),
  },
  {
    says: /\b(?:en (?:plena |la )?(?:preparacion|produccion|cocina)|en proceso(?! de (?:entrega|envio|despacho))|(?:preparando|procesando|alistando|cocinando|empacando)\p{L}*|siendo (?:preparad|procesad)[oa])\b/u,
    holds: (_s, state) => BEING_MADE.includes(state),
  },
  { says: WAITS_ITS_TURN, holds: (_s, state) => NOT_STARTED.includes(state) },
  {
    says: /\b(?:en (?:camino|ruta|reparto|transito|marcha)|para alla|(?:por|a punto de) llegar|casi llega|cerca|llegando\p{L}*|despachando\p{L}*|(?:va|van|viene|vienen) por (?!importe\b)|en proceso de (?:entrega|envio))(?!\p{L})/u,
    holds: (_s, state) => ['shipped', 'arriving'].includes(state),
  },
  {
    says: /\b(?:salio|salido|acaba de salir|despachad[oa]s?|enviad[oa]s?|despacharon|enviaron|ya sale|sale ya|se (?:despacho|envio))\b|\bl[oa]s? (?:enviamos|despachamos|mandamos)\b(?!.*\b(?:hoy|manana|pronto|cuando|apenas|en cuanto|en (?:unos )?\d))/,
    holds: (_s, state) => LEFT.includes(state),
  },
  {
    says: /\b(?:(?:esta|estan|quedo|quedaron|queda|ya|encuentra|sigue) (?:ya |todo )*list[oa]s?|list[oa]s? para (?:recog|retir|reclam|entreg|la entrega|que (?:l[oa]|pases))\p{L}*|(?<!siendo )(?:preparad|empacad)[oa]s?|pued\p{L}* (?:pasar a |venir a |ya )?(?:recog|reclam|retir)\p{L}*)(?!\p{L})/u,
    holds: (_s, state) => READY.includes(state),
  },
  {
    says: /\b(?:entregad|finalizad|completad|culminad|terminad)[oa]s?\b|\b(?:recibiste|se entrego|(?:te l[oa]s?|se|l[oa]s?) entregaron|ya (?:te )?l[oa]s? entregamos|(?:ya|te|se) llego|llego (?:a|el|ayer|hoy))\b/,
    holds: (_s, state) => ARRIVED.includes(state),
  },
  { says: /\b(?:cancelad|anulad)[oa]s?\b|\bsin efecto\b|\bse (?:cancelo|anulo)\b/, holds: (_s, state) => ['cancelled', 'refunded'].includes(state) },
  { says: /\b(?:reembolsad|devuelt)[oa]s?\b/, holds: (_s, state) => state === 'refunded' },
  {
    says: /\bpendientes? (?:de|por) (?:entreg|despach|envi|sal|recog|prepar)\p{L}*/u,
    holds: (_s, state) => [...WAITS, 'shipped'].includes(state),
  },
  {
    says: /\b(?:pendientes? (?:de|por|el) pag\p{L}*|(?:por|sin) pagar|falta (?:el|tu) pago|faltan? (?:por )?pagar)(?!\p{L})/u,
    holds: (saved, state) => (saved.pending === undefined ? state === 'pending_payment' : saved.pending > 0),
  },
  {
    says: /\bpagad[oa]s?\b|\b(?:esta|estan|quedo|ya) (?:ya |todo )*pag[oa]s?\b(?! (?:en|con|por|al?|contra)\b)|\bpago (?:\p{L}+ ){0,2}(?:completo|confirmado|recibido|aprobado|registrado)\b|\b(?:recibimos|se recibio) (?:tu|el) pago\b/u,
    holds: (saved, state) => isPaid(saved) && !NEVER_HAPPENED.includes(state),
  },
  // «No tiene saldo pendiente», «no debes nada»; with an amount, the amount is compared.
  {
    says: /\bsaldo (?:pendiente|por pagar|en contra)\b(?! (?:(?:es|de|por|:) ?)*importe)|\bdeb(?:es|e) (?:nada|algo|dinero|plata)\b/,
    holds: (saved) => (saved.pending ?? 0) > 0,
  },
  { says: /\b(?:a )?paz y salvo\b|\bal dia\b|\bya (?:l[oa] )?pagaste\b/, holds: (saved) => isPaid(saved) },
  { says: /(?<!\b(?:saldo|valor|monto|pago) )\bpendientes?\b(?! (?:de|por|el) )(?! importe)(?! del (?:domiciliari|repartidor|mensajer))/, holds: (_s, state) => WAITS.includes(state) && state !== 'processing' },
  {
    says: /\b(?:llega|llegan|llegara|llegaran|recibes|recibiras|entregaremos|entregamos|sale|saldra|te esperamos|nos vemos|te avis(?:o|amos|are|aremos))\b/,
    holds: (_s, state) => !OVER.includes(state),
    later: true,
  },
];
// ── Who brings it, and when to come for it ─────────────────────────────────

const COURIER = '(?:domiciliari[oa]|repartidora?|mensajer[oa])';
const THE_COURIER = `(?:el|la|un|una|tu|su|nuestr[oa]) ${COURIER}`;
const ALREADY = '(?:(?:ya|casi|muy|bien) )*';
const ON_ITS_WAY =
  '(?:cerca|llegando|saliendo|afuera|abajo|en (?:camino|ruta|marcha|la (?:puerta|porteria|entrada|esquina))|(?:en|para|hacia) tu \\p{L}+|para alla|' +
  'a (?:una?|dos|tres|pocas|pocos|\\d+) (?:cuadras?|calles?|minutos?)|(?:por|a punto de) llegar|con tu (?:pedido|orden))';
/** «El domiciliario está cerca», «ya salió el repartidor»: it left the store. */
const COURIER_LEFT = new RegExp(
  `\\b${THE_COURIER} (?:${ALREADY}(?:se encuentra|esta|anda|va|viene|sigue|debe (?:de )?(?:estar|andar|ir|venir)) ${ALREADY}${ON_ITS_WAY}|${ALREADY}(?:salio|llego|acaba de (?:salir|llegar|recoger))|ya (?:va|viene))(?!\\p{L})|` +
    `\\bya (?:salio|llego|va|viene|esta) ${THE_COURIER}(?!\\p{L})`,
  'gu',
);
const AN_ORDER = '(?:tu|su|el|la) (?:pedido|orden|domicilio|compra|encargo|comida)';
/** «Salió en $42.000» is what it costs, «salió mal» a complaint. */
const NOT_THE_ROAD = '(?! (?:(?:en|por|a) (?:un total de )?(?:\\$|\\d{1,3}[.,]\\d{3}|\\d+ mil)|mal|incomplet|equivocad))';
/** Review r17 (m2) · «Tu domicilio salió hace 5 minutos», «acaba de salir», «debe estar llegando»: it is on the road. */
const ORDER_LEFT = new RegExp(
  `\\b${AN_ORDER} (?:[a-z]+-[\\d-]+ )?${ALREADY}(?:salio|acaba de salir)(?!\\p{L})${NOT_THE_ROAD}|\\b(?:salio|acaba de salir) ${AN_ORDER}(?!\\p{L})|` +
    `^[^\\p{L}]*(?:(?:claro|ya|list[oa])[^\\p{L}]+)*acaban? de salir(?= *(?:[.,;!]|$)| (?:para|hacia) )|` +
    `\\bdeben? (?:de )?(?:ya )?estar (?:ya )?(?:llegando|en camino|por llegar|a punto de llegar)(?!\\p{L})(?! (?:a (?:la tienda|nuestr)|al local|manana|el |la |est[ea] |en (?:unos )?\\d+ dias))`,
  'gu',
);
const WATCH_FOR_THEM = `(?:pendientes?|atent[oa]s?) (?:del|de la|al|a la|de tu|a tu) ${COURIER}`;
/** «Ya puedes estar pendiente del domiciliario» */
const WATCH_NOW = new RegExp(`\\bya (?:\\p{L}+ ){0,2}${WATCH_FOR_THEM}`, 'gu');
const WATCH = new RegExp(`\\b${WATCH_FOR_THEM}`, 'gu');
const COME = '(?:pasar|venir|ir|acercarte|pasarte)(?: (?:ya|a la tienda|al local))?';
/** «Por él» ends there; «por el centro» is a place. */
const FOR_IT = '(?:por|a por) (?:(?:tu|el|la) (?:pedido|orden|compra|encargo)\\b|(?:el|ella|ellos|ellas)(?= *(?:[.,;:!)]|$)| (?:ya|ahora|cuando)\\b))';
/** «Ya puedes pasar por él», «puedes venir por tu pedido cuando quieras» */
const COME_FOR_IT = new RegExp(
  `\\b(?:ya|ahora(?: mismo)?) pued\\p{L}* ${COME} ${FOR_IT}|\\bpued\\p{L}* ${COME} ${FOR_IT} ?(?:ya|ahora|cuando (?:quieras|gustes|puedas))(?!\\p{L})|` +
    // «Ya puedes recoger tu pedido», «ya lo puedes reclamar»
    `\\b(?:ya|ahora(?: mismo)?) (?:l[oa] )?pued\\p{L}* (?:(?:pasar|venir|ir) a )?(?:recoger|reclamar|retirar)(?:l[oa]s?)?(?!\\p{L})`,
  'gu',
);

const DELIVERIES = '(?:entregas?|despachos?|envios?|repartos?|domicilios?|rutas?)';
/** «Ya estás en la lista de entregas», «tu pedido quedó en la ruta»: someone is already bringing it. */
const IN_THE_LIST = new RegExp(
  `\\b(?:estas?|quedas?|quedaste|quedo|vas?|entraste|entro|apareces?|sigues?|figuras?|incluid[oa]|agregad[oa]|anotad[oa]|asignad[oa]|te \\p{L}+|l[oa] \\p{L}+) ${ALREADY}(?:en|a) (?:(?:la|el|nuestr[oa]|una?) )?` +
    `(?:(?:lista|listado|planilla|programacion|fila|cola|turno|hoja) (?:de (?:la |las |los )?)?${DELIVERIES}|rutas?|reparto|planilla)(?!\\p{L})`,
  'gu',
);

/**
 * Review r11 (m2) · It sends the customer to the door or to the store before
 * the saved order is there. Without any order it is the same: nobody is coming.
 */
export function aheadOfTheOrder(sentence: string, known: readonly KnownRecord[]): boolean {
  const flat = flatOf(sentence).normalize('NFC');
  const open = known.filter(({ kind, live }) => kind === 'order' && live);
  // `shipped`: on the road, or ready on the counter when they pick it up.
  const isOut = open.some(({ saved }) => saved?.state === 'shipped');
  /** With none open, also one that already arrived: «tu pedido salió ayer». */
  const left = open.length ? isOut : known.some(({ kind, saved }) => kind === 'order' && LEFT.includes(saved?.state ?? ''));
  const told = (pattern: RegExp): boolean =>
    [...flat.matchAll(pattern)].some(({ index }) => !DENIES.test(clauseBefore(flat, index)) && !DEPENDS.test(flat.slice(0, index)));
  return (
    (!isOut && [COURIER_LEFT, WATCH_NOW, COME_FOR_IT, IN_THE_LIST].some(told)) ||
    (!left && told(ORDER_LEFT)) ||
    // «Por favor está pendiente del domiciliario»: a reminder, once there is an order.
    (!open.length && told(WATCH))
  );
}

/** «Se está preparando», «se están preparando tus hamburguesas» */
const BEING_PREPARED = /(?:^[^\p{L}]*(?:(?:claro|ya|list[oa])[^\p{L}]+)*(?:ya )?|\b(?:pedido|orden|comida) (?:ya )?)se (?:esta|estan) (?:ya )?(?:preparando|alistando|empacando|cocinando|despachando)(?= *(?:[.,;!]|$)| (?:tus?|sus?|el pedido|la orden|en (?:la )?cocina|ahora|ya)\b)/gu;
/** «Ten listos $42.000», «prepara $42.000 en efectivo»: for the one who brings it. */
const CASH = '(?:efectivo|dinero|plata|billetes?)';
/** Review r18 (m3) · «Ya puedes alistar el efectivo», «ten listo el efectivo» */
const GET_THE_CASH = new RegExp(`\\b(?:(?:ten|tenga|tener|mant\\p{L}+) (?:ya |por favor )?(?:list[oa]s?|a (?:la )?mano|prepar\\p{L}+)|(?:alist|prepar)(?:a|e|ar|ando))(?: ya)? (?:(?:el|tu|la|los|su) )?${CASH}(?!\\p{L})`, 'gu');
const HAVE_IT_READY = new RegExp(`\\b(?:(?:ten|tenga|tener|mant\\p{L}+) (?:ya |por favor )?(?:list[oa]s?|a (?:la )?mano|prepar\\p{L}+)|(?:prepara|prepare|alista|aliste))(?: (?:los|el|la|un total de|el total de|el valor de))* (?:\\$|\\d{1,3}[.,]\\d{3}|\\d+ mil\\b)`, 'gu');

/** Review r22 (m6) · «Ya están en la plancha», «ya estamos en eso», «cuenta con tus hamburguesas», «confirmadísimo» */
const ON_THE_FIRE = /\b(?:esta|estan) (?:ya )?en (?:la |el )?(?:plancha|parrilla|horno|freidora|sarten|fuego)(?!\p{L})|\bya estamos en eso(?= *(?:[.,;!]|$))|^[^\p{L}]*(?:(?:claro|ya|list[oa]|perfecto)[^\p{L}]+)*cuenta con (?:tus?|sus?) \p{L}+(?= *(?:[.,;!]|$))|\bconfirmadisim[oa]s?(?!\p{L})|\bya puedes pagar (?:tu|el) pedido(?!\p{L})/gu;

/** Review r17 (m4) · Without any order nothing is being prepared, and nobody comes to charge. */
export function asIfOrdered(sentence: string, known: readonly KnownRecord[]): boolean {
  if (known.some(({ kind, live }) => kind === 'order' && live)) return false;
  const flat = flatOf(sentence).normalize('NFC');
  return [BEING_PREPARED, HAVE_IT_READY, GET_THE_CASH, ON_THE_FIRE].some((pattern) => [...flat.matchAll(pattern)].some(({ index }) => !DENIES.test(clauseBefore(flat, index)) && !DEPENDS.test(flat.slice(0, index))));
}

const MONEY_NOUN = '(?:pagos?|saldos?|deudas?|cuentas?|valor(?:es)?|cobros?|montos?|dinero|plata)';
/** «No tienes nada pendiente», «no hay deudas», «sin pagos pendientes»; not «nada pendiente de entrega». */
const NOTHING_OWED = new RegExp(
  `\\b(?:nada (?:mas )?(?:\\p{L}+ )?pendientes?|no (?:\\p{L}+ ){1,3}?pendientes? nada|(?:no (?:\\p{L}+ ){1,3}?|sin )(?:(?:ningun[oa]?s?|mas|otr[oa]s?) )?(?:${MONEY_NOUN} )?pendientes|` +
    `(?:no (?:\\p{L}+ ){1,3}?|sin |ningun[oa]? )${MONEY_NOUN} pendientes?|(?:no (?:tienes?|hay|queda|quedan|presentas?|registras?) |sin )(?:(?:ningun[oa]?|mas) )?deudas?|no (?:me |nos |te )?(?:debes?|queda|falta) (?:ya )?nada(?! (?:mas )?(?:pendiente|de|que no)))(?!\\p{L})(?! (?:de|por) (?:entreg|despach|envi|sal|recog|prepar|confirm))`,
  'u',
);
/** «Nada por el domicilio», «nada hasta recibir», «nada para reservar»: how it is paid, not that it was. */
const OF_A_CHARGE = '(?! (?:mas )?(?:por|de|del|extra|adicional|ahora|todavia|aun|hasta|antes|para|en linea|anticipad\\p{L}*)(?!\\p{L}))';
const ENDS_THERE = '(?= *(?:[.,;:!)]|$))';
/** Review r18 (m1) · The same with another verb: «no tienes que pagar nada», «no hay saldo», «tu cuenta está en ceros». */
const OWES_NONE = new RegExp(
  `\\bno (?:(?:me|nos|te|le) )?(?:tienes?|debes?|hay|necesitas?|falta|queda|toca|hace falta|es necesario) (?:que |por )?(?:pag(?:ar|ues)|cancelar|abonar|consignar|transferir)(?:l[eo]|nos|me)?(?: (?:mas|ya))*(?: nada(?!\\p{L})${OF_A_CHARGE}|${ENDS_THERE})|` +
    `\\bno (?:(?:me|nos|te|le|se) )?(?:aparec|figur|registr|present|ve|hay|tien|qued|encuentr|encontr|exist)\\p{L}* (?:(?:ya|aqui|ningun[oa]?|algun[oa]?|mas|otr[oa]s?|en el sistema) )*(?:deudas?|saldos?)(?!\\p{L})(?! (?:a favor|disponible|suficiente|de puntos|en (?:nequi|daviplata|tu)))|` +
    `\\bnada (?:mas )?(?:por|que) pagar(?!\\p{L})${OF_A_CHARGE}|\\bno (?:me|nos) debes(?! (?:que|de))(?: nada)?${ENDS_THERE}|` +
    `\\b(?:saldos?|cuentas?|deudas?|pendientes?)(?: (?:pendiente|total|actual|es|esta|estan|queda|quedo|quedaron|en|de|a|por|pagar))* (?:ceros?|\\$? ?0(?: (?:pesos|cop))?)(?!\\p{L}|\\d|[.,]\\d)|\\blibres? de (?:deudas?|saldos?)(?!\\p{L})`,
  'u',
);
/** DINERO · Review r14 (m1): it tells the customer that they owe nothing. */
export const saysNothingOwed = (sentence: string): boolean => {
  const flat = plain(sentence).normalize('NFC');
  return NOTHING_OWED.test(flat) || OWES_NONE.test(flat);
};

/** «Recibimos tu pago», «tu pago del pedido fue recibido»: only with nothing owed. «Una persona verifica el pago» is still to come. */
const PAID =
  /\b(?:recib(?!amos)|confirm|aprob|registr|verific)(?!(?:a|an|ar|ir|ara|aran|ira|iran)(?!\p{L}))\p{L}* (?:el|tu|su) (?:pago|abono|transferencia|comprobante)\b|\b(?:tu|el|su) (?:pago|abono|transferencia|comprobante)\b[^,;.]{0,50}?\b(?:recibid|confirmad|aprobad|registrad|verificad|acreditad)[oa]\b/gu;
const DENIES = /\b(?:no|nunca|tampoco|ni|sin)\b/;
/** What the sentence says before `at`, from the last comma or «y» (without «no te preocupes»/«no hay problema»). */
export const clauseBefore = (flat: string, at: number): string =>
  (flat.slice(0, at).split(/[,;:.]|\b(?:y|pero)\b/).pop() ?? '').replace(REASSURES, ' ');

/** How it goes: null when the sentence does not tell it. */
function stateTold(flat: string, saved: SavedRecord): Told | null {
  const state = saved.state ?? '';
  let found: Told | null = null;
  let rest = flat;
  // «No tienes nada pendiente»: of the money, not of the kitchen.
  if (saved.pending !== undefined && (NOTHING_OWED.test(flat) || OWES_NONE.test(flat))) {
    if (!isPaid(saved)) return 'contradicts';
    found = 'agrees';
    rest = flat.replace(NOTHING_OWED, ' ').replace(OWES_NONE, ' ');
  }
  for (const { says, holds, later } of STATE_CLAIMS) {
    for (const match of rest.matchAll(new RegExp(says.source, 'gu'))) {
      if (!state) return 'unknown';
      const denied = DENIES.test(clauseBefore(rest, match.index));
      // «Apenas salga te llega»: it has not happened, but it still has to.
      const waits = DEPENDS.test(rest.slice(0, match.index));
      const true_ = later || waits ? denied || !OVER.includes(state) : holds(saved, state) !== denied;
      if (!true_) return 'contradicts';
      found = 'agrees';
    }
  }
  return found;
}

/** «$42.000», «42.000», «0 pesos», «50000 COP», «COP 50000», «42 mil», «debes 99000», «un total de 42000». */
export const ANY_MONEY =
  /(?:\$\s?|\bcop\s*\$?\s*)(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2}(?!\d))?( mil\b)?|(?<![\d.,])(\d{1,3}(?:[.,]\d{3})+(?![.,]?\d)|\d+(?= (?:pesos|cop)\b))|\b(\d{1,3})( mil)\b|\b(?:total|valor|saldo|debes|debe|pagas|pagar|faltan?|por pagar|a pagar|cuesta|vale|queda en)(?: (?:pendiente|a pagar|por pagar|de tu pedido|del pedido|de la orden|pagar|es|son|en|de|un|el))*:? ?(\d{1,3}(?:[.,]\d{3})+|\d{4,}|0\b)/g;
const OWED = /\b(?:saldo|deb(?:es|e)|pendientes?|faltan?|resta\p{L}*|por pagar|abono|abonaste)\b/u;

/** Every amount of a sentence (already `plain`). */
export function amountsIn(flat: string): number[] {
  return [...flat.matchAll(ANY_MONEY)].map(([, a, a1000, b, c, c1000, d]) => Number((a ?? b ?? c ?? d).replace(/\D/g, '')) * (a1000 || c1000 ? 1000 : 1));
}
export const sameAmount = (a: number, b: number | undefined): boolean => b !== undefined && Math.abs(a - b) <= 1;

const PLACE = /\b(?:calle|carrera|cra|cr|cll?|avenida|av|diagonal|transversal)\b (?:\p{L} )?(?:# ?)?\d/u;
const SEVERAL_MINUTES = /\bentre (?:unos )?\d+ y (?:unos )?\d+ (?:min\p{L}*|horas?)\b/gu;
/** What the sentence says the record has inside: «va con papas», «lleva 2 hamburguesas». */
const CONTENTS =
  /\b(?:llevas?|llevan|inclu(?:ye|yen)|contienen?|traen?|(?:va|van|viene|vienen|queda|quedan|quedo|sale|salen|esta) (?:con|sin)|tienes?|tienen|pediste|compraste|ordenaste|sin)\s+(?<what>[^,;:.!]*)/g;
const BEFORE_A_NOUN = /^(?:un|una|unos|unas|el|la|los|las|de|ya|aun|todavia|tu|tus|su|sus|solo|en|con|por|para|al|ultim[oa]s?|nuev[oa]s?|registrad[oa]s?|activ[oa]s?|gran|buen|total|importe|\d+|x)$/;
/** What a record has besides products. */
const ITS_DATA =
  /^(?:pedidos?|orden(?:es)?|compras?|domicilios?|encargos?|entregas?|envios?|citas?|reservas?|reservacion(?:es)?|turnos?|cotizacion(?:es)?|valor|monto|saldo|estado|numero|codigo|fecha|hora|pagos?|pendientes?|confirmad[oa]s?|agendad[oa]s?|programad[oa]s?|preparacion|proceso|camino|tiempo|demora|novedad(?:es)?|problemas?|inconvenientes?|retrasos?|costo|exito|direccion|productos?|articulos?|items?|unidades|que|nosotros|nuestro|domiciliari[oa]|repartidor|mensajer[oa]|minutos?|hoy|manana|lista?|todo|mas)$/;
/** Something was changed or given: no query proves it. */
const CHANGED = /\b(?:cambi(?:o|os|ado|ada)|modific\p{L}*|ajust\p{L}*|agregad\p{L}*|adicional(?:es)?|extras?|descuento|gratis|regalo|cortesia|promocion)\b|\bya no (?:lleva|va|tiene|incluye)\b/gu;
const COUNTED = /^(?:pedidos?|orden(?:es)?|compras?|citas?|reservas?|turnos?|cotizacion(?:es)?)$/;
const PIECES = /^(?:productos?|articulos?|items?|unidades|unidad)$/;
const ITS_OWN = /\b(?:tu|tus|su|sus|mi|el|la|este|esta|ese|esa|un|una|ultimo|ultima)\b/;
/** «Los pedidos salen a las 5», «la factura fue enviada»: not of this record. */
export const OF_EVERYONE = /\b(?:los|nuestros|nuestras|cada|todos los) (?:pedidos|ordenes|domicilios|envios|entregas|productos)\b|\b(?:normalmente|generalmente|usualmente|suelen?)\b/;
const ANOTHER_THING = /\b(?:factura|comprobante|datos|telefono|celular|correo|nombre|mensaje|solicitud|pregunta|menu|carta)\b/;

/** The day and the hour, and nothing else. */
function onlyWhen(flat: string, customerName?: string | null): boolean {
  const name = words(customerName ?? '');
  const rest = withoutCourtesy(flat)
    .replace(CLOCK, ' ')
    .replace(new RegExp(`\\b\\d{1,2} de (?:${MONTHS.join('|')})\\b`, 'g'), ' ')
    .replace(new RegExp(`\\b(?:hoy|pasado manana|manana|(?:${WEEKDAYS.join('|')})(?: \\d{1,2})?)\\b`, 'g'), ' ');
  return rest !== flat && words(rest).every((word) => name.includes(word) || /^(?:es|ya|claro|el|la|a|para|y|de)$/.test(word));
}

/** «Es mañana a las 4», when none of the `bookings` is then. */
export function anotherWhen(sentence: string, bookings: readonly KnownRecord[], ctx: { today: string; customerName?: string | null }): boolean {
  const flat = plain(sentence).normalize('NFC');
  if (!bookings.length || !onlyWhen(flat, ctx.customerName)) return false;
  return !bookings.some(
    ({ saved }) =>
      withoutDate(flat.replace(CLOCK, ' '), saved?.date, ctx.today) !== null &&
      [...flat.matchAll(CLOCK)].every((time) => !!saved?.start_time && sameTime(saved.start_time, time)),
  );
}

/**
 * What `sentence` (without its questions) tells of `record`. `how_many`: the
 * records of that kind the query returned, open and in all.
 */
export function toldOf(sentence: string, record: KnownRecord, ctx: { today: string; customerName?: string | null; how_many: readonly number[] }): ToldRecord {
  const saved = record.saved ?? {};
  const named = names(sentence, record.number);
  let flat = plain(sentence).normalize('NFC');
  if (named) flat = flat.split(plain(record.number)).join(' ');
  const others = (Object.keys(KIND_WORDS) as ClosingKind[]).some((kind) => kind !== record.kind && KIND_WORDS[kind].test(flat));
  if (others || (!named && (OF_EVERYONE.test(flat) || ANOTHER_THING.test(flat)))) return { told: 'unknown' };

  const amounts = amountsIn(flat);
  const owes = OWED.test(flat);
  const priced = amounts.every((amount) => sameAmount(amount, saved.total) || (owes && sameAmount(amount, saved.pending)));
  flat = flat.replace(ANY_MONEY, ' importe ').replace(/ {2,}/g, ' ');

  let paid = null as Told | null;
  let untruePaid = false;
  flat = flat.replace(PAID, (_said: string, at: number, whole: string) => {
    const holds = isPaid(saved) && !NEVER_HAPPENED.includes(saved.state ?? '');
    const denied = DENIES.test(clauseBefore(whole, at));
    if (saved.pending === undefined) paid = 'unknown';
    else if (holds === denied) {
      paid = 'contradicts';
      // Of the money itself: nothing of it was paid, or all of it was.
      if (!/comprobante/.test(_said)) untruePaid = denied || sameAmount(saved.pending, saved.total);
    } else paid ??= 'agrees';
    return ' pago ';
  });
  if (untruePaid) return { told: 'contradicts', state: true };
  if (paid && paid !== 'agrees' && (named || KIND_WORDS[record.kind].test(flat))) return { told: paid };
  const state = stateTold(flat, saved);
  // «Es mañana a las 3 pm.»: only the day and the hour of the booking.
  const when = record.kind === 'booking' && !named && state === null && onlyWhen(flat, ctx.customerName);
  const about = named || when || paid === 'agrees' || state !== null || (amounts.length > 0 && /\b(?:total|valor)\b/.test(flat)) || (ITS_OWN.test(flat) && KIND_WORDS[record.kind].test(flat));
  if (!about) return { told: 'unknown' };
  if (state === 'contradicts') return { told: 'contradicts', state: true };
  if (!priced) return { told: saved.total === undefined ? 'unknown' : 'contradicts' };
  // «Debes $42.000» of one already paid.
  if (owes && amounts.length > 0 && saved.pending !== undefined && !amounts.some((amount) => sameAmount(amount, saved.pending))) return { told: 'contradicts' };

  let unknown = state === 'unknown' || (ANOTHER_THING.test(flat) && /\b\p{L}+(?:ad|id)[oa]s?\b/u.test(flat) && state === null);
  flat = withoutCourtesy(flat);
  // How long it takes is not saved: the owner's rules say it.
  if (record.kind === 'order') {
    flat = flat.replace(TAKES_A_WHILE, ' llega ').replace(IN_A_WHILE, ' ').replace(SEVERAL_MINUTES, ' ').replace(/\b(?:hoy|(?<!\bla )manana)\b/g, ' ');
    if (!saved.date && OVER.includes(saved.state ?? '')) {
      flat = flat.replace(new RegExp(`\\b(?:ayer|${WEEKDAYS.join('|')})\\b`, 'g'), ' ');
    }
  }
  let wrong = false;
  flat = flat.replace(CLOCK, (...match) => {
    if (record.kind === 'booking' && !(saved.start_time && sameTime(saved.start_time, match as unknown as RegExpMatchArray))) wrong = true;
    return ' ';
  });
  const dated = withoutDate(flat, saved.date, ctx.today);
  if (wrong || (dated === null && saved.date)) return { told: 'contradicts' };
  if (dated === null) return { told: 'unknown' };

  const all = words(dated);
  const said = withoutAddress(all, saved.address);
  if (said.length === all.length && PLACE.test(dated)) return { told: saved.address ? 'contradicts' : 'unknown' };
  if (wrongQuantity(said, record)) return { told: 'contradicts' };

  const lines = saved.lines ?? [];
  const own = [...lines.flatMap((line) => words(line.name)), ...words(saved.notes ?? ''), ...words(ctx.customerName ?? '')];
  const isOwn = (word: string): boolean => own.some((part) => sameWord(part, word));
  const pieces = [lines.length, lines.reduce((sum, line) => sum + line.quantity, 0)];
  said.forEach((word, i) => {
    const quantity = numberOf(word);
    if (quantity === null || /^(?:un|una|uno|media)$/.test(word) || word.length > 6 || isOwn(word)) return;
    const next = said[i + 1] === 'x' ? said[i + 2] : said[i + 1];
    if (next && COUNTED.test(next)) wrong ||= !ctx.how_many.includes(quantity);
    else if (next && PIECES.test(next) && lines.length > 0) wrong ||= !pieces.includes(quantity);
    else unknown ||= !(next && isOwn(next));
  });
  if (wrong) return { told: 'contradicts' };
  for (const { groups } of dated.matchAll(CONTENTS)) {
    const noun = words(groups?.what ?? '').find((word) => !BEFORE_A_NOUN.test(word));
    if (noun && !ITS_DATA.test(noun) && !isOwn(noun)) unknown = true;
  }
  // «Tu cita de manicure»: another service than the saved one.
  const ofWhat = lines.length > 0 ? /\b(?:pedido|orden|cita|reserva|turno)\s+(?:de|para)\s+(?<what>[^,;:.!]*)/.exec(dated)?.groups?.what : undefined;
  const service = words(ofWhat ?? '').find((word) => !BEFORE_A_NOUN.test(word));
  if (service && !ITS_DATA.test(service) && !isOwn(service) && !/^(?:esta|estan|fue|es|ya|se|sigue|quedo|va|sera)$/.test(service)) unknown = true;
  for (const match of dated.matchAll(CHANGED)) {
    if (!DENIES.test(clauseBefore(dated, match.index)) || match[0].startsWith('ya no')) unknown = true;
  }
  return { told: unknown ? 'unknown' : 'agrees' };
}
