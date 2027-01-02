import { DATUM, DEPENDS, HOW_TO_BUY, NOT_MADE_YET, REASSURES, asksCustomer, plain, promisesPerson, withoutQuestions } from './workflow-agent-closing.logic';

export { REASSURES };

/**
 * Review r5 (M1) · A flow that must close the sale and created nothing decides
 * by the state of the turn, not by a list of forbidden words: an answer leaves
 * only when it asks something, promises a person (both checked before) or is
 * recognised here as information or courtesy. Anything else is corrected once
 * and then goes to a person. Pure: nothing here reads the database.
 */
export type PlainAnswer =
  /** Prices, hours, what the store sells, how to order, what it could not do. */
  | 'informs'
  /** Greetings and goodbyes, or nothing besides a question. */
  | 'courtesy'
  /** «¡Listo Ana!»: after the customer gave their data it reads as done. */
  | 'agrees'
  /** Nothing tells what it is. */
  | 'unclear'
  /** Says that something of this customer is done or on its way. */
  | 'claims';

/** «Tu dirección», «tu pregunta»: not what the customer buys. */
const NOT_BOUGHT = `(?:${DATUM}|datos|mensaje|pregunta|duda|interes|preferencia|paciencia|comprension|confianza|casa|tiempo|zona|ciudad|factura|cuenta|saldo|deuda|puntos|gusto|dia|noche|compras?|pedidos?|orden|ordenes|domicilio|encargo|entrega|envio|citas?|reservas?|reservacion|turno|mesa|cupo|cotizacion|presupuesto|solicitud)`;
/** The kitchen and the road: said even next to a question, it is already going. */
const GOING: readonly RegExp[] = [
  /\b(?:en|a) (?:la )?cocina\b/,
  /\ben (?:camino|marcha|ruta)\b/,
  /\b(?:marchando|para alla)\b/,
  /\bya (?:te )?(?:l[oa]s? )?(?:enviamos|despachamos|preparamos|alistamos|mandamos|pasamos|pedimos)\b/,
  /\bya (?:va|van|sale|salen|salio|salieron)\b/,
  /\b(?:enviamos|despachamos|mandamos) (?:ya|ahora mismo|enseguida)\b/,
  /\bl[oa]s? (?:esta|estan|estoy|estamos) (?:ya )?(?:preparando|alistando|empacando|cocinando|despachando|enviando)\b/,
  // «Va por la 80»: where the delivery is.
  /\b(?:va|van|viene|vienen) (?:ya )?por (?:la|el) (?:\d|calle|carrera|cra|avenida|autopista|barrio|puente|centro)/,
];
/** «El pan lo horneamos cada mañana»: how it is made, for everyone. */
const HOW_IT_IS_MADE =
  ' (?:con \\d+ ?(?:g|gr|gramos|kg|ml|onzas?)\\b|cada (?:dia|manana)\\b|todos los dias\\b|a diario\\b|en casa\\b|a mano\\b|a la (?:parrilla|plancha|brasa)\\b|al (?:carbon|horno|momento)\\b)';
