import {
  normalizeSearchText,
  tokenizeIntent,
} from '../../common/utils/search-text.util';
import {
  intentTerms,
  localToolScores,
  type ToolDocument,
} from '../tools/tool-catalog';

/**
 * Domains that belong to agent plumbing, never to merchant business areas.
 * Excluded from both the dynamic Vex scope and the lexical pre-cut check.
 */
export const VEX_PLUMBING_DOMAINS: ReadonlySet<string> = new Set([
  'capabilities',
  'discovery',
  'turn',
  'ui',
  'vex_batches',
  'vex_blocks',
  'planning',
  'playbooks',
  'recipes_memory',
  'ai-toolbox',
  'api-bridge',
  'code_execution',
  'capability_requests',
  'storefront',
]);

/** Meta/plumbing tool names excluded from lexical pre-cut matching. */
const PLUMBING_TOOLS: ReadonlySet<string> = new Set([
  'search_tools',
  'describe_tool',
  'list_capabilities',
  'list_endpoints',
  'explain_capability',
  'call_endpoint',
  'write_endpoint',
  'finish_turn',
  'propose_plan',
  'ask_user',
  'revise_plan',
  'pause_plan',
  'complete_plan',
  'propose_write_batch',
  'request_capability',
  'search_playbooks',
  'load_playbook',
  'search_recipes',
  'load_recipe',
  'compute',
  'read_attachment',
  'run_code',
  'run_analysis',
  'run_readonly_script',
  'semantic_search',
]);

/**
 * Friendly Spanish descriptions for canonical Vendix domains. Any domain NOT
 * listed here still enters the dynamic scope automatically using its readable
 * name (dashes/underscores turned into spaces), so new modules never need
 * manual updates to stop being rejected as off-topic.
 */
export const VEX_DOMAIN_LABELS_ES: Readonly<Record<string, string>> = Object.freeze({
  products: 'productos, servicios y variantes',
  categories: 'categorías de productos',
  brands: 'marcas',
  inventory: 'inventario, stock, bodegas y ajustes',
  orders: 'pedidos, órdenes y ventas',
  pos: 'punto de venta (POS)',
  customers: 'clientes y CRM',
  crm: 'CRM, mensajes y plantillas de WhatsApp y correo',
  templates: 'plantillas de WhatsApp, correo e impresión',
  'print-formats': 'formatos y plantillas de impresión',
  suppliers: 'proveedores',
  'purchase-orders': 'compras y órdenes de compra',
  purchases: 'compras',
  'cash-registers': 'cajas, turnos y arqueos',
  'cash-register': 'cajas, turnos y arqueos',
  accounting: 'contabilidad, PUC y asientos',
  invoicing: 'facturación electrónica DIAN',
  'dian-config': 'configuración DIAN y resoluciones',
  fiscal: 'impuestos y declaraciones fiscales',
  taxes: 'impuestos y tarifas',
  payroll: 'nómina, empleados y PILA',
  employees: 'empleados y personal',
  expenses: 'gastos y egresos',
  payments: 'pagos y medios de pago',
  receivables: 'cartera y cuentas por cobrar',
  payables: 'cuentas por pagar',
  'receivables-payables': 'cartera, cuentas por cobrar y por pagar',
  pricing: 'precios, listas y tarifas',
  promotions: 'promociones y descuentos',
  coupons: 'cupones',
  recipes: 'recetas, insumos, ingredientes y escandallos',
  kitchen: 'cocina y comandas (KDS)',
  kds: 'cocina y pantallas KDS',
  menus: 'cartas, menús y platos',
  tables: 'mesas y sesiones de restaurante',
  reservations: 'agenda, citas, reservas y duración de servicios',
  bookings: 'agenda, citas, reservas y duración de servicios',
  reminders: 'recordatorios, tareas, bitácora y seguimiento',
  followups: 'seguimientos y recordatorios',
  memberships: 'membresías y planes de clientes',
  workflows: 'flujos y automatizaciones',
  dispatch: 'despachos, envíos y rutas de entrega',
  'dispatch-routes': 'rutas de despacho y entregas',
  shipping: 'envíos y tarifas de domicilio',
  returns: 'devoluciones y reembolsos',
  refunds: 'reembolsos',
  quotations: 'cotizaciones',
  layaway: 'separados y abonos',
  'gift-cards': 'tarjetas de regalo',
  loyalty: 'fidelización y puntos',
  analytics: 'analíticas, KPIs y reportes',
  reports: 'reportes y exportaciones',
  settings: 'configuración de tienda y organización',
  users: 'usuarios y roles',
  roles: 'roles y permisos',
  apps: 'apps y páginas de la tienda',
  ecommerce: 'tienda en línea y catálogo público',
  notifications: 'notificaciones y alertas',
  'help-center': 'centro de ayuda y cómo usar Vendix',
  help: 'ayuda y guías de uso de Vendix',
  subscriptions: 'suscripción y plan de Vendix',
  imports: 'importación masiva de datos',
  'bulk-import': 'importación masiva de datos',
  documents: 'documentos y adjuntos',
  commissions: 'comisiones de vendedores',
  warranties: 'garantías',
  'work-orders': 'órdenes de trabajo y talleres',
  vehicles: 'vehículos de reparto',
});

