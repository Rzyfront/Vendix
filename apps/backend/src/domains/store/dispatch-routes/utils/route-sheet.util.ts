import { Prisma } from '@prisma/client';
import { resolveCustomerSnapshotName } from '../../../../common/helpers/customer-display-name.helper';
import {
  CARD_TERMINAL_DUE_ORDER_SELECT,
  CardTerminalDueOrder,
  resolveNoteCardTerminalDue,
  withoutPaymentResponses,
} from './card-terminal-due';
import {
  ArticleExitStopInput,
  ArticleExitSummary,
  aggregateArticleExits,
  derivePendingAmount,
  deriveStopIsPrepaid,
} from './route-stop-calc';

/**
 * What the route sheet says, in one place: the PDF (`pdf-export.service.ts`) and
 * the sheet Vendix Print sends straight to the printer
 * (`print-formats/providers/dispatch-route.provider.ts`) read the same route and
 * show the same amounts per stop.
 */

/**
 * PDF-only include: the include of `RouteFlowService` that additionally pulls the
 * dispatch_note LINES (`dispatch_note_items`) so the PDF can build the
 * consolidated "DETALLE DE SALIDA DE ARTÍCULOS" page (sum of
 * `dispatched_quantity` per product across the route).
 *
 * Kept separate from that one on purpose so the plain
 * `GET /store/dispatch-routes/:id` response is NOT inflated with line items.
 * The lines are nested under the already-scoped `dispatch_routes` query, so no
 * extra model registration in `StorePrismaService` is required.
 */
export const ROUTE_PDF_INCLUDE = {
  vehicle: true,
  driver_user: {
    select: { id: true, first_name: true, last_name: true, document_number: true },
  },
  origin_location: { select: { id: true, name: true, code: true } },
  stops: {
    orderBy: { stop_sequence: 'asc' as const },
    include: {
      dispatch_note: {
        select: {
          id: true,
          dispatch_number: true,
          customer_id: true,
          customer_name: true,
          // Live name fallback for legacy notes whose snapshot is blank.
          customer: {
            select: { legal_name: true, first_name: true, last_name: true },
          },
          grand_total: true,
          status: true,
          sales_order_id: true,
          order_id: true,
          needs_collection: true,
          customer_address: true,
          sales_order: { select: { id: true, order_number: true, status: true } },
          invoice: { select: { payment_date: true } },
          order: {
            select: {
              id: true,
              ...CARD_TERMINAL_DUE_ORDER_SELECT,
              payment_form: true,
              credit_type: true,
              shipping_address_snapshot: true,
              addresses_orders_shipping_address_idToaddresses: {
                select: {
                  address_line1: true,
                  address_line2: true,
                  city: true,
                  state_province: true,
                  country_code: true,
                  postal_code: true,
                },
              },
            },
          },
          // PDF-only: lines feed the consolidated article-exit detail page.
          dispatch_note_items: {
            select: {
              product_id: true,
              product_variant_id: true,
              ordered_quantity: true,
              dispatched_quantity: true,
              product: {
                select: {
                  name: true,
                  sku: true,
                  barcode: true,
                  stock_unit: true,
                },
              },
              product_variant: { select: { sku: true, name: true } },
            },
          },
        },
      },
    },
  },
};

/** Minimal route {@link withDerivedStops} works on. */
export interface RouteWithPayableStops {
  stops: Array<{
    is_prepaid: boolean;
    dispatch_note?: {
      grand_total?: unknown;
      customer_name?: string | null;
      customer?: {
        legal_name?: string | null;
        first_name?: string | null;
        last_name?: string | null;
      } | null;
      needs_collection?: boolean | null;
      invoice?: { payment_date: Date | null } | null;
      order?:
        | ({ remaining_balance: Prisma.Decimal | null } & CardTerminalDueOrder)
        | null;
    } | null;
  }>;
}

/** Each stop with its live payment state instead of the one saved at creation. */
export function withDerivedStops<R extends RouteWithPayableStops>(route: R): R {
  return {
    ...route,
    stops: route.stops.map((stop) => ({
      ...stop,
      is_prepaid: deriveStopIsPrepaid(stop),
      // Live amount still to collect (see `derivePendingAmount`).
      pending_amount: derivePendingAmount(stop),
      // «Por cobrar con datáfono»: informative, never collected on the route.
      card_due_amount: resolveNoteCardTerminalDue(stop.dispatch_note),
      dispatch_note: stop.dispatch_note
        ? {
            ...stop.dispatch_note,
            order: withoutPaymentResponses(stop.dispatch_note.order),
            customer_name: resolveCustomerSnapshotName(
              stop.dispatch_note.customer_name,
              stop.dispatch_note.customer,
            ),
          }
        : stop.dispatch_note,
    })),
  };
}

const COP = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  minimumFractionDigits: 0,
});

const money = (value: unknown): string => COP.format(Number(value || 0));

/**
 * Delivery address in one line. Tolerant of the `addresses` column names
 * (address_line1, state_province), of legacy DTO names (address_line_1, state)
 * and of plain text; '' when there is nothing usable.
 */
