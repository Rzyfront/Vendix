import {
  discoveryPage,
  discoveryError,
  pageParameters,
} from '../discovery-pagination';
import { Logger } from '@nestjs/common';
import { RegisteredTool } from '../interfaces/tool.interface';
import {
  ApiCatalogService,
  type CatalogEntry,
  type CatalogMethod,
  type CatalogField,
  holdsRoutePermission,
  IMPORTER_ROUTE,
  leavesItsRoute,
} from './api-catalog.service';
import {
  changeRiskWarning,
  IRREVERSIBLE_DOMAINS,
  missingMethodRefusal,
  STOP_METHOD_NAMES,
  stopMethods,
  stopsOf,
  typedToolRefusal,
  type CollectedStop,
} from './capability-registry.service';
import { AR_PAYMENT_METHOD_LABELS } from '../../../domains/store/accounts-receivable/dto/register-ar-payment.dto';
import type { QuickCloseRow } from '../../../domains/store/dispatch-routes/utils/quick-close.util';
import { VexiAttachmentsService } from '../../../domains/store/vexi/vexi-attachments.service';
import { isAgentAbort } from '../../tasks/agent-deadline';
import {
  CHARGED_BUT_FAILED_NEXT_STEP,
  CHARGED_BUT_FAILED_SUMMARY,
  bridgeChargeTickets,
  failedChargeTickets,
  paymentWasApplied,
} from './bridge-charge-tickets';
import { ErrorCodes } from '../../../common/errors';
import { agentClosedReason } from '../../../domains/store/imports/vex/agent-import.guard';
import {
  importHandoffMessage,
  importVexEnabled,
  type ImportVexHandoffReason,
} from '../../../domains/store/imports/vex/import-vex-rules';
import {
  APPROVED_STATE_ARG,
  type ToolExecutionContext,
} from '../interfaces/tool.interface';
import {
  failToImporter,
  newImportHandoff,
  runHandoff,
  toImporter,
  withImporterUrl,
  type ImportVexHandoff,
} from '../domains/import.tools';
import {
  buildMultipartBody,
  callerDomainScope,
  internalApiBase,
  internalAuthHeaders,
  internalApiText,
  internalRequestContext,
} from './internal-http';

export interface ApiBridgeDeps {
  catalog: ApiCatalogService;
  attachments: VexiAttachmentsService;
}

/** Beyond this, a single tool result would crowd out the conversation. */
const MAX_RESPONSE_CHARS = 6000;

/**
 * The mutating verbs, as their own type.
 *
 * Narrower than `CatalogMethod` on purpose: `describeWrite` switches over these
 * four and has no `GET` branch, so typing its parameter as the wider union made
 * the switch non-exhaustive and the function implicitly returnable as
 * `undefined`. A `default` branch would have silenced that by inventing a
 * summary for a verb that can never arrive; narrowing lets the compiler prove
 * the switch is total instead.
 */
type WriteMethod = Exclude<CatalogMethod, 'GET'>;

const WRITE_METHODS: WriteMethod[] = ['POST', 'PATCH', 'PUT', 'DELETE'];

/**
 * Validates a model-supplied verb and narrows it in one move.
 *
 * Replaces an `as CatalogMethod` cast on `args.method`: the model can send any
 * string there, and asserting the type made the compiler trust a value that had
 * not been checked yet. The guard checks first and the narrowing follows from
 * the check.
 */
function isWriteMethod(value: string): value is WriteMethod {
  return (WRITE_METHODS as string[]).includes(value);
}

/**
 * The path to actually request, as opposed to the one that was catalogued.
 *
 * `catalog.find` now resolves `store/users/management/215/roles` to the entry
 * declared as `store/users/management/:id/roles`, so `entry.path` is a pattern
 * and requesting it literally would send `:id` to the server. The concrete path
 * the caller supplied is the one to fetch; the entry is only there to answer
 * "does this exist and who may call it".
 */