/** Extra normalized Spanish keywords per domain for lexical pre-cut recall. */
const DOMAIN_KEYWORDS_ES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  recipes: ['receta', 'recetas', 'insumo', 'insumos', 'ingrediente', 'ingredientes', 'escandallo', 'bom', 'hamburguesa'],
  kitchen: ['cocina', 'comanda', 'comandas', 'kds', 'preparacion'],
  menus: ['carta', 'cartas', 'menu', 'menus', 'plato', 'platos'],
  tables: ['mesa', 'mesas', 'salon', 'cuenta'],
  crm: ['plantilla', 'plantillas', 'whatsapp', 'mensaje', 'correo', 'campana'],
  templates: ['plantilla', 'plantillas', 'whatsapp', 'correo', 'impresion', 'ticket'],
  'print-formats': ['plantilla', 'impresion', 'ticket', 'termica', 'formato', 'recibo'],
  reminders: ['recordatorio', 'recordatorios', 'tarea', 'tareas', 'pendiente', 'cita', 'bitacora'],
  followups: ['recordatorio', 'recordatorios', 'seguimiento', 'tarea', 'pendiente'],
  reservations: ['cita', 'citas', 'reserva', 'reservas', 'agenda', 'agendar', 'duracion', 'servicio', 'horario'],
  bookings: ['cita', 'citas', 'reserva', 'reservas', 'agenda', 'agendar', 'duracion', 'servicio', 'horario'],
  memberships: ['membresia', 'membresias', 'plan', 'renovacion', 'socio'],
  workflows: ['flujo', 'flujos', 'automatizacion', 'automatizaciones', 'regla', 'disparador'],
  products: ['producto', 'productos', 'servicio', 'servicios', 'variante', 'duracion', 'sku', 'precio', 'catalogo'],
  inventory: ['inventario', 'stock', 'bodega', 'existencias', 'kardex', 'ajuste', 'traslado'],
  orders: ['pedido', 'pedidos', 'orden', 'ordenes', 'venta', 'ventas', 'pos'],
  customers: ['cliente', 'clientes', 'tercero', 'comprador'],
  suppliers: ['proveedor', 'proveedores', 'compra', 'compras'],
  'purchase-orders': ['compra', 'compras', 'proveedor', 'orden'],
  accounting: ['contabilidad', 'asiento', 'asientos', 'puc', 'balance', 'pyg'],
  invoicing: ['factura', 'facturas', 'facturacion', 'dian', 'nota', 'resolucion'],
  payroll: ['nomina', 'empleado', 'empleados', 'liquidacion', 'pila', 'parafiscales', 'salario'],
  expenses: ['gasto', 'gastos', 'egreso', 'egresos'],
  'cash-registers': ['caja', 'cajas', 'arqueo', 'cierre', 'turno'],
  promotions: ['promocion', 'promociones', 'descuento', 'cupon', 'cupones'],
  dispatch: ['despacho', 'despachos', 'envio', 'envios', 'domicilio', 'remision', 'ruta'],
  shipping: ['envio', 'envios', 'domicilio', 'tarifa', 'distancia'],
  quotations: ['cotizacion', 'cotizaciones', 'presupuesto'],
  analytics: ['analitica', 'analiticas', 'reporte', 'reportes', 'kpi', 'dashboard', 'ventas'],
  reports: ['reporte', 'reportes', 'exportar', 'excel', 'informe'],
  settings: ['configuracion', 'ajustes', 'tienda', 'horario', 'moneda', 'impuesto'],
  users: ['usuario', 'usuarios', 'rol', 'roles', 'permiso', 'permisos'],
  'help-center': ['ayuda', 'tutorial', 'como', 'donde', 'encuentro', 'encontrar', 'guia'],
  apps: ['app', 'pagina', 'diseno', 'tienda', 'storefront'],
  loyalty: ['puntos', 'fidelizacion', 'lealtad', 'recompensa'],
  'gift-cards': ['bono', 'tarjeta', 'regalo'],
  layaway: ['separado', 'separados', 'abono', 'abonos'],
});

