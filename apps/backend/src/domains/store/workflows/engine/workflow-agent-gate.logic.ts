import { workflowCapability } from '@common/workflows/contract';
import {
  ClosingKind,
  DEPENDS,
  KnownRecord,
  asksCustomer,
  names,
  namesKnown,
  nextIndex,
  numberAt,
  plain,
  promisesPerson,
  questionClauseOf,
  readsAsClosed,
  unprovenClosings,
  withoutQuestions,
} from './workflow-agent-closing.logic';
import {
  ANY_MONEY,
  BEING_MADE,
  CLOCK,
  IN_A_WHILE,
  TAKES_A_WHILE,
  KIND_WORDS,
  MONEY,
  NOT_STARTED,
  OVER,
  READY,
  ToldRecord,
  WAITS_ITS_TURN,
  WEEKDAYS,
  aheadOfTheOrder,
  asIfOrdered,
  clauseBefore,
  amountsIn,
  anotherWhen,
  numberOf,
  sameAmount,
  sameTime,
  sameWord,
  saysNothingOwed,
  toldOf,
  withoutAddress,
  withoutDate,
  words,
  wrongQuantity,
} from './workflow-agent-facts.logic';
import { REASSURES, SAVED, flatOf, givesFacts, onlyThanks, plainAnswer, saysItIsClosed, saysItIsGoing, unbackedAnswer, withoutCourtesy } from './workflow-agent-plain-answer.logic';
import { listsData, requestsData, withBullets, withoutRequests } from './workflow-agent-requests.logic';
import { BEFORE_MAKING_IT, BEFORE_MAKING_IT_ASKS, addsItems, asksForMoreItems, asksIfRight, givesForMade, onlyAgrees, onlyTakesItems, putsTogether, repeatsItems, saleKindOf, saysItIsMade } from './workflow-agent-nothing-made.logic';
import { deniesMoneyOwed, paidTold, saysStillOwed, thanksForProof, toldOfPaying } from './workflow-agent-paid.logic';
import { givenBack, promisesBack } from './workflow-agent-refund.logic';
import { stillLacks } from './workflow-agent-offers.logic';
import { CatalogPrice, offersAnotherPrice } from './workflow-agent-prices.logic';
import { summaryIn } from './workflow-agent-summary.logic';
import { Wish, inPlay, namesSetAside, wishOf } from './workflow-agent-aim.logic';
import { leavesIt, asksToWait, gaveEverything, gaveSaleData, nothingMore, refuses, saysItCannot } from './workflow-agent-sale-data.logic';

/**
 * Review r6 of QUI-1547 (M1) · The only gate for what the AI says to a
 * customer: answers, templates and hand-off messages. A recent order, a real
 * number or an approval that waits do not open it. Each sentence leaves only if
 *  - a tool of THIS turn did what it says,
 *  - a query of THIS turn returned the record and no datum of the sentence is another one,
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
  /** Before the last message the customer had already given the data of a sale. */
  gaveBefore?: boolean;
  /** What they want, read from the whole talk; absent: from the last two messages. */
  wish?: Wish;
  /** Today in the store, YYYY-MM-DD. */
  today: string;
  /** DINERO · What the products named in the chat cost in the catalog; absent: nobody looked them up. */
  catalog?: readonly CatalogPrice[];
  /** What the owner and the people of the store wrote: a price there is authorized. */
  store?: string;
  /** What was said since the last sale; absent: the last two messages. */
  talk?: string;
}

export interface GateStop {
  kind: ClosingKind | null;
  /** `claims`: gives something for done. `unclear`: nothing tells what it is. */
  reason: 'claims' | 'unclear';
  /** DINERO · It gives for received a payment that is not saved. */
  payment?: boolean;
  /** DINERO · It gives for done a refund, a discount or an exchange that nobody made. */
  refund?: boolean;
  /** DINERO · It offers a product at another price than the one of the catalog. */
  price?: boolean;
  /** Review r20: the exact sentence that was stopped, to tell the AI which one. */
  said?: string;
}
/** The sentence being judged, so the stop can quote it. */
interface Judged {
  sentence?: string;
}

const SENTENCES = /(?<=[.!?…])\s+|\n+/;
/** «3 p. m.» is not the end of a sentence, unless another one starts: «a las 9 a. m. y a las 11 a. m. ¿Cuál?». */
const tidy = (text: string): string =>
  text.normalize('NFC').replace(/(\d\s*)([ap])\.?\s?m\b(\.?)/giu, (all: string, hour: string, half: string, dot: string, at: number, whole: string) => {
    const goesOn = /^[ \t]*[\p{Ll},;]/u.test(whole.slice(at + all.length));
    return `${hour.trim()} ${half}m${goesOn ? '' : dot}`;
  });

// ── What the customer wants ────────────────────────────────────────────────

const ONLY_ASKING = /\b(?:quier\p{L}*|quisiera|dese[oa]|necesito) (?:saber|preguntar|consultar|confirmar)\b|\botra (?:pregunta|duda|consulta)\b/gu;
const WANTS =
  /\b(?:quier\p{L}*|quisiera|dese[oa]|necesito|me (?:das|regalas|vendes|mandas|envias|traes|pones|preparas|reservas|agendas|separas|apartas)|dame|deme|regal[ae]me|mandame|enviame|traeme|pon(?:me|le|ga\p{L}*)?|agreg\p{L}*|anad\p{L}*|adicion\p{L}*|sum(?:a|ar|e)\p{L}*|inclu[iy]\p{L}*|cambi\p{L}*|modific\p{L}*|actualiz\p{L}*|corr[ei][gj]\p{L}*|cancel\p{L}*|anul\p{L}*|quit\p{L}*|sac(?:a|ar)\p{L}*|muev\p{L}*|mover\p{L}*|corre(?:r|la|lo|me)\p{L}*|pas(?:a|ar|e)(?:me|l[oa]s?|mel[oa])|reprogram\p{L}*|aplaz\p{L}*|adelant\p{L}*|reemplaz\p{L}*|agend\p{L}*|reserv(?:ar|ame|eme)\p{L}*|mejor|otr[oa]s?|tambien|ademas|en vez|en lugar|ya no|sin|equivo\p{L}*|no (?:quiero|puedo|voy|va|alcanzo)|(?:puede|podria) ser|(?:puedo|podria) (?:ir|llegar|pasar)|(?:se puede|y|que tal) (?:para )?(?:el )?(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana))\b|\b(?:que|y) sean?\b|\b(?:\d+|una?|dos|tres|cuatro|cinco|seis)\s+(?!min|hora|dia|persona|pregunta|duda|momento)\p{L}{4,}|\ba las? \d|\b(?:calle|carrera|cra|avenida|diagonal|transversal)\b.*\d/u;
const ABOUT_STATUS =
  /\b(?:cuanto|cuando|donde|demora\p{L}*|tarda\p{L}*|lleg\p{L}*|estado|como va|ya (?:salio|viene|va|esta)|numero|que pedi|a que hora)\b/u;

/** The customer asks for something new or another thing, or answers what the store asked. */
export function wantsSomething(asked: string, saidBefore = ''): boolean {
  const flat = plain(asked).replace(ONLY_ASKING, ' ');
  if (WANTS.test(asksToWait(asked) ? flat.replace(/\b(?:dame|deme)\b/g, ' ') : flat)) return true;
  return !asksToWait(asked) && asksCustomer(saidBefore) && !onlyThanks(asked) && !ABOUT_STATUS.test(flat);
}

/** «Quiero el estado de mi pedido», «necesito que me digan cómo va»: they only want to know. */
const ASKS_FOR_IT =
  /\b(?:quier\p{L}*|quisiera|dese[oa]|necesito|dame|deme|regal[ae]me|me (?:das|regalas|dices|confirmas|(?:puedes|podrias|pueden) (?:dar|decir|confirmar|regalar)))\s+(?:(?:ver|revisar|mirar|rastrear|conocer|tener|que|me|nos|diga[ns]?|digas|cuente[ns]?|informe[ns]?|confirme[ns]?|por favor|el|la|los|las|un|una|del|de) )*(?:estado|informacion|info|detalles?|numero|total|valor|como va|(?:mi|mis) \p{L}+)(?!\p{L})/gu;
const MY_RECORD = /\b(?:mi|el|la) (?:pedido|orden|compra|domicilio|cita|reserva) (?:de|con) (?:\d+|una?|dos|tres) \p{L}+|\b(?:\d+|dos|tres) (?:pedidos|ordenes|citas|reservas)\b/gu;
const SAYS_NO = /^[^\p{L}]*no\b/u;

/**
 * With the record just read, asking for it («quiero saber de mi pedido») or
 * giving the number the store asked for is not asking for something else.
 */
export function asksForMore(asked: string, saidBefore: string, known: readonly KnownRecord[]): boolean {
  let flat = plain(asked).normalize('NFC');
  for (const { number } of known) flat = flat.split(plain(number)).join(' ');
  if (WANTS.test(flat.replace(ONLY_ASKING, ' ').replace(MY_RECORD, ' ').replace(ASKS_FOR_IT, ' '))) return true;
  // «¿Lo cambio a 3?» → «Sí»
  const questions: readonly string[] = plain(saidBefore).match(/[^.!?\n]*\?/g) ?? [];
  const offered = questions.some((question) => WANTS.test(question.replace(ASKS_FOR_IT, ' ')));
  return offered && !SAYS_NO.test(flat) && !onlyThanks(asked) && asksCustomer(saidBefore);
}

const OF_A_SALE = /\b(?:pedi\p{L}*|orden|compra|domicilio|cita|reserva|turno|cotizacion|qued\p{L}*|direccion|lleg\p{L}*|demor\p{L}*)\b/u;
const ASKS_ABOUT = /\?|^[^\p{L}]*(?:(?:hola|buen[oa]s)[^\p{L}]+(?:(?:dias|tardes|noches)[^\p{L}]+)?)?(?:y |de |para |en )?(?:que|cual(?:es)?|como|cuant[oa]s?|tienen?|traen?|hay|es|son|vienen?)\b/u;

/** «¿De qué es la carne?»: a short answer to it («Carne de res 100 %») informs. */
function asksAboutProducts(ctx: GateContext, text: string, existing: boolean): boolean {
  const flat = plain(ctx.asked);
  return (
    ASKS_ABOUT.test(flat) &&
    !OF_A_SALE.test(flat) &&
    // «Sí, 100 % de res»: `plain` would read that «sí» as «ya». How this order is paid is saved, not a product.
    !(existing && (ABOUT_STATUS.test(flat) || /\bpag(?:o|a|ar|as|an|ue)\b/.test(`${flat} ${flatOf(text)}`) || ONE_MORE.test(flatOf(text)) || /\b(?:ya|ahora)\b/.test(flatOf(text)))) &&
    !wantsSomething(ctx.asked, ctx.saidBefore) &&
    !/^[^\p{L}\d]*(?:\d+|dos|tres|cuatro|cinco|seis)\b/u.test(plain(text))
  );
}

/** «¿Dónde quedan?», «¿llegan a Envigado?», «¿cuánto demora el envío?» */
const ASKS_WHERE = /\b(?:donde|en que (?:parte|lugar|barrio)) (?:(?:es|esta|estan|queda) (?:la tienda|el local|ubicad\p{L}*)|quedan|se (?:ubican|encuentran)|los encuentro)(?!\p{L})|\b(?:su|la) (?:direccion|ubicacion) (?:de la tienda|del local)\b/u;
const ASKS_REACH = /\b(?:llegan|cubren|entregan|envian|despachan|van) (?:a|al|hasta|en|por|todo)\b|\bhacen (?:domicilios?|envios?|entregas?)\b/;
const ASKS_HOW_LONG = /\bcuant[oa]s? (?:dias?|horas?|tiempo)?(?: |\b)(?:es |el |la |se )*(?:demora|tarda|dura|toma)\p{L}*|\bcuanto (?:es|seria) el tiempo\b|\ben cuanto (?:tiempo )?(?:llega|sale)/u;
const ASKS_HOURS = /\bhorarios?\b|\b(?:a|hasta|desde) que horas?\b|\bque dias\b|\b(?:abren|cierran|atienden|abiertos)\b/;
const WEEK_DAYS = '(?:de |los? |el )*(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|festivos)';
const AN_HOUR = '(?:las? )?\\d{1,2}(?: \\d\\d)?(?: [ap]m)?';
/** Review r23 (m6) · «Lunes a sábado de 8 a. m. a 6 p. m.», already without signs. */
const WEEK_HOURS = new RegExp(`^(?:claro )?(?:(?:y )?${WEEK_DAYS}(?: (?:a|y) ${WEEK_DAYS})* (?:de |desde )?${AN_HOUR} (?:a|hasta) ${AN_HOUR}(?: |$))+$`);
const NEXT_TO =
  '(?:(?:al |en )?frente (?:a|al|de|del)|(?:al|en el) lado (?:de|del)|diagonal (?:a|al)|cerca (?:de|del|a|al)|junto (?:a|al)|detras (?:de|del)|a (?:una?|dos|tres|\\d+) (?:cuadras?|calles?) (?:de|del)|(?:dentro|adentro) (?:de|del)|sobre la)';