function requestPath(rawPath: unknown): string {
  return String(rawPath ?? '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

const QUICK_CLOSE = 'POST store/dispatch-routes/:id/quick-close';
const SCAN_CONFIRM = 'POST store/dispatch-routes/:id/scan/confirm';
const DEPOSIT_PAYMENT = 'POST store/reservations/:id/deposit-payment';

/** Campos con el número interno de un medio de pago de la tienda. */
const METHOD_ID_FIELDS = ['store_payment_method_id', 'down_payment_method_id'];

/** Said before looking the route up: nothing is matched nor requested with it. */
const PATH_REFUSAL = {
  error:
    'Esa ruta no es válida: lleva «..» u otros caracteres que la desvían a otro lugar.',
  error_code: 'API_BRIDGE_PATH_INVALID',
  next_step:
    'Usa la ruta tal como la devuelve list_endpoints y cambia cada :id por su valor; no reintentes esta.',
};

const ARCHIVE_CONSEQUENCE =
  'Dejará de aparecer en listados. Esta acción no se puede deshacer. La información histórica se conserva.';

/**
 * Makes a Swagger summary safe to show to a shopkeeper.
 *
 * These summaries are written for developers and routinely carry field names
 * in backticks — "Asignar un rol a un usuario (`store_id` opcional: NULL =
 * toda la organización)". The sentence before the parenthesis is the part a
 * person needs; the parenthesis is exactly the kind of internal detail the
 * agent is told never to surface.
 */
function stripMarkup(summary: string): string {
  const withoutTechnicalAside = summary.replace(/\s*\([^)]*`[^)]*\)/g, '');
  return withoutTechnicalAside.replace(/`/g, '').trim() || summary.trim();
}

const logger = new Logger('api-bridge');

function callerScopes(): string[] {
  const context = internalRequestContext();
  const granted = context?.permissions;
  return granted?.length ? granted : (context?.roles ?? []);
}

/**
 * Rechazo recuperable para una ruta fuera del dominio del token, o `null`.
 *
 * Sin `statusCode` y con `error_code` propio a propósito: el normalizador
 * clasifica 401/403 como `blocked` (permiso o plan de la persona), y esto es
 * una ruta mal elegida por el modelo — `recoverable_error` con un next_step
 * que le dice dónde buscar la alternativa.
 */
function domainScopeRefusal(
  path: string,
): { error: string; error_code: string; next_step: string } | null {
  const decision = callerDomainScope(path);
  if (decision.allowed) return null;
  const orgFromStore = decision.reason === 'store_admin_org_path';
  return {
    error: orgFromStore
      ? `La ruta "${path}" es de la organización y no está disponible desde la tienda.`
      : `La ruta "${path}" no está disponible desde la sesión actual.`,
    error_code: 'API_BRIDGE_DOMAIN_SCOPE',
    next_step: orgFromStore
      ? 'Usa las rutas store/… equivalentes (búscalas con list_endpoints o list_capabilities) o una herramienta propia con search_tools; no reintentes rutas organization/….'
      : 'Usa solo rutas que aparezcan en list_endpoints o list_capabilities para esta sesión; no reintentes esta ruta.',
  };
}

/**
 * Why this route is done in the Importer, with its link, or `null`. Asked before
 * the card: what the route would refuse is not worth an approval (§10.3).
 */
function importerHandoff(
  entry: CatalogEntry,
  args: Record<string, any>,
  context: ToolExecutionContext,
): ImportVexHandoff | null {
  const reason = agentClosedReason(entry.agentImport);
  if (!reason) return null;
  const target = entry.agentImport?.context;
  const message = importHandoffMessage(reason, target);
  const at = entry.path.split('/').indexOf(':public_id');
  const publicId =
    at < 0
      ? undefined
      : requestPath(args.path).split('?')[0].split('/').filter(Boolean)[at];
  return withAttachment(
    publicId
      ? runHandoff(reason, message, publicId, context)
      : newImportHandoff(reason, message, target, context),
    args,
  );
}

/** The route cannot read the file of the call, so its id is added here. */
const withAttachment = (
  handoff: ImportVexHandoff,
  args: Record<string, any>,
): ImportVexHandoff =>
  args.attachment_id
    ? { ...handoff, attachment_id: String(args.attachment_id).slice(0, 40) }
    : handoff;

/** The 409 of a route that sends to the Importer, as the tools say it. */
function handoffOfResponse(
  status: number,
  body: string,
  args: Record<string, any>,
): ImportVexHandoff | null {
  if (status !== 409) return null;
  try {
    const { error_code, message, details } = JSON.parse(body) as {
      error_code?: string;
      message?: unknown;
      details?: {
        reason?: ImportVexHandoffReason;
        handoff?: { url?: string; public_id?: string };
      };
    };
    if (
      error_code !== ErrorCodes.IMPORT_VEX_HANDOFF_REQUIRED.code ||
      !details?.reason
    )
      return null;
    return withAttachment(
      withImporterUrl(
        details.reason,
        String(message ?? importHandoffMessage(details.reason)),
        () => details.handoff?.url,
      ),
      args,
    );
  } catch {
    return null;
  }
}

/** The irreversibility sentence for a path, when its domain carries one. */
function irreversibleWarning(path: string): string | undefined {
  for (const segment of path.split('/').filter(Boolean)) {
    const warning = IRREVERSIBLE_DOMAINS[segment];
    if (warning) return warning;
  }
  return undefined;
}

/**
 * What the user is about to authorize, in their own terms.
 *
 * Deliberately says nothing about paths, verbs or table names: the person
 * approving a change should read what happens to their business, not the shape
 * of the request. `DELETE` is described as archiving because that is what the
 * API actually does across this codebase — records move to an archived state
 * and stop appearing, they are not erased.
 */
function describeWrite(
  method: WriteMethod,
  domain: string,
  body: Record<string, unknown> | undefined,
  endpointSummary?: string,
): { summary: string; consequence?: string } {
  const subject = SUBJECTS[domain] ?? domain.replace(/-/g, ' ');

  // The endpoint's own description wins over anything inferred here.
  //
  // The verb+domain heuristic below is only sound for plain collection and
  // item routes. On an action route it lies: `POST
  // organization/roles/assign-to-user` came out as "Crear un rol" when it
  // assigns an existing role to a user, so the approval card asked the person
  // to consent to an operation that was not the one queued. A wrong label on a
  // confirmation gate is worse than a vague one, and the summary is neither —
  // it is what the endpoint's author wrote it does.
  if (endpointSummary) {
    return {
      summary: stripMarkup(endpointSummary),
      consequence: method === 'DELETE' ? ARCHIVE_CONSEQUENCE : undefined,
    };
  }
  const named =
    typeof body?.['name'] === 'string'
      ? ` "${body['name']}"`
      : typeof body?.['first_name'] === 'string'
        ? ` "${String(body['first_name'])} ${String(body['last_name'] ?? '')}`.trimEnd() +
          '"'
        : '';

  switch (method) {
    case 'POST':
      return { summary: `Crear ${subject}${named}` };
    case 'PATCH':
    case 'PUT':
      return { summary: `Modificar ${subject}${named}` };
    case 'DELETE':
      return {
        summary: `Eliminar ${subject}${named}`,
        consequence: ARCHIVE_CONSEQUENCE,
      };
  }
}

/** Domain segment → how a person would name it. Falls back to the segment. */
const SUBJECTS: Record<string, string> = {
  'price-tiers': 'una tarifa',
  brands: 'una marca',
  taxes: 'un impuesto',
  expenses: 'un gasto',
  users: 'un usuario',
  roles: 'un rol',
  customers: 'un cliente',
  products: 'un producto',
  categories: 'una categoría',
  tables: 'una mesa',
  menus: 'una carta',
  recipes: 'una receta',
  orders: 'una orden',
  suppliers: 'un proveedor',
  promotions: 'una promoción',
  coupons: 'un cupón',
  reservations: 'una reserva',
  memberships: 'una membresía',
  'dispatch-notes': 'una remisión',
  settings: 'la configuración de la tienda',
  payments: 'un pago',
};

/**
 * Human label for a field, derived from its name.
 *
 * The diff card shows one row per change and a raw column name in it
 * (`unit_price`) reads as a database dump. There is no label registry in the
 * backend, so the name is de-snaked; a wrong-but-readable label beats a correct
 * internal identifier in front of a shopkeeper.
 */
function labelOf(field: string): string {
  const known: Record<string, string> = {
    name: 'Nombre',
    first_name: 'Nombres',
    last_name: 'Apellidos',
    email: 'Correo',
    phone: 'Teléfono',
    amount: 'Monto',
    price: 'Precio',
    base_price: 'Precio base',
    sale_price: 'Precio de oferta',
    cost: 'Costo',
    quantity: 'Cantidad',
    description: 'Descripción',
    status: 'Estado',
    state: 'Estado',
    notes: 'Notas',
    due_date: 'Fecha de vencimiento',
    expense_date: 'Fecha del gasto',
    receipt_url: 'Recibo',
    document_url: 'Documento',
    invoice_url: 'Factura',
    acknowledge_auto_risk: 'Aceptas el riesgo de la validación automática',
    auto_max_amount: 'Tope de la validación automática',
    auto_threshold: 'Puntaje mínimo de la validación automática',
    ai_enabled: 'Revisar comprobantes con IA',
    disclaimer_version: 'Aviso de responsabilidad, versión',
    payment_source: 'De dónde sale la plata',
    payment_method: 'Medio de pago',
    store_payment_method_id: 'Medio de pago',
    down_payment_method_id: 'Medio de pago de la cuota inicial',
  };

  if (known[field]) return known[field];

  const spaced = field.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Current value of a field; some reads group it («ai_enabled» comes as `ai.enabled`). */
function currentValue(current: Record<string, unknown>, field: string): unknown {
  if (current[field] !== undefined) return current[field];
  const [group, ...rest] = field.split('_');
  const nested = current[group];
  return nested && typeof nested === 'object'
    ? (nested as Record<string, unknown>)[rest.join('_')]
    : undefined;
}

/**
 * Checks a body against the DTO's declared types before a token is minted.
 *
 * The global `ValidationPipe` runs with `forbidNonWhitelisted: true` and its own
 * type coercion, so a wrongly-typed value is a 400 — but one that arrives AFTER
 * the person approved the change, which is the worst moment to find out. The
 * check here is deliberately narrow: it rejects what the DTO provably cannot
 * accept (unknown field, non-member of an enum, text where a number is required,
 * missing required field) and stays quiet about everything else. A stricter
 * check would start refusing valid requests, and a false refusal on the write
 * path is worse than a late rejection.
 */
function validateBody(
  schema: CatalogField[] | undefined,
  body: Record<string, unknown> | undefined,
  method: WriteMethod,
): string | null {
  if (!schema?.length) return null;

  const provided = body ?? {};
  const known = new Map(schema.map((field) => [field.name, field]));

  const unknownFields = Object.keys(provided).filter((key) => !known.has(key));
  if (unknownFields.length) {
    return `Estos datos no corresponden: ${unknownFields.join(', ')}. Los que acepta son: ${schema
      .map((field) => field.name)
      .join(', ')}.`;
  }

  for (const [key, value] of Object.entries(provided)) {
    const field = known.get(key);
    if (!field || value === undefined || value === null) continue;

    if (field.type === 'enum' && field.enumValues?.length) {
      if (!field.enumValues.includes(String(value))) {
        return `"${value}" no es un valor válido para ${labelOf(key)}. Los que acepta son: ${field.enumValues.join(', ')}.`;
      }
    }

    if (
      (field.type === 'number' || field.type === 'integer') &&
      typeof value !== 'number'
    ) {
      // A numeric string is what a form sends and the pipe coerces it happily;
      // only text that cannot be a number is a real problem.
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        Number.isNaN(Number(value))
      ) {
        return `${labelOf(key)} tiene que ser un número y llegó "${String(value)}".`;
      }
    }

    if (field.type === 'boolean' && typeof value !== 'boolean') {
      if (!['true', 'false'].includes(String(value))) {
        return `${labelOf(key)} solo puede ser sí o no.`;
      }
    }
  }

  // Only POST is checked for completeness. A PATCH is partial by definition, so
  // demanding every required field there would block the most common write.
  if (method === 'POST') {
    const missing = schema
      .filter((field) => field.required && provided[field.name] === undefined)
      .map((field) => field.name);

    if (missing.length) {
      return `Faltan datos obligatorios: ${missing.join(', ')}. Pídeselos a la persona antes de proponer el cambio.`;
    }
  }

  return null;
}

/**
 * The text field a domain uses to keep its document, when it has one.
 *
 * Not every module that owns a document reads `multipart/form-data`. An expense takes
 * its receipt as a key in `receipt_url` and the module fills it after uploading the
 * file separately (`expense-scanner-modal.component.ts:913`). Sending multipart to
 * such a route is worse than useless: with no `FileInterceptor` on the handler,
 * nothing parses the body, `req.body` arrives empty, and the endpoint answers 400
 * complaining about the required fields — which is exactly how this was found, on a
 * change the person had already approved.
 *
 * Matched by name because there is no metadata to ask: the convention across the
 * codebase is `<thing>_url` / `<thing>_key` on a `String` column.
 */
function documentFieldOf(
  schema: CatalogField[] | undefined,
): string | undefined {
  return schema?.find((field) =>
    /^(receipt|document|attachment|file|image|invoice|voucher|support)_(url|key)$/.test(
      field.name,
    ),
  )?.name;
}

/**
 * Los parámetros que la ruta sí acepta, cuando el rechazo fue por uno inventado.
 *
 * El `ValidationPipe` global corre con `forbidNonWhitelisted: true`, así que un
 * parámetro que el DTO no declara no se ignora: la petición muere con 400 y un
 * mensaje que solo nombra al intruso («property q should not exist»). Sin la
 * lista de los válidos, el modelo prueba sinónimos —`q`, `name`, `search`— y
 * cada intento gasta una iteración del turno; medido en producción, el turno se
 * agotó antes de llegar a hacer nada y la persona leyó «no pude completar eso».
 *
 * Solo se agrega ante un 400 y solo si el catálogo tiene el esquema de query:
 * es una pista para corregir, no un veredicto sobre por qué falló la petición.
 */
function acceptedQueryNote(
  entry: { querySchema?: CatalogField[] },
  query: unknown,
  status: number,
): { parametros_aceptados?: string[]; note?: string } {
  if (status !== 400 || !entry.querySchema?.length) return {};

  const accepted = entry.querySchema.map((field) => field.name);
  const sent = Object.keys((query as Record<string, unknown>) ?? {});
  const unknown = sent.filter((key) => !accepted.includes(key));
  if (!unknown.length) return {};

  return {
    parametros_aceptados: accepted,
    note: `La ruta no acepta ${unknown.map((key) => `\`${key}\``).join(', ')}. Reintenta UNA vez con uno de \`parametros_aceptados\`; si ninguno sirve para lo que buscas, pide el listado sin filtros y busca tú en la respuesta.`,
  };
}

