import { HttpException, Logger } from '@nestjs/common';
import { ErrorCodes } from '../../common/errors';
import { TOOL_ERROR_MESSAGES_ES } from './tool-error-messages.es';

/**
 * One place that turns a failed tool into something the person understands and
 * Vex can resolve: what happened, in Spanish, and WHICH tool or screen fixes
 * it. Domain tools add the detail only they know; nothing here grants, retries
 * or applies a change.
 */
export interface ToolFailure {
  error: string;
  /** Present only when the service REFUSED the request (4xx): see below. */
  error_code?: string;
  next_step?: string;
}

const OPEN_CASH_NEXT_STEP =
  'Pregunta «Necesitas abrir caja. ¿La abro con qué base?» y con la respuesta usa open_cash_session. Si ya hay una abierta, mírala con get_cash_session_status (view=open_session).';
const PERIOD_NEXT_STEP =
  'Mira qué meses están abiertos con list_fiscal_periods y propone una fecha de un mes abierto. Reabrir un mes lo pide la persona: es reopen_fiscal_period.';
const DIAN_NEXT_STEP =
  'Revisa qué falta con get_emit_readiness y dile a la persona el punto exacto. Se corrige en Facturación › Configuración DIAN.';
const RESOLUTION_NEXT_STEP =
  'Revisa la numeración con list_invoice_resolutions. Se registra o cambia en Facturación › Impuestos y numeración.';
const STOCK_NEXT_STEP =
  'Mira cuánto hay y en cuál bodega con get_stock_levels. Si llegó mercancía o el conteo cambió se registra con adjust_stock; si está en otra bodega, con create_stock_transfer.';
const LOCATION_NEXT_STEP =
  'Consulta las bodegas de la tienda con get_inventory_locations y usa una de esas.';
const PENDING_CASH_NEXT_STEP =
  'Dile a la persona qué órdenes siguen pendientes (list_orders) y qué quiere hacer con ellas. La caja se cierra desde el POS o con close_cash_session.';

const BLOCKED_NEXT_STEP =
  'Dile a la persona que su usuario o su plan no lo permite y que un administrador puede revisarlo. No lo intentes por otro camino.';

/** QUI-1451 · Los dos caminos cuando dos tiendas quieren el mismo NIT. */
export const SAME_NIT_NEXT_STEP =
  'Pregunta si las tiendas de verdad usan el mismo NIT. Si es así, se configura una sola vez en la organización: panel de la organización › Configuración › Modo fiscal, y pide que el modo operativo también sea de organización. Lo hace el dueño o un administrador de la organización. Avísale antes que el certificado, la habilitación y la numeración que ya tienen las tiendas se conservan, también los de documento soporte y nómina electrónica, y que no se repiten las pruebas de la DIAN. El cambio se hace al empezar un mes, antes de la primera factura; si este mes ya facturaron, lo pueden dejar programado para el día 1. Antes de confirmar, esa pantalla muestra qué cambia, qué se conserva y qué falta. Si otra tienda que ya factura tiene un NIT distinto, el cambio no se puede hacer. Si esta tienda tiene otro NIT, se corrige en Fiscal › Identidad fiscal.';

