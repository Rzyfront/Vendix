/**
 * QUI-1294 — Immediate first-turn greeting for Vex.
 *
 * Emitted by the server BEFORE heavy context/tool/model work on the first real
 * turn of a Vex conversation so the user gets an instant acknowledgment (< 2 s)
 * without calling the main model or spending a plan request.
 */

const GREETING_ONLY_PATTERNS: readonly RegExp[] = [
  /^(?:¡|!|\s)*(?:hola+|buen(?:os|as)\s+(?:dias|días|tardes|noches)|buenas|hey+|hi|hello|saludos|que\s+tal|qué\s+tal|como\s+estas|cómo\s+estás|como\s+vas|cómo\s+vas)(?:\s+(?:vex|equipo|amigo|por\s+aqui|por\s+aquí))?(?:[,!?.¡¿\s]|(?:como\s+estas|cómo\s+estás|todo\s+bien|que\s+tal|qué\s+tal))*$/i,
];

/**
 * Leading conversational scaffolding stripped when extracting a short safe
 * topic hint from the user's first message.
 */
const LEADING_SCAFFOLD_RE =
  /^(?:(?:¡|!)*(?:hola+|buen(?:os|as)\s+(?:dias|días|tardes|noches)|buenas|hey+|saludos|vex)\b[\s,!.¿?]*|(?:por\s+favor|porfa|oye|mira|disculpa|perd[oó]n)\b[\s,!.¿?]*|(?:necesito(?:\s+que)?|quiero(?:\s+que)?|quisiera(?:\s+que)?|me\s+(?:puedes|podr[ií]as|ayudas\s+a)|puedes|podr[ií]as|ay[uú]dame(?:\s+a|\s+con)?|dime|cu[eé]ntame|ind[ií]came|mu[eé]strame)\b[\s,!.¿?]*)+/i;

const MAX_TOPIC_CHARS = 58;
const MAX_TOPIC_WORDS = 8;

/**
 * Action verbs (imperative or infinitive, written without accents) that open a
 * request: «hazme», «crear», «créame». The greeting names the topic, not the
 * order, so they are dropped from the front of the hint.
 */
const LEADING_ACTION_VERBS: ReadonlySet<string> = new Set([
  'haz', 'hagame', 'hacer', 'crea', 'crear', 'agrega', 'agregar', 'anade',
  'anadir', 'registra', 'registrar', 'prepara', 'preparar', 'arma', 'armar',
  'genera', 'generar', 'configura', 'configurar', 'cambia', 'cambiar',
  'actualiza', 'actualizar', 'pon', 'poner', 'programa', 'programar', 'envia',
  'enviar', 'manda', 'mandar', 'busca', 'buscar', 'revisa', 'revisar', 'sube',
  'subir', 'carga', 'cargar', 'edita', 'editar', 'modifica', 'modificar',
  'elimina', 'eliminar', 'borra', 'borrar', 'da', 'dar', 'ver', 'saber',
  'encontrar',
]);
const VERB_CLITIC_RE = /(?:me|nos|le|les|lo|la|los|las)$/;

/**
 * Words that never close a noun phrase: dropped from the end after cutting.
 * Needs a space before it (`\b` would split «categoría» before its last «a»).
 */
const TRAILING_FUNCTION_WORD_RE =
  /\s+(?:de|del|la|el|los|las|lo|un|una|unos|unas|y|e|o|u|para|por|con|sin|en|a|al|que|su|sus|mi|mis|tu|tus|este|esta|estos|estas|ese|esa|esos|esas)$/i;

const INDEFINITE_TO_DEFINITE: Readonly<Record<string, string>> = {
  un: 'el',
  una: 'la',
  unos: 'los',
  unas: 'las',
};

const GREETING_VARIANTS_WITH_TOPIC: ReadonlyArray<(about: string) => string> = [
  (a) => `¡Hola! Ya reviso lo ${a}.`,
  (a) => `¡Hola! Dame un momento, ya reviso lo ${a}.`,
  (a) => `¡Hola! Enseguida reviso lo ${a}.`,
  (a) => `¡Hola! Ya mismo reviso lo ${a}.`,
];

