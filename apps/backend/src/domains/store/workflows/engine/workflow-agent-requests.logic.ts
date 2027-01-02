/**
 * Review r12 of QUI-1547 (M1) · What the store asks the customer for, by what
 * the message contains and not by how far apart its words are: a list of two or
 * more data («Nombre, Teléfono, Dirección», «✅ Nombre ✅ Barrio», «1. Nombre»)
 * or a verb of asking and the datum it asks for, anywhere in the sentence.
 * A request counts like a question: it gives nothing for done, and whatever the
 * text says around it is still judged. Pure: nothing here reads the database.
 */

export const DATUM =
  '(?:nombre|apellido|direccion|barrio|telefono|celular|numero|correo|cedula|documento|talla|color|sabor|tamano|cantidad|hora|horario|fecha|dia|pago|comprobante|opcion|variante|servicio|producto|cual|cuales|cuantos?|cuantas?|donde|como)';

/** Lower case without accents, same length; «sí» is not the «si» of a condition. */
export const plain = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/(^|[^\p{L}])sí(?!\p{L})/gu, '$1ya')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** A datum the customer gives, as a form or a list names it. */
const FIELD =
  '(?:nombres?|apellidos?|direccion(?:es)?|ubicacion|barrio|apartamento|apto|casa|torre|piso|conjunto|ciudad|municipio|telefonos?|celular|whatsapp|numero|correo|e-?mail|cedula|nit|documento|identificacion|tallas?|color(?:es)?|sabor(?:es)?|tamano|cantidad(?:es)?|horas?|horario|fecha|dia|(?:metodo|medio|forma|tipo) de (?:pago|envio|entrega)|pagos?|comprobante|servicio|productos?|pedido|orden|referencia|personas|observaciones|indicaciones|notas?|fotos?|captura|pantallazo|soporte|detalles?)';
const ARTICLE = '(?:(?:tus?|sus?|el|la|los|las|un|una|de|del|con|y|e|o|n\\.?º) )*';

/** Something that is, happened or happens: never part of what is asked for. */
const TELLS_A_FACT =
  /\b(?:ya|quedo|quedaron|quedaste|quedas?|quedan|esta|estas|estan|estamos|fue|fueron|ha|han|hemos|va|van|vas|voy|sale|salen|salio|salga|llega|llegan|llegara|llego|llegue|viene|vienen|marchan?|preparamos|enviamos|entregamos|recibimos|tenemos|tengo|es|son|list[oa]s?|hech[oa]s?|activ[oa]s?|firme|exitos[oa]s?|en (?:la |el |nuestr[oa] )?(?:camino|cocina|preparacion|marcha|ruta|proceso|sistema|agenda|lista|cola|fila|curso))\b|\b(?!(?:detallad|preferid|desead|apellid|pedid|comid|bebid|cantidad|ciudad|necesitad|indicad|requerid|cuidad|entrad|fachad|cada\b|nada\b))\p{L}{3,}(?:ad|id)[oa]s?\b|\$|\b\d/u;

/** «Nombre completo», «tu dirección de entrega», «método de pago (efectivo o transferencia)» */
const ITEM = new RegExp(`^${ARTICLE}${FIELD}(?!\\p{L})(?<more>.*)$`, 'u');

/**
 * Review r19 (M1) · «Lo que quieres y cantidades», «qué deseas pedir», «cuántas
 * unidades»: what they buy is one more datum of the list, without its name.
 */
const WHAT_THEY_WANT = new RegExp(
  `^(?:y )?(?:(?:lo|(?:el|la|los|las) \\p{L}+) que|que(?: \\p{L}+)?|cual(?:es)?(?: \\p{L}+)?|cuant[oa]s?(?: \\p{L}+)?) (?:te |le |se te |se le )?(?:quieres?|quisieras?|deseas?|desearias?|necesitas?|buscas?|prefieres?|gustaria|interesan?|antojan?|provocan?|vas a(?= \\p{L}+[aei]r\\b))(?!\\p{L})(?<more>.*)$|^(?:y )?cuant[oa]s(?: (?:unidades|porciones|de cada (?:un[oa]|producto)))?$`,
  'u',
);

/** How a store separates the things of a list: bullets, numbers, emojis, commas, lines. */
const BULLET = /(?:^|(?<=[\s:,;.]))(?:[-*•·▪◦‣–—]+|\d{1,2}\s?[.)º]|\d\uFE0F?\u20E3)\s*(?=[*_]*\p{L})|[\p{Extended_Pictographic}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]+/gmu;

