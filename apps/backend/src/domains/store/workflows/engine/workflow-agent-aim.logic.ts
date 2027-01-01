import { ClosingKind, KnownRecord, claimedClosings, namesKnown, plain, promisesPerson, withoutQuestions } from './workflow-agent-closing.logic';
import { onlyThanks } from './workflow-agent-plain-answer.logic';
import { gaveSaleData } from './workflow-agent-sale-data.logic';

/**
 * Review r18 of QUI-1547 (M1) · Does the customer want something NEW, or to
 * change what they already have? It is read from the whole talk, not from the
 * last message: «Calle 8 # 1-2» is the address of a new order or the
 * correction of an old one by what was being talked about. Pure.
 */
export interface Wish {
  /** Null: neither (they ask how it goes, they say thanks). */
  aim: 'new' | 'change' | null;
  /** What they want to buy or book; null when they do not say it. */
  kind: ClosingKind | null;
}
export type Talk = ReadonlyArray<{ role: string; content?: unknown }>;

const PAYS_WITH = '(?! (?:en|con|por|al|a la) (?:efectivo|nequi|daviplata|tarjeta|transferencia|bancolombia|datafono|recibir|entrega))';
/** «Cancelo en efectivo» is paying; whatever was being talked about, «cancélalo» undoes something. */
const CANCELS = new RegExp(`\\b(?:cancel\\p{L}*(?!\\p{L})${PAYS_WITH}|anul\\p{L}*|elimin\\p{L}*|devuelv\\p{L}*)`, 'u');
/** «Agrega», «también»: after «quiero 2 hamburguesas» they are part of the same order. */
const ADDS = '(?:agreg|anad|adicion)\\p{L}*|sum(?:a|ar|e)(?:le|me|l[oa]s?)?|inclu(?:ye|ir|ya)\\p{L}*|ponle|quit(?:a|e)\\p{L}*|sac(?:a|ar)(?:le|l[oa]s?)|tambien|ademas';
const ALTERS =
  'cambi(?:a|e)\\p{L}*|(?:un|el|ese) cambio(?! de (?:\\$|\\d))|cambio de (?:direccion|hora|fecha|dia|producto|planes)|modific\\p{L}*|actualiz\\p{L}*|corr[ei][gj]\\p{L}*|muev\\p{L}*|mover\\p{L}*|corre(?:r|l[oa])|reprogram\\p{L}*|aplaz\\p{L}*|' +
  'adelant\\p{L}*|reemplaz\\p{L}*|(?<!\\b(?:la|el|lo|es|las|los|su) )mejor(?! (?:hamburguesa|producto|opcion))|en vez|en lugar|ya no|equivo\\p{L}*|(?:que|y) (?:no )?sean?|(?:al|(?:a|en) (?:el|mi|ese|este|la|esa)) (?:pedido|orden)|(?:otra|nueva) (?:direccion|hora|fecha)|otro dia';
const CHANGE = new RegExp(`\\b(?:${ADDS}|${ALTERS})(?!\\p{L})|^[^\\p{L}]*sin \\p{L}`, 'u');
const ALTER = new RegExp(`\\b(?:${ALTERS})(?!\\p{L})`, 'u');

const SALES = '(?:pedido|orden|domicilio|compra|cita|reserva|reservacion|turno|cotizacion|mesa)';
/** «Otro pedido», «quiero hacer un pedido», «quiero pedir» */
const ANOTHER = new RegExp(`\\b(?:otr[oa]|nuev[oa]) ${SALES}\\b|\\b${SALES} (?:nuev[oa]|aparte)\\b|\\b(?:hacer|hago|hacerte|hacerles|pedir|montar|tomar) (?:un|una|mi) ${SALES}\\b|\\b(?:quier|quisier|dese|necesit|vo|para|pued|podri)\\p{L}* (?:a )?(?:pedir|ordenar|comprar|reservar|agendar|separar|cotizar)\\b`, 'u');
const WANTS = '(?:quier\\p{L}*|quisiera\\p{L}*|deseo|deseamos|necesito|dame|deme|regal[ae]me|vendeme|mandame|enviame|traeme|ponme|(?:me|nos) (?:das|regalas|vendes|mandas|envias|traes|pones|preparas|reservas|agendas|separas|apartas|puedes \\p{L}+|podrias \\p{L}+))';
/** «Quiero saber», «quiero mi pedido», «necesito la factura»: of what they have. */
const NOT_BUYING = '(?! (?:por favor )?(?:(?:que (?:me|nos) )?(?:saber|preguntar|consultar|confirm\\p{L}*|ver|rastrear|dig\\p{L}*|inform\\p{L}*)|(?:el|la|los|las|un|una)? ?(?:estado|numero|factura|recibo|informacion|ayuda|asesor\\p{L}*|persona|reembolso|devolucion|comprobante|total|saldo)|(?:mi|mis|el|la) (?:pedido|orden|domicilio|compra|cita|reserva|plata|dinero)|hablar|pagar|transferir))';
const BUYS = new RegExp(`\\b${WANTS}(?!\\p{L})${NOT_BUYING} \\p{L}|\\b${WANTS}(?!\\p{L}) \\d`, 'u');
/** «2 hamburguesas dobles porfa» */
const ITEMS = /\b(?:\d{1,2}|una?|dos|tres|cuatro|cinco|seis) (?!min|hora|dia|persona|pregunta|duda|momento|consulta|asesor|factura|copia|foto|favor|cosa|vez|mil\b|pesos|de\b|cambio)\p{L}{4,}/u;
/** What they have, or how it goes. */
const THEIRS = /\b(?:pedi(?:dos?|mos)?|pendientes?|total|orden|compra|cita|reserva|domiciliari[oa]|factura|deb[oe]|saldo|pag\p{L}*|transfer\p{L}*|consign\p{L}*|comprobante|lleg\p{L}*|demor\p{L}*|tard[ao]|salio|viene|va|estado|cuando|confirm\p{L}*|archivo adjunto)\b/u;
/** «¿Qué hamburguesas tienen?», «¿cuánto vale la pizza?»; «¿cuánto es?» is about what they already asked for. */
const ASKS_THE_STORE = /\b(?:tienen?|venden?|manejan?|ofrecen?|hay|menu|carta|catalogo|precios?|horarios?|abren|cierran|atienden|promocion(?:es)?)\b|\bcuant[oa]s? (?:valen?|cuestan?|es|son) (?:el|la|los|las|una?|cada) \p{L}/u;
const GREETS = /^[^\p{L}]*(?:hola|buen[oa]s?)\b[^?]{0,40}$/u;

