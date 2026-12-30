import { Injectable, Logger } from '@nestjs/common';
import { ApiCatalogService, CatalogEntry } from './api-catalog.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PAYMENT_DISCLAIMER_TEXT } from '../../../domains/store/payment-validation/disclaimer/payment-disclaimer';
import { breakdownLines } from '../../../domains/store/dispatch-routes/utils/stop-payment-breakdown';

/**
 * A single thing the user can do, in their own vocabulary.
 */
export interface Capability {
  /** Business-facing verb: consultar, registrar, modificar, archivar… */
  action: string;
  method: string;
  path: string;
  /** The endpoint author's own description, when it declares one. */
  does?: string;
  fields?: Array<{
    name: string;
    type: string;
    required: boolean;
    enumValues?: string[];
  }>;
  needsDocument?: boolean;
  irreversible?: boolean;
}

export interface DomainCapabilities {
  domain: string;
  area: string;
  /** Best-effort module key for the UI tools to resolve. */
  module_hint: string;
  reads: Capability[];
  writes: Capability[];
}

/**
 * Verb per HTTP method, in the words a shopkeeper uses.
 *
 * `DELETE` is "archivar" because that is what the API does across this codebase:
 * records move to an archived state and stop appearing in listings, they are not
 * erased. Calling it "eliminar" would have Vexi warn about a loss that does not
 * happen and stay silent about the one that does (it cannot be undone).
 */
const ACTION_BY_METHOD: Record<string, string> = {
  GET: 'consultar',
  POST: 'registrar',
  PATCH: 'modificar',
  PUT: 'reemplazar',
  DELETE: 'archivar',
};

/**
 * Domains whose writes cannot be walked back, with the sentence the user has to
 * read before approving.
 *
 * This is a static table and not a model judgement on purpose: whether emitting
 * a DIAN document is reversible is a fact about Colombian tax law, not something
 * to infer from a route name at runtime. Matching is by the domain segment of the
 * path, so a new endpoint inside an already-listed domain inherits the warning
 * instead of silently arriving unlabelled.
 *
 * SINGLE SOURCE for irreversibility segments: `PlanApprovalService` imports
 * `IRREVERSIBLE_DOMAIN_SEGMENTS` below instead of mirroring this map — the
 * mirror drifted once (`cash-register` vs `cash-registers`) and DIAN/cash
 * writes slipped through whole-plan approval. Both spellings are listed on
 * purpose: routes use `cash-registers`, the typed cash tools declare
 * `cash-register`; same for `receivables`/`payables` (routes) and
 * `receivables-payables` (typed tools). A segment with no route today is
 * harmless — if a route ever uses it, the warning is already correct.
 */