const bare = (text: string): string =>
  text
    .replace(/[^\p{L}\d$()]+/gu, ' ')
    .replace(/\(([^)]*)\)?/g, (_all, inside: string) => (TELLS_A_FACT.test(inside) ? ` ${inside} ` : ' '))
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The name of a datum and nothing told about it. */
function isItem(part: string): boolean {
  const match = ITEM.exec(bare(part)) ?? WHAT_THEY_WANT.exec(bare(part));
  return !!match && !TELLS_A_FACT.test(match.groups?.more ?? '');
}

/** «Datos para tu pedido:», over the list. */
const isHeading = (part: string): boolean => /^(?:(?:tus|los|estos|sus) )?(?:datos|informacion)\b/.test(bare(part)) && !TELLS_A_FACT.test(bare(part));

const STEMS = 'envi|escrib|mand|indi[cq]u?|confirm|c[uo]e?nt|compart|regal|pas|dej|facilit|proporcion|suministr|brind|complet|llen|diligenci|respond|ayud|d|dig|cont';
/** They can only be said to the customer: «envíanos», «dime», «me compartes», «¿puedes darnos…». */
const TO_YOU = new RegExp(
  [
    // «Solo falta que me digas cómo vas a pagar»
    `\\bfalta(?:ria)? que (?:me|nos) (?:digas?|cuentes?|confirmes?|des|de|envies?|indiques?|compartas?|regales?|pases?|escribas?|mandes?)\\b`,
    `\\b(?:${STEMS})[aei]n?(?:me|nos)(?:l[oa]s?)?\\b|\\b(?:dime|dinos|dimel[oa]s?|haznos|hazme)(?: (?:llegar|saber))?\\b`,
    '\\b(?:me|nos) (?:envias|escribes|mandas|indicas|confirmas|cuentas|compartes|regalas|pasas|dejas|facilitas|das|dices|ayudas|envie|comparta|indique|confirme|regale)\\b',
    `\\b(?:me|nos) (?:puedes?|podrias?) \\p{L}+[aei]r\\b|\\b(?:puedes?|podrias?) (?:${STEMS})[aei]r(?:me|nos)(?:l[oa]s?)?\\b`,
  ].join('|'),
  'u',
);
/** What the store still lacks. */
const LACKS = /\b(?:(?:me|nos|te) )?(?:necesito|necesitamos|necesitaria(?:mos)?|requerimos|requiero|faltan?|faltaria[ns]?|hace[ns]? falta|solicitamos|quedan? pendientes?)\b/;
/** The same words tell what somebody else does: «la tienda confirma tu dirección». */
const IMPERATIVE =
  /\b(?:envia|envie|escribe|escriba|manda|mande|indica|indique|confirma|confirme|comparte|comparta|regala|regale|completa|complete|llena|llene|diligencia|diligencie|proporciona|proporcione|responde|responda|elige|elija|escoge|escoja)\b/;
/** «La tienda confirma», «te confirma», «para que confirme» */
const BY_SOMEONE = /\b(?:te|se|les?|l[oa]s?|nos|me|ya|que|quien|donde|alguien)\s*$|^(?!\s*(?:para|con|por|antes|si|cuando|en|a)\b)(?:.*\s)?(?:el|la|los|las|una?|nuestr[oa]s?|tus?|sus?) \p{L}+.*$/u;
const DENIED = /\b(?:no|nunca|tampoco|sin|nada)\b(?:\s+\p{L}+){0,2}\s*$/u;

interface Request {
  /** Where the verb starts and ends. */
  at: number;
  end: number;
}
/** The verb that asks in a clause (already `plain`), or null. */
function requestIn(clause: string): Request | null {
  for (const pattern of [TO_YOU, LACKS, IMPERATIVE]) {
    const match = pattern.exec(clause);
    if (!match) continue;
    const before = clause.slice(0, match.index);
    if (DENIED.test(before) || (pattern === IMPERATIVE && BY_SOMEONE.test(before))) continue;
    return { at: match.index, end: match.index + match[0].length };
  }
  return null;
}

