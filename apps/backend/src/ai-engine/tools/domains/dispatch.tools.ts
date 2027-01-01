import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  dispatch_note_status_enum,
  dispatch_route_status_enum,
  vehicle_type_enum,
} from '@prisma/client';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { computeCashCollected } from '../../../domains/store/analytics/analytics-metrics.contract';
import { readBack } from './read-back';
import { confirmGone, stillExists } from './read-back-existence';
import { DispatchRoutesService } from '../../../domains/store/dispatch-routes/dispatch-routes.service';
import { RouteFlowService } from '../../../domains/store/dispatch-routes/route-flow/route-flow.service';
import { DispatchNotesService } from '../../../domains/store/dispatch-notes/dispatch-notes.service';
import type { DispatchTicketQueueService } from '../../../domains/store/vendix-print/services/dispatch-ticket-queue.service';
import { unprintedTicketsNotice } from '../../../domains/store/vendix-print/utils/unprinted-tickets.util';
import { VehiclesService } from '../../../domains/store/dispatch-routes/vehicles.service';
import { DispatchRouteQueryDto } from '../../../domains/store/dispatch-routes/dto/dispatch-route-query.dto';
import { SettleStopDto } from '../../../domains/store/dispatch-routes/dto/settle-stop.dto';
import {
  STOP_PAYMENT_METHODS,
  type StopPaymentMethod,
} from '../../../domains/store/dispatch-routes/utils/stop-payment-breakdown';
import { ReleaseStopDto } from '../../../domains/store/dispatch-routes/dto/release-stop.dto';
import { CloseDispatchRouteDto } from '../../../domains/store/dispatch-routes/dto/close-dispatch-route.dto';
import { VoidDispatchRouteDto } from '../../../domains/store/dispatch-routes/dto/void-dispatch-route.dto';
import { CreateFromOrderDto } from '../../../domains/store/dispatch-notes/dto/create-from-order.dto';
import { CreateFromOrdersBatchDto } from '../../../domains/store/dispatch-notes/dto/create-from-orders-batch.dto';
import { UpdateDispatchNoteDto } from '../../../domains/store/dispatch-notes/dto/update-dispatch-note.dto';
import { CreateDispatchRouteDto } from '../../../domains/store/dispatch-routes/dto/create-dispatch-route.dto';
import { UpdateDispatchRouteDto } from '../../../domains/store/dispatch-routes/dto/update-dispatch-route.dto';
import { AddStopsDto } from '../../../domains/store/dispatch-routes/dto/add-stops.dto';
import { CreateVehicleDto } from '../../../domains/store/dispatch-routes/dto/create-vehicle.dto';
import { UpdateVehicleDto } from '../../../domains/store/dispatch-routes/dto/update-vehicle.dto';
import { describeToolError, toolNextStep } from '../tool-error-guide';
import { pageInfo, pageRows } from '../tool-page';

export interface DispatchToolDeps {
  dispatchRoutesService: DispatchRoutesService;
  routeFlowService: RouteFlowService;
  dispatchNotesService: DispatchNotesService;
  vehiclesService: VehiclesService;
  /** Ninguna pantalla imprime lo que confirma el asistente: lo encola el servidor. */
  dispatchTickets: DispatchTicketQueueService;
}

const ROUTE_STATUSES = Object.values(dispatch_route_status_enum);
// Parada binaria: terminal = entregada, rechazada o liberada. `partial` solo
// existe como lectura histórica; ninguna liquidación puede producirlo.
const TERMINAL_STOP_STATUSES = ['delivered', 'rejected', 'released'];
const SETTLE_RESULTS = ['delivered', 'rejected'];
/** Los medios de «Liquidar parada», con el nombre que ve la persona. */
const STOP_METHOD_LABELS: Record<StopPaymentMethod, string> = {
  cash: 'Efectivo',
  transfer: 'Transferencia',
  card: 'Tarjeta',
};
const STOP_METHOD_MISSING =
  'Falta el medio de pago: pregúntale a la persona si el cliente pagó en efectivo (cash), por transferencia (transfer) o con tarjeta (card). No lo supongas.';

/** Dinero recibido en una entrega: exige uno de los tres medios. */
function stopMethod(args: Record<string, unknown>): {
  label?: string;
  missing: boolean;
} {
  const money =
    Number(args.collected_amount || 0) + Number(args.anticipo_amount || 0);
  if (args.result !== 'delivered' || !(money > 0)) return { missing: false };
  const method = STOP_PAYMENT_METHODS.find((m) => m === args.payment_method);
  return method
    ? { label: STOP_METHOD_LABELS[method], missing: false }
    : { missing: true };
}

const TRANSITION_ACTIONS = [
  'dispatch',
  'start',
  'settle',
  'release',
  'close',
  'void',
];
const NOTE_ACTIONS = [
  'create_from_order',
  'create_from_orders_batch',
  'update',
  'remove',
];
const ROUTE_ACTIONS = ['create', 'update', 'add-stops', 'remove'];
const VEHICLE_ACTIONS = ['create', 'update', 'remove'];
const NOTE_STATUSES = Object.values(dispatch_note_status_enum);
const MAX_DETAIL_ROWS = 50;
const VEHICLE_TYPES = Object.values(vehicle_type_enum);

function toolError(
  message: string,
  nextStep?: string,
  code?: string,
): string {
  return JSON.stringify({
    error: message,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(code ? { code } : {}),
  });
}