export const IRREVERSIBLE_DOMAINS: Record<string, string> = {
  invoicing:
    'Un documento electrónico emitido ante la DIAN no se puede deshacer: corregirlo exige una nota crédito con su propia numeración.',
  'dian-config':
    'Cambiar la configuración de facturación electrónica afecta todos los documentos que se emitan después.',
  payroll:
    'Una liquidación de nómina genera obligaciones laborales y aportes de terceros que no se revierten solos.',
  pila: 'El archivo PILA se presenta ante los operadores de seguridad social y su corrección es un proceso aparte.',
  'cash-registers':
    'Cerrar una caja es un acto de control con responsable: el arqueo queda registrado y no se reabre.',
  payments:
    'Un pago aplicado mueve dinero real y genera asientos contables; revertirlo exige un reembolso, no un borrado.',
  'payment-checks':
    'Aplicar un pago deja la venta cobrada; deshacerlo se hace en Pagos, con su motivo.',
  'payment-center':
    'Este cambio afecta qué pagos se dan por recibidos o cómo se comprueban. Un pago validado deja la venta cobrada; deshacerlo se hace en Pagos, con su motivo.',
  refunds:
    'Un reembolso mueve dinero real y queda en la contabilidad del comercio.',
  subscriptions:
    'Cambiar el plan modifica lo que el comercio paga por Vendix a partir del próximo periodo.',
  declarations:
    'Una declaración presentada queda radicada; su corrección es un trámite aparte.',
  // Typed-tool domain spelling (routes use `cash-registers` above).
  'cash-register':
    'Cerrar una caja es un acto de control con responsable: el arqueo queda registrado y no se reabre.',
  fiscal:
    'Un cierre de periodo fiscal bloquea sus movimientos y una declaración radicada solo se corrige con un trámite aparte.',
  returns:
    'Procesar una devolución reingresa o da de baja el stock y emite el evento contable del reembolso.',
  accounting:
    'Un asiento publicado o un periodo contable cerrado no se borran: se corrigen con un reverso o un ajuste.',
  orders:
    'Cancelar o anular una orden cierra su ciclo comercial: su cobro solo se devuelve con un reembolso.',
  withholding:
    'Un reporte exógeno presentado o una retención certificada quedan radicados: su corrección es un trámite aparte.',
  receivables:
    'Un cobro aplicado mueve dinero real y salda cartera: revertirlo exige un ajuste, no un borrado.',
  payables:
    'Un pago a proveedores mueve dinero real y queda en la contabilidad: revertirlo exige un ajuste, no un borrado.',
  // Typed-tool domain spelling (routes use `receivables`/`payables` above).
  'receivables-payables':
    'Un cobro o pago aplicado mueve dinero real y queda en la contabilidad: revertirlo exige un ajuste, no un borrado.',
};

/**
 * Membership view of `IRREVERSIBLE_DOMAINS`, derived so the two cannot drift.
 * Consumed by whole-plan approval for the domain safety net; the warning
 * sentences above stay the only place that prose lives.
 */
export const IRREVERSIBLE_DOMAIN_SEGMENTS: ReadonlySet<string> = new Set(
  Object.keys(IRREVERSIBLE_DOMAINS),
);

/**
 * Changes that can be undone but whose risk the screen explains first: the card says
 * it too, whoever filled in the acceptance field. `current` is the record as it
 * stands, `null` when it could not be read (then the warning is shown).
 */
const RISKY_CHANGES: Record<
  string,
  (
    body: Record<string, unknown>,
    current: Record<string, unknown> | null,
  ) => string | undefined
> = {
  'PATCH store/payment-center/assistant/settings': autoValidationRisk,
  'POST store/payment-center/assistant/disclaimer/accept': () =>
    `${PAYMENT_DISCLAIMER_TEXT} Al aprobar aceptas este aviso y la validación automática vuelve a trabajar.`,
  'POST store/products/bulk-edit': ({ changes }) =>
    (changes as Record<string, unknown> | undefined)?.stock_uom_conversion === 'convert'
      ? 'Cambiar la unidad convierte existencias, costos, lotes y recetas de cada producto. Revisa después las cajas o bultos y los mínimos: están escritos en la unidad de antes.'
      : undefined,
};

/**
 * Writes that charge a sale and already have a tool whose card shows the sale
 * and the amount: the generic route cannot show either, so it sends there.
 */
const TYPED_TOOL_ROUTES: Record<string, string> = {
  'POST store/payment-checks/:id/apply':
    'Cobrar una venta con un pago del banco se hace con apply_payment_check (check_id y payment_ref): su tarjeta muestra la venta y el valor antes de aprobar.',
};

/** Why this route is not written through the bridge, when a tool owns it. */
export function typedToolRefusal(method: string, path: string): string | undefined {
  return TYPED_TOOL_ROUTES[`${method} ${path}`];
}

const given = (value: unknown) =>
  value !== undefined && value !== null && String(value).trim() !== '';

/** The two methods of «Recargar saldo»: any other text would miss the drawer. */
const TOP_UP_METHODS = ['cash', 'bank_transfer'];