/** Next step of a Vendix error code. Every tool named here must exist. */
export const TOOL_ERROR_NEXT_STEPS: Readonly<Record<string, string>> = {
  CASH_SESSION_REQUIRED_001: OPEN_CASH_NEXT_STEP,
  INV_SESSION_CLOSED: OPEN_CASH_NEXT_STEP,
  DISPATCH_ROUTE_CASH_SESSION_REQUIRED: OPEN_CASH_NEXT_STEP,
  DISPATCH_ROUTE_CASH_SESSION_INVALID: OPEN_CASH_NEXT_STEP,
  CASH_SESSION_PENDING_001: PENDING_CASH_NEXT_STEP,
  CASH_SESSION_PENDING_002: PENDING_CASH_NEXT_STEP,
  CASH_SESSION_PENDING_005: PENDING_CASH_NEXT_STEP,
  CASH_SESSION_PENDING_003:
    'Pregunta el motivo a la persona y vuelve a proponer el cierre con ese texto.',
  CASH_SESSION_PENDING_006:
    'Mira el cierre con get_cash_session_close_report; no hay nada más que cerrar.',
  CASH_MOVEMENT_FOREIGN_SESSION_001:
    'Mira la caja de la persona con get_cash_session_status (view=open_session); quien abrió la otra caja registra ese movimiento.',
  CASH_MOVEMENT_NOTES_REQUIRED_001:
    'Pregunta el motivo del egreso y pásalo en notes.',
  CASH_REGISTER_LOCATION_REQUIRED_001:
    'La persona asigna la bodega en Finanzas › Cajas. Las bodegas se ven con get_inventory_locations.',

  ORD_ITEM_CANCEL_DELIVERED_PERM_001:
    'Dile a la persona que lo cancela un encargado con ese permiso. No lo intentes por otro camino.',

  FISCAL_PERIOD_CLOSED: PERIOD_NEXT_STEP,
  FISCAL_PERIOD_NOT_OPEN: PERIOD_NEXT_STEP,
  DEPRECIATION_NO_OPEN_PERIOD: PERIOD_NEXT_STEP,
  FISCAL_CLOSE_PERIOD_UNRESOLVED: PERIOD_NEXT_STEP,
  FISCAL_PERIOD_HAS_DRAFT_ENTRIES:
    'Busca los borradores con get_recent_journal_entries y publícalos con post_journal_entry, o pregunta qué hacer con ellos.',

  FISCAL_NIT_DUPLICATE: SAME_NIT_NEXT_STEP,
  DIAN_CONFIG_001: DIAN_NEXT_STEP,
  DIAN_CERT_001: DIAN_NEXT_STEP,
  DIAN_CERT_002: DIAN_NEXT_STEP,
  DIAN_CERT_003: DIAN_NEXT_STEP,
  DIAN_CERT_004: DIAN_NEXT_STEP,
  INVOICING_PENDING_001: DIAN_NEXT_STEP,
  DIAN_CONN_001:
    'La DIAN no respondió. Mira el estado con get_emit_readiness (sin invoice_id) y espera unos minutos antes de volver a intentar.',
  INVOICING_RESOLUTION_001: RESOLUTION_NEXT_STEP,
  INVOICING_RESOLUTION_002: RESOLUTION_NEXT_STEP,
  INVOICING_RESOLUTION_ESTABLISHMENT_002: RESOLUTION_NEXT_STEP,
  FISCAL_RESOLUTION_MISSING: RESOLUTION_NEXT_STEP,
  FISCAL_RESOLUTION_EXHAUSTED: RESOLUTION_NEXT_STEP,

  INV_STOCK_001: STOCK_NEXT_STEP,
  INV_STOCK_002: STOCK_NEXT_STEP,
  INV_STOCK_INSUFFICIENT_LINES: STOCK_NEXT_STEP,
  INV_TRANSFER_STOCK_001: STOCK_NEXT_STEP,
  DISPATCH_NOTE_INSUFFICIENT_STOCK: STOCK_NEXT_STEP,
  INV_ADJ_CONTROL_OFF_001:
    'Usa adjust_stock: enciende el control de inventario y carga la cantidad en la misma aprobación.',
  INV_LOC_001: LOCATION_NEXT_STEP,
  INV_LOCATION_NOT_IN_STORE: LOCATION_NEXT_STEP,
  INV_LOCATION_NOT_IN_ORG: LOCATION_NEXT_STEP,
  INV_NO_DEFAULT_LOCATION: LOCATION_NEXT_STEP,
  INV_MOVEMENT_LOCATION_001: LOCATION_NEXT_STEP,
  INV_TRANSFER_VALIDATE_001: LOCATION_NEXT_STEP,

  WORKFLOW_APPROVAL_PENDING:
    'La solicitud de aprobación ya quedó enviada: no la propongas otra vez ni la des por hecha. Dile a la persona que falta que la aprueben y, cuando lo hagan, comprueba el registro antes de seguir.',

  ROLE_SCOPE_001:
    'Los roles de sistema o de la organización no se editan desde la tienda. Crea uno propio con create_store_role y dale ahí los permisos.',

  LOYALTY_NOT_AVAILABLE:
    'Dile a la persona que Vendix todavía no ofrece la tarjeta de fidelidad en esta tienda. No lo intentes por otro camino.',
  LOYALTY_PROGRAM_NOT_OWNER:
    'Dile a la persona que ese cambio se hace desde la tienda que creó la tarjeta; get_loyalty_program dice cuál es.',
  LOYALTY_PROGRAM_STATE:
    'Mira en qué estado quedó con get_loyalty_program antes de proponer otra cosa.',
  LOYALTY_STORE_ITEMS_MISSING:
    'Dile a la persona que escoja los productos de cada sede en Marketing › Fidelidad.',
  LOYALTY_CARD_NOT_FOUND: 'Busca la tarjeta del cliente con find_loyalty_card.',
  LOYALTY_ADJUST_NOT_ALLOWED:
    'Mira los sellos y los últimos movimientos con find_loyalty_card y dile a la persona por qué no se pudo.',

  AI_AGENT_004:
    'Dile a la persona que su usuario no tiene ese permiso; un administrador lo asigna en Configuración › Usuarios y roles. No lo intentes por otro camino.',
};

