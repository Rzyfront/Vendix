import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type { FiscalContextResolverService } from '../../../domains/fiscal-operations/services/fiscal-context-resolver.service';
import type { FiscalOperationsContext } from '../../../domains/fiscal-operations/services/fiscal-context-resolver.service';
import type {
  AnnualCloseSimulation,
  FiscalCloseService,
} from '../../../domains/fiscal-operations/services/fiscal-close.service';
import type { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  FISCAL_CLOSE_TYPES,
  yearNotEndedMessage,
  type FiscalCloseType,
} from '../../../domains/fiscal-operations/services/fiscal-period.util';
import { toolFailure } from '../tool-error-guide';
import { readBack } from './read-back';

/**
 * FV7 · TV7 (R1, R3, R13 · RV1.1) — Vex en el cierre de año, dentro de la
 * tienda, sobre el módulo de cierre que ya existe (`FiscalCloseService`,
 * sesiones de cierre `annual` de Operación fiscal):
 *
 *  - `simulate_year_end_close` (N0): simula y NO escribe. Muestra las
 *    revisiones del cierre, el estado del año, el período contable que se
 *    cerraría y los saldos de resultados del año (clases 4 a 7) leídos de los
 *    libros. El cierre de hoy no registra asientos: no se inventa ninguno.
 *  - `execute_year_end_close` (N2, `strict`, irreversible): cierra el año con
 *    el mismo flujo de la pantalla (sesión anual → revisiones → cerrar). Va
 *    sola, con su tarjeta y aviso reforzado; rechaza el año ya cerrado.
 *  - `reopen_fiscal_period` (N2, `strict`, irreversible): reabre un cierre
 *    (mes, bimestre o cuatrimestre) con motivo obligatorio, de a uno. Solo
 *    dueño o administrador; un año cerrado no se reabre (C. Comercio art. 57).
 *
 * Bajo `fiscal_scope` ORGANIZATION la tienda solo consulta, sin cifras del
 * NIT (P2 = A). Lo que se muestra va con nombres y fechas, nunca ids (DT-68).
 */

export interface YearEndCloseVexToolDeps {
  contextResolver: Pick<FiscalContextResolverService, 'resolveForStore'>;
  fiscalScopeService: Pick<FiscalScopeService, 'findFiscalAccountingEntityId'>;
  closeService: Pick<
    FiscalCloseService,
    | 'simulateAnnualClose'
    | 'createCloseSession'
    | 'runChecks'
    | 'close'
    | 'list'
    | 'reopen'
    | 'findOne'
  >;
}

const PERM_CLOSE_READ = 'store:fiscal:close:read';
const PERM_CLOSE_WRITE = 'store:fiscal:close:write';

/** `ReopenFiscalCloseDto.reason` exige 20 caracteres; la pantalla igual. */
export const REOPEN_REASON_MIN_LENGTH = 20;
/** C1 (Parte C): un año cerrado es irreversible. */
export const YEAR_LOCKED_MESSAGE =
  'Un año cerrado no se puede reabrir (C. Comercio art. 57). No se reabrió nada.';
export const REOPEN_ADMIN_ONLY_MESSAGE =
  'Solo el dueño o un administrador puede reabrir un cierre. No se reabrió nada.';
/** Cuentas listadas una a una en la simulación; el resto se resume. */
const SIMULATION_ACCOUNT_ROWS = 60;

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

const SESSION_STATUS_LABELS: Record<string, string> = {
  draft: 'Sin revisar',
  checking: 'En revisión',
  blocked: 'Con bloqueos',
  ready: 'Listo para cerrar',
  approved: 'Aprobado',
  closed: 'Cerrado',
  reopened: 'Reabierto',
  cancelled: 'Cancelado',
};
const PERIOD_STATUS_LABELS: Record<string, string> = {
  open: 'Abierto',
  closed: 'Cerrado',
  locked: 'Bloqueado',
};
const CHECK_STATUS_LABELS: Record<string, string> = {
  passed: 'Bien',
  failed: 'Bloquea el cierre',
  warning: 'Advertencia',
  manually_overridden: 'Aceptado con justificación',
  not_applicable: 'No aplica',
  pending: 'Pendiente',
};
const SECTION_LABELS: Record<string, string> = {
  revenue: 'Ingresos',
  cost_of_sales: 'Costo de ventas',
  production_cost: 'Costos de producción',
  operating_expense: 'Gastos',
};
const MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