/**
 * Generic bridge onto the REST surface.
 *
 * Covers the long tail of domains that have no typed tool. It executes over
 * internal HTTP against this same process, forwarding the caller's own bearer
 * token, so the request traverses the identical guard, interceptor and ALS
 * scoping chain a browser request would. That is the point: the bridge cannot
 * escalate privilege by construction — if the user cannot call the endpoint,
 * neither can Vexi. Invoking controller handlers directly would have skipped
 * exactly those layers.
 */
export function createApiBridgeTools({
  catalog,
  attachments,
}: ApiBridgeDeps): RegisteredTool[] {
  const base = internalApiBase();
  const authHeaders = internalAuthHeaders;

  /**
   * Reads the current state of the record a write is about to change.
   *
   * This is what turns "apruebo" into informed consent: without it the card
   * showed only the new value, so the person authorised `precio → 12000` with no
   * idea whether the current price was 9000 or 90000. Best-effort by design — a
   * domain with no GET for the path, or a GET that answers differently, degrades
   * to a card without the `from` column rather than blocking the write.
   */
  async function readCurrentState(
    path: string,
  ): Promise<Record<string, unknown> | null> {
    const getEntry = catalog.find(path, 'GET');
    if (!getEntry) return null;

    const scopes = callerScopes();
    if (!holdsRoutePermission(getEntry.requiredPermissions, scopes)) {
      return null;
    }

    try {
      const { response, body } = await internalApiText(
        `${base}/${requestPath(path)}`,
        {
          method: 'GET',
          headers: authHeaders(),
        },
      );

      if (!response.ok) return null;

      const parsed = JSON.parse(body) as {
        data?: unknown;
      } | null;

      const data = parsed && typeof parsed === 'object' ? parsed.data : null;

      return data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;
    } catch (error) {
      if (isAgentAbort(error)) throw error;
      return null;
    }
  }

  /** El medio de pago como lo ve la persona: el nombre, no el número ni el código. */
  async function methodName(field: string, value: unknown): Promise<unknown> {
    if (field === 'payment_method') {
      return (
        AR_PAYMENT_METHOD_LABELS[value as keyof typeof AR_PAYMENT_METHOD_LABELS] ??
        STOP_METHOD_NAMES.get(value) ??
        value
      );
    }
    if (!METHOD_ID_FIELDS.includes(field) || !(Number(value) > 0)) return value;
    const method = await readCurrentState(
      `store/payment-methods/${Number(value)}`,
    );
    const system = method?.['system_payment_method'] as
      | { display_name?: unknown }
      | null
      | undefined;
    const name = method?.['display_name'] || system?.display_name;
    return name ? String(name) : `n.º ${value} (no pude leer su nombre)`;
  }

  /**
   * Paradas de una ruta que traen dinero, con el medio que dijo la persona.
   * `undefined`: la ruta no es un cierre. `null`: no se pudo leer. En el cierre
   * rápido cuentan también las paradas que no vienen en el cuerpo: el servidor
   * las entrega completas, así que se leen de su propia vista previa.
   */
  async function collectedStops(
    route: string,
    path: string,
    body: Record<string, unknown> | undefined,
  ): Promise<CollectedStop[] | null | undefined> {
    const said = stopsOf(body);
    if (route === SCAN_CONFIRM) {
      return said
        .filter(
          (stop) =>
            Number(stop.collected_amount) > 0 &&
            stop.result !== 'rejected' &&
            stop.result !== 'released',
        )
        .map((stop) => ({
          name: `la parada n.º ${stop.stop_id}`,
          method: stop.payment_method,
        }));
    }
    if (route !== QUICK_CLOSE) return undefined;
    try {
      const { response, body: text } = await internalApiText(
        `${base}/${requestPath(path)}/preview`,
        {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ stops: said }),
        },
      );
      if (!response.ok) return null;
      const rows = (JSON.parse(text) as { data?: { stops?: QuickCloseRow[] } })
        .data?.stops;
      if (!Array.isArray(rows)) return null;
      return rows
        .filter((row) => row.source === 'quick' && row.collected_amount > 0)
        .map((row) => ({
          name: `${row.customer_name} (${row.dispatch_number})`,
          method: said.find((stop) => Number(stop.stop_id) === row.stop_id)
            ?.payment_method,
        }));
    } catch (error) {
      if (isAgentAbort(error)) throw error;
      return null;
    }
  }

  return [
    {
      name: 'list_endpoints',
      access: 'public',
      accessReason:
        "API bridge: before dispatch it checks the route's catalog permissions against the caller, and it replays the caller's own token, so the route's own guards decide.",
      version: '1',
      domain: 'api-bridge',
      readOnly: true,
      description:
        'Lista las rutas de la aplicación que este usuario puede consultar o modificar, por área, con sus campos. Úsala para «¿cómo hago esto?» cuando no haya una herramienta específica (mesas, cartas, recetas, membresías, gastos, reservas, usuarios, nómina, configuración). No la uses para saber qué puedes hacer en general (list_capabilities, empieza por ahí) ni para leer datos (call_endpoint). No tiene requisitos. Prefiere las herramientas propias de productos, inventario, órdenes, clientes y contabilidad. Para dudas de USO consulta `help-center/articles/search` con el parámetro `q`, con UNA o DOS palabras clave y nunca la frase entera de la persona. Devuelve áreas o rutas por páginas, con verbo, permisos, campos y filtros. La búsqueda de ayuda da título y resumen, y el artículo completo se lee por su slug; si no hay artículo, no lo inventes y explícalo desde el mapa de rutas.',
      parameters: {
        type: 'object',
        properties: {
          ...{
            ...pageParameters,
            path: {
              type: 'string',
              description:
                'Ruta patrón exacta para consultar solo su contrato.',
            },
            method: {
              type: 'string',
              enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
              description:
                'Verbo exacto del endpoint. Requerido para continuar field_cursor.',
            },
            field_cursor: {
              type: 'string',
              description:
                'Cursor de campos de una ruta y verbo; úsalo junto con domain, path y method.',
            },
            field_limit: {
              type: 'integer',
              description: 'Campos de contrato por página, de 1 a 20.',
            },
          },
          domain: {
            type: 'string',
            description:
              'Filtra por dominio, por ejemplo "reservations", "expenses", "users". Omítelo para ver la lista de dominios disponibles.',
          },
          writable_only: {
            type: 'boolean',
            description:
              'true para ver solo las rutas que modifican datos. Útil cuando ya sabes qué quieres cambiar.',
          },
        },
        required: [],
      },
      handler: async (args) => {
        const scopes = callerScopes();
        let methods: CatalogMethod[] | undefined = args.writable_only
          ? WRITE_METHODS
          : undefined;

        {
          try {
            if (args.method !== undefined) {
              const method = String(args.method).toUpperCase();
              if (method !== 'GET' && !isWriteMethod(method))
                throw new Error('Verbo inválido.');
              methods = args.writable_only && method === 'GET' ? [] : [method];
            }
            if (
              args.field_cursor &&
              (!args.path || !args.domain || !args.method)
            )
              throw new Error(
                'Continúa field_cursor con domain, path y method exactos del endpoint.',
              );
            if (!args.domain) {
              const page = discoveryPage(
                catalog.domainsFor(scopes, methods),
                args,
                { methods },
              );
              return JSON.stringify({
                domains: page.data,
                total: page.total,
                has_more: page.has_more,
                cursor: page.cursor,
                next_step:
                  'Consulta domain para rutas; continúa con cursor para más dominios.',
              });
            }
            const page = catalog.pageFor(
              scopes,
              {
                domain: String(args.domain),
                methods,
                path: args.path ? String(args.path) : undefined,
              },
              args,
            );
            const endpoints = page.data.map((entry) => {
              const fields = [
                ...(entry.bodySchema ?? []).map((f) => ({
                  ...f,
                  location: 'body',
                })),
                ...(entry.querySchema ?? []).map((f) => ({
                  ...f,
                  location: 'query',
                })),
              ];
              const fieldPage = discoveryPage(
                fields,
                { cursor: args.field_cursor, limit: args.field_limit },
                [entry.path, entry.method],
                8,
              );
              return {
                path: entry.path,
                method: entry.method,
                requires: entry.requiredPermissions,
                hace: entry.summary,
                campos: fieldPage.data.filter((f) => f.location === 'body'),
                filtros: fieldPage.data.filter((f) => f.location === 'query'),
                fields_total: fieldPage.total,
                fields_has_more: fieldPage.has_more,
                field_cursor: fieldPage.cursor,
                ...(entry.multipart
                  ? { necesita_documento: true, campo_archivo: entry.fileField }
                  : {}),
                ...(documentFieldOf(entry.bodySchema)
                  ? { acepta_documento: true }
                  : {}),
                contract_complete:
                  !fieldPage.has_more &&
                  !fields.some((f) =>
                    ['object', 'array', 'unknown'].includes(f.type),
                  ),
                next_step:
                  'Si faltan campos continúa field_cursor con domain, path y method exactos. Un object/array no describe su DTO anidado: obtiene contrato/preflight del dominio antes de proponer.',
              };
            });
            return JSON.stringify({
              domain: args.domain,
              endpoints,
              total: page.total,
              has_more: page.has_more,
              cursor: page.cursor,
            });
          } catch (error) {
            return discoveryError(error);
          }
        }

        if (!args.domain) {
          return JSON.stringify({
            domains: catalog.domainsFor(scopes, methods),
            note: 'Vuelve a llamar con `domain` para ver las rutas concretas de uno.',
          });
        }

        const entries = catalog.listFor(
          scopes,
          undefined,
          String(args.domain),
          methods,
        );
        if (!entries.length) {
          return JSON.stringify({
            domain: args.domain,
            endpoints: [],
            note: 'Sin rutas accesibles en ese dominio para este usuario. Puede que el dominio no exista o que le falten permisos; si es lo segundo, explícale qué permiso necesita.',
          });
        }

        return JSON.stringify({
          domain: args.domain,
          endpoints: entries.map((e) => ({
            path: e.path,
            method: e.method,
            requires: e.requiredPermissions,
            ...(e.summary ? { hace: e.summary } : {}),
            ...(e.bodySchema ? { campos: e.bodySchema } : {}),
            ...(e.querySchema ? { filtros: e.querySchema } : {}),
            ...(e.multipart
              ? { necesita_documento: true, campo_archivo: e.fileField }
              : {}),
            // Distinct from `necesita_documento`: this route does not read a file
            // upload, it keeps the document in a column. The model must not be told
            // to send multipart to it — nothing there would parse it.
            ...(!e.multipart && documentFieldOf(e.bodySchema)
              ? { acepta_documento: true }
              : {}),
            ...(irreversibleWarning(e.path) ? { irreversible: true } : {}),
          })),
          note: 'GET se ejecuta con call_endpoint. POST, PATCH, PUT y DELETE con write_endpoint, que pide confirmación al usuario antes de aplicar. `campos` trae el nombre EXACTO, el tipo, si es obligatorio y los valores que acepta: úsalos tal cual, no los traduzcas ni los pases a otra convención. `filtros` es lo mismo para los parámetros de la query: son los ÚNICOS que la ruta acepta — mandar uno que no esté en la lista no se ignora, devuelve 400. Si `filtros` no trae ningún parámetro de búsqueda, la ruta no busca: pide el listado y filtra tú. Cuando un campo trae `description`, ahí está qué significa y cuándo mandarlo: léela antes de decidir el valor, sobre todo si el nombre solo no lo aclara. Un `:algo` en la ruta se reemplaza por el id real. Una ruta con `necesita_documento` exige un adjunto y una con `acepta_documento` puede llevarlo: en ambos casos pásale `attachment_id` a write_endpoint y no toques el campo del documento a mano.',
        });
      },
    },
    {
      name: 'call_endpoint',
      access: 'public',
      accessReason:
        "API bridge: before dispatch it checks the route's catalog permissions against the caller, and it replays the caller's own token, so the route's own guards decide.",
      version: '1',
      domain: 'api-bridge',
      readOnly: true,
      description:
        'Ejecuta una consulta de solo lectura en una ruta de list_endpoints, con los permisos del usuario. Úsala para «muéstrame las reservas de agosto» cuando no haya una herramienta específica. No la uses para cambiar datos (write_endpoint) ni para descubrir rutas (list_endpoints). Requiere la ruta exacta, sin /api. Si la respuesta viene truncada, acótala con parámetros (limit, page, fechas) en vez de resumir a ciegas. Si no hay permiso, explícaselo a la persona en vez de reintentar. Devuelve la respuesta tal como la da la aplicación. Ejemplo: {"path":"store/reservations","query":{"limit":10}}.',
      parameters: {
        type: 'object',
        properties: {
          ...{
            result_cursor: {
              type: 'string',
              description:
                'Cursor local de filas devuelto por esta misma consulta; no sustituye el cursor upstream.',
            },
            result_limit: {
              type: 'integer',
              description: 'Filas por página local, 1 a 20 (por defecto 3).',
            },
          },
          path: {
            type: 'string',
            description:
              'Ruta exacta devuelta por list_endpoints, sin el prefijo /api. Ejemplo: "store/reservations".',
          },
          query: {
            type: 'object',
            description:
              'Parámetros de consulta como pares clave-valor, por ejemplo {"from":"2026-08-01","limit":10}.',
          },
        },
        required: ['path'],
      },
      handler: async (args) => {
        const context = internalRequestContext();
        const token = context?.access_token;

        if (!token) {
          return JSON.stringify({
            error:
              'No hay credencial del usuario en este contexto, así que no puedo consultar la API en su nombre.',
            next_step:
              'Pídele que recargue la página y vuelva a iniciar sesión.',
          });
        }

        if (leavesItsRoute(String(args.path ?? '')))
          return JSON.stringify(PATH_REFUSAL);

        const entry = catalog.find(String(args.path), 'GET');
        if (
          !entry &&
          importVexEnabled() &&
          IMPORTER_ROUTE.test(requestPath(args.path))
        ) {
          return JSON.stringify({
            error:
              'Las filas, columnas y decisiones de una importación no se leen desde el chat.',
            note: 'Consulta import_status para el estado, los conteos y las decisiones; los datos se revisan en el Importador.',
          });
        }
        if (!entry) {
          const others = catalog.methodsFor(String(args.path));
          return JSON.stringify({
            error: `La ruta "${args.path}" no existe como consulta.`,
            note: others.length
              ? `Esa ruta sí existe para ${others.join(', ')}. Si quieres modificar datos, usa write_endpoint.`
              : 'Usa list_endpoints para ver las rutas válidas.',
          });
        }

        // Antes de despachar: una ruta de otro dominio (p. ej. `organization/*`
        // con token de tienda) siempre vuelve 403 del DomainScopeGuard, y ese
        // 403 se clasifica `blocked` → turno agotado + aviso falso de permisos
        // (E2E g09). Es un error de ruta que el modelo corrige, no un permiso
        // que le falte a la persona.
        const outOfScope = domainScopeRefusal(entry.path);
        if (outOfScope) return JSON.stringify(outOfScope);

        // Second, redundant permission check. The real enforcement happens in
        // the guards of the internal request below; this one only exists to
        // give the model an explanatory answer instead of a bare 403.
        const scopes = callerScopes();
        if (!holdsRoutePermission(entry.requiredPermissions, scopes)) {
          return JSON.stringify({
            error: `El usuario no tiene ninguno de los permisos que admite "${entry.path}" (${entry.requiredPermissions.join(', ')}).`,
            next_step:
              'Explícale que no tiene permiso y que lo pida a quien administra la tienda.',
          });
        }

        const url = new URL(`${base}/${requestPath(args.path)}`);
        for (const [key, value] of Object.entries(
          (args.query as Record<string, unknown>) ?? {},
        )) {
          if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
          }
        }

        try {
          const { response, body } = await internalApiText(url, {
            method: 'GET',
            headers: authHeaders(),
          });

          if (!response.ok) {
            return JSON.stringify({
              error: `La consulta a "${entry.path}" devolvió ${response.status}.`,
              ...{ statusCode: response.status },
              detail: body.slice(0, 500),
              // El 400 de `forbidNonWhitelisted` nombra el parámetro sobrante y
              // ninguno de los válidos, así que el modelo entraba a adivinar:
              // medido en prod, cuatro intentos con `q`, `name` y `search`
              // sobre la misma ruta hasta agotar las iteraciones del turno. La
              // lista de aceptados convierte ese bucle en una corrección.
              ...acceptedQueryNote(entry, args.query, response.status),
            });
          }

          // H persists the complete owner-scoped result in the agent loop BEFORE
          // producing its recoverable envelope. Never slice JSON first, nor
          // re-page an already bounded artifact and discard its cursor/units.
          return body;
        } catch (error: any) {
          if (isAgentAbort(error)) throw error;
          logger.warn(
            `api-bridge call to ${entry.path} failed: ${error?.message}`,
          );
          return JSON.stringify({
            error: `No pude completar la consulta a "${entry.path}": ${error?.message ?? 'error de red interno'}.`,
            next_step:
              'Puedes probar una vez más; si sigue fallando, dile a la persona que abra la pantalla correspondiente.',
          });
        }
      },
    },
    {
      name: 'write_endpoint',
      access: 'public',
      accessReason:
        "API bridge: before dispatch it checks the route's catalog permissions against the caller, and it replays the caller's own token, so the route's own guards decide.",
      version: '1',
      domain: 'api-bridge',
      // The effect crosses HTTP: the handler states `applied` itself.
      effectTransport: 'http',
      // NOT readOnly, and confirmation is mandatory: this is the only tool that
      // can mutate an arbitrary part of the system, so the user approves every
      // single call. The registry turns the rejection into the proposal, so no
      // propose/confirm plumbing is needed here.
      requiresConfirmation: true,
      description:
        'Crea, modifica o elimina datos en cualquier área, usando una ruta de list_endpoints. Úsala para «registra este gasto» o «agrega el rol a Ana» cuando no haya una herramienta específica. No la uses para consultar (call_endpoint) ni para buscar la ruta (list_endpoints). Requiere antes VERIFICAR con una consulta que el registro exista (o que no exista ya, si vas a crearlo), y si la ruta necesita un documento pásalo en attachment_id, que solo sirve en rutas marcadas con necesita_documento o acepta_documento y queda guardado junto al registro. Nunca se aplica sin que la persona apruebe: recibes la propuesta para resumirla y pedir confirmación. DELETE elimina y no se puede deshacer. Devuelve si se aplicó.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Ruta exacta devuelta por list_endpoints, sin el prefijo /api, con los :id ya sustituidos por valores reales. Ejemplo: "store/expenses" o "store/users/42".',
          },
          method: {
            type: 'string',
            enum: ['POST', 'PATCH', 'PUT', 'DELETE'],
            description:
              'POST para crear, PATCH o PUT para modificar, DELETE para eliminar.',
          },
          body: {
            type: 'object',
            description:
              'Cuerpo de la petición. Omítelo en DELETE. Usa exactamente los nombres de campo que el endpoint espera.',
          },
          attachment_id: {
            type: 'string',
            description:
              'Documento adjunto que la operación necesita o admite, como "att_41". Úsalo en rutas marcadas con necesita_documento o con acepta_documento; en ambos casos el archivo queda guardado junto al registro y NO debes escribir el campo del documento a mano.',
          },
          file_field: {
            type: 'string',
            description:
              'Nombre del campo de archivo cuando no es el habitual "file" (la carga de certificados de facturación usa "certificate").',
          },
        },
        required: ['path', 'method'],
      },
      /**
       * Runs BEFORE any token is issued, so it doubles as the last chance to
       * refuse cheaply: an unknown route, a missing permission, a wrongly typed
       * body or an impossible change returns `status: 'error'` and the registry
       * declines to mint a token at all rather than letting the user approve
       * something that cannot work.
       */
      preview: async (args, context) => {
        const method = String(args.method ?? '').toUpperCase();
        const path = String(args.path ?? '');

        if (!isWriteMethod(method)) {
          return {
            status: 'error' as const,
            message: `"${args.method}" no es una operación de escritura válida. Usa POST, PATCH, PUT o DELETE.`,
          };
        }

        if (leavesItsRoute(path)) {
          return {
            status: 'error' as const,
            message: `${PATH_REFUSAL.error} ${PATH_REFUSAL.next_step}`,
          };
        }

        const entry = catalog.find(path, method);
        if (!entry) {
          const others = catalog.methodsFor(path);
          return {
            status: 'error' as const,
            message: others.length
              ? `Esa operación no existe sobre "${path}", pero sí ${others.join(', ')}.`
              : `No encontré esa operación en el sistema. Revisa el mapa con list_endpoints.`,
          };
        }

        // Misma frontera de dominio que call_endpoint, antes de acuñar token:
        // aprobar un cambio que el guard va a rechazar con 403 es pedir un sí
        // en vano.
        const outOfScope = domainScopeRefusal(entry.path);
        if (outOfScope) {
          return {
            status: 'error' as const,
            message: `${outOfScope.error} ${outOfScope.next_step}`,
          };
        }

        const typed = typedToolRefusal(method, entry.path);
        if (typed) return { status: 'error' as const, message: typed };

        const scopes = callerScopes();
        if (!holdsRoutePermission(entry.requiredPermissions, scopes)) {
          return {
            status: 'error' as const,
            message: `Esta persona no tiene permiso para hacer ese cambio. Necesita uno de: ${entry.requiredPermissions.join(', ')}.`,
          };
        }

        const handoff = importerHandoff(entry, args, context ?? {});
        if (handoff) return toImporter(entry.summary ?? 'Importar', handoff);

        const body = args.body as Record<string, unknown> | undefined;

        const invalid = validateBody(entry.bodySchema, body, method);
        if (invalid) {
          return { status: 'error' as const, message: invalid };
        }

        const no_method = missingMethodRefusal(method, entry.path, body);
        if (no_method) return { status: 'error' as const, message: no_method };

        const stops = await collectedStops(`${method} ${entry.path}`, path, body);
        if (stops === null) {
          return {
            status: 'error' as const,
            message:
              'No pude leer los cobros de la ruta, así que no sé qué medio de pago falta. Pide de nuevo la vista previa del cierre y vuelve a proponerlo.',
          };
        }
        const stop_methods = stops && stopMethods(stops);
        if (stop_methods && 'refusal' in stop_methods) {
          return { status: 'error' as const, message: stop_methods.refusal };
        }

        if (entry.multipart && !args.attachment_id) {
          return {
            status: 'error' as const,
            message:
              'Esta operación necesita el documento adjunto y no me pasaste ninguno. Pídeselo a la persona.',
          };
        }

        const check = importVexEnabled()
          ? catalog.agentImportCheck?.(entry)
          : undefined;
        const checked = await check?.(
          { path: requestPath(args.path), body: body ?? {} },
          context ?? {},
        );
        if (checked) return checked;

        // How the document will actually reach the record, decided here so the
        // refusal happens before a token exists. A route that has neither a file
        // interceptor nor a document column cannot keep the file, and applying the
        // change anyway would leave the person with a record they believe carries
        // its invoice and does not.
        const documentField = documentFieldOf(entry.bodySchema);

        if (args.attachment_id && !entry.multipart && !documentField) {
          return {
            status: 'error' as const,
            message:
              `Esa operación no guarda documentos, así que el archivo se perdería. ` +
              `Registra el cambio sin el documento, o busca con list_endpoints la ruta del módulo que sí lo recibe.`,
          };
        }

        // A handle is not a document. If the model put `att_41` into the column
        // itself, the record would end up pointing at nothing.
        if (
          documentField &&
          /^att_\d+$/.test(String(body?.[documentField] ?? ''))
        ) {
          return {
            status: 'error' as const,
            message: `No pongas el identificador del documento en ${labelOf(documentField)}; pásamelo en attachment_id y yo lo guardo con el registro.`,
          };
        }

        const { summary, consequence } = describeWrite(
          method,
          entry.domain,
          body,
          entry.summary,
        );

        // Read the record as it stands, so the card shows `de → a` instead of
        // only the new value. Skipped for POST: there is nothing to compare
        // against when the record does not exist yet.
        const current = method === 'POST' ? null : await readCurrentState(path);

        const changes = body
          ? Object.entries(body)
              .filter(([, value]) => value !== undefined && value !== null)
              .slice(0, 12)
              .map(([field, value]) => ({
                field,
                label: labelOf(field),
                from: current ? (currentValue(current, field) ?? null) : undefined,
                to: typeof value === 'object' ? JSON.stringify(value) : value,
              }))
          : undefined;

        for (const change of changes ?? []) {
          change.from = (await methodName(
            change.field,
            change.from,
          )) as typeof change.from;
          change.to = (await methodName(
            change.field,
            change.to,
          )) as typeof change.to;
          if (`${method} ${entry.path}` === DEPOSIT_PAYMENT && change.field === 'method') {
            change.label = labelOf('payment_method');
            change.to = (await methodName('payment_method', change.to)) as typeof change.to;
          }
        }

        if (stop_methods?.shown) {
          changes?.push({
            field: 'payment_method',
            label: 'Medio de pago de cada parada',
            from: undefined,
            to: stop_methods.shown,
          });
        }

        // A DELETE has no body, so the card would be empty. Naming the record
        // being archived is the whole content of that decision.
        const target =
          (typeof current?.['name'] === 'string' && current['name']) ||
          (typeof body?.['name'] === 'string' && body['name']) ||
          undefined;

        const irreversible = irreversibleWarning(entry.path);
        const risk = changeRiskWarning(method, entry.path, body, current);

        // Named on the card, because approving a change that attaches a document is
        // approving the document too. Best-effort: a handle that no longer resolves
        // must not cost the proposal — the handler refuses it loudly instead.
        if (args.attachment_id && changes) {
          const document = await attachments
            .storageKey(String(args.attachment_id))
            .catch(() => null);

          if (document) {
            changes.push({
              field: documentField ?? 'documento',
              label: 'Documento',
              from: undefined,
              to: document.original_name,
            });
          }
        }

        return {
          status: 'ok' as const,
          domain: entry.domain,
          label: summary,
          ...(target ? { target: String(target) } : {}),
          message: risk ?? irreversible ?? consequence ?? 'Confírmalo y lo aplico.',
          ...(irreversible ? { irreversible: true } : {}),
          changes,
        } as any;
      },
      handler: async (args, toolContext) => {
        const context = internalRequestContext();
        const token = context?.access_token;

        if (!token) {
          return JSON.stringify({
            error:
              'No hay credencial del usuario en este contexto, así que no puedo actuar en su nombre.',
            next_step:
              'Pídele que recargue la página y vuelva a iniciar sesión.',
          });
        }

        // Re-validated rather than trusted from the preview: the confirmation
        // token binds these arguments, so they cannot have been swapped, but
        // the check is what lets the compiler narrow the verb here too.
        const method = String(args.method).toUpperCase();
        if (!isWriteMethod(method)) {
          return JSON.stringify({
            error: `"${args.method}" no es una operación de escritura válida.`,
            next_step: 'Usa POST, PATCH, PUT o DELETE.',
          });
        }

        if (leavesItsRoute(String(args.path ?? '')))
          return JSON.stringify({ applied: false, ...PATH_REFUSAL });

        const entry = catalog.find(String(args.path), method);
        if (!entry) {
          return JSON.stringify({
            error: `No encontré esa operación en el sistema.`,
            next_step: 'Revisa las rutas válidas con list_endpoints.',
          });
        }

        const typed = typedToolRefusal(method, entry.path);
        if (typed) {
          return JSON.stringify({ applied: false, error: typed, next_step: typed });
        }

        const no_method = missingMethodRefusal(
          method,
          entry.path,
          args.body as Record<string, unknown> | undefined,
        );
        if (no_method) {
          return JSON.stringify({ applied: false, error: no_method, next_step: no_method });
        }

        // Si aquí no se puede leer la ruta, responde el propio cierre: la
        // propuesta ya comprobó los medios y su preview_token frena un cambio.
        const stops = await collectedStops(
          `${method} ${entry.path}`,
          String(args.path),
          args.body as Record<string, unknown> | undefined,
        );
        const stop_methods = stops && stopMethods(stops);
        if (stop_methods && 'refusal' in stop_methods) {
          const { refusal } = stop_methods;
          return JSON.stringify({ applied: false, error: refusal, next_step: refusal });
        }

        const attachmentId = args.attachment_id
          ? String(args.attachment_id)
          : undefined;

        const documentField = documentFieldOf(entry.bodySchema);

        if (attachmentId && !entry.multipart && !documentField) {
          return JSON.stringify({
            applied: false,
            error:
              'Esa operación no guarda documentos, así que no la ejecuté: el archivo se habría perdido.',
            next_step:
              'Haz el cambio sin el documento, o busca con list_endpoints la ruta que sí lo recibe.',
          });
        }

        const importCall = {
          path: requestPath(args.path),
          body: (args.body as Record<string, unknown> | undefined) ?? {},
        };
        const importApproval = importVexEnabled()
          ? catalog.agentImportApproval?.(entry)
          : undefined;

        try {
          // The person approved a card that did not say it: they see it first.
          const stale = await importApproval?.stale(
            importCall,
            args[APPROVED_STATE_ARG],
            toolContext ?? {},
          );
          if (stale) {
            return JSON.stringify({
              applied: false,
              error: stale,
              next_step:
                'Díselo a la persona y vuelve a proponer la carga; no la des por hecha.',
            });
          }

          // Multipart ONLY when the handler actually declares a file interceptor.
          // Choosing it because an attachment exists sends `multipart/form-data` to
          // a route with no multer in front of it, and then nothing parses the body:
          // the endpoint rejects every required field as missing, after the person
          // approved the change.
          let request: { headers: Record<string, string>; body?: any };

          if (attachmentId && entry.multipart) {
            request = await buildMultipartRequest(
              attachments,
              attachmentId,
              args.body as Record<string, unknown> | undefined,
              String(args.file_field ?? entry.fileField ?? 'file'),
              method,
            );
          } else if (attachmentId && documentField) {
            // The same value the module writes: the S3 key, not a signed URL, so the
            // record keeps a reference that does not expire.
            const document = await attachments.storageKey(attachmentId);
            request = buildJsonRequest(
              {
                ...((args.body as Record<string, unknown>) ?? {}),
                [documentField]: document.s3_key,
              },
              method,
            );
          } else {
            request = buildJsonRequest(args.body, method);
          }

          const { response, body: responseBody } = await internalApiText(
            `${base}/${requestPath(args.path)}`,
            {
              method,
              // `Content-Type` is deliberately absent for multipart: undici sets
              // it with the boundary token it generated, and overriding it makes
              // multer read an empty body.
              headers: authHeaders(request.headers),
              body: request.body,
            },
          );

          const handoff = handoffOfResponse(
            response.status,
            responseBody,
            args,
          );
          if (handoff) return failToImporter(handoff, { applied: false });

          if (!response.ok) {
            // El cobro quedó aunque falló algo después: cuenta como aplicado,
            // para que nadie cobre de nuevo y la pantalla saque el ticket.
            const errorBody = parseJson(responseBody);
            if (paymentWasApplied(errorBody)) {
              const charged = failedChargeTickets(
                `${method} ${entry.path}`,
                requestPath(args.path),
                args.body,
                errorBody,
              );
              return JSON.stringify({
                applied: true,
                payment_applied: true,
                ...(charged.length > 0 && { tickets_cobro: charged }),
                summary: CHARGED_BUT_FAILED_SUMMARY,
                detail: responseBody.slice(0, 800),
                next_step: CHARGED_BUT_FAILED_NEXT_STEP,
              });
            }

            // The endpoint's own message is forwarded verbatim: it is the only
            // party that knows which field was wrong, and paraphrasing it would
            // send the model guessing at a second attempt.
            return JSON.stringify({
              applied: false,
              status: response.status,
              ...{ statusCode: response.status },
              detail: responseBody.slice(0, 800),
              note: 'El cambio NO se aplicó. Dile a la persona qué faltó, en sus términos, y ofrécele reintentarlo con el dato corregido.',
            });
          }

          // Tie the document to the record it justified. Best-effort: the write
          // already happened, so a failure here is a gap in the audit trail, not
          // a reason to report the operation as failed.
          if (attachmentId) {
            await attachments.linkTo(
              attachmentId,
              entry.domain,
              extractCreatedId(responseBody),
            );
          }

          // El acuse que lee la persona cuando aprueba.
          //
          // `POST /store/vexi/confirmations/apply` lo extrae de este JSON y el
          // navegador lo pinta como la respuesta al "Aprobar". Sin este campo el
          // frontend caía al `message` de la PROPUESTA — "Confírmalo y lo
          // aplico." — así que un cambio ya aplicado terminaba anunciándose con
          // la frase que pide permiso, y el comerciante lo leía como que Vexi
          // seguía preguntando lo mismo.
          const appliedName =
            typeof (args.body as Record<string, unknown> | undefined)?.[
              'name'
            ] === 'string'
              ? String((args.body as Record<string, unknown>)['name']).trim()
              : '';
          const appliedVerb =
            method === 'POST'
              ? 'creé'
              : method === 'DELETE'
                ? 'eliminé'
                : 'actualicé';

          const tickets_cobro = bridgeChargeTickets(
            `${method} ${entry.path}`,
            requestPath(args.path),
            responseBody,
            args.body,
          );

          const receipt = importApproval?.receipt(importCall);

          return JSON.stringify({
            applied: true,
            ...(tickets_cobro.length > 0 && { tickets_cobro }),
            summary:
              receipt?.summary ??
              (appliedName
                ? `Listo, ${appliedVerb} «${appliedName}».`
                : `Listo, lo ${appliedVerb}.`),
            data:
              responseBody.length > MAX_RESPONSE_CHARS
                ? responseBody.slice(0, MAX_RESPONSE_CHARS)
                : responseBody,
            ...(attachmentId
              ? {
                  document_attached: true,
                  note_document:
                    'El documento quedó guardado junto al registro, así que la persona puede consultarlo desde ahí.',
                }
              : {}),
            note:
              receipt?.note ??
              'El cambio quedó aplicado. Confírmaselo en una frase y, si el módulo está en pantalla, refresca la vista con ui_refresh.',
          });
        } catch (error: any) {
          // An aborted write can already have committed: the registry must
          // classify handler-started uncertainty, never claim applied:false.
          if (isAgentAbort(error)) throw error;
          logger.warn(
            `api-bridge write to ${entry.path} failed: ${error?.message}`,
          );
          return JSON.stringify({
            applied: false,
            error: `No pude completar el cambio: ${error?.message ?? 'error de red interno'}.`,
            next_step:
              'Antes de repetirlo, verifica con call_endpoint si el cambio quedó hecho.',
          });
        }
      },
    },
  ];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** JSON request parts. `DELETE` never carries a body in this API. */