/**
 * Money a customer hands over whose DTO leaves the method optional: said through
 * the assistant it would be saved as cash, or without a trace in the drawer.
 * `missing`: the method is not there (or is not one the route knows).
 * `send`: the field and the values to send.
 */
const MONEY_IN_WITHOUT_METHOD: Record<
  string,
  { missing: (body: Record<string, unknown>) => boolean; send: string }
> = {
  'POST store/layaway': {
    missing: (body) =>
      Number(body.down_payment_amount) > 0 && !given(body.down_payment_method_id),
    send: 'down_payment_method_id, el número del medio de pago de la tienda',
  },
  'POST store/layaway/:id/payment': {
    missing: (body) => !given(body.store_payment_method_id),
    send: 'store_payment_method_id, el número del medio de pago de la tienda',
  },
  'POST store/wallets/:customerId/topup': {
    missing: (body) => !TOP_UP_METHODS.includes(String(body.payment_method)),
    send: 'payment_method: cash (efectivo) o bank_transfer (transferencia, Nequi, tarjeta o cualquier otro que entre al banco)',
  },
  'POST store/reservations': {
    missing: ({ deposit }) => {
      const desk = deposit as Record<string, unknown> | null | undefined;
      return desk?.mode === 'desk' && !given(desk.method);
    },
    send: 'deposit.method: cash, bank_transfer o card',
  },
  'POST store/reservations/:id/deposit-payment': {
    missing: (body) => !given(body.method),
    send: 'method: cash, bank_transfer o card',
  },
  'POST store/dispatch-routes/:id/stops/:stopId/settle': {
    missing: (body) =>
      (body.result === 'delivered' || body.result === 'partial') &&
      Number(body.collected_amount || 0) + Number(body.anticipo_amount || 0) > 0 &&
      breakdownLines(body.payment_breakdown).length === 0 &&
      // Any other word («efectivo») is saved as it comes and the route's
      // expected cash does not count it.
      !STOP_METHOD_NAMES.has(body.payment_method),
    send: 'payment_method: cash, transfer o card',
  },
};

const ASK_METHOD =
  'pregúntale a la persona si el dinero entró en efectivo, por transferencia o por otro medio';

/** Why this payment cannot be proposed yet: nobody said how the money came in. */
export function missingMethodRefusal(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
): string | undefined {
  const rule = MONEY_IN_WITHOUT_METHOD[`${method} ${path}`];
  return rule?.missing(body ?? {})
    ? `Falta el medio de pago: ${ASK_METHOD}, y envíalo en ${rule.send}. No lo supongas.`
    : undefined;
}

/** Methods of a route stop, as the person reads them. */
export const STOP_METHOD_NAMES: ReadonlyMap<unknown, string> = new Map([
  ['cash', 'Efectivo'],
  ['transfer', 'Transferencia'],
  ['card', 'Tarjeta'],
]);

/** One stop that brings money, with the method said for it (if any). */
export interface CollectedStop {
  name: string;
  method: unknown;
}

/** The `stops` of a route write; a multipart route may carry them as text. */
export function stopsOf(
  body: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  let stops = body?.stops;
  if (typeof stops === 'string') {
    try {
      stops = JSON.parse(stops);
    } catch {
      return [];
    }
  }
  return Array.isArray(stops)
    ? stops.filter((stop) => !!stop && typeof stop === 'object')
    : [];
}

/**
 * Closing a whole route: every stop that brings money says how it was paid.
 * Without it the server takes cash, which is what the screen shows to correct.
 */
export function stopMethods(
  stops: CollectedStop[],
): { refusal: string } | { shown: string } {
  const label = (stop: CollectedStop) => STOP_METHOD_NAMES.get(stop.method);
  const missing = stops.filter((stop) => !label(stop));
  return missing.length
    ? {
        refusal: `Falta el medio de pago de ${missing.map((stop) => stop.name).join(', ')}: ${ASK_METHOD}, y envíalo en payment_method de cada parada dentro de stops (cash, transfer o card). La vista previa supone efectivo: no lo copies sin preguntar. En el cierre rápido, con los medios ya dichos pide otra vez la vista previa (quick-close/preview) con esos stops y envía su token nuevo en preview_token: el anterior ya no sirve.`,
      }
    : { shown: stops.map((stop) => `${stop.name}: ${label(stop)}`).join(' · ') };
}