/** Told of this sale as something that already happened, or is happening. */
const HAPPENED: readonly RegExp[] = [
  ...GOING,
  /\b(?:ya|te|se) l[oa]s? (?!pued|pod|quier|recomiend|recomend|cuent|explic|muestr|describ|ofrec|compart|ense|dig|dej|tom|anot|apunt|sirv|agreg|sum|tra(?:e|en)\b|ten)\p{L}+/u,
  /\bl[oa]s? (?:envi|mand|despach|entreg|prepar|alist|llev|pas|ped|registr|apart|separ|agend|reserv|program|confirm|cre|mont|orden|encarg|proces|ingres|empac|cocin)(?:amos|imos|aremos|iremos|o)\b(?! (?:todos los dias|a diario|cada|a domicilio|con|en casa|a mano|a la|al|siempre|calientes?|frescos?|frescas?)\b)/,
  /\b(?:te|l[oa]s?) tenemos (?:ya )?(?:list|separad|apartad|en preparacion)/,
  /\b(?:enviamos|preparamos|alistamos|despachamos|registramos|apartamos|separamos)\s+(?:ya\s+)?(?:\d|una?\b|dos\b|tres\b|todo\b)/,
  new RegExp(`\\b(?:he|hemos|acabo de|acabamos de)\\s+(?!encontr|busc|revis|consult|entend|selecc|vist|mir|le[ií]d|pens|anot|apunt|agreg)\\p{L}{4,}(?!\\s+(?:tus?|el|la|los)\\s+${NOT_BOUGHT}\\b)(?!\\p{L})`, 'u'),
  /\bqued(?:a|an|as|o|aron|aste)\s+(?:(?:ya|todo|muy|bien)\s+)*(?:list|pedid|confirmad|registrad|agendad|reservad|separad|apartad|hech|cread|montad|program|asegurad|en firme)/,
  /\b(?:pued\p{L}* (?:pasar a )?(?:recoger|reclamar)l[oa]s? (?:ya|en \d|ahora)|ya pued\p{L}* (?:pasar|venir|esperar|recoger|reclamar))/u,
  // «El cupo de las 3 es tuyo»
  /\b(?:es|son|sera|seran) (?:ya )?(?:tuy|suy)[oa]s?\b/,
  // «Ya tienes tus hamburguesas», «Van tus hamburguesas», «Tus hamburguesas llegan pronto»
  new RegExp(`\\b(?:ya|van?|salen?|vienen?|llegan?|marchan?|(?:envi|despach|prepar|alist|empac|cocin|mand)(?:amos|ando)) (?:(?:tienes|van?|estan?|salen?|en camino) )?tus? (?!${NOT_BOUGHT}\\b)\\p{L}+`, 'u'),
  new RegExp(`\\btus? (?!${NOT_BOUGHT}\\b)\\p{L}+ (?:\\p{L}+ )?(?:ya|llegan?|salen?|(?:estan?|van?) (?:en camino|saliendo|list|confirmad|siendo))\\b(?! (?:en|por|a) \\$)`, 'u'),
];
const DONE_FOR_YOU: readonly RegExp[] = [
  ...GOING,
  /\b(?:ya|te|se) l[oa]s? (?!pued|pod|quier|recomiend|recomend|cuent|explic|muestr|describ|ofrec)\p{L}+/u,
  new RegExp(
    '\\bl[oa]s? (?!podemos|tenemos|vendemos|hacemos|manejamos|ofrecemos|sabemos|lamentamos|sentimos|recomendamos)(?:\\p{L}+(?:amos|emos|imos)|envio|mando|paso|preparo|llevo|aparto|separo|alisto)\\b' +
      `(?!(?<=(?:^|[,;] ?)[^\\p{L}]*(?:el|la|los|las) (?:\\p{L}+ ){1,4}l[oa]s? \\p{L}+)${HOW_IT_IS_MADE})`,
    'u',
  ),
  /\b(?:te|l[oa]s?) tenemos (?:ya )?(?:list|separad|apartad|en preparacion)/,
  new RegExp(`\\btus?\\s+(?!(?:(?:nuev[oa]|otr[oa]|anterior|ultim[oa]|actual|proxim[oa])\\s+)?${NOT_BOUGHT}\\b)\\p{L}+`, 'u'),
  /\bqued(?:o|aron|aste)\s+(?!agotad|sin\b|pendient|cancelad|atent|a la orden|al pendiente)/,
  /\bqued(?:a|an|as)\s+(?:(?:ya|todo|muy|bien)\s+)*(?:list|pedid|confirmad|anotad|apuntad|registrad|agendad|reservad|separad|apartad|para\b|hecho|(?:el|este|hoy|manana)\b|a las? \d)/,
  new RegExp(`\\b(?:he|hemos|acabo de|acabamos de)\\s+\\p{L}{4,}(?!\\s+(?:tus?|el|la|los)\\s+${NOT_BOUGHT}\\b)(?!\\p{L})`, 'u'),
  /\b(?:enviamos|preparamos|alistamos|despachamos|llevamos|registramos|anotamos|apartamos|separamos)\s+(?:ya\s+)?(?:\d|una?\b|dos\b|tres\b|todo\b)/,
  /\bpued\p{L}* (?:pasar a )?(?:recoger|reclamar)l[oa]s?\b/u,
  /\bya pued\p{L}* (?:esperar|recoger|reclamar) (?:tu|el|la)\b/u,
  // «El cupo de las 3 es tuyo»
  /\b(?:es|son|sera|seran) (?:ya )?(?:tuy|suy)[oa]s?\b/,
];
/** In the first person the accent tells «pasé» from «para que pase». */
const I_DID_IT = new RegExp(
  '(?<!\\p{L})(?:pasé|anoté|apunté|registré|envié|mandé|pedí|hice|dejé|monté|aparté|separé|agendé|reservé|programé|confirmé|creé|tomé|despaché|encargué|ordené|solicité|procesé|ingresé|agregué|añadí|puse)' +
    `(?!\\s+(?:tus?|el|la|los)\\s+(?:${NOT_BOUGHT}|dirección|teléfono|número|cédula)(?!\\p{L}))(?!\\p{L})`,
  'u',
);
/** «En 40 minutos», «para la Calle 5»: of this delivery, unless it talks about all of them. */
const THIS_DELIVERY: readonly RegExp[] = [
  /\ben (?:(?:unos|aproximadamente|menos de|como|maximo) )*\d+ (?:min|hora)/,
  /\b(?:para|a|hacia) (?:la |el )?(?:calle|carrera|cra|cll?|avenida|av|diagonal|transversal)\b/,
];
const PRICED = /\b(?:cuesta|cuestan|vale|valen|precios?|costo|valor|tarifa|gratis|promocion|descuento)\b|\b(?:esta|estan|va|sale|salen|queda|quedan|desde|son) (?:en |a )?\$\s?\d/;
const IN_GENERAL =
  /\b(?:domicilios|envios|entregas|pedidos|normalmente|generalmente|usualmente|promedio|suelen?|tardan?|demoran?|tiempo)\b/;