const BOOKS = /\b(?:citas?|reserva\p{L}*|reserv(?:ar|ame|eme)|agend\p{L}*|turno|mesa para)\b/u;
const QUOTES = /\b(?:cotiz\p{L}*|presupuesto)\b/u;
const ORDERS = /\b(?:pedido|orden|domicilio|pedir|ordenar|comprar|compro)\b/;
const AN_HOUR = /\ba las? \d|\b\d{1,2} ?[ap]\.? ?m\b/;

function kindIn(flat: string): ClosingKind | null {
  if (BOOKS.test(flat)) return 'booking';
  if (QUOTES.test(flat)) return 'quotation';
  if (ORDERS.test(flat)) return 'order';
  // «Quiero un corte mañana a las 3» may be either.
  return ITEMS.test(flat) && !AN_HOUR.test(flat) ? 'order' : null;
}

function startsNew(flat: string): boolean {
  const change = CHANGE.exec(flat);
  if (ANOTHER.test(flat) && !ALTER.test(flat)) return true;
  if (!change) return BUYS.test(flat) || ITEMS.test(flat);
  // «Quiero 2 hamburguesas y agrégale una gaseosa», never «quiero agregar 2 gaseosas»
  return !ALTER.test(flat) && ITEMS.test(flat.slice(0, change.index));
}

/** The question of the store was about what exists: «¿Lo cambio a 3?», «¿cuál es la nueva dirección?». */
const offersChange = (said: string): boolean => (plain(said).match(/[^.!?\n]*\?/g) ?? []).some((question) => ALTER.test(question) || CANCELS.test(question));

/** `talk` (oldest first) ends with the last message of the customer. */
export function wishOf(talk: Talk): Wish {
  let aim: Wish['aim'] = null;
  let kind: ClosingKind | null = null;
  /** They asked for something: what they change next is that. */
  let drafting = false;
  let before = '';
  for (const { role, content } of talk) {
    const text = String(content ?? '');
    if (role !== 'user') {
      // It was made, or a person follows it: that one is over.
      if (claimedClosings(withoutQuestions(text)).length > 0 || promisesPerson(text)) {
        aim = null;
        kind = null;
        drafting = false;
      }
      before = text;
      continue;
    }
    const flat = plain(text).normalize('NFC');
    if (!/[\p{L}\d]/u.test(flat)) continue;
    if (CANCELS.test(flat)) {
      aim = 'change';
      drafting = false;
    } else if (startsNew(flat)) {
      aim = 'new';
      drafting = true;
      kind = kindIn(flat) ?? kind;
    } else if (drafting) {
      kind = kindIn(flat) ?? kind;
    } else if (CHANGE.test(flat) || offersChange(before)) {
      aim = 'change';
    } else if (onlyThanks(text)) {
      aim = null;
    } else if (aim !== 'change') {
      if (!claimedClosings(before).length && gaveSaleData(text, before)) {
        aim = 'new';
        drafting = true;
      } else {
        // «Hola», «¿qué hamburguesas tienen?»: nothing of what they have.
        aim = !THEIRS.test(flat) && (GREETS.test(flat) || ASKS_THE_STORE.test(flat)) ? 'new' : null;
      }
    }
  }
  return { aim, kind };
}

/**
 * The records the text has to be compared with. What the customer wants new is
 * not judged against a booking when they order, nor against what was made more
 * than half an hour ago: there, like in an empty chat, nothing is made yet.
 */
export function inPlay<T extends Pick<KnownRecord, 'kind' | 'number' | 'fresh' | 'recent'>>(records: readonly T[], { aim, kind }: Wish, created: ReadonlySet<ClosingKind> = new Set()): readonly T[] {
  if (aim !== 'new') return records;
  const isFresh = (record: T): boolean => records.some((other) => other.kind === record.kind && other.number === record.number && (other.fresh ?? other.recent ?? false));
  const kept = records.filter((record) => created.has(record.kind) || ((!kind || kind === record.kind) && isFresh(record)));
  return kept.length === records.length ? records : kept;
}

/** The text gives the number of one that was set aside: then it is about that one. */
export const namesSetAside = (text: string, records: readonly KnownRecord[], kept: readonly KnownRecord[]): boolean =>
  namesKnown(text, records.filter((record) => !kept.includes(record)));