const MAX_DYNAMIC_SCOPE_CHARS = 3_400;

function humanizeDomain(domain: string): string {
  const normalized = domain.trim().toLowerCase().replace(/_/g, '-');
  return (
    VEX_DOMAIN_LABELS_ES[normalized] ??
    VEX_DOMAIN_LABELS_ES[domain.trim().toLowerCase()] ??
    normalized.replace(/-/g, ' ')
  );
}

/**
 * Builds Vex's dynamic guardrail scope from the real registered capabilities
 * and API catalog domains, preserving superadmin's configured scope as a
 * complement. Any newly shipped module enters automatically without manual
 * edits.
 */
/**
 * Classifier rule for Vex only, appended to its scope (never to the shared
 * classifier templates, so Vexi's storefront filter stays as configured).
 * The modules named here are examples; the maintained list is the live
 * catalog line composed by `composeVexDynamicScope`.
 */
export const VEX_CLASSIFIER_SCOPE_RULE =
  'Cualquier pregunta o pedido sobre módulos de la tienda, configuración, plantillas (WhatsApp, correo, impresión), recetas/insumos, cocina, cartas, recordatorios, tareas, bitácora, agenda/citas, duración de servicios, membresías, flujos o dónde encontrar algo en Vendix es "in_scope" (incluso si trae errores de escritura o dictado de voz, como "servidora" por "servicio" o "durabilidad" por "duración").';