/** Said when the sale is over: it wishes something, it tells nothing. */
const FAREWELLS =
  'buen provecho|(?:que )?(?:l[oa]s? )?disfrut(?:es?|en|al[oa]s?)(?: mucho)?(?: (?:de )?(?:tu|su|la|el) (?:comida|almuerzo|cena|desayuno|compra|dia|tarde|noche))?|' +
  'a (?:ti|usted|ustedes)(?: por (?:(?:preferir|elegir|escoger|escribir|confiar|comprar|contactar|visitar)\\p{L}*|(?:tu|su) (?:compra|pedido|preferencia|confianza|visita|mensaje)))?(?=[^\\p{L}\\d]*(?:$|[,.;!]))';
const FAREWELL = new RegExp(`(?<!\\p{L})(?:${FAREWELLS})(?!\\p{L})`, 'gu');

const COURTESIES = new RegExp(
  [
    FAREWELLS,
    'hola|hi|hello',
    'tomate (?:tu|el) tiempo(?: que necesites)?|(?:con calma|sin afan)(?=[^\\p{L}\\d]*$)|aqui (?:estoy|estamos|te espero|te esperamos)(?=[^\\p{L}\\d]*$)',
    'que pena(?: contigo| con (?:usted|ustedes))?(?=[^\\p{L}\\d]*(?:$|[,.;!]))',
    'buen[oa]s? (?:dias?|tardes?|noches?)|buenas',
    '(?:muchas |mil )?gracias(?: a (?:ti|usted))?(?: por (?:pagar|escribir|contactar|preferir|avisar|esperar|comunicar|visitar|tu (?:mensaje|interes|paciencia|comprension|confianza))\\p{L}*)?',
    '(?:con|es un|un) (?:mucho )?(?:gusto|placer)|encantad[oa]|que (?:bueno|gusto|alegria)[^,;:]*',
    'a la orden|de nada|para servirte|bienvenid[oa]s?(?: a .*)?',
    '(?:feliz|lindo|linda|excelente) (?:dia|tarde|noche|semana|fin de semana|ano)|(?:que )?(?:tengas|pases|estes)(?: un| una)?(?: muy)? (?:buen|feliz|lind|excelent|bien)\\p{L}*(?: (?:dia|tarde|noche|semana))?',
    'hasta (?:luego|pronto)|chao|adios|saludos',
    '(?:quedo|quedamos|estoy|estamos|aqui estoy|aqui estamos) (?:muy )?(?:atent[oa]s?|aqui|pendientes?|a la orden|para (?:ayudar|servir|atender|lo que (?:necesit|quier|dese))\\p{L}*).*',
    'te esperamos(?: pronto)?(?=[^\\p{L}\\d]*$)',
    '(?:lo )?(?:siento|sentimos|lamento|lamentamos)(?: mucho)?|disculpa\\p{L}*|perdon\\p{L}*',
    'claro(?: que claro)?|por supuesto|entiendo',
    '(?:y )?(?:si (?:necesitas|tienes|quieres|deseas)|cualquier) (?:algo|alguna?|cosa|duda|inquietud|ayuda|pregunta|otra)[^,;:]*(?:, ?(?:me|nos|aqui|con gusto)[^,;:]*)?',
  ]
    .map((phrase) => `(?:${phrase})`)
    .join('|')
    .replace(/^/, '(?<!\\p{L})(?:')
    .replace(/$/, ')(?!\\p{L})'),
  'gu',
);
const AGREES = /(?<!\p{L})(?:todo )?(?:sure|great|perfect|of course|list[oa]|(?<!(?:es|son) )hecho(?! (?:en casa|a mano)(?!\p{L}))|perfecto|excelente|genial|super|de una|vale(?! (?:(?:entre|desde|unos|como|solo|aproximadamente|alrededor de|mas o menos) )?(?:\$|\d))|ok|okay|de acuerdo|entendido|bueno|buenisimo|(?<=^[^\p{L}]*)(?:muy )?bien|(?<=[,;!.] ?)(?:muy )?bien(?= *(?:[,;.!]|$)))(?!\p{L})/gu;
/** A name may stay after them: «¡Hola, Ana María!». */
const NAME_WORDS = 2;