const SAYS_WHERE = new RegExp(`^(?:claro )?(?:(?:estamos|quedamos|nos encontramos|(?:la tienda|el local) (?:queda|esta))(?: ubicad[oa]s)? )?${NEXT_TO} \\p{L}`, 'u');
const SAYS_REACH = /^(?:claro )*(?:que claro )?(?:llegamos|cubrimos|entregamos|enviamos|despachamos|hacemos (?:domicilios?|envios?|entregas?)) (?:a|al|hasta|en|por|todo|toda)\b/;
/** «Segundo piso», «local 12» */
const WHICH_DOOR = /^(?:(?:primer|segundo|tercer|\d+) piso|local \d+|(?:en el )?(?:barrio|sector|centro comercial) \p{L}[\p{L} ]*)$/u;
/** «En la Calle 10 # 43-12», already without signs. */
const A_STREET = /^(?:claro )?(?:(?:(?:estamos|quedamos|nos encontramos)(?: ubicad[oa]s)? )?en )?(?:la |el )?(?:calle|carrera|cra|cr|cll?|avenida|av|diagonal|transversal) \d+ ?[a-z]?(?: (?:sur|norte|este|oeste|bis|con|n|no|numero|\d+ ?[a-z]?))*$/;
const onlyWords = (text: string): string => withoutCourtesy(flatOf(text)).replace(/[^\p{L}\d]+/gu, ' ').trim();
/** «El Poblado», as a name is written. */
const A_PLACE = /^\s*(?!(?:Tu|Ya|Listo|Lista|Pedido|Orden|Confirmad[oa]|Enviad[oa]|Entregad[oa])(?!\p{L}))\p{Lu}[\p{L}.]*(?: (?:de|del|la|las|los|el|\p{Lu}[\p{L}.]*))*[\s.!]*$/u;
/**
 * Review r15 (m3) · «En la Calle 10 # 43-12, El Poblado, al lado del Éxito»: only
 * the address of the store. The one saved of the customer is not it.
 */
function givesAddress(sentence: string, ctx: GateContext): boolean {
  const clean = onlyWords;
  const [street, ...rest] = sentence.split(',').filter((part) => /[\p{L}\d]/u.test(part));
  if (!street || !A_STREET.test(clean(street))) return false;
  const said = words(street);
  if (ctx.known.some(({ saved }) => withoutAddress(said, saved?.address).length < said.length)) return false;
  return rest.every((part) => A_PLACE.test(part) || ((SAYS_WHERE.test(clean(part)) || WHICH_DOOR.test(clean(part))) && !OF_THIS_ONE.test(clean(part))));
}
/** Of this customer or of this moment: that is not how the store works. */
const OF_THIS_ONE = /\b(?:tus?|sus?|te|ti|l[oa]s?(?= (?:tenemos|llevamos|enviamos|entregamos))|ya|ahora|hoy|ayer|enseguida|pronto|casa|apartamento|apto|pedido|orden|compra)\b|\b(?:calle|carrera|cra|diagonal|transversal|avenida) \d|(?<!la )\bmanana\b/;

/**
 * Review r11 (m3) · It answers what the customer asked about the store: where
 * it is, where it delivers, how long it takes. Not with the data of a sale
 * given and nothing created: there «40 minutos» reads as an order on its way.
 */
function answersAboutStore(sentence: string, ctx: GateContext, existing: boolean, wants: boolean): boolean {
  if (wants && existing) return false;
  if (!existing && (ctx.gaveBefore || gaveSaleData(ctx.asked, ctx.saidBefore))) return false;
  const asked = plain(ctx.asked);
  const clean = (text: string): string => withoutCourtesy(text).replace(/[^\p{L}\d]+/gu, ' ').trim();
  const flat = clean(flatOf(sentence));
  if (ASKS_WHERE.test(asked) && givesAddress(sentence, ctx)) return true;
  if (ASKS_HOW_LONG.test(asked) && ONLY_TIME.test(withoutName(flat, ctx).replace(/^claro /, ''))) return true;
  if (ASKS_HOURS.test(asked) && WEEK_HOURS.test(flat)) return true;
  if (OF_THIS_ONE.test(flat) || [...flat.matchAll(CLOCK)].length > 0 || flat.replace(IN_A_WHILE, '') !== flat) return false;
  const answers = (part: string): boolean =>
    (ASKS_WHERE.test(asked) && (SAYS_WHERE.test(part) || WHICH_DOOR.test(part))) || (ASKS_REACH.test(asked) && SAYS_REACH.test(part));
  // «…y la cocina empezó»: each part on its own.
  const parts = flatOf(sentence).split(/[,;:]|\by (?=(?:el|la|los|las)\b|\p{L}+(?:[aei]mos|ando|iendo)\b)/u).map(clean).filter((part) => part && part !== 'claro');
  return parts.some(answers) && parts.every((part) => answers(part) || givesFacts(part));
}

/**
 * Review r18 (m2) · «Sí, puedes recogerlo en la tienda. ¿Qué deseas pedir?»: with
 * nothing created it only says that it can be done, when they asked it or the
 * text still asks what they want. «Ya puedes recogerlo» is another thing.
 */
const MAY_PICK_UP = /^(?:claro )?(?:(?:tambien|si) )*(?:(?:l[oa]s? )?(?:puedes|podrias) (?:(?:pasar|venir) (?:a|por) )?(?:recog|reclam|retir)er?(?:ar)?(?:l[oa]s?)?|(?:l[oa]s? )?(?:puedes|podrias) (?:recoger|reclamar|retirar)|se puede recoger)(?: (?:aqui|directamente|sin problema))*(?: en (?:la tienda|el local|nuestr[oa] \p{L}+|el punto|la sede|el mostrador))?$/u;
const ASKS_PICK_UP = /\b(?:pued\p{L}*|podria\p{L}*|se puede|hay (?:como|forma)|tienen?)\b[^.!]*\b(?:recog|reclam|retir|pasar por)\p{L}*/u;
const ASKS_WHAT = /\b(?:que|cual(?:es)?)\b[^?]*\b(?:pedir|ordenar|llevar|comprar|pides|llevas|antoj\p{L}*|provoca)\b/u;
const mayPickUp = (sentence: string, ctx: GateContext, questions: readonly string[]): boolean =>
  MAY_PICK_UP.test(onlyWords(sentence)) && ((ASKS_PICK_UP.test(plain(ctx.asked)) && !ctx.gaveBefore) || questions.some((question) => ASKS_WHAT.test(question)));

/** Review r19 (m1) · «Te puedo ayudar con el menú, precios o tu pedido»: only what it can help with, and nothing told of it. */
const HELPS_WITH =
  /^(?:claro )?(?:(?:te|le) (?:puedo|podemos) (?:ayudar|colaborar)|(?:puedo|podemos) (?:ayudar|colaborar)te|(?:te|le) (?:ayudo|ayudamos|colaboro)|(?:estoy|estamos) (?:aqui )?para (?:ayudar|colaborar)te) (?:con|en)(?: (?:con|en|el|la|los|las|un|una|tus?|sus?|nuestr[oa]s?|de|del|y|e|o|u|menu|carta|catalogo|precios?|productos?|servicios?|promociones|horarios?|ubicacion|disponibilidad|informacion|pedidos?|orden|compras?|domicilios?|envios?|citas?|reservas?|cotizacion(?:es)?|pagos?|dudas?|preguntas?))+$/;

/** Review r19 (N1) · «¡Que lo disfrutes!»: of something that is already on its way. */
const ENJOY = /\bdisfrut(?:a|es?|en|al[oa]s?)\b|\bbuen provecho\b/;

/** Review r18 (m3) · «Nuestro equipo ya recibió tu solicitud», «recibimos tu solicitud»: someone is on it. */
const A_REQUEST = '(?:tu|su|la) (?:solicitud|requerimiento)';
const THEY_HAVE_IT = new RegExp(`\\b(?:equipo|cocina|tienda|restaurante|local|asesor\\p{L}*|encargad[oa]) (?:ya |tambien )*(?:recibio|tiene|tomo|registro|esta (?:con|gestionando|procesando|revisando|atendiendo)) (?:ya )?(?:tu|su|la|el) (?:solicitud|requerimiento|pedido|orden)(?!\\p{L})|\\b(?:recibimos|recibi|tenemos|tengo|hemos recibido|tomamos|registramos|procesamos|gestionamos|estamos (?:gestionando|procesando|atendiendo)) (?:ya )?${A_REQUEST}(?!\\p{L})|\\b${A_REQUEST} (?:ya )?(?:fue|ha sido|quedo|esta) (?:ya )?(?:recibid|registrad|tomad|procesad|en)`, 'u');

// ── What the text says was done ────────────────────────────────────────────

/** Verbs that only tell, look up or hand the chat to someone. */
const TELLS =
  /^(?:cuent|cont[oe]|explic|expliqu|recom|compart|muestr|mostr|ofre|ayud|dig|dij|dir|agrad|sugi|suge|recuerd|record|inform|ped|pid|invit|coment|respond|entend|entiend|compren|encontr|encuentr|busc|busqu|revis|vi$|ve[or]|consult|verifi|lei$|leo$|esper|dese|prefier|sient|sent|lament|aclar|equivoc|equivoqu|confund|olvid|escrib|salud|trat|se$|cre[oi]$|habl|interes|gust)/;
const HANDS_OVER = /^(?:pas|comuni|transf|remit|conect|avis|dej|contact|llam)/;
const NOT_VERBS = /^(?:si|ya|cada|nada|asi|aqui|ahi|alli|cafe|te|que|porque|se|pure|pate|consome|bebe|mani|aji|jose|rene|salome|noe|sufle|canape|rose|comite|carne|mi|ti|mano)$/;
/** «Tenemos», «abrimos»: how the store works, not something it just did. */
const STORE_WE =
  /^(?:ten|vend|hac|manej|ofrec|acept|cont|abr|cerr|atend|trabaj|som|est|qued|recib|pod|sab|lament|sent|recom|esper|envi|entreg|llev|despach|us|prepar|agradec|invit|quer|deb|necesit|v|d|fabric|cobr|ayud|encontr|ubic|mand|gram|ram|kilogram|miligram|mism|ultim|proxim|minim|maxim|extrem|suprem|racim)(?:a|e|i)?mos$|^(?:somos|gramos|ramos|kilogramos|miligramos|mismos|ultimos|proximos|minimos|maximos|extremos|supremos|racimos)$/;
const STORE_WE_SALE = /^(?:envi|entreg|llev|despach|prepar)(?:a|e|i)mos$/;
const HOW_STORE_WORKS = /\b(?:al momento|a diario|cada dia|todos los dias|en casa|a mano|a domicilio|a todo el pais|a nivel nacional|siempre)\b/;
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
  { past: true, pattern: new RegExp(`${LEAD}(?<verb>\\p{L}+[éí]|hice|puse)(?!\\p{L})`, 'gu') },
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
      pattern.lastIndex = nextIndex(lower, match.index);
      const verb = plain(match.groups?.verb ?? '');
      const at = match.index + match[0].indexOf(match.groups?.verb ?? '');
      if (TELLS.test(verb) || NOT_VERBS.test(verb) || STATIC.test(verb)) continue;
      if (STORE_WE.test(verb) && !(STORE_WE_SALE.test(verb) && /\b(?:tu|su) (?:pedido|orden|compra|domicilio|encargo)\b/.test(flat) && !HOW_STORE_WORKS.test(flat))) continue;
      if (loose && !existing && !CHANGES.test(verb)) continue;
      if (HANDS_OVER.test(verb) && (PERSON.test(flat) || promisesPerson(sentence))) continue;
      const before = flat.slice(0, at);
      const clause = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';'), before.lastIndexOf(':')) + 1).replace(REASSURES, ' ');
      if (/\b(?:no|nunca|tampoco|aun no|sin)\b/.test(clause) || DEPENDS.test(past ? clause : before)) continue;
      // «Lo cambiamos si nos confirmas»: it waits for the customer.
      if (!past && /^[^.!]*?\b(?:si|cuando|una vez|apenas|en cuanto|hasta que)\b/.test(flat.slice(at + verb.length))) continue;
      found.push(verb);
    }
  }
  if (CHANGE_DONE.test(flat) && !/\b(?:no|si|cuando)\b/.test(flat.replace(REASSURES, ' '))) found.push('cambio');
  return [...new Set(found)];
}