/**
 * Next step when the error has no code of its own: how the area is checked
 * before trying again. Every tool named here must exist.
 */
export const DOMAIN_NEXT_STEPS: Readonly<Record<string, string>> = {
  accounting:
    'Verifica la cuenta con find_puc_account, el asiento con get_recent_journal_entries o el mes con list_fiscal_periods, y corrige ese dato.',
  'api-bridge':
    'Busca la ruta y sus datos con list_endpoints antes de volver a llamarla.',
  bulk_import:
    'Pide a la persona que vuelva a adjuntar el archivo y revísalo con list_attachments.',
  'cash-register':
    'Mira la caja con get_cash_session_status (view=open_session) o busca la sesión con list_cash_sessions. Las cajas se ven con list_cash_registers.',
  customers:
    'Busca al cliente con find_customer y usa el id que devuelve. Los segmentos, etiquetas y tareas se ven con list_crm_segments, list_crm_tags y list_crm_tasks.',
  dispatch:
    'Busca la remisión con list_dispatch_notes o la ruta con list_dispatch_routes y revisa en qué estado va.',
  documents:
    'Mira los archivos de la conversación con list_attachments y confirma el registro al que se adjunta.',
  'ecommerce-support':
    'Confirma el cliente con find_customer o la orden con find_order.',
  expenses:
    'Busca el gasto con list_expenses, revisa en qué estado va con get_expense y las categorías con list_expense_categories.',
  'finance-ops':
    'Revisa los activos con list_fixed_assets, las conciliaciones con list_reconciliations o los presupuestos con list_budgets.',
  fiscal:
    'Mira qué falta con get_fiscal_overview y las obligaciones con list_fiscal_obligations.',
  inventory:
    'Busca el producto con find_products y la bodega con get_inventory_locations.',
  invoicing:
    'Busca la factura con list_invoices, mira su estado con get_invoice_status y lo que falta para emitir con get_emit_readiness.',
  kitchen:
    'Mira las comandas con list_kitchen_tickets o la orden con get_order.',
  lodging:
    'Consulta los alojamientos libres con quote_lodging_availability, la reserva con list_bookings y las habitaciones y tarifas con list_rooms, list_room_types y list_lodging_rate_plans.',
  loyalty:
    'Mira cómo está la tarjeta de fidelidad con get_loyalty_program o la de un cliente con find_loyalty_card, y corrige ese dato.',
  marketing:
    'Mira las promociones con list_promotions o los cupones con list_coupons.',
  memberships:
    'Busca la membresía con list_memberships y los planes con list_membership_plans.',
  menus:
    'Busca el plato con find_products. Las cartas y recetas se ven en Restaurante › Cartas y Recetas.',
  notifications: 'Consulta las notificaciones con list_notifications.',
  orders: 'Busca la orden con find_order y mira su estado con get_order.',
  payments:
    'Mira los pagos de la orden con get_payment_status y la orden con get_order.',
  payroll:
    'Busca al empleado con list_employees o la nómina con list_payroll_runs y revisa en qué estado va.',
  pricing:
    'Busca el producto con find_products y mira sus precios con get_product_pricing.',
  products:
    'Busca el producto con find_products y míralo completo con get_product.',
  purchasing:
    'Busca la orden de compra con list_purchase_orders y mira su estado con get_purchase_order.',
  quotations:
    'Busca la cotización con list_quotations y mira su estado con get_quotation.',
  'receivables-payables':
    'Busca la deuda con list_receivables o list_payables y mira su saldo antes de seguir.',
  reminders: 'Mira los recordatorios con list_reminders.',
  reporting:
    'Confirma el reporte y las fechas con la persona; las cifras rápidas salen de get_sales_report.',
  reservations:
    'Busca la reserva con list_bookings y los cupos con check_booking_availability.',
  returns: 'Mira la orden con get_order y lo que se puede devolver con preview_refund.',
  sales: 'Confirma con la persona el rango de fechas y vuelve a consultar.',
  'settings-admin':
    'Mira cómo está hoy con get_store_settings o get_fiscal_status.',
  shipping:
    'Mira los métodos y tarifas de envío con list_shipping_config.',
  'store-users':
    'Busca al usuario con list_store_users y los roles con list_store_roles.',
  subscriptions:
    'Mira el plan con get_subscription_status y sus cobros con list_subscription_invoices.',
  suppliers: 'Busca al proveedor con find_supplier.',
  tables: 'Mira las mesas con list_tables y la cuenta con get_table_bill.',
  withholding:
    'Mira lo ya calculado con list_withholding_calculations o los reportes con list_exogenous_reports.',
  workflows: 'Busca el flujo con workflows_list.',
};

