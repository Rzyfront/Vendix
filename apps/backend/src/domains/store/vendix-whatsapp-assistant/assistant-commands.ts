/** Consultas fijas: las responde Vendix, sin IA (S18). */
export type FixedQueryKey = 'sales' | 'low_stock' | 'cash' | 'payments' | 'orders';

export type AssistantCommand =
  | { kind: 'menu' }
  | { kind: 'help' }
  | { kind: 'support' }
  | { kind: 'stores'; page: number; name?: string }
  | { kind: 'choose_store'; store_id: number }
  | { kind: 'query'; query: FixedQueryKey }
  | { kind: 'approve'; id: number }
  | { kind: 'discard'; id: number }
  | { kind: 'transfer'; id: number }
  /** Cambio que propuso una IA externa (QUI-1385). */
  | { kind: 'mcp_approve'; id: number }
  | { kind: 'mcp_discard'; id: number }
  /** «¿Entraron 45 mil?». `amount: null`: falta la foto o el valor. */
  | { kind: 'payment'; amount: number | null }
  /** Uno de varios pagos iguales. */
  | { kind: 'payment_pick'; check_id: number; notice_id: number }
  | { kind: 'payment_apply'; check_id: number; payment_ref: string }
  | { kind: 'ask'; question: string };

export const CHOICE = {
  menu: 'wa:menu',
  support: 'wa:support',
  stores: (page = 1) => `wa:stores:${page}`,
  store: (id: number) => `wa:store:${id}`,
  query: (key: FixedQueryKey) => `wa:query:${key}`,
  approve: (id: number) => `wa:approve:${id}`,
  discard: (id: number) => `wa:discard:${id}`,
  transfer: (id: number) => `wa:transfer:${id}`,
  approveMcp: (id: number) => `wa:mcp-approve:${id}`,
  discardMcp: (id: number) => `wa:mcp-discard:${id}`,
  pickPayment: (check_id: number, notice_id: number) => `wa:pay-pick:${check_id}_${notice_id}`,
  applyPayment: (check_id: number, payment_ref: string) => {
    const [type, id] = payment_ref.split(':');
    return `wa:pay-apply:${check_id}_${type === 'payment_request' ? 'r' : 'o'}${id}`;
  },
};

const QUERY_KEYS: FixedQueryKey[] = ['sales', 'low_stock', 'cash', 'payments', 'orders'];

const WORDS: [RegExp, AssistantCommand][] = [
  [/^(menu|inicio|opciones|hola|buenas|buenos dias|buenas tardes|buenas noches)$/, { kind: 'menu' }],
  [/^(ayuda|help)$/, { kind: 'help' }],
  [
    /^(soporte|asesor|persona|(quiero )?hablar con (soporte|un asesor|una persona|alguien)( de soporte)?)$/,
    { kind: 'support' },
  ],
  [/^(tiendas?|mis tiendas|(quiero )?cambiar( de)? tienda)$/, { kind: 'stores', page: 1 }],
  [
    /^(ventas( de)? hoy|(cuanto|cuantas ventas) (vendi|vendimos|se vendio|se ha vendido|he vendido|hemos vendido|llevo vendido|llevamos vendido|llevo|llevamos|hice|hicimos) hoy|como van las ventas( de)? hoy)$/,
    { kind: 'query', query: 'sales' },
  ],
  [
    /^((que|que productos?|cuales productos) se (esta|estan) (acabando|agotando)|(que )?productos? (que estan )?por (agotarse|acabarse)|(que )?(esta|hay) por agotarse)$/,
    { kind: 'query', query: 'low_stock' },
  ],
  [
    /^(cajas abiertas|(que|cuales|cuantas) cajas (estan|hay|tengo) abiertas|hay cajas abiertas)$/,
    { kind: 'query', query: 'cash' },
  ],
  [
    /^((que|cuantos|hay) )?pagos (hay |tengo |estan |faltan )?por confirmar$/,
    { kind: 'query', query: 'payments' },
  ],
  [/^((que|cuantos|hay) )?pedidos nuevos( hay| tengo)?( hoy)?$/, { kind: 'query', query: 'orders' }],
];

/** Minúsculas, sin tildes ni signos: «¿Cuánto vendí hoy?» → «cuanto vendi hoy». */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Solo frases completas: «cuánto vendí hoy en línea» o «cuánto vendí ayer» no
 * son la consulta fija y van a Vex, que sí entiende el matiz.
 */
export function readCommand(text: string): AssistantCommand {
  const plain = normalizeText(text).replace(/^(hola|oye|vex|por favor) (?=\S)/, '').replace(/ por favor$/, '');
  for (const [pattern, command] of WORDS) if (pattern.test(plain)) return command;
  const named = /^(?:cambiar a )?tienda (.+)$/.exec(plain);
  if (named) return { kind: 'stores', page: 1, name: named[1] };
  const payment = readPaymentQuestion(text);
  if (payment) return payment;
  return { kind: 'ask', question: text.trim() };
}

const ARRIVED = /\b(entro|entraron|llego|llegaron|cayo|cayeron|ingreso|ingresaron|se reflejo|se reflejaron)\b/;
const CHECK_THIS =
  /^(me )?(confirma|confirmame|confirmas|confirmar|revisa|revisame|revisas|verifica|verificame|verificas) (este|ese|el|un) (pago|comprobante)$/;