function buildJsonRequest(
  body: unknown,
  method: WriteMethod,
): { headers: Record<string, string>; body?: string } {
  if (method === 'DELETE' || body === undefined) {
    return { headers: {} };
  }

  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/**
 * The stored document, rebuilt into the upload the module's own screen would send.
 *
 * The transport detail lives in `buildMultipartBody`; what belongs here is pulling
 * the file back out of S3 by its handle, which is the step that lets a document the
 * person attached to a chat message reach the endpoint that persists it.
 */
async function buildMultipartRequest(
  attachments: VexiAttachmentsService,
  attachmentId: string,
  body: Record<string, unknown> | undefined,
  fileField: string,
  method: WriteMethod,
): Promise<{ headers: Record<string, string>; body?: FormData }> {
  const payload = await attachments.read(attachmentId);

  const form = buildMultipartBody({
    file: {
      buffer: payload.buffer,
      mimeType: payload.mime_type,
      fileName: payload.original_name,
    },
    fileField,
    fields: body,
  });

  return { headers: {}, body: method === 'DELETE' ? undefined : form };
}

/**
 * The id of the record a write just produced, for the audit link.
 *
 * Reads `data.id` out of the standard response envelope and tolerates every
 * other shape by answering `null` — the link is then recorded against the domain
 * without an id, which still answers "this document was used here".
 */
function extractCreatedId(responseBody: string): number | null {
  try {
    const parsed = JSON.parse(responseBody) as {
      data?: { id?: unknown } | Array<{ id?: unknown }>;
    };

    const data = Array.isArray(parsed?.data) ? parsed.data[0] : parsed?.data;
    const id = data?.id;

    return typeof id === 'number' && Number.isSafeInteger(id) ? id : null;
  } catch {
    return null;
  }
}