const logger = new Logger('ToolFailure');

const SPANISH =
  /[áéíóúñ¿¡]|\b(el|la|los|las|del|de|un|una|es|está|esta|ese|esa|ya|con|que|por|para|sin|tu|su|se|al|en|solo|falta|debe|indica|hay|usa|revisa|puedes?|encontrad[oa]s?|insuficientes?|disponibles?|permitid[oa]s?|existen?|espera|demasiado|duplicad[oa]s?|bloquead[oa]s?|bloqueo|inactiv[oa]s?)\b/i;

const INTERNAL =
  /prisma|invocation|\bat .+:\d+:\d+|SELECT |ECONN|undefined|is not a function/i;

/** Text a person can read as it is: Spanish, short, and not a stack or a query. */
export function isReadableSpanish(message: string): boolean {
  return (
    message.length <= 600 &&
    SPANISH.test(message) &&
    !INTERNAL.test(message)
  );
}

const DEV_MESSAGES = new Map<string, string>(
  Object.values(ErrorCodes).map((entry) => [entry.code, entry.devMessage]),
);

const httpStatusOf = (error: any): number | undefined => {
  const status =
    typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
  return typeof status === 'number' ? status : undefined;
};

const errorCodeOf = (error: any): string | undefined => {
  const code = error?.errorCode ?? error?.getResponse?.()?.error_code;
  return typeof code === 'string' ? code : undefined;
};

const INTERNAL_FAILURE = 'No se pudo completar por un fallo interno.';

/** Leaves out the sentences that ask to try again. */
const withoutRetry = (message: string): string =>
  message
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/\b(re)?int[eé]nt[ae]/i.test(sentence))
    .join(' ');

/**
 * What happened, in Spanish. Internal failures never leak their text, and a
 * failure of the system (5xx) never invites to repeat: a write may already
 * have been applied, a charge included.
 */
export function toolErrorMessage(error: any): string {
  const message = explainError(error);
  return (httpStatusOf(error) ?? 0) >= 500
    ? withoutRetry(message) || INTERNAL_FAILURE
    : message;
}

function explainError(error: any): string {
  const code = errorCodeOf(error);
  const status = httpStatusOf(error);
  const body = error?.getResponse?.() ?? error?.response;
  const raw =
    (typeof body === 'string' ? body : body?.message) ?? error?.message ?? '';
  const message = (Array.isArray(raw) ? raw.join('; ') : String(raw)).trim();
  const translated = code ? TOOL_ERROR_MESSAGES_ES[code] : undefined;
  if (translated && (!message || message === DEV_MESSAGES.get(code!)))
    return translated;
  if (message && isReadableSpanish(message)) return message;
  // A refusal keeps its detail: it names the field, state or rule that was
  // broken, and the general sentence of its code may name another cause.
  const denied = status === 401 || status === 403;
  if (
    code &&
    message &&
    !denied &&
    status !== undefined &&
    status < 500 &&
    !INTERNAL.test(message)
  )
    return status === 404
      ? `No se encontró: ${message.slice(0, 300)}`
      : `El sistema no aceptó los datos: ${message.slice(0, 300)}`;
  if (translated) return translated;
  if (status === 404) return 'No se encontró ese registro.';
  if (denied)
    return 'Tu usuario no tiene permiso para esta acción.';
  if (status !== undefined && status < 500 && message)
    return `El sistema no aceptó los datos: ${message.slice(0, 300)}`;
  return INTERNAL_FAILURE;
}

