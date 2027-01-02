import { COURTESY, DATUM, plain } from './workflow-agent-closing.logic';
import { ANY_MONEY, sameWord, words } from './workflow-agent-facts.logic';

/**
 * Review r13 of QUI-1547 (M1) · With nothing created the AI still has to offer
 * hours («mañana hay cupo a las 10 y a las 3»), repeat the one the customer
 * asked for while it asks what it lacks («claro, mañana a las 3. ¿Cuál es tu
 * nombre?») and say how long a delivery takes. Each one is known by ALL its
 * words: one that is not of an offer («te lo aparté», «tu cita», «listo») and
 * the sentence is judged like any other. Pure: nothing here reads the database.
 */
const DAYS = '(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)';
const MONTHS = '(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)';
export const TIMES = new RegExp(
  [
    '\\b(?:a |de |desde |hasta |entre )?las? \\d{1,2}(?::\\d\\d)?(?: ?[ap]m\\b)?(?!\\d| (?:son|suman?|valen?|cuestan?|serian|(?:te )?(?:quedan|salen|quedarian|saldrian) (?:en|a|por)(?! [a-z]))\\b)',
    '\\b\\d{1,2}:\\d\\d(?: ?[ap]m\\b)?|\\b\\d{1,2} ?[ap]m\\b',
    '\\b(?:en|de|por) la (?:manana|tarde|noche)\\b|\\bal? medio ?dia\\b',
    `\\b(?:(?:el|este|proximo|para|pasado) )*(?:hoy|manana|${DAYS})\\b(?: \\d{1,2}\\b(?!:))?(?: de ${MONTHS}\\b)?`,
    `\\b(?:el )?\\d{1,2} de ${MONTHS}\\b`,
  ].join('|'),
  'g',
);

/** «Hay cupo», «tengo», «está disponible», «te puedo dar»: it can be taken, nobody took it. */
const AVAILABLE = new RegExp(
  '\\b(?:(?:ya )?no )?(?:(?:hay|tenemos|tengo|contamos con|quedan|solo queda|queda(?= (?:(?:un|una|el|la) )?(?:cupo|espacio|turno|mesa|libre|disponib)))\\b|(?:te |le )?(?:puedo|podemos|podria(?:mos)?) (?:dar|ofrecer)(?:te|le)?\\b|(?:te|le) (?:ofrezco|ofrecemos)\\b' +
    '|(?:ya )?(?:esta|estan|estamos) (?:libres?|disponibles?|ocupad[oa]s?|llen[oa]s?)\\b|disponibles?\\b|libres?\\b)',
  'g',
);
/** The only other words an offer has, besides the ones of the chat. */
const OF_AN_OFFER =
  /^(?:cupos?|espacios?|horas?|horarios?|turnos?|citas?|mesas?|disponibilidad|disponibles?|libres?|opcion(?:es)?|siguientes?|est[oa]s|esa|ese|unic[oa]s?|solo|solamente|tambien|ademas|pero|aun|todavia|entonces|claro|si|que|para|personas?|con|en|de|a|y|o|e|u|por|los|las|el|un|una|unos|unas|entre|desde|hasta|momento|ahora|dia|am|pm|lamentablemente)$/;
/** Of this customer: then it is not an offer any more. */
const TAKEN =
  /\b(?:tus?|sus?|ti|usted|contigo|tuy[oa]s?|suy[oa]s?|list[oa]s?|todo|nombre|(?:la|el|esta) (?:cita|reserva|mesa|cupo|turno|espacio) (?:de |para )?(?:ti|usted)|(?!ocupad|comid|bebid|sabad)\p{L}{3,}(?:ad|id)[oa]s?)\b/u;

/** «Tenemos la cita mañana a las 3», «ya hay cita»: told of the one they asked for, unless they asked whether there is. */
const HAS_IT = /\b(?:tenemos|tengo|hay) (?:la|el) |\bya (?:hay|tenemos|tengo)\b|\b(?:hay|tenemos|tengo) (?:una )?(?:cita|reserva|turno)\b(?! (?:disponible|libre))|\b(?:hay|tenemos|tengo) (?:a |de )?[^,;]*\d[^,;]* (?:cita|reserva|turno)$|\bhay (?:cita|reserva|turno)$/;
const ASKS_IF_THERE_IS = /\b(?:hay|tienen?|horarios?|disponib\p{L}*|cupos?|que horas?)\b/u;

const isAvailable = (flat: string): boolean => new RegExp(AVAILABLE.source).test(flat);

/** «Mañana tenemos disponible a las 10 am y a las 3 pm», «a esa hora ya no hay cupo». */
function offersHours(flat: string, heard: readonly string[], asked: string): boolean {
  if (!isAvailable(flat) || TAKEN.test(flat) || (HAS_IT.test(flat) && !ASKS_IF_THERE_IS.test(asked))) return false;
  const rest = flat.replace(ANY_MONEY, ' ').replace(AVAILABLE, ' ').replace(TIMES, ' ');
  return words(rest).every((word) => /^\d+$/.test(word) || OF_AN_OFFER.test(word) || (word.length > 3 && heard.some((other) => sameWord(other, word))));
}