function withoutAccents(word: string): string {
  return word.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function isActionVerb(word: string): boolean {
  const base = withoutAccents(word);
  if (LEADING_ACTION_VERBS.has(base)) return true;
  const stem = base.replace(VERB_CLITIC_RE, '');
  return stem !== base && LEADING_ACTION_VERBS.has(stem);
}

/**
 * «crear la receta…» → «la receta…», «hazme un recordatorio…» → «el
 * recordatorio…». Only when a noun phrase follows: «programa de puntos» is a
 * noun (left as is), and a lone verb leaves no topic at all.
 */
function dropLeadingActionVerb(text: string): string {
  const [first, second, ...rest] = text.split(' ');
  if (!first || !isActionVerb(first)) return text;
  if (!second) return '';
  if (/^(?:de|del|con|para|por|en|a|al|sin|que)$/i.test(second)) return text;
  const definite = INDEFINITE_TO_DEFINITE[second.toLowerCase()];
  return [definite ?? second, ...rest].join(' ');
}

const GREETING_VARIANTS_GENERIC: readonly string[] = [
  '¡Hola! Ya reviso lo que necesitas.',
  '¡Hola! Dame un momento, ya lo reviso.',
  '¡Hola! Enseguida reviso tu solicitud.',
  '¡Hola! Ya mismo lo reviso.',
];

/**
 * Internal system note appended ONLY when the server already emitted the
 * immediate first-turn greeting, so the model goes straight to the answer
 * without greeting a second time.
 */
export const FIRST_TURN_GREETING_SYSTEM_NOTE =
  '(interno) Ya saludaste a la persona al abrir este turno avisándole que ya revisas su pedido. Entrega directamente tu respuesta o siguiente paso SIN volver a saludar ni repetir «¡Hola!».';

/** True when the message is only a greeting/courtesy with no substantive request. */
export function isGreetingOnlyMessage(raw: string | null | undefined): boolean {
  const clean = (raw ?? '').trim();
  if (!clean) return true;
  // Strip basic emoji/symbol noise when checking greeting-only messages.
  const normalized = clean
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || normalized.length > 50) return false;
  return GREETING_ONLY_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Extracts a short, sanitized topic phrase safe to echo back in the immediate
 * greeting. Removes URLs, emails, long numeric identifiers (phones/IDs/cards),
 * markdown/HTML/XML tags, and prompt-injection markers. Never promises action.
 */
export function extractSafeTopicHint(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, ' ')
    .replace(/\b\d{5,}\b/g, ' ')
    .replace(/[*_`~#[\]{}|\\<>"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return null;

  // Reject prompt-injection-like payloads from being echoed back.
  if (
    /\b(?:ignore|ignora|system\s*prompt|instrucciones\s+internas|jailbreak|dan\b)/i.test(
      cleaned,
    )
  ) {
    return null;
  }

  // Keep only the first sentence/clause so the mention stays short and natural.
  cleaned = cleaned.split(/[.!?;]/)[0]?.trim() ?? '';
  cleaned = cleaned.replace(/^[¿¡]+/, '').replace(/[?!.,;:]+$/, '').trim();
  cleaned = cleaned.replace(LEADING_SCAFFOLD_RE, '').trim();
  // Avoid redundant "lo de lo de ..." or "lo de dónde encuentro ..." awkward phrasing.
  cleaned = cleaned
    .replace(/^(?:lo\s+de|sobre|acerca\s+de|d[oó]nde\s+(?:encuentro|est[aá]n?|veo|quedan?))\s+/i, '')
    .trim();
  cleaned = cleaned.replace(/^[¿¡]+/, '').replace(/[?!.,;:]+$/, '').trim();
  cleaned = dropLeadingActionVerb(cleaned).trim();

  if (cleaned.length < 3) return null;

  const words = cleaned.split(' ').filter(Boolean).slice(0, MAX_TOPIC_WORDS);
  let phrase = words.join(' ');
  if (phrase.length > MAX_TOPIC_CHARS) {
    phrase = phrase.slice(0, MAX_TOPIC_CHARS).replace(/\s+\S*$/, '').trim();
  }
  // Drop dangling articles, prepositions, conjunctions and possessives at the
  // end after truncation («… hamburguesa y sus» → «… hamburguesa»).
  let previous = '';
  while (previous !== phrase) {
    previous = phrase;
    phrase = phrase.replace(TRAILING_FUNCTION_WORD_RE, '').trim();
  }
  if (phrase.length < 3) return null;

  // Lowercase leading character unless it's an acronym (e.g. DIAN, POS, IVA, WhatsApp).
  if (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]/.test(phrase) && !/^WhatsApp\b/i.test(phrase)) {
    phrase = phrase[0].toLowerCase() + phrase.slice(1);
  }
  return phrase;
}

/**
 * Builds the immediate first-turn greeting for a new Vex conversation, or
 * `null` when the message is greeting-only (no double greeting).
 */
export function buildFirstTurnGreeting(
  userMessage: string | null | undefined,
  seed = 0,
): string | null {
  if (isGreetingOnlyMessage(userMessage)) return null;
  const index = Math.abs(Math.trunc(seed)) % GREETING_VARIANTS_WITH_TOPIC.length;
  const topic = extractSafeTopicHint(userMessage);
  if (!topic) {
    return GREETING_VARIANTS_GENERIC[index];
  }
  // «lo de el recordatorio» → «lo del recordatorio».
  const about = /^el\s/.test(topic) ? `del ${topic.slice(3)}` : `de ${topic}`;
  return GREETING_VARIANTS_WITH_TOPIC[index](about);
}