/** Same reading for a refused HTTP response, without its status or raw body. */
export function httpErrorMessage(status: number, rawBody: string): string {
  let body: any = null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    // Not JSON (a proxy page, plain text): nothing in it is for the person.
  }
  return toolErrorMessage({
    status,
    errorCode: body?.error_code,
    response: body ?? undefined,
  });
}

/** Code and Spanish text of a caught error, for tools that build their own body. */
export function describeToolError(error: unknown): {
  code?: string;
  message: string;
} {
  const code = errorCodeOf(error);
  return { ...(code ? { code } : {}), message: toolErrorMessage(error) };
}

/** Which tool or screen resolves it: the code first, then the area. */
export function toolNextStep(
  code: string | null | undefined,
  domain?: string,
): string | undefined {
  return (
    (code ? TOOL_ERROR_NEXT_STEPS[code] : undefined) ??
    (domain ? DOMAIN_NEXT_STEPS[domain] : undefined)
  );
}

/**
 * Body of a caught error for the `guard` of a domain tool.
 *
 * `error_code` travels only when the service refused the request (4xx). Anything
 * else (5xx, a timeout, an unknown throw) may have written part of the change,
 * so it stays without a code and a write ends as `unknown_effect`: Vex checks
 * the record instead of repeating it.
 */
export function toolFailure(error: unknown, domain?: string): ToolFailure {
  const status = httpStatusOf(error);
  const refused =
    error instanceof HttpException && status !== undefined && status < 500;
  const code = errorCodeOf(error);
  // The person reads a general sentence; the cause stays in the server log.
  if (!refused)
    logger.error(`${domain ?? 'tool'}: ${(error as Error)?.stack ?? String(error)}`);
  // Looking the record up again does not give a permission or a plan.
  const next = !refused
    ? undefined
    : [401, 402, 403].includes(status)
      ? (toolNextStep(code) ?? BLOCKED_NEXT_STEP)
      : toolNextStep(code, domain);
  return {
    error: toolErrorMessage(error),
    ...(refused
      ? {
          error_code:
            code ?? (status === 404 ? 'NOT_FOUND' : 'INVALID_ARGS'),
        }
      : {}),
    ...(next ? { next_step: next } : {}),
  };
}

/**
 * Same body for a write whose service checks everything BEFORE it saves: a
 * refusal then proves nothing was applied, so `not_applied` may say it. Any
 * other failure keeps no code and no such claim, and Vex checks the record.
 */
export function refusedWrite(error: unknown, not_applied: string): ToolFailure {
  const failure = toolFailure(error);
  return failure.error_code
    ? { ...failure, next_step: failure.next_step ?? not_applied }
    : failure;
}

/**
 * Adds the way out to an `{error}` a handler returned without one. A write
 * without a code is left alone: its effect is unknown and "try again" would
 * repeat it.
 */
export function withToolNextStep(
  raw: string,
  tool: { domain: string; requiresConfirmation?: boolean },
): string {
  if (typeof raw !== 'string' || raw.length > 20_000 || !raw.includes('"error"'))
    return raw;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    typeof body.error !== 'string' ||
    typeof body.next_step === 'string' ||
    typeof body.next_action === 'string'
  )
    return raw;
  const code =
    typeof body.error_code === 'string'
      ? body.error_code
      : typeof body.code === 'string'
        ? body.code
        : null;
  // Only the shapes the normalizer already reads as a failure: a record with an
  // `error` column among its fields is a successful read.
  const failure =
    code !== null ||
    Object.keys(body).every((key) =>
      ['error', 'message', 'detail', 'note', 'tool', 'version'].includes(key),
    );
  if (!failure || (tool.requiresConfirmation && !code)) return raw;
  const next = toolNextStep(code, tool.domain);
  return next ? JSON.stringify({ ...body, next_step: next }) : raw;
}
