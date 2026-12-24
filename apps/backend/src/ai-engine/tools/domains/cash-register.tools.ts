import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { readBack } from './read-back';
import { SessionsService } from '../../../domains/store/cash-registers/sessions/sessions.service';
import { MovementsService } from '../../../domains/store/cash-registers/movements/movements.service';
import { CloseSessionDto } from '../../../domains/store/cash-registers/dto/close-session.dto';
import {
  buildDiscrepancySignal,
  DISCREPANCY_ACK_PARAMETERS,
  discrepancyPreviewMessage,
  DiscrepancySignal,
  exceedsTolerance,
  moneyTolerance,
  readDiscrepancyAck,
} from '../discrepancy-signal';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';
import { withReadMany } from '../read-many';

/**
 * Familia cash-register de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `SessionsService` y `MovementsService`; sin SQL
 * directo. El scope tenant lo resuelven los servicios (StorePrismaService).
 *
 * Cadena: get_active_cash_session/list_cash_sessions (lecturas
 * habilitantes) → open_cash_session → record_cash_movement →
 * close_cash_session. Análisis de un cierre (solo lectura):
 * list_cash_sessions → get_cash_session_close_report →
 * list_cash_session_movements. El cierre es irreversible en la práctica (la sesión
 * cerrada no se reabre): el preview lo marca como `warning` y el flag
 * `irreversible: true` le da su confirmación propia dentro de planes
 * aprobados.
 *
 * Permisos verificados en `sessions.controller.ts`.
 */

export interface CashRegisterToolDeps {
  sessionsService: SessionsService;
  movementsService: MovementsService;
}

const PERM_READ = 'store:cash_registers:read';
const PERM_OPEN = 'store:cash_registers:open_session';
const PERM_CLOSE = 'store:cash_registers:close_session';
const PERM_MOVEMENTS = 'store:cash_registers:movements';

/** QUI-1171 — textos del cierre ciego: nunca nombran montos. */
const BLIND_CLOSE_PREVIEW_MESSAGE =
  'Irreversible: la sesión cerrada no se reabre. Cierre de caja ciego activo: se cierra con el efectivo contado, sin mostrar el esperado ni la diferencia.';
const BLIND_CLOSE_REPORT_NEXT_STEP =
  'No estimes ni reconstruyas el esperado con otras lecturas. Cuando la caja se cierre, el reporte completo se consulta en Cajas registradoras.';
export const BLIND_CLOSE_MOVEMENTS_MESSAGE =
  'El cierre de caja ciego está activo: los movimientos y las ventas de una caja abierta no se muestran. Cuando la caja se cierre, el detalle queda en Cajas registradoras y llega por correo al dueño.';
const BLIND_CLOSE_DONE_NEXT_STEP =
  'Caja cerrada. Con el cierre de caja ciego activo no se muestran el esperado ni la diferencia: no los calcules ni los pidas. El detalle queda en Cajas registradoras y llega por correo al dueño.';

/**
 * Vocabulario de operación con el que la gente pide revisar un cierre
 * ("no me dio", "me faltó plata", "descuadre"). El router B es léxico sobre
 * nombre/descripción/sinónimos y los nombres de las tools están en inglés:
 * sin estos términos, "me ayudas a analizar un cierre de caja que no me
 * dio?" empataba con herramientas fiscales y de contabilidad y las lecturas
 * de caja podían quedar fuera del top-K12. Solo lecturas: la jerga de
 * análisis no debe empujar escrituras al working set.
 */
const CASH_ANALYSIS_SYNONYMS = [
  'analizar cierre de caja',
  'revisar cierre de caja',
  'arqueo de caja',
  'cuadre de caja',
  'descuadre de caja',
  'la caja no me dio',
  'no cuadra la caja',
  'faltante de caja',
  'sobrante de caja',
  'diferencia de caja',
  'plata del cajon',
  'efectivo esperado contado declarado',
  'turno de caja',
];

/** Techo de filas por lectura: el modelo pagina, no recibe la sesión entera. */
const MAX_OUTFLOWS = 50;

const SESSION_STATUSES = ['open', 'closed', 'suspended'] as const;
const MOVEMENT_TYPES = ['cash_in', 'cash_out'] as const;

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'cash-register'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'cash-register',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function clampLimit(value: unknown, fallback = 10): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

