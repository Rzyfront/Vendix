import { DATUM, plain, withoutQuestions } from './workflow-agent-closing.logic';
import { ANY_MONEY, words } from './workflow-agent-facts.logic';
import { DONE, IT_IS, WHEN, asksForMoreItems, asksIfRight, repeatsTheChat, saysItIsMade, withoutNames } from './workflow-agent-nothing-made.logic';
import { flatOf, saysItIsGoing } from './workflow-agent-plain-answer.logic';

/**
 * Review r14 of QUI-1547 (M1) · «Resumen de tu pedido:» tells nothing by
 * itself: what it says is in the lines under it. A heading and its lines are
 * ONE block, judged as a whole by what it contains and not by how the heading
 * is worded: with the state of something already made («confirmado», «en
 * camino») it is not a summary; without one, it proposes the sale or repeats
 * it. Pure: nothing here reads the database.
 */
const SENTENCES = /(?<=[.!?…])\s+/;
const withoutMarks = (text: string): string => text.replace(/[*_~]/g, '');
/** «Listo, Ana, », before the heading. */
const AGREES_FIRST =
  /^[^\p{L}\d]*(?:(?:listo|perfecto|excelente|genial|super|(?:muy )?bien|buenisimo|claro(?: que claro)?|ok|okay|vale|de una|entendido|bueno|gracias)(?: \p{L}+)?[^\p{L}\d]*[,.!:…][^\p{L}\d]*)+/u;
const MARKED = /^\s*(?:[-*•·▪◦‣–—]+|\d{1,2}\s?[.)º]|[\p{Extended_Pictographic}\uFE0F\u20E3\u200D]+)\s*(?=[*_]*[\p{L}\d$])/u;
/** «1. », which the gate reads as a sentence of its own. */
const NUMBERED = /^\s*\d{1,2}\s?[.)º]\s+/;
const LABELLED = /^[^\p{L}\d]*(?:\p{L}+ ){0,4}\p{L}+ ?(?:\([^)]*\) ?)?:\s*\S/u;
const COUNTED = /^[^\p{L}\d]*(?:\d|(?:una?|dos|tres|cuatro|cinco|seis)\b(?! (?:persona|asesora?|companer[oa]|domiciliari[oa]|momento|segundo|vez)\b))/u;

/** What only a sale that exists can be; «asada», «rallado» and «limonada» are food. */
const OF_A_SALE =
  /^(?:confirm|agend|reserv|registr|cre|pag|cancel|despach|envi|entreg|prepar|recib|proces|aprob|acept|program|apart|asegur|complet|finaliz|termin|guard|ingres|mont|carg|garantiz|asign|solicit|tramit|valid|verific|gestion|gener|emit|cobr|abon|realiz|efectu|concret|activ|empac|alist|cocin|orden|coordin)(?:ad|id)[oa]s?$/;
const SAYS_HOW_IT_IS = /\b(?:ya|todo|esta|estan|quedo|quedaron|fue|fueron|estado|pedido|orden|compra|domicilio|cita|reserva|turno|mesa|cupo|espacio|pago) ?:? ?$/;
const EACH_DONE = new RegExp(`(?<!\\p{L})${DONE.replace('|pag[oa]|', '|')}`, 'gu');
/** «Marchan:», «te enviamos:», «entró a cocina:»: it is already moving. */
const MOVES = /\b(?:marchan?|salen?|saldran?|llegan?|llegaran?|vienen?|preparamos|enviamos|despachamos|mandamos|llevamos|entregamos|cocinamos)\b/;
/** «Estado: en preparación», «Pago: recibido» */
const ITS_STATE = /\bestado\b|\ben (?:preparacion|proceso|camino|marcha|ruta)\b|\bpago\b.*\brecibid[oa]\b/;
const HAPPENED = /\p{L}{2,}(?:ó|aron|ieron)(?!\p{L})/u;
/** «Resumen de lo que pidió»: the customer's verb, not the store confirming anything. */
const CUSTOMER_ASKED = /(?<!\p{L})lo que (?:usted |tu )?(?:pidi[oó]|solicit[oó]|eligi[oó]|escogi[oó]|indic[oó]|seleccion[oó]|escribi[oó]|mencion[oó]|prefiri[oó]|orden[oó])(?!\p{L})/gu;

const TOTAL = /^[^\p{L}\d]*(?:(?:el|valor) )?total\b/u;

interface Around {
  heard: string;
  /** The questions of the whole text, already `plain`. */
  questions: readonly string[];
  /** A person follows: it repeats what that person confirms. */
  promised?: boolean;
}

/** `text` has the state of something already made. */
function hasState(text: string, { heard, questions }: Around, heading: boolean): boolean {
  if (saysItIsMade(text, questions) || saysItIsGoing(text)) return true;
  const flat = withoutNames(flatOf(text).replace(/\s+/g, ' ').trim(), heard);
  if (ITS_STATE.test(flat) || IT_IS.test(flat.replace(/^[^\p{L}\d]+/u, ''))) return true;
  if (heading && (MOVES.test(flat) || HAPPENED.test(text.toLowerCase().replace(CUSTOMER_ASKED, ' ')))) return true;
  return [...flat.matchAll(EACH_DONE)].some(
    ({ 0: word, index }) => heading || !/(?:ad|id)[oa]s?$/.test(word) || OF_A_SALE.test(word) || SAYS_HOW_IT_IS.test(flat.slice(0, index)),
  );
}