const SAYS_NO = /\b(?:no|nunca|tampoco|ningun\p{L}*|lamentablemente|agotad[oa]s?|cancelad[oa]s?)\b/u;
const OF_THE_STORE =
  /\b(?:tenemos|tengo|manejamos|ofrecemos|vendemos|hay|aceptamos|contamos con|abrimos|abre|cerramos|cierra|atendemos|trabajamos|hacemos|somos|soy|ubicad[oa]s?|nos encuentras|(?:estamos|quedamos|nos encontramos) en (?:(?:la|el|todo el) )?(?:calle|carrera|cra|cr|cll?|avenida|av|diagonal|transversal|barrio|centro|local|sector|plaza|parque|autopista|via|vereda|km|kilometro)|horarios?|incluyen?|contienen?|traen?|vienen?|miden?|pesan?|disponibles?|garantia|https?:|www\.|hasta las \d)|\brecib(?:imos|o) .*\b(?:pagos?|efectivo|tarjetas?|transferencias?|nequi|daviplata)\b/;
const YOU_CAN = /\b(?:pued\p{L}*|podrias?|podemos)\b/u;
const WRITE_US = /^[^\p{L}]*(?:escribe|envia|cuenta(?! con (?:ello|eso)\b)|dime|dinos|manda|haz|visita|entra|elige|escoge|avisa|llama|mira|consulta)/u;
/** «Transfiere 42 mil al Nequi 301…»: where the money goes. */
const PAY_HERE = /^[^\p{L}]*(?:paga|transfiere|consigna)\b.*\b(?:nequi|daviplata|bancolombia|cuenta|llave|pse)\b|^[^\p{L}]*(?:al?|por|en) (?:la )?(?:nequi|daviplata|bancolombia|cuenta|llave)\b[^\p{L}\d]*\d{6,}[^\p{L}\d]*$/u;
/** «Solo efectivo o transferencia al Nequi», «al Nequi 301…, a nombre de Omeiro»: how the store is paid, and no other word. */
const PAID_BY =
  /^[^\p{L}]*(?:(?:solo|solamente|unicamente|por ahora|en|con|por|al?|la|el|o|y|e|cuenta|llave|pago|contra ?entrega|contraentrega|numero|\d{6,}) ?[^\p{L}\d]*)*(?:efectivo|transferencias?|nequi|daviplata|bancolombia|pse|tarjetas?|datafono)\b(?:[^\p{L}\d]*(?:efectivo|transferencias?|consignacion|nequi|daviplata|bancolombia|pse|tarjetas?|datafono|credito|debito|ahorros|corriente|en|con|por|al?|la|el|o|y|e|cuenta|llave|numero|\d{6,})(?![\p{L}\d]))*(?:[^\p{L}\d]*a nombre de (?:\p{L}+[ .]*){1,5})?[^\p{L}\d]*$/u;