export function composeVexDynamicScope(
  superadminScope: string,
  catalogDomains: readonly string[],
  toolDomains: readonly string[],
): string {
  const base = superadminScope.trim();
  const seen = new Set<string>();
  const labels: string[] = [];

  for (const raw of [...catalogDomains, ...toolDomains]) {
    const clean = raw.trim().toLowerCase();
    if (!clean || VEX_PLUMBING_DOMAINS.has(clean)) continue;
    const normalized = clean.replace(/_/g, '-');
    if (VEX_PLUMBING_DOMAINS.has(normalized)) continue;
    const label = humanizeDomain(normalized);
    const key = normalizeSearchText(label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }

  if (labels.length === 0) return base;
  labels.sort((a, b) => a.localeCompare(b, 'es'));

  const catalogLine = `Módulos y capacidades activos en Vendix (todo pedido o pregunta sobre cualquiera de estos temas, o sobre dónde encontrarlo/configurarlo en Vendix, está DENTRO del alcance): ${labels.join('; ')}.`;
  const combined = base ? `${base}\n\n${catalogLine}` : catalogLine;
  return combined.length > MAX_DYNAMIC_SCOPE_CHARS
    ? `${combined.slice(0, MAX_DYNAMIC_SCOPE_CHARS - 1)}…`
    : combined;
}

export interface VexLexicalMatchResult {
  matched: boolean;
  reason?: string;
  score: number;
}

/**
 * Generic conversational verbs/words that appear in many tool descriptions or
 * route summaries and must NOT by themselves override an `off_topic` verdict
 * (e.g. "escríbeme un poema" → "escribe" must not match a tool).
 */
const GENERIC_NON_DOMAIN_TOKENS: ReadonlySet<string> = new Set([
  'crear',
  'crea',
  'hacer',
  'haz',
  'hazme',
  'ver',
  'dame',
  'buscar',
  'busca',
  'listar',
  'lista',
  'mostrar',
  'muestra',
  'editar',
  'cambiar',
  'actualizar',
  'eliminar',
  'borrar',
  'guardar',
  'obtener',
  'consultar',
  'consulta',
  'escribir',
  'escribe',
  'escribeme',
  'ayudar',
  'ayuda',
  'ayudame',
  'nuevo',
  'nueva',
  'datos',
  'info',
  'informacion',
  'texto',
  'nombre',
  'numero',
  'fecha',
  'valor',
  'estado',
  'tipo',
  'total',
  'general',
  'detalle',
  'resumen',
  'donde',
  'encuentro',
  'encontrar',
  'como',
  'puedo',
  'quiero',
  'necesito',
]);

/** Minimum lexical score required to override a false-positive `off_topic` cut. */
const TOOL_MATCH_THRESHOLD = 5;

/**
 * Weak secondary domain cues that require at least TWO co-occurring cues to
 * cross `TOOL_MATCH_THRESHOLD` (e.g. voice-dictation typos such as "cómo le
 * pongo durabilidad a una servidora en tiempo" for service duration). Alone,
 * none of them crosses the threshold, so off-topic prompts like "¿qué tiempo
 * hace?" or "poema sobre el tiempo" remain `off_topic`.
 */
const WEAK_DOMAIN_CUES_ES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  bookings: ['durabilidad', 'tiempo', 'minutos', 'horas', 'servidora', 'pongo', 'poner', 'configurar'],
  reservations: ['durabilidad', 'tiempo', 'minutos', 'horas', 'servidora', 'pongo', 'poner', 'configurar'],
  products: ['durabilidad', 'tiempo', 'minutos', 'servidora', 'pongo', 'poner', 'configurar'],
});

const WEAK_CUE_SCORE = 2.6;

/**
 * Academic homework phrasing where "tarea" means schoolwork, not a store task
 * in the reminders/bitácora module.
 */
const SCHOOLWORK_TASK_RE =
  /\btareas?\s+(?:escolar(?:es)?|del?\s+(?:colegio|escuela|universidad|clase|historia|matem[aá]ticas?|biolog[ií]a|geograf[ií]a|f[ií]sica|qu[ií]mica|literatura|ingl[eé]s))\b/gi;

/**
 * Cheap (< 1 ms, zero LLM) lexical verification against Vex's real registered
 * tools and catalogued business routes. Runs ONLY when the guardrail classifier
 * proposes `off_topic` for Vex (never for `abuse`, never for Vexi).
 */