/** Same risk as the payment assistant screen (`autoRiskText`). */
function autoValidationRisk(
  body: Record<string, unknown>,
  current: Record<string, unknown> | null,
): string | undefined {
  // The body reaches here before the DTO: a number or a switch may come as text.
  const has = (field: string) => body[field] !== undefined && body[field] !== null;
  const isOff = (field: string) => has(field) && String(body[field]) === 'false';
  if (body.mode === 'indicator' || isOff('enabled')) return undefined;

  const known = (field: string) =>
    typeof current?.[field] === 'number' ? (current[field] as number) : undefined;
  const cap = known('auto_max_amount');
  const threshold = known('auto_threshold');
  const ai_on = (current?.ai as { enabled?: boolean } | undefined)?.enabled;
  const activates = body.mode === 'auto' && current?.mode !== 'auto';
  const widens =
    (has('auto_max_amount') && !(Number(body.auto_max_amount) <= (cap ?? -1))) ||
    (has('auto_threshold') &&
      !(Number(body.auto_threshold) >= (threshold ?? Infinity)));
  const is_auto = !current || current.mode === 'auto';
  if (!activates && !(is_auto && widens)) return undefined;

  const next_cap = has('auto_max_amount') ? Number(body.auto_max_amount) : cap;
  const next_threshold = has('auto_threshold')
    ? Number(body.auto_threshold)
    : threshold;
  const money = (value: number) =>
    `$${new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(value)}`;
  return [
    activates && current
      ? 'Vas a activar la validación automática de pagos, que está en pruebas.'
      : 'Este cambio afecta la validación automática de pagos, que está en pruebas.',
    'El asistente dará por recibidas, sin que nadie las revise, las transferencias' +
      (next_cap === undefined ? '' : ` de hasta ${money(next_cap)}`) +
      (next_threshold === undefined
        ? '.'
        : ` con puntaje de ${next_threshold} o más.`),
    'Puede equivocarse: si valida un pago que no llegó, la orden queda pagada y podrías entregar el pedido o emitir la factura.',
    // QUI-1522: it always works with AI; the server turns it on with the mode.
    ...(activates && ai_on !== true
      ? ['La IA de validación se enciende con ella y gasta el saldo de IA de tu plan.']
      : []),
    'Al aprobar aceptas ese riesgo y la responsabilidad de revisar cada pago que valide.',
    // Turning it on also accepts the liability notice: its approved text, as on the screen.
    ...(activates ? [PAYMENT_DISCLAIMER_TEXT] : []),
  ].join(' ');
}

/** What the person must read before approving this change, if its screen warns too. */
export function changeRiskWarning(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
  current: Record<string, unknown> | null,
): string | undefined {
  return RISKY_CHANGES[`${method} ${path}`]?.(body ?? {}, current);
}

/**
 * What this user can actually do, derived rather than curated.
 *
 * Vexi used to know seven hand-written write tools, which meant its answer to
 * "can you do X" depended on whether somebody had written a tool for X — and for
 * ~50 domains nobody had. This registry replaces that with a derivation: the
 * route catalog says what the API exposes, the caller's own permission list says
 * what they may reach, and the intersection is the honest scope. A new endpoint
 * shipped by any team enters Vexi's reach the moment it boots, with no edit here.
 *
 * The permissions themselves are NOT read from the database. They arrive on the
 * request context, already resolved by the auth layer for this specific user, so
 * the registry cannot drift from what the guards will enforce a millisecond
 * later. Reading the `permissions` table instead would answer "what could a role
 * like this do", which is a different and more dangerous question.
 */