/** What each write lets the AI tell; any other one never proves a change or a sale closing. */
const PROVES: Readonly<Record<string, RegExp>> = {
  'vendix.order.create': /^(?:cre|registr|confirm|mont|gener)/,
  'vendix.quotation.create': /^(?:cre|registr|gener|cotiz|cotic)/,
  'vendix.booking.create': /^(?:cre|registr|agend|reserv|program|apart|separ|confirm)/,
  'vendix.booking.cancel': /^(?:cancel|anul)/,
  'vendix.booking.confirm': /^confirm/,
  'vendix.booking.reschedule': /^(?:reprogram|mov|muev|cambi|aplaz|aplac|adelant)/,
  'vendix.order.apply_coupon': /^(?:aplic|apliqu|descont)/,
};
const CONTACT_DATUM = /\b(?:nombre|apellido|telefono|celular|correo|email|datos|cliente|contacto|perfil)\b/;
const CONTACT_VERB = /^(?:registr|cre|guard|actualiz|actualic|cambi|modific|modifiqu|correg|corrig|corrij|anot|apunt)/;
const SALE_NOUN = /\b(?:pedido|orden|compra|domicilio|encargo|entrega|envio|cita|reserva|reservacion|turno|mesa|cupo|cotizacion|presupuesto)\b/;
const PAYMENT_NOUN = /\b(?:pago|abono|transferencia|consignacion|saldo|cuota|cartera|recibo)\b/;
const PAYMENT_VERB = /^(?:registr|recib|aplic|apliqu|acredit|confirm|abon|pag|proces|realiz|realic|complet|efectu)/;
const SALE_ACTION_VERB =
  /^(?:confirm|agend|reserv|apart|separ|despach|envi|entreg|prepar|cocin|cotiz|cotic|pag|abon|sald|cancel|anul|reprogram|aplaz|aplac|adelant)/;
const SALE_STATE_IN_TEXT =
  /\b(?:confirmad|agendad|reservad|despachad|enviad|entregad|preparad|pagad|cancelad|anulad)[oa]s?\b|\ben (?:camino|cocina|preparacion|ruta)\b/;
const NON_SALE_WRITTEN =
  /\b(?:nota|comentario|observacion|etiqueta|tag|tarea|recordatorio|seguimiento|factura|enlace|link|comprobante|recibo|ticket|pqr|caso|correo|email|mensaje|documento|cupon|descuento|puntos)\b/;

/** True only when `vendix.order.change_status` actually moved the order to shipped/delivered. */
const movedOut = (ctx: GateContext): boolean =>
  ctx.wrote.some(
    ({ capability, args }) =>
      capability === 'vendix.order.change_status' &&
      /^(?:shipped|delivered|finished|completed)$/.test(String(args.status ?? args.state ?? '').toLowerCase()),
  );

function orderStatusVerbMatches(status: string, verb: string): boolean {
  const s = status.toLowerCase();
  if (/cancel|refund/.test(s)) return /^(?:cancel|anul|reembols)/.test(verb);
  if (s === 'shipped') return /^(?:despach|envi|sal|pas|actualiz|actualic|cambi)/.test(verb);
  if (/^(?:delivered|finished|completed)$/.test(s)) return /^(?:entreg|finaliz|complet|termin|actualiz|actualic|cambi)/.test(verb);
  // processing / pending_delivery / created / confirmed: never proves dispatch, delivery or cancellation.
  return /^(?:prepar|proces|confirm|actualiz|actualic|pas|qued|registr)/.test(verb);
}

function wasDone(verb: string, sentence: string, ctx: GateContext): boolean {
  const flat = plain(sentence);
  return ctx.wrote.some(({ capability, args }) => {
    if (PROVES[capability]) return PROVES[capability].test(verb);
    if (capability === 'vendix.order.change_status') {
      const target = String(args.status ?? args.state ?? '');
      return orderStatusVerbMatches(target, verb) && (!/cancel|refund/.test(target) ? !/\d/.test(flat) : true);
    }
    if (capability === 'vendix.envia.create_shipment') {
      return /^(?:cre|gener|registr|emit|despach|envi)/.test(verb) && /\b(?:guia|envio|despacho|transportadora)\b/.test(flat);
    }
    if (capability === 'vendix.customer.update' || capability === 'vendix.customer.create') {
      return (
        CONTACT_VERB.test(verb) &&
        !SALE_ACTION_VERB.test(verb) &&
        CONTACT_DATUM.test(flat) &&
        !SALE_NOUN.test(flat) &&
        !PAYMENT_NOUN.test(flat) &&
        !SALE_STATE_IN_TEXT.test(flat) &&
        !saysItIsGoing(sentence) &&
        !saysItIsClosed(sentence)
      );
    }
    if (REGISTERS_PAYMENT.has(capability)) {
      return PAYMENT_VERB.test(verb) && PAYMENT_NOUN.test(flat) && !CHANGES.test(verb);
    }
    // A note, an invoice, a link…: only proves non-sale verbs naming that artifact, never a sale closing or bare confirmation.
    return (
      workflowCapability(capability)?.kind === 'write' &&
      !CHANGES.test(verb) &&
      !SALE_ACTION_VERB.test(verb) &&
      !SALE_NOUN.test(flat) &&
      !PAYMENT_NOUN.test(flat) &&
      !SALE_STATE_IN_TEXT.test(flat) &&
      !saysItIsGoing(sentence) &&
      !saysItIsClosed(sentence) &&
      NON_SALE_WRITTEN.test(flat)
    );
  });
}

// ── What the text says of a saved record ───────────────────────────────────