export function matchVexToolOrDomain(
  message: string,
  toolDocs: readonly ToolDocument[],
  routeSummaries: ReadonlyArray<{ domain: string; path: string; summary: string }> = [],
): VexLexicalMatchResult {
  const sanitizedMessage = message.replace(SCHOOLWORK_TASK_RE, ' ');
  const rawTerms = intentTerms(sanitizedMessage);
  const specificTerms = rawTerms.filter(
    (t) => t.token.length >= 3 && !GENERIC_NON_DOMAIN_TOKENS.has(t.token),
  );
  if (specificTerms.length === 0) {
    return { matched: false, score: 0 };
  }

  // 1. Check real business tools using the same lexical scorer as ToolRouterService.
  const businessDocs = toolDocs.filter(
    (doc) =>
      !PLUMBING_TOOLS.has(doc.name) &&
      !doc.name.startsWith('vex_render_') &&
      !doc.name.startsWith('vex_block_') &&
      !doc.name.startsWith('ui_') &&
      !VEX_PLUMBING_DOMAINS.has(doc.domain),
  );

  // Build filtered query containing only specific (non-generic) tokens so
  // off-topic prompts with words like "escríbeme" or "hacer" never match.
  const primarySpecific = tokenizeIntent(sanitizedMessage).filter(
    (t) => t.length >= 3 && !GENERIC_NON_DOMAIN_TOKENS.has(t),
  );
  const filteredQuery = primarySpecific.join(' ');
  if (!filteredQuery) {
    return { matched: false, score: 0 };
  }

  let bestScore = 0;
  let bestReason: string | undefined;

  if (businessDocs.length > 0) {
    const scores = localToolScores(filteredQuery, businessDocs);
    for (const [name, score] of scores.entries()) {
      if (score > bestScore) {
        bestScore = score;
        bestReason = `tool:${name}`;
      }
    }
  }

  if (bestScore >= TOOL_MATCH_THRESHOLD) {
    return { matched: true, reason: bestReason, score: bestScore };
  }

  // 2. Check catalogued business domains & route summaries (covers modules that
  //    operate via the API bridge rather than dedicated typed tools).
  const activeDomains = new Set<string>();
  for (const r of routeSummaries) {
    if (r.domain) activeDomains.add(r.domain.trim().toLowerCase());
  }
  for (const doc of businessDocs) {
    if (doc.domain) activeDomains.add(doc.domain.trim().toLowerCase());
  }

  const domainScore = new Map<string, number>();
  const addDomainScore = (domain: string, delta: number) => {
    const next = (domainScore.get(domain) ?? 0) + delta;
    domainScore.set(domain, next);
    if (next > bestScore) {
      bestScore = next;
      bestReason = `domain:${domain}`;
    }
  };

  // Match against discovered domain names + their Spanish labels/keywords.
  for (const domain of activeDomains) {
    const normalized = domain.replace(/_/g, '-');
    const domainTokens = new Set<string>([
      ...normalizeSearchText(normalized.replace(/-/g, ' ')).split(' '),
      ...normalizeSearchText(humanizeDomain(normalized)).split(' '),
      ...(DOMAIN_KEYWORDS_ES[normalized] ?? []),
    ]);
    const weakTokens = new Set<string>(WEAK_DOMAIN_CUES_ES[normalized] ?? []);
    const matchedWeak = new Set<string>();
    for (const { token, weight } of specificTerms) {
      if (domainTokens.has(token)) {
        addDomainScore(domain, 10 * weight);
      } else if (weakTokens.has(token) && !matchedWeak.has(token)) {
        matchedWeak.add(token);
        addDomainScore(domain, WEAK_CUE_SCORE * weight);
      }
    }
  }

  if (bestScore >= TOOL_MATCH_THRESHOLD) {
    return { matched: true, reason: bestReason, score: bestScore };
  }

  // Match against catalogued route summaries / path segments.
  for (const route of routeSummaries) {
    const text = normalizeSearchText(
      `${route.path.replace(/[/_-]+/g, ' ')} ${route.summary}`,
    );
    if (!text) continue;
    const words = new Set(text.split(' '));
    let routeHits = 0;
    for (const { token, weight } of specificTerms) {
      if (words.has(token)) {
        routeHits += 5 * weight;
      }
    }
    if (routeHits > bestScore) {
      bestScore = routeHits;
      bestReason = `route:${route.domain}`;
    }
  }

  return bestScore >= TOOL_MATCH_THRESHOLD
    ? { matched: true, reason: bestReason, score: bestScore }
    : { matched: false, score: bestScore };
}