function previewError(
  target: string,
  message: string,
  domain = 'dispatch',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function compactRoute(r: any) {
  const driver = r.is_primary_driver_external
    ? (r.external_driver_name ?? null)
    : [r.driver_user?.first_name, r.driver_user?.last_name]
        .filter(Boolean)
        .join(' ') || null;
  return {
    route_id: r.id,
    route_number: r.route_number,
    route_code: r.route_code ?? null,
    status: r.status,
    planned_date: r.planned_date ?? null,
    driver,
    vehicle_plate: r.vehicle?.plate ?? null,
    stops_count:
      r._count?.stops ?? (Array.isArray(r.stops) ? r.stops.length : undefined),
    total_to_collect: toNumberOrNull(r.total_to_collect),
    total_collected: toNumberOrNull(r.total_collected),
    total_prepaid: toNumberOrNull(r.total_prepaid),
    cash_variance: toNumberOrNull(r.cash_variance),
  };
}

function compactStop(s: any) {
  const note = s.dispatch_note ?? null;
  return {
    stop_id: s.id,
    stop_sequence: s.stop_sequence,
    status: s.status,
    result: s.result ?? null,
    is_extra_route: s.is_extra_route ?? false,
    is_prepaid: s.is_prepaid ?? false,
    dispatch_note_id: s.dispatch_note_id,
    dispatch_number: note?.dispatch_number ?? null,
    customer: note?.customer_name ?? note?.customer ?? null,
    grand_total: toNumberOrNull(note?.grand_total),
    collected_amount: toNumberOrNull(s.collected_amount),
    anticipo_amount: toNumberOrNull(s.anticipo_amount),
    change_amount: toNumberOrNull(s.change_amount),
    withholding_amount: toNumberOrNull(s.withholding_amount),
    payment_method: s.payment_method ?? null,
    settled_at: s.settled_at ?? null,
    released_at: s.released_at ?? null,
  };
}

function compactNote(n: any) {
  return {
    dispatch_note_id: n.id,
    dispatch_number: n.dispatch_number,
    status: n.status,
    direction: n.direction ?? null,
    subtype: n.subtype ?? null,
    customer: n.customer_name ?? null,
    grand_total: toNumberOrNull(n.grand_total),
    order_id: n.order_id ?? n.sales_order_id ?? null,
    emission_date: n.emission_date ?? null,
    agreed_delivery_date: n.agreed_delivery_date ?? null,
    items_count: Array.isArray(n.dispatch_note_items)
      ? n.dispatch_note_items.length
      : undefined,
  };
}

/**
 * D-1..D-7 — Dispatch (paso 8 P0 D-1/D-3/D-5 + paso 13 D-2/D-4/D-6/D-7).
 *
 * La ruta es un AGREGADO que orquesta: los writes delegan en
 * `RouteFlowService` / `DispatchNotesService`, que emiten
 * `payment.received` / `refund.completed` / `cash_register.movement` — la tool
 * jamás duplica contabilidad, caja ni cartera.
 *
 * Cadenas de validación: D-3 exige D-1 (estado ruta/paradas) previo; D-5 lee
 * la remisión (`findOne`) en preview y re-verifica borrador en el handler.
 * Parada binaria: pago TOTAL o `rejected`; `result=partial` se rechaza en el
 * borde con DISPATCH_ROUTE_PARTIAL_DISABLED, sin llegar al servicio.
 */
export function createDispatchTools(deps: DispatchToolDeps): RegisteredTool[] {
  const {
    dispatchRoutesService,
    routeFlowService,
    dispatchNotesService,
    vehiclesService,
    dispatchTickets,
  } = deps;

  async function loadRouteOrPreviewError(
    routeId: number,
  ): Promise<{ ok: true; route: any } | { ok: false; preview: ToolPreview }> {
    try {
      const route = await dispatchRoutesService.findOne(routeId);
      return { ok: true, route };
    } catch (error) {
      const info = describeToolError(error);
      return {
        ok: false,
        preview: previewError(
          `Planilla #${routeId}`,
          info.message ||
            `La planilla ${routeId} no existe en esta tienda.`,
        ),
      };
    }
  }

  function findStop(route: any, stopId: number): any | null {
    return (
      (route.stops ?? []).find((s: any) => Number(s.id) === stopId) ?? null
    );
  }

  function nonTerminalStops(route: any): any[] {
    return (route.stops ?? []).filter(
      (s: any) => !TERMINAL_STOP_STATUSES.includes(String(s.status)),
    );
  }

  /** La planilla leída de nuevo tras una transición: lo que quedó de verdad. */
  function routeNow(routeId: number, stopId?: number) {
    return readBack(
      () => dispatchRoutesService.findOne(routeId),
      (fresh: any) => {
        const stop = stopId === undefined ? null : findStop(fresh, stopId);
        return {
          planilla: compactRoute(fresh),
          ...(fresh.notes ? { notas: fresh.notes } : {}),
          ...(stop ? { parada: compactStop(stop) } : {}),
          paradas_sin_liquidar: nonTerminalStops(fresh).length,
        };
      },
      `list_dispatch_routes con route_id ${routeId}`,
    );
  }

  function noteNow(noteId: number) {
    return readBack(
      () => dispatchNotesService.findOne(noteId),
      (fresh: any) => ({
        ...compactNote(fresh),
        notas: fresh.notes ?? null,
        notas_internas: fresh.internal_notes ?? null,
        dispatch_location_id: fresh.dispatch_location_id ?? null,
      }),
      `list_dispatch_notes`,
    );
  }

  function vehicleNow(vehicleId: number) {
    return readBack(
      () => vehiclesService.findOne(vehicleId),
      (fresh: any) => ({
        vehicle_id: fresh.id,
        placa: fresh.plate,
        tipo: fresh.type,
        marca: fresh.brand ?? null,
        modelo: fresh.model_name ?? null,
        capacidad_kg: toNumberOrNull(fresh.capacity_kg),
        capacidad_unidades: toNumberOrNull(fresh.capacity_units),
        conductor_id: fresh.primary_driver_id ?? null,
        activo: fresh.is_active,
        notas: fresh.notes ?? null,
      }),
      'list_dispatch_routes',
    );
  }

  /**
   * La caja contra la que se asienta el recaudo al cerrar. Si la tienda la
   * exige, el servicio rechaza el cierre sin ella: se pide antes de aprobar.
   */
  async function resolveCloseSession(
    routeId: number,
    raw: unknown,
  ): Promise<
    { ok: true; session: { id: number; name: string } | null } | { ok: false; message: string }
  > {
    const { cash_required, sessions } =
      await routeFlowService.getCloseOptions(routeId);
    const named = sessions.map((s) => ({
      id: Number(s.id),
      name: s.register_name ?? `Caja #${s.register_id}`,
    }));
    const options = named.length
      ? `Cajas abiertas de quien liquida: ${named.map((s) => `${s.name} (cash_register_session_id ${s.id})`).join(', ')}.`
      : 'Quien liquida no tiene ninguna caja abierta: ábrela primero con open_cash_session.';
    if (raw === undefined || raw === null) {
      return cash_required
        ? {
            ok: false,
            message: `Esta tienda exige elegir la caja que recibe el recaudo. ${options}`,
          }
        : { ok: true, session: null };
    }
    const session = named.find((s) => s.id === Number(raw));
    return session
      ? { ok: true, session }
      : {
          ok: false,
          message: `La caja elegida no está abierta a nombre de quien liquida. ${options}`,
        };
  }

  return [
    // ─── D-1: list_dispatch_routes (READ) ────────────────────────────────
    {
      name: 'list_dispatch_routes',
      version: '1',
      domain: 'dispatch',
      readOnly: true,
      description:
        'Lista las planillas de reparto o muestra el detalle de una (paradas, cobros y cuadre) si pasas route_id. Úsala para «¿qué rutas hay hoy?» o «¿cómo va la planilla 12?», y siempre antes de transition_route_stop o manage_dispatch_route. No la uses para remisiones sueltas (list_dispatch_notes) ni para ver el mapa (get_route_map). No tiene requisitos. Devuelve hasta 10 planillas por página (máximo 50) con total y si hay más; el detalle trae todas las paradas y dice cuántas quedan sin liquidar. Con include_stats agrega el conteo por estado y con include_monitor el recaudo, flete y margen por ruta.',
      parameters: {
        type: 'object',
        properties: {
          route_id: {
            type: 'number',
            description:
              'Devuelve el detalle de UNA planilla: paradas con su remisión, montos cobrados y conciliación. Úsalo antes de proponer dispatch/start/settle/release/close/void.',
          },
          status: {
            type: 'string',
            enum: ROUTE_STATUSES,
            description:
              'Filtra el listado por estado (draft, dispatched, in_transit, closed, voided).',
          },
          search: {
            type: 'string',
            description:
              'Texto libre: número de planilla, código de ruta o conductor externo.',
          },
          vehicle_id: { type: 'number', description: 'Filtra por vehículo.' },
          driver_user_id: {
            type: 'number',
            description: 'Filtra por conductor interno.',
          },
          date_from: {
            type: 'string',
            description:
              'Fecha planeada desde (YYYY-MM-DD). Requiere date_to.',
          },
          date_to: {
            type: 'string',
            description: 'Fecha planeada hasta (YYYY-MM-DD).',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description:
              'Filas por página (por defecto 10, máximo 50). En el detalle, paradas a mostrar (por defecto todas, máximo 500 si lo envías).',
          },
          offset: {
            type: 'number',
            description:
              'Solo en el detalle: desde qué parada seguir (por defecto 0).',
          },
          include_stats: {
            type: 'boolean',
            description:
              'Agrega el conteo de planillas por estado y los totales agregados (por defecto false).',
          },
          include_monitor: {
            type: 'boolean',
            description:
              'Agrega el monitor económico por ruta: recaudo, ingreso de flete, costo de transporte y margen (por defecto false).',
          },
        },
      },
      requiredPermissions: ['store:dispatch_routes:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'No sé en qué tienda estás: abre la tienda en el panel y pide de nuevo las planillas.',
          });
        }

        if (
          args.status !== undefined &&
          !ROUTE_STATUSES.includes(args.status)
        ) {
          return JSON.stringify({
            error: `status "${args.status}" inválido. Valores válidos: ${ROUTE_STATUSES.join(', ')}.`,
            next_step: 'Repite list_dispatch_routes con uno de esos estados.',
          });
        }

        try {
          const routeId = toPositiveInt(args.route_id);
          if (args.route_id !== undefined && !routeId) {
            return JSON.stringify({
              error: 'route_id debe ser un número entero mayor a cero.',
              next_step: 'Búscalo con list_dispatch_routes sin route_id.',
            });
          }

          // Detalle: la cadena de validación de D-3.
          if (routeId) {
            const route = await dispatchRoutesService.findOne(routeId);
            const stops = (route.stops ?? []).map(compactStop);
            const pendientes = stops.filter(
              (s: any) => !TERMINAL_STOP_STATUSES.includes(String(s.status)),
            ).length;
            const { rows: shownStops, page: stopsPage } = pageRows(
              stops,
              args,
              // Every stop by default: the server check of a route needs the
              // whole read, and one stop per page would never certify it.
              stops.length,
              500,
            );
            return JSON.stringify({
              ...stopsPage,
              planilla: {
                ...compactRoute(route),
                dispatch_started_at: route.dispatch_started_at ?? null,
                closed_at: route.closed_at ?? null,
                declared_cash: toNumberOrNull(route.declared_cash),
                paradas: shownStops,
                paradas_sin_liquidar: pendientes,
                conciliacion: route.reconciliation ?? null,
              },
            });
          }

          const query: DispatchRouteQueryDto = {
            page: Math.max(Number(args.page) || 1, 1),
            limit: Math.min(Math.max(Number(args.limit) || 10, 1), 50),
            ...(args.status ? { status: args.status } : {}),
            ...(args.search ? { search: String(args.search) } : {}),
            ...(args.vehicle_id
              ? { vehicle_id: Number(args.vehicle_id) }
              : {}),
            ...(args.driver_user_id
              ? { driver_user_id: Number(args.driver_user_id) }
              : {}),
            ...(args.date_from ? { date_from: String(args.date_from) } : {}),
            ...(args.date_to ? { date_to: String(args.date_to) } : {}),
          };
          const [result, stats, monitor] = await Promise.all([
            dispatchRoutesService.findAll(query),
            args.include_stats
              ? dispatchRoutesService.getStats()
              : Promise.resolve(null),
            args.include_monitor
              ? dispatchRoutesService.getMonitor({
                  page: query.page,
                  limit: query.limit,
                })
              : Promise.resolve(null),
          ]);
          const rows = (result.data ?? []).map(compactRoute);

          const total = result.pagination?.total ?? rows.length;
          return JSON.stringify({
            resumen: `${rows.length} planilla(s) de ${total} en total`,
            ...pageInfo({
              shown: rows.length,
              total,
              offset: (query.page! - 1) * query.limit!,
              next: `page=${query.page! + 1}`,
            }),
            pagina: result.pagination?.page ?? 1,
            paginas: result.pagination?.totalPages ?? 1,
            planillas: rows,
            ...(stats ? { stats } : {}),
            ...(monitor
              ? {
                  monitor: {
                    filas: monitor.data ?? [],
                    paginacion: monitor.pagination ?? null,
                  },
                }
              : {}),
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo leer las planillas: ${info.message}`,
            next_step:
              'Verifica el route_id con list_dispatch_routes sin filtros: la planilla puede no existir en esta tienda.',
          });
        }
      },
    },

    // ─── D-2: manage_dispatch_route (WRITE, exige D-1) ───────────────
    {
      name: 'manage_dispatch_route',
      version: '1',
      domain: 'dispatch',
      description:
        'Arma y edita planillas de reparto en borrador: create (ruta con conductor y paradas), update (cabecera), add-stops (agrega remisiones como paradas) y remove (elimina el borrador). Úsala para «arma la ruta de mañana con estas remisiones». No la uses para despachar, liquidar o cerrar (transition_route_stop) ni para crear las remisiones (manage_dispatch_notes). Requiere permisos de crear, editar y eliminar planillas, una planilla en borrador para editar y, en create, un conductor interno (driver_user_id): con conductor externo créala desde la pantalla de planillas. Lee antes con list_dispatch_routes; las remisiones salen de list_dispatch_notes. Devuelve el resumen y el route_id. Ejemplo: action="create", planned_date="2026-12-28", driver_user_id=12, stops=[{"dispatch_note_id":101}].',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ROUTE_ACTIONS,
            description: 'create, update, add-stops o remove.',
          },
          route_id: {
            type: 'number',
            description:
              'ID de la planilla (requerido en update, add-stops y remove; resuélvelo con list_dispatch_routes).',
          },
          route_code: {
            type: 'string',
            description: 'Código externo de la ruta (ej. "RI02").',
          },
          planned_date: {
            type: 'string',
            description: 'Fecha planeada de despacho (YYYY-MM-DD).',
          },
          vehicle_id: { type: 'number', description: 'Vehículo asignado (sale de list_vehicles).' },
          driver_user_id: {
            type: 'number',
            description: 'Conductor interno (usuario de la tienda).',
          },
          external_driver_name: {
            type: 'string',
            description: 'Nombre del conductor externo.',
          },
          external_driver_id_number: {
            type: 'string',
            description: 'Documento del conductor externo.',
          },
          stops: {
            type: 'array',
            description:
              'Paradas: dispatch_note_id + stop_sequence (+ is_extra_route). En create arma la planilla; en add-stops agrega remisiones.',
            items: {
              type: 'object',
              properties: {
                dispatch_note_id: { type: 'number' },
                stop_sequence: { type: 'number' },
                is_extra_route: { type: 'boolean' },
              },
              required: ['dispatch_note_id'],
            },
          },
          notes: { type: 'string', description: 'Notas (update).' },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:dispatch_routes:create',
        'store:dispatch_routes:update',
        'store:dispatch_routes:delete',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!ROUTE_ACTIONS.includes(action)) {
          return previewError(
            'Planilla',
            `action "${action}" inválida. Usa ${ROUTE_ACTIONS.join(', ')}.`,
          );
        }
        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Planilla',
            'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          );
        }

        try {
          if (action === 'create') {
            const stops = Array.isArray(args.stops) ? args.stops : [];
            return {
              status: 'ok',
              target: `Nueva planilla${args.route_code ? ` (${args.route_code})` : ''} — ${stops.length} parada(s)`,
              changes: [
                ...(args.planned_date
                  ? [
                      {
                        field: 'planned_date',
                        label: 'Fecha planeada',
                        from: null,
                        to: String(args.planned_date),
                      },
                    ]
                  : []),
                ...(stops.length
                  ? [
                      {
                        field: 'stops',
                        label: 'Paradas',
                        from: null,
                        to: stops
                          .map(
                            (stop: any) =>
                              `remisión #${stop?.dispatch_note_id ?? '?'}`,
                          )
                          .join('; '),
                      },
                    ]
                  : []),
              ],
              message:
                'Crea la planilla en borrador: después se despacha con transition_route_stop(dispatch).',
              domain: 'dispatch',
            };
          }

          const routeId = toPositiveInt(args.route_id);
          if (!routeId) {
            return previewError(
              'Planilla',
              `${action} exige route_id. Lee la planilla con list_dispatch_routes primero.`,
            );
          }
          const loaded = await loadRouteOrPreviewError(routeId);
          if (!loaded.ok) return loaded.preview;
          const route = loaded.route;
          const label = `Planilla ${(route as any)?.route_number ?? `#${routeId}`}`;
          if (String((route as any)?.status) !== 'draft') {
            return previewError(
              label,
              `Solo un borrador se edita (está en ${(route as any)?.status}). Despachada en adelante, la planilla se opera con transition_route_stop.`,
            );
          }

          if (action === 'remove') {
            return {
              status: 'warning',
              target: `Eliminación — ${label}`,
              changes: [
                {
                  field: 'route',
                  label: 'Planilla',
                  from: (route as any)?.route_number ?? `#${routeId}`,
                  to: 'eliminada',
                },
              ],
              message: 'Eliminar es irreversible.',
              domain: 'dispatch',
            };
          }
          if (action === 'add-stops') {
            const stops = Array.isArray(args.stops) ? args.stops : [];
            if (!stops.length) {
              return previewError(
                label,
                'add-stops exige al menos 1 parada en stops (dispatch_note_id). Búscalas con list_dispatch_notes.',
              );
            }
            return {
              status: 'ok',
              target: `Agregar ${stops.length} parada(s) — ${label}`,
              changes: [
                {
                  field: 'stops',
                  label: 'Paradas nuevas',
                  from: `${((route as any)?.stops ?? []).length} actual(es)`,
                  to: stops
                    .map(
                      (stop: any) =>
                        `remisión #${stop?.dispatch_note_id ?? '?'}`,
                    )
                    .join('; '),
                },
              ],
              domain: 'dispatch',
            };
          }
          const fields = [
            'route_code',
            'planned_date',
            'vehicle_id',
            'driver_user_id',
            'external_driver_name',
            'notes',
          ].filter((field) => args[field] !== undefined);
          if (!fields.length) {
            return previewError(
              label,
              'update exige al menos un campo de cabecera (fecha, código, vehículo, conductor o notas): pregunta a la persona qué cambiar.',
            );
          }
          return {
            status: 'ok',
            target: `Edición — ${label}`,
            changes: fields.map((field) => ({
              field,
              label: field,
              from: (route as any)?.[field] ?? null,
              to: args[field],
            })),
            domain: 'dispatch',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Planilla', info.message);
        }
      },
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return toolError(
            'No sé en qué tienda estás: abre la tienda en el panel y pide de nuevo las planillas.',
          );
        }
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            const checked = toValidatedDto(CreateDispatchRouteDto, {
              ...(args.route_code
                ? { route_code: String(args.route_code) }
                : {}),
              ...(args.planned_date
                ? { planned_date: String(args.planned_date) }
                : {}),
              ...(args.vehicle_id !== undefined
                ? { vehicle_id: Number(args.vehicle_id) }
                : {}),
              ...(args.driver_user_id !== undefined
                ? { driver_user_id: Number(args.driver_user_id) }
                : {}),
              ...(args.external_driver_name
                ? {
                    external_driver_name: String(args.external_driver_name),
                  }
                : {}),
              ...(args.external_driver_id_number
                ? {
                    external_driver_id_number: String(
                      args.external_driver_id_number,
                    ),
                  }
                : {}),
              ...(Array.isArray(args.stops)
                ? {
                    stops: args.stops.map((stop: any, index: number) => ({
                      dispatch_note_id: Number(stop.dispatch_note_id),
                      stop_sequence:
                        stop.stop_sequence !== undefined
                          ? Number(stop.stop_sequence)
                          : index + 1,
                      ...(stop.is_extra_route !== undefined
                        ? { is_extra_route: Boolean(stop.is_extra_route) }
                        : {}),
                    })),
                  }
                : {}),
            });
            if (!checked.ok) {
              return toolError(
                checked.message,
                'Corrige esos datos y vuelve a proponer con manage_dispatch_route.',
              );
            }
            const created = await dispatchRoutesService.create(checked.dto);
            const tickets = await dispatchTickets.printConfirmed(
              created.confirmed_dispatch_notes,
            );
            return JSON.stringify({
              resumen: `Planilla ${(created as any)?.route_number ?? `#${(created as any)?.id}`} creada en borrador con ${((created as any)?.stops ?? []).length} parada(s). Despáchala con transition_route_stop(dispatch).`,
              route_id: (created as any)?.id,
              ...unprintedTicketsNotice(tickets),
              ...(await routeNow(Number((created as any)?.id))),
            });
          }

          const routeId = toPositiveInt(args.route_id);
          if (!routeId) {
            return toolError(
              `${action} exige route_id.`,
              'Lee la planilla con list_dispatch_routes y pasa su route_id.',
            );
          }
          // Re-verificación: la ruta pudo despacharse tras el preview.
          const route = await dispatchRoutesService.findOne(routeId);
          const label = `Planilla ${(route as any)?.route_number ?? `#${routeId}`}`;
          if (String((route as any)?.status) !== 'draft') {
            return toolError(
              `${label} avanzó a ${(route as any)?.status} después de la confirmación: no la toqué.`,
              'Una planilla despachada se opera con transition_route_stop.',
            );
          }

          if (action === 'remove') {
            await dispatchRoutesService.remove(routeId);
            return JSON.stringify({
              resumen: `${label}: planilla eliminada.`,
              route_id: routeId,
              ...confirmGone(await readBack(
                () => stillExists(() => dispatchRoutesService.findOne(routeId)),
                (fresh) => fresh,
                'list_dispatch_routes',
              )),
            });
          }
          if (action === 'add-stops') {
            const stops = Array.isArray(args.stops) ? args.stops : [];
            if (!stops.length) {
              return toolError(
                'add-stops exige al menos 1 parada en stops.',
                'Busca las remisiones con list_dispatch_notes y pasa su dispatch_note_id.',
              );
            }
            const checked = toValidatedDto(AddStopsDto, {
              stops: stops.map((stop: any) => ({
                dispatch_note_id: Number(stop.dispatch_note_id),
                ...(stop.stop_sequence !== undefined
                  ? { stop_sequence: Number(stop.stop_sequence) }
                  : {}),
              })),
            });
            if (!checked.ok) {
              return toolError(
                checked.message,
                'Verifica las remisiones con list_dispatch_notes.',
              );
            }
            const updated = await dispatchRoutesService.addStops(
              routeId,
              checked.dto,
            );
            const tickets = await dispatchTickets.printConfirmed(
              updated.confirmed_dispatch_notes,
            );
            return JSON.stringify({
              resumen: `${label}: ${stops.length} parada(s) agregada(s) (${((updated as any)?.stops ?? []).length} en total).`,
              route_id: routeId,
              ...unprintedTicketsNotice(tickets),
              ...(await routeNow(routeId)),
            });
          }
          if (action === 'update') {
            const checked = toValidatedDto(UpdateDispatchRouteDto, {
              ...(args.route_code !== undefined
                ? { route_code: String(args.route_code) }
                : {}),
              ...(args.planned_date !== undefined
                ? { planned_date: String(args.planned_date) }
                : {}),
              ...(args.vehicle_id !== undefined
                ? { vehicle_id: Number(args.vehicle_id) }
                : {}),
              ...(args.driver_user_id !== undefined
                ? { driver_user_id: Number(args.driver_user_id) }
                : {}),
              ...(args.external_driver_name !== undefined
                ? {
                    external_driver_name: String(args.external_driver_name),
                  }
                : {}),
              ...(args.external_driver_id_number !== undefined
                ? {
                    external_driver_id_number: String(
                      args.external_driver_id_number,
                    ),
                  }
                : {}),
              ...(args.notes !== undefined
                ? { notes: String(args.notes) }
                : {}),
            });
            if (!checked.ok) {
              return toolError(
                checked.message,
                'Corrige esos datos y vuelve a proponer con manage_dispatch_route.',
              );
            }
            await dispatchRoutesService.update(routeId, checked.dto);
            return JSON.stringify({
              resumen: `${label}: cabecera actualizada (sigue en borrador).`,
              route_id: routeId,
              ...(await routeNow(routeId)),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa ${ROUTE_ACTIONS.join(', ')}.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No pude gestionar la planilla: ${info.message}`,
            'Revisa con list_dispatch_routes cómo quedó la planilla antes de repetir nada. El conductor se busca con list_store_users y las remisiones con list_dispatch_notes.',
            info.code,
          );
        }
      },
    },

    // ─── D-3: transition_route_stop (WRITE) ─────────────────────────────
    {
      name: 'transition_route_stop',
      version: '1',
      domain: 'dispatch',
      description:
        'Avanza una planilla de reparto. Úsala para «ya salió la ruta» o «el cliente pagó, liquida la parada». Acciones: dispatch (sale a ruta), start (inicia una parada), settle (la liquida como delivered o rejected con montos), release (libera la remisión para otra planilla), close (cierra con el efectivo entregado y calcula la diferencia) y void (anula). No la uses para armar o editar la planilla (manage_dispatch_route) ni para cerrar la caja del punto de venta (close_cash_session). Requiere los cinco permisos de ruta, dirección de entrega en cada parada para despachar y, al cerrar, declared_cash y la caja abierta de quien liquida si la tienda la exige. Lee antes con list_dispatch_routes y su route_id. La parada es de pago total o rejected: no hay parciales ni crédito en ruta. Devuelve la transición y cómo quedó la planilla.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: TRANSITION_ACTIONS,
            description:
              'Transición: dispatch, start, settle, release, close o void.',
          },
          route_id: {
            type: 'number',
            description: 'ID de la planilla (resuélvelo con list_dispatch_routes).',
          },
          stop_id: {
            type: 'number',
            description:
              'ID de la parada (requerido para start, settle y release).',
          },
          result: {
            type: 'string',
            enum: ['delivered', 'rejected'],
            description:
              'Resultado del settle: delivered (pago total o prepaga) o rejected (no recibió o no pagó completo).',
          },
          collected_amount: {
            type: 'number',
            description: 'Dinero cobrado en la parada, por cualquier medio (settle).',
          },
          anticipo_amount: {
            type: 'number',
            description: 'Anticipo aplicado en la parada (settle).',
          },
          change_amount: {
            type: 'number',
            description:
              'Vueltas entregadas al cliente; se registran como refund (settle).',
          },
          withholding_amount: {
            type: 'number',
            description:
              'Retención total sufrida retefuente+reteiva+reteica (settle). Debe igualar la suma del desglose.',
          },
          withholding_breakdown: {
            type: 'object',
            description:
              'Desglose {retefuente, reteiva, reteica}. Obligatorio si el cliente es agente retenedor y el resultado es delivered.',
            properties: {
              retefuente: { type: 'number' },
              reteiva: { type: 'number' },
              reteica: { type: 'number' },
            },
          },
          payment_method: {
            type: 'string',
            enum: [...STOP_PAYMENT_METHODS],
            description:
              'Por dónde entró el dinero: cash (efectivo), transfer (transferencia, Nequi, Daviplata o Bre-B) o card (tarjeta). Obligatorio en settle si se cobró algo. Pregúntalo, no lo supongas.',
          },
          notes: { type: 'string', description: 'Notas (settle/close/void).' },
          reason: {
            type: 'string',
            description:
              'Motivo (requerido para release y void, mínimo 3 caracteres en void).',
          },
          declared_cash: {
            type: 'number',
            description:
              'Efectivo físico que trae el conductor (requerido para close, ≥0).',
          },
          cash_register_session_id: {
            type: 'number',
            description:
              'Caja abierta de quien liquida que recibe el recaudo (close). Obligatoria si la tienda exige caja: si falta, la propuesta responde cuáles hay para preguntar.',
          },
        },
        required: ['action', 'route_id'],
      },
      requiredPermissions: [
        'store:dispatch_routes:dispatch',
        'store:dispatch_routes:settle',
        'store:dispatch_routes:release_stop',
        'store:dispatch_routes:close',
        'store:dispatch_routes:void',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!TRANSITION_ACTIONS.includes(action)) {
          return previewError(
            'Planilla',
            `action "${action}" inválida. Usa ${TRANSITION_ACTIONS.join(', ')}.`,
          );
        }
        // Borde binario: `partial` no existe como resultado de liquidación.
        // Se rechaza aquí (y de nuevo en el handler) sin tocar el servicio.
        if (String((args as any).result ?? '') === 'partial') {
          return previewError(
            'Planilla',
            'Las entregas parciales no están habilitadas en ruta (DISPATCH_ROUTE_PARTIAL_DISABLED): el pago debe ser total. Marca delivered con pago completo o rejected.',
          );
        }
        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Planilla',
            'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          );
        }
        const routeId = toPositiveInt(args.route_id);
        if (!routeId) {
          return previewError(
            'Planilla',
            'route_id debe ser un número entero mayor a cero. Búscalo con list_dispatch_routes.',
          );
        }

        try {
          const loaded = await loadRouteOrPreviewError(routeId);
          if (!loaded.ok) return loaded.preview;
          const route = loaded.route;
          const subject = `Planilla ${route.route_number ?? `#${routeId}`}`;
          const needsStop = ['start', 'settle', 'release'].includes(action);
          let stop: any = null;
          if (needsStop) {
            const stopId = toPositiveInt(args.stop_id);
            if (!stopId) {
              return previewError(
                subject,
                `${action} exige stop_id: léelo en list_dispatch_routes con route_id ${routeId}.`,
              );
            }
            stop = findStop(route, stopId);
            if (!stop) {
              return previewError(
                subject,
                `La parada ${stopId} no pertenece a esta planilla. Revisa sus paradas con list_dispatch_routes y route_id ${routeId}.`,
              );
            }
          }
          const stopSubject = stop
            ? ` — parada ${stop.stop_sequence ?? `#${stop.id}`} (${stop.dispatch_note?.dispatch_number ?? `remisión #${stop.dispatch_note_id}`})`
            : '';

          switch (action) {
            case 'dispatch': {
              if (route.status !== 'draft') {
                return previewError(
                  subject,
                  `Solo se puede despachar desde 'draft' (actual: '${route.status}').`,
                );
              }
              if ((route.stops ?? []).length === 0) {
                return previewError(
                  subject,
                  'La planilla no tiene paradas. Agrégalas con manage_dispatch_route (add-stops).',
                );
              }
              return {
                status: 'ok',
                target: `${subject} (${route.stops.length} parada(s))`,
                changes: [
                  {
                    field: 'status',
                    label: 'Estado',
                    from: 'draft',
                    to: 'dispatched (bloquea la lista de paradas)',
                  },
                ],
                message:
                  'Al despachar se confirman las remisiones en borrador y se reconcilian las órdenes vinculadas.',
                domain: 'dispatch',
              };
            }
            case 'start': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return previewError(
                  `${subject}${stopSubject}`,
                  `No se puede iniciar liquidación en planilla '${route.status}'. Despáchala primero.`,
                );
              }
              if (stop.status !== 'pending') {
                return previewError(
                  `${subject}${stopSubject}`,
                  `La parada está '${stop.status}'; solo se inicia desde 'pending'.`,
                );
              }
              return {
                status: 'ok',
                target: `${subject}${stopSubject}`,
                changes: [
                  {
                    field: 'stop_status',
                    label: 'Parada',
                    from: 'pending',
                    to: 'in_progress',
                  },
                  ...(route.status === 'dispatched'
                    ? [
                        {
                          field: 'route_status',
                          label: 'Planilla',
                          from: 'dispatched',
                          to: 'in_transit (automático al primer start)',
                        },
                      ]
                    : []),
                ],
                domain: 'dispatch',
              };
            }
            case 'settle': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return previewError(
                  `${subject}${stopSubject}`,
                  `No se puede liquidar en planilla '${route.status}'.`,
                );
              }
              if (TERMINAL_STOP_STATUSES.includes(String(stop.status))) {
                return previewError(
                  `${subject}${stopSubject}`,
                  `La parada ya está '${stop.status}'.`,
                );
              }
              const result = String(args.result ?? '');
              if (!SETTLE_RESULTS.includes(result)) {
                return previewError(
                  `${subject}${stopSubject}`,
                  `result "${result || '—'}" inválido: usa delivered (pago total) o rejected.`,
                );
              }
              const method = stopMethod(args);
              if (method.missing) {
                return previewError(
                  `${subject}${stopSubject}`,
                  STOP_METHOD_MISSING,
                );
              }
              const validated = toValidatedDto(SettleStopDto, {
                result,
                ...(args.collected_amount !== undefined
                  ? { collected_amount: args.collected_amount }
                  : {}),
                ...(args.anticipo_amount !== undefined
                  ? { anticipo_amount: args.anticipo_amount }
                  : {}),
                ...(args.change_amount !== undefined
                  ? { change_amount: args.change_amount }
                  : {}),
                ...(args.withholding_amount !== undefined
                  ? { withholding_amount: args.withholding_amount }
                  : {}),
                ...(args.withholding_breakdown !== undefined
                  ? { withholding_breakdown: args.withholding_breakdown }
                  : {}),
                ...(args.payment_method
                  ? { payment_method: String(args.payment_method) }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
              });
              if (!validated.ok) {
                return previewError(
                  `${subject}${stopSubject}`,
                  validated.message,
                );
              }
              const collected = Number(args.collected_amount ?? 0);
              const anticipo = Number(args.anticipo_amount ?? 0);
              const withholding = Number(args.withholding_amount ?? 0);
              const grandTotal = toNumberOrNull(
                stop.dispatch_note?.grand_total,
              );
              const changes = [
                {
                  field: 'result',
                  label: 'Resultado',
                  from: stop.status,
                  to: result,
                },
                {
                  field: 'collected_amount',
                  label: 'Cobrado',
                  from: Number(stop.collected_amount ?? 0),
                  to: collected,
                },
                ...(method.label
                  ? [
                      {
                        field: 'payment_method',
                        label: 'Medio de pago',
                        from: null,
                        to: method.label,
                      },
                    ]
                  : []),
              ];
              if (result === 'delivered' && grandTotal !== null) {
                const covered = collected + anticipo + withholding;
                if (covered < grandTotal && !stop.is_prepaid) {
                  return {
                    status: 'error',
                    target: `${subject}${stopSubject}`,
                    changes,
                    message: `Pago incompleto: cubre ${covered} de ${grandTotal}. En ruta no hay crédito ni parciales: cobra el total o marca rejected.`,
                    domain: 'dispatch',
                  };
                }
              }
              return {
                status: 'ok',
                target: `${subject}${stopSubject}`,
                changes,
                message:
                  result === 'delivered'
                    ? 'Al liquidar se emite payment.received (caja/cartera/comisiones) y, si hay vueltas, refund.completed. Sin crédito en ruta.'
                    : 'Rejected no mueve caja: la remisión queda sin cobro y la ruta puede cerrar igual.',
                domain: 'dispatch',
              };
            }
            case 'release': {
              if (TERMINAL_STOP_STATUSES.includes(String(stop.status))) {
                return previewError(
                  `${subject}${stopSubject}`,
                  `La parada ya está '${stop.status}'.`,
                );
              }
              const reason = String(args.reason ?? '').trim();
              if (!reason) {
                return previewError(
                  `${subject}${stopSubject}`,
                  'release exige reason: el motivo queda en la auditoría. Pregúntaselo a la persona.',
                );
              }
              return {
                status: 'ok',
                target: `${subject}${stopSubject}`,
                changes: [
                  {
                    field: 'stop_status',
                    label: 'Parada',
                    from: stop.status,
                    to: `released ("${reason}")`,
                  },
                ],
                message:
                  'La remisión queda libre para reasignarla a otra planilla.',
                domain: 'dispatch',
              };
            }
            case 'close': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return previewError(
                  subject,
                  `Solo se cierra desde 'dispatched' o 'in_transit' (actual: '${route.status}').`,
                );
              }
              const pending = nonTerminalStops(route);
              if (pending.length > 0) {
                return previewError(
                  subject,
                  `Hay ${pending.length} parada(s) sin liquidar. Liquida o libera todas las paradas antes de cerrar (mezclar delivered/rejected/released sí está permitido).`,
                );
              }
              const declared = toNumberOrNull(args.declared_cash);
              if (declared === null || declared < 0) {
                return previewError(
                  subject,
                  'close exige declared_cash (efectivo físico del conductor, ≥0). Pregunta cuánto entregó.',
                );
              }
              const cash = await resolveCloseSession(
                routeId,
                args.cash_register_session_id,
              );
              if (!cash.ok) return previewError(subject, cash.message);
              // La misma fórmula con la que cierra el servicio.
              const cashCollected = computeCashCollected(route.stops ?? []);
              const variance =
                Math.round((declared - cashCollected) * 100) / 100;
              return {
                status: variance === 0 ? 'ok' : 'warning',
                target: subject,
                changes: [
                  {
                    field: 'status',
                    label: 'Estado',
                    from: route.status,
                    to: 'closed (inmutable)',
                  },
                  {
                    field: 'declared_cash',
                    label: 'Efectivo declarado',
                    from: null,
                    to: declared,
                  },
                  ...(cash.session
                    ? [
                        {
                          field: 'cash_register_session_id',
                          label: 'Caja que recibe el recaudo',
                          from: null,
                          to: cash.session.name,
                        },
                      ]
                    : []),
                  {
                    field: 'cash_variance',
                    label: 'Varianza proyectada',
                    from: null,
                    to: variance,
                  },
                ],
                message:
                  variance === 0
                    ? 'El cierre cuadra exacto.'
                    : variance > 0
                      ? `Sobrante proyectado de ${variance}: el conductor trae más de lo cobrado.`
                      : `Faltante proyectado de ${Math.abs(variance)}: el conductor trae menos de lo cobrado.`,
                domain: 'dispatch',
              };
            }
            case 'void': {
              if (['closed', 'voided'].includes(route.status)) {
                return previewError(
                  subject,
                  `No se puede anular una planilla '${route.status}'.`,
                );
              }
              const reason = String(args.reason ?? '').trim();
              if (reason.length < 3) {
                return previewError(
                  subject,
                  'void exige reason de al menos 3 caracteres. Pregúntale el motivo a la persona.',
                );
              }
              return {
                status: 'warning',
                target: subject,
                changes: [
                  {
                    field: 'status',
                    label: 'Estado',
                    from: route.status,
                    to: `voided ("${reason}")`,
                  },
                ],
                message: 'Anular es terminal: la planilla sale del flujo.',
                domain: 'dispatch',
              };
            }
            default:
              return previewError(subject, `action "${action}" no soportada.`);
          }
        } catch (error) {
          const info = describeToolError(error);
          return previewError(
            `Planilla #${routeId}`,
            `No se pudo proyectar la transición: ${info.message}`,
          );
        }
      },
      handler: async (args, context) => {
        const action = String(args.action ?? '');
        if (!TRANSITION_ACTIONS.includes(action)) {
          return toolError(
            `action "${action}" inválida. Usa ${TRANSITION_ACTIONS.join(', ')}.`,
          );
        }
        if (String((args as any).result ?? '') === 'partial') {
          return toolError(
            'Las entregas parciales no están habilitadas en ruta: el pago debe ser total. Marca delivered con pago completo o rejected.',
            'Si el cliente no pagó completo, liquida con result rejected.',
            'DISPATCH_ROUTE_PARTIAL_DISABLED',
          );
        }
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error: 'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          });
        }
        const routeId = toPositiveInt(args.route_id);
        if (!routeId) {
          return JSON.stringify({
            error: 'route_id debe ser un número entero mayor a cero.',
            next_step: 'Búscalo con list_dispatch_routes.',
          });
        }

        try {
          // Re-verificación: el preview es proyección, no transacción — el
          // mundo pudo moverse entre la aprobación y el apply.
          const route = await dispatchRoutesService.findOne(routeId);
          const needsStop = ['start', 'settle', 'release'].includes(action);
          let stop: any = null;
          if (needsStop) {
            const stopId = toPositiveInt(args.stop_id);
            if (!stopId) {
              return toolError(
                `${action} exige stop_id.`,
                `Lee los stop_id en list_dispatch_routes con route_id ${routeId}.`,
              );
            }
            stop = findStop(route, stopId);
            if (!stop) {
              return toolError(
                `La parada ${stopId} no pertenece a la planilla ${route.route_number ?? routeId}.`,
                `Lee las paradas vigentes con list_dispatch_routes + route_id ${routeId}: la planilla pudo cambiar tras el preview.`,
              );
            }
            if (
              action !== 'release' &&
              action === 'start' &&
              stop.status !== 'pending'
            ) {
              return toolError(
                `La parada ya no está 'pending' (actual: '${stop.status}').`,
                'Re-lee la planilla y propón la transición que corresponda al estado actual.',
              );
            }
            if (
              ['settle', 'release'].includes(action) &&
              TERMINAL_STOP_STATUSES.includes(String(stop.status))
            ) {
              return toolError(
                `La parada ya está '${stop.status}'.`,
                'Re-lee la planilla: otra sesión pudo liquidarla tras el preview.',
              );
            }
          }

          switch (action) {
            case 'dispatch': {
              if (route.status !== 'draft') {
                return toolError(
                  `La planilla ya no está 'draft' (actual: '${route.status}').`,
                  'Re-lee la planilla y continúa desde su estado actual.',
                );
              }
              const updated = await routeFlowService.dispatch(routeId);
              const tickets = await dispatchTickets.printConfirmed(
                updated.confirmed_dispatch_notes,
              );
              return JSON.stringify({
                planilla: updated.route_number ?? routeId,
                transicion: 'draft → dispatched',
                paradas: (updated.stops ?? []).length,
                ...unprintedTicketsNotice(tickets),
                next_step:
                  'En ruta, marca cada parada con start y liquídala con settle (o libérala con release).',
                ...(await routeNow(routeId)),
              });
            }
            case 'start': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return toolError(
                  `La planilla está '${route.status}': primero despáchala.`,
                  'Revisa su estado con list_dispatch_routes y propone dispatch con transition_route_stop.',
                );
              }
              const updated = await routeFlowService.startStop(
                routeId,
                Number(stop.id),
              );
              return JSON.stringify({
                planilla: route.route_number ?? routeId,
                parada: stop.stop_sequence ?? stop.id,
                transicion: 'pending → in_progress',
                estado_parada: updated.status,
                ...(route.status === 'dispatched'
                  ? { planilla_auto: 'dispatched → in_transit' }
                  : {}),
                ...(await routeNow(routeId, Number(stop.id))),
              });
            }
            case 'settle': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return toolError(
                  `La planilla está '${route.status}': no se puede liquidar.`,
                  'Revisa su estado con list_dispatch_routes.',
                );
              }
              const result = String(args.result ?? '');
              if (!SETTLE_RESULTS.includes(result)) {
                return toolError(
                  `result "${result || '—'}" inválido: usa delivered o rejected.`,
                  'Vuelve a proponer settle con uno de esos dos.',
                );
              }
              if (stopMethod(args).missing) {
                return toolError(
                  'Falta el medio de pago del recaudo.',
                  STOP_METHOD_MISSING,
                );
              }
              const validated = toValidatedDto(SettleStopDto, {
                result,
                ...(args.collected_amount !== undefined
                  ? { collected_amount: args.collected_amount }
                  : {}),
                ...(args.anticipo_amount !== undefined
                  ? { anticipo_amount: args.anticipo_amount }
                  : {}),
                ...(args.change_amount !== undefined
                  ? { change_amount: args.change_amount }
                  : {}),
                ...(args.withholding_amount !== undefined
                  ? { withholding_amount: args.withholding_amount }
                  : {}),
                ...(args.withholding_breakdown !== undefined
                  ? { withholding_breakdown: args.withholding_breakdown }
                  : {}),
                ...(args.payment_method
                  ? { payment_method: String(args.payment_method) }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Corrige esos datos y vuelve a proponer settle.',
                );
              }
              const updated = await routeFlowService.settleStop(
                routeId,
                Number(stop.id),
                validated.dto,
              );
              return JSON.stringify({
                planilla: route.route_number ?? routeId,
                parada: stop.stop_sequence ?? stop.id,
                remision: stop.dispatch_note?.dispatch_number ?? null,
                resultado: updated.result ?? result,
                cobrado: Number(updated.collected_amount ?? 0),
                vueltas: Number(updated.change_amount ?? 0),
                retencion: Number(updated.withholding_amount ?? 0),
                // Con dinero recibido, el panel saca el ticket si la orden quedó pagada.
                // El pago de la orden lo registra un evento, después de responder.
                ...('collected_order_id' in updated &&
                  updated.collected_order_id != null && {
                    ticket_cobro: {
                      order_id: Number(updated.collected_order_id),
                      await_payment: true,
                      route: 'settle',
                      // La mercancía ya está en ruta: sin tiquete de despacho.
                      dispatch: false,
                    },
                  }),
                next_step:
                  'Cuando todas las paradas estén liquidadas o liberadas, cierra con close + declared_cash.',
                ...(await routeNow(routeId, Number(stop.id))),
              });
            }
            case 'release': {
              const reason = String(args.reason ?? '').trim();
              if (!reason) {
                return toolError(
                  'release exige reason con el motivo.',
                  'Pregunta el motivo y vuelve a proponer release.',
                );
              }
              const validated = toValidatedDto(ReleaseStopDto, { reason });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Corrige el motivo y vuelve a proponer release.',
                );
              }
              await routeFlowService.releaseStop(
                routeId,
                Number(stop.id),
                validated.dto,
              );
              return JSON.stringify({
                planilla: route.route_number ?? routeId,
                parada: stop.stop_sequence ?? stop.id,
                remision: stop.dispatch_note?.dispatch_number ?? null,
                transicion: `${stop.status} → released`,
                next_step:
                  'La remisión quedó libre: puedes asignarla a otra planilla en borrador.',
                ...(await routeNow(routeId, Number(stop.id))),
              });
            }
            case 'close': {
              if (!['dispatched', 'in_transit'].includes(route.status)) {
                return toolError(
                  `La planilla está '${route.status}': solo se cierra desde dispatched o in_transit.`,
                );
              }
              const pending = nonTerminalStops(route);
              if (pending.length > 0) {
                return toolError(
                  `Hay ${pending.length} parada(s) sin liquidar. Liquida o libera todas las paradas antes de cerrar.`,
                  'Lista las paradas pendientes con list_dispatch_routes + route_id.',
                );
              }
              const cash = await resolveCloseSession(
                routeId,
                args.cash_register_session_id,
              );
              if (!cash.ok) {
                return toolError(
                  cash.message,
                  'Pregunta qué caja recibe el recaudo y vuelve a proponer el cierre.',
                );
              }
              const validated = toValidatedDto(CloseDispatchRouteDto, {
                ...(cash.session
                  ? { cash_register_session_id: cash.session.id }
                  : {}),
                ...(args.declared_cash !== undefined
                  ? { declared_cash: args.declared_cash }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Corrige declared_cash y vuelve a proponer el cierre.',
                );
              }
              const updated = await routeFlowService.close(
                routeId,
                validated.dto,
              );
              return JSON.stringify({
                planilla: updated.route_number ?? routeId,
                transicion: '→ closed',
                declarado: Number(updated.declared_cash ?? 0),
                recaudado: Number(updated.total_collected ?? 0),
                varianza: Number(updated.cash_variance ?? 0),
                ...(await routeNow(routeId)),
              });
            }
            case 'void': {
              if (['closed', 'voided'].includes(route.status)) {
                return toolError(
                  `No se puede anular una planilla '${route.status}'.`,
                  'Revisa su estado con list_dispatch_routes.',
                );
              }
              const validated = toValidatedDto(VoidDispatchRouteDto, {
                ...(args.reason !== undefined
                  ? { reason: String(args.reason) }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Pregunta el motivo y vuelve a proponer void.',
                );
              }
              const updated = await routeFlowService.void(
                routeId,
                validated.dto,
              );
              return JSON.stringify({
                planilla: updated.route_number ?? routeId,
                transicion: '→ voided',
                ...(await routeNow(routeId)),
              });
            }
            default:
              return toolError(`action "${action}" no soportada.`);
          }
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No se pudo ejecutar ${action} sobre la planilla ${routeId}: ${info.message}`,
            toolNextStep(info.code) ??
              'Revisa la planilla con list_dispatch_routes y su route_id antes de proponer nada. Una dirección faltante se corrige en la remisión (pantalla de Remisiones).',
            info.code,
          );
        }
      },
    },

    // ─── D-5: manage_dispatch_notes (WRITE) ─────────────────────────────
    {
      name: 'manage_dispatch_notes',
      version: '1',
      domain: 'dispatch',
      description:
        'Gestiona remisiones: create_from_order (desde una orden, eligiendo líneas y cantidades), create_from_orders_batch (varias órdenes a la vez, por defecto todo lo pendiente), update y remove (solo en borrador). Úsala para «haz la remisión de 5 unidades del pedido 55» o «remisiona estos pedidos». No la uses para remisionar de una todo lo pendiente de una sola orden (create_dispatch_note) ni para consultar remisiones (list_dispatch_notes). Requiere permisos de crear, editar y eliminar remisiones y, para crear, una orden en preparación o pendiente de pago, con envío y dirección de entrega, que no sea de entrega inmediata. Los platos se entregan al confirmar, según el ajuste de la tienda: si la cocina lo impide, la respuesta dice cuál falta. Devuelve la remisión o, en lote, cuántas se crearon y el resultado por orden (máximo 50, primero las fallidas). Ejemplo: action="create_from_order", order_id=55, items=[{"order_item_id":7,"dispatched_quantity":3}].',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: NOTE_ACTIONS,
            description:
              'Acción: create_from_order, create_from_orders_batch, update o remove.',
          },
          order_id: {
            type: 'number',
            description: 'ID de la orden (requerido para create_from_order).',
          },
          items: {
            type: 'array',
            description:
              'Líneas a despachar (requerido para create_from_order): order_item_id + dispatched_quantity, opcional location_id y lot_serial.',
            items: {
              type: 'object',
              properties: {
                order_item_id: { type: 'number' },
                dispatched_quantity: { type: 'number' },
                location_id: { type: 'number' },
                lot_serial: { type: 'string' },
              },
              required: ['order_item_id', 'dispatched_quantity'],
            },
          },
          orders: {
            type: 'array',
            description:
              'IDs de órdenes del lote (create_from_orders_batch, 1 a 100). Sin items_by_order se despacha todo lo pendiente de cada una.',
            items: { type: 'number' },
          },
          items_by_order: {
            type: 'object',
            description:
              'Mapa order_id → líneas a despachar para sobreescribir el quick-accept en órdenes puntuales del lote.',
          },
          batch_key: {
            type: 'string',
            description:
              'Clave de idempotencia del lote: si ya se aplicó, todo sale skipped.',
          },
          atomic: {
            type: 'boolean',
            description:
              'Si true, el lote falla completo ante el primer error (por defecto false: resultado parcial).',
          },
          target_status: {
            type: 'string',
            enum: ['draft', 'confirmed'],
            description:
              'Estado inicial de las remisiones creadas (por defecto el del servicio).',
          },
          route_assignment: {
            type: 'object',
            description:
              'Asignación a ruta: {mode: none|existing|new, route_id?, new_route?}. En new, new_route exige driver_user_id + planned_date.',
            properties: {
              mode: { type: 'string' },
              route_id: { type: 'number' },
              new_route: { type: 'object' },
            },
          },
          direction: { type: 'string', description: 'outbound o inbound.' },
          subtype: {
            type: 'string',
            description:
              'customer_delivery, customer_return, transfer_out, transfer_in o purchase_receipt.',
          },
          reason: {
            type: 'string',
            description:
              'Motivo (sale, sample, warranty, replenishment, normal_purchase, ...).',
          },
          dispatch_note_id: {
            type: 'number',
            description: 'ID de la remisión (requerido para update y remove).',
          },
          dispatch_location_id: {
            type: 'number',
            description: 'Bodega de despacho (create/update).',
          },
          agreed_delivery_date: {
            type: 'string',
            description: 'Fecha pactada de entrega YYYY-MM-DD (update).',
          },
          notes: { type: 'string', description: 'Notas (create/update).' },
          internal_notes: {
            type: 'string',
            description: 'Notas internas (update).',
          },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:dispatch_notes:create',
        'store:dispatch_notes:update',
        'store:dispatch_notes:delete',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!NOTE_ACTIONS.includes(action)) {
          return previewError(
            'Remisión',
            `action "${action}" inválida. Usa ${NOTE_ACTIONS.join(', ')}.`,
          );
        }
        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Remisión',
            'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          );
        }

        try {
          switch (action) {
            case 'create_from_order': {
              const orderId = toPositiveInt(args.order_id);
              if (!orderId) {
                return previewError(
                  'Nueva remisión',
                  'create_from_order exige order_id. Búscalo con find_order.',
                );
              }
              const items = Array.isArray(args.items) ? args.items : [];
              if (!items.length) {
                return previewError(
                  'Nueva remisión',
                  'create_from_order exige items con order_item_id + dispatched_quantity. Las líneas salen de get_order.',
                );
              }
              const validated = toValidatedDto(CreateFromOrderDto, {
                ...(args.direction
                  ? { direction: String(args.direction) }
                  : {}),
                ...(args.subtype ? { subtype: String(args.subtype) } : {}),
                ...(args.reason ? { reason: String(args.reason) } : {}),
                ...(args.dispatch_location_id !== undefined
                  ? { dispatch_location_id: args.dispatch_location_id }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
                ...(args.target_status
                  ? { target_status: String(args.target_status) }
                  : {}),
                ...(args.route_assignment !== undefined
                  ? { route_assignment: args.route_assignment }
                  : {}),
                items,
              });
              if (!validated.ok) {
                return previewError('Nueva remisión', validated.message);
              }
              const totalUnits = items.reduce(
                (sum: number, l: any) =>
                  sum + Number(l?.dispatched_quantity ?? 0),
                0,
              );
              const routeMode =
                (args.route_assignment as any)?.mode ?? 'none';
              return {
                status: 'ok',
                target: `Nueva remisión desde orden #${orderId}`,
                changes: [
                  {
                    field: 'items',
                    label: 'Líneas',
                    from: null,
                    to: `${items.length} línea(s), ${totalUnits} unidad(es)`,
                  },
                  {
                    field: 'target_status',
                    label: 'Estado inicial',
                    from: null,
                    to: String(args.target_status ?? 'confirmed'),
                  },
                  {
                    field: 'route_assignment',
                    label: 'Ruta',
                    from: null,
                    to:
                      routeMode === 'none'
                        ? 'sin asignar (queda disponible para planilla)'
                        : routeMode,
                  },
                ],
                message:
                  'El servicio valida stock y dirección de entrega al crear.',
                domain: 'dispatch',
              };
            }
            case 'create_from_orders_batch': {
              const orders = Array.isArray(args.orders)
                ? args.orders.map(Number).filter((n) => Number.isInteger(n))
                : [];
              if (!orders.length || orders.length > 100) {
                return previewError(
                  'Lote de remisiones',
                  'create_from_orders_batch exige orders con 1 a 100 IDs. Búscalos con list_orders.',
                );
              }
              const validated = toValidatedDto(CreateFromOrdersBatchDto, {
                orders,
                ...(args.items_by_order !== undefined
                  ? { items_by_order: args.items_by_order }
                  : {}),
                ...(args.batch_key
                  ? { batch_key: String(args.batch_key) }
                  : {}),
                ...(args.atomic !== undefined ? { atomic: args.atomic } : {}),
                ...(args.target_status
                  ? { target_status: String(args.target_status) }
                  : {}),
                ...(args.route_assignment !== undefined
                  ? { route_assignment: args.route_assignment }
                  : {}),
              });
              if (!validated.ok) {
                return previewError('Lote de remisiones', validated.message);
              }
              const stock = await dispatchNotesService
                .validateFromOrdersBatch(orders)
                .catch(() => null);
              const issues = stock?.issues ?? [];
              return {
                status: issues.length ? 'warning' : 'ok',
                target: `Lote de ${orders.length} remisión(es) desde órdenes`,
                changes: [
                  {
                    field: 'orders',
                    label: 'Órdenes',
                    from: null,
                    to:
                      orders.length <= 10
                        ? orders.join(', ')
                        : `${orders.slice(0, 10).join(', ')}… (${orders.length})`,
                  },
                  {
                    field: 'mode',
                    label: 'Modo',
                    from: null,
                    to: args.atomic
                      ? 'atómico (falla todo ante el primer error)'
                      : 'parcial (cada orden reporta created/failed/skipped)',
                  },
                ],
                message: issues.length
                  ? `Stock corto en ${issues.length} línea(s): ${issues
                      .slice(0, 5)
                      .map(
                        (i: any) =>
                          `orden #${i.order_id} producto #${i.product_id} faltan ${i.missing_units}`,
                      )
                      .join('; ')}${issues.length > 5 ? '…' : ''}. Esas órdenes fallarán salvo que atomic=false las marque failed y el resto avance.`
                  : 'Stock validado para todo el lote.',
                domain: 'dispatch',
              };
            }
            case 'update':
            case 'remove': {
              const noteId = toPositiveInt(args.dispatch_note_id);
              if (!noteId) {
                return previewError(
                  'Remisión',
                  `${action} exige dispatch_note_id. Búscalo con list_dispatch_notes.`,
                );
              }
              let note: any;
              try {
                note = await dispatchNotesService.findOne(noteId);
              } catch (error) {
                const info = describeToolError(error);
                return previewError(
                  `Remisión #${noteId}`,
                  info.message ||
                    `La remisión ${noteId} no existe en esta tienda.`,
                );
              }
              if (note.status !== 'draft') {
                return previewError(
                  `Remisión ${note.dispatch_number ?? `#${noteId}`}`,
                  `Solo se puede ${action === 'update' ? 'editar' : 'eliminar'} en borrador (actual: '${note.status}'). Una confirmada se anula desde la pantalla de Remisiones.`,
                );
              }
              if (action === 'remove') {
                return {
                  status: 'warning',
                  target: `Remisión ${note.dispatch_number ?? `#${noteId}`} — ${note.customer_name ?? 'sin cliente'}`,
                  changes: [
                    {
                      field: 'status',
                      label: 'Remisión',
                      from: 'draft',
                      to: 'eliminada (borrado físico)',
                    },
                  ],
                  message: 'Eliminar es irreversible.',
                  domain: 'dispatch',
                };
              }
              const patch: Record<string, unknown> = {
                ...(args.notes !== undefined
                  ? { notes: String(args.notes) }
                  : {}),
                ...(args.internal_notes !== undefined
                  ? { internal_notes: String(args.internal_notes) }
                  : {}),
                ...(args.agreed_delivery_date !== undefined
                  ? { agreed_delivery_date: String(args.agreed_delivery_date) }
                  : {}),
                ...(args.dispatch_location_id !== undefined
                  ? { dispatch_location_id: args.dispatch_location_id }
                  : {}),
              };
              if (!Object.keys(patch).length) {
                return previewError(
                  `Remisión ${note.dispatch_number ?? `#${noteId}`}`,
                  'update exige al menos un campo: notes, internal_notes, agreed_delivery_date o dispatch_location_id.',
                );
              }
              const validated = toValidatedDto(UpdateDispatchNoteDto, patch);
              if (!validated.ok) {
                return previewError(
                  `Remisión ${note.dispatch_number ?? `#${noteId}`}`,
                  validated.message,
                );
              }
              const LABELS: Record<string, string> = {
                notes: 'Notas',
                internal_notes: 'Notas internas',
                agreed_delivery_date: 'Entrega pactada',
                dispatch_location_id: 'Bodega',
              };
              return {
                status: 'ok',
                target: `Remisión ${note.dispatch_number ?? `#${noteId}`} — ${note.customer_name ?? 'sin cliente'}`,
                changes: Object.entries(patch).map(([field, to]) => ({
                  field,
                  label: LABELS[field] ?? field,
                  from: note[field] ?? null,
                  to,
                })),
                domain: 'dispatch',
              };
            }
            default:
              return previewError('Remisión', `action "${action}" no soportada.`);
          }
        } catch (error) {
          const info = describeToolError(error);
          return previewError(
            'Remisión',
            `No se pudo proyectar la operación: ${info.message}`,
          );
        }
      },
      handler: async (args, context) => {
        const action = String(args.action ?? '');
        if (!NOTE_ACTIONS.includes(action)) {
          return toolError(
            `action "${action}" inválida. Usa ${NOTE_ACTIONS.join(', ')}.`,
          );
        }
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error: 'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          });
        }

        try {
          switch (action) {
            case 'create_from_order': {
              const orderId = toPositiveInt(args.order_id);
              if (!orderId) {
                return toolError(
                  'create_from_order exige order_id.',
                  'Búscalo con find_order.',
                );
              }
              const validated = toValidatedDto(CreateFromOrderDto, {
                ...(args.direction
                  ? { direction: String(args.direction) }
                  : {}),
                ...(args.subtype ? { subtype: String(args.subtype) } : {}),
                ...(args.reason ? { reason: String(args.reason) } : {}),
                ...(args.dispatch_location_id !== undefined
                  ? { dispatch_location_id: args.dispatch_location_id }
                  : {}),
                ...(args.notes ? { notes: String(args.notes) } : {}),
                ...(args.target_status
                  ? { target_status: String(args.target_status) }
                  : {}),
                ...(args.route_assignment !== undefined
                  ? { route_assignment: args.route_assignment }
                  : {}),
                ...(args.items !== undefined ? { items: args.items } : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Revisa la orden y sus líneas con get_order y corrige los datos.',
                );
              }
              const created = await dispatchNotesService.createFromOrder(
                orderId,
                validated.dto,
                // La misma regla del botón «Despachar» y del lote.
                { deliver_dishes: true },
              );
              const tickets = await dispatchTickets.printCreated([created.id]);
              return JSON.stringify({
                remision: compactNote(created),
                ...unprintedTicketsNotice(tickets),
                next_step:
                  'La remisión quedó disponible para asignarla a una planilla en borrador.',
                ...(await noteNow(Number((created as any)?.id))),
              });
            }
            case 'create_from_orders_batch': {
              const validated = toValidatedDto(CreateFromOrdersBatchDto, {
                ...(args.orders !== undefined ? { orders: args.orders } : {}),
                ...(args.items_by_order !== undefined
                  ? { items_by_order: args.items_by_order }
                  : {}),
                ...(args.batch_key
                  ? { batch_key: String(args.batch_key) }
                  : {}),
                ...(args.atomic !== undefined ? { atomic: args.atomic } : {}),
                ...(args.target_status
                  ? { target_status: String(args.target_status) }
                  : {}),
                ...(args.route_assignment !== undefined
                  ? { route_assignment: args.route_assignment }
                  : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Revisa las órdenes con list_orders y corrige los datos.',
                );
              }
              const batch = await dispatchNotesService.createFromOrdersBatch(
                validated.dto,
              );
              const created = batch.results.filter(
                (r) => r.status === 'created',
              ).length;
              const failed = batch.results.filter(
                (r) => r.status === 'failed',
              );
              const createdIds = batch.results.flatMap((r) =>
                r.status === 'created' ? [r.dispatch_note_id] : [],
              );
              const checkedIds = createdIds.slice(0, 25);
              const tickets = await dispatchTickets.printCreated(createdIds);
              return JSON.stringify({
                ...unprintedTicketsNotice(tickets),
                ...(checkedIds.length
                  ? await readBack(
                      () =>
                        Promise.all(
                          checkedIds.map((id) =>
                            dispatchNotesService.findOne(id),
                          ),
                        ),
                      (notes: any[]) => ({
                        comprobadas: notes.length,
                        de: createdIds.length,
                        remisiones: notes.map((n) => ({
                          dispatch_note_id: n.id,
                          numero: n.dispatch_number,
                          estado: n.status,
                        })),
                      }),
                      'list_dispatch_notes',
                    )
                  : {}),
                creadas: created,
                de: batch.results.length,
                parcial: batch.partial,
                resultados: [
                  ...failed,
                  ...batch.results.filter((r) => r.status !== 'failed'),
                ].slice(0, MAX_DETAIL_ROWS),
                ...pageInfo({
                  shown: Math.min(batch.results.length, MAX_DETAIL_ROWS),
                  total: batch.results.length,
                  next: 'list_dispatch_notes para ver las demás',
                }),
                ...(failed.length
                  ? {
                      next_step: `Revisa ${failed.length} orden(es) fallida(s) en resultados y corrige stock o datos antes de proponer solo esas órdenes otra vez.`,
                    }
                  : {}),
              });
            }
            case 'update':
            case 'remove': {
              const noteId = toPositiveInt(args.dispatch_note_id);
              if (!noteId) {
                return toolError(
                  `${action} exige dispatch_note_id.`,
                  'Búscalo con list_dispatch_notes.',
                );
              }
              // Re-verificación: la remisión pudo salir de borrador (confirmar,
              // asignar a ruta) entre el preview y el apply.
              const note = await dispatchNotesService.findOne(noteId);
              if (note.status !== 'draft') {
                return toolError(
                  `La remisión ${note.dispatch_number ?? noteId} ya no está en borrador (actual: '${note.status}').`,
                  'Las remisiones confirmadas no se editan ni eliminan: se anulan desde la pantalla de Remisiones si aplica.',
                );
              }
              if (action === 'remove') {
                await dispatchNotesService.remove(noteId);
                return JSON.stringify({
                  remision: note.dispatch_number ?? noteId,
                  eliminada: true,
                  ...confirmGone(await readBack(
                    () =>
                      stillExists(() => dispatchNotesService.findOne(noteId)),
                    (fresh) => fresh,
                    'list_dispatch_notes',
                  )),
                });
              }
              const validated = toValidatedDto(UpdateDispatchNoteDto, {
                ...(args.notes !== undefined
                  ? { notes: String(args.notes) }
                  : {}),
                ...(args.internal_notes !== undefined
                  ? { internal_notes: String(args.internal_notes) }
                  : {}),
                ...(args.agreed_delivery_date !== undefined
                  ? { agreed_delivery_date: String(args.agreed_delivery_date) }
                  : {}),
                ...(args.dispatch_location_id !== undefined
                  ? { dispatch_location_id: args.dispatch_location_id }
                  : {}),
              });
              if (!validated.ok) {
                return toolError(
                  validated.message,
                  'Corrige esos datos y vuelve a proponer update.',
                );
              }
              const updated = await dispatchNotesService.update(
                noteId,
                validated.dto,
              );
              return JSON.stringify({
                remision: compactNote(updated),
                ...(await noteNow(noteId)),
              });
            }
            default:
              return toolError(`action "${action}" no soportada.`);
          }
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No se pudo ejecutar ${action}: ${info.message}`,
            'Revisa con list_dispatch_notes qué quedó hecho antes de repetir nada. Estado, dirección y entrega de la orden se miran con get_order y las comandas con list_kitchen_tickets.',
            info.code,
          );
        }
      },
    },

    // ─── D-4: get_route_map (READ, mapa + PDF) ───────────────────────
    {
      name: 'get_route_map',
      version: '1',
      domain: 'dispatch',
      readOnly: true,
      description:
        'Muestra el mapa de una planilla: punto de salida, paradas ubicadas con coordenadas, cuántas ya se entregaron y cuáles no se pudieron ubicar. Úsala para «muéstrame la ruta en el mapa» o «¿qué paradas no tienen ubicación?». No la uses para los cobros o el estado de la planilla (list_dispatch_routes) ni para cambiar paradas (manage_dispatch_route). No tiene requisitos. Devuelve hasta 50 paradas y 50 sin ubicar, con el total y si hay más; con include_pdf agrega el nombre y tamaño del PDF imprimible. Una parada sin ubicación se corrige en la dirección de su remisión.',
      parameters: {
        type: 'object',
        properties: {
          route_id: {
            type: 'number',
            description:
              'ID de la planilla (resuélvelo con list_dispatch_routes).',
          },
          limit: {
            type: 'number',
            description:
              'Cuántas paradas mostrar (por defecto y máximo 50).',
          },
          offset: {
            type: 'number',
            description: 'Desde qué parada seguir (por defecto 0).',
          },
          include_pdf: {
            type: 'boolean',
            description:
              'Genera el PDF y devuelve su ficha (nombre y tamaño). Por defecto false: el mapa solo.',
          },
        },
        required: ['route_id'],
      },
      requiredPermissions: ['store:dispatch_routes:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return toolError(
            'No sé en qué tienda estás: abre la tienda en el panel y pide de nuevo las planillas.',
          );
        }
        const routeId = toPositiveInt(args.route_id);
        if (!routeId) {
          return toolError(
            'route_id debe ser un número entero mayor a cero.',
            'Lee la planilla con list_dispatch_routes y pasa su route_id.',
          );
        }

        try {
          const map = await dispatchRoutesService.getMapStops(routeId);
          const located = pageRows<any>(
            (map as any)?.stops ?? [],
            args,
            MAX_DETAIL_ROWS,
            MAX_DETAIL_ROWS,
          );
          const unlocated = pageRows<any>(
            (map as any)?.unlocated ?? [],
            args,
            MAX_DETAIL_ROWS,
            MAX_DETAIL_ROWS,
          );
          const payload: Record<string, unknown> = {
            planilla: `Planilla #${routeId}`,
            ...located.page,
            origen: (map as any)?.origin ?? null,
            paradas: located.rows.map((stop) => ({
              stop_id: stop.stopId ?? stop.stop_id ?? stop.id,
              sequence: stop.stop_sequence ?? stop.sequence,
              lat: stop.lat ?? stop.latitude,
              lng: stop.lng ?? stop.longitude,
              customer:
                stop.customerName ??
                stop.customer ??
                stop.customer_name ??
                null,
            })),
            entregadas: ((map as any)?.delivered ?? []).length,
            total_sin_ubicar: unlocated.page.total,
            hay_mas_sin_ubicar: unlocated.page.has_more,
            sin_ubicar: unlocated.rows.map((stop) => ({
              dispatch_note_id:
                stop.dispatchNoteId ?? stop.dispatch_note_id,
              customer_address:
                stop.customerAddress ?? stop.customer_address ?? null,
            })),
          };
          if (args.include_pdf) {
            const buffer =
              await routeFlowService.generatePdf(routeId);
            payload['pdf'] = {
              filename: `planilla-${routeId}.pdf`,
              bytes: buffer.length,
              nota: 'PDF generado en el servidor (encabezado, paradas, totales y firmas). Descárgalo desde el detalle de la planilla en el panel.',
            };
          } else {
            payload['next_step'] =
              'Repite con include_pdf=true si necesitas la ficha del PDF imprimible.';
          }
          return JSON.stringify(payload);
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No pude leer el mapa: ${info.message}`,
            'Verifica el route_id con list_dispatch_routes.',
            info.code,
          );
        }
      },
    },

    // ─── D-6: list_dispatch_notes (READ, remisiones) ─────────────────
    {
      name: 'list_dispatch_notes',
      version: '1',
      domain: 'dispatch',
      readOnly: true,
      description:
        'Lista las remisiones o muestra el detalle de una (líneas, cliente y dirección) si pasas dispatch_note_id. Úsala para «¿qué remisiones están por despachar?» o «muéstrame la remisión 101», y antes de manage_dispatch_notes o de armar paradas. No la uses para planillas de reparto (list_dispatch_routes) ni para órdenes de venta (list_orders). No tiene requisitos. Devuelve hasta 10 por página (máximo 50) con total y si hay más; el detalle trae hasta 50 líneas. Con include_stats agrega el conteo por estado.',
      parameters: {
        type: 'object',
        properties: {
          dispatch_note_id: {
            type: 'number',
            description:
              'Detalle de UNA remisión: líneas, cliente, dirección y orden vinculada.',
          },
          status: {
            type: 'string',
            enum: NOTE_STATUSES,
            description: 'Filtra el listado por estado de la remisión.',
          },
          search: {
            type: 'string',
            description:
              'Texto libre: número de remisión, cliente u orden.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description:
              'Filas por página (por defecto 10, máximo 50). En el detalle, líneas a mostrar (por defecto y máximo 50).',
          },
          offset: {
            type: 'number',
            description:
              'Solo en el detalle: desde qué línea seguir (por defecto 0).',
          },
          include_stats: {
            type: 'boolean',
            description:
              'Agrega el conteo de remisiones por estado (por defecto false).',
          },
        },
      },
      requiredPermissions: ['store:dispatch_notes:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return toolError(
            'No sé en qué tienda estás: abre la tienda en el panel y pide de nuevo las remisiones.',
          );
        }
        if (
          args.status !== undefined &&
          !NOTE_STATUSES.includes(args.status)
        ) {
          return toolError(
            `status "${args.status}" inválido. Valores válidos: ${NOTE_STATUSES.join(', ')}.`,
            'Repite list_dispatch_notes con uno de esos estados.',
          );
        }

        try {
          const noteId = toPositiveInt(args.dispatch_note_id);
          if (args.dispatch_note_id !== undefined && !noteId) {
            return toolError(
              'dispatch_note_id debe ser un número entero mayor a cero.',
              'Búscalo con list_dispatch_notes sin dispatch_note_id.',
            );
          }
          if (noteId) {
            const note = await dispatchNotesService.findOne(noteId);
            const lines = Array.isArray((note as any)?.dispatch_note_items)
              ? pageRows<any>(
                  (note as any).dispatch_note_items,
                  args,
                  MAX_DETAIL_ROWS,
                  MAX_DETAIL_ROWS,
                )
              : null;
            return JSON.stringify({
              ...(lines?.page ?? {}),
              remision: {
                ...compactNote(note),
                customer_address:
                  (note as any)?.customer_address ?? null,
                items: lines?.rows.map((line) => ({
                  product: line.product_name ?? `#${line.product_id}`,
                  quantity: toNumberOrNull(line.dispatched_quantity),
                })),
              },
              next_step:
                'Para mutarla usa manage_dispatch_notes; para subirla a una planilla usa manage_dispatch_route(add-stops).',
            });
          }

          const [result, stats] = await Promise.all([
            dispatchNotesService.findAll({
              page: Math.max(Number(args.page) || 1, 1),
              limit: Math.min(Math.max(Number(args.limit) || 10, 1), 50),
              ...(args.status ? { status: args.status } : {}),
              ...(args.search ? { search: String(args.search) } : {}),
            }),
            args.include_stats
              ? dispatchNotesService.getStats()
              : Promise.resolve(null),
          ]);
          const rows = (result.data ?? []).map(compactNote);
          const total = result.pagination?.total ?? rows.length;
          const page = Math.max(Number(args.page) || 1, 1);
          const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
          return JSON.stringify({
            resumen: `${rows.length} remisión(es) de ${total} en total`,
            ...pageInfo({
              shown: rows.length,
              total,
              offset: (page - 1) * limit,
              next: `page=${page + 1}`,
            }),
            pagina: result.pagination?.page ?? 1,
            paginas: result.pagination?.totalPages ?? 1,
            remisiones: rows,
            ...(stats ? { stats } : {}),
          });
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No pude leer las remisiones: ${info.message}`,
            'Verifica el dispatch_note_id con list_dispatch_notes sin filtros.',
            info.code,
          );
        }
      },
    },

    // ─── D-7: manage_vehicles (WRITE) ───────────────────────────────
    {
      name: 'manage_vehicles',
      version: '1',
      domain: 'dispatch',
      description:
        'Crea, edita o retira vehículos de reparto: create (placa, marca, modelo, capacidad y conductor principal), update (cambia datos o desactiva con is_active=false) y remove (elimina). Úsala para «registra la moto con placa ABC123» o «saca de servicio el camión». No la uses para armar rutas (manage_dispatch_route) ni para crear el usuario del conductor (invite_store_user). Requiere permisos de crear, editar y eliminar flota; create exige conductor principal (búscalo con list_store_users). remove solo funciona si el vehículo no está en ninguna planilla no anulada, incluidas las cerradas: si no, desactívalo. Devuelve el resumen y el vehicle_id.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: VEHICLE_ACTIONS,
            description: 'create, update o remove.',
          },
          vehicle_id: {
            type: 'number',
            description: 'ID del vehículo, de list_vehicles (requerido en update y remove).',
          },
          plate: {
            type: 'string',
            description: 'Placa, única por tienda (requerida en create).',
          },
          type: {
            type: 'string',
            enum: VEHICLE_TYPES,
            description: 'Tipo de vehículo.',
          },
          brand: { type: 'string', description: 'Marca (requerida en create).' },
          model_name: {
            type: 'string',
            description: 'Modelo (requerido en create).',
          },
          capacity_kg: {
            type: 'number',
            description: 'Capacidad en kg, mayor a 0 (requerida en create).',
          },
          capacity_units: {
            type: 'number',
            description: 'Capacidad en unidades.',
          },
          primary_driver_id: {
            type: 'number',
            description:
              'Conductor principal (usuario de la tienda, requerido en create).',
          },
          is_active: {
            type: 'boolean',
            description:
              'Activa/desactiva el vehículo (desactivar es el retiro seguro).',
          },
          notes: { type: 'string', description: 'Notas.' },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:dispatch_fleet:create',
        'store:dispatch_fleet:update',
        'store:dispatch_fleet:delete',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!VEHICLE_ACTIONS.includes(action)) {
          return previewError(
            'Flota',
            `action "${action}" inválida. Usa ${VEHICLE_ACTIONS.join(', ')}.`,
          );
        }
        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Flota',
            'No sé en qué tienda estás: abre la tienda en el panel antes de seguir.',
          );
        }

        try {
          if (action === 'create') {
            const plate = String(args.plate ?? '').trim();
            if (!plate) {
              return previewError(
                'Alta de vehículo',
                'create exige plate. Pregunta la placa a la persona.',
              );
            }
            return {
              status: 'ok',
              target: `Alta de vehículo — placa ${plate}`,
              changes: [
                ...(args.brand
                  ? [
                      {
                        field: 'brand',
                        label: 'Marca/modelo',
                        from: null,
                        to: `${args.brand} ${args.model_name ?? ''}`.trim(),
                      },
                    ]
                  : []),
                ...(args.capacity_kg !== undefined
                  ? [
                      {
                        field: 'capacity_kg',
                        label: 'Capacidad',
                        from: null,
                        to: `${args.capacity_kg} kg`,
                      },
                    ]
                  : []),
              ],
              domain: 'dispatch',
            };
          }

          const vehicleId = toPositiveInt(args.vehicle_id);
          if (!vehicleId) {
            return previewError(
              'Flota',
              `${action} exige vehicle_id. Lo trae la planilla (list_dispatch_routes) o la pantalla de Flota.`,
            );
          }
          const vehicle = await vehiclesService.findOne(vehicleId);
          const label = `Vehículo ${(vehicle as any)?.plate ?? `#${vehicleId}`}`;
          if (action === 'remove') {
            return {
              status: 'warning',
              target: `Retiro — ${label}`,
              changes: [
                {
                  field: 'vehicle',
                  label: 'Vehículo',
                  from: (vehicle as any)?.plate ?? `#${vehicleId}`,
                  to: 'retirado',
                },
              ],
              message:
                'Si el vehículo está en alguna planilla no anulada (incluso cerrada), el retiro se rechaza: desactívalo con update y is_active=false.',
              domain: 'dispatch',
            };
          }
          const fields = [
            'plate',
            'type',
            'brand',
            'model_name',
            'capacity_kg',
            'capacity_units',
            'primary_driver_id',
            'is_active',
            'notes',
          ].filter((field) => args[field] !== undefined);
          if (!fields.length) {
            return previewError(
              label,
              'update exige al menos un campo: pregunta a la persona qué cambiar.',
            );
          }
          return {
            status: 'ok',
            target: `Edición — ${label}`,
            changes: fields.map((field) => ({
              field,
              label: field,
              from: (vehicle as any)?.[field] ?? null,
              to: args[field],
            })),
            domain: 'dispatch',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Flota', info.message);
        }
      },
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return toolError(
            'No sé en qué tienda estás: abre la tienda en el panel antes de cambiar la flota.',
          );
        }
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            const checked = toValidatedDto(CreateVehicleDto, {
              ...(args.plate ? { plate: String(args.plate) } : {}),
              ...(args.type ? { type: String(args.type) } : {}),
              ...(args.brand ? { brand: String(args.brand) } : {}),
              ...(args.model_name
                ? { model_name: String(args.model_name) }
                : {}),
              ...(args.capacity_kg !== undefined
                ? { capacity_kg: Number(args.capacity_kg) }
                : {}),
              ...(args.capacity_units !== undefined
                ? { capacity_units: Number(args.capacity_units) }
                : {}),
              ...(args.primary_driver_id !== undefined
                ? { primary_driver_id: Number(args.primary_driver_id) }
                : {}),
              ...(args.is_active !== undefined
                ? { is_active: Boolean(args.is_active) }
                : {}),
              ...(args.notes ? { notes: String(args.notes) } : {}),
            });
            if (!checked.ok) {
              return toolError(
                checked.message,
                'Corrige esos datos; el conductor se busca con list_store_users.',
              );
            }
            const created = await vehiclesService.create(checked.dto);
            return JSON.stringify({
              resumen: `Vehículo placa ${(created as any)?.plate} dado de alta (#${(created as any)?.id}).`,
              vehicle_id: (created as any)?.id,
              ...(await vehicleNow(Number((created as any)?.id))),
            });
          }

          const vehicleId = toPositiveInt(args.vehicle_id);
          if (!vehicleId) {
            return toolError(
              `${action} exige vehicle_id.`,
              'Lo trae la planilla (list_dispatch_routes) o la pantalla de Flota.',
            );
          }
          // Re-verificación: el vehículo pudo cambiar tras el preview.
          const current = await vehiclesService.findOne(vehicleId);
          const label = `Vehículo ${(current as any)?.plate ?? `#${vehicleId}`}`;

          if (action === 'remove') {
            await vehiclesService.remove(vehicleId);
            return JSON.stringify({
              resumen: `${label}: vehículo retirado de la flota.`,
              vehicle_id: vehicleId,
              ...confirmGone(await readBack(
                () => stillExists(() => vehiclesService.findOne(vehicleId)),
                (fresh) => fresh,
                'list_dispatch_routes',
              )),
            });
          }
          if (action === 'update') {
            const checked = toValidatedDto(UpdateVehicleDto, {
              ...(args.plate !== undefined
                ? { plate: String(args.plate) }
                : {}),
              ...(args.type !== undefined
                ? { type: String(args.type) }
                : {}),
              ...(args.brand !== undefined
                ? { brand: String(args.brand) }
                : {}),
              ...(args.model_name !== undefined
                ? { model_name: String(args.model_name) }
                : {}),
              ...(args.capacity_kg !== undefined
                ? { capacity_kg: Number(args.capacity_kg) }
                : {}),
              ...(args.capacity_units !== undefined
                ? { capacity_units: Number(args.capacity_units) }
                : {}),
              ...(args.primary_driver_id !== undefined
                ? { primary_driver_id: Number(args.primary_driver_id) }
                : {}),
              ...(args.is_active !== undefined
                ? { is_active: Boolean(args.is_active) }
                : {}),
              ...(args.notes !== undefined
                ? { notes: String(args.notes) }
                : {}),
            });
            if (!checked.ok) {
              return toolError(
                checked.message,
                'Corrige esos datos y vuelve a proponer update.',
              );
            }
            await vehiclesService.update(vehicleId, checked.dto);
            return JSON.stringify({
              resumen: `${label}: vehículo actualizado.`,
              vehicle_id: vehicleId,
              ...(await vehicleNow(vehicleId)),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa ${VEHICLE_ACTIONS.join(', ')}.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            `No pude gestionar el vehículo: ${info.message}`,
            action === 'remove'
              ? 'Si está en alguna planilla no anulada, desactívalo con update y is_active=false en vez de retirarlo.'
              : 'Revisa en la pantalla de Flota cómo quedó antes de repetir nada; el conductor se busca con list_store_users.',
            info.code,
          );
        }
      },
    },
  ];
}