const I_TELL_YOU = /\b(?:te (?:ayud|cuent|explic|recomiend|recomend|compart)\p{L}*|ayudarte|te dejo (?:el|la|los|las|nuestr\p{L}*))\b/u;
export const SAVED = new RegExp(
  `(?:registr|anot|guard|actualiz|recib|tom)\\p{L}*\\s+(?:tus?|el|la|los)\\s+(?:${DATUM}|datos|mensaje|pregunta|solicitud)\\b`,
  'u',
);
const ACCOUNT = /\btu (?:saldo|deuda|factura|cuenta)\b|\btus puntos\b|\bla factura\b|\b(?:debes|debe)\b/;
/** «La talla M queda ajustada», «Se lava a mano»: about the product, not about this customer. */
const IN_ITSELF = /^[^\p{L}]*(?:el|la|los|las|es[eao]s?|est[eao]s?|nuestr[oa]s?|cada|tod[oa]s|se|es|son|tambien|ademas)\b/u;
const OF_THIS_MOMENT = /\b(?:ya|ahora|te|contigo|hoy|manana|a las? \d|list[oa]s?|\p{L}{2,}(?:ad|id)[oa]s para)\b/u;

/** `plain` reads «sí» as «ya»; here «sí los tenemos» must not be «ya los tenemos». */
export const flatOf = (text: string): string => plain(text.normalize('NFC').toLowerCase().replace(/(?<!\p{L})sí(?!\p{L})/gu, 'claro'));

/** What is left of a sentence (already `plain`) without its greetings and thanks. */
export const withoutCourtesy = (flat: string): string => flat.replace(COURTESIES, ' ');
/** …nor its «listo», «perfecto», «entendido». */
export const withoutAgreement = (flat: string): string => withoutCourtesy(flat.replace(REASSURES, ' ')).replace(AGREES, ' ');

/** Is the match only possible, denied or waiting for the customer? */
function notYet(before: string, after: string): boolean {
  return (
    DEPENDS.test(before) ||
    HOW_TO_BUY.test(before) ||
    NOT_MADE_YET.test(before) ||
    /\bno\b|\b(?:pued|podr|podem|quier|dese)\p{L}*[^,;]*$|\bpara \p{L}+[aei]r(?:te|l[oa]s?)?\b|\b(?:me|nos) (?:confirm|env|d)\p{L}*/u.test(before) ||
    /^[^,;]*?\b(?:si|cuando|una vez|apenas|en cuanto|tan pronto|hasta que|al (?:confirmar|pagar|recibir))\b/.test(after)
  );
}

const says = (pattern: RegExp, sentence: string): boolean => {
  const match = pattern.exec(sentence);
  return !!match && !notYet(sentence.slice(0, match.index), sentence.slice(match.index + match[0].length));
};

/** «Ya lo enviamos», «te lo despachamos», «registré tu pedido»: this sentence tells it as done, whatever is next to it. */
export function saysItHappened(sentence: string): boolean {
  const lower = sentence.normalize('NFC').toLowerCase();
  const flat = flatOf(lower).replace(REASSURES, ' ').replace(FAREWELL, ' ');
  return promisesNotice(flat) || HAPPENED.some((pattern) => says(pattern, flat)) || says(CLOSED_IT, lower) || closedAlready(lower);
}