export function formatRouteAddress(address: unknown): string {
  if (typeof address === 'string') return address.trim();
  if (!address || typeof address !== 'object') return '';
  const a = address as Record<string, unknown>;
  return [
    a.address_line1 ?? a.address_line_1 ?? a.line1 ?? a.address,
    a.address_line2 ?? a.address_line_2,
    a.city,
    a.state_province ?? a.state,
  ]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(', ');
}

interface AddressedNote {
  customer_address?: unknown;
  order?: {
    shipping_address_snapshot?: unknown;
    addresses_orders_shipping_address_idToaddresses?: unknown;
  } | null;
}

/** Address of the remisión; without one, the order's. */
export const noteDeliveryAddress = (note: AddressedNote | null | undefined): string =>
  formatRouteAddress(
    note?.customer_address ??
      note?.order?.shipping_address_snapshot ??
      note?.order?.addresses_orders_shipping_address_idToaddresses,
  );

export interface RouteSheetStopInput {
  stop_sequence: number;
  status: string;
  result?: string | null;
  is_prepaid: boolean;
  card_due_amount?: number;
  collected_amount?: unknown;
  undelivered_amount?: unknown;
  dispatch_note?:
    | ({
        dispatch_number: string;
        customer_name?: string | null;
        grand_total?: unknown;
      } & AddressedNote)
    | null;
}

/** One row of «Paradas», ready to print. */
export interface RouteSheetStop {
  sequence: string;
  dispatch_number: string;
  customer: string;
  address: string;
  /** Total of the remisión, paid or not. */
  value: string;
  /** Under the value: «Pagada», «Parcial · no entr. $…» or nothing. */
  value_note: string;
  /** «Entrega» box: checked only on a closed route. */
  delivered: boolean;
  /** «Recaudo» box; `null` = N/A, the order is already paid. */
  collected: boolean | null;
  /** «Recaudado»; `null` = blank line to fill in by hand. */
  collected_value: string | null;
  /** «Por cobrar con datáfono», when it applies. */
  card_due: string | null;
}

const isOut = (stop: { status: string; result?: string | null }, state: string) =>
  stop.result === state || stop.status === state;

/** A route shows its real state only once closed; before, it is a form to fill in. */
export const isClosedRoute = (route: { status: string }): boolean => route.status === 'closed';

export function routeSheetStop(stop: RouteSheetStopInput, is_closed: boolean): RouteSheetStop {
  const note = stop.dispatch_note;
  const is_released = isOut(stop, 'released');
  const is_rejected = isOut(stop, 'rejected');
  const stays_on_route = !is_released && !is_rejected;
  // Datáfono not charged yet: never «Pagada».
  const card_due = Number(stop.card_due_amount || 0);
  const delivered = stop.result === 'delivered' || stop.result === 'partial';
  const partial = isOut(stop, 'partial')
    ? Number(stop.undelivered_amount || 0) > 0
      ? `Parcial · no entr. ${money(stop.undelivered_amount)}`
      : 'Parcial'
    : null;
  return {
    sequence: String(stop.stop_sequence),
    dispatch_number: note?.dispatch_number || '—',
    customer: is_released ? '(Liberada)' : is_rejected ? '(Rechazada)' : note?.customer_name || '—',
    // Nothing to deliver on a released or rejected stop.
    address: stays_on_route ? noteDeliveryAddress(note) : '',
    value: note ? money(note.grand_total) : '—',
    value_note: [stop.is_prepaid && note && !card_due ? 'Pagada' : null, partial]
      .filter(Boolean)
      .join(' · '),
    delivered: is_closed && delivered,
    collected: stop.is_prepaid
      ? null
      : is_closed && (delivered || Number(stop.collected_amount || 0) > 0),
    collected_value: stop.is_prepaid ? '—' : is_closed ? money(stop.collected_amount) : null,
    card_due: card_due > 0 && stays_on_route ? money(card_due) : null,
  };
}

export interface RouteSheetTotalsInput {
  total_to_collect?: unknown;
  total_collected?: unknown;
  total_prepaid?: unknown;
  total_changes?: unknown;
  total_withholdings?: unknown;
  total_credit?: unknown;
  declared_cash?: unknown;
  cash_variance?: unknown;
  stops: readonly RouteSheetStopInput[];
}