/** A line of the list: a bullet, a number, «Dirección: Calle 5», an amount, a day or something the chat has. */
function isDatum(line: string, heard: string): boolean {
  const flat = plain(withoutMarks(line));
  return MARKED.test(line) || LABELLED.test(flat) || COUNTED.test(flat) || flat.replace(ANY_MONEY, '') !== flat || WHEN.test(flat) || repeatsTheChat(flat, heard);
}

/** Only what the chat already has, also the hours: «mañana a las 4» is not «a las 3». */
function repeats(line: string, heard: string): boolean {
  const flat = plain(withoutMarks(line))
    .replace(new RegExp(`^[^\\p{L}\\d]*(?:\\p{L}+ ){0,3}?(?:${DATUM}|entrega|envio|total)\\b[^:]{0,20}:`, 'u'), ' ')
    .replace(/\b[ap]m\b/g, ' ');
  if (!/[\p{L}\d]/u.test(flat.replace(ANY_MONEY, ' '))) return true;
  const known = words(heard);
  const numbers = words(flat.replace(ANY_MONEY, ' ').replace(/(\d):00\b/g, '$1')).filter((word) => /^\d+$/.test(word));
  return repeatsTheChat(flat, heard) && (!WHEN.test(flat) || numbers.every((number) => known.includes(number)));
}

/** «Listo, Ana. Tu pedido es: 2 hamburguesas» → its heading, and what follows it in the same line. */
function headingOf(line: string, next: string | undefined): { heading: string; inline: string } | null {
  const said = withoutMarks(line).replace(MARKED, '');
  const last = withoutQuestions(said).trim().split(SENTENCES).findIndex((sentence) => /:(?!\/\/|\d)/.test(sentence));
  if (last >= 0) {
    const sentences = withoutQuestions(said).trim().split(SENTENCES);
    const at = sentences[last].search(/:(?!\/\/|\d)/);
    return { heading: sentences[last].slice(0, at + 1), inline: sentences.slice(last).join(' ').slice(at + 1).trim() };
  }
  // «📝 *Resumen de tu pedido*», over the bullets
  return /^[^\p{L}]*(?:resumen|detalles?)\b[^.!?]*$/u.test(plain(said)) && next !== undefined && MARKED.test(next) ? { heading: said, inline: '' } : null;
}

const A_SUMMARY = new RegExp(`\\b(?:resumen|resum\\p{L}+|detalles?|pedido|orden|compra|encargo|cita|reserva|turno|cotizacion|datos|est[oe]s?|as[ií]|entonces|lo que|seria[n]?|llevas?|tengo|tenemos)\\b`, 'u');

/** «Tu pedido», «resumen de la cita», «pedido confirmado»: of this customer, not «los pedidos salen así». */
const OF_THEIRS = /^[^\p{L}]*(?:pedido|orden|compra|cita|reserva)\b|\b(?:tu|su|el|la) (?:\p{L}+ )?(?:pedido|orden|compra|domicilio|encargo|cita|reserva|turno|cotizacion)\b|\bresumen\b/u;

export interface Summary {
  /** The sentences of the blocks that may leave as they are, as the gate splits them. */
  lines: string[];
  /** Some block has the state of something already made. */
  told: boolean;
}

/** The blocks of `text`: each one leaves whole, or is not a summary. */
export function summaryIn(text: string, around: Around): Summary {
  const proposed = !!around.promised || asksIfRight(around.questions) || asksForMoreItems(around.questions);
  const lines = text.split('\n');
  const out: string[] = [];
  let told = false;
  for (let i = 0; i < lines.length; i += 1) {
    let next = i + 1;
    // «Resumen de tu pedido:», an empty line and then the list.
    while (next < lines.length && !lines[next].trim()) next += 1;
    const found = headingOf(lines[i], lines[next]);
    if (!found) continue;
    const heading = flatOf(found.heading).replace(AGREES_FIRST, '');
    if (!A_SUMMARY.test(heading)) continue;
    const saidHeading = found.heading.slice(found.heading.length - heading.length);
    const block: string[] = [];
    const own: string[] = [];
    /** Each sentence of a line is a datum, or is judged on its own. */
    const take = (line: string): boolean => {
      const sentences = line.replace(NUMBERED, '').split(SENTENCES);
      const data = sentences.filter((sentence, at) => {
        const said = withoutQuestions(sentence);
        return /[\p{L}\d]/u.test(said) && (isDatum(said, around.heard) || (at === 0 && NUMBERED.test(line)));
      });
      if (!data.includes(sentences[0])) return false;
      block.push(...data.map(withoutQuestions));
      own.push(...data);
      return true;
    };
    const written = lines[i].split(SENTENCES);
    const first = written.slice(Math.max(written.findIndex((sentence) => sentence.includes(found.heading.trim().slice(-6))), 0));
    let end = i;
    if (found.inline && !take(found.inline)) continue;
    // The gate reads the heading and what follows it in its sentence as one.
    if (found.inline) own[0] = first[0];
    else own.push(first[0]);
    for (let at = found.inline ? i + 1 : next; at < lines.length && !(at > i + 1 && lines[at - 1].includes('?')); at += 1) {
      // The total may go after an empty line.
      if (!lines[at].trim() && TOTAL.test(plain(lines[at + 1] ?? ''))) continue;
      if (!lines[at].trim() || !take(lines[at])) break;
      end = at;
    }
    if (!block.length) continue;
    if (hasState(saidHeading, around, true) || block.some((line) => hasState(withoutMarks(line), around, false))) {
      told ||= OF_THEIRS.test(heading);
      continue;
    }
    if (!proposed && !block.every((line) => repeats(line, around.heard))) continue;
    out.push(...own);
    i = end;
  }
  return { lines: out, told };
}