export const NO_CLOSING_ENTRY_NOTE =
  'El cierre de hoy no registra asientos: no traslada los saldos de ingresos, costos y gastos al resultado del ejercicio ni deja en cero los costos de producción. Los saldos quedan como están.';

// ─── Utilidades ─────────────────────────────────────────────────────────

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
      return JSON.stringify(toolFailure(error, 'fiscal'));
    }
  };

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: 'fiscal' };
}

function yearArg(value: unknown): number | null {
  const year = Number(value);
  return Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR
    ? year
    : null;
}

function monthArg(value: unknown): number | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null;
  const month = Number(value);
  return Number.isInteger(month) && month >= 1 && month <= 12
    ? month
    : 'invalid';
}

const moneyFormat = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 2,
});
const money = (value: number) => moneyFormat.format(value);

/** Fecha legible de un día UTC (las fechas de cierre son medianoche UTC). */
function day(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCDate()} de ${MONTHS[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
}

function periodLabel(
  close_type: string,
  year: number,
  month: number | null,
): string {
  const monthName = month ? MONTHS[month - 1] : '';
  switch (close_type) {
    case 'annual':
      return `año ${year}`;
    case 'monthly':
      return `mes de ${monthName} de ${year}`;
    case 'bimonthly':
      return `bimestre que termina en ${monthName} de ${year}`;
    case 'four_monthly':
      return `cuatrimestre que termina en ${monthName} de ${year}`;
    default:
      return `${year}`;
  }
}

const sessionStatus = (status: string | null | undefined) =>
  status ? (SESSION_STATUS_LABELS[status] ?? 'Otro') : 'Sin iniciar';

const ORG_OWNS_CLOSE =
  'El cierre lo hace la organización, dueña del NIT: desde esta tienda solo se consulta (Operación fiscal de la organización).';

// ─── Fábrica ────────────────────────────────────────────────────────────

export function createYearEndCloseVexTools(
  deps: YearEndCloseVexToolDeps,
): RegisteredTool[] {
  async function resolveGuardedContext(
    context: ToolExecutionContext,
  ): Promise<
    | { fiscalCtx: FiscalOperationsContext }
    | { error: string; next_step: string }
  > {
    if (!context?.organization_id || !context?.store_id) {
      return {
        error:
          'Sin tienda en contexto: el cierre se consulta y se hace siempre dentro de una tienda.',
        next_step: 'La persona debe entrar a una tienda y pedirlo desde ahí.',
      };
    }
    const fiscalCtx = await deps.contextResolver.resolveForStore();
    const accounting_entity_id =
      await deps.fiscalScopeService.findFiscalAccountingEntityId({
        organization_id: context.organization_id,
        store_id: context.store_id,
      });
    if (!accounting_entity_id) {
      return {
        error:
          'La tienda no tiene entidad contable fiscal: completa primero su configuración fiscal (NIT y responsabilidades).',
        next_step:
          'La persona completa la configuración fiscal de la tienda en Operación fiscal.',
      };
    }
    if (accounting_entity_id !== fiscalCtx.accounting_entity_id) {
      return {
        error:
          'La entidad fiscal no coincide con la tienda; por seguridad no se continúa. Reintenta o revisa el alcance fiscal con un administrador.',
        next_step:
          'Un administrador revisa el alcance fiscal en Operación fiscal.',
      };
    }
    return { fiscalCtx };
  }

  /** Qué hace el cierre del módulo con ese año, en palabras. */
  function closeEffects(sim: AnnualCloseSimulation): string[] {
    return [
      `Marca el año ${sim.period_year} como cerrado en Operación fiscal (quién y cuándo quedan registrados).`,
      sim.fiscal_period
        ? `Cierra el período contable «${sim.fiscal_period.name}» (hoy ${PERIOD_STATUS_LABELS[sim.fiscal_period.status]?.toLowerCase() ?? 'en otro estado'}): deja de aceptar asientos.`
        : 'No hay un período contable que cubra el año completo: ningún período contable cambia (los meses se cierran en Contabilidad).',
    ];
  }

  function presentSimulation(
    sim: AnnualCloseSimulation,
  ): Record<string, unknown> {
    const blocking = sim.checks.filter(
      (c) => c.blocking && c.status === 'failed',
    );
    const warnings = sim.checks.filter((c) => c.status === 'warning');
    const results = sim.results
      ? {
          ingresos: money(sim.results.revenue),
          costo_de_ventas: money(sim.results.cost_of_sales),
          costos_de_produccion: money(sim.results.production_cost),
          gastos: money(sim.results.operating_expense),
          resultado_del_ejercicio: money(sim.results.net_income),
          cuentas: sim.results.accounts
            .slice(0, SIMULATION_ACCOUNT_ROWS)
            .map((row) => ({
              cuenta: `${row.account_code} ${row.account_name}`,
              grupo: SECTION_LABELS[row.section],
              saldo: money(row.balance),
            })),
          ...(sim.results.accounts.length > SIMULATION_ACCOUNT_ROWS
            ? {
                cuentas_no_listadas:
                  sim.results.accounts.length - SIMULATION_ACCOUNT_ROWS,
              }
            : {}),
        }
      : null;

    let summary: string;
    if (sim.store_view_of_entity) {
      summary = ORG_OWNS_CLOSE;
    } else if (sim.already_closed) {
      summary = `El año ${sim.period_year} ya está cerrado${sim.session?.closed_at ? ` desde el ${day(sim.session.closed_at)}` : ''}. No se cierra dos veces y es irreversible: los ajustes se hacen en el año siguiente.`;
    } else if (!sim.year_ended) {
      summary = yearNotEndedMessage(sim.period_year);
    } else if (blocking.length) {
      summary = `Hoy no se puede cerrar el año ${sim.period_year}: ${blocking.length} revisión(es) lo bloquean.`;
    } else if (sim.session?.status === 'cancelled') {
      summary = `El cierre del año ${sim.period_year} está cancelado en Operación fiscal.`;
    } else {
      summary = `El año ${sim.period_year} se puede cerrar${warnings.length ? `, con ${warnings.length} advertencia(s)` : ''}.`;
    }

    return {
      simulation: true,
      nothing_saved: 'Esto es una simulación: no se guardó ni cambió nada.',
      year: sim.period_year,
      period: `Del ${day(sim.period_start)} al ${day(sim.period_end)}`,
      summary,
      close_status_today: sessionStatus(sim.session?.status),
      ...(sim.session?.reopen_reason && !sim.store_view_of_entity
        ? { last_reopen_reason: sim.session.reopen_reason }
        : {}),
      can_close: sim.can_close,
      checks: sim.checks.map((check) => ({
        revision: check.title,
        resultado: CHECK_STATUS_LABELS[check.status] ?? 'Otro',
        bloquea: check.blocking,
        ...(check.result_summary ? { detalle: check.result_summary } : {}),
      })),
      what_the_close_does: closeEffects(sim),
      closing_entries: [],
      closing_entries_note: NO_CLOSING_ENTRY_NOTE,
      ...(results
        ? {
            results_of_the_year: results,
            balances_after_close:
              'Iguales a los de hoy: el cierre no mueve saldos.',
          }
        : {}),
      next_step: sim.can_close
        ? 'Si la persona quiere cerrar, propón execute_year_end_close con el mismo año (va sola, con su tarjeta).'
        : sim.year_ended
          ? 'Resuelve primero lo que bloquea; no propongas cerrar.'
          : 'No propongas cerrar.',
    };
  }

  async function simulate(
    fiscalCtx: FiscalOperationsContext,
    year: number,
  ): Promise<AnnualCloseSimulation> {
    return deps.closeService.simulateAnnualClose(fiscalCtx, year);
  }

  /** Por qué el año no se puede cerrar ahora, o `null`. */
  function cannotClose(sim: AnnualCloseSimulation): string | null {
    if (sim.store_view_of_entity) return ORG_OWNS_CLOSE;
    if (sim.already_closed) {
      return `El año ${sim.period_year} ya se cerró${sim.session?.closed_at ? ` el ${day(sim.session.closed_at)}` : ''}. No se cierra dos veces y es irreversible: los ajustes se hacen en el año siguiente.`;
    }
    if (sim.session?.status === 'cancelled') {
      return `El cierre del año ${sim.period_year} está cancelado en Operación fiscal; no se puede cerrar desde Vex.`;
    }
    if (!sim.year_ended) return yearNotEndedMessage(sim.period_year);
    const blocking = sim.checks.filter(
      (c) => c.blocking && c.status === 'failed',
    );
    if (blocking.length) {
      return `No se puede cerrar el año ${sim.period_year}: bloquean ${blocking.map((c) => `«${c.title}»`).join(', ')}. Resuélvelo o justifícalo en Operación fiscal › Cierre y vuelve a intentar.`;
    }
    return null;
  }

  type ReopenPlan =
    | { ok: false; message: string }
    | {
        ok: true;
        fiscalCtx: FiscalOperationsContext;
        session: any;
        label: string;
        reason: string;
      };

  async function planReopen(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ReopenPlan> {
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (reason.length < REOPEN_REASON_MIN_LENGTH) {
      return {
        ok: false,
        message: `El motivo es obligatorio para reabrir: escribe por qué lo reabres (mínimo ${REOPEN_REASON_MIN_LENGTH} caracteres). No se reabrió nada.`,
      };
    }
    const year = yearArg(args.period_year);
    if (!year) {
      return {
        ok: false,
        message: 'Indica el año del cierre a reabrir (por ejemplo 2026).',
      };
    }
    const month = monthArg(args.period_month);
    if (month === 'invalid') {
      return { ok: false, message: 'El mes debe ser un número del 1 al 12.' };
    }
    const close_type: FiscalCloseType =
      args.close_type ?? (month ? 'monthly' : 'annual');
    if (!FISCAL_CLOSE_TYPES.includes(close_type)) {
      return {
        ok: false,
        message:
          'El tipo de cierre debe ser mes, bimestre, cuatrimestre o año.',
      };
    }
    if (close_type === 'annual') {
      return { ok: false, message: YEAR_LOCKED_MESSAGE };
    }
    if (!RequestContextService.isOwnerOrAdmin()) {
      return { ok: false, message: REOPEN_ADMIN_ONLY_MESSAGE };
    }
    if (!month) {
      return { ok: false, message: 'Indica el mes del cierre a reabrir.' };
    }

    const resolved = await resolveGuardedContext(context);
    if ('error' in resolved) return { ok: false, message: resolved.error };
    const label = periodLabel(close_type, year, month);
    if (resolved.fiscalCtx.fiscal_scope === 'ORGANIZATION') {
      return { ok: false, message: ORG_OWNS_CLOSE };
    }

    const sessions: any[] = await deps.closeService.list([resolved.fiscalCtx], {
      period_year: year,
      status: 'closed',
    } as any);
    const session = sessions.find(
      (s) =>
        s.close_type === close_type &&
        s.status === 'closed' &&
        s.period_month === month,
    );
    if (!session) {
      return {
        ok: false,
        message: `No hay un cierre del ${label} cerrado en Operación fiscal; no hay nada que reabrir.`,
      };
    }
    return { ok: true, fiscalCtx: resolved.fiscalCtx, session, label, reason };
  }

  /** Lo que quedó guardado del cierre, leído de nuevo. */
  const readSavedClose = (
    fiscalCtx: FiscalOperationsContext,
    session_id: number,
  ) =>
    readBack(
      () => deps.closeService.findOne([fiscalCtx], session_id) as Promise<any>,
      (saved) => ({
        estado: sessionStatus(saved.status),
        cerrado_el: day(saved.closed_at),
        reabierto_el: day(saved.reopened_at),
        motivo_de_reapertura: saved.reopen_reason ?? null,
      }),
      'Operación fiscal › Cierre',
    );

  return [
    // ─── simulate_year_end_close (N0) ────────────────────────────────────
    {
      name: 'simulate_year_end_close',
      version: '1',
      domain: 'fiscal',
      description:
        'Simula el cierre de año sin guardar nada. Úsala para «¿puedo cerrar el año?» y siempre antes de execute_year_end_close. Dice qué revisiones pasan o bloquean (facturación DIAN, documento soporte, nómina electrónica, bancos, inventario, declaraciones, asientos en borrador, balance de prueba, cartera y cuentas por pagar) y qué período contable se cerraría. No la uses para cerrar de verdad (execute_year_end_close) ni para reabrir un mes (reopen_fiscal_period). Requiere que la tienda tenga completa su configuración fiscal (NIT y responsabilidades). Devuelve el resultado revisión por revisión y los saldos. El cierre actual no registra asientos de cierre; no inventes asientos ni cifras.',
      parameters: {
        type: 'object',
        properties: {
          period_year: {
            type: 'integer',
            description: 'Año a cerrar, por ejemplo 2026.',
          },
        },
        required: ['period_year'],
      },
      requiredPermissions: [PERM_CLOSE_READ],
      readOnly: true,
      handler: guard(async (args, context) => {
        const year = yearArg(args.period_year);
        if (!year)
          return {
            error: 'Indica el año a simular (por ejemplo 2026).',
            next_step: 'Pregunta el año a la persona.',
          };
        const resolved = await resolveGuardedContext(context);
        if ('error' in resolved) return resolved;
        return presentSimulation(await simulate(resolved.fiscalCtx, year));
      }),
    },

    // ─── execute_year_end_close (N2, strict, irreversible) ───────────────
    {
      name: 'execute_year_end_close',
      version: '1',
      domain: 'fiscal',
      description:
        'Cierra el año contable y fiscal con el mismo flujo de la pantalla: prepara el cierre, corre sus revisiones, lo cierra y, si hay un período contable del año completo, también lo cierra. Úsala para «cierra el año 2026». No la uses para ver si se puede cerrar (simulate_year_end_close) ni para reabrir un mes (reopen_fiscal_period). Requiere ser dueño o administrador, un año ya terminado, sus 12 meses cerrados, ninguna revisión que bloquee y la configuración fiscal completa. Es irreversible (un año cerrado no se puede reabrir): va siempre sola, nunca en un lote, con su propia tarjeta y aviso reforzado; rechaza un año ya cerrado y antes muestra a la persona la simulación. Devuelve el estado del cierre y la fecha.',
      parameters: {
        type: 'object',
        properties: {
          period_year: {
            type: 'integer',
            description: 'Año a cerrar, por ejemplo 2026.',
          },
        },
        required: ['period_year'],
      },
      requiredPermissions: [PERM_CLOSE_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (
        args: Record<string, any>,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        const year = yearArg(args?.period_year);
        if (!year)
          return previewError(
            'Cierre de año',
            'Indica el año a cerrar (por ejemplo 2026).',
          );
        const target = `Cierre del año ${year}`;
        const resolved = await resolveGuardedContext(context);
        if ('error' in resolved) return previewError(target, resolved.error);
        const sim = await simulate(resolved.fiscalCtx, year);
        const blocked = cannotClose(sim);
        if (blocked) return previewError(target, blocked);

        const warnings = sim.checks
          .filter((c) => c.status === 'warning')
          .map((c) => `«${c.title}»`);
        const changes: ToolPreview['changes'] = [
          {
            field: 'annual_close',
            label: 'Cierre del año',
            from: sessionStatus(sim.session?.status),
            to: 'Cerrado',
          },
          {
            field: 'accounting_period',
            label: 'Período contable del año',
            from: sim.fiscal_period
              ? `${sim.fiscal_period.name}: ${PERIOD_STATUS_LABELS[sim.fiscal_period.status] ?? 'Otro'}`
              : 'No hay un período contable del año completo',
            to: sim.fiscal_period
              ? `${sim.fiscal_period.name}: Cerrado`
              : 'Sin cambio',
          },
        ];
        if (sim.results) {
          changes.push({
            field: 'net_income',
            label: 'Resultado del ejercicio (informativo)',
            from: money(sim.results.net_income),
            to: `${money(sim.results.net_income)} (sin asiento de cierre)`,
          });
        }
        return {
          status: 'warning',
          target,
          label: `Cerrar el año ${year}`,
          changes,
          message: [
            `Cerrar el año ${year} es irreversible: un año cerrado no se puede reabrir (C. Comercio art. 57).`,
            NO_CLOSING_ENTRY_NOTE,
            warnings.length
              ? `Advertencias que no bloquean: ${warnings.join(', ')}.`
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          domain: 'fiscal',
        };
      },
      handler: guard(async (args, context) => {
        const year = yearArg(args.period_year);
        if (!year)
          return {
            error: 'Indica el año a cerrar (por ejemplo 2026).',
            next_step: 'Pregunta el año a la persona.',
          };
        const resolved = await resolveGuardedContext(context);
        if ('error' in resolved) return resolved;
        const fiscalCtx = resolved.fiscalCtx;

        // Se vuelve a validar en caliente: entre la tarjeta y el clic otro
        // usuario pudo cerrar el año o entrar un bloqueo.
        const sim = await simulate(fiscalCtx, year);
        const blocked = cannotClose(sim);
        if (blocked) {
          return {
            error: blocked,
            next_step:
              'Revisa con simulate_year_end_close cómo está el año; los bloqueos se resuelven en Operación fiscal › Cierre.',
          };
        }

        let session: any = await deps.closeService.createCloseSession(
          fiscalCtx,
          {
            period_year: year,
            close_type: 'annual',
          } as any,
        );
        if (session.status === 'closed') {
          return {
            error: cannotClose({ ...sim, already_closed: true }),
            next_step:
              'No hay nada más que cerrar; los ajustes se hacen en el año siguiente.',
          };
        }
        if (session.status !== 'ready' && session.status !== 'approved') {
          session = await deps.closeService.runChecks([fiscalCtx], session.id);
        }
        const failing = ((session.checks ?? []) as any[]).filter(
          (c) => c.blocking && c.status === 'failed',
        );
        if (failing.length || session.status === 'blocked') {
          return {
            error: `No se cerró el año ${year}: bloquean ${failing.map((c) => `«${c.title}»`).join(', ') || 'revisiones del cierre'}. Resuélvelo o justifícalo en Operación fiscal › Cierre.`,
            next_step:
              'Revisa con simulate_year_end_close qué revisiones bloquean.',
          };
        }

        const closed: any = await deps.closeService.close(
          [fiscalCtx],
          session.id,
          { source: 'vex' },
        );
        return {
          applied: true,
          action: `Año ${year} cerrado`,
          close_status: sessionStatus(closed?.status),
          closed_on: day(closed?.closed_at ?? new Date()),
          accounting_period: sim.fiscal_period
            ? `Período contable «${sim.fiscal_period.name}» cerrado`
            : 'Ningún período contable cambió (no hay uno del año completo)',
          closing_entries_note: NO_CLOSING_ENTRY_NOTE,
          ...(await readSavedClose(fiscalCtx, session.id)),
          next_step:
            'El año cerrado es irreversible (C. Comercio art. 57): los ajustes posteriores se hacen en el año siguiente.',
        };
      }),
    },

    // ─── reopen_fiscal_period (N2, strict, irreversible) ─────────────────
    {
      name: 'reopen_fiscal_period',
      version: '1',
      domain: 'fiscal',
      description:
        'Reabre un cierre ya hecho de un mes, bimestre o cuatrimestre para hacer ajustes; su período contable vuelve a aceptar asientos. Úsala para «reabre noviembre para corregir una factura». No la uses para cerrar el año (execute_year_end_close) ni para reabrir un año cerrado, que no se puede (C. Comercio art. 57). Requiere ser dueño o administrador, un motivo de al menos 20 caracteres que queda registrado, un cierre ya cerrado de ese período y que el cierre lo haga esta tienda y no la organización. Va siempre sola, nunca en un lote, con aviso reforzado. Indica el mes (o close_type). Devuelve el cierre reabierto.',
      parameters: {
        type: 'object',
        properties: {
          period_year: {
            type: 'integer',
            description: 'Año del cierre, por ejemplo 2026.',
          },
          period_month: {
            type: 'integer',
            description:
              'Mes del cierre (1-12). Omítelo para el cierre del año.',
          },
          close_type: {
            type: 'string',
            enum: [...FISCAL_CLOSE_TYPES],
            description:
              'Tipo de cierre: monthly, bimonthly, four_monthly o annual. Por defecto: monthly con mes, annual sin mes.',
          },
          reason: {
            type: 'string',
            description:
              'Por qué se reabre, en palabras de la persona (mínimo 20 caracteres).',
          },
        },
        required: ['period_year', 'reason'],
      },
      requiredPermissions: [PERM_CLOSE_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (
        args: Record<string, any>,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        const plan = await planReopen(args ?? {}, context);
        if (!plan.ok) return previewError('Reabrir cierre', plan.message);
        const changes: ToolPreview['changes'] = [
          {
            field: 'close_status',
            label: `Cierre del ${plan.label}`,
            from: 'Cerrado',
            to: 'Reabierto',
          },
        ];
        if (plan.session.fiscal_period_id) {
          changes.push({
            field: 'accounting_period',
            label: 'Período contable vinculado',
            from: 'Cerrado',
            to: 'Abierto (vuelve a aceptar asientos)',
          });
        }
        changes.push({
          field: 'reason',
          label: 'Motivo',
          from: null,
          to: plan.reason,
        });
        return {
          status: 'warning',
          target: `Cierre del ${plan.label}`,
          label: `Reabrir el ${plan.label}`,
          changes,
          message:
            'Al reabrir, lo que cambie en ese período altera cifras ya cerradas y quizá declaradas. Para cerrarlo otra vez hay que repetir el cierre con sus revisiones.',
          domain: 'fiscal',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planReopen(args, context);
        if (!plan.ok) {
          return {
            error: plan.message,
            next_step:
              'Explica el motivo a la persona; los cierres y su estado se ven en Operación fiscal › Cierre.',
          };
        }
        const reopened: any = await deps.closeService.reopen(
          [plan.fiscalCtx],
          plan.session.id,
          {
            reason: plan.reason,
          },
          { source: 'vex' },
        );
        return {
          applied: true,
          action: `Cierre del ${plan.label} reabierto`,
          close_status: sessionStatus(reopened?.status),
          reason: plan.reason,
          accounting_period: plan.session.fiscal_period_id
            ? 'Período contable vinculado abierto de nuevo'
            : 'No tenía período contable vinculado',
          ...(await readSavedClose(plan.fiscalCtx, plan.session.id)),
          next_step:
            'Cuando terminen los ajustes, el cierre se repite con sus revisiones (en Operación fiscal, o execute_year_end_close si es el año).',
        };
      }),
    },
  ];
}