const ASKED_FOR = new RegExp(`\\b(?:${FIELD}|${DATUM}|datos|informacion)\\b`);
/** «Dime cuál es tu dirección», «confírmanos si está bien el teléfono»: it asks, it tells nothing. */
const INDIRECT = new RegExp(`^ (?:por favor )?(?:si|cual(?:es)?|donde|como|cuant[oa]s?|quien|(?:a |con |en |de )?que (?:${FIELD}|${DATUM}))\\b`, 'u');
/** «Y a dónde te lo enviamos», with its accent: it asks, whatever its verb. */
const ASKS_INSIDE = /^\s*(?:por favor )?(?:(?:a|de|con|en|para|por|desde|hasta) )?(?:qué|cuál(?:es)?|dónde|cómo|cuánt[oa]s?|cuándo|quién(?:es)?)(?!\p{L})/iu;
/** «…tu pedido que ya está en camino»: something is told in it. */
const TELLS_INSIDE = /\b(?:ya|quedo|salio|listo|lista|cocina|preparacion|camino|marcha|ruta|(?:pedido|orden|cita|reserva) (?:va|esta|sale|llega))\b|\b(?!(?:comid|bebid|pedid|medid)[oa])\p{L}{3,}(?:ad|id)[oa]s?\b/u;
const asksInside = (said: string): boolean => ASKS_INSIDE.test(said) && !TELLS_INSIDE.test(plain(said));
const ALL_THE_DATA = /\b(?:datos?|informacion|siguientes?|esto)\b/;
/** «En un solo mensaje», «por favor», «para tu domicilio», «cuando puedas». */
const AROUND_IT = /^(?:por favor|porfa\p{L}*|gracias|en|para|con|sin|cuando|asi|tambien|ademas|solo|todo|junto|exact[oa]|complet[oa]|si)\b/u;
/** «Para tomar tu pedido», before what is asked. */
const PURPOSE = /^(?:(?:entonces|y|ahora|listo|perfecto|claro) )*(?:para|antes de) (?:poder )?\p{L}+[aei]r(?:te|se|me|nos)?(?:l[oa]s?)?\b/u;
const POLITE = /\b(?:por favor|porfa\p{L}*|aun|todavia|solo|solamente|ademas|tambien|entonces|ahora|y)\b/gu;
const CONDITION = /^(?:y )?(?:si|cuando|apenas|una vez)\b/;
/** «Ya tenemos tu nombre, teléfono y dirección»: it lists what it has. */
const HAS_THEM =
  /\b(?:ya|tenemos|tengo|recib\p{L}*|registr\p{L}*|anot\p{L}*|apunt\p{L}*|guard\p{L}*|tom[eo]\p{L}*|confirmad\p{L}*|gracias por|quedo|quedaron|con (?:tus?|sus?|el|la|es[eao]s?))\b/u;

interface Piece {
  text: string;
  /** As it was written: the accents tell «cambié» from «cambie». */
  said: string;
  /** What separated it from the one before. */
  by: string;
}
const SEPARATOR = /\u0001+|,(?!\d)|;|:(?!\/\/|\d)|[.!?…]+(?=\s|$)|\n+|\s(?:y|e|o|pero)\s/gu;

/** The text in pieces, as a list or a sentence separates them. Every replacement keeps the length. */
function piecesOf(text: string): Piece[] {
  const whole = text.normalize('NFC');
  const marked = plain(whole)
    // «(efectivo o transferencia)» explains the datum: it is not another piece.
    .replace(/\([^()\n]*\)/g, (inside) => inside.replace(/,/g, ' ').replace(/\s(?:y|e|o)\s/g, '   '))
    .replace(BULLET, (mark) => '\u0001'.repeat(mark.length));
  const pieces: Piece[] = [];
  let from = 0;
  let by = '';
  const add = (to: number) => pieces.push({ text: marked.slice(from, to), said: whole.slice(from, to).trim(), by });
  for (const match of marked.matchAll(SEPARATOR)) {
    add(match.index);
    from = match.index + match[0].length;
    by = match[0];
  }
  add(marked.length);
  return pieces.filter((piece) => /[\p{L}\d]/u.test(piece.text));
}

const ENDS = /^[.!?…]/;

/**
 * `listed`: it names two or more data and gives none of them (nor says that it
 * already has them). `rest`: what the text says besides asking, piece by piece.
 */
