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
  return { kind: 'ask', question: text.trim() };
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