/** It asks for something the sale cannot be made without, not «¿algo más?» nor «¿con cuánto pagas?». */
const STILL_LACKS = new RegExp(`\\b(?:${DATUM}|quien|cuant[oa]s|profesional|sede|persona|especialista|servicio|mascota|vehiculo|placa)\\b`);
const ALL_SET = /\b(?:pagas|pagar|pagaras)\b|\balgo\b/;
export const stillLacks = (questions: readonly string[]): boolean =>
  questions.some((question) => STILL_LACKS.test(question) && !COURTESY.test(question) && !ALL_SET.test(question));

/** «3 pm», «3:00», «a las tres» → the hour and the day, to compare them. */
const HOURS: Readonly<Record<string, string>> = { una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9', diez: '10', once: '11', doce: '12' };
const withDigits = (flat: string): string => flat.replace(/\b(a las? )(una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\b/g, (_all, at: string, hour: string) => at + HOURS[hour]);
const momentsOf = (flat: string): string[] =>
  (withDigits(flat).match(TIMES) ?? []).flatMap((time) => words(time).filter((word) => (/^\d+$/.test(word) && word !== '00') || new RegExp(`^(?:hoy|manana|pasado|${DAYS}|${MONTHS})$`).test(word)));
const OF_A_REQUEST = /^(?:citas?|reserva|turno|mesa|cupo|entonces|claro|si|seria|para|personas?|en|de|del|a|al|y|o|por|el|la|los|las|un|una|am|pm|hora|dia|que)$/;

/** «Mesa para 4 hoy a las 8 pm»: word by word, what the customer asked for. */
function repeatsRequest(flat: string, asked: string): boolean {
  if (TAKEN.test(flat)) return false;
  const moments = momentsOf(flat);
  const said = momentsOf(asked);
  const theirs = words(asked);
  if (!moments.length || !moments.every((moment) => said.includes(moment))) return false;
  return words(flat.replace(TIMES, ' ')).every((word) => OF_A_REQUEST.test(word) || theirs.some((other) => sameWord(other, word)));
}

const HOW_LONG =
  /\b(?:llegan?|(?:se )?(?:demoran?|tardan?|tarda|toman?)|es|son)(?: (?:de|en|entre|aproximadamente|unos|como))* \d+(?: (?:a|y|o) (?:unos )?\d+)? (?<unit>dias?(?: habiles)?|min(?:utos)?|horas?)\b/;
const OF_A_DELIVERY = /^(?:envios?|domicilios?|entregas?|tiempos?|aproximadamente|normalmente|generalmente|maximo|por|lo|general|el|los|las|la|a|al|hasta|para|en|de|y|claro|si|nivel|nacional|ciudad|municipio|otras?|ciudades|barrio|zona)$/;
const ASKS_DELIVERY = /\b(?:cuando|cuanto|tiempo|demora\p{L}*|tarda\p{L}*|llegan?|envian?|envios?|domicilios?)\b/u;

/** «A Cali llega en 2 a 3 días hábiles»: of every delivery there, when that was asked. */
function tellsDeliveryTime(flat: string, asked: string): boolean {
  const match = HOW_LONG.exec(flat);
  if (!match || !ASKS_DELIVERY.test(asked)) return false;
  const rest = words(flat.replace(match[0], ' '));
  const theirs = words(asked);
  const isPlace = (word: string): boolean => theirs.some((other) => other.length > 2 && sameWord(other, word));
  // «Llega en 30 minutos», of nothing in particular, reads as an order on its way.
  return rest.some((word) => /^(?:envio|domicilio|entrega)s?$/.test(word) || isPlace(word)) && rest.every((word) => OF_A_DELIVERY.test(word) || isPlace(word));
}

export interface Offered {
  /** What the chat and the tools said. */
  heard: string;
  /** The last thing the customer wrote. */
  asked: string;
  /** The text asks for what the sale lacks. */
  lacks: boolean;
  /** The customer already gave the data of the sale: a delivery time reads as the one of their order. */
  gave: boolean;
}

/**
 * `flat`: a sentence without its question, its greetings nor its «perfecto».
 * `whole`: the same one with them («listo para mañana a las 3» is a yes).
 */
export function onlyOffers(flat: string, whole: string, { heard, asked, lacks, gave }: Offered): boolean {
  const theirs = plain(asked);
  if (/\blist[oa]s? (?:para|con|a las?)\b/.test(whole)) return false;
  return offersHours(flat, words(heard), theirs) || (lacks && repeatsRequest(flat, theirs)) || (!gave && tellsDeliveryTime(flat, theirs));
}