@Injectable()
export class CapabilityRegistryService {
  private readonly logger = new Logger(CapabilityRegistryService.name);

  constructor(private readonly catalog: ApiCatalogService) {}

  /** Permission strings for the caller, falling back to roles. */
  private scopes(): string[] {
    const context = RequestContextService.getContext();
    const granted = context?.permissions;
    return granted?.length ? granted : (context?.roles ?? []);
  }

  /**
   * Domain-level index: what areas of the business this user can operate.
   *
   * Deliberately coarse. The full field-level detail of ~2.000 endpoints does not
   * fit in a turn, so the model orients here first and drills into one domain.
   */
  listDomains(): Array<{
    domain: string;
    area: string;
    reads: number;
    writes: number;
  }> {
    const scopes = this.scopes();
    const grouped = new Map<
      string,
      { domain: string; area: string; reads: number; writes: number }
    >();

    for (const entry of this.permitted(scopes)) {
      const key = `${entry.area}/${entry.domain}`;
      const bucket =
        grouped.get(key) ??
        { domain: entry.domain, area: entry.area, reads: 0, writes: 0 };

      if (entry.method === 'GET') bucket.reads += 1;
      else bucket.writes += 1;

      grouped.set(key, bucket);
    }

    return Array.from(grouped.values())
      .filter((bucket) => bucket.domain)
      .sort((a, b) => `${a.area}/${a.domain}`.localeCompare(`${b.area}/${b.domain}`));
  }

  /** Everything this user can do inside one domain, with field detail. */
  describeDomain(domain: string): DomainCapabilities[] {
    const scopes = this.scopes();
    const normalized = domain.trim().toLowerCase().replace(/\s+/g, '-');

    const matching = this.permitted(scopes).filter(
      (entry) => entry.domain === normalized,
    );

    const byArea = new Map<string, CatalogEntry[]>();
    for (const entry of matching) {
      byArea.set(entry.area, [...(byArea.get(entry.area) ?? []), entry]);
    }

    return Array.from(byArea.entries()).map(([area, entries]) => ({
      domain: normalized,
      area,
      module_hint: normalized.replace(/-/g, '_'),
      reads: entries
        .filter((entry) => entry.method === 'GET')
        .map((entry) => this.toCapability(entry)),
      writes: entries
        .filter((entry) => entry.method !== 'GET')
        .map((entry) => this.toCapability(entry)),
    }));
  }

  /**
   * Permissions the user holds that no route requires.
   *
   * Reported so Vexi can say "eso existe en el panel pero yo no lo alcanzo"
   * instead of claiming the permission means it can act. Silence here would make
   * the agent overpromise on exactly the operations nobody wired to an endpoint.
   */
  gaps(): string[] {
    const covered = this.catalog.coveredPermissions();
    return this.scopes()
      .filter((scope) => scope.includes(':') && !covered.has(scope))
      .sort();
  }

  /** The irreversibility warning for a path, when the domain carries one. */
  irreversibleWarning(path: string): string | undefined {
    const segments = path.split('/').filter(Boolean);
    for (const segment of segments) {
      const warning = IRREVERSIBLE_DOMAINS[segment];
      if (warning) return warning;
    }
    return undefined;
  }

  private permitted(scopes: string[]): CatalogEntry[] {
    return this.catalog.listFor(scopes);
  }

  private toCapability(entry: CatalogEntry): Capability {
    return {
      action: ACTION_BY_METHOD[entry.method] ?? entry.method.toLowerCase(),
      method: entry.method,
      path: entry.path,
      ...(entry.summary ? { does: entry.summary } : {}),
      ...(entry.bodySchema?.length ? { fields: entry.bodySchema } : {}),
      ...(entry.multipart ? { needsDocument: true } : {}),
      ...(this.irreversibleWarning(entry.path) ? { irreversible: true } : {}),
    };
  }
}