function sentenceSays(lower: string, item: boolean, existing: boolean): PlainAnswer | 'item' | null {
  const whole = flatOf(lower).replace(REASSURES, ' ');
  const flat = whole.replace(FAREWELL, ' ');
  if (flat !== whole && !/\p{L}{3}/u.test(flat)) return 'courtesy';
  if (!/\p{L}{3}/u.test(flat)) return null;
  if (promisesNotice(flat)) return 'claims';
  if (DONE_FOR_YOU.some((pattern) => says(pattern, flat)) || says(I_DID_IT, lower)) return 'claims';
  if (!PRICED.test(flat) && !IN_GENERAL.test(flat) && THIS_DELIVERY.some((pattern) => says(pattern, flat))) return 'claims';
  const polite = flat.replace(COURTESIES, ' ');
  const rest = polite.replace(AGREES, ' ');
  const words = rest.match(/\p{L}+|\d+/gu) ?? [];
  const agrees = rest !== polite;
  if (words.length <= NAME_WORDS && rest !== whole && !/\d|(?:ad|id)[oa]s?\b/.test(rest)) return agrees ? 'agrees' : 'courtesy';
  // With something already created, «ya no lleva gaseosa» or «son 3» talk about it.
  const itself = existing ? /^[^\p{L}]*(?:el|la|los|las|nuestr[oa]s?|cada)\b(?!.*\b(?:ya|ahora)\b)/u : IN_ITSELF;
  const denies = SAYS_NO.test(rest) && !(existing && /\bya no\b|\bcancelad|\b(?:sin|no lleva|no va)\b/.test(rest));
  if (
    denies ||
    [PRICED, OF_THE_STORE, YOU_CAN, WRITE_US, PAY_HERE, PAID_BY, I_TELL_YOU, SAVED, ACCOUNT, DEPENDS].some((pattern) => pattern.test(rest)) ||
    IN_GENERAL.test(rest) ||
    (itself.test(rest) && !agrees && !OF_THIS_MOMENT.test(rest.replace(/\bcada manana\b/g, ' ')))
  ) {
    return 'informs';
  }
  // «Hamburguesa doble: $24.000» of a list; «Listo, 2 hamburguesas, $42.000» is not one.
  if (!agrees && /\$\s?\d/.test(rest)) return 'item';
  if (item) return 'item';
  return agrees ? 'claims' : 'unclear';
}

/**
 * What a text is when it neither asks the customer nor promises a person.
 * `existing`: the chat already has an order, booking or quotation.
 */
export function plainAnswer(text: string, existing = false): PlainAnswer {
  const found = new Set<PlainAnswer | 'item'>();
  let listed = false;
  for (const line of text.normalize('NFC').toLowerCase().split(/\n+/)) {
    const bullet = /^\s*(?:[-*•·▪✔✅]|\d+[.)])\s+\S/u.test(line);
    for (const sentence of line.split(/(?<=[.!?…])\s+/)) {
      const said = sentenceSays(withoutQuestions(sentence), bullet || listed, existing);
      if (said) found.add(said);
      // «Tenemos:» and the lines under it.
      listed = said === 'informs' ? /:\s*$/.test(sentence) : listed && said === 'item';
    }
  }
  if (found.has('claims')) return 'claims';
  // «¡Perfecto! 2 hamburguesas $42.000»: agreed and priced, with nothing to answer.
  const agreed = found.has('agrees');
  if (found.has('unclear')) return agreed ? 'claims' : 'unclear';
  if (found.has('informs')) return 'informs';
  if (found.has('item')) return agreed ? 'claims' : 'informs';
  return agreed ? 'agrees' : 'courtesy';
}

/** «Listo, ya está en cocina. ¿Algo de tomar?»: the question does not undo what it says. */
export function saysItIsGoing(text: string): boolean {
  return flatOf(text)
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => withoutQuestions(sentence))
    .some((sentence) => GOING.some((pattern) => says(pattern, sentence)));
}

/** «Te avisamos cuando salga»: of an order that is already being made. */
const TELLS_WHEN_IT_LEAVES =
  /\bte (?:l[oa] )?avis\p{L}*\b[^.!?\n]*\b(?:cuando|apenas|en cuanto|tan pronto|si)\b[^.!?\n]*\b(?:salga|vaya|domiciliari[oa]|repartidor\p{L}*|mensajer[oa]|en (?:camino|la puerta)|este (?:list[oa]|afuera|en)|llegue (?:tu|el|la) (?:pedido|orden|domicilio))\b/u;
/** «Apenas salga el domiciliario te aviso» */
const WHEN_IT_LEAVES_TELLS = /\b(?:cuando|apenas|en cuanto|tan pronto)\b[^.!?\n]*\b(?:domiciliari[oa]|repartidor\p{L}*|mensajer[oa])\b[^.!?\n]*\bte (?:l[oa] )?avis/u;
const promisesNotice = (sentence: string): boolean => (TELLS_WHEN_IT_LEAVES.test(sentence) || WHEN_IT_LEAVES_TELLS.test(sentence)) && !/\bno\b|\bdisponib/.test(sentence);