/** «Resumen de Recaudo»: label and amount of each line. */
export function routeSheetSummary(route: RouteSheetTotalsInput): Array<[string, string]> {
  // The persisted `total_prepaid` counts datáfono orders still unpaid (their
  // balance is 0): on paper they go in their own line, not as prepaid.
  const card_due_stops = route.stops.filter(
    (s) => s.is_prepaid && Number(s.card_due_amount || 0) > 0,
  );
  const unpaid_by_card = card_due_stops.reduce(
    (sum, s) => sum + Number(s.dispatch_note?.grand_total || 0),
    0,
  );
  const card_due_total = card_due_stops
    .filter((s) => !isOut(s, 'released') && !isOut(s, 'rejected'))
    .reduce((sum, s) => sum + Number(s.card_due_amount || 0), 0);

  const lines: Array<[string, string]> = [
    ['Total a recaudar:', money(route.total_to_collect)],
  ];
  if (card_due_total > 0) lines.push(['Por cobrar con datáfono:', money(card_due_total)]);
  lines.push(
    ['Total prepagado:', money(Math.max(Number(route.total_prepaid || 0) - unpaid_by_card, 0))],
    ['Total recaudado:', money(route.total_collected)],
    ['Total cambios/devoluciones:', money(route.total_changes)],
    ['Total retenciones:', money(route.total_withholdings)],
    ['Total a crédito:', money(route.total_credit)],
  );
  if (route.declared_cash != null) lines.push(['Efectivo declarado:', money(route.declared_cash)]);
  if (route.cash_variance != null) {
    const variance = Number(route.cash_variance);
    const verdict = variance === 0 ? ' (CUADRA)' : variance > 0 ? ' (SOBRA)' : ' (FALTA)';
    lines.push(['Diferencia de caja:', money(variance) + verdict]);
  }
  return lines;
}

interface RouteAssistant {
  user_id?: number | null;
  external_name?: string | null;
  external_id_number?: string | null;
  role?: string | null;
}

/** Helpers of the driver, one line each. */
export const routeAssistantLines = (assistants: unknown): string[] =>
  (Array.isArray(assistants) ? (assistants as RouteAssistant[]) : []).map((a) =>
    a.user_id
      ? `Auxiliar #${a.user_id}${a.role ? ` (${a.role})` : ''}`
      : `Auxiliar externo: ${a.external_name || '—'}${a.external_id_number ? ` (CC ${a.external_id_number})` : ''}${a.role ? ` - ${a.role}` : ''}`,
  );

const STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En ruta',
  closed: 'Cerrada',
  voided: 'Anulada',
};

export interface RouteSheetInput extends RouteSheetTotalsInput {
  status: string;
  route_code?: string | null;
  dispatch_started_at?: Date | null;
  closed_at?: Date | null;
  notes?: string | null;
  vehicle?: {
    plate: string;
    brand?: string | null;
    model_name?: string | null;
  } | null;
  driver_user?: {
    first_name?: string | null;
    last_name?: string | null;
    document_number?: string | null;
  } | null;
  external_driver_name?: string | null;
  external_driver_id_number?: string | null;
  external_carrier?: { name?: string | null } | null;
  origin_location?: { name: string; code?: string | null } | null;
  assistants?: unknown;
  stops: ReadonlyArray<RouteSheetStopInput & ArticleExitStopInput>;
}

/** The whole route sheet, for the layout composer of the print formats. */
export interface RouteSheet {
  is_closed: boolean;
  details: Array<[string, string]>;
  /** Instants: written in the store's time zone by whoever draws the sheet. */
  dispatched_at: Date | null;
  closed_at: Date | null;
  assistants: string[];
  stops: RouteSheetStop[];
  summary: Array<[string, string]>;
  /** Only on a closed route: they carry the reason of the difference. */
  closing_notes: string;
  origin: string;
  articles: ArticleExitSummary;
}

export function buildRouteSheet(route: RouteSheetInput): RouteSheet {
  const is_closed = isClosedRoute(route);
  const { vehicle, driver_user, origin_location } = route;
  const with_document = (name: string, document?: string | null) =>
    name + (document ? ` (CC ${document})` : '');
  const own_driver = [driver_user?.first_name, driver_user?.last_name].filter(Boolean).join(' ');
  const driver: [string, string] = own_driver
    ? ['Conductor', with_document(own_driver, driver_user?.document_number)]
    : route.external_driver_name
      ? [
          'Conductor externo',
          with_document(route.external_driver_name, route.external_driver_id_number),
        ]
      : ['Conductor', '—'];
  const origin = origin_location
    ? [origin_location.code, origin_location.name].filter(Boolean).join(' - ')
    : '';
  const vehicle_label = vehicle
    ? [vehicle.plate, vehicle.brand, vehicle.model_name].filter(Boolean).join(' ')
    : '—';
  const details: Array<[string, string]> = [
    ['Ruta', route.route_code ?? ''],
    ['Estado', STATUS_LABELS[route.status] ?? route.status],
    ['Vehículo', vehicle_label],
    ['Origen', origin],
    driver,
    ['Transportista', route.external_carrier?.name ?? ''],
  ];
  return {
    is_closed,
    details: details.filter(([, value]) => value.trim() !== ''),
    dispatched_at: route.dispatch_started_at ?? null,
    closed_at: route.closed_at ?? null,
    assistants: routeAssistantLines(route.assistants),
    stops: route.stops.map((stop) => routeSheetStop(stop, is_closed)),
    summary: routeSheetSummary(route),
    closing_notes: is_closed ? (route.notes?.trim() ?? '') : '',
    origin,
    articles: aggregateArticleExits(route.stops),
  };
}