const DID_IT_ARRIVE = /^(ya )?(entro|llego|cayo|se reflejo) (ya )?(el|este|ese|la|esta|esa) (pago|plata|transferencia)( ya)?$/;
/** Otra pregunta, u otro momento: eso lo entiende Vex. */
const NOT_THIS_PAYMENT =
  /\b(cuant[oa]s?|unidades|productos?|pedidos?|orden(?:es)?|facturas?|mesas?|ventas?|clientes?|mercancia|cajas?|hoy|ayer|antier|anoche|manana|tarde|semana|mes|hora|horas|desde|entre|lunes|martes|miercoles|jueves|viernes|sabado|domingo|am|pm|a las?)\b/;

/** Se habla de plata aunque el número venga suelto. */
const MONEY = /\b(pesos|cop|plata|pagos?|transferencias?|consignacion(es)?)\b/;
/** «2000 vasos»: tras el número viene lo que se cuenta, no un complemento como «hace un momento». */
const COUNTED_THINGS =
  /\d ?(?:mil|lucas|k|millon|millones|palos?)? (?!(?:mil|lucas|k|millon|millones|palos?|hace|ya|ahora|ahorita|recien|de|del|a|al|en|por|para|con|y|o|un|este|ese|si|no|gracias)\b)[a-z]/;

/** «45 mil», «$45.000», «45000 pesos», «1,2 millones». Un pedazo de un número más largo, como un celular, no es un valor. */
export function readSpokenAmount(text: string): number | null {
  const words = /(?<![\d.,])(\d+(?:[.,]\d{1,2})?)\s*(mil|lucas|k|millon(?:es)?|millón|palos?)\b(.*)/i.exec(text);
  if (words) {
    // «45 mil 500»: mejor preguntar que buscar otro valor.
    if (/\d/.test(words[3])) return null;
    const unit = /^(mil|lucas|k)$/i.test(words[2]) ? 1_000 : 1_000_000;
    return Math.round(Number(words[1].replace(',', '.')) * unit);
  }
  const digits = /(?<!\d[\d.,\s-]*)(\d{1,3}(?:[.,]\d{3})+|\d{4,9})(?![\d.,\s-]*\d)/.exec(text);
  return digits ? Number(digits[1].replace(/\D/g, '')) : null;
}

/** Solo lo que se entiende sin duda. Lo demás sigue siendo una pregunta para Vex. */
function readPaymentQuestion(text: string): AssistantCommand | null {
  const plain = normalizeText(text).replace(/^(hola|oye|vex|por favor) (?=\S)/, '').replace(/ por favor$/, '');
  if (CHECK_THIS.test(plain) || DID_IT_ARRIVE.test(plain)) return { kind: 'payment', amount: null };
  if (!ARRIVED.test(plain) || NOT_THIS_PAYMENT.test(plain)) return null;
  if (!text.includes('$') && !MONEY.test(plain) && COUNTED_THINGS.test(plain)) return null;
  const amount = readSpokenAmount(text);
  return amount && amount >= 1_000 ? { kind: 'payment', amount } : null;
}

/** Con un cambio esperando, esto no es una pregunta: se aprueba con el botón. */
export function soundsLikeApproval(text: string): boolean {
  return /^(si|ok|dale|listo|hagale|apruebo|aprobar|aprobado|aprueba|confirmo|confirmar|confirmado|si (apruebo|confirmo))$/.test(
    normalizeText(text),
  );
}

/** Solo un valor: «150.000», «$ 150.000 pesos». */
export const looksLikeAmount = (text: string): boolean => /^\s*\$?[\s\d.,']*\d[\s.,']*(?:pesos|cop)?\.?\s*$/i.test(text);

/** `null`: una opción que este chat no conoce. */
export function readChoice(id: string): AssistantCommand | null {
  if (id === CHOICE.menu) return { kind: 'menu' };
  if (id === CHOICE.support) return { kind: 'support' };
  const pick = /^wa:pay-pick:([1-9]\d{0,8})_([1-9]\d{0,8})$/.exec(id);
  if (pick) return { kind: 'payment_pick', check_id: Number(pick[1]), notice_id: Number(pick[2]) };
  const apply = /^wa:pay-apply:([1-9]\d{0,8})_([or])([1-9]\d{0,9})$/.exec(id);
  if (apply) {
    return {
      kind: 'payment_apply',
      check_id: Number(apply[1]),
      payment_ref: `${apply[2] === 'r' ? 'payment_request' : 'order_payment'}:${apply[3]}`,
    };
  }
  const [, scope, value] = /^wa:(stores|store|query|approve|discard|transfer|mcp-approve|mcp-discard):(\w+)$/.exec(id) ?? [];
  if (scope === 'query') {
    const query = QUERY_KEYS.find((key) => key === value);
    return query ? { kind: 'query', query } : null;
  }
  const number = /^\d{1,9}$/.test(value ?? '') ? Number(value) : 0;
  if (number < 1) return null;
  if (scope === 'stores') return { kind: 'stores', page: number };
  if (scope === 'approve' || scope === 'discard' || scope === 'transfer') return { kind: scope, id: number };
  if (scope === 'mcp-approve') return { kind: 'mcp_approve', id: number };
  if (scope === 'mcp-discard') return { kind: 'mcp_discard', id: number };
  return scope === 'store' ? { kind: 'choose_store', store_id: number } : null;
}