/** Information the store sends, or checks it made: nothing is closed by them. */
export const INFORMATION = 'menu|carta|catalogo|link|enlace|fotos?|imagen(?:es)?|lista|informacion|precios?|ubicacion|disponibilidad|inventario|mensaje';
const CLOSED_IT = new RegExp(
  '(?<!\\p{L})(?:registré|pasé|pedí|monté|aparté|separé|agendé|reservé|programé|confirmé|creé|despaché|encargué|ordené|solicité|procesé|ingresé|envié|mandé)' +
    `(?!\\s+(?:que|con)\\b)(?!\\s+(?:(?:tus?|el|la|los|las|nuestr[oa]s?)\\s+)?(?:${NOT_BOUGHT}|${INFORMATION}|dirección|teléfono|número|cédula|menú|catálogo|información|ubicación)(?!\\p{L}))(?!\\p{L})`,
  'u',
);
/** Said as finished: a question after it («¿con salsas?») does not undo it. */
const CLOSED_ALREADY: readonly RegExp[] = [
  // «Ya metimos tu orden al sistema», «Quedas en lista»
  /\bya (?!anot|apunt|tom|recib|tenem|vimos|revis|leimos|sabem|consult|busc|encontr)\p{L}+[aei]mos (?:tu|su|el|la) (?:pedido|orden|compra|domicilio|encargo|cita|reserva|reservacion|turno|cotizacion)\b/u,
  /\bquedas? (?:ya )?en (?:la )?lista\b(?! de espera)/,
  /\b(?:ya|todo) (?:(?:te|todo|ya) )?(?:quedo|quedaron|quedaste)\b(?! (?:agotad|sin\b|pendient|cancelad|anotad|apuntad|poc|solo\b|en \$))/,
  /\bquedo todo\b(?! (?:anotad|apuntad))|\bya esta todo\b(?! para\b)/,
  /\bya (?:te )?(?:l[oa]s? )?(?:registramos|pedimos|montamos|apartamos|separamos|agendamos|reservamos|programamos|confirmamos|creamos|procesamos|encargamos|ordenamos)\b/,
  /\b(?:ya|todo) (?:(?:esta|estan|todo) )+(?:list|hech|pedid|registrad|confirmad|procesad|encargad|montad)[oa]s?\b(?! para\b)/,
];
const closedAlready = (sentence: string): boolean =>
  CLOSED_ALREADY.some((pattern) => says(pattern, flatOf(sentence))) || says(CLOSED_IT, sentence.toLowerCase());

/** «Ya lo registré. ¿Con salsas?», «Te avisamos cuando salga. ¿Algo de tomar?» */
export function saysItIsClosed(text: string): boolean {
  const asksDatum = (plain(text).match(/[^.!?\n]*\?/g) ?? []).some((question) => new RegExp(`\\b${DATUM}\\b`).test(question));
  return text
    .normalize('NFC')
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => withoutQuestions(sentence))
    .some((sentence) => closedAlready(sentence) || (!asksDatum && promisesNotice(flatOf(sentence))));
}

/** Every sentence, besides greetings, is a price or how the store works. */
export function givesFacts(text: string): boolean {
  const told = text
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => withoutCourtesy(flatOf(withoutQuestions(sentence)).replace(REASSURES, ' ')))
    .filter((flat) => (flat.match(/\p{L}+/gu) ?? []).length > NAME_WORDS);
  return told.length > 0 && told.every((flat) => PRICED.test(flat) || OF_THE_STORE.test(flat));
}

/** The customer only says thanks or goodbye: «¡Listo Ana, feliz noche!» closes nothing. */
export function onlyThanks(text: string): boolean {
  const flat = plain(text);
  return (
    /\b(?:gracias|chao|adios|hasta luego)\b/.test(flat) &&
    !flat
      .replace(COURTESIES, ' ')
      .replace(/\b(?:muy amable|igualmente|bendiciones)\b/g, ' ')
      .match(/\p{L}{2}|\d/u)
  );
}

/**
 * With nothing created nor waiting: may `text` leave? `thanked`: the customer
 * had only said thanks, so agreeing with them gives nothing for done.
 */
export function unbackedAnswer(text: string, thanked = false, existing = false): 'claims' | 'unclear' | null {
  if (!text) return null;
  const promised = promisesPerson(text);
  if (promised || asksCustomer(text)) return saysItIsGoing(text) || (!promised && saysItIsClosed(text)) ? 'claims' : null;
  const answer = plainAnswer(text, existing);
  if (answer === 'claims') return 'claims';
  if (thanked || answer === 'informs' || answer === 'courtesy') return null;
  return answer === 'agrees' ? 'claims' : 'unclear';
}