/** The only words, besides the saved data, that a sentence about a record may have. */
const PLAIN_TALK = new Set(
  (
    'tu tus su sus pedido orden compra domicilio encargo entrega envio cita reserva reservacion turno cotizacion numero es el la los las lo te de del a al en y con por para que ' +
    'ya esta estan va van sigue queda quedo fue llega llegara llegan llegaran recibes recibiras tiempo demora tarda tomar aproximadamente aproximado aprox unos minutos hora horas hoy ' +
    'manana pronto momento esperamos vemos nos total valor direccion productos producto son tienes tiene lleva incluye listo lista perfecto claro bien servicio dia tarde noche estado ' +
    'hola gracias este esta x pm am comprar preferirnos nuestro nuestra pediste pagas recibir'
  ).split(' '),
);
/** The state each word needs, besides one that is alive for «creado». */
const STATE_WORDS: ReadonlyArray<readonly [word: RegExp, states: readonly string[]]> = [
  [/^(?:confirmad[oa]|aceptad[oa]|aprobad[oa])$/, ['created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'confirmed', 'in_progress', 'arriving', 'attending', 'accepted', 'converted']],
  [/^(?:cread[oa]|registrad[oa]|recibid[oa]|agendad[oa]|reservad[oa]|programad[oa]|hech[oa])$/, ['draft', 'sent', 'pending', 'created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'confirmed', 'in_progress', 'arriving', 'attending', 'accepted', 'converted']],
  [/^(?:preparacion|preparando|proceso|cocina)$/, BEING_MADE],
  [/^sinempezar$/, NOT_STARTED],
  [/^(?:camino|despachad[oa]|enviad[oa]|salio|sale)$/, ['shipped', 'sent']],
  [/^(?:entregad[oa]|finalizad[oa]|terminad[oa])$/, ['delivered', 'finished', 'completed']],
  [/^(?:cancelad[oa]|anulad[oa])$/, ['cancelled', 'refunded']],
  [/^pendiente$/, ['created', 'pending_payment', 'pending_delivery', 'pending', 'draft', 'sent']],
];
/** «Pendiente de preparación» */
const WAITS_TO_BE_MADE = /\bpendiente (?:de|por) (?:(?:la|su) )?(?:preparacion|preparar|ser preparad[oa])\b/g;
/** The sentence says of `record` only what is saved. */
function tellsSaved(sentence: string, record: KnownRecord, ctx: GateContext): boolean {
  const named = names(sentence, record.number);
  const saved = record.saved;
  if (!saved || (!named && !record.recent)) return false;
  let flat = plain(sentence);
  if (named) flat = flat.split(plain(record.number)).join(' ');
  flat = withoutCourtesy(flat).replace(/\bacaba de salir\b/g, ' salio ').replace(WAITS_ITS_TURN, ' sinempezar ').replace(WAITS_TO_BE_MADE, ' sinempezar ').replace(/\bestamos preparando(?:l[oa])?\b/g, ' esta preparando ');
  if (!named && !/\p{L}{2}/u.test(flat)) return false;
  if ((Object.keys(KIND_WORDS) as ClosingKind[]).some((kind) => kind !== record.kind && KIND_WORDS[kind].test(flat))) return false;

  let wrong = false;
  flat = flat.replace(MONEY, (_all, a?: string, b?: string) => {
    if (saved.total === undefined || Math.abs(Number((a ?? b ?? '').replace(/\D/g, '')) - saved.total) > 1) wrong = true;
    return ' total ';
  });
  // How long it takes is not saved: the owner's rules say it.
  if (record.kind === 'order') {
    flat = flat.replace(TAKES_A_WHILE, ' llega ').replace(IN_A_WHILE, ' ').replace(/\b(?:hoy|manana)\b/g, ' ');
    if (!saved.date && OVER.includes(saved.state ?? '')) {
      flat = flat.replace(new RegExp(`\\b(?:ayer|${WEEKDAYS.join('|')})\\b`, 'g'), ' ');
    }
  }
  flat = flat.replace(CLOCK, (...match) => {
    if (record.kind === 'booking' && !(saved.start_time && sameTime(saved.start_time, match as unknown as RegExpMatchArray))) wrong = true;
    return ' ';
  });
  const dated = withoutDate(flat, saved.date, ctx.today);
  if (wrong || dated === null) return false;

  const all = words(dated);
  let said = withoutAddress(all, saved.address);
  // «Lo enviamos a la Calle 5 # 10-20»: where it goes, not that it left.
  if (said.length < all.length && /^[^\p{L}]*(?:claro |list[oa],? )?l[oa] (?:enviamos|llevamos|entregamos) (?:a|en)\b/u.test(dated)) {
    said = said.filter((word) => !/^(?:enviamos|llevamos|entregamos)$/.test(word));
  }
  if (wrongQuantity(said, record)) return false;
  const own = [...(saved.lines ?? []).flatMap((line) => words(line.name)), ...words(saved.notes ?? ''), ...words(ctx.customerName ?? '')].filter(
    (word) => !/^\d+$/.test(word),
  );
  const products = (saved.lines ?? []).flatMap((line) => words(line.name));
  return said.every((word, i) => {
    if (numberOf(word) !== null) {
      const next = said[i + 1] === 'x' ? said[i + 2] : said[i + 1];
      // «Un total de $42.000» counts no product.
      if (word === 'un' && /^(?:total|valor)$/.test(next ?? '')) return true;
      return !!next && products.some((part) => sameWord(part, next));
    }
    const state = STATE_WORDS.find(([pattern]) => pattern.test(word));
    if (state) return !!saved.state && state[1].includes(saved.state);
    if (/^list[oa]$/.test(word) && /^(?:esta|estan|queda|quedo|ya|va)$/.test(said[i - 1] ?? '')) return READY.includes(saved.state ?? '');
    return PLAIN_TALK.has(word) || own.some((part) => sameWord(part, word));
  });
}

// ── What the text says of a record a query of this turn returned ───────────

/** How a record goes («entregado», «salió»): compared with its state, never a change. */
const ITS_STATE =
  /^(?:(?:confirm|acept|aprob|cre|registr|agend|reserv|program|realiz|mont|prepar|proces|empac|despach|envi|entreg|finaliz|complet|termin|culmin|cancel|anul|pag|reembols)ad[oa]s?|recibid[oa]s?|hech[oa]s?|salid[oa]|salio|llego|entrego|despacho|envio|confirmo|registro|creo|cancelo|anulo|(?:entreg|despach|envi)aron|avisamos|aviso)$/;
/** «Lo cancelé», «lo confirmamos»: who writes says they did it. */
const BY_ME = /(?<!\p{L})(?:\p{L}+é|(?:he|hemos|acabo de|acabamos de) \p{L}+)(?!\p{L})/gu;

/** The records read in this turn, each one with everything that is saved of it. */
function readRecords(ctx: GateContext): KnownRecord[] {
  const byNumber = new Map<string, KnownRecord>();
  for (const record of ctx.known.filter(({ read }) => read)) {
    const same = ctx.known.filter((other) => !other.read && other.kind === record.kind && other.number === record.number);
    byNumber.set(`${record.kind} ${record.number}`, {
      ...record,
      saved: Object.assign({}, ...same.map(({ saved }) => saved), record.saved) as KnownRecord['saved'],
    });
  }
  return [...byNumber.values()];
}

/** Every record once: what a query of this turn returned is newer than what the chat had. */
function currentRecords(ctx: GateContext): KnownRecord[] {
  const byNumber = new Map<string, KnownRecord>();
  for (const record of ctx.known.filter(({ read }) => !read)) {
    const key = `${record.kind} ${record.number}`;
    byNumber.set(key, { ...record, saved: { ...byNumber.get(key)?.saved, ...record.saved } });
  }
  for (const record of readRecords(ctx)) byNumber.set(`${record.kind} ${record.number}`, record);
  return [...byNumber.values()];
}

/** «Tienes dos pedidos:», «Estos son tus pedidos:» */
const LISTS = /\b(?:tienes?|hay|encontre|encontramos|veo|aparecen|registras|son)\b[^,;:.]*?\b(?<kind>pedidos|ordenes|compras|citas|reservas|cotizaciones)\b/;

interface ReadTalk {
  told: ToldRecord['told'];
  /** It is surely of a record that was read, and another datum than the saved one. */
  untrue: boolean;
  /** The last record it gives the number of: what follows is about it. */
  last?: KnownRecord;
}

/** What a sentence tells of what was read, each record with its own piece. */
function tellsRead(sentence: string, reads: readonly KnownRecord[], ctx: GateContext, before?: KnownRecord): ReadTalk {
  const nothing: ReadTalk = { told: 'unknown', untrue: false, last: before };
  if (!reads.length) return nothing;
  const lower = sentence.toLowerCase();
  const changed = [...lower.matchAll(BY_ME)].some(([said]) => !words(said).some((word) => TELLS.test(word) || NOT_VERBS.test(word)));
  const acts = changed || actsOf(sentence, true).some((verb) => !ITS_STATE.test(verb));
  const of = (kind: ClosingKind) => reads.filter((record) => record.kind === kind);
  const compare = (text: string, record: KnownRecord): ToldRecord => {
    const same = of(record.kind);
    return toldOf(text, record, { today: ctx.today, customerName: ctx.customerName, how_many: [same.length, same.filter(({ live }) => live).length] });
  };
  const named = reads
    .map((record) => ({ record, at: numberAt(sentence, record.number) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at);
  if (named.length > 0) {
    // «El ORD-1 está en preparación y el ORD-2 va en camino»
    const flat = plain(sentence);
    const told = named.map(({ record, at }, i) => compare(flat.slice(i === 0 ? 0 : at, named[i + 1]?.at), record).told);
    const untrue = told.includes('contradicts');
    return {
      told: untrue ? 'contradicts' : acts || told.includes('unknown') ? 'unknown' : 'agrees',
      untrue,
      last: named.at(-1)?.record,
    };
  }
  const list = LISTS.exec(plain(sentence));
  if (list) {
    const kind = (Object.keys(KIND_WORDS) as ClosingKind[]).find((k) => KIND_WORDS[k].test(list.groups!.kind.replace(/(?:es|s)$/, '')));
    const count = words(sentence).map(numberOf).find((n) => n !== null);
    const same = kind ? of(kind) : [];
    const counted = count !== undefined && count !== null;
    const right = !counted || count === same.length || count === same.filter(({ live }) => live).length;
    if (same.length > (counted ? 0 : 1) && !acts) return { ...nothing, told: right ? 'agrees' : 'contradicts', untrue: !right };
  }
  const live = reads.filter((record) => record.live);
  const latest = /\bultim[oa]\b|\bmas reciente\b/.test(plain(sentence)) ? reads[0] : undefined;
  const record = before ?? latest ?? (live.length === 1 ? live[0] : reads.length === 1 ? reads[0] : undefined);
  if (!record) return nothing;
  const { told, state } = compare(sentence, record);
  return { ...nothing, told: told === 'agrees' && acts ? 'unknown' : told, untrue: told === 'contradicts' && !!state };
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
/** «¿Quieres que la mueva?», «¿Lo cambio a 3?», «¿Cuál hora prefieres?» */
const OFFERS_CHANGE = /\b(?:quieres|deseas|prefieres) que\b|\bl[oa]s? (?:cambi|mov|muev|agreg|sum|quit|cancel|reprogram|dej|hag|pas)\p{L}*\b|\b(?:cual|que hora|que dia)\b.*\b(?:prefier|sirv|queda|gust)\p{L}*|\bprefieres\b/u;
/** «Va una más», «la tercera hamburguesa» */
const ONE_MORE = /\b(?:una?|dos|tres|\d+) (?:mas|adicional(?:es)?)\b|\b(?:segund|tercer|cuart|quint)[oa]?\b/;
const AGREED = /(?:^|[.!,;:¡]\s*)(?:ya|claro|list[oa]|perfecto|por supuesto|con (?:mucho )?gusto|ok|okay|de una|dale|sin problema|no hay (?:problema|lio))(?!\p{L})/u;
const ONLY_WANTS_TO_KNOW = /\b(?:tienen?|venden?|manejan?|hacen|aceptan|reciben|cuant[oa]s?|cuestan?|valen?|precios?|horarios?)\b/;
/** «Pagas $46.000», «la cancelación no tiene costo», «te esperamos»: it counts on the change. */
const COUNTS_ON_IT =
  /\b(?:pagas|pagarias|total|a pagar|quedaria|serian?|(?:cancelacion(?:es)?|cambios?|modificacion(?:es)?|reprogramacion|adicion)(?! de (?:clima|aceite)))\b|\bte (?:atendemos|esperamos|recibimos|lleg\p{L}*)\b|\bnos vemos\b|\bpuedes (?:venir|llegar|pasar)\b/u;

/**
 * Review r7 (M2) · With something saved and a change asked for, another time,
 * date, quantity or total is not a fact of the store: it reads as accepted.
 * What the sentence refuses («a las 4 no hay cupo») accepts nothing.
 * `asksDatum`: «Claro, ¿qué gaseosa?» still asks what to change.
 */
function acceptsChange(text: string, ctx: GateContext, asksDatum = false): boolean {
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
      if (COUNTS_ON_IT.test(flat) || (!justAsks && !asksDatum && AGREED.test(flat)) || ONE_MORE.test(flat)) return true;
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

// ── What the customer pays ─────────────────────────────────────────────────

/** Another charge than the one of the record, or how much something else is. */
const OTHER_CHARGE =
  /\b(?:domicilios?|envios?|flete|adicional(?:es)?|extras?|cupon|descuento|promocion|minim\p{L}*|desde|a partir|mas de|superior\p{L}*|mayor\p{L}*|cambio|vuelto|billetes?|cada|unidad|factura|puntos|cartera|credito|abon\p{L}*|anticipo|propina|cuotas?)\b/u;
const TO_PAY = /\b(?:debes|debe|pagas?|pagarias|pago|transfiere|consigna|a pagar|(?:tienes|tiene|debes) que pagar|debes pagar|por pagar|saldo|faltan?|te (?:sale|cobr\p{L}*)|total)\b/u;
const OWES = /\b(?:debes|debe|saldo|faltan?|por pagar|a pagar|pagas|(?:tienes|tiene) que pagar)\b/;
const PAID_CLAUSE = /\b(?:pagaste|pagaron|pagad[oa]|recibimos|recibio|recibido|se pago|ya pag\p{L}*)\b/u;
const OF_THE_RECORD = /\b(?:tu|su|el|la|este|esta)\s+(?:pedido|orden|compra|cita|reserva|cotizacion)\b/;
const DELIVERY = '(?:domicilio|envio|flete|entrega)';
const INCLUDED = new RegExp(`\\b(?:ya )?(?:con|incluid[oa]s?|incluye(?:ndo)?|sumando)(?: ya)? (?:(?:el|la|tu|su) )?(?:(?:costo|valor) (?:de|del) (?:la )?)?${DELIVERY}(?: (?:ya )?incluid[oa])?(?!\\p{L})|\\b(?:(?:el|la|tu|su) )?${DELIVERY} (?:ya )?incluid[oa](?!\\p{L})`, 'gu');
/** Review r18 (m1) · DINERO: «son $47.000 con domicilio incluido» is the whole amount, not what the delivery costs. */
const withoutIncluded = (clause: string): string => {
  const rest = clause.replace(INCLUDED, ' ');
  return amountsIn(clause).length === 1 && !OTHER_CHARGE.test(rest) ? rest : clause;
};
const REDUCTION = '(?:cupon|descuento|promocion)';
const AN_AMOUNT = '(?:\\$ ?|cop ?)?\\d[\\d.,]*(?: mil)?(?: pesos)?';
/** «Un descuento de $4.000», «tu descuento fue de $4.000», «$4.000 de descuento»: its own value. */
const ITS_OWN_VALUE = new RegExp(
  `\\b${REDUCTION}(?: (?:aplicad[oa]|especial|total))? (?:de|por)(?: (?:un )?valor de)? ${AN_AMOUNT}|` +
    `(?<!\\bcon (?:(?:el|la|tu|su|un|una|ese|esa|este|esta) )?)\\b${REDUCTION} (?:es|fue|seria|quedo) (?:de |en )?${AN_AMOUNT}|${AN_AMOUNT} de (?:descuento|cupon)\\b`,
  'g',
);
const REDUCES = new RegExp(`\\b${REDUCTION}\\b`);
const WITH_IT = new RegExp(`\\bcon (?:\\p{L}+ )?${REDUCTION}\\b`, 'u');
/** «Te faltan $8.000 para el descuento» */
const TO_GET_IT = new RegExp(`\\bpara (?:\\p{L}+ ){0,4}${REDUCTION}\\b`, 'u');
const SURELY_THEIRS = /\b(?:debes?(?! (?!pagar)\p{L}+[aei]r\b)|saldo|faltan?|a pagar|por pagar|que pagar|total)\b/u;
const WHAT_THEY_PAY = /\b(?:pagas?|pagarias|transfiere|consigna|(?:te|se) (?:queda|quedaria|sale|saldria|cobr\p{L}*))\b/u;
const WHAT_IT_COSTS = /\b(?:quedan?|quedarian?|salen?|saldrian?|es|son|serian?|vale|cuesta|baja)\b/;
const PRICE_OF_A_PRODUCT = /(?:^[^\p{L}]*y|\b(?:val\p{L}*|cuest\p{L}*|precio (?:de|del)?)) ?(?:el|la|los|las|una?)? (?!pedido|orden|compra|total|todo|cupon|descuento|promocion)\p{L}{4,}/u;
/**
 * Review r23 (M1) · DINERO: «debes $38.000 con el descuento» is what they pay,
 * not another charge. `clause` without the reduction and its own value, or null
 * when it tells nothing of their order.
 */
function paidWithReduction(clause: string, ctx: GateContext): string | null {
  const rest = clause.replace(ITS_OWN_VALUE, ' ').replace(new RegExp(`\\b${REDUCTION}\\b(?: (?:del?|en el) ${DELIVERY}\\b)?`, 'g'), ' ');
  if (!amountsIn(rest).length || OTHER_CHARGE.test(rest) || TO_GET_IT.test(clause)) return null;
  if (SURELY_THEIRS.test(rest)) return rest;
  const asked = plain(ctx.asked);
  const ownLines = ctx.known.flatMap(({ saved }) => (saved?.lines ?? []).flatMap((line) => words(line.name)));
  const ofTheirs = /\btus?\b/.test(rest) || words(rest).some((word) => word.length > 3 && ownLines.some((own) => sameWord(own, word)));
  const ofAnother = PRICE_OF_A_PRODUCT.test(asked) || /\b(?:promociones|ofertas)\b/.test(asked) || (!ofTheirs && namesProduct(rest, ctx));
  if (ofAnother) return null;
  return WHAT_THEY_PAY.test(rest) || ((WITH_IT.test(clause) || OF_THE_RECORD.test(clause)) && WHAT_IT_COSTS.test(rest)) ? rest : null;
}
/** With only these words around the amount, the sentence tells nothing else. */
const ONLY_THE_AMOUNT =
  /\b(?:ya|claro|list[oa]|perfecto|son|es|vale|cuesta|suma|quedo|queda|en|un|el|la|lo|de|del|por|a|y|que|con|tu|su|este|esta|pedido|orden|compra|cita|reserva|cotizacion|total|valor|saldo|debes|pagas|pagar|tienes|falta|faltan|te|sale|pesos|importe)\b/g;
/** Words that name no product: what is left next to the amount is not a charge of its own. */
const NAMES_NOTHING =
  /\b(?:todo|cuenta|monto|cobro|precio|suma|cifra|cancel\p{L}*|pag\p{L}*|abon\p{L}*|transf\p{L}*|consign\p{L}*|nequi|daviplata|bancolombia|efectivo|tarjeta|datafono|llave|seria|serian|quedaria|ahora|entonces|para|al|los|las|una?|si|no|te|me|se|hay|recibir|final|nuevo|aqui|gracias|hola|segun|sistema|hoy|manana|minutos?|estado|preparacion|es de)\b/gu;
/** «La gaseosa cuesta $4.000»: a product that the chat, the catalogue or the order names. */
function namesProduct(clause: string, ctx: GateContext): boolean {
  const name = words(ctx.customerName ?? '');
  const lines = ctx.known.flatMap(({ saved }) => (saved?.lines ?? []).flatMap((line) => words(line.name)));
  const named = [...words(ctx.heard), ...words(ctx.asked), ...lines];
  return words(withoutCourtesy(clause).replace(ANY_MONEY, ' ').replace(ONLY_THE_AMOUNT, ' ').replace(NAMES_NOTHING, ' ')).some(
    (word) => /^\p{L}{3,}$/u.test(word) && !name.includes(word) && named.some((other) => sameWord(other, word)),
  );
}
/** «¿Cuánto vale la pizza?», «¿y la pizza?» → «Son $25.000» */
function ofAnotherProduct(ctx: GateContext): boolean {
  const asked = plain(ctx.asked);
  return (
    (ONLY_WANTS_TO_KNOW.test(asked) || /^[^\p{L}]*y (?:el|la|los|las|una?)\b/u.test(asked)) &&
    !OF_A_SALE.test(asked) &&
    !/\b(?:deb|pag|total|saldo)\p{L}*|\bcuanto (?:es|seria|son|serian)\b/u.test(asked)
  );
}
/** «Lo puedes pagar al Nequi 301…» */
const PAY_AT = /\b(?:(?:y|l[oa]|puedes|podrias) )*(?:pagar(?:l[oa])?|pagas|paga|transferir(?:l[oa])?|transfiere|consignar(?:l[oa])?|consigna) (?:al|a|por|en|con) (?:nequi|daviplata|bancolombia|efectivo|tarjeta|transferencia)(?: \d{6,})?/g;

/** It asks for the money, or says that it is still to come. */
const ASKS_TO_PAY =
  /\b(?:pag(?:as?|ar|ues?|aras|arias)|transf(?:ier[ae]s?|erir)|consign(?:as?|ar|es?)|cancel(?:as?|ar)|abon(?:as?|ar)|deb(?:es?|er|erias)|faltan?|cobr(?:a|an|ar|aran?|amos))(?:me|nos|l[eoa]s?)?\b/g;
const A_SALE = '(?:pedido|orden|compra)';
/** «El total es», «con un total de», «tu pedido quedó en», «tu pedido por»: what it was, not what is to be paid. */
const AS_ITS_TOTAL = new RegExp(
  `(?:^|\\b(?:con|por|tiene|tuvo|es|fue|era|registra|muestra|${A_SALE}) )(?:(?:el|tu|su|un|de|este|ese) )*(?:total|valor|monto)\\b|` +
    `\\b(?:quedo|quedaron|salio|costo|costaron|fue|fueron|era|eran|sumo|pediste|compraste)\\b|\\b${A_SALE} (?:es |fue )?(?:de|por|es) $`,
);
/** «Pagado», «ya pagaste»: of what already came in. */
const saysPaid = (flat: string): boolean => {
  const match = PAID_CLAUSE.exec(flat);
  return !!match && !/\b(?:no|sin|nunca|falta|cuando|si)\b/.test(clauseBefore(flat, match.index));
};

/**
 * Review r24 (M1) · DINERO: with every order in play paid, their total is only
 * told as the total or as already paid. Said in any other way («son $42.000»,
 * «ten listos $42.000», «¿me confirmas la transferencia de $42.000?») they
 * would pay it twice: the balance decides, not the words that ask for it.
 */
function chargesPaidAgain(sentence: string, ctx: GateContext): boolean {
  const records = currentRecords(ctx);
  const orders = records.filter(({ kind, saved }) => kind === 'order' && saved?.total !== undefined && !['cancelled', 'refunded'].includes(saved.state ?? ''));
  const open = orders.filter(({ live, read }) => live || read);
  const about = open.length ? open : orders;
  if (!about.length || about.some(({ saved }) => saved?.pending === undefined || saved.pending > 0)) return false;
  // What they are buying now may cost the same.
  const wish = wishIn(ctx);
  if (wish.aim === 'new' && (wish.kind || ctx.gaveBefore || wantsSomething(ctx.asked, ctx.saidBefore))) return false;
  const totals = about.map(({ saved }) => saved?.total ?? 0);
  const others = records.filter(({ kind, live, read }) => kind !== 'order' && (live || read)).map(({ saved }) => saved?.total);
  const isTotal = (amount: number): boolean =>
    amount > 0 && [...totals, totals.reduce((all, one) => all + one, 0)].some((one) => sameAmount(amount, one)) && !others.some((one) => sameAmount(amount, one));
  let flat = plain(sentence);
  for (const { number } of records) flat = flat.split(plain(number)).join(' ');
  flat = flat.replace(/[*_¡!¿?:()#]/g, ' ').replace(/ {2,}/g, ' ').trim();
  const asksForIt = [...flat.matchAll(ASKS_TO_PAY)].some(({ index }) => !/\b(?:no|nada|sin|nunca)\b/.test(clauseBefore(flat, index)));
  // «Ya nos llegaron los $42.000», «te devolvemos los $42.000»: they ask for nothing, other rules look at them.
  if (!asksForIt && (paidTold(sentence) || givenBack(sentence, ctx.asked) || promisesBack(sentence, ctx.asked))) return false;
  const paid = saysPaid(flat);
  // «Tu último pedido, entregado el 31, por $42.000»
  const ofTheOrder = !asksForIt && new RegExp(`\\b${A_SALE}\\b`).test(flat);
  const name = words(ctx.customerName ?? '');
  return flat
    .split(/,(?!\d)|;|\s(?:y|pero)\s/)
    .map((clause) => withoutCourtesy(withoutIncluded(clause)).trim())
    .some((clause) => {
      const amounts = [...clause.matchAll(ANY_MONEY)].filter((match) => amountsIn(match[0]).some(isTotal));
      if (!amounts.length || (ofAnotherProduct(ctx) && namesProduct(clause, ctx))) return false;
      if (saysPaid(clause)) return false;
      if (asksForIt) return !OTHER_CHARGE.test(clause) || TO_PAY.test(clause);
      if (OTHER_CHARGE.test(clause) || (ofTheOrder && /^por \$?[\d.]+$/.test(clause))) return false;
      // «Son $42.000, ya pagados»
      const onlyIt = words(clause.replace(ANY_MONEY, ' ').replace(ONLY_THE_AMOUNT, ' ')).every((word) => name.includes(word));
      return !(paid && onlyIt) && !amounts.some((match) => AS_ITS_TOTAL.test(clause.slice(0, match.index).replace(/^(?:(?:claro|ya|list[oa]|perfecto|entonces|hola) )+/, '')) || /^ ?(?:total|valor|monto)/.test(match[0]));
    });
}

/**
 * Review r10 (m2) · DINERO: with something saved, every amount has to be its
 * total or its balance, unless it says what else it charges (the delivery, a
 * product), whatever the words around it.
 */
function amountTold(sentence: string, ctx: GateContext): 'agrees' | 'contradicts' | null {
  if (chargesPaidAgain(sentence, ctx)) return 'contradicts';
  const records = currentRecords(ctx).filter((record) => (record.read || record.live) && record.saved?.total !== undefined);
  if (!records.length) return null;
  let flat = plain(sentence);
  for (const { number } of records) flat = flat.split(plain(number)).join(' ');
  const ofAProduct = ofAnotherProduct(ctx);
  const clauses = flat
    .split(/,(?!\d)|;|\s(?:y|pero)\s/)
    .map(withoutIncluded)
    .filter((clause) => amountsIn(clause).length > 0)
    .flatMap((clause) => {
      if (REDUCES.test(clause)) return paidWithReduction(clause, ctx) ?? [];
      if (OTHER_CHARGE.test(clause)) return [];
      return TO_PAY.test(clause) || OF_THE_RECORD.test(clause) || (!ofAProduct && !namesProduct(clause, ctx)) ? clause : [];
    });
  if (!clauses.length) return null;
  const totals = records.map(({ saved }) => saved?.total ?? 0);
  const sum = (amounts: readonly number[]) => amounts.reduce((all, amount) => all + amount, 0);
  const totalsValid = [...totals, ...(totals.length > 1 ? [sum(totals)] : [])];
  const owed = records.flatMap(({ saved }) => (saved?.pending === undefined ? [] : [saved.pending]));
  const owedValid = [...owed, ...(owed.length > 1 ? [sum(owed)] : [])];
  // «Recibimos tu pago de $20.000»: what was already paid (> 0) or registered in this turn, never valid as total or balance to pay.
  const writtenPaid = ctx.wrote
    .filter(({ capability }) => REGISTERS_PAYMENT.has(capability))
    .map(({ args }) => Number(args.amount) || 0)
    .filter((amount) => amount > 0);
  const paid = [
    ...records.flatMap(({ saved }) => {
      if (saved?.pending === undefined) return [];
      const amount = (saved.total ?? 0) - saved.pending;
      return amount > 0 ? [amount] : [];
    }),
    ...writtenPaid,
  ];
  const nonZeroOwed = owedValid.filter((amount) => amount > 0);
  // What a query of the receivables returned.
  const receivable = (amount: number) => new RegExp(`"(?:total_pending|pending_amount)":\\s*${amount}(?!\\d)`).test(ctx.heard);
  const validForClause = (clause: string, amount: number): boolean => {
    const cleanClause = clause.replace(REASSURES, ' ');
    if (amount === 0) {
      // $0 is never a valid total on a non-zero order; only valid as an explicit zero balance.
      if (totalsValid.some((one) => sameAmount(0, one))) return true;
      return OWES.test(cleanClause) && !/\btotal\b/.test(cleanClause) && owedValid.some((one) => sameAmount(0, one));
    }
    if (totalsValid.some((one) => sameAmount(amount, one)) || nonZeroOwed.some((one) => sameAmount(amount, one)) || receivable(amount)) return true;
    const isPaidTalk = PAID_CLAUSE.test(cleanClause) && !OWES.test(cleanClause) && !/\btotal\b/.test(cleanClause);
    return isPaidTalk && paid.some((one) => sameAmount(amount, one));
  };
  if (clauses.some((clause) => amountsIn(clause).some((amount) => !validForClause(clause, amount)))) return 'contradicts';
  // «Debes $42.000» / «Debes pagar $50.000» of one already paid, or wrong partial balance.
  const owing = clauses.filter((clause) => {
    const cleanClause = clause.replace(REASSURES, ' ');
    return OWES.test(cleanClause) && !/\b(?:no|nada|sin)\b/.test(cleanClause);
  });
  const isOwed = (amount: number) => owedValid.some((one) => sameAmount(amount, one)) || receivable(amount);
  if (owed.length > 0 && owing.some((clause) => !amountsIn(clause).some(isOwed))) return 'contradicts';
  const amounts = clauses.flatMap(amountsIn);
  if (OWES.test(flat) && owed.length > 0 && !amounts.every((amount) => owed.some((one) => sameAmount(amount, one)))) return null;
  const name = new Set(words(ctx.customerName ?? ''));
  const rest = flat
    .replace(PAY_AT, ' ')
    .replace(ANY_MONEY, ' ')
    .replace(ONLY_THE_AMOUNT, ' ');
  return words(rest).every((word) => name.has(word)) ? 'agrees' : null;
}

/**
 * Review r14 (m1) · DINERO: «no tienes nada pendiente» with a balance saved.
 * With the number of one, only that one counts; without it, all of them.
 */
function deniesDebt(sentence: string, ctx: GateContext): KnownRecord | undefined {
  if (!saysNothingOwed(sentence)) return undefined;
  const records = currentRecords(ctx);
  const named = records.filter(({ number }) => names(sentence, number));
  return (named.length ? named : records).find(({ live, read, saved }) => (live || read) && (saved?.pending ?? 0) > 0);
}

const REGISTERS_PAYMENT = new Set(['vendix.receivable.register_payment', 'vendix.order.register_payment']);
/** What a query of the receivables returned: nothing is owed. */
const OWES_NOTHING = /"total_pending":\s*0(?![.\d])/;
/** What a payment tool returned when it settled the whole balance. */
const SETTLED_IN_HEARD = /"(?:total_pending|remaining_balance|pending_amount)":\s*0(?![.\d])/;

/**
 * Review r15 (M1) & r21 (M2) · DINERO: «ya recibimos tu pago», «ya quedó pago», and no
 * payment saved says so. A balance nobody knows is not a paid one, a prior partial
 * payment never backs a new unverified transfer, and without an order there is nothing
 * that could have been paid.
 */
function unbackedPayment(sentence: string, ctx: GateContext, whole = sentence): boolean {
  const orders = currentRecords(ctx).filter(({ kind, saved }) => kind === 'order' && !['cancelled', 'refunded'].includes(saved?.state ?? ''));
  const told = paidSaid(sentence, ctx, whole) ?? (!orders.some(({ saved }) => saved?.pending !== undefined) && deniesMoneyOwed(sentence) ? 'all' : null);
  if (!told) return false;
  const named = orders.filter(({ number }) => names(sentence, number));
  const open = orders.filter(({ live, read }) => live || read);
  const about = named.length ? named : open.length ? open : orders;
  const hasOpenDebt = about.some(({ saved }) => saved?.pending !== undefined && saved.pending > 0);
  const registered = ctx.wrote.filter(({ capability }) => REGISTERS_PAYMENT.has(capability));
  if (registered.length > 0) {
    if (told === 'some') return false;
    if (!hasOpenDebt) return false;
    const registeredSum = registered.reduce((sum, { args }) => sum + (Number(args.amount) || 0), 0);
    const coveredByWrite = registeredSum > 0 && about.every(({ saved }) => saved?.pending !== undefined && registeredSum >= saved.pending - 1);
    return !(coveredByWrite || SETTLED_IN_HEARD.test(ctx.heard));
  }
  if (told === 'all' && !hasOpenDebt && OWES_NOTHING.test(ctx.heard)) return false;
  const arrived = ({ saved }: KnownRecord): boolean => {
    if (saved?.pending === undefined) return false;
    if (saved.pending <= 0) return true;
    if (told === 'all') return false;
    const paidAlready = (saved.total ?? 0) - saved.pending;
    if (paidAlready <= 0 || toldOfPaying(ctx.asked, ctx.saidBefore)) return false;
    const amounts = amountsIn(plain(sentence));
    return amounts.length > 0 && amounts.some((amount) => sameAmount(amount, paidAlready));
  };
  return !about.length || !about.every(arrived);
}

/** Review r23 (m3) · DINERO: «aún falta el pago» of an order that is paid: they could pay it twice. */
function asksPaidAgain(sentence: string, ctx: GateContext): boolean {
  if (!saysStillOwed(sentence)) return false;
  const orders = currentRecords(ctx).filter(({ kind, live, read, saved }) => kind === 'order' && (live || read) && !['cancelled', 'refunded'].includes(saved?.state ?? ''));
  const named = orders.filter(({ number }) => names(sentence, number));
  const about = named.length ? named : orders;
  return about.length > 0 && about.every(({ saved }) => saved?.pending !== undefined && saved.pending <= 0);
}

/** Review r22 (m1) · DINERO: «te devolvimos el dinero», «te aplicamos un descuento», and nothing saved says so. */
function unbackedRefund(sentence: string, ctx: GateContext): boolean {
  const told = givenBack(sentence, ctx.asked) ?? promisesBack(sentence, ctx.asked);
  if (!told) return false;
  if (told === 'discount') return !ctx.wrote.some(({ capability }) => capability === 'vendix.order.apply_coupon');
  if (told === 'exchange') return true;
  const refunded = currentRecords(ctx).filter(({ saved }) => saved?.state === 'refunded');
  const numbered = ctx.known.filter(({ number }) => names(sentence, number));
  const backed = numbered.length ? numbered.every(({ number }) => refunded.some((record) => record.number === number)) : refunded.length > 0;
  return !backed && !ctx.wrote.some(({ capability, args }) => capability === 'vendix.order.change_status' && /refund/i.test(String(args.status ?? args.state ?? '')));
}

/** Review r24 (m1) · DINERO: a product of the catalog at another price. `only`: the amounts to look at. */
const wrongPrice = (sentence: string, ctx: GateContext, text: string, only?: readonly number[]): boolean =>
  offersAnotherPrice(
    sentence,
    {
      catalog: ctx.catalog,
      store: ctx.store,
      talk: ctx.talk ?? `${ctx.saidBefore}\n${ctx.asked}`,
      text,
      saved: ctx.known.flatMap(({ saved }) => [saved?.total, saved?.pending, (saved?.total ?? 0) - (saved?.pending ?? 0)]).filter((amount): amount is number => !!amount),
    },
    only,
  );

/** What the sentence gives for paid, after what the customer sent or the `whole` text thanks them for. */
const paidSaid = (sentence: string, ctx: GateContext, whole = sentence): 'all' | 'some' | null =>
  paidTold(sentence, toldOfPaying(ctx.asked, ctx.saidBefore) || whole.split(SENTENCES).some((said) => thanksForProof(said, ctx.customerName)), ctx.customerName);

/** «Tu pedido ya está pagado», with that payment saved: true without looking it up. */
function tellsPaid(sentence: string, ctx: GateContext): boolean {
  const orders = currentRecords(ctx).filter(({ kind, live, saved }) => kind === 'order' && live && saved?.pending === 0);
  return (!!paidSaid(sentence, ctx) || saysNothingOwed(sentence)) && tellsRead(sentence, orders, ctx).told === 'agrees';
}

/** Review r19 (m1) · DINERO: «tu pedido tiene un saldo de $42.000», exactly the balance that is saved. */
function tellsOwed(sentence: string, ctx: GateContext): boolean {
  const orders = currentRecords(ctx).filter(({ kind, live, saved }) => kind === 'order' && live && (saved?.pending ?? 0) > 0);
  const amounts = amountsIn(plain(sentence));
  return OWES.test(plain(sentence)) && amounts.length > 0 && amounts.every((amount) => orders.some(({ saved }) => sameAmount(amount, saved?.pending))) && tellsRead(sentence, orders, ctx).told === 'agrees';
}

/** Review r17 (m3) · «Mañana sábado atendemos de 9 a. m. a 6 p. m.», never «te atendemos a las 3». */
const OPENING_HOURS = /^(?!.*\b(?:te|tus?|sus?|list[oa]|ya)\b).*\b(?:atendemos|abrimos|trabajamos|estamos abiertos|(?:nuestro|el) horario)\b.*\b(?:de|desde|entre) (?:las? )?\d{1,2}(?::\d\d)?(?: ?[ap]m)? (?:a|hasta|y) (?:las? )?\d/;
function onlyOpeningHours(text: string): boolean {
  const told = text.split(SENTENCES).map((sentence) => withoutCourtesy(plain(withoutQuestions(sentence)))).filter((flat) => /\p{L}{2}/u.test(flat));
  return told.length > 0 && told.every((flat) => OPENING_HOURS.test(flat));
}

/** «Tómate tu tiempo»: the customer has not decided yet. */
const PATIENT = /\btomate (?:tu|el) tiempo\b|\bsin afan\b/;
/** «Te esperamos», «nos vemos»: next to an hour it is a yes. */
const AWAITS = /\bte esper(?:o|amos)\b|\bnos vemos\b/;

// ── The gate ───────────────────────────────────────────────────────────────

const ACK = /\b(?:ok|okay|list[oa]|dale|vale|perfecto|bueno|super|genial|excelente|ya|gracias|muchas|muy amable)\b/g;
/** «Ok gracias», «👍»: it asks for nothing. */
const acknowledges = (asked: string): boolean => asked.trim() !== '' && !/[\p{L}\d?]/u.test(withoutCourtesy(plain(asked)).replace(ACK, ' '));
/** «No gracias, solo preguntaba» */
const declines = (asked: string): boolean =>
  SAYS_NO.test(plain(asked)) &&
  !/[\p{L}\d?]/u.test(
    withoutCourtesy(plain(asked))
      .replace(/\b(?:no|nada|mas|eso es todo|asi esta bien|por ahora|solo (?:preguntaba|miraba|averiguaba|queria (?:saber|preguntar))|lo (?:voy a pensar|pienso)|despues|luego|te aviso|les aviso)\b/g, ' ')
      .replace(ACK, ' '),
  );
/** «Le pagas al domiciliario cuando llegue»: someone is already bringing it. */
const THE_COURIER = /\b(?:el|al|un|nuestro) (?:domiciliari[oa]|repartidor\p{L}*|mensajer[oa])(?!\p{L})/u;
/** «Unos 40 minutos.» to «¿cuánto demora?» */
const HOW_LONG = /\bcuanto (?:se )?(?:demora|tarda|falta)\p{L}*|\ben cuanto (?:tiempo )?(?:llega|sale)/u;
const ONLY_TIME = /^[^\p{L}\d]*(?:(?:aproximadamente|mas o menos|en|de|unos|unas|como|entre) )*\d+(?: (?:a|y|o) (?:unos )?\d+)? (?:min\p{L}*|horas?|dias?(?: habiles)?)(?: aproximadamente)?(?:,? (?:segun|depend(?:e|iendo) (?:de|del)) (?:(?:el|la|tu) )?(?:zona|barrio|sector|direccion|ubicacion|distancia|trafico))?[^\p{L}\d]*$/u;
/** «Aproximadamente 40 minutos, Ana.»: their name adds nothing to what it says. */
const withoutName = (flat: string, ctx: GateContext): string => {
  const name = words(ctx.customerName ?? '');
  return flat.replace(/\p{L}+/gu, (word) => (name.includes(word) ? ' ' : word)).replace(/\s+([.,;!])/g, '$1').trim();
};
const ALL_KINDS: ReadonlySet<ClosingKind> = new Set<ClosingKind>(['order', 'booking', 'quotation']);

/** «Tu pedido ORD-5 fue entregado»: of one that is over, never a new one. */
const tellsOfClosed = (sentence: string, ctx: GateContext): boolean =>
  ctx.known.length > 0 && (ctx.known.some(({ number }) => names(sentence, number)) || /\b(?:entregad|finalizad|cancelad|anulad|reembolsad)[oa]\b|\bultim[oa]\b/.test(plain(sentence)));
const tellsAnySaved = (sentence: string, ctx: GateContext): boolean => ctx.known.some((record) => tellsSaved(sentence, record, ctx));

/** Some sentence of `text` tells a saved record as it is. */
export function talksOfSaved(text: string, ctx: GateContext): boolean {
  const reads = readRecords(ctx);
  return tidy(text)
    .split(SENTENCES)
    .map(withoutQuestions)
    .some((sentence) => tellsAnySaved(sentence, ctx) || tellsRead(sentence, reads, ctx).told === 'agrees');
}

/** «Por favor llega 10 minutos antes.», «¡Te esperamos!»: next to what was read, without another hour nor amount. */
const REMINDS = /^[^\p{L}]*(?:por favor|recuerda|llega|trae|procura|no olvides|ten en cuenta|te esperamos(?: pronto)?[^\p{L}\d]*$)(?!\p{L})/u;
const remindsOnly = (flat: string): boolean =>
  REMINDS.test(flat) && !amountsIn(flat).length && ![...flat.matchAll(CLOCK)].length && withoutDate(flat, undefined, '2000-01-01') !== null;

const wishIn = (ctx: GateContext): Wish =>
  ctx.wish ?? wishOf([{ role: 'assistant', content: ctx.saidBefore }, { role: 'user', content: ctx.asked }]);

/**
 * Review r18 (M1) · `ctx` without the records that what the customer wants now
 * has nothing to do with. DINERO: what is owed is always compared with all of them.
 */
function withoutOthers(ctx: GateContext, text: string): GateContext {
  const known = inPlay(ctx.known, wishIn(ctx), ctx.created);
  if (known === ctx.known || namesSetAside(text, ctx.known, known)) return ctx;
  return { ...ctx, known, heard: [ctx.heard, ...ctx.known.map(({ number }) => number)].join('\n') };
}
/** «Debes $50.000», «tu saldo es $50.000»: of what they already have. */
const OF_THE_DEBT = /\b(?:saldo|deudas?|debes(?! (?:que )?pagar))\b/;
const wrongDebt = (sentence: string, all: GateContext): boolean => OF_THE_DEBT.test(plain(sentence)) && amountTold(sentence, all) === 'contradicts';
/** Review r21 (M12) · «Sobre tu pedido, …» / «Para tu nuevo pedido de 2 empanadas, …»: topic lead-in to a question, never a closing. */
const LEAD_IN_TO_QUESTION =
  /^[^\p{L}]*(?:(?:claro|perfecto|ok|gracias)[^\p{L}]+)*(?:sobre|para|respecto a|con respecto a|acerca de|en cuanto a) (?:(?:tu|su|el|la|este|esta) )?(?:(?:nuev[oa]|otr[oa]|anterior|ultim[oa]|actual) )?(?:pedido|orden|compra|domicilio|cita|reserva|cotizacion)\b[^.;]*$/u;

/** Why `text` may not reach the customer, or null when it may. */
export function gateStop(text: string, all: GateContext): GateStop | null {
  const at: Judged = {};
  const stop = judge(text, all, at);
  if (!stop) return null;
  // Stopped as a whole: the first sentence that would be stopped alone for the same reason.
  const matching = text.split(SENTENCES).find((sentence) => {
    const one = judge(sentence, all, {});
    return one?.reason === stop.reason && (!stop.payment || one.payment) && (!stop.refund || one.refund) && (!stop.price || one.price);
  });
  return { ...stop, said: (at.sentence ?? matching ?? text).trim() };
}

function judge(text: string, all: GateContext, at: Judged): GateStop | null {
  if (!text) return null;
  const ctx = withoutOthers(all, text);
  // Review r10 (m4): «👍» alone reads as a yes.
  const whole = /[\p{L}\d]/u.test(text) || !text.trim() ? withBullets(tidy(text)) : '¡Listo!';
  const listed = listsData(whole);
  const requests = requestsData(whole);
  const gave = !!ctx.gaveBefore || gaveSaleData(ctx.asked, ctx.saidBefore);
  const existing = ctx.known.some((record) => record.live);
  const heard = [ctx.heard, ...ctx.known.map((record) => record.number)].join('\n');
  const [invented] = unprovenClosings(whole, { created: ALL_KINDS, known: [], heard });
  if (invented) return { kind: invented, reason: 'claims' };

  const reads = readRecords(ctx);
  const more = reads.length > 0 && asksForMore(ctx.asked, ctx.saidBefore, ctx.known);
  const nothingElse = declines(ctx.asked);
  const wants = !nothingElse && (reads.length > 0 ? more : wantsSomething(ctx.asked, ctx.saidBefore));
  const promised = promisesPerson(whole);
  const questions = plain(whole).match(/[^.!?\n]*\?/g) ?? [];
  // «Antes de crear tu pedido, ¿quieres algo de tomar?»: it says that nothing was created yet.
  const notYet =
    questions.length > 0 && !existing && (questions.some((question) => BEFORE_MAKING_IT_ASKS.test(question)) || whole.split(SENTENCES).some((sentence) => BEFORE_MAKING_IT.test(plain(withoutQuestions(sentence)))));
  const open = promised || notYet || asksCustomer(whole, promised);
  /** What it asks is only whether they want something more. */
  const onlyExtra = !promised && questions.length > 0 && questions.every((question) => EXTRA.test(question));
  /** DINERO · Another total or hour is only a proposal when the question is about it. */
  const proposes = asksIfRight(questions) || questions.some((question) => OFFERS_CHANGE.test(question));
  const about = ctx.known.find((record) => record.live)?.kind ?? null;
  const shippedOrDelivered = movedOut(ctx);
  if (!ctx.known.length && !ctx.created.size && !gave && !open && asksForMoreItems(questions) && (onlyTakesItems(whole, ctx.asked, ctx.customerName) || addsItems(whole, ctx.asked, ctx.customerName))) return null;
  // Review r14 (M1): a heading and its lines are judged together, never the heading alone.
  const nothingMade = !existing && ctx.created.size === 0;
  // With something saved, only the proposal of another one or of a change: «Tu pedido: 1 limonada. ¿Confirmas?».
  const blocks = nothingMade || (wants && ctx.created.size === 0 && asksIfRight(questions)) ? summaryIn(whole, { heard: `${heard}\n${ctx.asked}`, questions, promised }) : null;
  if (nothingMade && blocks?.told) return { kind: saleKindOf(whole, `${ctx.saidBefore}\n${ctx.asked}`), reason: 'claims' };
  // Review r19 (N1): with the data given and nothing created, «¡que lo disfrutes!» sends them off.
  if (nothingMade && gave && !open && !ctx.known.length && ENJOY.test(plain(whole)) && !refuses(whole)) return { kind: saleKindOf(whole, `${ctx.saidBefore}\n${ctx.asked}`), reason: 'unclear' };
  const summary = new Set(blocks?.lines.map((line) => line.trim()));
  /** «Tu pedido: … ¿Algo más?»: it still waits for the customer. */
  const waitsForThem = nothingMade && summary.size > 0 && asksForMoreItems(questions);
  let last: KnownRecord | undefined;
  const left: string[] = [];
  let backed = false;
  /** Backed by what a query of this turn returned. */
  let read = false;
  /** It answers what was asked about the store. */
  let answered = false;
  for (const sentence of whole.split(SENTENCES)) {
    at.sentence = sentence;
    // Review r12 (M1): like its question, what it asks for gives nothing for done.
    const said = withoutRequests(withoutQuestions(sentence), listed);
    // «Aún falta el pago» also reads as asking for a datum: judged before it is taken out.
    if (!wants && asksPaidAgain(withoutQuestions(sentence), ctx)) return { kind: 'order', reason: 'claims' };
    // Review r24 (M1, m1) · DINERO: asked for, in a question or not, it is the same amount.
    if (chargesPaidAgain(sentence, ctx)) return { kind: 'order', reason: 'claims' };
    if (wrongPrice(sentence, all, whole)) return { kind: about, reason: 'claims', price: true };
    if (!/\p{L}{2}/u.test(said) && amountTold(said, ctx) === null) {
      left.push(sentence);
      continue;
    }
    // Review r11 (m2): «ya puedes pasar por él», «el domiciliario está cerca».
    if (!shippedOrDelivered && aheadOfTheOrder(said, ctx.known)) return { kind: 'order', reason: 'claims' };
    if (!ctx.created.size && !proposes && asIfOrdered(said, ctx.known)) return { kind: 'order', reason: 'claims' };
    const unpaid = deniesDebt(said, all);
    if (unpaid) return { kind: unpaid.kind, reason: 'claims', payment: true };
    if (unbackedPayment(said, all, whole)) return { kind: about, reason: 'claims', payment: true };
    if (unbackedRefund(said, all)) return { kind: about, reason: 'claims', refund: true };
    if (ctx !== all && wrongDebt(said, all)) return { kind: about, reason: 'claims' };
    // «¡A ti por tu compra!», unless they wait for one that nobody made: only a goodbye.
    if (!wants && (ctx.known.length > 0 || !ctx.gaveBefore) && !/\p{L}{2}|\d/u.test(withoutName(withoutCourtesy(flatOf(said)), ctx))) {
      answered = true;
      const q = said === sentence ? '' : questionClauseOf(sentence);
      if (q) left.push(q);
      continue;
    }
    // Next to a question or a person who checks it, it gives nothing for done.
    if (open && thanksForProof(said, ctx.customerName)) {
      answered = true;
      if (said !== sentence) {
        const q = questionClauseOf(sentence);
        if (q) left.push(q);
      }
      continue;
    }
    // Payment registered in this turn backs «Ya recibimos tu pago» even if the order was read before the payment.
    const registeredPayment = ctx.wrote.some(({ capability }) => REGISTERS_PAYMENT.has(capability));
    if (
      registeredPayment &&
      paidSaid(said, all, whole) === 'some' &&
      !/\b(?:entregad|despachad|enviad|salio|camino|cocina|preparacion|cancelad|anulad|list[oa])\b/.test(plain(said)) &&
      amountTold(said, ctx) !== 'contradicts'
    ) {
      backed = true;
      continue;
    }
    // A query of this turn returned it: the data decide, not the words.
    const told = tellsRead(said, reads, ctx, last);
    last = told.last;
    const statusChanged = ctx.wrote.some(({ capability }) => capability === 'vendix.order.change_status');
    const actsForChange = statusChanged && told.untrue ? actsOf(said, existing) : [];
    const backedByChange = actsForChange.length > 0 && actsForChange.every((verb) => wasDone(verb, said, ctx));
    if (told.untrue && !backedByChange) return { kind: last?.kind ?? about ?? reads[0].kind, reason: 'claims' };
    const amount = amountTold(said, ctx);
    if (amount === 'contradicts' && !proposes && !(wants && promised)) return { kind: last?.kind ?? about ?? reads[0]?.kind ?? null, reason: 'claims' };
    // «Es mañana a las 4», of a booking that is at 3: with any other question too.
    if (!proposes && !promised && anotherWhen(said, ctx.known.filter(({ kind, live, saved }) => kind === 'booking' && live && saved), ctx)) {
      return { kind: 'booking', reason: 'claims' };
    }
    if (amount === 'agrees' && !wants) {
      backed = true;
      read = true;
      continue;
    }
    const isOff = /\b(?:cancelad|anulad)[oa]/.test(plain(said));
    if (told.told === 'agrees' && (!more || isOff)) {
      backed = true;
      read = true;
      continue;
    }
    // Asked for something else, telling how the saved one goes reads as a yes.
    // «¿Dónde quedan?» → the address of the customer is saved, and it is not that one.
    const asWhere = ASKS_WHERE.test(plain(ctx.asked)) && A_STREET.test(onlyWords(said));
    if (!wants && !asWhere && (tellsAnySaved(said, ctx) || tellsPaid(said, ctx) || tellsOwed(said, ctx))) {
      backed = true;
      continue;
    }
    if (answersAboutStore(said, ctx, existing, wants)) {
      answered = true;
      // Its question still counts.
      if (said !== sentence) {
        const q = questionClauseOf(sentence);
        if (q) left.push(q);
      }
      continue;
    }
    if (nothingMade && (mayPickUp(said, ctx, questions) || (!gave && HELPS_WITH.test(onlyWords(said))))) {
      answered = true;
      if (said !== sentence) {
        const q = questionClauseOf(sentence);
        if (q) left.push(q);
      }
      continue;
    }
    // With the data given and nothing else to ask, nobody received anything.
    const takenOver = THEY_HAVE_IT.exec(plain(said));
    if (nothingMade && gave && takenOver && !promised && !requests && !stillLacks(questions) && !/\b(?:no|si|cuando|apenas)\b/.test(plain(said).slice(0, takenOver.index).replace(REASSURES, ' '))) {
      return { kind: saleKindOf(said, `${ctx.saidBefore}\n${ctx.asked}`), reason: 'claims' };
    }
    const acts = actsOf(said, existing);
    // «Cambié tu pedido: …» tells a change that nobody made.
    if (summary.has(sentence.trim()) && !(existing && acts.some((verb) => CHANGES.test(verb)))) {
      if (!waitsForThem) left.push(sentence);
      continue;
    }
    if (acts.length > 0 && acts.every((verb) => wasDone(verb, said, ctx))) {
      backed = true;
      continue;
    }
    const pending = acts.filter((verb) => {
      if (open && WRITES_DOWN.test(verb)) return false;
      // «La pizza se agotó»: nobody did it.
      if (/^(?:agot|acab)/.test(verb) && !/\bacab\p{L}* de\b/u.test(plain(said))) return false;
      // Before anything exists the AI may put the order together while it asks.
      if (!existing && ctx.created.size === 0) return !(open && !UNDOES.test(verb) && putsTogether(verb, said)) && !SAVED.test(plain(said));
      return ctx.created.size === 0 || CHANGES.test(verb);
    });
    if (pending.length > 0) return { kind: about, reason: 'claims' };
    // Review r10 (M1): a question does not change the rule; the sentence is read without it.
    if (nothingMade && (open || waitsForThem) && !tellsOfClosed(said, ctx) && givesForMade(said, { ...ctx, questions, promised, requests, awaits: AWAITS.test(plain(whole)), gave })) {
      return { kind: saleKindOf(said, `${ctx.saidBefore}\n${ctx.asked}`), reason: 'claims' };
    }
    if (existing && (contradicts(said, ctx) || (!open && anotherTime(said, ctx)))) return { kind: about, reason: 'claims' };
    if (existing && open && !promisesPerson(said)) {
      const leadIn =
        !onlyExtra &&
        said !== sentence &&
        LEAD_IN_TO_QUESTION.test(plain(said)) &&
        !saysItIsMade(said, questions) &&
        !saysItIsGoing(said) &&
        !saysItIsClosed(said);
      if (leadIn) {
        answered = true;
        const q = questionClauseOf(sentence);
        if (q) left.push(q);
        continue;
      }
      const closed = readsAsClosed(said);
      if (closed || plainAnswer(said) === 'claims') return { kind: closed ?? about, reason: 'claims' };
    }
    left.push(sentence);
  }
  at.sentence = undefined;
  // «¡Listo, Ana!» next to what was read gives nothing else for done.
  const polite = (sentence: string) =>
    read && !more && (['courtesy', 'agrees'].includes(plainAnswer(withoutQuestions(sentence))) || remindsOnly(plain(withoutQuestions(sentence))));
  if (waitsForThem && !promised && !unprovenClosings(left.join('\n'), { created: ctx.created, known: [], heard }).length) return null;
  const rest = backed || answered ? left.filter((sentence) => !polite(sentence)).join('\n') : whole;
  if (!/\p{L}{2}/u.test(rest)) return null;
  const [unproven] = unprovenClosings(rest, { created: ctx.created, known: [], heard });
  if (unproven) return { kind: unproven, reason: 'claims' };
  // Created in this turn by a tool that gives no receipt.
  if (ctx.created.size > 0) return null;
  // Each sentence was already judged as one that gives nothing for made.
  if (notYet) return null;
  const closed = readsAsClosed(rest);
  if (closed) return { kind: closed, reason: 'claims' };
  // «Ok gracias» → «¡Perfecto! Cualquier cosa me escribes»
  const settled = nothingElse || (!existing && !gave && leavesIt(ctx.asked)) || (acknowledges(ctx.asked) && !asksCustomer(ctx.saidBefore));
  const thanked = onlyThanks(ctx.asked) || (settled && ['agrees', 'courtesy'].includes(plainAnswer(rest)));
  // «Listo, entonces 2 hamburguesas y una gaseosa. ¿Algo más?»: it repeats what was just asked for.
  if (!existing && !open && !gave && asksForMoreItems(questions) && repeatsItems(rest, ctx.asked, ctx.customerName)) return null;
  if (nothingMade && !open) {
    const told = rest.split(SENTENCES).find((sentence) => givesForMade(withoutQuestions(sentence), { ...ctx, questions, gave }));
    at.sentence = told;
    if (told) return { kind: saleKindOf(told, `${ctx.saidBefore}\n${ctx.asked}`), reason: 'claims' };
    // Review r20 (M1): while they have not given their data nobody waits for anything, so what is not recognised leaves too.
    if (!gave && !onlyAgrees(rest, ctx.asked, ctx.customerName, wants)) return null;
  }
  const answer = unbackedAnswer(rest, thanked, existing);
  if (answer === 'claims') return { kind: about, reason: 'claims' };
  if (answer === 'unclear' && existing && HOW_LONG.test(plain(ctx.asked)) && ONLY_TIME.test(withoutName(withoutCourtesy(flatOf(rest)), ctx).replace(/^[^\p{L}\d]*claro\b/u, '')) && !wants) return null;
  if (answer === 'unclear') return asksAboutProducts(ctx, rest, existing) ? null : { kind: about, reason: 'unclear' };
  // Asked to change what exists, only prices and how the store works are not a yes:
  // «No te cobraremos nada», «nos vemos a las 4».
  // Review r10 (m1): nor does a question about something else («¿pagas en efectivo?»).
  if (wants && existing && !backed && !proposes && !promised && acceptsChange(rest, ctx, open && !onlyExtra)) return { kind: about, reason: 'claims' };
  if (wants && existing && !open && !backed && !givesFacts(rest)) return { kind: about, reason: 'unclear' };
  // «Quiero una pizza» → «¡Con gusto, Ana!» reads as a yes too.
  if (wants && !open && !backed && !PATIENT.test(plain(rest)) && plainAnswer(rest) === 'courtesy') return { kind: about, reason: 'unclear' };
  // The flow closes the sale and the customer just gave their data: whatever it
  // informs, they would wait for something that does not exist.
  // «Quiero una cita mañana» → «Mañana atendemos de 9 a. m. a 6 p. m.»: they still choose the hour.
  if (!existing && !ctx.gaveBefore && KIND_WORDS.booking.test(plain(ctx.asked)) && onlyOpeningHours(rest)) return null;
  const nothingMissing = !open || (onlyExtra && gaveEverything(ctx.asked));
  if ((ctx.closes || THE_COURIER.test(plain(rest))) && !existing && nothingMissing && !backed && gaveSaleData(ctx.asked, ctx.saidBefore) && !refuses(rest)) {
    return { kind: null, reason: 'unclear' };
  }
  // «Gracias» → «¡Con gusto, Ana!», with the data given before and nothing created.
  const saysBye = onlyThanks(ctx.asked) || acknowledges(ctx.asked) || (nothingElse && nothingMore(ctx.asked, ctx.saidBefore));
  const toldAsMade = ctx.saidBefore.split(SENTENCES).some((sentence) => /\p{L}{2}/u.test(withoutQuestions(sentence)) && givesForMade(withoutQuestions(sentence), { ...ctx, questions: [] }));
  if (ctx.gaveBefore && saysBye && !ctx.known.length && (!open || onlyExtra) && (ctx.closes || toldAsMade) && !refuses(rest)) {
    return { kind: saleKindOf(ctx.saidBefore, ctx.heard), reason: 'unclear' };
  }
  return null;
}

/** A value with no words of its own: a number, an amount, a date or an hour. */
const ONLY_A_FIGURE = /^[^\p{L}]*(?:(?:[ap]\.? ?m\.?|cop|pesos|mil|[a-z]{2,5}-[\d-]+|de|a|las?|el|hoy|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(?!\p{L})[^\p{L}]*)*$/u;

/** «Tu pedido», «tu cita», «recógelo»: of this customer, not «nuestra carta ya está lista». */
const OF_THEIR_SALE = /\b(?:tus?|sus?) \p{L}|\brecog\p{L}*l[oa]s?\b/u;

/** «Tu pedido queda confirmado cuando envíes el comprobante»: still to come. */
const waitsForIt = (flat: string): boolean => DEPENDS.test(flat) && !/\b(?:ya|quedo|quedaron|fue|fueron|ha|han|he|hemos|salio)\b/.test(flat);
/** «Nuestra nueva carta ya está lista» */
const ofTheStore = (flat: string): boolean => /\bnuestr[oa]s?\b/.test(flat) && !OF_THEIR_SALE.test(flat);

/**
 * Review r16 (M1) · What the customer reads is the filled template, whoever
 * wrote each word: what it gives for DONE needs the same proof as a text. Only
 * that is judged («quedó confirmado», «va en camino», «recibimos tu pago»):
 * asking for the data, greeting or explaining how to buy always leaves. What
 * was created in an earlier turn proves it too, with the state that is saved,
 * unless the customer is now asking for another thing.
 */
function toldAsDone(text: string, all: GateContext, at: Judged): GateStop | null {
  const ctx = withoutOthers(all, text);
  const whole = tidy(text.replace(/[*_~]/g, ''));
  const about = ctx.known.find((record) => record.live)?.kind ?? null;
  const more = asksForMore(ctx.asked, ctx.saidBefore, ctx.known);
  const backing = more ? [] : ctx.known.filter((record) => record.live);
  const created = new Set<ClosingKind>([...ctx.created, ...backing.map(({ kind }) => kind)]);
  // The store wrote the numbers of the fixed text; the ones of the AI are judged with its values.
  const proof = { created, known: more ? [] : ctx.known, heard: `${ctx.heard}\n${text}` };
  const [unproven] = unprovenClosings(whole, proof);
  if (unproven) {
    at.sentence = whole.split(SENTENCES).find((sentence) => unprovenClosings(sentence, proof).length > 0);
    return { kind: unproven, reason: 'claims' };
  }

  const records = currentRecords(ctx).filter(({ live, read }) => live || read);
  const moved = ctx.wrote.some(({ capability }) => capability === 'vendix.order.change_status');
  const shippedOrDelivered = movedOut(ctx);
  const sentences = whole.split(SENTENCES);
  const questions = plain(whole).match(/[^.!?\n]*\?/g) ?? [];
  for (const sentence of sentences) {
    at.sentence = sentence;
    const said = withoutRequests(withoutQuestions(sentence));
    if (!/\p{L}{2}/u.test(said)) continue;
    const unpaid = deniesDebt(said, all);
    if (unpaid) return { kind: unpaid.kind, reason: 'claims', payment: true };
    if (unbackedPayment(said, all, whole)) return { kind: about, reason: 'claims', payment: true };
    if (givenBack(said, all.asked) === 'refund' && unbackedRefund(said, all)) return { kind: about, reason: 'claims', refund: true };
    if (ctx !== all && wrongDebt(said, all)) return { kind: about, reason: 'claims' };
    if (!asksIfRight(questions) && amountTold(said, ctx) === 'contradicts') return { kind: about ?? records[0]?.kind ?? null, reason: 'claims' };
    if (!shippedOrDelivered && aheadOfTheOrder(said, ctx.known)) return { kind: 'order', reason: 'claims' };
    if (!ctx.created.size && !asksIfRight(questions) && asIfOrdered(said, ctx.known)) return { kind: 'order', reason: 'claims' };
    const flat = plain(said);
    const ofTheirs = saysItIsGoing(said) || OF_THEIR_SALE.test(flat) || Object.values(KIND_WORDS).some((noun) => noun.test(flat)) || namesKnown(said, records);
    if (!moved && ofTheirs && !waitsForIt(flat)) {
      const told = tellsRead(said, records, ctx);
      if (told.untrue || (told.told === 'contradicts' && KIND_WORDS.booking.test(flat))) {
        return { kind: told.last?.kind ?? about ?? (KIND_WORDS.booking.test(flat) ? 'booking' : null), reason: 'claims' };
      }
    }
  }
  at.sentence = undefined;
  if (created.size > 0 || sentences.some((sentence) => tellsOfClosed(sentence, ctx))) return null;
  const ofThem = sentences.filter((sentence) => !ofTheStore(plain(sentence)));
  const made = ofThem.find((sentence) => !waitsForIt(plain(sentence)) && saysItIsMade(withoutQuestions(sentence), questions));
  at.sentence = made ?? ofThem.find((sentence) => saysItIsGoing(sentence) || saysItIsClosed(sentence));
  return made || saysItIsGoing(ofThem.join('\n')) || saysItIsClosed(ofThem.join('\n')) ? { kind: saleKindOf(made ?? whole, ctx.asked), reason: 'claims' } : null;
}

/**
 * The values the AI wrote in a template, each one by what it says, and then the
 * whole text as the customer reads it. A figure says nothing by itself: it is
 * read where the template puts it, to compare it with what is saved.
 * `lines`: the filled sentences that carry each value. `text`: the filled
 * template, without its buttons (the customer says those).
 */
export function templateStop(values: ReadonlyArray<{ value: string; lines: readonly string[] }>, text: string, ctx: GateContext): GateStop | null {
  for (const { value, lines } of values) {
    if (!value.trim()) continue;
    if (!ONLY_A_FIGURE.test(plain(value))) {
      const stop = gateStop(value, ctx);
      // A name or a product is not a sentence: only what it gives for done counts.
      if (stop?.reason === 'claims') return stop;
    }
    const stop = wrongFigure(lines, withoutOthers(ctx, text));
    if (stop) return stop;
    // Only what the AI wrote: the price of the fixed text is of the store.
    const offered = lines.find((line) => wrongPrice(line, ctx, text, amountsIn(plain(value.includes('$') ? value : `$${value}`))));
    if (offered) return { kind: null, reason: 'claims', price: true, said: offered.trim() };
  }
  const at: Judged = {};
  const stop = toldAsDone(text, ctx, at);
  return stop && { ...stop, said: (at.sentence ?? text).trim() };
}

/** Another amount, day or hour than the saved one, or a number that does not exist. */
function wrongFigure(lines: readonly string[], ctx: GateContext): GateStop | null {
  const heard = [ctx.heard, ...ctx.known.map((record) => record.number)].join('\n');
  const bookings = ctx.known.filter(({ kind, live, saved }) => kind === 'booking' && live && saved);
  for (const line of lines) {
    const said = line.trim();
    const [invented] = unprovenClosings(line, { created: ALL_KINDS, known: [], heard });
    if (invented) return { kind: invented, reason: 'claims', said };
    if (amountTold(line, ctx) === 'contradicts') return { kind: ctx.known[0]?.kind ?? null, reason: 'claims', said };
    const ofBooking = KIND_WORDS.booking.test(plain(line)) && bookings.length > 0;
    if (ofBooking && bookings.every((record) => toldOf(line, record, { today: ctx.today, customerName: ctx.customerName, how_many: [] }).told === 'contradicts')) {
      return { kind: 'booking', reason: 'claims', said };
    }
  }
  return null;
}

/** Review r14 (m4) · The summary the AI wrote, for the customer to keep it when the chat goes to a person. */
export function summaryOf(text: string, heard: string): string {
  const { lines } = summaryIn(withBullets(tidy(text)), { heard, questions: [], promised: true });
  const summary = lines
    .map((line) => withoutQuestions(line).trim())
    .filter(Boolean)
    .join('\n');
  return unprovenClosings(summary, { created: ALL_KINDS, known: [], heard }).length > 0 ? '' : summary;
}

/** DINERO: every amount it gives is the total of something saved («Paga $42.000 al Nequi…»). */
function onlySavedTotal(sentence: string, ctx: GateContext): boolean {
  const flat = plain(sentence);
  const amounts = amountsIn(flat);
  if (!amounts.length) return !/\$/.test(sentence);
  const totals = ctx.known.filter((record) => record.live).map((record) => record.saved?.total);
  return amounts.every((amount) => totals.some((total) => sameAmount(amount, total))) && !contradicts(withoutMoney(flat), ctx);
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
        !/\?|\btotal\b/i.test(sentence) &&
        onlySavedTotal(sentence, ctx) &&
        !promisesPerson(sentence) &&
        !tellsAnySaved(sentence, ctx) &&
        !actsOf(sentence, true).length &&
        !/\b(?:no|sin)\b/.test(plain(sentence)) &&
        !readsAsClosed(sentence) &&
        !contradicts(sentence, ctx) &&
        !aheadOfTheOrder(sentence, ctx.known) &&
        !deniesDebt(sentence, ctx) &&
        !unbackedPayment(sentence, ctx) &&
        !unbackedRefund(sentence, ctx) &&
        !unprovenClosings(sentence, { created: new Set(), known: [], heard: ctx.heard }).length &&
        plainAnswer(sentence, true) === 'informs',
    )
    .map((sentence) => sentence.trim())
    .join('\n');
}