function clampPage(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function toPositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function isDateOnly(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

/** Campos de una sesión que sirven para responder y seguir. */
const SESSION_FIELDS = [
  'id',
  'status',
  'cash_register_id',
  'register',
  'opened_by',
  'opened_by_user',
  'closed_by_user',
  'opened_at',
  'closed_at',
  'opening_amount',
  'expected_closing_amount',
  'actual_closing_amount',
  'difference',
  'closing_notes',
  'pending_orders_tracking_enabled',
] as const;

function sessionView(row: Record<string, any>): Record<string, any> {
  const view: Record<string, any> = {};
  for (const key of SESSION_FIELDS) {
    if (row[key] !== undefined) view[key] = row[key];
  }
  if (view.register) {
    const { id, name, code, location_id } = view.register;
    view.register = { id, name, code, location_id };
  }
  return view;
}

/** Partes del arqueo que repiten otras cifras: solo con detail=true. */
const REPORT_DETAIL_SECTIONS = [
  'consolidated',
  'cash_breakdown',
  'sales',
  'products_sold',
] as const;

function sessionLabel(s: Record<string, any>): string {
  const register =
    s.register?.name !== undefined ? ` — ${s.register.name}` : '';
  return `sesión #${s.id}${register}`;
}

/** Moneda de las cifras de caja: las sesiones no guardan moneda propia. */
const CASH_CURRENCY = 'COP';

const CASH_SHORTAGE_CAUSES = [
  'Órdenes canceladas o anuladas que no se registraron en la caja.',
  'Reembolsos o devoluciones en efectivo que no se registraron.',
  'Salidas de efectivo sin registrar: pagos a proveedores o domiciliarios, retiros o gastos menores.',
  'Pagos cobrados con tarjeta o transferencia que quedaron como efectivo, o al revés.',
  'Ventas hechas por fuera del sistema o sin registrar.',
  'Error de conteo: billetes, monedas o la base inicial.',
];

const CASH_SURPLUS_CAUSES = [
  'Ventas en efectivo que no se registraron en el sistema.',
  'Entradas de efectivo sin registrar (abonos, cambio que se trajo, préstamos).',
  'Pagos en efectivo que quedaron registrados como tarjeta o transferencia.',
  'Base inicial mal contada al abrir la caja.',
  'Cambio que no se le entregó a algún cliente.',
];

const CASH_SHORTAGE_QUESTIONS = [
  '¿Sabes a qué se debe la diferencia?',
  '¿Se pagó algo en efectivo desde la caja (proveedor, domiciliario, un gasto) sin registrarlo?',
  '¿Hubo alguna venta anulada, devolución o reembolso en efectivo durante el turno?',
  '¿Algún pago con tarjeta o transferencia pudo quedar como efectivo?',
];

const CASH_SURPLUS_QUESTIONS = [
  '¿Sabes a qué se debe la diferencia?',
  '¿Hubo alguna venta en efectivo que no se alcanzó a registrar?',
  '¿Entró dinero a la caja sin registrarlo, por ejemplo un abono o cambio?',
  '¿Algún pago en efectivo pudo quedar registrado como tarjeta o transferencia?',
];

const DISCREPANCY_MISSING_REASON =
  'Falta el motivo de la diferencia: pregúntale a la persona, con sus palabras, a qué se debe (o si decidió continuar sin saberlo) y pásalo en discrepancy_reason. No lo inventes.';

function formatCashAmount(value: number): string {
  return `$${(Math.round(Math.abs(value) * 100) / 100).toLocaleString('es-CO', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

/** Línea que queda en las notas del cierre cuando hubo diferencia revisada. */
function discrepancyClosingLine(
  signal: DiscrepancySignal,
  reason: string,
): string {
  const kind = signal.direction === 'shortage' ? 'faltante' : 'sobrante';
  return `Diferencia de arqueo (${kind} de ${formatCashAmount(signal.difference)}): ${reason}`;
}

export function createCashRegisterTools(
  deps: CashRegisterToolDeps,
): RegisteredTool[] {
  function activeSession(session: unknown, detail: unknown) {
    const row = (session ?? null) as Record<string, any> | null;
    return { session: row && detail !== true ? sessionView(row) : row };
  }

  async function loadSession(id: number): Promise<Record<string, any> | null> {
    try {
      const found = await deps.sessionsService.findOne(id);
      return (found ?? null) as unknown as Record<string, any> | null;
    } catch {
      return null;
    }
  }

  /**
   * QUI-1171 — «Cierre de caja ciego». Si el ajuste no se puede leer se asume
   * activo: es preferible cerrar sin mostrar montos que filtrar el esperado.
   */
  async function readBlindClose(): Promise<boolean> {
    try {
      return await deps.sessionsService.isBlindClose();
    } catch {
      return true;
    }
  }

  /**
   * Pre-verificación guiada del arqueo. Fail-open: si el esperado no se puede
   * leer, el cierre sigue como siempre — la compuerta acompaña, no protege.
   */
  async function loadCashDiscrepancy(
    id: number,
    actual: number,
  ): Promise<DiscrepancySignal | null> {
    let expected: number;
    try {
      const summary = await deps.sessionsService.getCashSummary(id);
      expected = Number(summary?.expected_cash_total);
    } catch {
      return null;
    }
    if (!Number.isFinite(expected)) return null;
    const tolerance = moneyTolerance(expected);
    if (!exceedsTolerance(actual - expected, tolerance)) return null;
    const shortage = actual < expected;
    return buildDiscrepancySignal({
      process: 'cash_close',
      unit: CASH_CURRENCY,
      expected,
      actual,
      tolerance,
      subject: 'Arqueo de la caja',
      causes_to_check: shortage ? CASH_SHORTAGE_CAUSES : CASH_SURPLUS_CAUSES,
      reads_to_run: [
        'get_cash_session_close_report',
        'list_cash_session_movements',
        'list_orders',
      ],
      guide_questions: shortage
        ? CASH_SHORTAGE_QUESTIONS
        : CASH_SURPLUS_QUESTIONS,
    });
  }

  async function loadPendingOrdersBlock(sessionId: number) {
    const pending = await deps.sessionsService.getPendingOrders(sessionId, {
      limit: 100,
      page: 1,
    });
    const count = Number(pending.count ?? 0);
    if (count <= 0) return null;
    return {
      data: pending.data ?? [],
      count,
      fingerprint: pending.fingerprint,
      ...(count > 100
        ? {
            pagination: {
              page: Number(pending.page ?? 1),
              limit: Number(pending.limit ?? 100),
              total_pages: Math.ceil(count / 100),
            },
          }
        : {}),
    };
  }

  function pendingOrdersNextStep(): string {
    return 'Gestiona las órdenes pendientes para usar pending_decision="resolved", o elige explícitamente pending_decision="override" con un motivo y el fingerprint actual.';
  }

  function pendingOrdersMessage(
    pending: NonNullable<Awaited<ReturnType<typeof loadPendingOrdersBlock>>>,
  ): string {
    const orders = pending.data
      .map((order: Record<string, any>) =>
        order.order_number
          ? `${order.order_number} (#${order.id})`
          : `#${order.id}`,
      )
      .join(', ');
    return `No se puede cerrar la caja: hay ${pending.count} orden(es) pendiente(s)${orders ? ` (${orders})` : ''}. Fingerprint: ${pending.fingerprint}. ${pendingOrdersNextStep()}`;
  }

  function validatePendingDecision(args: Record<string, any>): string | null {
    const decision = args.pending_decision;
    if (decision === undefined) return null;
    if (decision !== 'resolved' && decision !== 'override') {
      return 'pending_decision inválida: elige "resolved" o "override".';
    }
    if (
      typeof args.pending_fingerprint !== 'string' ||
      !args.pending_fingerprint.trim()
    ) {
      return 'pending_fingerprint es obligatorio para una decisión explícita.';
    }
    if (
      decision === 'override' &&
      (typeof args.override_reason !== 'string' || !args.override_reason.trim())
    ) {
      return 'override_reason es obligatorio para elegir override.';
    }
    if (
      args.override_reason !== undefined &&
      typeof args.override_reason !== 'string'
    ) {
      return 'override_reason debe ser texto.';
    }
    return null;
  }

  return withReadMany([
    // ─── get_active_cash_session (READ) ──────────────────────────
    {
      name: 'get_active_cash_session',
      version: '1',
      domain: 'cash-register',
      readOnly: true,
      mergedInto: {
        tool: 'get_cash_session_status',
        preset: { view: 'open_session' },
        when: (args) => args.view === 'open_session',
      },
      description:
        'Dice si hay una caja abierta y muestra su sesión: caja, quién la abrió, base y hora. Úsala para «¿hay caja abierta?» o antes de record_cash_movement y close_cash_session. No la uses para el efectivo esperado de hoy (get_cash_session_status) ni para el historial de turnos (list_cash_sessions). No tiene requisitos. Devuelve en session solo la abierta más reciente, o null; si puede haber varias cajas abiertas, míralas con list_cash_sessions y status=open.',
      parameters: {
        type: 'object',
        properties: {
          user_id: {
            type: 'number',
            description:
              'Solo la sesión abierta por este usuario (opcional).',
          },
          detail: {
            type: 'boolean',
            description: 'Trae la sesión completa (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_READ],
      discovery: {
        synonyms: CASH_ANALYSIS_SYNONYMS,
        dependencies: ['get_cash_session_close_report'],
      },
      handler: guard(async (args) => {
        if (args.user_id !== undefined) {
          const user_id = toPositiveInt(args.user_id);
          if (user_id === null) {
            return {
              error: `user_id inválido: ${String(args.user_id)}.`,
              next_step: 'Pasa el ID numérico del usuario u omítelo.',
            };
          }
          const session = await deps.sessionsService.getActiveSession(user_id);
          return activeSession(session, args.detail);
        }
        const session = await deps.sessionsService.getActiveSession();
        return activeSession(session, args.detail);
      }),
    },

    // ─── list_cash_sessions (READ) ───────────────────────────────
    {
      name: 'list_cash_sessions',
      version: '1',
      domain: 'cash-register',
      readOnly: true,
      description:
        'Lista las sesiones de caja (turnos) con sus aperturas y cierres. Úsala para «muéstrame los cierres de caja de esta semana» o para ubicar el cierre que la persona quiere revisar antes de get_cash_session_close_report. No la uses para saber cómo va la caja de hoy (get_cash_session_status) ni para ver los movimientos de un turno (list_cash_session_movements). No tiene requisitos. Devuelve en data cada sesión con caja, usuarios, fechas, base, esperado, contado y diferencia, más el total y has_more. Ejemplo: {"status":"closed","date_from":"2026-03-01","date_to":"2026-03-07"}',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [...SESSION_STATUSES],
            description: 'Estado de la sesión.',
          },
          cash_register_id: {
            type: 'number',
            description: 'ID de la caja (sale de list_cash_registers).',
          },
          date_from: { type: 'string', description: 'Desde (YYYY-MM-DD).' },
          date_to: { type: 'string', description: 'Hasta (YYYY-MM-DD).' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 10, máx 100).',
          },
        },
      },
      requiredPermissions: [PERM_READ],
      discovery: {
        synonyms: CASH_ANALYSIS_SYNONYMS,
        dependencies: [
          'get_cash_session_close_report',
          'list_cash_session_movements',
        ],
      },
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (
          typeof args.status === 'string' &&
          (SESSION_STATUSES as readonly string[]).includes(args.status)
        ) {
          query.status = args.status;
        }
        if (args.cash_register_id !== undefined) {
          const register_id = toPositiveInt(args.cash_register_id);
          if (register_id === null) {
            return {
              error: `cash_register_id inválido: ${String(args.cash_register_id)}.`,
              next_step: 'Pasa el ID numérico de la caja.',
            };
          }
          query.cash_register_id = register_id;
        }
        for (const key of ['date_from', 'date_to']) {
          if (args[key] !== undefined) {
            if (!isDateOnly(args[key])) {
              return {
                error: `${key} inválido: ${String(args[key])}.`,
                next_step: 'Usa formato YYYY-MM-DD.',
              };
            }
            query[key] = args[key];
          }
        }
        const result = (await deps.sessionsService.findAll(
          query as any,
        )) as unknown as { data?: Record<string, any>[]; meta?: any };
        const data = (result.data ?? []).map(sessionView);
        const page = pageInfo({
          shown: data.length,
          total: Number(result.meta?.total ?? data.length),
          offset: (query.page - 1) * query.limit,
          next: `page=${query.page + 1}`,
        });
        return {
          summary: `${page.total} sesión(es) de caja`,
          data,
          meta: result.meta,
          ...page,
        };
      }),
    },

    // ─── get_cash_session_close_report (READ) ────────────────────
    {
      name: 'get_cash_session_close_report',
      version: '1',
      domain: 'cash-register',
      readOnly: true,
      description:
        'Muestra el arqueo de una sesión de caja: efectivo esperado contra contado y su faltante o sobrante. Úsala para «el cierre de ayer no me dio» o «¿por qué falta plata en la caja?». No la uses para listar turnos (list_cash_sessions) ni para ver movimiento por movimiento (list_cash_session_movements). Requiere el id de la sesión (búscalo con list_cash_sessions); con cierre de caja ciego solo sirve para sesiones ya cerradas. Devuelve efectivo, ventas por medio de pago, entradas y salidas con su motivo (hasta 50 de cada una), ventas, devoluciones, descuentos, saldo por cobrar e integridad; detail=true agrega el consolidado y el desglose. Las cifras son las del sistema: no las recalcules.',
      parameters: {
        type: 'object',
        properties: {
          session_id: {
            type: 'number',
            description: 'ID de la sesión de caja a revisar.',
          },
          detail: {
            type: 'boolean',
            description:
              'Agrega el consolidado, el desglose del efectivo y los productos vendidos (por defecto false).',
          },
        },
        required: ['session_id'],
      },
      requiredPermissions: [PERM_READ],
      discovery: {
        synonyms: CASH_ANALYSIS_SYNONYMS,
        dependencies: ['list_cash_sessions', 'list_cash_session_movements'],
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args.session_id);
        if (id === null) {
          return {
            error: `session_id inválido: ${String(args.session_id)}.`,
            next_step:
              'Ubica la sesión con list_cash_sessions y pasa su ID numérico.',
          };
        }
        let report: Record<string, any>;
        try {
          report = (await deps.sessionsService.getCloseReport(
            id,
          )) as unknown as Record<string, any>;
        } catch (error: any) {
          // QUI-1171 — caja abierta con cierre ciego: se niega igual que el
          // 403 de cash-summary, sin cifras parciales.
          if (error?.errorCode === 'CASH_SESSION_BLIND_CLOSE_001') {
            return {
              error: toolErrorMessage(error),
              next_step: BLIND_CLOSE_REPORT_NEXT_STEP,
            };
          }
          throw error;
        }
        const outflows: unknown[] = Array.isArray(report?.outflows)
          ? report.outflows
          : [];
        const inflows: unknown[] = Array.isArray(report?.inflows)
          ? report.inflows
          : [];
        const body: Record<string, any> = { ...report };
        const omitted: string[] = [];
        if (args.detail !== true) {
          for (const section of REPORT_DETAIL_SECTIONS) {
            if (body[section] === undefined) continue;
            delete body[section];
            omitted.push(section);
          }
        }
        return {
          ...body,
          ...(omitted.length ? { secciones_con_detail: omitted } : {}),
          ...(inflows.length > MAX_OUTFLOWS
            ? {
                inflows: inflows.slice(0, MAX_OUTFLOWS),
                inflows_total: inflows.length,
                inflows_truncated: true,
                next_step:
                  'Hay más entradas de efectivo: léelas por páginas con list_cash_session_movements.',
              }
            : {}),
          outflows: outflows.slice(0, MAX_OUTFLOWS),
          ...(outflows.length > MAX_OUTFLOWS
            ? {
                outflows_total: outflows.length,
                outflows_truncated: true,
                next_step:
                  'Hay más salidas de efectivo: léelas por páginas con list_cash_session_movements.',
              }
            : {}),
        };
      }),
    },

    // ─── list_cash_session_movements (READ) ──────────────────────
    {
      name: 'list_cash_session_movements',
      version: '1',
      domain: 'cash-register',
      readOnly: true,
      description:
        'Lista en orden los movimientos de una sesión de caja: ventas, ingresos, egresos, reembolsos y anulaciones. Úsala para «¿qué salió de la caja?» o para hallar el movimiento que explica un faltante o sobrante. No la uses para el arqueo consolidado (get_cash_session_close_report) ni para registrar un movimiento (record_cash_movement). Requiere el id de la sesión; con cierre de caja ciego no muestra los de una sesión sin cerrar. Devuelve en data método de pago, monto, orden y quién lo registró, por páginas, con el total y has_more.',
      parameters: {
        type: 'object',
        properties: {
          session_id: {
            type: 'number',
            description: 'ID de la sesión de caja.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 20, máx 100).',
          },
        },
        required: ['session_id'],
      },
      requiredPermissions: [PERM_MOVEMENTS],
      discovery: {
        synonyms: CASH_ANALYSIS_SYNONYMS,
        dependencies: ['get_cash_session_close_report'],
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args.session_id);
        if (id === null) {
          return {
            error: `session_id inválido: ${String(args.session_id)}.`,
            next_step:
              'Ubica la sesión con list_cash_sessions y pasa su ID numérico.',
          };
        }
        // QUI-1171 — caja no cerrada con cierre ciego: los movimientos (ventas,
        // reembolsos) permitirían reconstruir el esperado; se niegan igual que
        // el reporte. Falla cerrado si el ajuste no se puede leer.
        const session = await loadSession(id);
        if (session && session.status !== 'closed' && (await readBlindClose())) {
          return {
            error: BLIND_CLOSE_MOVEMENTS_MESSAGE,
            next_step: BLIND_CLOSE_REPORT_NEXT_STEP,
          };
        }
        const page = clampPage(args.page);
        const limit = clampLimit(args.limit, 20);
        const rows = (await deps.movementsService.findBySession(
          id,
        )) as unknown as Record<string, any>[];
        const all = Array.isArray(rows) ? rows : [];
        const total_pages = Math.max(1, Math.ceil(all.length / limit));
        return {
          session_id: id,
          data: all.slice((page - 1) * limit, page * limit),
          meta: { total: all.length, page, limit, total_pages },
          has_more: page < total_pages,
        };
      }),
    },

    // ─── open_cash_session (WRITE) ───────────────────────────────
    {
      name: 'open_cash_session',
      version: '1',
      domain: 'cash-register',
      description:
        'Abre la caja con su base inicial en efectivo. Úsala para «abre la caja con 200.000» o cuando un cobro pida caja abierta. No la uses para cerrar el turno (close_cash_session) ni para meter o sacar plata de una caja ya abierta (record_cash_movement). Requiere una caja activa sin sesión abierta, que tú no tengas otra sesión abierta o suspendida y, si la tienda descuenta por la bodega de la caja, que la caja tenga bodega (se asigna en Finanzas › Cajas). Devuelve el id de la sesión, la caja, la base y el estado. Ejemplo: {"cash_register_id":2,"opening_amount":200000}',
      parameters: {
        type: 'object',
        properties: {
          cash_register_id: { type: 'number', description: 'ID de la caja (sale de list_cash_registers).' },
          opening_amount: {
            type: 'number',
            description: 'Base inicial en efectivo (cero o más).',
          },
        },
        required: ['cash_register_id', 'opening_amount'],
      },
      requiredPermissions: [PERM_OPEN],
      requiresConfirmation: true,
      preview: async (args) => {
        const register_id = toPositiveInt(args?.cash_register_id);
        if (register_id === null) {
          return previewError(
            'Abrir caja',
            'El id de la caja no es válido: las cajas se ven en Finanzas › Cajas o en list_cash_sessions.',
          );
        }
        const opening = Number(args?.opening_amount);
        if (!Number.isFinite(opening) || opening < 0) {
          return previewError(
            'Abrir caja',
            'La base inicial debe ser un número mayor o igual que cero.',
          );
        }
        return {
          status: 'ok',
          target: `Abrir caja #${register_id} con base $${opening}`,
          changes: [
            {
              field: 'cash_register_id',
              label: 'Caja',
              from: null,
              to: `#${register_id}`,
            },
            {
              field: 'opening_amount',
              label: 'Base inicial',
              from: null,
              to: opening,
            },
          ],
          domain: 'cash-register',
        };
      },
      handler: guard(async (args) => {
        const register_id = toPositiveInt(args?.cash_register_id);
        if (register_id === null) {
          return {
            error: 'cash_register_id inválido.',
            next_step: 'Pasa el ID numérico de la caja.',
          };
        }
        const opening = Number(args?.opening_amount);
        if (!Number.isFinite(opening) || opening < 0) {
          return {
            error: 'opening_amount debe ser mayor o igual que cero.',
            next_step: 'Pasa la base inicial en efectivo.',
          };
        }
        const opened = await deps.sessionsService.openSession({
          cash_register_id: register_id,
          opening_amount: opening,
        } as any);
        const row = opened as unknown as Record<string, any>;
        return {
          resumen: `${sessionLabel(row)} abierta con base $${opening}.`,
          session_id: row.id,
          resultado: sessionView(row),
          ...(await readBack(
            () => deps.sessionsService.findOne(row.id),
            (saved: any) => ({
              estado: saved.status,
              caja: saved.register?.name ?? null,
              base: Number(saved.opening_amount),
            }),
            'get_cash_session_status',
          )),
        };
      }),
    },

    // ─── close_cash_session (WRITE, irreversible) ────────────────
    {
      name: 'close_cash_session',
      version: '1',
      domain: 'cash-register',
      description:
        'Cierra una sesión de caja con el efectivo contado. Úsala para «cierra la caja, conté 850.000». No la uses para ver el arqueo (get_cash_session_close_report) ni para sacar plata sin cerrar (record_cash_movement). Requiere una sesión abierta (get_cash_session_status), decidir las órdenes pendientes y no tener reembolsos ni pagos sin su movimiento de caja. IRREVERSIBLE: no se reabre y el descuadre queda registrado. Si el conteo no coincide, el cierre no se propone hasta revisar la diferencia con la persona; luego reintenta con discrepancy_reviewed=true y el motivo en discrepancy_reason. Con cierre de caja ciego no hay comparación: se cierra solo con el conteo, sin esperado ni diferencia, y no se pide volver a contar. Devuelve el resumen del cierre. Ejemplo: {"session_id":12,"actual_closing_amount":850000}',
      parameters: {
        type: 'object',
        properties: {
          session_id: {
            type: 'number',
            description: 'ID de la sesión abierta.',
          },
          actual_closing_amount: {
            type: 'number',
            description: 'Efectivo contado en el arqueo.',
          },
          closing_notes: {
            type: 'string',
            description: 'Notas del cierre (opcional).',
          },
          pending_decision: {
            type: 'string',
            enum: ['resolved', 'override'],
            description:
              'Decisión explícita del usuario sobre órdenes pendientes: resolved solo después de gestionarlas, u override para cerrar con excepción. No inventes ni elijas esta decisión por el usuario.',
          },
          pending_fingerprint: {
            type: 'string',
            description:
              'Fingerprint actual de las órdenes pendientes, requerido junto con una decisión explícita. No lo inventes; obténlo del resultado de pendientes.',
          },
          override_reason: {
            type: 'string',
            description:
              'Motivo escrito o confirmado por el usuario, requerido para pending_decision="override". No inventes el motivo.',
          },
          ...DISCREPANCY_ACK_PARAMETERS,
        },
        required: ['session_id', 'actual_closing_amount'],
      },
      requiredPermissions: [PERM_CLOSE],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.session_id);
        if (id === null) {
          return previewError(
            'Cerrar caja',
            'El id de la sesión no es válido: consíguelo con get_cash_session_status (view=open_session).',
          );
        }
        const actual = Number(args?.actual_closing_amount);
        if (!Number.isFinite(actual) || actual < 0) {
          return previewError(
            'Cerrar caja',
            'El efectivo contado debe ser un número mayor o igual que cero.',
          );
        }
        const decisionError = validatePendingDecision(args ?? {});
        if (decisionError) return previewError('Cerrar caja', decisionError);
        const session = await loadSession(id);
        if (!session) {
          return previewError(
            `Sesión #${id}`,
            'La sesión no existe en esta tienda: búscala con list_cash_sessions.',
          );
        }
        if (session.status !== 'open') {
          return previewError(
            sessionLabel(session),
            `Solo se puede cerrar desde open; está en "${session.status}". Mira la caja abierta con get_cash_session_status (view=open_session).`,
          );
        }
        if (
          session.pending_orders_tracking_enabled === true &&
          args?.pending_decision === undefined
        ) {
          const pending = await loadPendingOrdersBlock(id);
          if (pending) {
            return previewError(
              sessionLabel(session),
              pendingOrdersMessage(pending),
            );
          }
        }
        const blindClose = await readBlindClose();
        const discrepancy = blindClose
          ? null
          : await loadCashDiscrepancy(id, actual);
        const ack = readDiscrepancyAck(args);
        if (discrepancy && !ack.reviewed) {
          return {
            ...previewError(
              sessionLabel(session),
              discrepancyPreviewMessage(discrepancy),
            ),
            discrepancy,
          };
        }
        if (discrepancy && !ack.reason) {
          return {
            ...previewError(sessionLabel(session), DISCREPANCY_MISSING_REASON),
            discrepancy,
          };
        }
        const discrepancyChanges =
          discrepancy && ack.reason
            ? [
                {
                  field: 'difference',
                  label:
                    discrepancy.direction === 'shortage'
                      ? 'Faltante'
                      : 'Sobrante',
                  from: discrepancy.expected,
                  to: discrepancy.actual,
                },
                {
                  field: 'discrepancy_reason',
                  label: 'Motivo de la diferencia',
                  from: null,
                  to: ack.reason,
                },
              ]
            : [];
        const decisionChanges = [
          ...(args?.pending_decision !== undefined
            ? [
                {
                  field: 'pending_decision',
                  label: 'Decisión sobre órdenes pendientes',
                  from: null,
                  to: args.pending_decision,
                },
              ]
            : []),
          ...(args?.override_reason !== undefined
            ? [
                {
                  field: 'override_reason',
                  label: 'Motivo de excepción',
                  from: null,
                  to: args.override_reason,
                },
              ]
            : []),
        ];
        return {
          status: 'warning',
          target: `Cerrar ${sessionLabel(session)} con arqueo $${actual}`,
          changes: [
            { field: 'status', label: 'Estado', from: 'open', to: 'closed' },
            {
              field: 'actual_closing_amount',
              label: 'Arqueo',
              from: null,
              to: actual,
            },
            ...decisionChanges,
            ...discrepancyChanges,
          ],
          message: blindClose
            ? BLIND_CLOSE_PREVIEW_MESSAGE
            : 'Irreversible: la sesión cerrada no se reabre y el descuadre queda registrado.',
          domain: 'cash-register',
        };
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args?.session_id);
        if (id === null) {
          return {
            error: 'session_id inválido.',
            next_step: 'Consíguelo con get_cash_session_status (view=open_session).',
          };
        }
        const actual = Number(args?.actual_closing_amount);
        if (!Number.isFinite(actual) || actual < 0) {
          return {
            error: 'actual_closing_amount debe ser mayor o igual que cero.',
            next_step: 'Pasa el efectivo contado en el arqueo.',
          };
        }
        const decisionError = validatePendingDecision(args ?? {});
        if (decisionError) {
          return {
            error: decisionError,
            next_step:
              'Usa resolved u override con el fingerprint actual; override además requiere un motivo escrito por el usuario.',
          };
        }
        const session = await loadSession(id);
        if (!session) {
          return {
            error: `La sesión #${id} no existe.`,
            next_step: 'Elige una sesión existente con list_cash_sessions.',
          };
        }
        if (session.status !== 'open') {
          return {
            error: `${sessionLabel(session)} ya no está abierta (está en "${session.status}").`,
            next_step: 'Lee la sesión activa con get_cash_session_status (view=open_session).',
          };
        }
        if (
          session.pending_orders_tracking_enabled === true &&
          args?.pending_decision === undefined
        ) {
          const pending = await loadPendingOrdersBlock(id);
          if (pending) {
            return {
              error: pendingOrdersMessage(pending),
              next_step: pendingOrdersNextStep(),
              pending_orders: pending.data,
              count: pending.count,
              fingerprint: pending.fingerprint,
              ...(pending.pagination ? { pagination: pending.pagination } : {}),
            };
          }
        }
        const blindClose = await readBlindClose();
        const discrepancy = blindClose
          ? null
          : await loadCashDiscrepancy(id, actual);
        const ack = readDiscrepancyAck(args);
        if (discrepancy && !ack.reviewed) {
          return {
            error: discrepancyPreviewMessage(discrepancy),
            discrepancy,
            next_step:
              'Acompaña a la persona a revisar la diferencia y reintenta con discrepancy_reviewed=true y el motivo en discrepancy_reason.',
          };
        }
        if (discrepancy && !ack.reason) {
          return {
            error: DISCREPANCY_MISSING_REASON,
            discrepancy,
            next_step:
              'Reintenta con discrepancy_reviewed=true y el motivo en discrepancy_reason.',
          };
        }
        const dto: CloseSessionDto = { actual_closing_amount: actual };
        const notes =
          typeof args?.closing_notes === 'string' && args.closing_notes.trim()
            ? args.closing_notes.trim()
            : null;
        const discrepancyLine =
          discrepancy && ack.reason
            ? discrepancyClosingLine(discrepancy, ack.reason)
            : null;
        const closingNotes = [notes, discrepancyLine]
          .filter(Boolean)
          .join('\n');
        if (closingNotes) {
          dto.closing_notes = closingNotes;
        }
        if (args.pending_decision !== undefined) {
          dto.pending_decision = args.pending_decision;
          dto.pending_fingerprint = args.pending_fingerprint.trim();
        }
        if (args.override_reason !== undefined) {
          dto.override_reason = args.override_reason.trim();
        }
        const closed = await deps.sessionsService.closeSession(id, dto);
        const row = closed as unknown as Record<string, any>;
        if (blindClose) {
          // QUI-1171 — cierre ciego: confirma sin esperado, contado ni
          // diferencia. La verificación usa la fila sin devolverla.
          return {
            resumen: `Caja cerrada (${sessionLabel({ ...session, ...row })}).`,
            session_id: row.id ?? id,
            resultado: deps.sessionsService.toBlindCloseResult(closed),
            next_step: BLIND_CLOSE_DONE_NEXT_STEP,
            ...(row.success !== false &&
            !row.error &&
            toPositiveInt(row.id) === id &&
            row.status === 'closed' &&
            row.actual_closing_amount != null &&
            Number(row.actual_closing_amount) === actual
              ? { applied: true, resource_ids: { session_id: id } }
              : {}),
            ...(await readBack(
              () => deps.sessionsService.findOne(id),
              (saved: any) => ({ estado: saved.status }),
              'list_cash_sessions',
            )),
          };
        }
        return {
          resumen: `${sessionLabel({ ...session, ...row })} cerrada con arqueo $${actual}.`,
          session_id: row.id ?? id,
          resultado: sessionView(row),
          ...(row.success !== false &&
          !row.error &&
          toPositiveInt(row.id) === id &&
          row.status === 'closed' &&
          row.actual_closing_amount != null &&
          Number(row.actual_closing_amount) === actual &&
          row.expected_closing_amount != null &&
          Number.isFinite(Number(row.expected_closing_amount)) &&
          row.difference != null &&
          Number.isFinite(Number(row.difference)) &&
          Math.abs(
            Number(row.difference) -
              (actual - Number(row.expected_closing_amount)),
          ) < 0.001
            ? { applied: true, resource_ids: { session_id: id } }
            : {}),
          ...(await readBack(
            () => deps.sessionsService.findOne(id),
            (saved: any) => ({
              estado: saved.status,
              contado: Number(saved.actual_closing_amount),
              esperado: Number(saved.expected_closing_amount),
              diferencia: Number(saved.difference),
            }),
            'list_cash_sessions',
          )),
        };
      }),
    },

    // ─── record_cash_movement (WRITE) ────────────────────────────
    {
      name: 'record_cash_movement',
      version: '1',
      domain: 'cash-register',
      irreversible: true,
      description:
        'Registra un ingreso o egreso manual de efectivo en una caja abierta. Úsala para «saqué 20.000 para el domiciliario» o «metí cambio a la caja». No la uses para cobrar o devolver una venta (se hace desde la orden) ni para abrir o cerrar la caja (open_cash_session, close_cash_session). Requiere la sesión abierta (get_cash_session_status), que sea tu caja salvo que seas dueño o administrador, un monto mayor que cero y, en un egreso (cash_out), el motivo en notes: pregúntalo si no lo dijeron. Devuelve el movimiento registrado con tipo, monto, motivo y referencia.',
      parameters: {
        type: 'object',
        properties: {
          session_id: {
            type: 'number',
            description: 'ID de la sesión abierta.',
          },
          type: {
            type: 'string',
            enum: [...MOVEMENT_TYPES],
            description: 'cash_in para ingreso, cash_out para egreso.',
          },
          amount: {
            type: 'number',
            description: 'Monto del movimiento (mayor que cero).',
          },
          reference: {
            type: 'string',
            description: 'Referencia (opcional).',
          },
          notes: { type: 'string', description: 'Motivo del movimiento. Obligatorio en cash_out.' },
        },
        required: ['session_id', 'type', 'amount'],
      },
      requiredPermissions: [PERM_MOVEMENTS],
      requiresConfirmation: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.session_id);
        if (id === null) {
          return previewError(
            'Movimiento de caja',
            'El id de la sesión no es válido: consíguelo con get_cash_session_status (view=open_session).',
          );
        }
        if (
          typeof args?.type !== 'string' ||
          !(MOVEMENT_TYPES as readonly string[]).includes(args.type)
        ) {
          return previewError(
            'Movimiento de caja',
            'El tipo debe ser cash_in (ingreso) o cash_out (egreso).',
          );
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return previewError(
            'Movimiento de caja',
            'El monto debe ser un número mayor que cero.',
          );
        }
        const session = await loadSession(id);
        if (!session) {
          return previewError(
            `Sesión #${id}`,
            'La sesión no existe en esta tienda: búscala con list_cash_sessions.',
          );
        }
        if (session.status !== 'open') {
          return previewError(
            sessionLabel(session),
            `Solo se mueve en sesiones open; está en "${session.status}". Mira la caja abierta con get_cash_session_status (view=open_session).`,
          );
        }
        const notes = typeof args?.notes === 'string' ? args.notes.trim() : '';
        try {
          await deps.movementsService.checkManualMovement(id, {
            type: args.type as 'cash_in' | 'cash_out',
            amount,
            ...(notes ? { notes } : {}),
          });
        } catch (error: any) {
          return previewError(sessionLabel(session), toolErrorMessage(error));
        }
        const kind = args.type === 'cash_in' ? 'Ingreso' : 'Egreso';
        return {
          status: 'ok',
          target: `${kind} $${amount} en ${sessionLabel(session)}`,
          changes: [
            {
              field: 'type',
              label: 'Tipo',
              from: null,
              to: args.type === 'cash_in' ? 'ingreso' : 'egreso',
            },
            { field: 'amount', label: 'Monto', from: null, to: amount },
            ...(notes
              ? [{ field: 'notes', label: 'Motivo', from: null, to: notes }]
              : []),
          ],
          domain: 'cash-register',
        };
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args?.session_id);
        if (id === null) {
          return {
            error: 'session_id inválido.',
            next_step: 'Consíguelo con get_cash_session_status (view=open_session).',
          };
        }
        if (
          typeof args?.type !== 'string' ||
          !(MOVEMENT_TYPES as readonly string[]).includes(args.type)
        ) {
          return {
            error: 'type debe ser cash_in o cash_out.',
            next_step: 'cash_in para ingreso, cash_out para egreso.',
          };
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return {
            error: 'amount debe ser mayor que cero.',
            next_step: 'Pasa el monto del movimiento.',
          };
        }
        const session = await loadSession(id);
        if (!session) {
          return {
            error: `La sesión #${id} no existe.`,
            next_step: 'Elige una sesión existente con list_cash_sessions.',
          };
        }
        if (session.status !== 'open') {
          return {
            error: `${sessionLabel(session)} ya no está abierta (está en "${session.status}").`,
            next_step: 'Lee la sesión activa con get_cash_session_status (view=open_session).',
          };
        }
        const movement = await deps.movementsService.createManualMovement(id, {
          type: args.type as 'cash_in' | 'cash_out',
          amount,
          ...(typeof args?.reference === 'string' && args.reference.trim()
            ? { reference: args.reference.trim() }
            : {}),
          ...(typeof args?.notes === 'string' && args.notes.trim()
            ? { notes: args.notes.trim() }
            : {}),
        });
        const row = movement as unknown as Record<string, any>;
        const kind = args.type === 'cash_in' ? 'Ingreso' : 'Egreso';
        return {
          resumen: `${kind} $${amount} registrado en ${sessionLabel(session)}.`,
          movement_id: row.id,
          session_id: id,
          ...(await readBack(
            async () =>
              ((await deps.movementsService.findBySession(id)) as any[]).find(
                (m) => m.id === row.id,
              ),
            (fresh: any) => ({
              tipo: fresh.type,
              monto: Number(fresh.amount),
              motivo: fresh.notes ?? null,
              referencia: fresh.reference ?? null,
            }),
            'list_cash_session_movements',
          )),
        };
      }),
    },
  ]);
}