function read(text: string): { listed: boolean; asked: boolean; rest: string[] } {
  const pieces = piecesOf(text);
  const fields = new Set<string>();
  let has = false;
  pieces.forEach(({ text: piece, by }, i) => {
    if (ENDS.test(by)) has = false;
    // «Nombre: Ana»: it is given, not asked for.
    const value = pieces[i + 1]?.by === ':' && !isItem(pieces[i + 1].text);
    if (requestIn(piece)) has = false;
    else if (isItem(piece) && !has && !value) fields.add(bare(piece));
    else if (HAS_THEM.test(piece)) has = true;
  });
  const listed = fields.size >= 2;

  const rest: string[] = [];
  let asked = false;
  let asking = false;
  pieces.forEach(({ text: piece, said, by }, i) => {
    if (ENDS.test(by)) asking = false;
    const clause = piece.trim();
    const request = requestIn(clause);
    if (request) {
      const what = clause.slice(request.end);
      const whatSaid = said.slice(request.end);
      const end = pieces.findIndex((next, at) => at > i && ENDS.test(next.by));
      const following = pieces.slice(i + 1, end < 0 ? undefined : end).some((next) => (ASKED_FOR.test(next.text) && !TELLS_A_FACT.test(next.text)) || asksInside(next.said));
      // «Tu dirección, compártela por aquí»
      const named = /l[oa]s?$/.test(clause.slice(request.at, request.end)) && ASKED_FOR.test(pieces.slice(0, i).map((one) => one.text).join(' '));
      if ((ASKED_FOR.test(what) || following || named || ((listed || asked) && ALL_THE_DATA.test(what))) && (INDIRECT.test(what) || asksInside(whatSaid) || !TELLS_A_FACT.test(what))) {
        asking = true;
        asked = true;
        const before = clause.slice(0, request.at).replace(POLITE, ' ').trim();
        if (before && (!PURPOSE.test(before) || TELLS_A_FACT.test(before.replace(PURPOSE, ' ')))) rest.push(said.slice(0, request.at));
        return;
      }
    }
    if ((asking || listed) && isItem(piece)) return;
    // «Dime tu dirección y cómo vas a pagar»
    if (asking && asksInside(said)) return;
    if (listed && isHeading(piece)) return;
    if ((asking || listed) && AROUND_IT.test(bare(piece)) && !TELLS_A_FACT.test(bare(piece))) return;
    // «Si vas a transferir, envía el comprobante»
    const next = pieces[i + 1];
    if (CONDITION.test(clause) && next && !ENDS.test(next.by) && requestIn(next.text)) return;
    rest.push(said);
  });
  return { listed, asked: asked || listed, rest };
}

/** Review r17 (m3) · «Para despacharlo necesito:», over the list: the verb that asks and what it is for. */
function opensList(line: string): boolean {
  const clause = line.replace(/\s+/g, ' ').trim();
  const request = /:$/.test(clause) ? requestIn(clause) : null;
  if (!request) return false;
  const before = clause.slice(0, request.at).replace(POLITE, ' ').replace(/[^\p{L}\d]+/gu, ' ').trim();
  const after = bare(clause.slice(request.end));
  return (!before || (PURPOSE.test(before) && !TELLS_A_FACT.test(before.replace(PURPOSE, ' ')))) && (!after || ((ALL_THE_DATA.test(after) || AROUND_IT.test(after)) && !TELLS_A_FACT.test(after)));
}

/** The text asks the customer for data, whatever else it says. */
export const requestsData = (text: string): boolean => read(text).asked;

/** The text lists the data it needs: each line of it is only the name of one. */
export const listsData = (text: string): boolean => read(text).listed;

/**
 * What is left of a sentence without what it asks for: the sentence as it was
 * when it asks for nothing. `listed`: the whole text is a list of data, so a
 * line with only the name of one is part of the request.
 */
export function withoutRequests(sentence: string, listed = false): string {
  const { asked, rest } = read(sentence);
  if (asked) return rest.join(', ').trim();
  if (!listed) return sentence;
  const line = plain(sentence).replace(BULLET, ' ');
  if (isItem(line) || isHeading(line)) return '';
  // «Genial, Ana 😊 Para enviártelo necesito:»: what comes before is still judged.
  const whole = sentence.normalize('NFC');
  const marked = plain(whole).replace(BULLET, (mark) => '\u0001'.repeat(mark.length));
  const from = Math.max(marked.lastIndexOf('\u0001'), marked.lastIndexOf(','), marked.lastIndexOf('!')) + 1;
  return opensList(marked.slice(from)) ? whole.slice(0, from).replace(/,$/, '') : sentence;
}

/** «1. Nombre 2. Dirección» with bullets: the dot of a number does not end a sentence. */
export const withBullets = (text: string): string =>
  text.replace(/(?<![\p{L}\d.,$])\d{1,2}\s?[.)º]\s*(?=([^\n\d.,;:]{3,40}))/gu, (said, next: string) => (isItem(plain(next)) ? '• ' : said));
